#!/usr/bin/env node
// Local logging and exception-handling check for Java services.
//
// By default only code added or changed relative to a base is judged, so legacy content does not
// block new work; `--all` reports the whole tree as a baseline. A finding is reported when any
// line of the offending statement or catch block is an added line.
//
// Usage:
//   node src/tools/check-logging-exception.mjs [--repo <dir>]... [--staged | --base <ref> | --all]
//                                              [--strict] [--json]
//   --staged      judge the staged blobs (used by the pre-commit hook)
//   --base <ref>  judge the working tree against merge-base(<ref>, HEAD), plus untracked files
//                 (default: origin/master, else origin/main, else HEAD)
//   --all         judge every main-source Java file
//   --strict      also fail on "warn" findings
//   --repo        repository to check (repeatable; default: the repository containing the cwd)
//
// Exit codes: 0 clean (or warnings only), 1 blocking findings or invalid exceptions, 2 usage/error.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { addedLines, fingerprint, loadExceptions } from "./gate.mjs";
import { profileSection } from "./config.mjs";

const MAIN_JAVA = /(^|\/)src\/main\/java\/.+\.java$/;
const LOG_CALL = /\b(?:log|logger|LOG|LOGGER)\s*\.\s*(trace|debug|info|warn|error)\s*\(/g;
const SENSITIVE = /(phone|mobile|idcard|idno|identity|email|password|passwd|pwd|secret|token|credential|bankcard|cardno|apikey|privatekey|authorization|cookie)/i;
const SAFE_SUFFIX = /(present|masked|mask|hash|hashed|count|length|len|exists|configured|type|version|expired|expiresat|ttl|valid|status|source|kind|scope|issuer)$/i;
const PAYLOAD_ARG = /^(?:[\w.]+\.)?(?:get)?(?:raw)?(?:request|response)?(?:body|payload|rawjson|json)(?:\(\))?$/i;
const SENSITIVE_GETTER = /\.get(?:\w*)(?:Phone|Mobile|IdCard|IdNo|Email|Password|Secret|Token|BankCard|CardNo|ApiKey)\s*\(/;

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function toRegExp(value, fallback) {
  if (value instanceof RegExp) return value;
  if (value === undefined || value === null || value === "") return fallback;
  return new RegExp(String(value));
}

function loggingSettings(settings) {
  const value = settings ?? profileSection("logging");
  if (value?.mdcIgnorePath instanceof RegExp && Array.isArray(value.responseTypes)) return value;
  const errorCode = value.errorCode ?? null;
  return {
    ruleFile: value.ruleFile,
    exceptionsReadme: value.exceptionsReadme,
    errorCode: errorCode
      ? {
        enumName: errorCode.enumName,
        literalPattern: errorCode.literalPattern,
        docsPath: errorCode.docsPath,
      }
      : null,
    responseTypes: Array.isArray(value.responseTypes) ? value.responseTypes.filter(Boolean) : [],
    mdcIgnorePath: toRegExp(value.mdc?.ignorePath, /\/(?:infrastructure|logging)\//),
    mdcIgnoreFile: toRegExp(value.mdc?.ignoreFile, /(?:Filter|Interceptor|Decorator|Context)\.java$/),
  };
}

// ---------- source preparation ----------

/**
 * Splits Java source into two equal-length views that keep every newline: `noComments` blanks
 * comments; `code` also blanks the contents of string, text-block and char literals (quotes stay).
 */
export function lex(source) {
  const noComments = source.split("");
  const code = source.split("");
  const blank = (array, from, to) => { for (let i = from; i < to; i += 1) if (array[i] !== "\n") array[i] = " "; };
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      let end = source.indexOf("\n", i);
      if (end < 0) end = source.length;
      blank(noComments, i, end); blank(code, i, end); i = end; continue;
    }
    if (c === "/" && next === "*") {
      let end = source.indexOf("*/", i + 2);
      end = end < 0 ? source.length : end + 2;
      blank(noComments, i, end); blank(code, i, end); i = end; continue;
    }
    if (c === "\"" && source.startsWith("\"\"\"", i)) {
      let end = source.indexOf("\"\"\"", i + 3);
      end = end < 0 ? source.length : end + 3;
      blank(code, i + 3, Math.max(i + 3, end - 3)); i = end; continue;
    }
    if (c === "\"" || c === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
      blank(code, i + 1, Math.min(j, source.length)); i = j + 1; continue;
    }
    i += 1;
  }
  return { noComments: noComments.join(""), code: code.join("") };
}

/** Index of the bracket closing the one at `open` in the blanked code view, or -1. */
function closing(code, open) {
  const pairs = { "(": ")", "{": "}" };
  const want = pairs[code[open]];
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === code[open]) depth += 1;
    else if (code[i] === want && --depth === 0) return i;
  }
  return -1;
}

/** Top-level comma-separated pieces of code[from, to) as [start, end) offsets. */
function splitArgs(code, from, to) {
  const parts = [];
  let depth = 0, start = from;
  for (let i = from; i < to; i += 1) {
    const c = code[i];
    if (c === "(" || c === "{" || c === "[") depth += 1;
    else if (c === ")" || c === "}" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) { parts.push([start, i]); start = i + 1; }
  }
  parts.push([start, to]);
  return parts;
}

const lineAt = (text, index) => text.slice(0, index).split("\n").length;

// ---------- checks ----------

/**
 * Each check returns { rule, severity, start, end, message }; start/end are offsets into the
 * source and decide which lines must be added for the finding to count in diff mode.
 */
const LINE_CHECKS = [
  {
    rule: "R15-stdout", severity: "block", view: "code",
    pattern: /\bSystem\s*\.\s*(?:out|err)\s*\.\s*print/g,
    message: "使用 System.out/err 输出，绕过统一日志与脱敏；改用 SLF4J 日志。",
  },
  {
    rule: "R15-print-stack-trace", severity: "block", view: "code",
    pattern: /\.\s*printStackTrace\s*\(/g,
    message: "printStackTrace 输出原始 message 且不经脱敏；把 Throwable 作为最后一个日志参数，或记录经过脱敏的异常摘要。",
  },
  {
    rule: "R15-raw-exception", severity: "block", view: "code",
    pattern: /\bthrow\s+new\s+(?:RuntimeException|Exception|Throwable|Error)\s*\(/g,
    message: "抛出未类型化异常，错误码与日志级别无法确定；使用项目约定的类型化异常。",
  },
  {
    rule: "R15-message-branch", severity: "block", view: "code",
    pattern: /get(?:Localized)?Message\s*\(\s*\)\s*\.\s*(?:contains|equals|equalsIgnoreCase|startsWith|endsWith|matches|indexOf)\s*\(|\.equals\s*\(\s*\w+\s*\.\s*get(?:Localized)?Message\s*\(\s*\)\s*\)/g,
    message: "按异常文本分支，措辞变化即失效；按异常类型、错误码或 SQLSTATE 判断。",
  },
  {
    rule: "R15-catch-throwable", severity: "warn", view: "code",
    pattern: /\bcatch\s*\(\s*(?:final\s+)?(?:Throwable|Error)\s+\w+\s*\)/g,
    message: "捕获 Throwable/Error 会吞掉 OOM 等致命错误；确认是线程/任务边界且会记录并恢复中断。",
  },
];

function lineChecks(path, source, views, settings) {
  const findings = [];
  for (const check of LINE_CHECKS) {
    const text = views[check.view];
    check.pattern.lastIndex = 0;
    let match;
    while ((match = check.pattern.exec(text)) !== null) {
      findings.push({ rule: check.rule, severity: check.severity, start: match.index, end: match.index + match[0].length, message: check.message });
    }
  }
  const errorCode = settings.errorCode;
  const declaration = /\b(?:class|enum|interface|record)\s+(\w*(?:ErrorCode|ErrCode|ResultCode|ResponseCode|ErrorCodes)s?)\b/g;
  let match;
  if (errorCode?.enumName) {
    const enumName = errorCode.enumName;
    const escapedEnum = escapeRegExp(enumName);
    if (errorCode.literalPattern && !new RegExp("(^|/)" + escapedEnum + "\\.java$").test(path)) {
      const literal = new RegExp("\"(" + errorCode.literalPattern + ")\"", "g");
      while ((match = literal.exec(views.noComments)) !== null) {
        findings.push({ rule: "R15-code-literal", severity: "block", start: match.index, end: match.index + match[0].length,
          message: `错误码字面量 ${match[1]}；只能引用 ${enumName} 枚举${errorCode.docsPath ? `，新码先登记到 ${errorCode.docsPath}` : ""}。` });
      }
    }
    while ((match = declaration.exec(views.code)) !== null) {
      if (match[1] === enumName) continue;
      findings.push({ rule: "R15-parallel-error-code", severity: "block", start: match.index, end: match.index + match[0].length,
        message: `新增并行错误码类型 ${match[1]}；每个服务只应有一个 ${enumName} 目录，内部原因与公开码分开。` });
    }
    const leak = new RegExp("new\\s+\\w*Exception\\s*\\(\\s*" + escapedEnum +
      "\\s*\\.\\s*\\w+\\s*,\\s*\\w+\\s*\\.\\s*get(?:Localized)?Message\\s*\\(\\s*\\)", "g");
    while ((match = leak.exec(views.code)) !== null) {
      findings.push({ rule: "R15-leak-message", severity: "block", start: match.index, end: match.index + match[0].length,
        message: "把底层异常 message 作为对外错误详情；使用错误码的固定文案或经评审的业务说明，原异常作为 cause 传入。" });
    }
  }
  if (settings.responseTypes.length) {
    const response = new RegExp("\\b(?:" + settings.responseTypes.map(escapeRegExp).join("|") +
      ")\\b[^;]*?\\.\\s*get(?:Localized)?Message\\s*\\(\\s*\\)", "g");
    while ((match = response.exec(views.code)) !== null) {
      findings.push({ rule: "R15-response-message", severity: "warn", start: match.index, end: match.index + match[0].length,
        message: "响应中使用了异常 message；确认只来自受控业务文案，不回显底层异常文本。" });
    }
  }
  // MDC is owned by the logging infrastructure (filters, interceptors, context decorators).
  if (!settings.mdcIgnorePath.test(path) && !settings.mdcIgnoreFile.test(path)) {
    const mdc = /\bMDC\s*\.\s*(?:put|remove|clear|putCloseable|setContextMap)\s*\(/g;
    while ((match = mdc.exec(views.code)) !== null) {
      findings.push({ rule: "R15-mdc-direct", severity: "block", start: match.index, end: match.index + match[0].length,
        message: "业务代码直接写 MDC，可能泄漏到线程池其他请求；通过统一过滤器、拦截器或任务装饰器设置上下文。" });
    }
  }
  return findings;
}

function logChecks(source, views) {
  const findings = [];
  const { code } = views;
  LOG_CALL.lastIndex = 0;
  let match;
  while ((match = LOG_CALL.exec(code)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = closing(code, open);
    if (close < 0) continue;
    const start = match.index, end = close + 1;
    const args = splitArgs(code, open + 1, close).map(([from, to]) => ({
      code: code.slice(from, to).trim(), text: views.noComments.slice(from, to).trim(),
    })).filter(arg => arg.code);
    if (!args.length) continue;
    const add = (rule, severity, message) => findings.push({ rule, severity, start, end, message });
    const [template, ...rest] = args;

    // Message must be a constant template with {} placeholders.
    // Joining two literals across lines is a constant; any other `+` next to a literal is concatenation.
    const templateCode = template.code;
    const joined = templateCode.replace(/"\s*\+\s*"/g, "");
    if (/^String\s*\.\s*format\s*\(|\.formatted\s*\(/.test(templateCode) || (joined.includes("\"") && joined.includes("+"))) {
      add("R15-log-concat", "block", "日志消息用字符串拼接或 String.format；改用 SLF4J {} 占位符，参数单独传入。");
    }
    if (args.some(arg => /\.\s*get(?:Localized)?Message\s*\(\s*\)/.test(arg.code))) {
      add("R15-log-exception-message", "block",
        "日志参数含 getMessage()，异常文本可能带 SQL、手机号或令牌；把 Throwable 作为最后一个参数，或记录经过脱敏的异常摘要。");
    }
    // Template keys like `phone={}` print a sensitive value; `phonePresent={}` is the approved shape.
    const literal = (template.text.match(/"(?:[^"\\]|\\.)*"/g) ?? []).join(" ");
    for (const key of literal.matchAll(/([A-Za-z_][\w.-]*)\s*[=:]\s*\{\}/g)) {
      const name = key[1].replace(/[._-]/g, "");
      if (SENSITIVE.test(name) && !SAFE_SUFFIX.test(name)) {
        add("R15-log-sensitive", "block", `日志模板直接输出敏感字段 ${key[1]}；改记 ${key[1]}Present、掩码或业务 ID。`);
        break;
      }
    }
    if (rest.some(arg => SENSITIVE_GETTER.test(arg.code))) {
      add("R15-log-sensitive", "block", "日志参数直接取手机号、证件、邮箱、密码或令牌；改记存在性字段或掩码。");
    }
    if (rest.some(arg => PAYLOAD_ARG.test(arg.code.replace(/\s+/g, "")))) {
      add("R15-log-payload", "warn", "日志参数疑似完整请求体或消息体；只记录业务 ID、类型、大小等摘要字段。");
    }
  }
  return findings;
}

/** catch blocks: empty bodies, lost interrupt flags, and log-and-rethrow. */
function catchChecks(source, views) {
  const findings = [];
  const { code, noComments } = views;
  const header = /\bcatch\s*\(\s*(?:final\s+)?([\w.|\s]+?)\s+(\w+)\s*\)\s*\{/g;
  let match;
  while ((match = header.exec(code)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = closing(code, open);
    if (close < 0) continue;
    const start = match.index, end = close + 1;
    const types = match[1], variable = match[2];
    const body = code.slice(open + 1, close);
    const bodyWithComments = source.slice(open + 1, close);
    const add = (rule, severity, message) => findings.push({ rule, severity, start, end, message });
    if (!body.trim()) {
      if ((!noComments.slice(open + 1, close).trim() && bodyWithComments.trim()) || /^(?:ignored?|expected|_)$/.test(variable)) {
        add("R15-empty-catch", "warn", "catch 不做任何处理（变量名或注释声明可忽略）；确认只是解析回退等确属可忽略的情形，且捕获的类型足够窄。");
      } else {
        add("R15-empty-catch", "block", "空 catch 吞掉异常；记录摘要并转换为类型化结果，或写明可忽略的理由。");
      }
      continue;
    }
    if (/\bInterruptedException\b/.test(types)
        && !/Thread\s*\.\s*currentThread\s*\(\s*\)\s*\.\s*interrupt\s*\(/.test(body)
        && !new RegExp("\\bthrow\\s+" + variable + "\\b").test(body)) {
      add("R15-interrupt-lost", "block", "捕获 InterruptedException 未恢复中断标志；调用 Thread.currentThread().interrupt() 后再转换或返回。");
    }
    if (/\b(?:log|logger|LOG|LOGGER)\s*\.\s*(?:warn|error)\s*\(/.test(body)
        && new RegExp("\\bthrow\\s+(?:" + variable + "\\b|new\\s+\\w+\\s*\\([^;]*\\b" + variable + "\\b)").test(body)) {
      add("R15-log-and-throw", "warn", "记录后又抛出同一异常，会在边界重复记录；只在最终处理处记录一次，或改为补充上下文后抛出。");
    }
  }
  return findings;
}

export function checkSource(path, source, settings = loggingSettings()) {
  if (!MAIN_JAVA.test(path)) return [];
  const views = lex(source);
  settings = loggingSettings(settings);
  return [...lineChecks(path, source, views, settings), ...logChecks(source, views), ...catchChecks(source, views)]
    .filter((finding, index, all) => all.findIndex(other => other.rule === finding.rule
      && lineAt(source, other.start) === lineAt(source, finding.start)) === index)
    .map(finding => {
      const line = lineAt(source, finding.start);
      const endLine = lineAt(source, finding.end);
      const text = source.split("\n")[line - 1].trim().slice(0, 200);
      return { rule: finding.rule, severity: finding.severity, path, line, endLine, text, message: finding.message };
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

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (name !== "target" && name !== ".git" && name !== "node_modules") walk(path, out); }
    else out.push(path);
  }
  return out;
}

function addedMap(diff) {
  const map = new Map();
  for (const { path, line } of addedLines(diff)) {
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

/** Findings for one repository in the requested mode. */
export function checkRepo(dir, mode, settings = loggingSettings()) {
  const root = git(dir, ["rev-parse", "--show-toplevel"]).trim();
  const repo = basename(root);
  const findings = [];
  settings = loggingSettings(settings);
  if (mode.kind === "all") {
    for (const file of walk(root)) {
      const path = relative(root, file).split(sep).join("/");
      if (MAIN_JAVA.test(path)) findings.push(...checkSource(path, readFileSync(file, "utf8"), settings));
    }
    return { repo, root, scope: "全部主代码", findings: findings.map(f => ({ ...f, repo })) };
  }
  let diff, read, scope, untracked = [];
  if (mode.kind === "staged") {
    diff = git(root, ["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "-M", "--diff-filter=ACMR"]);
    read = path => git(root, ["show", ":" + path]);
    scope = "暂存区新增行";
  } else {
    const ref = mode.base ?? ["origin/master", "origin/main", "HEAD"].find(name => tryGit(root, ["rev-parse", "--verify", "--quiet", name + "^{commit}"]));
    if (!ref) throw new Error(`${repo}: 找不到比较基线，请用 --base 指定`);
    const base = tryGit(root, ["merge-base", ref, "HEAD"]) || ref;
    diff = git(root, ["diff", "-U0", "--no-color", "--no-ext-diff", "-M", "--diff-filter=ACMR", base]);
    read = path => readFileSync(join(root, path), "utf8");
    untracked = git(root, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter(path => MAIN_JAVA.test(path));
    scope = `相对 ${ref}（merge-base ${base.slice(0, 12)}）的新增行与未跟踪文件`;
  }
  const added = addedMap(diff);
  for (const path of added.keys()) {
    if (!MAIN_JAVA.test(path)) continue;
    findings.push(...checkSource(path, read(path), settings).filter(finding => touches(finding, added.get(path))));
  }
  for (const path of untracked) findings.push(...checkSource(path, readFileSync(join(root, path), "utf8"), settings));
  return { repo, root, scope, findings: findings.map(f => ({ ...f, repo })) };
}

// ---------- reporting ----------

function format(finding, settings) {
  const where = `${finding.repo}:${finding.path}:${finding.line}`;
  const ruleFile = settings.ruleFile;
  return [
    `[${finding.rule}] ${finding.severity === "block" ? "阻断" : "提示"} ${where}`,
    `  ${finding.text}`,
    `  问题：${finding.message}`,
    `  依据：日志与异常处理${ruleFile ? `（详见 ${ruleFile}）` : ""}；类型：静态检查；指纹：${fingerprint(finding)}`,
  ].join("\n");
}

function parseArgs(argv) {
  const options = { repos: [], mode: { kind: "base" }, strict: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1]) options.repos.push(argv[++i]);
    else if (arg === "--staged") options.mode = { kind: "staged" };
    else if (arg === "--all") options.mode = { kind: "all" };
    else if (arg === "--base" && argv[i + 1]) options.mode = { kind: "base", base: argv[++i] };
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--json") options.json = true;
    else throw new Error("未知参数 " + arg);
  }
  if (!options.repos.length) options.repos.push(process.cwd());
  return options;
}

export function main(argv, today) {
  let options;
  try { options = parseArgs(argv); } catch (error) {
    console.error("[R15] " + error.message);
    console.error("Usage: node src/tools/check-logging-exception.mjs [--repo <dir>]... [--staged | --base <ref> | --all] [--strict] [--json]");
    return 2;
  }
  const settings = loggingSettings();
  try {
    const { entries, errors } = loadExceptions(undefined, today);
    const notes = [];
    if (!settings.errorCode) notes.push("未配置 checks.logging.errorCode，错误码相关规则已跳过");
    if (!settings.responseTypes.length) notes.push("未配置 checks.logging.responseTypes，响应消息规则已跳过");
    const results = options.repos.map(dir => checkRepo(resolve(dir), options.mode, settings));
    const findings = results.flatMap(result => result.findings).filter(finding => !entries.some(entry =>
      entry.rule === finding.rule && entry.repo === finding.repo && entry.path === finding.path && entry.fingerprint === fingerprint(finding)));
    const blocking = findings.filter(finding => finding.severity === "block" || options.strict);
    if (options.json) {
      console.log(JSON.stringify({ results: results.map(({ repo, scope }) => ({ repo, scope })), findings, exceptionErrors: errors, notes }, null, 2));
    } else {
      for (const error of errors) console.error("[R15] " + error);
      for (const note of notes) console.error("[R15] " + note);
      for (const finding of findings) console.error(format(finding, settings));
      for (const result of results) {
        const own = findings.filter(finding => finding.repo === result.repo);
        const block = own.filter(finding => finding.severity === "block").length;
        console.error(`[R15] ${result.repo}（${result.scope}）：阻断 ${block}，提示 ${own.length - block}`);
      }
      if (blocking.length) {
        const ruleHint = settings.ruleFile ? `请按 ${settings.ruleFile} 修改` : "请按项目规范修改";
        const exceptionHint = settings.exceptionsReadme ? `；确属误报时按 ${settings.exceptionsReadme} 登记例外` : "";
        console.error(`[R15] ${ruleHint}${exceptionHint}。`);
      }
    }
    return blocking.length || errors.length ? 1 : 0;
  } catch (error) {
    console.error("[R15] " + error.message);
    return 2;
  }
}

const invokedDirectly = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
