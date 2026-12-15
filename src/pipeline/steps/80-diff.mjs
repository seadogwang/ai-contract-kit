// 步骤 80：跨周期增量报告——对比本次 out/*.json 与上一次基线，输出 06-incremental.md/json 并更新基线。
import path from 'node:path';
import { OUT_DIR } from '../config.mjs';
import { readJson, writeJson, writeText, exists, table, code } from '../lib/util.mjs';

const BASELINE_FILE = 'baseline-state.json';

function compactState(outDir) {
  const manifest = readJson(path.join(outDir, 'manifest.json')) || { repos: {} };
  const db = readJson(path.join(outDir, '01-database.json')) || {};
  const msg = readJson(path.join(outDir, '02-messages.json')) || {};
  const api = readJson(path.join(outDir, '03-api.json')) || {};
  const enums = readJson(path.join(outDir, '04-enums.json')) || {};
  const lineage = readJson(path.join(outDir, '05-lineage.json')) || {};
  const report = readJson(path.join(outDir, 'scan-report.json')) || {};

  const snapshot = {};
  for (const [repo, info] of Object.entries(manifest.repos || {})) snapshot[repo] = info.shortSha || info.sha || '';

  const tables = {};
  for (const t of db.schema?.tables || []) {
    const cols = {};
    for (const c of t.columns || []) cols[c.name] = c.displayType || c.type || '';
    tables[t.name] = { createdIn: t.createdIn || '', cols };
  }

  const endpoints = {};
  for (const ep of [...(api.servicePlane || []), ...(api.managementPlane || [])]) {
    const fields = {};
    for (const f of ep.fields || []) fields[f.name] = `${f.type || ''}|${f.source || ''}|${f.grade || ''}`;
    endpoints[`${ep.repo}|${ep.method} ${ep.path}`] = { fields, responseType: ep.responseType || '' };
  }

  const listeners = {};
  for (const l of msg.listeners || []) listeners[`${l.repo}:${l.className}.${l.method}`] = `${l.topic}|${l.groupIdExpr || ''}`;

  const channels = {};
  for (const ch of msg.channels || []) {
    const fields = {};
    for (const f of ch.fields || []) fields[f.field] = f.status || '';
    channels[ch.id] = fields;
  }

  const contractEnums = {};
  for (const e of enums.contract?.enums || []) contractEnums[e.name] = (e.constants || []).map((c) => c.wire ?? c.name).join(',');
  const repoEnums = {};
  for (const e of enums.repoEnums || []) repoEnums[`${e.repo}:${e.name}`] = (e.constants || []).map((c) => c.wire ?? c.name).join(',');

  const rules = {};
  for (const f of report.findings || []) rules[`${f.ruleId}|${f.sourceRule}|${f.location}`] = f.severity;
  const ruleBySeverity = {};
  for (const f of report.findings || []) ruleBySeverity[f.severity] = (ruleBySeverity[f.severity] || 0) + 1;

  const hardMismatch = {};
  for (const h of enums.hardcodes?.java || []) if (h.inContract && h.caseMismatch) hardMismatch[`${h.repo}:${h.file}:${h.line}:${h.value}`] = h.suggestedConstant || '';
  const hardCounts = { java: (enums.hardcodes?.java || []).length, sql: (enums.hardcodes?.sql || []).length };

  const lineageTables = {};
  for (const t of lineage.tables || []) {
    lineageTables[t.name] = {
      writers: (t.writers || []).length,
      readers: (t.readers || []).length,
      writerEntries: (t.writers || []).filter((w) => (w.entries || []).length).length,
      triggers: (t.triggers || []).length,
    };
  }

  return {
    snapshot,
    tables,
    endpoints,
    listeners,
    channels,
    contractEnums,
    repoEnums,
    rules,
    ruleBySeverity,
    hardMismatch,
    hardCounts,
    lineageTables,
    meta: { generatedAt: new Date().toISOString() },
  };
}

function diffMap(prev, cur) {
  const added = [], removed = [], changed = [];
  const prevKeys = new Set(Object.keys(prev || {}));
  const curKeys = new Set(Object.keys(cur || {}));
  for (const k of curKeys) {
    if (!prevKeys.has(k)) added.push([k, cur[k]]);
    else if (JSON.stringify(prev[k]) !== JSON.stringify(cur[k])) changed.push([k, prev[k], cur[k]]);
  }
  for (const k of prevKeys) if (!curKeys.has(k)) removed.push([k, prev[k]]);
  return { added, removed, changed };
}

function renderMarkdown(prev, cur, diff, firstRun) {
  const lines = [];
  lines.push('# 跨模块契约定期扫描 · 增量报告');
  lines.push('');
  lines.push(`> 本次生成时间：${cur.meta.generatedAt}${firstRun ? ' · **首次运行**（无历史基线，已保存本次基线）' : ` · 对比上次基线：${prev.meta.generatedAt}`}`);
  lines.push('');
  lines.push('## 1. 快照基线变化');
  lines.push('');
  lines.push(table(
    ['仓库', '上次提交', '本次提交', '变化'],
    Object.keys(cur.snapshot).map((r) => [code(r), code(prev?.snapshot?.[r] || '—'), code(cur.snapshot[r]), firstRun ? '首次采集' : (prev?.snapshot?.[r] === cur.snapshot[r] ? '未变' : '🔴 已变化')]),
  ));
  lines.push('');
  if (firstRun) {
    lines.push('## 2. 基线规模（本次首次采集）');
    lines.push('');
    lines.push(table(
      ['对象', '数量'],
      [
        ['表 / 列', `${Object.keys(cur.tables).length} / ${Object.values(cur.tables).reduce((a, t) => a + Object.keys(t.cols).length, 0)}`],
        ['API 端点', Object.keys(cur.endpoints).length],
        ['消息消费者 / 链路', `${Object.keys(cur.listeners).length} / ${Object.keys(cur.channels).length}`],
        ['契约枚举 / 仓库枚举', `${Object.keys(cur.contractEnums).length} / ${Object.keys(cur.repoEnums).length}`],
        ['规则发现', `${Object.keys(cur.rules).length}（HIGH ${cur.ruleBySeverity.HIGH || 0} / MEDIUM ${cur.ruleBySeverity.MEDIUM || 0} / LOW ${cur.ruleBySeverity.LOW || 0}）`],
        ['血缘表记录', Object.keys(cur.lineageTables).length],
      ],
    ));
    lines.push('');
    lines.push('> 下次运行 `node run.mjs --all` 将展示新增/消失/变更项（表列、API 路由与字段、消息链、枚举、规则发现、血缘写读）。');
    return `${lines.join('\n')}\n`;
  }

  // 表结构增量
  lines.push('## 2. 数据库表结构增量');
  lines.push('');
  const tDiff = diffMap(prev.tables, cur.tables);
  const addedTables = tDiff.added.map(([k]) => k);
  const removedTables = tDiff.removed.map(([k]) => k);
  const colChanges = [];
  for (const [name, pv, cv] of tDiff.changed) {
    const cd = diffMap(pv.cols, cv.cols);
    for (const [c, v] of cd.added) colChanges.push([name, '新增列', c, String(v)]);
    for (const [c] of cd.removed) colChanges.push([name, '删除列', c, '']);
    for (const [c, a, b] of cd.changed) colChanges.push([name, '列类型变更', c, `${a} → ${b}`]);
  }
  lines.push(`- 新增表（${addedTables.length}）：${addedTables.slice(0, 40).map(code).join(', ') || '无'}`);
  lines.push(`- 删除表（${removedTables.length}）：${removedTables.slice(0, 40).map(code).join(', ') || '无'}`);
  lines.push(`- 列变更（${colChanges.length}）：`);
  lines.push(table(['表', '变更', '列', '类型/详情'], colChanges.slice(0, 80)));
  lines.push('');

  // API 增量
  lines.push('## 3. API 端点与字段增量');
  lines.push('');
  const aDiff = diffMap(prev.endpoints, cur.endpoints);
  lines.push(`- 新增路由（${aDiff.added.length}）：${aDiff.added.slice(0, 40).map(([k]) => code(k)).join(', ') || '无'}`);
  lines.push(`- 删除路由（${aDiff.removed.length}）：${aDiff.removed.slice(0, 40).map(([k]) => code(k)).join(', ') || '无'}`);
  const apiFieldChanges = [];
  for (const [k, pv, cv] of aDiff.changed) {
    if (pv.responseType !== cv.responseType) apiFieldChanges.push([k, '响应类型', `${pv.responseType} → ${cv.responseType}`]);
    const fd = diffMap(pv.fields, cv.fields);
    for (const [fn, ft] of fd.added) apiFieldChanges.push([k, `新增字段 ${fn}`, String(ft)]);
    for (const [fn] of fd.removed) apiFieldChanges.push([k, `删除字段 ${fn}`, '']);
    for (const [fn, a, b] of fd.changed) apiFieldChanges.push([k, `字段变更 ${fn}`, `${a} → ${b}`]);
  }
  lines.push(`- 字段/响应变更（${apiFieldChanges.length}）：`);
  lines.push(table(['路由', '变更', '详情'], apiFieldChanges.slice(0, 80)));
  lines.push('');

  // 消息链增量
  lines.push('## 4. 消息与 Topic 增量');
  lines.push('');
  const lDiff = diffMap(prev.listeners, cur.listeners);
  lines.push(`- 消费者新增（${lDiff.added.length}）：${lDiff.added.map(([k, v]) => `${code(k)} (${code(String(v))})`).join(', ') || '无'}`);
  lines.push(`- 消费者删除（${lDiff.removed.length}）：${lDiff.removed.map(([k]) => code(k)).join(', ') || '无'}`);
  lines.push(`- 消费者配置变更（${lDiff.changed.length}）：${lDiff.changed.map(([k, a, b]) => `${code(k)} ${code(String(a))}→${code(String(b))}`).join(', ') || '无'}`);
  const chDiff = diffMap(prev.channels, cur.channels);
  const msgFieldChanges = [];
  for (const [id, pv, cv] of chDiff.changed) {
    const fd = diffMap(pv, cv);
    for (const [f, st] of fd.added) msgFieldChanges.push([id, '新增字段', f, String(st)]);
    for (const [f] of fd.removed) msgFieldChanges.push([id, '删除字段', f, '']);
    for (const [f, a, b] of fd.changed) msgFieldChanges.push([id, '状态变更', f, `${a} → ${b}`]);
  }
  for (const [id] of chDiff.added) msgFieldChanges.push([id, '新增链路', '', '']);
  for (const [id] of chDiff.removed) msgFieldChanges.push([id, '链路消失', '', '']);
  lines.push(`- 链路/字段变更（${msgFieldChanges.length}）：`);
  lines.push(table(['链路/Topic', '变更', '字段', '详情'], msgFieldChanges.slice(0, 80)));
  lines.push('');

  // 枚举与硬编码增量
  lines.push('## 5. 枚举、常量与硬编码字面量增量');
  lines.push('');
  const cDiff = diffMap(prev.contractEnums, cur.contractEnums);
  const rDiff = diffMap(prev.repoEnums, cur.repoEnums);
  lines.push(`- 契约库枚举新增 ${cDiff.added.length} / 删除 ${cDiff.removed.length} / 取值变更 ${cDiff.changed.length}：${[...cDiff.added.map(([k]) => `+${k}`), ...cDiff.removed.map(([k]) => `-${k}`), ...cDiff.changed.map(([k]) => `~${k}`)].slice(0, 40).map(code).join(', ') || '无'}`);
  lines.push(`- 仓库枚举新增 ${rDiff.added.length} / 删除 ${rDiff.removed.length} / 取值变更 ${rDiff.changed.length}：${[...rDiff.added.map(([k]) => `+${k}`), ...rDiff.removed.map(([k]) => `-${k}`), ...rDiff.changed.map(([k]) => `~${k}`)].slice(0, 40).map(code).join(', ') || '无'}`);
  lines.push(`- 字面量计数：Java ${prev.hardCounts.java} → ${cur.hardCounts.java}；SQL ${prev.hardCounts.sql} → ${cur.hardCounts.sql}`);
  const hDiff = diffMap(prev.hardMismatch, cur.hardMismatch);
  lines.push(`- 契约大小写冲突硬编码：新增 ${hDiff.added.length}，消除 ${hDiff.removed.length}`);
  lines.push(table(['变化', '位置:值', '契约常量'], [...hDiff.added.map(([k, v]) => ['新增', k, v]), ...hDiff.removed.map(([k, v]) => ['消除', k, v])].slice(0, 60)));
  lines.push('');

  // 规则发现增量
  lines.push('## 6. 规则扫描发现增量');
  lines.push('');
  const ruDiff = diffMap(prev.rules, cur.rules);
  const addedByRule = {};
  for (const [k, sev] of ruDiff.added) {
    const ruleId = k.split('|')[0];
    addedByRule[ruleId] = addedByRule[ruleId] || { count: 0, sev };
    addedByRule[ruleId].count++;
  }
  const fixedByRule = {};
  for (const [k] of ruDiff.removed) {
    const ruleId = k.split('|')[0];
    fixedByRule[ruleId] = (fixedByRule[ruleId] || 0) + 1;
  }
  lines.push(`- 总发现：${Object.keys(prev.rules).length} → ${Object.keys(cur.rules).length}（新增 ${ruDiff.added.length}，消除 ${ruDiff.removed.length}）`);
  lines.push(`- 严重度分布：上次 ${JSON.stringify(prev.ruleBySeverity)} → 本次 ${JSON.stringify(cur.ruleBySeverity)}`);
  lines.push(table(
    ['规则编号', '新增', '消除'],
    [...new Set([...Object.keys(addedByRule), ...Object.keys(fixedByRule)])].sort().map((r) => [code(r), addedByRule[r]?.count || 0, fixedByRule[r] || 0]),
  ));
  lines.push('');

  // 血缘增量
  lines.push('## 7. 数据血缘增量');
  lines.push('');
  const liDiff = diffMap(prev.lineageTables, cur.lineageTables);
  const liChanges = [];
  for (const [name, pv, cv] of liDiff.changed) {
    const bits = [];
    for (const k of ['writers', 'readers', 'writerEntries', 'triggers']) {
      if (pv[k] !== cv[k]) bits.push(`${k} ${pv[k]}→${cv[k]}`);
    }
    if (bits.length) liChanges.push([name, bits.join('；')]);
  }
  lines.push(`- 新增表血缘 ${liDiff.added.length} / 消失 ${liDiff.removed.length} / 读写变化 ${liChanges.length}`);
  lines.push(table(['表', '变化'], liChanges.slice(0, 60)));

  return `${lines.join('\n')}\n`;
}

export function runDiff() {
  const cur = compactState(OUT_DIR);
  const prevPath = path.join(OUT_DIR, BASELINE_FILE);
  const prev = exists(prevPath) ? readJson(prevPath) : null;
  const firstRun = !prev;
  let diffSummary;
  if (firstRun) {
    diffSummary = { firstRun: true };
  } else {
    const summary = (a, b, label) => {
      const d = diffMap(a, b);
      return `${label}: +${d.added.length} -${d.removed.length} ~${d.changed.length}`;
    };
    diffSummary = {
      firstRun: false,
      snapshotChanged: Object.keys(cur.snapshot).filter((r) => prev.snapshot?.[r] !== cur.snapshot[r]),
      tables: summary(prev.tables, cur.tables, 'tables'),
      endpoints: summary(prev.endpoints, cur.endpoints, 'endpoints'),
      listeners: summary(prev.listeners, cur.listeners, 'listeners'),
      channels: summary(prev.channels, cur.channels, 'channels'),
      contractEnums: summary(prev.contractEnums, cur.contractEnums, 'contractEnums'),
      repoEnums: summary(prev.repoEnums, cur.repoEnums, 'repoEnums'),
      rules: summary(prev.rules, cur.rules, 'rules'),
      lineageTables: summary(prev.lineageTables, cur.lineageTables, 'lineageTables'),
    };
  }
  const report = { meta: cur.meta, firstRun, summary: diffSummary };
  writeText(path.join(OUT_DIR, '06-incremental.md'), renderMarkdown(prev, cur, diffSummary, firstRun));
  writeJson(path.join(OUT_DIR, '06-incremental.json'), report);
  writeJson(prevPath, cur);
  return report;
}
