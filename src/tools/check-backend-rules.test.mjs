import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const tool = fileURLToPath(new URL("./check-backend-rules.mjs", import.meta.url));

function put(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "backend-rules-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backend = ".rules/backend";
  put(root, `${backend}/README.md`, [
    "# Routes",
    "",
    "| api | [adapter](adapters/api.md) |",
    "| api-contract | [rule](01-baseline.md) |",
    "",
  ].join("\n"));
  put(root, `${backend}/01-baseline.md`, "# Baseline\n\n### R01 Example rule\n\nRule body.\n");
  put(root, `${backend}/adapters/api.md`, "# Adapter\n");
  put(root, ".rules/delivery.md", "# Delivery\n");
  put(root, ".rules/adapter.md", "# Entry\n");
  put(root, ".rules/registry.json", JSON.stringify({
    childRuleEntrypoints: [{ repo: "api", target: "AGENTS.md", source: ".rules/adapter.md" }],
  }));
  put(root, "docs/rules.md", [
    "# Rules",
    "",
    "### R01 Example rule",
    "",
    "[authoritative](../.rules/backend/01-baseline.md#r01-example-rule)",
    "",
  ].join("\n"));
  put(root, "api/AGENTS.md", [
    "<!-- RULES:START -->",
    "[backend](../.rules/backend/README.md)",
    "<!-- RULES:END -->",
    "",
  ].join("\n"));
  const config = join(root, "aicontract.config.json");
  writeFileSync(config, JSON.stringify({
    workspace: ".",
    checks: {
      backendRules: {
        backendDir: backend,
        deliveryFile: ".rules/delivery.md",
        adapterEntry: ".rules/adapter.md",
        index: "docs/rules.md",
        registry: ".rules/registry.json",
        topics: ["01-baseline.md"],
        services: ["api"],
        routes: ["api-contract"],
        routeTopics: [[0]],
        rules: [{ id: "R01", title: "R01 Example rule", topic: 0 }],
        ruleIdPattern: "^R\\d+\\b",
        entryTarget: "AGENTS.md",
        entrySource: ".rules/adapter.md",
        markers: { start: "<!-- RULES:START -->", end: "<!-- RULES:END -->" },
      },
    },
  }));
  return { root, config };
}

function run(root, config, args = ["--root", root]) {
  return spawnSync(process.execPath, [tool, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, AICONTRACT_CONFIG: config },
  });
}

test("rule asset integrity is driven by the configured profile", (t) => {
  const { root, config } = fixture(t);
  const result = run(root, config);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /4 unique bodies, 1 topics, 1 service adapters\/entries, 1 routes/);
});

test("missing profile values fail closed", (t) => {
  const { root, config } = fixture(t);
  const empty = join(root, "empty.config.json");
  writeFileSync(empty, JSON.stringify({ workspace: "." }));
  const result = run(root, empty);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /checks\.backendRules/);
});
