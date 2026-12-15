import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveLayout } from "./api-contract-layout.mjs";
import { resetProfileCache } from "./config.mjs";

function withProfile(t, checks) {
  const root = mkdtempSync(join(tmpdir(), "contract-profile-"));
  const config = join(root, "profile.json");
  writeFileSync(config, JSON.stringify({ workspace: ".", checks }, null, 2));
  const previous = process.env.AICONTRACT_CONFIG;
  process.env.AICONTRACT_CONFIG = config;
  resetProfileCache();
  t.after(() => {
    if (previous === undefined) delete process.env.AICONTRACT_CONFIG;
    else process.env.AICONTRACT_CONFIG = previous;
    resetProfileCache();
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("API layout reads the optional profile and never invents a repository default", (t) => {
  const root = withProfile(t, {
    api: {
      apiDir: "api",
      docsDir: "docs",
      contractDir: "contracts",
      prefix: "/api/v1",
      reference: "docs/reference.md",
      external: "docs/external.md",
      anchor: { repo: "api", branch: "main" },
      contractPaths: ["src/main/java"],
      toolsRepo: "tools",
      toolsPaths: ["src"],
      errorCodePattern: "[A-Z]\\d{3}",
    },
  });
  const layout = resolveLayout();
  assert.equal(layout.apiDir, join(root, "api"));
  assert.equal(layout.docsDir, join(root, "docs"));
  assert.equal(layout.contractDir, join(root, "contracts"));
  assert.equal(layout.reference, join(root, "docs", "reference.md"));
  assert.equal(layout.external, join(root, "docs", "external.md"));
  assert.equal(layout.prefix, "/api/v1");
  assert.deepEqual(layout.anchor, { repo: "api", branch: "main", pattern: undefined });
  assert.deepEqual(layout.contractPaths, ["src/main/java"]);
  assert.equal(layout.toolsRepo, join(root, "tools"));
  assert.equal(layout.errorCodePattern, "[A-Z]\\d{3}");
});

test("API layout has no built-in workspace paths without flags or a profile", () => {
  const previous = process.env.AICONTRACT_CONFIG;
  delete process.env.AICONTRACT_CONFIG;
  resetProfileCache();
  const layout = resolveLayout();
  assert.equal(layout.apiDir, undefined);
  assert.equal(layout.docsDir, undefined);
  assert.equal(layout.contractDir, undefined);
  assert.equal(layout.reference, undefined);
  assert.equal(layout.prefix, undefined);
  if (previous !== undefined) process.env.AICONTRACT_CONFIG = previous;
  resetProfileCache();
});
