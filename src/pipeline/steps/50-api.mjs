// 步骤 50：产出契约文档③《API 契约与字段处理链》（03-api.json + 03-api.md）。
import path from 'node:path';
import { SNAPSHOT_DIR, OUT_DIR, ROLES, SCAN_CONFIG } from '../config.mjs';
import { readJson, writeJson, writeText, exists, table, code, uniq } from '../lib/util.mjs';
import { collect } from '../lib/api.mjs';

function apiSettings() {
  const config = SCAN_CONFIG.api || {};
  const labels = config.planeLabels || {};
  const serviceRepo = ROLES.api || null;
  const managementRepo = ROLES.backend || null;
  return {
    config,
    serviceRepo,
    managementRepo,
    serviceLabel: labels.service || serviceRepo || 'service',
    managementLabel: labels.management || managementRepo || 'management',
    contractsDir: config.contractsDir || 'src/test/resources/contracts',
  };
}

function summarizePlane(endpoints, extra = {}) {
  const fields = endpoints.flatMap((e) => e.fields);
  const grades = { A: 0, B: 0, C: 0 };
  const byMethod = {};
  const bySource = {};
  for (const e of endpoints) byMethod[e.method] = (byMethod[e.method] || 0) + 1;
  for (const f of fields) {
    grades[f.grade] = (grades[f.grade] || 0) + 1;
    bySource[f.source] = (bySource[f.source] || 0) + 1;
  }
  const pct = (n) => (fields.length ? `${((n * 100) / fields.length).toFixed(1)}%` : '0.0%');
  return {
    endpoints: endpoints.length,
    controllers: new Set(endpoints.map((e) => `${e.repo}:${e.file}`)).size,
    byMethod,
    fields: fields.length,
    bySource,
    grades,
    gradePct: { A: pct(grades.A), B: pct(grades.B), C: pct(grades.C) },
    partialRoutes: endpoints.filter((e) => e.schema?.request?.partial).length,
    ...extra,
  };
}

function fmtList(arr, max = 3) {
  if (!arr || !arr.length) return '无';
  const shown = arr.slice(0, max).join('；');
  return arr.length > max ? `${shown} …（共 ${arr.length} 处）` : shown;
}

function renderEndpointBlock(ep, idx) {
  const lines = [];
  const tag = ep.schema?.request?.partial ? ' · `JsonNode raw 整包解析`' : (!ep.documented ? ' · `运维/未文档化`' : '');
  lines.push(`#### ${idx}. \`${ep.method} ${ep.path}\`${tag}`);
  lines.push('');
  lines.push(`- **入口**：\`${ep.className}.${ep.handler}\`（\`${ep.file}:${ep.line}\`）`);
  lines.push(`- **鉴权**：${ep.auth}`);
  lines.push(`- **幂等**：${ep.idempotency}`);
  lines.push(`- **返回类型**：\`${ep.responseType}\`${ep.response.length ? `（字段：${ep.response.slice(0, 12).map(code).join('、')}${ep.response.length > 12 ? ` 等 ${ep.response.length} 项` : ''}）` : ''}`);
  if (ep.errors.length) lines.push(`- **显式错误码**：${ep.errors.slice(0, 10).map(code).join(' · ')}${ep.errors.length > 10 ? ` …（共 ${ep.errors.length} 处）` : ''}`);
  if (ep.surfaceNote) lines.push(`- **说明**：${ep.surfaceNote}`);
  lines.push('');

  if (!ep.fields.length) {
    lines.push('_无显式请求参数或请求体字段（仅路径/鉴权上下文）。_');
    lines.push('');
    return lines.join('\n');
  }

  lines.push(table(
    ['字段路径', '来源', '类型 / 必填 / 约束', '入口校验与归一', '服务层转换与处理', '落点（表.列 / 查询 / 消息 / 控制）', '置信度'],
    ep.fields.map((f) => {
      const cons = (f.constraints || []).filter(Boolean).slice(0, 4).join(' ');
      const typeMeta = `${code(f.type)} / ${f.required}${cons ? ` / ${cons}` : ''}`;
      const entryChecks = f.checks?.length ? fmtList(f.checks, 2) : (cons ? `声明式约束 ${cons}` : '未检出');
      const svcProc = f.changes?.length ? fmtList(f.changes, 2) : (f.service?.length ? fmtList(f.service, 2) : (f.uses?.length ? fmtList(f.uses, 2) : '未追踪'));
      const sink = f.writes?.length ? fmtList(f.writes, 2) : (f.grade === 'B' ? '到服务层，落点未解析' : '未追踪');
      return [code(f.name), f.source, typeMeta, entryChecks, svcProc, sink, code(f.grade)];
    }),
  ));
  lines.push('');
  return lines.join('\n');
}

function renderMarkdown(data, manifest) {
  const { meta, summary, reconciliation, servicePlane, managementPlane, partialRoutes, untrackedSummary, planes } = data;
  const lines = [];
  const serviceRepo = planes?.service?.repo || null;
  const managementRepo = planes?.management?.repo || null;
  const serviceLabel = planes?.service?.label || serviceRepo || 'service';
  const managementLabel = planes?.management?.label || managementRepo || 'management';
  const apiSha = serviceRepo ? (manifest?.repos?.[serviceRepo]?.shortSha || '?') : '?';
  const webSha = managementRepo ? (manifest?.repos?.[managementRepo]?.shortSha || '?') : '?';
  const docsConfig = SCAN_CONFIG.docs || {};

  lines.push('# 03 · API 契约与字段处理链');
  lines.push('');
  lines.push(`> 生成时间：${meta.generatedAt} · 快照：\`${serviceRepo || 'service'}@${apiSha}\`${managementRepo ? ` · \`${managementRepo}@${webSha}\`` : ''}`);
  const refs = [];
  if (docsConfig.apiReference) refs.push(`权威契约见 \`${docsConfig.apiReference}\``);
  if (docsConfig.errorCodes) refs.push(`错误码总表见 \`${docsConfig.errorCodes}\``);
  if (refs.length) lines.push(`> 背景与语义引用：${refs.join('，')}。`);
  const traceNote = docsConfig.fieldTrace ? `（列口径对齐 \`${docsConfig.fieldTrace}\`）` : '';
  lines.push(`> 本文档专注全量路由盘点与逐字段「入参 → 归一 → 校验 → 转换 → 落点」处理链${traceNote}。`);
  lines.push('');

  lines.push('## 总览与置信度口径');
  lines.push('');
  lines.push('- **A（已追到落点）**：有精确 `文件:行` 证据链指向数据库列写入/更新/查询条件（`table.col`）、Kafka/Outbox 载荷写入或查询分页控制参数。');
  lines.push('- **B（已定位读取但落点未闭合）**：已发现显式读取、校验、转换或服务层调用（含仅入口层校验、经中间变量/业务辅助方法派生），但最终写入未能静态确认到列。');
  lines.push('- **C（未追踪）**：静态调用图未发现显式读取或落点（多为嵌套子对象内部结构、整包 `JsonNode` 透传内部键或框架绑定），详见第 5 节待人工补全清单。');
  lines.push('');
  lines.push(table(
    ['接口面', '控制器数', '路由数', '方法分布', '字段总数', 'A（追到落点）', 'B（已读取未闭合）', 'C（未追踪）'],
    [
      [
        `${serviceLabel} (\`${serviceRepo || '未配置'}\`)`,
        summary.service.controllers,
        summary.service.endpoints,
        Object.entries(summary.service.byMethod).map(([k, v]) => `${k}:${v}`).join(' '),
        summary.service.fields,
        `${summary.service.grades.A} (${summary.service.gradePct.A})`,
        `${summary.service.grades.B} (${summary.service.gradePct.B})`,
        `${summary.service.grades.C} (${summary.service.gradePct.C})`,
      ],
      [
        `${managementLabel} (\`${managementRepo || '未配置'}\`)`,
        summary.management.controllers,
        summary.management.endpoints,
        Object.entries(summary.management.byMethod).map(([k, v]) => `${k}:${v}`).join(' '),
        summary.management.fields,
        `${summary.management.grades.A} (${summary.management.gradePct.A})`,
        `${summary.management.grades.B} (${summary.management.gradePct.B})`,
        `${summary.management.grades.C} (${summary.management.gradePct.C})`,
      ],
      [
        '**合计**',
        summary.total.controllers,
        summary.total.endpoints,
        Object.entries(summary.total.byMethod).map(([k, v]) => `${k}:${v}`).join(' '),
        summary.total.fields,
        `${summary.total.grades.A} (${summary.total.gradePct.A})`,
        `${summary.total.grades.B} (${summary.total.gradePct.B})`,
        `${summary.total.grades.C} (${summary.total.gradePct.C})`,
      ],
    ],
  ));

  // 1. 对账结果
  lines.push('');
  lines.push('## 1. 路由对账与覆盖核验');
  lines.push('');
  lines.push(table(
    ['对账项', '基准数', '本次抽出', '差异与说明'],
    [
      [
        '服务面路由 vs `api-surface.json`',
        reconciliation.serviceSurfaceCount,
        summary.service.endpoints,
        !reconciliation.surfaceAvailable
          ? '未找到 `api-surface.json`（可通过 scan.api.contractsDir 配置）'
          : (reconciliation.serviceMissing.length === 0 && reconciliation.serviceExtra.length === 0
            ? '✅ 100% 吻合'
            : `缺 ${reconciliation.serviceMissing.length} / 多 ${reconciliation.serviceExtra.length}`),
      ],
      [
        '管理面路由 vs HTTP 映射注解数',
        reconciliation.managementAnnotationCount,
        summary.management.endpoints,
        `差额 +${summary.management.endpoints - reconciliation.managementAnnotationCount}：同一 Controller 的多路径别名会展开为多条路由；未解析路径常量 ${reconciliation.unresolvedPaths.length} 处`,
      ],
      [
        '服务面 `JsonNode raw` 整包解析路由',
        reconciliation.partialRequestRoutesInFieldsJson,
        partialRoutes.length,
        reconciliation.fieldsAvailable
          ? `来自 \`api-fields.json\`（${partialRoutes.length} 条），已补充源码级动态键提取`
          : '未找到 `api-fields.json`',
      ],
    ],
  ));

  // 2. JsonNode raw dynamic-request routes
  lines.push('');
  lines.push(`## 2. ${serviceLabel} \`JsonNode raw\` 整包解析路由专节（${partialRoutes.length} 条）`);
  lines.push('');
  lines.push(`> 以下 ${partialRoutes.length} 条路由以 \`JsonNode raw\` 整包入参（保留原始 JSON 数值/键序），\`api-fields.json\` 标记 \`partial=true\`；本流水线通过读取 Handler/DTO/Service 源码抽出动态键并标注置信度：`);
  lines.push('');
  lines.push(table(
    ['方法与路径', '请求包装类', '入口类.方法', '抽出字段数', 'A / B / C', '关键字段样例'],
    partialRoutes.map((ep) => {
      const g = { A: 0, B: 0, C: 0 };
      for (const f of ep.fields) g[f.grade]++;
      return [
        code(`${ep.method} ${ep.path}`),
        code(ep.schema?.request?.type || '?'),
        code(`${ep.className}.${ep.handler}`),
        ep.fields.length,
        `${g.A} / ${g.B} / ${g.C}`,
        ep.fields.slice(0, 6).map((f) => code(f.name)).join(', ') + (ep.fields.length > 6 ? '…' : ''),
      ];
    }),
  ));

  // 3. Service-plane routes
  lines.push('');
  lines.push(`## 3. ${serviceLabel}接口明细（\`${serviceRepo || '未配置'}\`，共 ${servicePlane.length} 条）`);
  lines.push('');
  lines.push('### 3.1 服务面路由速览');
  lines.push('');
  lines.push(table(
    ['#', '方法', '路径', '控制器.方法', '字段数', 'A/B/C', '文档化'],
    servicePlane.map((ep, i) => {
      const g = { A: 0, B: 0, C: 0 };
      for (const f of ep.fields) g[f.grade]++;
      return [i + 1, ep.method, code(ep.path), code(`${ep.className}.${ep.handler}`), ep.fields.length, `${g.A}/${g.B}/${g.C}`, ep.documented ? '是' : '运维'];
    }),
  ));
  lines.push('');
  lines.push('### 3.2 服务面逐路由字段处理链');
  lines.push('');
  for (let i = 0; i < servicePlane.length; i++) {
    lines.push(renderEndpointBlock(servicePlane[i], i + 1));
  }

  // 4. Management-plane routes
  lines.push('');
  lines.push(`## 4. ${managementLabel}接口明细（\`${managementRepo || '未配置'}\`，共 ${managementPlane.length} 条）`);
  lines.push('');
  lines.push('### 4.1 管理面路由速览');
  lines.push('');
  lines.push(table(
    ['#', '方法', '路径', '控制器.方法', '字段数', 'A/B/C', '权限注解'],
    managementPlane.map((ep, i) => {
      const g = { A: 0, B: 0, C: 0 };
      for (const f of ep.fields) g[f.grade]++;
      const shortAuth = ep.auth.length > 56 ? `${ep.auth.slice(0, 55)}…` : ep.auth;
      return [i + 1, ep.method, code(ep.path), code(`${ep.className}.${ep.handler}`), ep.fields.length, `${g.A}/${g.B}/${g.C}`, shortAuth];
    }),
  ));
  lines.push('');
  lines.push('### 4.2 管理面逐路由字段处理链');
  lines.push('');
  for (let i = 0; i < managementPlane.length; i++) {
    lines.push(renderEndpointBlock(managementPlane[i], i + 1));
  }

  // 5. C-grade untracked fields
  lines.push('');
  lines.push(`## 5. C 类未追踪字段清单（共 ${summary.total.grades.C} 个字段，涉及 ${untrackedSummary.length} 条路由）`);
  lines.push('');
  lines.push(docsConfig.fieldTrace
    ? `> 以下字段静态分析未能确认最终落点或服务层使用路径，请按 \`${docsConfig.fieldTrace}\` 逐字段人工核查补全：`
    : '> 以下字段静态分析未能确认最终落点或服务层使用路径，请逐字段人工核查补全：');
  lines.push('');
  lines.push(table(
    ['仓库', '路由', '控制器.方法', 'C 类字段数', '未追踪字段清单'],
    untrackedSummary.map((u) => [
      u.repo,
      code(`${u.method} ${u.path}`),
      code(`${u.className}.${u.handler}`),
      u.count,
      u.fields.slice(0, 12).map(code).join(', ') + (u.fields.length > 12 ? ` …（共 ${u.count} 个）` : ''),
    ]),
  ));

  return `${lines.join('\n')}\n`;
}

export function runApi() {
  const manifest = readJson(path.join(OUT_DIR, 'manifest.json'));
  const dbJson = readJson(path.join(OUT_DIR, '01-database.json'));
  const tables = new Map((dbJson?.schema?.tables || []).map((t) => [t.name, t]));
  const settings = apiSettings();

  const servicePlane = settings.serviceRepo
    ? collect(SNAPSHOT_DIR, settings.serviceRepo, tables, { api: true, contractsDir: settings.contractsDir })
    : [];
  const managementPlane = settings.managementRepo
    ? collect(SNAPSHOT_DIR, settings.managementRepo, tables, { api: false })
    : [];

  // 对账 api-surface.json 与 api-fields.json
  const serviceRoot = settings.serviceRepo ? path.join(SNAPSHOT_DIR, settings.serviceRepo) : null;
  const contractRoot = serviceRoot
    ? (path.isAbsolute(settings.contractsDir) ? settings.contractsDir : path.join(serviceRoot, settings.contractsDir))
    : null;
  const surfPath = contractRoot ? path.join(contractRoot, 'api-surface.json') : null;
  const fieldsPath = contractRoot ? path.join(contractRoot, 'api-fields.json') : null;
  const surfaceAvailable = !!surfPath && exists(surfPath);
  const fieldsAvailable = !!fieldsPath && exists(fieldsPath);
  const surfaceRoutes = surfaceAvailable ? (readJson(surfPath)?.routes || []) : [];
  const fieldsRoutes = fieldsAvailable ? (readJson(fieldsPath)?.routes || []) : [];
  const keyOf = (r) => `${r.method} ${r.path}`;
  const surfKeys = new Set(surfaceRoutes.map(keyOf));
  const codeSvcKeys = new Set(servicePlane.map(keyOf));
  const serviceMissing = surfaceAvailable ? [...surfKeys].filter((k) => !codeSvcKeys.has(k)) : [];
  const serviceExtra = surfaceAvailable ? [...codeSvcKeys].filter((k) => !surfKeys.has(k)) : [];

  // Count unique annotation lines for the management plane so expanded routes are distinguishable.
  const mgmtUniqueLines = new Set(managementPlane.map((e) => `${e.file}:${e.line}`)).size;
  const unresolvedPaths = [...servicePlane, ...managementPlane].filter((e) => e.path.includes('【')).map((e) => `${e.repo}:${e.method} ${e.path}`);

  const partialRoutes = servicePlane.filter((e) => e.schema?.request?.partial);
  const allEndpoints = [...servicePlane, ...managementPlane];
  const untrackedSummary = allEndpoints
    .map((e) => {
      const cFields = e.fields.filter((f) => f.grade === 'C').map((f) => f.name);
      return cFields.length ? { repo: e.repo, method: e.method, path: e.path, className: e.className, handler: e.handler, count: cFields.length, fields: cFields } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));

  const summary = {
    service: summarizePlane(servicePlane),
    management: summarizePlane(managementPlane, { mappingAnnotations: mgmtUniqueLines }),
    total: summarizePlane(allEndpoints),
  };

  const reconciliation = {
    serviceSurfaceCount: surfaceRoutes.length,
    surfaceAvailable,
    fieldsAvailable,
    serviceMissing,
    serviceExtra,
    managementAnnotationCount: mgmtUniqueLines,
    unresolvedPaths,
    partialRequestRoutesInFieldsJson: fieldsAvailable ? fieldsRoutes.filter((r) => r.request?.partial).length : null,
  };

  // JSON 落盘去掉冗余 schema/annotations/parameters 原始 AST 对象以控制体积，保留结构化契约与证据
  const stripEp = (e) => ({
    repo: e.repo,
    method: e.method,
    path: e.path,
    documented: e.documented,
    surfaceNote: e.surfaceNote,
    file: e.file,
    line: e.line,
    className: e.className,
    handler: e.handler,
    auth: e.auth,
    idempotency: e.idempotency,
    partialRequest: !!e.schema?.request?.partial,
    requestType: e.schema?.request?.type || null,
    responseType: e.responseType,
    response: e.response,
    errors: e.errors,
    calls: e.calls,
    fields: e.fields.map((f) => ({
      name: f.name,
      javaName: f.javaName,
      source: f.source,
      type: f.type,
      required: f.required,
      constraints: f.constraints,
      file: f.file,
      line: f.line,
      grade: f.grade,
      checks: f.checks,
      changes: f.changes,
      service: f.service,
      writes: f.writes,
      uses: f.uses,
    })),
  });

  const result = {
    meta: { generatedAt: new Date().toISOString() },
    planes: {
      service: { repo: settings.serviceRepo, label: settings.serviceLabel },
      management: { repo: settings.managementRepo, label: settings.managementLabel },
    },
    summary,
    reconciliation,
    servicePlane: servicePlane.map(stripEp),
    managementPlane: managementPlane.map(stripEp),
    partialRoutes: partialRoutes.map((e) => ({ method: e.method, path: e.path, requestType: e.schema?.request?.type, fields: e.fields.length })),
    untrackedSummary,
  };

  writeJson(path.join(OUT_DIR, '03-api.json'), result);
  writeText(path.join(OUT_DIR, '03-api.md'), renderMarkdown({ ...result, servicePlane, managementPlane, partialRoutes }, manifest));
  return result;
}
