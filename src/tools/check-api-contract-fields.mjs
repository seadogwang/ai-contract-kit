#!/usr/bin/env node
// API 字段契约对照检查。
//
// 三方关系：
//   代码反射/生成 --> contracts/api-fields.json --本脚本--> API 参考文档
//
// 本脚本负责跨仓的那一半：清单里登记的每个查询参数、请求字段、响应字段，都必须出现在权威契约对应端点的
// 小节里。字段清单只由测试生成，不手工维护；这里的失败意味着「代码已经收发这个字段，文档没说」。
//
// 清单里标 partial=true 的类型是整包解析型 DTO（JsonNode raw + 访问器），反射看不到顶层键，
// 本脚本不核对它们的字段，只在汇总里单列计数，避免把部分覆盖当成全覆盖。
//
// 用法：
//   node src/tools/check-api-contract-fields.mjs [--json] [--api-dir DIR --docs-dir DIR --contract-dir DIR]
// 退出码：0 通过；1 有漂移；2 输入缺失。
//
// 这一步是开发者自检，不是合并门禁：hook 可被绕过，也看不到另一个仓库的暂存区。

import {
  invokedDirectly,
  parseOptions,
  readJson,
  readText,
  resolveLayout,
} from "./api-contract-layout.mjs";

const ENDPOINT = /^(GET|POST|PUT|DELETE|PATCH|ANY)\s+(\/\S+)$/;

/** 小节标题里的端点，一行可写多个（以 ・ 或逗号分隔）。 */
export function endpointsOf(title) {
  const found = [];
  for (const part of title.split(/\s*[・,，]\s*/)) {
    const match = ENDPOINT.exec(part.trim());
    if (match) found.push(`${match[1]} ${match[2]}`);
  }
  return found;
}

/** 端点 → 所在小节正文（到下一个同级或更高级标题为止）。 */
export function sections(markdown) {
  const lines = markdown.split(/\r?\n/);
  const heads = [];
  lines.forEach((line, index) => {
    const match = /^(#{1,6})\s+(.+)$/.exec(line);
    if (match) heads.push({ level: match[1].length, title: match[2].trim(), line: index });
  });
  const map = new Map();
  heads.forEach((head, index) => {
    const next = heads.slice(index + 1).find((candidate) => candidate.level <= head.level);
    const body = lines.slice(head.line + 1, next ? next.line : lines.length).join("\n");
    for (const endpoint of endpointsOf(head.title)) {
      if (!map.has(endpoint)) map.set(endpoint, body);
    }
  });
  return map;
}

/** 把清单里的结构摊平成 [{path, name}]；partial 类型没有 fields，自然不产生条目。 */
export function flatten(schema, prefix = "", out = []) {
  if (!schema?.fields) return out;
  for (const field of schema.fields) {
    const path = prefix ? `${prefix}.${field.name}` : field.name;
    out.push({ path, name: field.name });
    flatten(field, path, out);
  }
  return out;
}

export function short(path, prefix = "") {
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** 字段名按独立标识符匹配，避免 recordId 被 recordIdempotent 之类的长词吞掉。 */
export function mentions(body, name) {
  return new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`).test(body);
}

/** 纯函数主体：输入两份清单和契约正文，返回汇总与漂移项，便于单测。 */
export function check({ inventory, surface, reference, prefix = "" }) {
  const documented = new Map();
  for (const route of surface.routes ?? []) {
    documented.set(`${route.method} ${route.path}`, Boolean(route.documented));
  }
  const bodies = sections(reference);
  const problems = [];
  const report = {
    routesInInventory: (inventory.routes ?? []).length,
    documentedRoutesChecked: 0,
    routesWithRequestFields: 0,
    routesWithResponseFields: 0,
    partialRequestRoutes: 0,
    routesWithoutResponseSchema: 0,
  };

  for (const route of inventory.routes ?? []) {
    const label = `${route.method} ${route.path}`;
    if (!documented.has(label)) {
      problems.push(`字段清单有、路由清单没有：${label}（两份清单需同步）`);
      continue;
    }
    if (!documented.get(label)) continue;

    const body = bodies.get(`${route.method} ${short(route.path, prefix)}`);
    if (body === undefined) {
      problems.push(`api-reference.md 缺少小节，无法核对字段：${route.method} ${short(route.path, prefix)}`);
      continue;
    }
    report.documentedRoutesChecked += 1;

    const checks = [];
    for (const param of route.params ?? []) checks.push({ where: "查询参数", name: param.name });
    for (const field of flatten(route.request)) checks.push({ where: "请求字段", name: field.name, label: field.path });
    for (const field of flatten(route.response)) checks.push({ where: "响应字段", name: field.name, label: field.path });
    if (route.request?.fields) report.routesWithRequestFields += 1;
    if (route.response?.fields) report.routesWithResponseFields += 1;
    if (route.request?.partial) report.partialRequestRoutes += 1;
    if (!route.response) report.routesWithoutResponseSchema += 1;

    for (const item of checks) {
      if (!mentions(body, item.name)) {
        problems.push(`${route.method} ${short(route.path, prefix)} 缺${item.where}：${item.label ?? item.name}`);
      }
    }
  }

  for (const [label, isDocumented] of documented) {
    if (!isDocumented) continue;
    if (!(inventory.routes ?? []).some((route) => `${route.method} ${route.path}` === label)) {
      problems.push(`路由清单标为已文档化、字段清单没有：${label}（重新生成字段清单）`);
    }
  }

  return { report: { ...report, problems }, problems };
}

function main(argv) {
  const options = parseOptions(argv);
  const layout = resolveLayout(options);
  const jsonMode = Boolean(options.json);
  const inventory = readJson(layout.fields, "字段清单");
  const surface = readJson(layout.surface, "路由清单");
  const reference = readText(layout.reference, "权威契约");
  if (layout.prefix === undefined || layout.prefix === null) {
    throw new Error("缺少 API 前缀配置：请在 checks.api.prefix 设置，或传入 --prefix");
  }

  const { report, problems } = check({ inventory, surface, reference, prefix: layout.prefix });
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `已核对 ${report.documentedRoutesChecked} 条已文档化路由的字段：` +
        `${report.routesWithRequestFields} 条有请求字段、${report.routesWithResponseFields} 条有响应字段；` +
        `${report.partialRequestRoutes} 条请求是整包解析（顶层键不在清单内），` +
        `${report.routesWithoutResponseSchema} 条响应类型无法反射。`,
    );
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
