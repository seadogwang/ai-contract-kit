import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'bin', 'aicontract.mjs');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function run(args, cwd) {
  const env = { ...process.env };
  delete env.AICONTRACT_CONFIG;
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    env,
  });
}

function tempCwd(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicontract-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('exposes the unified entry point metadata', (t) => {
  const cwd = tempCwd(t);
  const version = run(['--version'], cwd);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), pkg.version);

  const help = run(['--help'], cwd);
  assert.equal(help.status, 0);
  for (const expected of ['scan', 'check', 'contract-consistency', 'api-reference', 'api-contract', 'validity']) {
    assert.match(help.stdout, new RegExp(expected.replaceAll('-', '\\-')));
  }

  const checks = run(['list', 'checks'], cwd);
  assert.equal(checks.status, 0);
  assert.match(checks.stdout, /code-normalization/);
  assert.match(checks.stdout, /flyway/);
  assert.match(checks.stdout, /validity/);
});

test('fails closed with actionable messages for missing input', (t) => {
  const cwd = tempCwd(t);

  const scan = run(['scan', '--step', 'db'], cwd);
  assert.equal(scan.status, 2);
  assert.match(scan.stderr, /Config file not found/);

  const missingCheck = run(['check'], cwd);
  assert.equal(missingCheck.status, 2);
  assert.match(missingCheck.stderr, /Missing check name/);

  const unknown = run(['not-a-command'], cwd);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown command or check/);

  const badConfig = run(['--config', path.join(cwd, 'missing.json'), 'scan'], cwd);
  assert.equal(badConfig.status, 2);
  assert.match(badConfig.stderr, /Config file not found/);
});
