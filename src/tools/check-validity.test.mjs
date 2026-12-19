import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const tool = resolve(dirname(fileURLToPath(import.meta.url)), "check-validity.mjs");

const RULE_MODULE = `export const checks = [
  {
    id: "V01-sample-exclusive-end",
    severity: "block",
    title: "fixed-date expiry must use an exclusive end",
    question: "Does the fixed-date path convert the last usable day to the next day?",
    run: ({ require }) => require(
      "api",
      "src/main/java/Example.java",
      /plusDays\\(1\\)/,
      "fixed-date conversion is missing"
    )
  },
  {
    id: "V02-sample-review-end-of-day",
    severity: "review",
    title: "end-of-day conversion needs review",
    question: "Is the end-of-day conversion intentional?",
    run: ({ selected, lines, finding }) => {
      const file = "src/main/java/Policy.java";
      if (!selected("engine")) return [];
      return lines("engine", file, /atTime\\(23, 59/)
        .filter((match) => !match.line.includes("validity-allow:"))
        .map((match) => finding("engine", file, match, "review this end-of-day conversion"));
    }
  }
];
`;

function write(root, file, text) {
  const absolute = join(root, file);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, text);
}

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "validity-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, "api/src/main/java/Example.java",
    options.blockMissing ? "class Example { boolean f(){ return base.plusDays(0); } }\n" : "class Example { boolean f(){ return base.plusDays(1); } }\n");
  write(root, "engine/src/main/java/Policy.java",
    options.reviewMissing ? "class Policy { Object f(){ return base; } }\n"
      : "class Policy {\n  Object a(){ return base.atTime(23, 59, 59); }\n  Object b(){ return base.atTime(23, 59, 59); } // validity-allow: reviewed\n}\n");
  write(root, "rules.mjs", options.ruleSource ?? RULE_MODULE);
  write(root, "aicontract.config.json", JSON.stringify({
    workspace: ".",
    scan: { repos: { api: { kind: "java" }, engine: { kind: "java" } } },
    checks: { validity: { module: options.module ?? "rules.mjs" } },
  }, null, 2));
  return root;
}

function run(root, args = []) {
  const result = spawnSync(process.execPath, [tool, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, AICONTRACT_CONFIG: join(root, "aicontract.config.json") },
  });
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    // Tests that expect usage errors do not necessarily print JSON.
  }
  return { ...result, report };
}

test("reports review findings without failing unless strict", (t) => {
  const root = fixture(t);
  const result = run(root, ["--json"]);
  assert.equal(result.status, 0);
  assert.equal(result.report.findings.length, 1);
  assert.equal(result.report.findings[0].check.id, "V02-sample-review-end-of-day");
  assert.equal(result.report.findings[0].check.severity, "review");
  assert.equal(result.report.findings[0].repo, "engine");
  assert.equal(result.report.findings[0].lineNumber, 2);
  assert.deepEqual(result.report.results.map((entry) => entry.repo).sort(), ["api", "engine"]);
  assert.deepEqual(result.report.errors, []);

  const strict = run(root, ["--json", "--strict"]);
  assert.equal(strict.status, 1);
  assert.equal(strict.report.errors.length, 0);
});

test("missing required expiry patterns block and include the check metadata", (t) => {
  const root = fixture(t, { blockMissing: true, reviewMissing: true });
  const result = run(root, ["--json"]);
  assert.equal(result.status, 1);
  assert.equal(result.report.findings.length, 1);
  const finding = result.report.findings[0];
  assert.equal(finding.check.id, "V01-sample-exclusive-end");
  assert.equal(finding.check.severity, "block");
  assert.equal(finding.repo, "api");
  assert.match(finding.message, /fixed-date conversion is missing/);
  assert.equal(finding.lineNumber, 1);
});

test("filters checks and rejects unknown check IDs", (t) => {
  const root = fixture(t, { blockMissing: true });
  const filtered = run(root, ["--json", "--check", "V02-sample-review-end-of-day"]);
  assert.equal(filtered.status, 0);
  assert.deepEqual(filtered.report.findings.map((finding) => finding.check.id), ["V02-sample-review-end-of-day"]);

  const unknown = run(root, ["--check", "V99-missing"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /未知检查项/);
});

test("supports repository overrides and rejects an empty repository set", (t) => {
  const root = fixture(t, { reviewMissing: true });
  const onlyApi = run(root, ["--json", "--repo", join(root, "api")]);
  assert.equal(onlyApi.status, 0);
  assert.deepEqual(onlyApi.report.results.map((entry) => entry.repo), ["api"]);
  assert.equal(onlyApi.report.findings.length, 0);

  const missing = run(root, ["--json", "--repo", join(root, "does-not-exist")]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /没有可扫描的仓库/);
});

test("requires a configured rule module and fails cleanly when a rule throws", (t) => {
  const noModule = fixture(t);
  const config = JSON.parse(readFileSync(join(noModule, "aicontract.config.json"), "utf8"));
  config.checks.validity.module = "missing-rules.mjs";
  write(noModule, "aicontract.config.json", JSON.stringify(config, null, 2));
  const missing = run(noModule, ["--json"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /有效性规则模块不存在/);

  const broken = fixture(t, {
    ruleSource: "export const checks = [{ id: 'V99-broken', severity: 'block', run() { throw new Error('boom'); } }];\n",
  });
  const result = run(broken, ["--json"]);
  assert.equal(result.status, 2);
  assert.equal(result.report.errors[0].checkId, "V99-broken");
  assert.equal(result.report.errors[0].message, "boom");
});
