import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigError, loadConfig } from '../src/config.mjs';

function tempProject(t, text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aicontract-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'aicontract.config.json');
  fs.writeFileSync(file, text);
  return { root, file };
}

const baseConfig = {
  workspace: '.',
  scan: {
    ref: 'origin/main',
    repos: {
      api: { kind: 'java', api: true },
      backend: { kind: 'java', migrations: 'src/main/resources/db/migration' },
      engine: { kind: 'java', contractModule: 'contract' },
      umbrella: { kind: 'umbrella' },
      docs: { kind: 'docs' },
    },
  },
};

test('loads relative paths and derives repository roles', (t) => {
  const { root, file } = tempProject(t, JSON.stringify(baseConfig, null, 2));
  const loaded = loadConfig(file);
  const config = loaded.config;

  assert.equal(loaded.file, file);
  assert.equal(config.workspace, root);
  assert.equal(config.scan.repos.api.kind, 'java');
  assert.equal(config.roles.api, 'api');
  assert.equal(config.roles.backend, 'backend');
  assert.equal(config.roles.engine, 'engine');
  assert.equal(config.roles.umbrella, 'umbrella');
  assert.equal(config.roles.contractRepo, 'engine');
  assert.equal(config.roles.contractModule, 'contract');
  assert.equal(config.checks.api.apiDir, path.join(root, 'api'));
  assert.equal(config.checks.api.docsDir, path.join(root, 'docs'));
  assert.equal(config.checks.api.contractDir, path.join(root, 'api', 'src', 'test', 'resources', 'contracts'));
});

test('accepts a UTF-8 BOM and rejects an explicit unknown role', (t) => {
  const { file } = tempProject(t, `\uFEFF${JSON.stringify(baseConfig)}`);
  assert.equal(loadConfig(file).config.roles.api, 'api');

  const bad = structuredClone(baseConfig);
  bad.roles = { api: 'missing-repo' };
  const { file: badFile } = tempProject(t, JSON.stringify(bad));
  assert.throws(() => loadConfig(badFile), (error) =>
    error instanceof ConfigError && /unknown repository/.test(error.message));
});

test('reports missing and invalid config files clearly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicontract-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => loadConfig(path.join(dir, 'missing.json')), (error) =>
    error instanceof ConfigError && /Config file not found/.test(error.message));

  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{');
  assert.throws(() => loadConfig(bad), (error) =>
    error instanceof ConfigError && /not valid JSON/.test(error.message));
});

