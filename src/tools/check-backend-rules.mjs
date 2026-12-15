#!/usr/bin/env node
// Rule-asset integrity only: no Java inspection, network access, or semantic compliance claims.
import { readFileSync, realpathSync, lstatSync, readdirSync } from "node:fs";
import { dirname, resolve, relative, sep, extname, isAbsolute } from "node:path";
import { profileConfig, profileSection } from "./config.mjs";

function parseRoot(argv) {
  if (!argv.length) return undefined;
  if (argv.length === 2 && argv[0] === "--root" && argv[1] && !argv[1].startsWith("--")) return argv[1];
  throw new Error("Usage: node src/tools/check-backend-rules.mjs [--root <workspace>]");
}

function loadSettings() {
  const settings = profileSection("backendRules");
  const required = ["backendDir", "deliveryFile", "adapterEntry", "index", "registry", "entryTarget", "entrySource"];
  for (const key of required) {
    if (typeof settings[key] !== "string" || !settings[key]) {
      throw new Error(`缺少 checks.backendRules.${key} 配置`);
    }
  }
  for (const key of ["topics", "services", "routes", "routeTopics", "rules"]) {
    if (!Array.isArray(settings[key])) throw new Error(`checks.backendRules.${key} 必须是数组`);
  }
  if (settings.routeTopics.length !== settings.routes.length) {
    throw new Error("checks.backendRules.routeTopics 必须与 routes 等长");
  }
  if (!settings.markers?.start || !settings.markers?.end) {
    throw new Error("缺少 checks.backendRules.markers.start/end 配置");
  }
  return settings;
}

let root;
let settings;
try {
  const cliRoot = parseRoot(process.argv.slice(2));
  settings = loadSettings();
  const profile = profileConfig();
  const selected = cliRoot ?? profile?.workspace;
  if (!selected) throw new Error("缺少工作区：请传入 --root，或在 profile 配置 workspace");
  root = resolve(selected);
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

const backend = settings.backendDir.replace(/\/+$/, "");
const catalog = settings.rules.map((rule) => ({
  id: rule.id,
  title: rule.title,
  file: rule.topic < 0 ? settings.deliveryFile : `${backend}/${settings.topics[rule.topic]}`,
}));
const errors = [];
const texts = new Map();
let realRoot;
let trustedRoots = [];
const fail = (path, detail) => errors.push(`${path}: ${detail}`);
const contained = (base, path) => path === base || path.startsWith(base + sep);

// Resolve every existing component before reading: dangling paths behind escaped symlinks
// must fail just like existing outside files. Never print target file contents on errors.
function safe(path) {
  const absolute = resolve(root, path);
  if (!contained(root, absolute)) throw new Error("path escapes workspace");
  let cursor = root;
  for (const part of relative(root, absolute).split(sep).filter(Boolean)) {
    cursor = resolve(cursor, part);
    const stat = lstatSync(cursor);
    if (stat.isSymbolicLink() && !trustedRoots.some((base) => contained(base, realpathSync(cursor)))) {
      throw new Error("symlink escapes workspace");
    }
  }
  return absolute;
}

function read(path) {
  if (texts.has(path)) return texts.get(path);
  try {
    const absolute = safe(path);
    if (!lstatSync(absolute).isFile() && !lstatSync(absolute).isSymbolicLink()) throw new Error("expected file");
    const text = readFileSync(absolute, "utf8");
    texts.set(path, text);
    return text;
  } catch (e) {
    fail(path, e.code ?? e.message);
    return "";
  }
}

function prose(text) {
  let fence = null;
  return text.split("\n").map((line) => {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (match && (!fence || (match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()))) {
      fence = fence ? null : match[1];
      return "";
    }
    return fence ? "" : line;
  }).join("\n");
}

function slug(title) {
  return title.toLowerCase().replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s/g, "-");
}

function headings(text) {
  const counts = new Map();
  return [...prose(text).matchAll(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/gm)].map((match) => {
    const title = match[2];
    const base = slug(title);
    const number = counts.get(base) ?? 0;
    counts.set(base, number + 1);
    return { level: match[1].length, title, anchor: base + (number ? `-${number}` : ""), position: match.index };
  });
}

// Bounded Markdown support: inline and full/collapsed reference links, balanced parentheses,
// angle destinations, optional quoted titles, ATX heading slugs (including Chinese).
// HTML links, setext headings and shortcut references are not interpreted; authors use the
// supported Markdown forms in checked assets. This is not a general CommonMark renderer.
function links(text, path) {
  const source = prose(text).replace(/(`+)[\s\S]*?\1/g, "");
  const refs = new Map();
  for (const m of source.matchAll(/^ {0,3}\[([^\]]+)\]:\s*(<[^>]+>|\S+)(?:\s+.*)?$/gm)) {
    refs.set(m[1].toLowerCase(), m[2].replace(/^<|>$/g, ""));
  }
  const found = [];
  const start = /!?\[([^\]\n]*)\](\(|\[([^\]\n]*)\])/g;
  let match;
  while ((match = start.exec(source))) {
    if (match[2] !== "(") {
      const ref = (match[3] || match[1]).toLowerCase();
      if (!refs.has(ref)) fail(path, `missing link reference [${ref}]`);
      else found.push(refs.get(ref));
      continue;
    }
    let i = start.lastIndex;
    let depth = 1;
    let angle = false;
    const begin = i;
    for (; i < source.length && depth; i++) {
      const c = source[i];
      if (c === "\\") { i++; continue; }
      if (c === "<") angle = true;
      if (c === ">") angle = false;
      if (!angle && c === "(") depth++;
      if (!angle && c === ")") depth--;
    }
    if (depth) { fail(path, "unclosed Markdown link"); break; }
    const raw = source.slice(begin, i - 1).trim();
    const destination = raw.startsWith("<")
      ? raw.match(/^<([^>]*)>(?:\s+["'][\s\S]*["'])?$/)?.[1]
      : raw.replace(/\s+["'][^\n]*["']$/, "");
    if (destination === undefined || (!raw.startsWith("<") && /\s/.test(destination))) {
      fail(path, "invalid Markdown link destination");
    } else found.push(destination.replace(/\\([()])/g, "$1"));
    start.lastIndex = i;
  }
  return found;
}

function localLink(destination, path) {
  if (/^[a-z][a-z\d+.-]*:/i.test(destination)) {
    try {
      const url = new URL(destination);
      if (!["http:", "https:", "mailto:"].includes(url.protocol) || (url.protocol !== "mailto:" && !url.hostname)) {
        throw new Error();
      }
    } catch {
      fail(path, `invalid external link ${destination}`);
    }
    return null;
  }
  try {
    if (destination.startsWith("//") || isAbsolute(destination)) {
      throw new Error("absolute link escapes local rule scope");
    }
    const hash = destination.indexOf("#");
    const part = hash < 0 ? destination : destination.slice(0, hash);
    const fragment = hash < 0 ? "" : decodeURIComponent(destination.slice(hash + 1));
    const file = part
      ? relative(root, resolve(root, dirname(path), decodeURIComponent(part))).split(sep).join("/")
      : path;
    const absolute = safe(file);
    if (fragment) {
      if (extname(absolute) !== ".md") throw new Error("heading anchor requires Markdown target");
      if (!headings(read(file)).some((h) => h.anchor === fragment)) throw new Error(`missing heading anchor #${fragment}`);
    }
    return { file, fragment };
  } catch (e) {
    fail(path, `${destination}: ${e.code ?? e.message}`);
    return null;
  }
}

function ruleFiles() {
  const found = [];
  function visit(path) {
    try {
      for (const entry of readdirSync(safe(path), { withFileTypes: true })) {
        const next = `${path}/${entry.name}`;
        if (entry.isDirectory()) visit(next);
        else if (entry.name.endsWith(".md")) { safe(next); found.push(next); }
      }
    } catch (e) {
      fail(path, e.code ?? e.message);
    }
  }
  visit(backend);
  return [...new Set([settings.deliveryFile, ...found])];
}

try {
  realRoot = realpathSync(root);
  trustedRoots = [realRoot];
  for (const allowed of Array.isArray(settings.allowedRoots) ? settings.allowedRoots : []) {
    try {
      trustedRoots.push(realpathSync(resolve(root, allowed)));
    } catch {
      // A non-existent allow-list entry simply does not widen the check.
    }
  }
} catch (e) {
  fail(root, e.code ?? e.message);
}

if (realRoot) {
  const backendReadme = `${backend}/README.md`;
  const required = [
    backendReadme,
    ...settings.topics.map((topic) => `${backend}/${topic}`),
    ...settings.services.map((service) => `${backend}/adapters/${service}.md`),
    settings.deliveryFile,
    settings.adapterEntry,
    settings.index,
  ];
  required.forEach(read);
  const bodies = ruleFiles();
  const idPattern = settings.ruleIdPattern ? new RegExp(settings.ruleIdPattern) : null;
  const bodyHeadings = bodies.flatMap((file) =>
    headings(read(file)).filter((h) => h.level === 3 && (idPattern ? idPattern.test(h.title) : catalog.some((rule) => h.title.startsWith(rule.id + " "))))
      .map((h) => ({ ...h, file })),
  );
  const indexPath = settings.index;
  const indexText = prose(read(indexPath));
  const indexHeadings = headings(indexText);
  for (const rule of catalog) {
    const occurrences = bodyHeadings.filter((h) => {
      if (idPattern) return (h.title.match(idPattern)?.[0] ?? "") === rule.id;
      return h.title.startsWith(rule.id + " ");
    });
    if (occurrences.length !== 1 || occurrences[0].file !== rule.file || occurrences[0].title !== rule.title) {
      fail(rule.file, `${rule.id} requires exactly one original level-3 body heading in its owning topic; found ${occurrences.length}`);
    }
    const old = indexHeadings.filter((h) => h.level === 3 && h.title === rule.title);
    if (old.length !== 1) { fail(indexPath, `${rule.id} missing/duplicate original heading`); continue; }
    const next = indexHeadings.find((h) => h.position > old[0].position && h.level <= 3)?.position ?? indexText.length;
    const targets = links(indexText.slice(old[0].position, next), indexPath).map((link) => localLink(link, indexPath));
    if (!targets.some((t) => t?.file === rule.file && t.fragment === slug(rule.title))) {
      fail(indexPath, `${rule.id} must link to its authoritative body anchor`);
    }
  }
  if (idPattern) {
    for (const heading of bodyHeadings) {
      if (!catalog.some((rule) => heading.title.startsWith(rule.id + " "))) {
        fail(heading.file, `unknown rule heading ${heading.title}`);
      }
    }
  }
  for (const file of [...new Set([...bodies, indexPath])]) {
    for (const link of links(read(file), file)) localLink(link, file);
  }
  const readme = read(backendReadme);
  for (const id of [...settings.services, ...settings.routes]) {
    const rows = prose(readme).split("\n").filter((line) => line.split("|")[1]?.trim().replace(/^`|`$/g, "") === id);
    const targets = rows.flatMap((row) => links(row, backendReadme)).map((link) => localLink(link, backendReadme)).filter(Boolean);
    const ruleTargets = targets.filter((t) => t.file === settings.deliveryFile || t.file.startsWith(backend));
    const expected = settings.services.includes(id)
      ? [`${backend}/adapters/${id}.md`]
      : settings.routeTopics[settings.routes.indexOf(id)].map((topic) =>
        topic < 0 ? settings.deliveryFile : `${backend}/${settings.topics[topic]}`);
    if (rows.length !== 1 || !ruleTargets.length || !expected.every((file) => targets.some((t) => t.file === file))) {
      fail(backendReadme, `route ${id} requires one table row and all minimum topic links: ${expected.join(", ")}`);
    }
  }
  let registry;
  try {
    registry = JSON.parse(read(settings.registry));
  } catch {
    fail(settings.registry, "invalid JSON");
  }
  const entries = registry?.childRuleEntrypoints;
  if (!Array.isArray(entries) || entries.length !== settings.services.length) {
    fail(settings.registry, `childRuleEntrypoints requires one entry per configured service (${settings.services.length})`);
  }
  for (const service of settings.services) {
    const entry = Array.isArray(entries) ? entries.filter((e) => e?.repo === service) : [];
    if (entry.length !== 1 || entry[0].target !== settings.entryTarget || entry[0].source !== settings.entrySource) {
      fail(settings.registry, `${service}: invalid/missing target or source`);
      continue;
    }
    const path = `${service}/${entry[0].target}`;
    const text = read(path);
    const { start, end } = settings.markers;
    if (text.split(start).length !== 2 || text.split(end).length !== 2 || text.indexOf(start) > text.indexOf(end)) {
      fail(path, "missing/duplicate/unpaired managed markers");
      continue;
    }
    const targets = links(text.slice(text.indexOf(start), text.indexOf(end)), path).map((link) => localLink(link, path));
    if (!targets.some((t) => t?.file === backendReadme)) fail(path, `managed entry must link to ${backendReadme}`);
  }
}

for (const error of [...new Set(errors)]) console.error(`ERROR ${error}`);
if (errors.length) {
  console.error("Rule asset check failed (not a business-code compliance scan).");
  process.exitCode = 1;
} else {
  console.log(
    `Rule assets OK: ${new Set(ruleFiles()).size} unique bodies, ${settings.topics.length} topics, ` +
      `${settings.services.length} service adapters/entries, ${settings.routes.length} routes, local links and legacy anchors.`,
  );
  console.log("Scope: rule assets only; semantic correctness and business-code compliance require independent review.");
}
