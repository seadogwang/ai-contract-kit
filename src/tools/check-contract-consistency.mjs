#!/usr/bin/env node
// Local cross-module contract consistency check.
//
// By default only lines added or changed relative to a base are judged, so legacy content
// does not block new work; `--all` reports the whole tree as a baseline. A finding is
// reported when the offending line, or any line of the offending statement, is an added line.
//
// Blocking:
//   C02-locale-case       case conversion without an explicit Locale in main-source Java
//   C01-cross-repo-enum   an enum whose constants differ from a same-named enum in another Java repository
// Hints:
//   C01-cross-repo-enum   same-named enum with identical constants in another repository (duplicate definition)
//   C05-sql-aggregate     COUNT / SUM / AVG / MIN / MAX in SQL
//   C05-sql-function      listed scalar functions in SQL
//   C05-sql-trigger       CREATE TRIGGER / RETURNS trigger
//   C05-sql-no-filter     SELECT / UPDATE / DELETE without a WHERE filter
//
// Usage:
//   node src/tools/check-contract-consistency.mjs [--repo <dir>]... [--staged | --base <ref> | --all]
//                                                 [--strict] [--json] [--workspace-root <dir>]
//   --staged            judge the staged blobs (used by the pre-commit hook)
//   --base <ref>        judge the working tree against merge-base(<ref>, HEAD), plus untracked files
//                       (default: origin/master, else origin/main, else HEAD)
//   --all               judge every main-source file
//   --strict            also fail on "warn" findings
//   --repo              repository to check (repeatable; default: the repository containing the cwd)
//   --workspace-root    directory holding sibling Java repositories
//
// Exit codes: 0 clean (or hints only), 1 blocking findings or invalid exceptions, 2 usage/error.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { addedLines, fingerprint, loadExceptions } from "./gate.mjs";
import { lex } from "./check-logging-exception.mjs";
import { loadProfile, profileSection } from "./config.mjs";

const UMBRELLA = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MAIN_JAVA = /(^|\/)src\/main\/java\/.+\.java$/;
const MAIN_XML = /(^|\/)src\/main\/resources\/.+\.xml$/;
const MAIN_SQL = /(^|\/)src\/main\/resources\/.+\.sql$/i;
const JUDGED = path => MAIN_JAVA.test(path) || MAIN_XML.test(path) || MAIN_SQL.test(path);
const CASE_CONVERSION = /\.\s*(?:toUpperCase|toLowerCase)\s*\(\s*\)/g;
const ENUM_DECLARATION = /\benum\s+([A-Za-z_$][\w$]*)[^{;]*\{/g;
const SQL_ANNOTATION = /@(Select|Update|Delete|Insert)\s*\(/g;
const XML_STATEMENT = /<(select|insert|update|delete|sql)\b[^>]*>([\s\S]*?)<\/\1\s*>/g;
const AGGREGATE = /\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/gi;
const SCALAR = new RegExp("\\b(" + ["UPPER", "LOWER", "TRIM", "LTRIM", "RTRIM", "BTRIM", "COALESCE", "NULLIF", "EXTRACT",
  "DATE_TRUNC", "TO_CHAR", "TO_DATE", "TO_TIMESTAMP", "SUBSTRING", "SUBSTR", "CONCAT", "REPLACE",
  "JSONB_EXTRACT_PATH_TEXT", "JSON_EXTRACT_PATH_TEXT"].join("|") + ")\\s*\\(", "gi");
const TRIGGER = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+([A-Za-z_][\w$]*)|\bRETURNS\s+trigger\b/gi;
const DYNAMIC_TAG = /<(?:if|where|trim|choose|include)\b/;
const JAVA_SIBLING_PATHSPEC = ":(glob)**/src/main/java/**/*.java";
const LABEL = "[CMC]";

const blank = text => text.replace(/[^\n]/g, " ");
const lineAt = (text, index) => text.slice(0, index).split("\n").length;
const realPath = path => { try { return realpathSync(path); } catch { return path; } };
const samePath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

function contractSettings(settings) {
  const value = settings ?? profileSection("contractConsistency");
  return {
    serviceOwnedEnums: value.serviceOwnedEnums instanceof Set
      ? value.serviceOwnedEnums
      : new Set(value.serviceOwnedEnums ?? []),
    ruleFiles: value.ruleFiles ?? {},
    exceptionsReadme: value.exceptionsReadme,
    siblingRepos: value.siblingRepos,
  };
}

/** Depth of braces around `index`: 0 means the token sits at the top level of the file. */
function braceDepth(code, index) {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    if (code[i] === "{") depth += 1;
    else if (code[i] === "}") depth -= 1;
  }
  return depth;
}

/** Index of the bracket closing the one at `open` in a blanked code view, or -1. */
function closing(code, open) {
  const want = code[open] === "{" ? "}" : ")";
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === code[open]) depth += 1;
    else if (code[i] === want && --depth === 0) return i;
  }
  return -1;
}

/** Names of the constants declared at the start of an enum body, in a blanked code view. */
function enumConstants(code, bodyOpen, bodyClose) {
  const constants = [];
  let depth = 0, start = bodyOpen + 1, end = bodyClose;
  // The first top-level semicolon ends the constant list; fields and methods follow. A constant may
  // carry its own class body (`USER("u") { … }`), so braces still count.
  for (let i = bodyOpen + 1; i < bodyClose; i += 1) {
    const c = code[i];
    if (c === "(" || c === "{" || c === "[") depth += 1;
    else if (c === ")" || c === "}" || c === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && c === ";") { end = i; break; }
  }
  depth = 0;
  for (let i = bodyOpen + 1; i <= end; i += 1) {
    const c = code[i] ?? "";
    if (c === "(" || c === "{" || c === "[") depth += 1;
    else if (c === ")" || c === "}" || c === "]") depth = Math.max(0, depth - 1);
    if (depth === 0 && (c === "," || i === end)) {
      const piece = code.slice(start, i).replace(/@[\w.]+\s*(?:\([^()]*\))?\s*/g, "").trim();
      const name = /^([A-Za-z_$][\w$]*)/.exec(piece);
      if (name) constants.push(name[1]);
      start = i + 1;
    }
  }
  return constants;
}

/**
 * Top-level enums declared in Java source: name, source span and constant names. Nested enums
 * (`record Result { enum Kind }`) are left out: their simple name is local to the enclosing type,
 * so the same name in another repository says nothing about a shared contract.
 */
function enumsIn(source, settings = contractSettings()) {
  const code = lex(source).code;
  const { serviceOwnedEnums } = contractSettings(settings);
  const enums = [];
  ENUM_DECLARATION.lastIndex = 0;
  let match;
  while ((match = ENUM_DECLARATION.exec(code)) !== null) {
    if (serviceOwnedEnums.has(match[1]) || braceDepth(code, match.index) > 0) continue;
    const open = match.index + match[0].length - 1;
    const close = closing(code, open);
    if (close < 0) continue;
    enums.push({ name: match[1], start: match.index, end: close + 1, constants: enumConstants(code, open, close) });
  }
  return enums;
}

/** Blanks SQL comments and quoted literals, keeping every newline and offset. */
function sqlText(text) {
  return text.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, blank);
}

/** Contents of the string and text-block literals inside annotation arguments, in order. */
function literals(text) {
  let out = "";
  for (const match of text.matchAll(/"""([\s\S]*?)"""|"((?:[^"\\\n]|\\.)*)"/g)) {
    out += match[1] !== undefined ? match[1].replace(/\\"/g, '"') : match[2].replace(/\\n/g, "\n").replace(/\\(.)/g, "$1");
  }
  return out;
}

/**
 * True when some WHERE clause keeps a real condition; a bare `1=1` or `true` is not one. A
 * condition that lives only inside an optional dynamic tag (`<if test="…">`) may be absent at
 * run time, so it does not count. MyBatis' `<where>` tag is a WHERE clause of its own.
 */
function hasFilter(text) {
  // MyBatis' `<where>` tag is a WHERE clause of its own; rewriting both tags first keeps the closing
  // tag from being read as a second clause.
  const clauses = text.replace(/<where\b[^>]*>/gi, " WHERE ").replace(/<\/where>/gi, " ");
  const keyword = /\bWHERE\b/gi;
  let match;
  while ((match = keyword.exec(clauses)) !== null) {
    const rest = clauses.slice(keyword.lastIndex);
    const stop = /\b(?:GROUP\s+BY|ORDER\s+BY|LIMIT|OFFSET|HAVING|RETURNING|WINDOW|FOR\s+(?:UPDATE|SHARE))\b|[);]/i.exec(rest);
    const clause = stop ? rest.slice(0, stop.index) : rest;
    // Drop optional branches whole (`<if …>…</if>`, `<choose>…</choose>`) before looking at what is left.
    const required = clause.replace(/<(?:if|choose|unless)\b[^>]*>[\s\S]*?<\/(?:if|choose|unless)>/gi, " ")
      .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (required && !/^(?:1\s*=\s*1|true)$/i.test(required)) return true;
  }
  return false;
}

/**
 * Findings inside one SQL statement whose comments and literals are already blanked.
 * `kind` is select/update/delete, or null when the statement is not a row scan;
 * `locate` maps an offset in the statement to its offset in the real source;
 * `filterText` is the text the filter is judged on (the statement with fragments inlined), or
 * null when that text is unknown.
 */
function sqlFindings(text, kind, locate, filterText = text) {
  const findings = [];
  const add = (rule, severity, from, to, message) => findings.push({ rule, severity, start: locate(from), end: locate(to), message });
  const scan = (pattern, rule, message) => {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) add(rule, "warn", match.index, match.index, message(match[1]));
  };
  if (!text.trim()) return findings;
  scan(AGGREGATE, "C05-sql-aggregate",
    name => `SQL 聚合函数 ${name}()；避免在数据库侧全量聚合，必须用时带明确过滤条件，能走索引或统计表的不要现算。`);
  scan(SCALAR, "C05-sql-function",
    name => `SQL 函数 ${name}() 是第二份归一化实现；确认写入侧按同一口径归一，并在语句上方写明原因。`);
  scan(TRIGGER, "C05-sql-trigger",
    name => `触发器 ${name ?? "函数"}；业务逻辑藏在数据库里，跨仓对读代码时看不到，确认不能放在应用层事务里，并写明触表、时机与原因。`);
  // Only row scans need a filter: INSERT has nothing to filter, and `sql` fragments are not statements.
  // An unresolved `<include>` leaves the real statement unknown, so nothing is concluded.
  if ((kind === "select" || kind === "update" || kind === "delete") && filterText !== null && !hasFilter(filterText)) {
    const dynamic = DYNAMIC_TAG.test(filterText) || DYNAMIC_TAG.test(text);
    add("C05-sql-no-filter", "warn", 0, Math.max(0, text.length - 1), dynamic
      ? `${kind.toUpperCase()} 的过滤条件全部是动态的；确认条件全空时不会全表执行，必要时给出必填的默认过滤。`
      : `${kind.toUpperCase()} 没有 WHERE 过滤条件；大表全表读写会拖垮数据库，补上过滤或说明这是离线统计。`);
  }
  return findings;
}

function javaChecks(source, settings = contractSettings()) {
  const { code, noComments } = lex(source);
  const findings = [];
  let match;
  CASE_CONVERSION.lastIndex = 0;
  while ((match = CASE_CONVERSION.exec(code)) !== null) {
    findings.push({ rule: "C02-locale-case", severity: "block", start: match.index, end: match.index + match[0].length,
      message: "大小写转换未指定 Locale；编码类值用 Locale.ROOT 并走定义处的比较方法，针对用户语言环境的展示转换请登记例外。" });
  }
  SQL_ANNOTATION.lastIndex = 0;
  while ((match = SQL_ANNOTATION.exec(noComments)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = closing(code, open);
    if (close < 0) continue;
    const sql = sqlText(literals(noComments.slice(open + 1, close)));
    if (sql) findings.push(...sqlFindings(sql, scanKind(sql, match[1].toLowerCase()), () => match.index));
  }
  return { findings, enums: enumsIn(source, settings) };
}

/** Bodies of the `<sql id="…">` fragments of a mapper file, keyed by id and by their unqualified suffix. */
function sqlFragments(visible) {
  const fragments = new Map();
  for (const match of visible.matchAll(/<sql\b[^>]*\bid\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/sql\s*>/g)) {
    fragments.set(match[1], match[2]);
    fragments.set(match[1].slice(match[1].lastIndexOf(".") + 1), match[2]);
  }
  return fragments;
}

/**
 * Replaces `<include refid="…"/>` with the referenced fragment. `resolved` is false when a fragment
 * cannot be found (it lives in another file), in which case nothing may be concluded from the text.
 */
function inlineIncludes(body, fragments, depth = 0) {
  let resolved = true;
  const text = body.replace(/<include\b[^>]*\/>|<include\b[^>]*>[\s\S]*?<\/include\s*>/gi, tag => {
    const id = /\brefid\s*=\s*"([^"]+)"/.exec(tag)?.[1];
    const fragment = id === undefined || depth > 8 ? undefined : fragments.get(id);
    if (fragment === undefined) { resolved = false; return " "; }
    const inner = inlineIncludes(fragment, fragments, depth + 1);
    if (!inner.resolved) resolved = false;
    return ` ${inner.text} `;
  });
  return { text, resolved };
}

const DDL_LEAD = /^\s*(?:CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COMMENT|SET|SHOW|EXPLAIN|LOCK|CALL|DO)\b/i;

/** The row-scan kind of a statement, or null when it is DDL, a fragment, or anything not read/written by rows. */
function scanKind(text, kind) {
  if (kind === null || DDL_LEAD.test(text)) return null;
  // Reading the clock or taking an advisory lock (`FROM (SELECT …)`) touches no table, so there is
  // nothing to filter. A CTE name after FROM still scans rows and stays in scope.
  const from = /\bFROM\s+(\S+)/i.exec(text);
  if (kind === "select" && (from === null || from[1].startsWith("("))) return null;
  return kind;
}

function xmlChecks(source) {
  const findings = [];
  // Statements are located in the comment-free view and read back from the original text, so a long
  // comment cannot shift the offsets.
  const visible = source.replace(/<!--[\s\S]*?-->/g, blank);
  const fragments = sqlFragments(visible);
  XML_STATEMENT.lastIndex = 0;
  let match;
  while ((match = XML_STATEMENT.exec(visible)) !== null) {
    const tag = match[1].toLowerCase();
    const bodyStart = visible.indexOf(">", match.index) + 1;
    const body = sqlText(visible.slice(bodyStart, bodyStart + match[2].length).replace(/<!\[CDATA\[|\]\]>/g, blank));
    // The filter is judged on the statement with its fragments inlined; when a fragment cannot be
    // resolved the filter check is skipped instead of guessed.
    let filterText = body;
    if (tag !== "sql") {
      const inlined = inlineIncludes(match[2], fragments);
      filterText = inlined.resolved ? sqlText(inlined.text.replace(/<!\[CDATA\[|\]\]>/g, blank)) : null;
    }
    findings.push(...sqlFindings(body, scanKind(filterText ?? body, tag === "sql" ? null : tag), offset => bodyStart + offset, filterText));
  }
  return findings;
}

function sqlFileChecks(source) {
  const clean = sqlText(source);
  const findings = [];
  let start = 0;
  for (let i = 0; i <= clean.length; i += 1) {
    if (i !== clean.length && clean[i] !== ";") continue;
    const statement = clean.slice(start, i);
    const first = /^\s*(\w+)/.exec(statement)?.[1]?.toUpperCase();
    findings.push(...sqlFindings(statement, scanKind(statement, first === "WITH" || first === "SELECT" ? "select" : first?.toLowerCase()), offset => start + offset));
    start = i + 1;
  }
  return findings;
}

function diff(mine, theirs) {
  return [...mine].filter(name => !theirs.has(name));
}

/** Findings for one source file; `lookup(name)` returns the same-named enums of other repositories. */
export function checkSource(path, source, lookup = () => [], settings = contractSettings()) {
  let findings = [], enums = [];
  if (MAIN_JAVA.test(path)) ({ findings, enums } = javaChecks(source, settings));
  else if (MAIN_XML.test(path)) findings = xmlChecks(source);
  else if (MAIN_SQL.test(path)) findings = sqlFileChecks(source);
  else return [];
  for (const item of enums) {
    if (!item.constants.length) continue;
    for (const other of lookup(item.name)) {
      const mine = new Set(item.constants), theirs = new Set(other.constants);
      const same = mine.size === theirs.size && [...mine].every(name => theirs.has(name));
      const only = names => names.join(", ") || "无";
      findings.push({ rule: "C01-cross-repo-enum", severity: same ? "warn" : "block", start: item.start, end: item.end,
        message: same
          ? `枚举 ${item.name} 在 ${other.repo} 已有一份常量相同的定义；引用定义处或登记同步方式，不复制第二份。`
          : `枚举 ${item.name} 与 ${other.repo} 的同名枚举常量不同（本仓独有：${only(diff(mine, theirs))}；对方独有：${only(diff(theirs, mine))}）；是同一语义就对齐取值并只保留一个定义处，不是同一语义就改名。` });
    }
  }
  return findings
    .filter((finding, index, all) => all.findIndex(other => other.rule === finding.rule
      && lineAt(source, other.start) === lineAt(source, finding.start)) === index)
    .map(finding => {
      const line = lineAt(source, finding.start);
      return { rule: finding.rule, severity: finding.severity, path, line, endLine: lineAt(source, finding.end),
        text: source.split("\n")[line - 1].trim().slice(0, 200), message: finding.message };
    })
    .sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

// ---------- repository plumbing ----------

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + (result.stderr || "").trim());
  return result.stdout;
}
const tryGit = (cwd, args) => { try { return git(cwd, args).trim(); } catch { return ""; } };

function addedMap(diffText) {
  const map = new Map();
  for (const { path, line } of addedLines(diffText)) {
    if (!map.has(path)) map.set(path, new Set());
    map.get(path).add(line);
  }
  return map;
}

function touches(finding, lines) {
  if (!lines) return false;
  for (let line = finding.line; line <= finding.endLine; line += 1) if (lines.has(line)) return true;
  return false;
}

/** Sibling Java repositories from the profile; empty outside a configured workspace. */
function siblingRepos(workspace, settings = contractSettings()) {
  const profile = loadProfile()?.config;
  const configured = Array.isArray(settings.siblingRepos)
    ? settings.siblingRepos
    : profile?.checks?.contractConsistency?.siblingRepos;
  const candidates = [];
  if (Array.isArray(configured)) {
    for (const entry of configured) {
      const path = resolve(workspace, String(entry));
      candidates.push({ name: basename(path), path });
    }
  } else {
    for (const [name, spec] of Object.entries(profile?.scan?.repos ?? {})) {
      if (spec.kind !== "java") continue;
      const path = spec.path ? resolve(spec.path) : join(profile.workspace, name);
      candidates.push({ name, path });
    }
  }
  const repos = [];
  for (const candidate of candidates) {
    const root = resolve(candidate.path);
    if (!existsSync(root)) continue;
    const ref = tryGit(root, ["rev-parse", "--verify", "--quiet", "origin/master^{commit}"]) ? "origin/master" : "HEAD";
    repos.push({ name: candidate.name, root: realPath(root), ref });
  }
  return repos;
}

function lookupFactory(siblings, selfRoot, settings) {
  const cache = new Map();
  return name => {
    if (cache.has(name)) return cache.get(name);
    const found = [];
    for (const sibling of siblings) {
      if (samePath(sibling.root, selfRoot)) continue;
      // `git grep <tree>` prints `<tree>:<path>`; strip the prefix before `git show`.
      const files = tryGit(sibling.root, ["grep", "-l", "-w", "-E", "enum[[:space:]]+" + name, sibling.ref, "--", JAVA_SIBLING_PATHSPEC])
        .split("\n").filter(Boolean).map(line => line.replace(/^[^:]+:/, ""));
      for (const file of files) {
        for (const item of enumsIn(tryGit(sibling.root, ["show", `${sibling.ref}:${file}`]), settings)) {
          if (item.name === name) found.push({ repo: sibling.name, constants: item.constants });
        }
      }
    }
    cache.set(name, found);
    return found;
  };
}

/** Findings for one repository in the requested mode. */
export function checkRepo(dir, mode, siblings = [], settings = contractSettings()) {
  // Report the directory the developer typed, not the real path behind a junction.
  const root = realPath(git(dir, ["rev-parse", "--show-toplevel"]).trim());
  const repo = basename(realPath(resolve(dir))) === basename(resolve(dir)) ? basename(root) : basename(resolve(dir));
  const lookup = lookupFactory(siblings, root, settings);
  const collect = (path, source) => checkSource(path, source, lookup, settings);
  const findings = [];
  if (mode.kind === "all") {
    // Tracked files only: a stray nested checkout (worktrees, prototypes) must not be judged as this repository.
    for (const path of git(root, ["ls-files", "-z"]).split("\0").filter(JUDGED)) {
      findings.push(...collect(path, readFileSync(join(root, path), "utf8")));
    }
    return { repo, root, scope: "全部受控主代码", findings: findings.map(f => ({ ...f, repo })) };
  }
  let diffText, read, scope, untracked = [];
  if (mode.kind === "staged") {
    diffText = git(root, ["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "-M", "--diff-filter=ACMR"]);
    read = path => git(root, ["show", ":" + path]);
    scope = "暂存区新增行";
  } else {
    const ref = mode.base ?? ["origin/master", "origin/main", "HEAD"].find(name => tryGit(root, ["rev-parse", "--verify", "--quiet", name + "^{commit}"]));
    if (!ref) throw new Error(`${repo}: 找不到比较基线，请用 --base 指定`);
    const base = tryGit(root, ["merge-base", ref, "HEAD"]) || ref;
    diffText = git(root, ["diff", "-U0", "--no-color", "--no-ext-diff", "-M", "--diff-filter=ACMR", base]);
    read = path => readFileSync(join(root, path), "utf8");
    untracked = git(root, ["ls-files", "--others", "--exclude-standard"]).split("\n")
      .filter(path => JUDGED(path) && !path.startsWith(".worktrees/"));
    scope = `相对 ${ref}（merge-base ${base.slice(0, 12)}）的新增行与未跟踪文件`;
  }
  const added = addedMap(diffText);
  for (const path of added.keys()) {
    if (JUDGED(path)) findings.push(...collect(path, read(path)).filter(finding => touches(finding, added.get(path))));
  }
  for (const path of untracked) findings.push(...collect(path, readFileSync(join(root, path), "utf8")));
  return { repo, root, scope, findings: findings.map(f => ({ ...f, repo })) };
}

// ---------- reporting ----------

function rulePath(rule, settings) {
  const files = settings.ruleFiles ?? {};
  return files[rule] ?? files.default;
}

function format(finding, settings) {
  const where = `${finding.repo}:${finding.path}:${finding.line}`;
  const basis = rulePath(finding.rule, settings);
  return [
    `[${finding.rule}] ${finding.severity === "block" ? "阻断" : "提示"} ${where}`,
    `  ${finding.text}`,
    `  问题：${finding.message}`,
    `  依据：跨模块契约一致性${basis ? `（详见 ${basis}）` : ""}；类型：静态检查；指纹：${fingerprint(finding)}`,
  ].join("\n");
}

function parseArgs(argv) {
  const options = { repos: [], mode: { kind: "base" }, strict: false, json: false, workspaceRoot: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1]) options.repos.push(argv[++i]);
    else if (arg === "--staged") options.mode = { kind: "staged" };
    else if (arg === "--all") options.mode = { kind: "all" };
    else if (arg === "--base" && argv[i + 1]) options.mode = { kind: "base", base: argv[++i] };
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--workspace-root" && argv[i + 1]) options.workspaceRoot = argv[++i];
    else throw new Error("未知参数 " + arg);
  }
  if (!options.repos.length) options.repos.push(process.cwd());
  return options;
}

export function main(argv, today) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(LABEL + " " + error.message);
    console.error("Usage: node src/tools/check-contract-consistency.mjs [--repo <dir>]... [--staged | --base <ref> | --all] [--strict] [--json] [--workspace-root <dir>]");
    return 2;
  }
  try {
    const settings = contractSettings();
    const profile = loadProfile()?.config;
    const { entries, errors } = loadExceptions(undefined, today);
    const workspace = resolve(options.workspaceRoot ?? profile?.workspace ?? dirname(UMBRELLA));
    const siblings = siblingRepos(workspace, settings);
    const results = options.repos.map(dir => checkRepo(resolve(dir), options.mode, siblings, settings));
    const findings = results.flatMap(result => result.findings).filter(finding => !entries.some(entry =>
      entry.rule === finding.rule && entry.repo === finding.repo && entry.path === finding.path && entry.fingerprint === fingerprint(finding)));
    const blocking = findings.filter(finding => finding.severity === "block" || options.strict);
    const skipped = siblings.length ? [] : ["未检出兄弟 Java 仓，跨仓枚举比对（C01）未执行；请配置 scan.repos 或 checks.contractConsistency.siblingRepos。"];
    if (options.json) {
      console.log(JSON.stringify({ results: results.map(({ repo, scope }) => ({ repo, scope })), findings, exceptionErrors: errors, skipped }, null, 2));
    } else {
      for (const error of errors) console.error(LABEL + " " + error);
      for (const note of skipped) console.error(LABEL + " " + note);
      for (const finding of findings) console.error(format(finding, settings));
      for (const result of results) {
        const own = findings.filter(finding => finding.repo === result.repo);
        const block = own.filter(finding => finding.severity === "block").length;
        console.error(`${LABEL} ${result.repo}（${result.scope}）：阻断 ${block}，提示 ${own.length - block}`);
      }
      if (blocking.length) {
        const hints = [...new Set(Object.values(settings.ruleFiles ?? {}).filter(Boolean))];
        const ruleHint = hints.length ? `（${hints.join("、")}）` : "";
        const exceptionHint = settings.exceptionsReadme ? `；确属误报时按 ${settings.exceptionsReadme} 登记例外` : "";
        console.error(`${LABEL} 请按项目规则修改${ruleHint}${exceptionHint}。`);
      }
    }
    return blocking.length || errors.length ? 1 : 0;
  } catch (error) {
    console.error(LABEL + " " + error.message);
    return 2;
  }
}

const invokedDirectly = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
