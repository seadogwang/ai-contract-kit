#!/usr/bin/env node
// API 契约文档对照检查。
//
// 检查：
//   1. 路由清单标为已文档化的路由，必须在权威契约中有小节（含同标题多端点）。
//   2. 对外提炼版的端点与错误码必须是权威契约的子集。
//
// 用法：
//   node src/tools/check-api-reference.mjs [--json] [--api-dir DIR --docs-dir DIR --contract-dir DIR]
// 退出码：0 通过；1 有漂移；2 输入或配置缺失。

import {
  invokedDirectly,
  parseOptions,
  readJson,
  readText,
  resolveLayout,
} from "./api-contract-layout.mjs";

const HEADING = /^#{3,4}\s+(.+)$/;
const ENDPOINT = /^(GET|POST|PUT|DELETE|PATCH)\s+(\/\S+)$/;

/** 从 markdown 小节标题提取 “METHOD /path” 集合；一行可写多个端点（以 ・ 或逗号分隔）。 */
function endpoints(markdown) {
  const found = new Set();
  for (const line of markdown.split(/\r?\n/)) {
    const heading = HEADING.exec(line);
    if (!heading) continue;
    for (const part of heading[1].split(/\s*[・,，]\s*/)) {
      const match = ENDPOINT.exec(part.trim());
      if (match) found.add(`${match[1]} ${match[2]}`);
    }
  }
  return found;
}

/** 取某个附录小节的正文。 */
function appendix(markdown, title) {
  const start = markdown.indexOf(title);
  if (start < 0) return "";
  const rest = markdown.slice(start + title.length);
  const next = rest.search(/^##\s/m);
  return next < 0 ? rest : rest.slice(0, next);
}

function errorCodes(markdown, pattern) {
  const expression = new RegExp(pattern, "g");
  return new Set((markdown.match(expression) ?? []).map((code) => code.trim()));
}

function short(path, prefix) {
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function main(argv) {
  const options = parseOptions(argv);
  const layout = resolveLayout(options);
  const jsonMode = Boolean(options.json);
  const inventory = readJson(layout.surface, "路由清单");
  const reference = readText(layout.reference, "权威契约");
  const external = readText(layout.external, "外部对接提炼版");
  if (layout.prefix === undefined || layout.prefix === null) {
    throw new Error("缺少 API 前缀配置：请在 checks.api.prefix 设置，或传入 --prefix");
  }
  if (layout.errorCodePattern) {
    try {
      new RegExp(layout.errorCodePattern);
    } catch {
      throw new Error("checks.api.errorCodePattern 不是合法正则");
    }
  }

  const documented = endpoints(reference);
  const externalEndpoints = endpoints(external);
  const problems = [];
  const notes = [];

  let checked = 0;
  for (const route of inventory.routes ?? []) {
    if (!route.documented) {
      if (!route.note || !String(route.note).trim()) {
        problems.push(`清单条目未写明原因：${route.method} ${route.path}`);
      }
      continue;
    }
    checked += 1;
    const label = `${route.method} ${short(route.path, layout.prefix)}`;
    if (!documented.has(label)) {
      problems.push(`api-reference.md 缺少小节：${label}（清单标为已文档化）`);
    }
  }

  for (const endpoint of externalEndpoints) {
    if (!documented.has(endpoint)) {
      problems.push(`api-reference-external.md 有、权威契约没有：${endpoint}`);
    }
  }

  let referenceCodes = new Set();
  let externalCodes = new Set();
  if (layout.errorCodePattern) {
    referenceCodes = errorCodes(appendix(reference, layout.errorAppendix), layout.errorCodePattern);
    externalCodes = errorCodes(appendix(external, layout.errorAppendix), layout.errorCodePattern);
    for (const code of externalCodes) {
      if (!referenceCodes.has(code)) {
        problems.push(
          `api-reference-external.md ${layout.errorAppendix} 有、权威契约 ${layout.errorAppendix} 没有：${code}`,
        );
      }
    }
  } else {
    notes.push("未配置 checks.api.errorCodePattern，错误码子集检查已跳过");
  }

  const report = {
    documentedRoutes: checked,
    undocumentedRoutes: (inventory.routes ?? []).length - checked,
    referenceEndpoints: documented.size,
    externalEndpoints: externalEndpoints.size,
    errorCodeCheck: layout.errorCodePattern ? "checked" : "skipped",
    referenceAppendixCodes: referenceCodes.size,
    notes,
    problems,
  };
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `已核对 ${report.documentedRoutes} 条已文档化路由（另有 ${report.undocumentedRoutes} 条带原因豁免）；` +
        `权威契约 ${report.referenceEndpoints} 个端点，提炼版 ${report.externalEndpoints} 个端点。`,
    );
    for (const note of notes) console.error(`- ${note}`);
    for (const problem of problems) console.error(`- ${problem}`);
  }
  process.exit(problems.length === 0 ? 0 : 1);
}

if (invokedDirectly(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
}
