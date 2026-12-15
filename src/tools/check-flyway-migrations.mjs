#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const LOCATIONS = [
  { path: "src/main/resources/db/migration", extension: ".sql" },
  { path: "src/main/java/db/migration", extension: ".java" },
];
export const MIGRATION_PATHS = LOCATIONS.map(({ path }) => path);

function migrationExtension(path) {
  return LOCATIONS.find(({ path: root, extension }) =>
    path.startsWith(`${root}/`) && path.toLowerCase().endsWith(extension))?.extension;
}

export function isActiveMigrationPath(path) {
  return migrationExtension(path) !== undefined;
}

const USAGE = "用法：node check-flyway-migrations.mjs --repo <目录> (--target <对象> --candidate <对象> | --staged [--target <对象>])";

function git(repo, args) {
  try {
    return execFileSync("git", ["--no-replace-objects", "-C", repo, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = String(error.stderr || error.message).trim();
    throw new Error(`git ${args.join(" ")} 失败：${detail}`);
  }
}

function resolveTree(repo, revision) {
  return git(repo, ["rev-parse", "--verify", "--end-of-options", `${revision}^{tree}`]).trim();
}

function treeEntries(repo, tree) {
  const entries = new Map();
  const records = git(repo, ["ls-tree", "-r", "--full-tree", "-z", tree, "--", ...MIGRATION_PATHS]);
  for (const record of records.split("\0")) {
    if (!record) continue;
    const separator = record.indexOf("\t");
    const path = record.slice(separator + 1);
    if (!isActiveMigrationPath(path)) continue;
    const [mode, , objectId] = record.slice(0, separator).split(" ");
    entries.set(path, { mode, objectId });
  }
  return entries;
}

function stagedEntries(repo, target, targetEntries) {
  const head = resolveTree(repo, "HEAD");
  const entries = head === target ? new Map(targetEntries) : treeEntries(repo, head);
  // Overlay cached changes to ignore intent-to-add and avoid writing the index.
  const diff = git(repo, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames",
    "--ignore-submodules=none", "--ita-invisible-in-index", "-z", head, "--", ...MIGRATION_PATHS]);
  const records = diff.split("\0");
  for (let index = 0; index < records.length - 1; index += 2) {
    const path = records[index + 1];
    if (!isActiveMigrationPath(path)) continue;
    const [, mode, , objectId, status] = records[index].split(" ");
    if (status === "U") throw new Error(`暂存区有未解决的迁移冲突：${JSON.stringify(path)}`);
    if (mode === "000000") entries.delete(path);
    else entries.set(path, { mode, objectId });
  }
  return entries;
}

function parseVersion(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const extension = migrationExtension(path);
  if (!name.endsWith(extension)) return undefined;
  const stem = name.slice(0, -extension.length);
  const match = /^V([0-9]+(?:[._][0-9]+)*)__[^\r\n]+$/u.exec(stem);
  if (!match) return undefined;

  const parts = match[1].split(/[._]/u).map((part) => BigInt(part));
  // Flyway compares numeric segments, with missing trailing segments treated as zero.
  while (parts.length > 1 && parts.at(-1) === 0n) parts.pop();
  return { major: parts[0], normalized: parts.join("."), canonical: /^[1-9][0-9]*$/u.test(match[1]) };
}

function checkMigrations(target, candidate) {
  const findings = [];
  let maxMajor = 0n;
  for (const [path, previous] of target) {
    const version = parseVersion(path);
    if (version && version.major > maxMajor) maxMajor = version.major;
    const current = candidate.get(path);
    if (!current) {
      findings.push(`${JSON.stringify(path)} 缺失，必须保留目标树中的已发布迁移路径`);
    } else {
      if (current.mode !== previous.mode) findings.push(`${JSON.stringify(path)} 模式改变，已发布迁移必须保持原模式`);
      if (current.objectId !== previous.objectId) findings.push(`${JSON.stringify(path)} 内容改变，已发布迁移必须保持原内容`);
    }
  }

  const pathsByVersion = new Map();
  const additions = new Map();
  for (const [path, entry] of candidate) {
    const label = JSON.stringify(path);
    if (entry.mode !== "100644" && entry.mode !== "100755") {
      findings.push(`${label} 模式为 ${entry.mode}，迁移必须是常规 Git 文件`);
    }
    const version = parseVersion(path);
    if (!version) {
      findings.push(`${label} 迁移文件名必须使用 V<版本>__<说明>${migrationExtension(path)}`);
      continue;
    }

    const sameVersion = pathsByVersion.get(version.normalized) ?? [];
    sameVersion.push(label);
    pathsByVersion.set(version.normalized, sameVersion);
    if (target.has(path)) continue;

    if (!version.canonical) {
      findings.push(`${label} 新迁移版本必须为无前导零的正整数`);
    } else if (version.major <= maxMajor) {
      findings.push(`${label} 新迁移版本必须从目标最大主版本之后的 V${maxMajor + 1n} 开始`);
    } else {
      additions.set(version.major, label);
    }
  }

  for (const [version, paths] of pathsByVersion) {
    if (paths.length > 1) findings.push(`版本 ${version} 重复：${paths.join("、")}`);
  }

  const versions = [...additions.keys()].sort((left, right) => (left < right ? -1 : 1));
  let expected = maxMajor + 1n;
  for (const version of versions) {
    if (version !== expected) findings.push(`${additions.get(version)} 新迁移编号不连续，期望 V${expected}`);
    expected += 1n;
  }
  return findings;
}

function main(args) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        repo: { type: "string" },
        target: { type: "string" },
        candidate: { type: "string" },
        staged: { type: "boolean" },
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    if (!values.repo) throw new Error(USAGE);
    if (values.staged ? values.candidate !== undefined : !values.target || !values.candidate) {
      throw new Error(USAGE);
    }

    const { repo } = values;
    if (git(repo, ["rev-parse", "--show-prefix"]).trim()) throw new Error("--repo 必须指向 Git 仓库根目录");
    const target = resolveTree(repo, values.target ?? "HEAD");
    const candidate = values.staged ? undefined : resolveTree(repo, values.candidate);
    const targetEntries = treeEntries(repo, target);
    const candidateEntries = candidate ? treeEntries(repo, candidate) : stagedEntries(repo, target, targetEntries);
    const description = `目标树 ${target}，候选 ${candidate ?? "Git 暂存区"}`;
    const findings = checkMigrations(targetEntries, candidateEntries);
    if (findings.length > 0) {
      console.error(`[flyway] ${description}`);
      for (const finding of findings) console.error(`[flyway] ${finding}`);
      return 1;
    }
    console.log(`[flyway] ${description}，${candidateEntries.size} 个迁移通过检查`);
    return 0;
  } catch (error) {
    console.error(`[flyway] ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
