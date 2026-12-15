import test from "node:test";
import assert from "node:assert/strict";

import { evaluate, findAnchor, replaceAnchor } from "./check-contract-anchor.mjs";

const ANCHOR = { repo: "api", branch: "main" };
const DOC = "本版以 `api` main `bd59b5a`（2026-11-19）的 Handler、DTO、测试为证据。";

test("findAnchor picks the configured repository and branch SHA", () => {
  assert.deepEqual(findAnchor(DOC, ANCHOR)?.sha, "bd59b5a");
});

test("findAnchor returns null when the anchor sentence is gone", () => {
  assert.equal(findAnchor("本版以代码为准，无锚点。", ANCHOR), null);
});

test("findAnchor ignores an unrelated SHA in prose", () => {
  assert.equal(findAnchor("同步 api 至 `3f5e580`。", ANCHOR), null);
});

test("replaceAnchor keeps the surrounding sentence", () => {
  assert.equal(replaceAnchor(DOC, "ac5e4d7", undefined, ANCHOR), DOC.replace("bd59b5a", "ac5e4d7"));
});

test("findAnchor also returns the trailing 提交日期", () => {
  assert.equal(findAnchor(DOC, ANCHOR)?.date, "2026-11-19");
});

test("replaceAnchor refreshes both SHA and 提交日期 when a date is given", () => {
  assert.equal(
    replaceAnchor(DOC, "ac5e4d7", "2026-11-21", ANCHOR),
    DOC.replace("bd59b5a", "ac5e4d7").replace("2026-11-19", "2026-11-21"),
  );
});

test("replaceAnchor leaves the 提交日期 alone when no date is given", () => {
  assert.equal(replaceAnchor(DOC, "ac5e4d7", undefined, ANCHOR), DOC.replace("bd59b5a", "ac5e4d7"));
});

test("evaluate flags a stale 提交日期 once the anchor equals HEAD", () => {
  const findings = evaluate({
    anchor: "ac5e4d7",
    shaResolves: true,
    ahead: [],
    dirty: [],
    head: "ac5e4d7",
    anchorDate: "2026-11-19",
    headDate: "2026-11-21",
  });
  assert.equal(findings.length, 1);
  assert.match(findings[0], /提交日期/);
});

test("replaceAnchor throws instead of silently doing nothing", () => {
  assert.throws(() => replaceAnchor("无锚点", "ac5e4d7", undefined, ANCHOR), /证据锚/);
});

test("evaluate is clean when anchor equals HEAD and nothing drifts", () => {
  assert.deepEqual(evaluate({ anchor: "ac5e4d7", shaResolves: true, ahead: [], dirty: [], head: "ac5e4d7" }), []);
});

test("evaluate reports a missing anchor", () => {
  const findings = evaluate({ anchor: null, shaResolves: false, ahead: [], dirty: [], head: "ac5e4d7" });
  assert.equal(findings.length, 1);
  assert.match(findings[0], /缺少证据锚/);
});

test("evaluate stops after an unresolvable SHA", () => {
  const findings = evaluate({ anchor: "9fe0106", shaResolves: false, ahead: [], dirty: [], head: "ac5e4d7" });
  assert.equal(findings.length, 1);
  assert.match(findings[0], /不可解析/);
});

test("evaluate lists the drifting contract paths", () => {
  const findings = evaluate({
    anchor: "bd59b5a",
    shaResolves: true,
    ahead: ["src/main/java/com/example/api/handler/ExampleHandler.java"],
    dirty: [],
    head: "ac5e4d7",
    repo: "api",
    branch: "main",
  });
  assert.equal(findings.length, 1);
  assert.match(findings[0], /落后于 api HEAD `ac5e4d7`/);
  assert.match(findings[0], /ExampleHandler\.java/);
});

test("evaluate still allows an anchor behind HEAD when contracts did not change", () => {
  assert.deepEqual(evaluate({ anchor: "bd59b5a", shaResolves: true, ahead: [], dirty: [], head: "ac5e4d7" }), []);
});

test("evaluate refuses to bless uncommitted contract changes", () => {
  const findings = evaluate({
    anchor: "ac5e4d7",
    shaResolves: true,
    ahead: [],
    dirty: ["src/test/resources/contracts/api-fields.json"],
    head: "ac5e4d7",
  });
  assert.equal(findings.length, 1);
  assert.match(findings[0], /未提交的契约相关改动/);
  assert.match(findings[0], /api-fields\.json/);
});
