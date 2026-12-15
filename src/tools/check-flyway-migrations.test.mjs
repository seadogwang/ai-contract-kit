import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("./check-flyway-migrations.mjs", import.meta.url));
const sql = (name) => `src/main/resources/db/migration/${name}.sql`;
const java = (name) => `src/main/java/db/migration/${name}.java`;
const v1 = sql("V1__initialize");
const v4 = sql("V4_2__historical");

function fixture(t) {
  const repo = mkdtempSync(join(tmpdir(), "flyway-check-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (args, input) => execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  git(["init", "-q"]);
  git(["config", "user.name", "Migration fixture"]);
  git(["config", "user.email", "migration-fixture@example.test"]);

  function tree(entries) {
    git(["read-tree", "--empty"]);
    for (const [path, content, mode = "100644"] of entries) {
      const blob = git(["hash-object", "-w", "--stdin"], content ?? path);
      git(["update-index", "--add", "--cacheinfo", mode, blob, path]);
    }
    return git(["write-tree"]);
  }

  function commit(entries, parent) {
    const parents = parent ? ["-p", parent] : [];
    return git(["commit-tree", tree(entries), ...parents, "-m", "Migration fixture"]);
  }

  function run(...args) {
    return spawnSync(process.execPath, [checker, "--repo", repo, ...args], { encoding: "utf8" });
  }

  function check(target, candidate) {
    return run("--target", target, "--candidate", candidate);
  }

  return { repo, git, tree, commit, run, check };
}

function outcome(result, status, ...messages) {
  const output = result.stdout + result.stderr;
  assert.equal(result.status, status, output);
  for (const message of messages) assert.match(output, message);
}

test("历史跳号和补丁版本保留，新 SQL 和 Java 共享连续编号", (t) => {
  const { tree, check } = fixture(t);
  const published = [[v1], [v4]];
  const target = tree(published);
  const candidate = tree([...published, [sql("V5__new_table")], [java("V6__Backfill")]]);
  outcome(check(target, candidate), 0);
});

test("删除、移动、内容修改、模式修改均违反已发布迁移保护", (t) => {
  const { tree, check } = fixture(t);
  const publishedJava = java("V2__Backfill");
  const modeChanged = sql("V3__add_index");
  const removed = sql("V4__remove_index");
  const target = tree([[v1, "original"], [publishedJava, "class"], [modeChanged], [removed]]);
  const candidate = tree([[v1, "changed"], [java("V2__Moved"), "class"], [modeChanged, undefined, "100755"]]);
  outcome(check(target, candidate), 1, /V1__initialize\.sql.*内容/, /V2__Backfill\.java.*缺失/,
    /V3__add_index\.sql.*模式/, /V4__remove_index\.sql.*缺失/);
});

test("Flyway 把前导和末尾零及分隔符不同的历史版本视为同一版本", (t) => {
  const { tree, check } = fixture(t);
  const target = tree([[v1]]);
  const candidate = tree([[v1], [sql("V01.0__equivalent")], [java("V1_00__Equivalent")]]);
  outcome(check(target, candidate), 1, /版本 1.*重复/, /V01\.0__equivalent\.sql/, /V1_00__Equivalent\.java/);
});

test("新编号须为正整数且高于目标主版本，拒绝前导零、小数和跳号", (t) => {
  const { tree, check } = fixture(t);
  const target = tree([[v1], [v4]]);
  const candidate = tree([[v1], [v4], [sql("V0__zero")], [sql("V05__leading_zero")],
    [sql("V5.1__decimal")], [sql("V2__fill_hole")], [java("V6__Gap")]]);
  outcome(check(target, candidate), 1, /V0__zero\.sql/, /V05__leading_zero\.sql/,
    /V5\.1__decimal\.sql/, /V2__fill_hole\.sql/, /V6__Gap\.java/, /V5/);
});

test("待合并和非迁移文件不参与，活跃目录的新迁移必须是常规文件", (t) => {
  const { tree, check } = fixture(t);
  const target = tree([[v1]]);
  const candidate = tree([[v1], [sql("V2__new_table")],
    ["src/main/resources/db/pending/task-1/V1__copy.sql"],
    ["src/main/resources/db/pending/task-1/V1000__draft.sql"],
    ["src/main/resources/db/migration/README.md"]]);
  outcome(check(target, candidate), 0);
  const symlink = tree([[v1], [sql("V2__link"), "../other.sql", "120000"]]);
  outcome(check(target, symlink), 1, /V2__link\.sql.*模式/);
});

test("本地检查只读取暂存内容，忽略工作区修复和仅意向添加的文件", (t) => {
  const { repo, git, tree, commit, run } = fixture(t);
  const head = commit([[v1, "published"]]);
  git(["update-ref", "HEAD", head]);
  tree([[v1, "staged edit"], [sql("V2__added")]]);
  mkdirSync(join(repo, dirname(v1)), { recursive: true });
  writeFileSync(join(repo, v1), "published");
  const intent = sql("V99__intent");
  writeFileSync(join(repo, intent), "unstaged draft");
  git(["add", "-N", intent]);
  const index = join(repo, ".git", "index");
  const staged = readFileSync(index);
  const bad = run("--staged");
  outcome(bad, 1, /V1__initialize\.sql.*内容/);
  assert.doesNotMatch(bad.stdout + bad.stderr, /V99__intent/);
  assert.deepEqual(readFileSync(index), staged);
  git(["add", v1]);
  outcome(run("--staged"), 0);
});

test("两个并行 MR 单独有效，实际无冲突 Git 合并树按目标拒绝重复版本", (t) => {
  const { git, commit, check } = fixture(t);
  const root = [[v1, "base"]];
  const common = commit(root);
  const left = commit([...root, [sql("V2__announce"), "sql"]], common);
  const right = commit([...root, [java("V2__Subscribe"), "class"]], common);
  outcome(check(common, left), 0);
  outcome(check(common, right), 0);
  const merged = git(["merge-tree", "--write-tree", left, right]);
  outcome(check(left, merged), 1, /版本 2.*重复/, /V2__announce\.sql/, /V2__Subscribe\.java/);
});

test("参数或 Git 对象错误使用专用退出码", (t) => {
  const { tree, run, check } = fixture(t);
  const target = tree([[v1]]);
  outcome(run("--target", target), 2, /--candidate/);
  outcome(run("--staged", "--candidate", target), 2, /--staged/);
  outcome(check(target, "missing-ref"), 2, /missing-ref/);
});
