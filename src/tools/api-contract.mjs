#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  git,
  invokedDirectly,
  isFullSha,
  parseOptions,
  readJson,
  readText,
  resolveLayout,
  sha256,
} from "./api-contract-layout.mjs";
import { findAnchor, replaceAnchor } from "./check-contract-anchor.mjs";

const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));

function digest(values) {
  const hash = createHash("sha256");
  for (const value of values) hash.update(value).update("\n");
  return `sha256:${hash.digest("hex")}`;
}

function routeLabel(route) {
  return `${route.method} ${route.path}`;
}

function docsGitPaths(layout) {
  const files = [layout.reference, layout.external, layout.errors, layout.lock, layout.coverage].filter(Boolean);
  return [...new Set(files.map((file) => relative(layout.docsDir, file)).filter((file) => file && !file.startsWith("..") && !isAbsolute(file)))];
}

export function documentedContractVersion(markdown) {
  return /\*\*版本：\*\*\s*(v[0-9]+(?:\.[0-9]+)*)/.exec(markdown)?.[1] ?? null;
}

export function testClassEvidence(apiDir, className) {
  const report = join(apiDir, "target", "surefire-reports", `TEST-${className}.xml`);
  if (!existsSync(report)) return { passed: false, issue: `缺少测试报告：${className}` };
  const xml = readFileSync(report, "utf8");
  const suite = /<testsuite\b[^>]*>/.exec(xml)?.[0];
  const attributes = {};
  for (const match of (suite ?? "").matchAll(/([A-Za-z-]+)="([^"]*)"/g)) attributes[match[1]] = match[2];
  const tests = Number(attributes.tests ?? 0);
  const failures = Number(attributes.failures ?? 0);
  const errors = Number(attributes.errors ?? 0);
  const skipped = Number(attributes.skipped ?? 0);
  const passed = tests > 0 && failures === 0 && errors === 0 && skipped === 0;
  return {
    passed,
    issue: passed ? null : `测试报告未通过：${className} tests=${tests} failures=${failures} errors=${errors} skipped=${skipped}`,
    report,
    verifiedAt: statSync(report).mtime.toISOString(),
  };
}

export function loadBehaviorEvidence(layout) {
  const directory = join(layout.contractDir, "behavior");
  if (!existsSync(directory)) return { files: [], byRoute: new Map(), sha256: null, issues: [] };
  const files = readdirSync(directory).filter((name) => name.endsWith(".json")).sort();
  const byRoute = new Map();
  const issues = [];
  const hashes = [];
  for (const name of files) {
    const path = join(directory, name);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const classNames = new Set();
    const verifiedBy = new Set();
    const coverageStatus = {};
    const manifestIssues = [];
    for (const category of ["normal", "missing", "wrongType", "unknownField", "boundary", "replay"]) {
      const references = manifest.coverage?.[category] ?? [];
      let categoryPassed = references.length > 0;
      for (const reference of references) {
        const className = reference.split("#")[0];
        classNames.add(className);
        verifiedBy.add(className.split(".").at(-1));
        const evidence = testClassEvidence(layout.apiDir, className);
        if (!evidence.passed) {
          categoryPassed = false;
          manifestIssues.push(`${category}: ${evidence.issue}`);
        }
      }
      coverageStatus[category] = categoryPassed ? "passed" : "unverified";
    }
    const verified = Object.values(coverageStatus).every((status) => status === "passed");
    byRoute.set(`${manifest.method} ${manifest.path}`, {
      schemaVersion: manifest.schemaVersion,
      unknownFieldPolicy: manifest.unknownFieldPolicy,
      verified,
      coverageStatus,
      verifiedBy: [...verifiedBy].sort(),
      issues: manifestIssues,
    });
    issues.push(...manifestIssues.map((issue) => `${manifest.schemaVersion}: ${issue}`));
    hashes.push(`${name}:${sha256(path)}`);
  }
  return {
    files,
    byRoute,
    sha256: files.length > 0 ? digest(hashes).slice("sha256:".length) : null,
    issues,
  };
}

export function buildCoverage(inventory, apiCommit, surface = null, behavior = null) {
  const documented = surface
    ? new Set((surface.routes ?? []).filter((route) => route.documented).map(routeLabel))
    : null;
  const routes = [];
  let documentedRoutes = 0;
  let partialRequestRoutes = 0;
  let partialResponseRoutes = 0;
  let routesWithoutResponseSchema = 0;
  let behaviorVerifiedRoutes = 0;
  for (const route of inventory.routes ?? []) {
    if (documented && !documented.has(routeLabel(route))) continue;
    documentedRoutes += 1;
    const gaps = [];
    if (route.request?.partial) {
      partialRequestRoutes += 1;
      gaps.push("request-dynamic-schema");
    }
    if (route.response?.partial) {
      partialResponseRoutes += 1;
      gaps.push("response-partial-schema");
    }
    if (!route.response) {
      routesWithoutResponseSchema += 1;
      gaps.push("response-unresolved-generic");
    }
    if (gaps.length > 0) {
      const evidence = behavior?.byRoute.get(routeLabel(route));
      if (evidence?.verified) behaviorVerifiedRoutes += 1;
      routes.push({
        method: route.method,
        path: route.path,
        gaps,
        behaviorContract: evidence?.verified ? "verified" : "required",
        ...(evidence ? {
          schemaVersion: evidence.schemaVersion,
          unknownFieldPolicy: evidence.unknownFieldPolicy,
          coverageStatus: evidence.coverageStatus,
          verifiedBy: evidence.verifiedBy,
          issues: evidence.issues,
        } : {}),
      });
    }
  }
  return {
    schemaVersion: 1,
    apiCommit,
    summary: {
      routes: (inventory.routes ?? []).length,
      documentedRoutes,
      partialRequestRoutes,
      partialResponseRoutes,
      routesWithoutResponseSchema,
      behaviorRequiredRoutes: routes.length,
      behaviorVerifiedRoutes,
    },
    routes,
  };
}

export function evaluateLock(state) {
  const problems = [];
  const { lock, candidateHead, anchor, contractVersion } = state;
  if (lock.schemaVersion !== 1) problems.push("契约锁 schemaVersion 必须为 1");
  if (!isFullSha(lock.apiCommit)) problems.push("契约锁 apiCommit 必须是 40 位完整 SHA");
  if (!isFullSha(candidateHead)) problems.push("候选 API HEAD 必须是 40 位完整 SHA");
  if (!lock.contractVersion || lock.contractVersion !== contractVersion) {
    problems.push(`契约锁版本 ${lock.contractVersion ?? "缺失"} 与文档版本 ${contractVersion ?? "缺失"} 不一致`);
  }
  if (!anchor || !lock.apiCommit?.startsWith(anchor)) {
    problems.push(`正文证据锚 ${anchor ?? "缺失"} 与契约锁 ${lock.apiCommit ?? "缺失"} 不一致`);
  }
  if (!state.lockCommitResolves) problems.push(`契约锁提交 ${lock.apiCommit} 在 API 仓不可解析`);
  if (!state.lockCommitIsAncestor) problems.push(`契约锁提交 ${lock.apiCommit} 不是候选 HEAD ${candidateHead} 的祖先`);
  if (lock.apiTree !== state.lockCommitTree) problems.push("契约锁 apiTree 与 apiCommit 的实际提交树不一致");
  const expected = {
    surfaceSha256: state.surfaceSha256,
    fieldsSha256: state.fieldsSha256,
    coverageSha256: state.coverageSha256,
    ...(state.behaviorSha256 ? { behaviorSha256: state.behaviorSha256 } : {}),
  };
  for (const [name, value] of Object.entries(expected)) {
    if (!/^[0-9a-f]{64}$/.test(lock[name] ?? "")) problems.push(`契约锁 ${name} 缺失或格式错误`);
    else if (lock[name] !== value) problems.push(`契约锁 ${name} 与当前文件摘要不一致`);
  }
  const expectedDigest = digest([
    state.surfaceSha256,
    state.fieldsSha256,
    state.coverageSha256,
    ...(state.behaviorSha256 ? [state.behaviorSha256] : []),
  ]);
  if (lock.contractDigest !== expectedDigest) problems.push("契约锁 contractDigest 与清单摘要不一致");
  if ((state.dirty ?? []).length > 0) {
    problems.push(`API 工作区有未提交契约改动：${state.dirty.join("、")}`);
  }
  if (state.ci && !isFullSha(state.docsSha)) problems.push("CI 必须通过 --docs-sha 固定完整 docs 提交");
  if (state.ci && state.docsSha !== state.actualDocsHead) {
    problems.push(`CI docs 提交 ${state.docsSha} 与实际 docs HEAD ${state.actualDocsHead} 不一致`);
  }
  if (state.ci && (state.docsDirty ?? []).length > 0) {
    problems.push("CI docs 工作区必须干净");
  }
  if (state.ci && state.toolsConfigured !== false) {
    if (!isFullSha(state.toolsSha)) problems.push("CI 必须通过 --tools-sha 固定完整工具提交");
    if (state.toolsSha !== state.actualToolsHead) {
      problems.push(`CI 工具提交 ${state.toolsSha} 与实际工具 HEAD ${state.actualToolsHead} 不一致`);
    }
    if ((state.toolsDirty ?? []).length > 0) problems.push("CI 工具工作区必须干净");
  }
  return problems;
}

function statusLines(repo, paths) {
  const result = git(repo, ["status", "--porcelain", "--", ...paths]).output;
  return result ? result.split("\n").filter(Boolean) : [];
}

function lockState(layout, options) {
  const lock = readJson(layout.lock, "契约锁");
  const markdown = readText(layout.reference, "权威契约");
  const candidateHead = git(layout.apiDir, ["rev-parse", "HEAD"]).output;
  const lockCommitTree = git(layout.apiDir, ["show", "-s", "--format=%T", lock.apiCommit], true).output;
  const toolsConfigured = Boolean(layout.toolsRepo);
  const actualToolsHead = toolsConfigured ? git(layout.toolsRepo, ["rev-parse", "HEAD"], true).output : "";
  const state = {
    lock,
    candidateHead,
    lockCommitTree,
    lockCommitResolves: git(layout.apiDir, ["cat-file", "-e", `${lock.apiCommit}^{commit}`], true).ok,
    lockCommitIsAncestor: git(layout.apiDir, ["merge-base", "--is-ancestor", lock.apiCommit, "HEAD"], true).ok,
    anchor: findAnchor(markdown, layout.anchor)?.sha ?? null,
    contractVersion: documentedContractVersion(markdown),
    surfaceSha256: sha256(layout.surface),
    fieldsSha256: sha256(layout.fields),
    coverageSha256: sha256(layout.coverage),
    behaviorSha256: loadBehaviorEvidence(layout).sha256,
    dirty: statusLines(layout.apiDir, layout.contractPaths),
    ci: Boolean(options.ci),
    docsSha: options.docsSha,
    actualDocsHead: git(layout.docsDir, ["rev-parse", "HEAD"]).output,
    docsDirty: statusLines(layout.docsDir, docsGitPaths(layout)),
    toolsSha: options.toolsSha,
    actualToolsHead,
    toolsDirty: toolsConfigured && layout.toolsPaths.length
      ? statusLines(layout.toolsRepo, layout.toolsPaths)
      : [],
    toolsConfigured,
  };
  return { state, problems: evaluateLock(state) };
}

function checkerArgs(layout) {
  const args = [
    "--json",
    "--api-dir", layout.apiDir,
    "--docs-dir", layout.docsDir,
    "--contract-dir", layout.contractDir,
  ];
  const pairs = [
    ["--surface", layout.surface],
    ["--fields", layout.fields],
    ["--reference", layout.reference],
    ["--external", layout.external],
    ["--errors", layout.errors],
    ["--prefix", layout.prefix],
    ["--anchor-repo", layout.anchor?.repo],
    ["--anchor-branch", layout.anchor?.branch],
    ["--error-code-pattern", layout.errorCodePattern],
    ["--error-appendix", layout.errorAppendix],
  ];
  for (const [flag, value] of pairs) if (value !== undefined && value !== null) args.push(flag, String(value));
  for (const file of layout.contractPaths ?? []) args.push("--contract-path", file);
  return args;
}

function runChecker(script, layout) {
  const result = spawnSync(process.execPath, [join(TOOLS_DIR, script), ...checkerArgs(layout)], {
    encoding: "utf8",
  });
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    report = { problems: [result.stdout || result.stderr || "检查器没有返回 JSON"] };
  }
  const problems = [...(report.problems ?? report.findings ?? [])];
  if (result.status !== 0 && problems.length === 0) problems.push(`检查器退出码 ${result.status} 未提供问题说明`);
  return { script, exitCode: result.status, report, problems };
}

function verify(layout, options) {
  if (!layout.apiDir || !layout.docsDir || !layout.contractDir) {
    throw new Error("缺少 API 目录配置：请在 checks.api 或 --api-dir/--docs-dir/--contract-dir 指定");
  }
  if (layout.prefix === undefined || layout.prefix === null) {
    throw new Error("缺少 API 前缀配置：请在 checks.api.prefix 设置，或传入 --prefix");
  }
  if (!layout.anchor?.repo || !layout.anchor?.branch) {
    throw new Error("缺少 API 锚点配置：请在 checks.api.anchor.repo/branch 设置");
  }
  if (!layout.contractPaths?.length) {
    throw new Error("缺少契约路径配置：请在 checks.api.contractPaths 设置");
  }
  const lock = lockState(layout, options);
  const inventory = readJson(layout.fields, "字段清单");
  const behavior = loadBehaviorEvidence(layout);
  const expectedCoverage = buildCoverage(inventory, lock.state.lock.apiCommit, readJson(layout.surface, "路由清单"), behavior);
  const actualCoverage = readJson(layout.coverage, "契约覆盖清单");
  const coverageProblems = [
    ...(JSON.stringify(expectedCoverage) === JSON.stringify(actualCoverage)
      ? []
      : ["契约覆盖清单与字段清单、行为证据或锁定提交不一致，请重新执行 lock"]),
    ...behavior.issues,
  ];
  const checks = [
    runChecker("check-api-reference.mjs", layout),
    runChecker("check-api-contract-fields.mjs", layout),
    runChecker("check-contract-anchor.mjs", layout),
  ];
  const problems = [
    ...lock.problems,
    ...coverageProblems,
    ...checks.flatMap((check) => check.problems.map((problem) => `${check.script}: ${problem}`)),
  ];
  return {
    schemaVersion: 1,
    status: problems.length === 0 ? "passed" : "failed",
    apiCommit: lock.state.candidateHead,
    lockedApiCommit: lock.state.lock.apiCommit,
    docsCommit: lock.state.actualDocsHead,
    docsContractVersion: lock.state.contractVersion,
    contractDigest: lock.state.lock.contractDigest,
    behaviorSha256: behavior.sha256,
    docsSha: options.docsSha,
    toolsSha: options.toolsSha ?? lock.state.actualToolsHead,
    ci: Boolean(options.ci),
    coverage: actualCoverage.summary,
    lockProblems: lock.problems,
    coverageProblems,
    checks,
    problems,
  };
}

function lock(layout, options) {
  if (options.ci) throw new Error("CI 模式只允许 verify，不允许改写契约锁");
  if (!layout.apiDir || !layout.docsDir || !layout.contractDir) {
    throw new Error("缺少 API 目录配置：请在 checks.api 或 --api-dir/--docs-dir/--contract-dir 指定");
  }
  if (!layout.anchor?.repo || !layout.anchor?.branch) {
    throw new Error("缺少 API 锚点配置：请在 checks.api.anchor.repo/branch 设置");
  }
  if (!layout.contractPaths?.length) {
    throw new Error("缺少契约路径配置：请在 checks.api.contractPaths 设置");
  }
  const dirty = statusLines(layout.apiDir, layout.contractPaths);
  if (dirty.length > 0) throw new Error(`API 工作区有未提交契约改动：${dirty.join("、")}`);
  const apiCommit = git(layout.apiDir, ["rev-parse", "HEAD"]).output;
  const apiTree = git(layout.apiDir, ["rev-parse", "HEAD^{tree}"]).output;
  const headDate = git(layout.apiDir, ["show", "-s", "--format=%cs", "HEAD"]).output;
  const shortHead = apiCommit.slice(0, 7);
  const reference = readText(layout.reference, "权威契约");
  const contractVersion = documentedContractVersion(reference);
  if (!contractVersion) throw new Error("api-reference.md 缺少 **版本：** vX.Y 声明");
  writeFileSync(layout.reference, replaceAnchor(reference, shortHead, headDate, layout.anchor));

  const behavior = loadBehaviorEvidence(layout);
  const coverage = buildCoverage(readJson(layout.fields, "字段清单"), apiCommit, readJson(layout.surface, "路由清单"), behavior);
  writeFileSync(layout.coverage, JSON.stringify(coverage, null, 2) + "\n");
  const surfaceSha256 = sha256(layout.surface);
  const fieldsSha256 = sha256(layout.fields);
  const coverageSha256 = sha256(layout.coverage);
  const behaviorSha256 = behavior.sha256;
  const value = {
    schemaVersion: 1,
    apiCommit,
    apiTree,
    contractVersion,
    contractDigest: digest([surfaceSha256, fieldsSha256, coverageSha256, ...(behaviorSha256 ? [behaviorSha256] : [])]),
    surfaceSha256,
    fieldsSha256,
    coverageSha256,
    ...(behaviorSha256 ? { behaviorSha256 } : {}),
  };
  writeFileSync(layout.lock, JSON.stringify(value, null, 2) + "\n");
  return value;
}

function update(layout, options) {
  if (options.ci) throw new Error("CI 模式不允许重新生成字段清单");
  if (!layout.apiDir) throw new Error("缺少 API 目录配置：请在 checks.api.apiDir 或 --api-dir 指定");
  const generator = layout.fieldsGenerator;
  if (!generator) {
    throw new Error(
      "未配置字段清单生成命令：请在 checks.api.fieldsGenerator 设置 [command, ...args] 或 {command, args, cwd}",
    );
  }
  const command = Array.isArray(generator) ? generator[0] : generator.command;
  const args = Array.isArray(generator) ? generator.slice(1) : (generator.args ?? []);
  const cwd = resolve(layout.apiDir, Array.isArray(generator) ? "." : (generator.cwd ?? "."));
  if (typeof command !== "string" || !command || !Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new Error("checks.api.fieldsGenerator 配置无效：需要 command 字符串和 args 字符串数组");
  }
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
  });
  if (result.error) throw new Error("字段清单生成命令启动失败：" + result.error.message);
  if (result.status !== 0) throw new Error("字段清单生成命令失败");
  console.log("字段清单已重新生成。请评审差异，同步文档与行为证据，再执行 lock 与 verify。");
}

function impact(layout, options) {
  if (!layout.apiDir || !layout.docsDir || !layout.contractDir) {
    throw new Error("缺少 API 目录配置：请在 checks.api 或 --api-dir/--docs-dir/--contract-dir 指定");
  }
  if (!layout.contractPaths?.length) {
    throw new Error("缺少契约路径配置：请在 checks.api.contractPaths 设置");
  }
  const base = options.base ?? layout.baseRef;
  if (!base) throw new Error("缺少比较基线：请传入 --base，或在 checks.api.baseRef 设置");
  const apiChanged = git(layout.apiDir, ["diff", "--name-only", base, "--", ...layout.contractPaths]).output;
  const docsChanged = git(layout.docsDir, ["diff", "--name-only", base, "--", ...docsGitPaths(layout)]).output;
  const untrackedApi = git(layout.apiDir, ["ls-files", "--others", "--exclude-standard", "--", ...layout.contractPaths]).output;
  const untrackedDocs = git(layout.docsDir, ["ls-files", "--others", "--exclude-standard", "--", ...docsGitPaths(layout)]).output;
  const lines = (value) => value ? value.split("\n").filter(Boolean) : [];
  const apiFiles = [...new Set([...lines(apiChanged), ...lines(untrackedApi)])];
  const docsFiles = [...new Set([...lines(docsChanged), ...lines(untrackedDocs)])];
  return {
    schemaVersion: 1,
    base,
    apiHead: git(layout.apiDir, ["rev-parse", "HEAD"]).output,
    docsHead: git(layout.docsDir, ["rev-parse", "HEAD"]).output,
    apiFiles,
    docsFiles,
    contractChanged: apiFiles.length + docsFiles.length > 0,
    humanReviewRequired: apiFiles.length + docsFiles.length > 0,
    requiredFollowUp: apiFiles.length > 0
      ? ["surface-and-fields", "behavior-tests", "reference-and-external-docs", "error-catalog", "lock-and-fixed-pair-verification"]
      : docsFiles.length > 0
        ? ["behavior-evidence-review", "lock-and-fixed-pair-verification"]
        : [],
  };
}

function writeReport(path, report) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(report, null, 2) + "\n");
}

function main(argv) {
  const options = parseOptions(argv);
  const [command] = options._;
  if (!["impact", "update", "verify", "lock"].includes(command)) {
    throw new Error("用法：api-contract.mjs <impact|update|verify|lock> [--api-dir DIR --docs-dir DIR --contract-dir DIR --docs-sha SHA --tools-sha SHA --base REF --report FILE --json --ci]");
  }
  const layout = resolveLayout(options);
  const report = command === "verify"
    ? verify(layout, options)
    : command === "lock"
      ? lock(layout, options)
      : command === "impact"
        ? impact(layout, options)
        : update(layout, options) ?? { status: "updated" };
  writeReport(options.report, report);
  console.log(JSON.stringify(report, null, 2));
  return report.status === "failed" ? 1 : 0;
}

if (invokedDirectly(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
}
