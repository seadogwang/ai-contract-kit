#!/usr/bin/env node
// Local Git gates for a configured workspace. Developer aid only: a hook can be bypassed or
// left uninstalled, so it is never a merge gate on its own.
//
// pre-commit reads staged blobs (never the working tree); pre-push reads the refs and SHAs Git
// hands over and scans every commit being pushed, so a credential added and later removed is
// still reported. Secret checks scan only added lines; the backend's Flyway check reads the
// complete staged migration set when the commit changes the active migrations directory.
//
// Usage:
//   node src/tools/gate.mjs install [--force]   set core.hooksPath for the configured repos
//   node src/tools/gate.mjs uninstall | status
//   node src/tools/gate.mjs pre-commit
//   node src/tools/gate.mjs pre-push <remote> <url> < ref-lines
//   node src/tools/gate.mjs scan <rev-range>   scan commits in a range (e.g. main..HEAD)

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { profileConfig, profileSection, resolveProfilePath } from "./config.mjs";
import { isActiveMigrationPath, MIGRATION_PATHS } from "./check-flyway-migrations.mjs";

const FLYWAY_CHECKER = join(dirname(fileURLToPath(import.meta.url)), "check-flyway-migrations.mjs");
const ZERO = /^0+$/;

function gateSettings() {
  return profileSection("gate");
}

function secretSettings() {
  const gate = gateSettings();
  return {
    prefix: gate.secretRulePrefix ?? "SECRET",
    basis: gate.secretBasis ?? "禁止硬编码秘密；生产密钥应通过密钥管理或环境注入，测试只使用合成材料。",
    advice: gate.secretAdvice ?? "改为密钥管理或环境变量注入并轮换已暴露凭证；测试合成材料请登记例外。",
  };
}

function exceptionsFile() {
  return resolveProfilePath(gateSettings().exceptions ?? profileConfig()?.checks?.exceptions);
}

function hooksDir() {
  const dir = resolveProfilePath(gateSettings().hooksDir);
  if (!dir) throw new Error("缺少 hooks 目录配置：请设置 checks.gate.hooksDir");
  return dir;
}

const CONFIG_FILE = /\.(ya?ml|properties|env|json|xml|conf|cfg|ini|toml|sh)$|(^|\/)\.env(\.|$)/i;
const SECRET_FILE = /(^|\/)(\.auth|\.npmrc|\.pgpass|id_rsa|id_ed25519|id_ecdsa)$|\.(pem|key|p12|pfx|jks|keystore)$/i;
const PLACEHOLDER = /^(ENC\(.*|\$\{.*|<[^>]*>|\[[^\]]*\]?|\*+|x+|changeme|change-me|todo|none|null|empty|example|placeholder|your[-_].*)$/i;

function lineRules(prefix) {
  return [
    { id: `${prefix}-private-key`, re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/, message: "私钥材料" },
    { id: `${prefix}-cloud-key`, re: /\b(?:AKIA[0-9A-Z]{16}|LTAI[0-9A-Za-z]{12,24})\b/, message: "云厂商 AccessKey ID" },
    { id: `${prefix}-jdbc-password`, re: /jdbc:[^\s"']*[?&;]password=([^&;\s"']+)/i, value: 1, message: "JDBC URL 内含密码" },
    { id: `${prefix}-basic-auth-url`, re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:([^\s@/"']+)@/i, value: 1, message: "URL 内含用户名密码" },
  ];
}
// Key/value assignments are only judged in configuration and script files.
const ASSIGNMENT = /(?:^|[\s"'{,])([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[-_.]?key|access[-_.]?key|private[-_.]?key|credential)s?)["']?\s*[:=]\s*["']?([\x21-\x7e]+?)["']?\s*[,}]?\s*$/i;
const MESSAGE_BUNDLE = /(^|\/)messages[\w-]*\.properties$|(^|\/)(i18n|locales?|lang)\//i;

function git(cwd, args, input) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", input, maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + (result.stderr || "").trim());
  return result.stdout;
}

function repoRoot(cwd) {
  return git(cwd, ["rev-parse", "--show-toplevel"]).trim();
}

function repoName(root) {
  const profile = profileConfig();
  if (profile?.workspace && resolve(root) === resolve(profile.workspace)) {
    return profile.name ?? basename(profile.workspace);
  }
  return basename(root);
}

// ---------- detection ----------

export function scanLine(path, text) {
  const findings = [];
  const { prefix } = secretSettings();
  for (const rule of lineRules(prefix)) {
    const match = rule.re.exec(text);
    if (!match) continue;
    if (rule.value && PLACEHOLDER.test(match[rule.value])) continue;
    findings.push({ rule: rule.id, message: rule.message });
  }
  if (CONFIG_FILE.test(path) && !MESSAGE_BUNDLE.test(path)) {
    const match = ASSIGNMENT.exec(text);
    if (match && !PLACEHOLDER.test(match[2]) && match[2].length >= 6 && !/^(true|false)$/i.test(match[2])
        && !/^[\^~]?v?\d+(\.[\w-]+)+$/.test(match[2])
        && !findings.length) {
      findings.push({ rule: `${prefix}-plaintext-secret`, message: "配置项 " + match[1] + " 为明文值" });
    }
  }
  return findings;
}

/** Parses `git diff -U0` / `--cc` output into added lines with new-file line numbers. */
export function addedLines(diff) {
  const lines = [];
  let path = null, next = 0, parents = 1;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --cc ") || raw.startsWith("diff --combined ")) { parents = 2; path = null; continue; }
    if (raw.startsWith("diff --git ")) { parents = 1; path = null; continue; }
    if (raw.startsWith("+++ ")) { path = raw === "+++ /dev/null" ? null : raw.slice(4).replace(/^b\//, ""); continue; }
    const hunk = /^@@+ .*?\+(\d+)(?:,\d+)? @@+/.exec(raw);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (!path || raw.startsWith("--- ") || raw.startsWith("\\")) continue;
    const prefix = raw.slice(0, parents);
    if (prefix.length < parents) continue;
    if (prefix.includes("+")) lines.push({ path, line: next++, text: raw.slice(parents) });
    else if (!prefix.includes("-")) next++;
  }
  return lines;
}

function findingsFor(lines, newFiles, context) {
  const findings = [];
  const { prefix } = secretSettings();
  for (const path of newFiles) {
    if (SECRET_FILE.test(path)) {
      findings.push({ ...context, path, line: 0, rule: `${prefix}-secret-file`, message: "提交了密钥或凭证文件", text: path });
    }
  }
  for (const added of lines) {
    for (const hit of scanLine(added.path, added.text)) {
      findings.push({ ...context, path: added.path, line: added.line, rule: hit.rule, message: hit.message, text: added.text });
    }
  }
  return findings;
}

/** Paths created (added or renamed-to) in a diff; renames carry no new lines unless edited. */
export function newFiles(diff) {
  const paths = [];
  let created = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --")) created = false;
    else if (raw.startsWith("new file mode")) created = true;
    else if (raw.startsWith("rename to ")) paths.push(raw.slice(10));
    else if (created && raw.startsWith("+++ b/")) { paths.push(raw.slice(6)); created = false; }
  }
  return paths;
}

function stagedFindings(root) {
  const diff = git(root, ["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "-M", "--diff-filter=ACMR"]);
  return findingsFor(addedLines(diff), newFiles(diff), { repo: repoName(root), commit: "staged" });
}

function checkStagedFlyway(root) {
  const paths = git(root, ["--no-replace-objects", "diff", "--cached", "--name-only", "-z",
    "--no-renames", "--ignore-submodules=none", "--ita-invisible-in-index", "--", ...MIGRATION_PATHS]);
  if (!paths.split("\0").some(isActiveMigrationPath)) return 0;
  const profile = profileConfig();
  const gate = gateSettings();
  const backendRole = profile?.roles?.backend;
  if (backendRole) {
    const commonGitDir = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
    const spec = profile.scan?.repos?.[backendRole];
    const configuredRoot = spec?.path ? resolve(spec.path) : join(profile.workspace, backendRole);
    const normalized = (value) => (process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value));
    const remoteOrigin = git(root, ["config", "--local", "--default", "", "--get", "remote.origin.url"]).trim();
    const originExpression = gate.backendOrigin ? new RegExp(gate.backendOrigin) : null;
    const rootMatches = normalized(root) === normalized(configuredRoot);
    const nameMatches = basename(dirname(commonGitDir)) === basename(configuredRoot) || repoName(root) === backendRole;
    if (!rootMatches && !nameMatches && !(originExpression && originExpression.test(remoteOrigin))) return 0;
  }

  const baseRef = gate.baseRef ?? profile?.scan?.ref ?? "main";
  const baseExists = spawnSync("git", ["rev-parse", "--verify", "--quiet", baseRef + "^{commit}"], { cwd: root }).status === 0;
  // Use only the published history already shared with this branch.
  const target = baseExists ? git(root, ["--no-replace-objects", "merge-base", baseRef, "HEAD"]).trim() : "HEAD";
  const result = spawnSync(process.execPath, [FLYWAY_CHECKER, "--repo", root, "--staged", "--target", target], { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 2;
}

const COMMIT_MARK = "\u0001gate-commit ";

/** One `git log -p` over all commits; merges contribute only their combined-diff (conflict) lines. */
function commitsFindings(root, commits) {
  if (!commits.length) return [];
  // --diff-filter=d：纯删除的大提交（如清理 test/results）不输出整份被删内容，否则撑爆 maxBuffer
  const output = git(root, ["log", "--no-walk=unsorted", "-p", "--cc", "-U0", "--no-color", "--no-ext-diff", "-M",
    "--diff-filter=d", "--format=" + COMMIT_MARK + "%H", "--stdin"], commits.join("\n") + "\n");
  const findings = [];
  for (const chunk of output.split(COMMIT_MARK).filter(Boolean)) {
    const sha = chunk.slice(0, chunk.indexOf("\n") >= 0 ? chunk.indexOf("\n") : undefined).trim();
    const diff = chunk.slice(sha.length);
    findings.push(...findingsFor(addedLines(diff), newFiles(diff), { repo: repoName(root), commit: sha.slice(0, 12) }));
  }
  return findings;
}

/** Commits a push would add to the remote, oldest first, for one `<local> <sha> <remote> <sha>` line. */
export function pushCommits(root, remote, localSha, remoteSha) {
  if (ZERO.test(localSha)) return [];
  const exclusions = [];
  if (!ZERO.test(remoteSha) && spawnSync("git", ["cat-file", "-e", remoteSha + "^{commit}"], { cwd: root }).status === 0) {
    exclusions.push(remoteSha);
  } else {
    exclusions.push("--remotes=" + remote);
  }
  return git(root, ["rev-list", "--reverse", localSha, "--not", ...exclusions]).split("\n").filter(Boolean);
}

// ---------- exceptions ----------

export function fingerprint(finding) {
  return createHash("sha256").update(finding.rule + "\0" + finding.path + "\0" + finding.text.trim()).digest("hex").slice(0, 16);
}

export function loadExceptions(file = exceptionsFile(), today = new Date().toISOString().slice(0, 10)) {
  if (!file || !existsSync(file)) return { entries: [], errors: [] };
  const errors = [];
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch (error) { return { entries: [], errors: ["例外清单无法解析: " + error.message] }; }
  const entries = [];
  for (const [index, entry] of (parsed.exceptions ?? []).entries()) {
    const missing = ["rule", "repo", "path", "fingerprint", "owner", "approvedBy", "approvedAt", "expires", "reason"]
      .filter(key => typeof entry[key] !== "string" || !entry[key].trim());
    if (missing.length) { errors.push(`例外 #${index} 缺少字段: ${missing.join(", ")}`); continue; }
    if (entry.expires < today) { errors.push(`例外 #${index}（${entry.repo}:${entry.path}）已于 ${entry.expires} 过期，需重新评审`); continue; }
    const secretPrefix = gateSettings().secretRulePrefix;
    if (secretPrefix && entry.rule.startsWith(secretPrefix)
        && !(entry.synthetic === true && /(^|\/)(src\/test|test|tests|fixtures?)\//.test(entry.path))) {
      errors.push(`例外 #${index}（${entry.repo}:${entry.path}）：秘密类规则只允许登记测试目录下标注 synthetic 的合成材料`);
      continue;
    }
    entries.push(entry);
  }
  return { entries, errors };
}

function applyExceptions(findings, exceptions) {
  return findings.filter(finding => !exceptions.some(entry => entry.rule === finding.rule && entry.repo === finding.repo
    && entry.path === finding.path && entry.fingerprint === fingerprint(finding)));
}

// ---------- reporting ----------

export function formatFinding(finding) {
  const { basis, advice } = secretSettings();
  const where = `${finding.repo}:${finding.path}${finding.line ? ":" + finding.line : ""}`;
  return [
    `[${finding.rule}] ${where}（${finding.commit}）${finding.message}`,
    `  依据：${basis}`,
    `  建议：${advice}`,
    `  类型：静态检查；指纹：${fingerprint(finding)}`,
  ].join("\n");
}

function report(findings, exceptionErrors, label) {
  for (const error of exceptionErrors) console.error("[gate] " + error);
  if (!findings.length) return exceptionErrors.length ? 1 : 0;
  console.error(`[gate] ${label}发现 ${findings.length} 处疑似凭证（只扫描新增行）：`);
  for (const finding of findings) console.error(formatFinding(finding));
  const readme = gateSettings().exceptionsReadme;
  console.error(`[gate] 如确属误报，请修改内容${readme ? `或按 ${readme} 由审批人登记例外` : "或按项目流程登记例外"}；不要用 --no-verify 绕过。`);
  return 1;
}

// ---------- commands ----------

function readStdin() {
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}

function workspaceRepos() {
  const profile = profileConfig();
  if (!profile) throw new Error("缺少项目配置：请设置 AICONTRACT_CONFIG");
  const roots = new Set([resolve(profile.workspace)]);
  for (const [name, spec] of Object.entries(profile.scan?.repos ?? {})) {
    roots.add(spec.path ? resolve(spec.path) : join(profile.workspace, name));
  }
  return [...roots];
}

function install(force) {
  const hooks = hooksDir();
  const workspace = profileConfig().workspace;
  let failed = false;
  for (const root of workspaceRepos()) {
    const path = relative(workspace, root) || ".";
    if (!existsSync(join(root, ".git"))) { console.log(`skip ${path}: not checked out`); continue; }
    const current = spawnSync("git", ["config", "--local", "core.hooksPath"], { cwd: root, encoding: "utf8" }).stdout.trim();
    if (current && current !== hooks && !force) {
      console.error(`refuse ${path}: core.hooksPath already ${current} (use --force to replace)`);
      failed = true;
      continue;
    }
    git(root, ["config", "--local", "core.hooksPath", hooks]);
    console.log(`installed ${path}`);
  }
  return failed ? 1 : 0;
}

function uninstall() {
  const hooks = hooksDir();
  const workspace = profileConfig().workspace;
  for (const root of workspaceRepos()) {
    const path = relative(workspace, root) || ".";
    if (!existsSync(join(root, ".git"))) continue;
    const current = spawnSync("git", ["config", "--local", "core.hooksPath"], { cwd: root, encoding: "utf8" }).stdout.trim();
    if (current === hooks) { git(root, ["config", "--local", "--unset", "core.hooksPath"]); console.log(`removed ${path}`); }
  }
  return 0;
}

function status() {
  const hooks = hooksDir();
  const workspace = profileConfig().workspace;
  for (const root of workspaceRepos()) {
    const path = relative(workspace, root) || ".";
    if (!existsSync(join(root, ".git"))) { console.log(`${path}: not checked out`); continue; }
    const current = spawnSync("git", ["config", "--local", "core.hooksPath"], { cwd: root, encoding: "utf8" }).stdout.trim();
    console.log(`${path}: ${current === hooks ? "installed" : current ? "other hooksPath " + current : "not installed"}`);
  }
  return 0;
}

function prePush(cwd, remote, stdin) {
  const root = repoRoot(cwd);
  const { entries, errors } = loadExceptions();
  const findings = [];
  const seen = new Set();
  for (const line of stdin.split("\n").filter(Boolean)) {
    const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
    if (ZERO.test(localSha)) { console.error(`[gate] 删除 ${remoteRef}：无需扫描`); continue; }
    const commits = pushCommits(root, remote, localSha, remoteSha).filter(commit => !seen.has(commit));
    commits.forEach(commit => seen.add(commit));
    findings.push(...commitsFindings(root, commits).map(finding => ({ ...finding, ref: localRef })));
  }
  return report(applyExceptions(findings, entries), errors, `推送 ${seen.size} 个提交，`);
}

function scanRange(cwd, range) {
  const root = repoRoot(cwd);
  const { entries, errors } = loadExceptions();
  const commits = git(root, ["rev-list", "--reverse", range]).split("\n").filter(Boolean);
  const findings = commitsFindings(root, commits);
  const code = report(applyExceptions(findings, entries), errors, `扫描 ${commits.length} 个提交，`);
  if (!code) console.log(`[gate] ${repoName(root)} ${range}：${commits.length} 个提交未发现疑似凭证`);
  return code;
}

function main(argv) {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "install": return install(rest.includes("--force"));
      case "uninstall": return uninstall();
      case "status": return status();
      case "pre-commit": {
        const root = repoRoot(process.cwd());
        const { entries, errors } = loadExceptions();
        return report(applyExceptions(stagedFindings(root), entries), errors, "暂存区") || checkStagedFlyway(root);
      }
      case "pre-push": return prePush(process.cwd(), rest[0] ?? "origin", readStdin());
      case "scan": return rest[0] ? scanRange(process.cwd(), rest[0]) : usage();
      default: return usage();
    }
  } catch (error) {
    console.error("[gate] " + error.message);
    return 2;
  }
}

function usage() {
  console.error("Usage: node src/tools/gate.mjs <install [--force]|uninstall|status|pre-commit|pre-push <remote> <url>|scan <range>>");
  return 2;
}

// Compare real paths: a symlinked location (e.g. macOS /var -> /private/var) must still run main().
const invokedDirectly = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (invokedDirectly) {
  process.exit(main(process.argv.slice(2)));
}
