#!/usr/bin/env node
// Contract evidence-anchor check.
//
// 1. The SHA in the published API reference must resolve in the configured API repository.
// 2. No contract-relevant path may differ between the anchor and HEAD.
// 3. The API repository's contract-relevant paths must not have uncommitted changes.
//
// `--update` writes the current HEAD into the doc only when (3) holds.
// Usage: node src/tools/check-contract-anchor.mjs [--json] [--update]
//        [--api-dir DIR --docs-dir DIR --contract-dir DIR]
// Exit: 0 clean, 1 findings, 2 usage/configuration error.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  git as sharedGit,
  invokedDirectly,
  parseOptions,
  resolveLayout,
} from "./api-contract-layout.mjs";

const ANCHOR_EXAMPLE = "`repo` branch `<sha>`（YYYY-MM-DD）";

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function anchorExpression(anchor = {}) {
  if (anchor.pattern) {
    try {
      return new RegExp(anchor.pattern);
    } catch {
      throw new Error("checks.api.anchor.pattern 不是合法正则");
    }
  }
  const { repo, branch } = anchor;
  if (!repo || !branch) {
    throw new Error("缺少 API 锚点配置：请在 checks.api.anchor.repo/branch 设置");
  }
  return new RegExp(
    "`" + escapeRegExp(repo) + "`\\s*" + escapeRegExp(branch) +
      "\\s*`([0-9a-f]{7,40})`(?:\\s*（(\\d{4}-\\d{2}-\\d{2})）)?",
  );
}

/** @returns {{ sha: string, date: string|null, index: number, text: string } | null} */
export function findAnchor(markdown, anchor) {
  const match = anchorExpression(anchor).exec(markdown);
  if (!match) return null;
  return { sha: match[1], date: match[2] ?? null, index: match.index, text: match[0] };
}

/** Replaces the anchor SHA (and optional commit date) so the sentence stays honest. */
export function replaceAnchor(markdown, sha, date, anchor) {
  const found = findAnchor(markdown, anchor);
  if (!found) throw new Error("api-reference.md 中找不到证据锚（" + ANCHOR_EXAMPLE + "）");
  let replacement = found.text.replace(found.sha, sha);
  if (date && found.date) replacement = replacement.replace(found.date, date);
  return markdown.slice(0, found.index) + replacement + markdown.slice(found.index + found.text.length);
}

function git(repo, args) {
  return sharedGit(repo, args).output;
}

function resolves(repo, sha) {
  return sharedGit(repo, ["cat-file", "-e", `${sha}^{commit}`], true).ok;
}

/**
 * Pure decision step, so tests can cover the rules without a Git fixture.
 * @param {{ anchor: string|null, shaResolves: boolean, ahead: string[], dirty: string[],
 *           head: string|null, anchorDate?: string|null, headDate?: string|null,
 *           repo?: string, branch?: string }} state
 */
export function evaluate(state) {
  const findings = [];
  const repo = state.repo || "API repository";
  const branch = state.branch || "the configured branch";
  if (!state.anchor) {
    findings.push(`api-reference.md 缺少证据锚（${repo} ${branch} <sha>）`);
    return findings;
  }
  if (!state.shaResolves) {
    findings.push(`证据锚 \`${state.anchor}\` 在 ${repo} 仓不可解析（历史被改写或尚未推送？）`);
    return findings;
  }
  if (state.anchor !== state.head && state.ahead.length > 0) {
    findings.push(
      `证据锚 \`${state.anchor}\` 落后于 ${repo} HEAD \`${state.head}\`，两者之间契约相关文件有 ${state.ahead.length} 处差异：\n` +
        state.ahead.map((path) => `  - ${path}`).join("\n"),
    );
  }
  if (state.anchor === state.head && state.anchorDate && state.headDate && state.anchorDate !== state.headDate) {
    findings.push(
      `证据锚提交日期 \`${state.anchorDate}\` 与 ${repo} HEAD \`${state.head}\` 的提交日期 \`${state.headDate}\` 不一致（运行 --update）`,
    );
  }
  if (state.dirty.length > 0) {
    findings.push(
      `${repo} 工作区有 ${state.dirty.length} 处未提交的契约相关改动，证据锚无法诚实刷新（先提交代码，再 --update）：\n` +
        state.dirty.map((path) => `  - ${path}`).join("\n"),
    );
  }
  return findings;
}

function lines(output) {
  return output ? output.split("\n").map((line) => line.trim()).filter(Boolean) : [];
}

export function main(argv) {
  let options;
  let layout;
  try {
    options = parseOptions(argv);
    layout = resolveLayout(options);
  } catch (error) {
    console.error(`[anchor] ${error.message}`);
    return 2;
  }
  const json = Boolean(options.json);
  const update = Boolean(options.update);
  if (!layout.apiDir || !layout.reference || !existsSync(layout.reference)) {
    console.error(`[anchor] 找不到 API 参考文档或 API 目录：${layout.reference ?? "(未配置)"}`);
    return 2;
  }
  if (!layout.contractPaths?.length) {
    console.error("[anchor] 缺少契约路径配置：请在 checks.api.contractPaths 设置路径列表");
    return 2;
  }
  if (!sharedGit(layout.apiDir, ["rev-parse", "--git-dir"], true).ok) {
    console.error(`[anchor] 找不到 API Git 仓库：${layout.apiDir}`);
    return 2;
  }
  if (!layout.anchor?.repo || !layout.anchor?.branch) {
    console.error("[anchor] 缺少 API 锚点配置：请在 checks.api.anchor.repo/branch 设置");
    return 2;
  }

  let anchor;
  let anchorDate = null;
  let head;
  let headDate = null;
  let ahead = [];
  let dirty = [];
  let shaResolves = false;
  try {
    const markdown = readFileSync(layout.reference, "utf8");
    const found = findAnchor(markdown, { ...layout.anchor, pattern: layout.anchor.pattern });
    anchor = found?.sha ?? null;
    anchorDate = found?.date ?? null;
    head = git(layout.apiDir, ["rev-parse", "--short=7", "HEAD"]);
    headDate = git(layout.apiDir, ["show", "-s", "--format=%cs", head]);
    shaResolves = anchor ? resolves(layout.apiDir, anchor) : false;
    if (shaResolves) {
      ahead = lines(git(layout.apiDir, ["diff", "--name-only", `${anchor}..HEAD`, "--", ...layout.contractPaths]));
    }
    dirty = lines(git(layout.apiDir, ["status", "--porcelain", "--", ...layout.contractPaths])).map((line) =>
      line.replace(/^\S+\s+/, ""),
    );
  } catch (error) {
    console.error(`[anchor] ${error.message}`);
    return 2;
  }

  const findings = evaluate({
    anchor,
    shaResolves,
    ahead,
    dirty,
    head,
    anchorDate,
    headDate,
    repo: layout.anchor.repo,
    branch: layout.anchor.branch,
  });

  if (update) {
    if (!anchor || !head || dirty.length > 0) {
      console.error(`[anchor] 拒绝刷新证据锚：${layout.anchor.repo} 工作区仍有未提交的契约相关改动，先提交代码`);
      return 1;
    }
    const staleDate = Boolean(anchorDate && headDate && anchorDate !== headDate);
    if (anchor === head && !staleDate) {
      console.log(`[anchor] 证据锚已是 HEAD \`${head}\`（${headDate}），无需刷新`);
      return 0;
    }
    const markdown = readFileSync(layout.reference, "utf8");
    writeFileSync(layout.reference, replaceAnchor(markdown, head, headDate, layout.anchor));
    if (anchor === head) {
      console.log(`[anchor] 证据锚日期 \`${anchorDate}\` → \`${headDate}\`（请把文档仓的改动单独提交）`);
    } else {
      console.log(`[anchor] 证据锚 \`${anchor}\` → \`${head}\`（${headDate}；请把文档仓的改动单独提交）`);
    }
    return 0;
  }

  if (json) {
    console.log(JSON.stringify({
      anchor,
      anchorDate,
      head,
      headDate,
      shaResolves,
      ahead,
      dirty,
      repo: layout.anchor.repo,
      branch: layout.anchor.branch,
      findings,
    }, null, 2));
    return findings.length === 0 ? 0 : 1;
  }
  if (findings.length === 0) {
    console.log(
      `[anchor] 证据锚 \`${anchor}\` 与 ${layout.anchor.repo} HEAD \`${head}\` 一致，契约相关文件无漂移`,
    );
    return 0;
  }
  for (const finding of findings) console.error(`[anchor] ${finding}`);
  return 1;
}

if (invokedDirectly(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
