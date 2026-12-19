#!/usr/bin/env node
// Read-only validity/expiry rule runner.
//
// The generic engine lives here. Project business rules live in the module
// configured by `checks.validity.module`; see VALIDITY_RULES.md for the API.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { profileConfig, profileSection, resolveProfilePath } from "./config.mjs";

const LABEL = "[validity]";
const SEVERITIES = new Set(["block", "review"]);
const USAGE = "Usage: node src/tools/check-validity.mjs [--repo <dir>]... [--check id[,id]] [--strict] [--json] [--all]";

function parseArgs(argv) {
  const options = { repos: [], checks: null, strict: false, json: false, help: false };
  const value = (index) => {
    if (argv[index] === undefined) throw new Error("缺少参数值");
    return argv[index];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo") options.repos.push(value(++i));
    else if (arg === "--all") {
      // Whole-source check; accepted for scan-script compatibility.
    } else if (arg === "--check") {
      options.checks = new Set(value(++i).split(",").map((id) => id.trim()).filter(Boolean));
    } else if (arg === "--strict") options.strict = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`未知参数 ${arg}`);
  }
  return options;
}

function countMatches(text, regex) {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  return (text.match(new RegExp(regex.source, flags)) ?? []).length;
}

function makeFinding(check, finding) {
  return {
    check: {
      id: check.id,
      rule: "VALIDITY",
      severity: finding.severity ?? check.severity,
      title: check.title,
      question: check.question ?? "",
    },
    repo: finding.repo,
    path: finding.path,
    lineNumber: finding.lineNumber,
    line: finding.line ?? "",
    message: finding.message,
  };
}

function createContext(check, repos, options) {
  const repoRoot = (name) => repos.get(name) ?? null;
  const selected = (name) => repoRoot(name) != null && (!options.checks || options.checks.has(check.id));
  const read = (name, filePath) => {
    if (!selected(name)) return null;
    const root = repoRoot(name);
    const absolute = join(root, filePath);
    return existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
  };
  const lines = (name, filePath, regex) => {
    const text = read(name, filePath);
    if (text == null) return [];
    const rows = [];
    text.split(/\r?\n/).forEach((line, index) => {
      if (regex.test(line)) rows.push({ lineNumber: index + 1, line: line.trim() });
    });
    return rows;
  };
  const finding = (repo, filePath, match, message, severity) =>
    makeFinding(check, {
      repo,
      path: filePath,
      line: match.line,
      lineNumber: match.lineNumber ?? 1,
      message,
      severity,
    });
  const require = (repo, filePath, regex, message, minCount = 1) => {
    if (!selected(repo)) return [];
    const text = read(repo, filePath);
    if (text == null) {
      return [finding(repo, filePath, { lineNumber: 1, line: "" }, `预期源码文件不存在：${filePath}`)];
    }
    if (countMatches(text, regex) >= minCount) return [];
    return [finding(repo, filePath, { lineNumber: 1, line: "" },
      `${message}（未找到 ${regex}，至少需要 ${minCount} 处）`)];
  };
  return { selected, read, lines, finding, require };
}

async function loadChecks(settings) {
  if (!settings.module) {
    throw new Error("缺少 checks.validity.module 配置：请指向实现有效期规则的 ESM 模块");
  }
  const modulePath = resolveProfilePath(settings.module);
  if (!modulePath || !existsSync(modulePath) || !statSync(modulePath).isFile()) {
    throw new Error(`有效性规则模块不存在：${modulePath ?? settings.module}`);
  }
  const imported = await import(pathToFileURL(modulePath).href);
  const raw = Array.isArray(imported.checks)
    ? imported.checks
    : Array.isArray(imported.default?.checks)
      ? imported.default.checks
      : Array.isArray(imported.default)
        ? imported.default
        : null;
  if (!raw || raw.length === 0) throw new Error("有效性规则模块必须导出非空的 checks（或 default 数组）");

  const ids = new Set();
  for (const [index, check] of raw.entries()) {
    if (!check || typeof check !== "object") throw new Error(`checks[${index}] 必须是对象`);
    if (typeof check.id !== "string" || !check.id) throw new Error(`checks[${index}].id 必须是非空字符串`);
    if (ids.has(check.id)) throw new Error(`重复的有效性检查 ID：${check.id}`);
    if (!SEVERITIES.has(check.severity)) {
      throw new Error(`checks[${index}].severity 必须是 block 或 review：${check.severity}`);
    }
    if (typeof check.run !== "function") throw new Error(`checks[${index}].run 必须是函数`);
    ids.add(check.id);
  }
  return raw;
}

function configureRepos(settings, config) {
  const workspace = config?.workspace ?? process.cwd();
  const configured = Array.isArray(settings.repos) && settings.repos.length ? settings.repos : null;
  if (configured) {
    return configured.map((entry) => {
      const value = typeof entry === "string" ? entry : entry?.path ?? entry?.name;
      if (!value) return null;
      const spec = config?.scan?.repos?.[value];
      if (spec?.path) return spec.path;
      if (spec) return join(workspace, value);
      return isAbsolute(value) ? value : join(workspace, value);
    }).filter(Boolean);
  }
  return Object.entries(config?.scan?.repos ?? {})
    .filter(([, spec]) => spec.kind === "java")
    .map(([name, spec]) => spec.path ?? join(workspace, name));
}

function buildRepos(inputs, config) {
  const workspace = config?.workspace ?? process.cwd();
  const repos = new Map();
  const skipped = [];
  for (const input of inputs) {
    let root;
    const spec = config?.scan?.repos?.[input];
    if (spec?.path) root = spec.path;
    else if (spec) root = join(workspace, input);
    else if (isAbsolute(input)) root = input;
    else {
      const fromCwd = resolve(input);
      root = existsSync(fromCwd) ? fromCwd : join(workspace, input);
    }
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      skipped.push(`${input} 不存在`);
      continue;
    }
    const name = basename(root);
    if (repos.has(name)) {
      skipped.push(`${input} 与 ${repos.get(name)} 同名（${name}）；已跳过`);
      continue;
    }
    repos.set(name, root);
  }
  return { repos, skipped };
}

export async function main(argv, settingsOverride) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`${LABEL} ${error.message}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  let config;
  let settings;
  let checks;
  try {
    config = profileConfig();
    settings = settingsOverride ?? profileSection("validity");
    checks = await loadChecks(settings);
  } catch (error) {
    console.error(`${LABEL} ${error.message}`);
    return 2;
  }

  if (options.checks) {
    const known = new Set(checks.map((check) => check.id));
    const unknown = [...options.checks].filter((id) => !known.has(id));
    if (unknown.length) {
      console.error(`${LABEL} 未知检查项 ${unknown.join(",")}`);
      return 2;
    }
  }

  const inputs = options.repos.length ? options.repos : configureRepos(settings, config);
  const { repos, skipped } = buildRepos(inputs, config);
  if (!repos.size) {
    console.error(`${LABEL} 没有可扫描的仓库`);
    return 2;
  }

  const findings = [];
  const errors = [];
  for (const check of checks) {
    if (options.checks && !options.checks.has(check.id)) continue;
    try {
      findings.push(...check.run(createContext(check, repos, options)));
    } catch (error) {
      errors.push({ checkId: check.id, message: error.message });
    }
  }

  const blocking = findings.filter((finding) => finding.check.severity === "block");
  const failed = blocking.length > 0 || (options.strict && findings.length > 0);
  if (options.json) {
    console.log(JSON.stringify({
      results: [...repos.keys()].map((repo) => ({ repo, scope: "有效期规则" })),
      findings,
      skipped,
      errors,
    }, null, 2));
  } else {
    for (const repo of skipped) console.error(`${LABEL} 跳过：${repo}`);
    for (const finding of findings) {
      console.error(`${LABEL} [${finding.check.id}] ${finding.check.title}`);
      console.error(`  ${finding.repo}:${finding.path}:${finding.lineNumber}`);
      if (finding.line) console.error(`  ${finding.line}`);
      console.error(`  ${finding.message}`);
      if (finding.check.question) console.error(`  问题：${finding.check.question}`);
    }
    for (const error of errors) console.error(`${LABEL} ${error.checkId} 执行失败：${error.message}`);
    const counts = new Map();
    for (const finding of findings) counts.set(finding.repo, (counts.get(finding.repo) ?? 0) + 1);
    for (const repo of repos.keys()) {
      const count = counts.get(repo) ?? 0;
      if (count) console.error(`${LABEL} ${repo}：${count} 条待确认`);
    }
    if (!findings.length && !errors.length) console.error(`${LABEL} 未发现有效期规则漂移。`);
  }
  return errors.length ? 2 : failed ? 1 : 0;
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1])
      && pathToFileURL(resolve(process.argv[1])).href === pathToFileURL(fileURLToPath(import.meta.url)).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(`${LABEL} ${error.message}`);
    process.exitCode = 2;
  });
}
