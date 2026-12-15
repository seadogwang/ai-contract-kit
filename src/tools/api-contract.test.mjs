import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildCoverage, documentedContractVersion, evaluateLock } from "./api-contract.mjs";
import { parseOptions, resolveLayout } from "./api-contract-layout.mjs";

const API_SHA = "1".repeat(40);
const CANDIDATE_SHA = "2".repeat(40);
const TOOLS_SHA = "3".repeat(40);
const DOCS_SHA = "6".repeat(40);

function contractDigest(values) {
  const hash = createHash("sha256");
  for (const value of values) hash.update(value).update("\n");
  return `sha256:${hash.digest("hex")}`;
}

function validState() {
  const surfaceSha256 = "a".repeat(64);
  const fieldsSha256 = "b".repeat(64);
  const coverageSha256 = "c".repeat(64);
  const behaviorSha256 = "d".repeat(64);
  return {
    lock: {
      schemaVersion: 1,
      apiCommit: API_SHA,
      apiTree: "4".repeat(40),
      contractVersion: "v1.34",
      contractDigest: contractDigest([surfaceSha256, fieldsSha256, coverageSha256, behaviorSha256]),
      surfaceSha256,
      fieldsSha256,
      coverageSha256,
      behaviorSha256,
    },
    candidateHead: CANDIDATE_SHA,
    candidateTree: "5".repeat(40),
    lockCommitTree: "4".repeat(40),
    lockCommitResolves: true,
    lockCommitIsAncestor: true,
    anchor: API_SHA.slice(0, 7),
    contractVersion: "v1.34",
    surfaceSha256,
    fieldsSha256,
    coverageSha256,
    behaviorSha256,
    dirty: [],
    ci: true,
    docsSha: DOCS_SHA,
    actualDocsHead: DOCS_SHA,
    docsDirty: [],
    toolsSha: TOOLS_SHA,
    actualToolsHead: TOOLS_SHA,
    toolsDirty: [],
  };
}

test("parseOptions 支持独立仓库与固定工具提交", () => {
  const options = parseOptions([
    "verify",
    "--api-dir", "/tmp/api",
    "--docs-dir=/tmp/docs",
    "--contract-dir", "/tmp/contracts",
    "--docs-sha", DOCS_SHA,
    "--tools-sha", TOOLS_SHA,
    "--ci",
    "--json",
  ]);
  const layout = resolveLayout(options);
  assert.equal(layout.apiDir, path.resolve("/tmp/api"));
  assert.equal(layout.docsDir, path.resolve("/tmp/docs"));
  assert.equal(layout.surface, path.join(path.resolve("/tmp/contracts"), "api-surface.json"));
  assert.equal(options.docsSha, DOCS_SHA);
  assert.equal(options.toolsSha, TOOLS_SHA);
  assert.equal(options.ci, true);
});

test("buildCoverage 逐路由列出动态请求与泛型响应缺口", () => {
  const coverage = buildCoverage({ routes: [
    { method: "POST", path: "/dynamic", request: { partial: true } },
    { method: "GET", path: "/generic" },
    { method: "GET", path: "/partial", response: { partial: true } },
    { method: "GET", path: "/typed", response: { fields: [] } },
  ] }, API_SHA);
  assert.equal(coverage.summary.partialRequestRoutes, 1);
  assert.equal(coverage.summary.partialResponseRoutes, 1);
  assert.equal(coverage.summary.routesWithoutResponseSchema, 2);
  assert.equal(coverage.summary.behaviorRequiredRoutes, 3);
  assert.deepEqual(coverage.routes.map((route) => route.path), ["/dynamic", "/generic", "/partial"]);
  assert.deepEqual(coverage.routes[0].gaps, ["request-dynamic-schema", "response-unresolved-generic"]);
});

test("documentedContractVersion 读取权威文档版本", () => {
  assert.equal(documentedContractVersion("**版本：** v1.34（补充说明）"), "v1.34");
  assert.equal(documentedContractVersion("无版本"), null);
});

test("evaluateLock 接受锁定提交之后的非契约提交", () => {
  assert.deepEqual(evaluateLock(validState()), []);
});

test("evaluateLock 拒绝摘要漂移、非祖先提交和锚点错配", () => {
  const state = validState();
  state.lock.fieldsSha256 = "f".repeat(64);
  state.lockCommitIsAncestor = false;
  state.anchor = "0000000";
  const problems = evaluateLock(state);
  assert.ok(problems.some((problem) => problem.includes("fieldsSha256")));
  assert.ok(problems.some((problem) => problem.includes("不是候选 HEAD")));
  assert.ok(problems.some((problem) => problem.includes("正文证据锚")));
});

test("evaluateLock 拒绝未提交契约改动和未固定 CI 工具", () => {
  const state = validState();
  state.dirty = ["src/test/resources/contracts/api-fields.json"];
  state.actualToolsHead = "9".repeat(40);
  state.toolsDirty = ["tools/api-contract.mjs"];
  state.docsDirty = ["api/api-reference.md"];
  const problems = evaluateLock(state);
  assert.ok(problems.some((problem) => problem.includes("未提交契约改动")));
  assert.ok(problems.some((problem) => problem.includes("与实际工具 HEAD")));
  assert.ok(problems.some((problem) => problem.includes("工具工作区必须干净")));
  assert.ok(problems.some((problem) => problem.includes("docs 工作区必须干净")));
});

test("invokedDirectly 识别 file URL 形式的入口", async () => {
  const { invokedDirectly } = await import("./api-contract-layout.mjs");
  const previous = process.argv[1];
  process.argv[1] = fileURLToPath(import.meta.url);
  try {
    assert.equal(invokedDirectly(import.meta.url), true);
  } finally {
    process.argv[1] = previous;
  }
});

test("buildCoverage 只统计已文档化的外部路由", () => {
  const inventory = { routes: [
    { method: "GET", path: "/api/v1/external" },
    { method: "GET", path: "/v1/internal" },
  ] };
  const surface = { routes: [
    { method: "GET", path: "/api/v1/external", documented: true },
    { method: "GET", path: "/v1/internal", documented: false, note: "内部运维" },
  ] };
  const coverage = buildCoverage(inventory, API_SHA, surface);
  assert.equal(coverage.summary.routes, 2);
  assert.equal(coverage.summary.documentedRoutes, 1);
  assert.equal(coverage.summary.routesWithoutResponseSchema, 1);
  assert.deepEqual(coverage.routes.map((route) => route.path), ["/api/v1/external"]);
});

test("testClassEvidence 只接受非零且无失败、错误、跳过的报告", async () => {
  const { testClassEvidence } = await import("./api-contract.mjs");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "behavior-evidence-"));
  try {
    mkdirSync(join(root, "target", "surefire-reports"), { recursive: true });
    const report = join(root, "target", "surefire-reports", "TEST-example.SampleTest.xml");
    writeFileSync(report, '<testsuite tests="3" failures="0" errors="0" skipped="0"></testsuite>');
    assert.equal(testClassEvidence(root, "example.SampleTest").passed, true);
    writeFileSync(report, '<testsuite tests="3" failures="1" errors="0" skipped="0"></testsuite>');
    assert.equal(testClassEvidence(root, "example.SampleTest").passed, false);
    assert.equal(testClassEvidence(root, "example.MissingTest").passed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildCoverage 只在六类证据均通过时标记 verified", () => {
  const inventory = { routes: [{ method: "POST", path: "/dynamic", request: { partial: true } }] };
  const evidence = {
    schemaVersion: "item-create-v1",
    unknownFieldPolicy: { undefinedKeys: "preserve" },
    verified: true,
    coverageStatus: { normal: "passed" },
    verifiedBy: ["ExampleHandlerTest"],
    issues: [],
  };
  const behavior = { byRoute: new Map([["POST /dynamic", evidence]]) };
  const coverage = buildCoverage(inventory, API_SHA, null, behavior);
  assert.equal(coverage.summary.behaviorVerifiedRoutes, 1);
  assert.equal(coverage.routes[0].behaviorContract, "verified");
  assert.deepEqual(coverage.routes[0].coverageStatus, { normal: "passed" });
  evidence.verified = false;
  const unverified = buildCoverage(inventory, API_SHA, null, behavior);
  assert.equal(unverified.summary.behaviorVerifiedRoutes, 0);
  assert.equal(unverified.routes[0].behaviorContract, "required");
});
