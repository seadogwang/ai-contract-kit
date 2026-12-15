// 步骤 10：为目标仓导出只读 origin/master 快照（git archive），不碰用户本地检出与工作树。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WORKSPACE, SNAPSHOT_DIR, OUT_DIR, REPOS, REF } from '../config.mjs';
import { readJson, writeJson, isDir } from '../lib/util.mjs';

const redact = (s) => String(s || '').replace(/(https?:\/\/)[^@\s/]+@/gi, '$1<redacted>@');

function git(repoPath, args, opts = {}) {
  const res = spawnSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
    timeout: opts.timeout ?? 120000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: redact((res.stderr || '').trim()),
  };
}

function extractArchive(repoPath, sha, destDir, repoName) {
  const parent = path.dirname(destDir);
  fs.mkdirSync(parent, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const tarName = `.${repoName}-${stamp}.tar`;
  const tarPath = path.join(parent, tarName);
  const tmpDir = path.join(parent, `.${repoName}-${stamp}.tmp`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const ar = git(repoPath, ['archive', '--format=tar', '--output', tarPath, sha], { timeout: 180000 });
    if (!ar.ok) throw new Error(`git archive 失败(${repoName}): ${ar.stderr}`);
    // 传相对路径给 tar，避开 Windows 下 bsdtar/msys tar 对盘符冒号的误判
    const untar = spawnSync('tar', ['-xf', `../${tarName}`], { cwd: tmpDir, encoding: 'utf8', timeout: 180000 });
    if (untar.status !== 0 && !isDir(tmpDir)) {
      throw new Error(`tar 解包失败(${repoName}): ${redact(untar.stderr)}`);
    }
    const entries = fs.readdirSync(tmpDir);
    if (!entries.length) throw new Error(`解包结果为空(${repoName}): ${redact(untar.stderr)}`);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, destDir);
    return { tarWarning: untar.status === 0 ? '' : redact((untar.stderr || '').trim()).slice(0, 300) };
  } finally {
    fs.rmSync(tarPath, { force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function runSnapshot(opts = {}) {
  const doFetch = !opts.noFetch;
  const force = !!opts.force;
  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  const prev = readJson(manifestPath);
  const prevRepos = prev?.repos || {};
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });

  const repos = {};
  for (const name of Object.keys(REPOS)) {
    const repoPath = path.join(WORKSPACE, name);
    const destDir = path.join(SNAPSHOT_DIR, name);
    if (!isDir(repoPath)) throw new Error(`仓库目录不存在: ${repoPath}`);

    let fetched = false;
    let fetchError = '';
    if (doFetch) {
      const f = git(repoPath, ['fetch', '--no-tags', '--quiet', 'origin'], { timeout: 60000 });
      fetched = f.ok;
      if (!f.ok) fetchError = f.stderr || `exit ${f.status}`;
    }

    const rev = git(repoPath, ['rev-parse', '--verify', REF]);
    if (!rev.ok) throw new Error(`无法解析 ${name} 的 ${REF}: ${rev.stderr}`);
    const sha = rev.stdout;
    const meta = git(repoPath, ['show', '-s', '--format=%ci%x00%s', sha]);
    const [commitDate = '', commitSubject = ''] = meta.ok ? meta.stdout.split('\0') : [];

    let reused = false;
    let tarWarning = '';
    if (!force && prevRepos[name]?.sha === sha && isDir(destDir) && fs.readdirSync(destDir).length > 0) {
      reused = true;
    } else {
      ({ tarWarning } = extractArchive(repoPath, sha, destDir, name));
    }

    repos[name] = {
      kind: REPOS[name].kind,
      ref: REF,
      sha,
      shortSha: sha.slice(0, 10),
      commitDate,
      commitSubject,
      fetched,
      ...(fetchError ? { fetchError } : {}),
      reused,
      ...(tarWarning ? { tarWarning } : {}),
      snapshotDir: destDir.replace(/\\/g, '/'),
    };
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    ref: REF,
    workspace: WORKSPACE,
    repos,
  };
  writeJson(manifestPath, manifest);
  return manifest;
}
