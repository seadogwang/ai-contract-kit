// 步骤 70：渲染规则目录 + 执行全部机器规则（CMC / NG / Flyway + 流水线自有检查），产出 scan-report.json + scan-report.md。
import path from 'node:path';
import {
  WORKSPACE,
  SNAPSHOT_DIR,
  OUT_DIR,
  JAVA_REPOS,
  REPOS,
  ROLES,
  SCAN_CONFIG,
  resolveProfilePath,
} from '../config.mjs';
import { readJson, writeJson, writeText, exists, table, code } from '../lib/util.mjs';
import { renderRulesMarkdown } from '../lib/rules-render.mjs';
import {
  runCmcOnSnapshots,
  runNgOnSnapshots,
  runFlywayCheck,
  checkDbColumnConsistency,
  checkDbRelationTypes,
  checkSchemaTestSync,
  checkValidOnUnconstrainedRecord,
  checkMybatisNumericEmptyStr,
  checkFloatMoneyAndBigDecimalEquals,
  checkDefaultTimezone,
  checkMsgFieldDiff,
  checkMsgNotifRouting,
  checkMsgNoOutbox,
  checkContractRegistryGap,
  checkContractHardcode,
} from '../lib/rule-checks.mjs';

const SEV_ORDER = { HIGH: 0, MEDIUM: 1, LOW: 2 };

function renderScanReport(report, manifest) {
  const { meta, summary, toolRuns, byRule, findings, cleanRules, pendingAiRules, pendingManualSql } = report;
  const lines = [];

  lines.push('# 跨模块契约定期扫描报告');
  lines.push('');
  if (meta.rulesConfigured) {
    lines.push(`> 扫描时间：${meta.generatedAt} · 规则目录版本：\`${meta.rulesVersion}\`（共 ${summary.totalRules} 条，其中机器规则 ${summary.scriptRules} 条、AI 读码 ${summary.aiRules} 条、人工只读 SQL ${summary.manualSqlRules} 条、通用纪律 ${summary.disciplineRules} 条）`);
  } else {
    lines.push(`> 扫描时间：${meta.generatedAt} · 规则目录：**未配置**（${meta.rulesNotice || '请设置 scan.rules.catalog'}）`);
  }
  lines.push('');

  // 1. Scan scope
  lines.push('## 1. 扫描范围（只读快照基线）');
  lines.push('');
  lines.push(table(
    ['仓库', '基线分支', '提交号', '快照状态'],
    Object.entries(manifest?.repos || {}).map(([name, info]) => [
      code(name),
      code(info.ref || 'origin/master'),
      code(info.shortSha || '?'),
      info.fetchError ? `⚠️ ${info.fetchError}` : (info.reused ? '复用只读快照' : '已重新导出'),
    ]),
  ));
  lines.push('');
  lines.push('> 本报告不修改仓库代码、不写数据库。');

  // 2. Checker execution summary
  lines.push('');
  lines.push('## 2. 机器检查器执行汇总');
  lines.push('');
  lines.push(table(
    ['检查器', '状态', '总发现', 'HIGH', 'MEDIUM', 'LOW', '备注 / 计数'],
    toolRuns.map((t) => [
      code(t.name),
      t.executed ? '已执行' : '⚠️ 未执行',
      t.count,
      t.high,
      t.med,
      t.low,
      t.note || '—',
    ]),
  ));

  // 2.1 按规则聚合
  lines.push('');
  lines.push('### 2.1 机器规则命中统计（按规则编号）');
  lines.push('');
  lines.push(table(
    ['规则编号', '规则名', '执行器', '发现数', 'HIGH', 'MEDIUM', 'LOW'],
    byRule.map((r) => [code(r.ruleId), r.title, code(r.executor || '—'), r.total, r.high, r.med, r.low]),
  ));

  // 3. Findings
  lines.push('');
  lines.push('## 3. 机器扫描问题表');
  lines.push('');
  const renderFindingsTable = (items, limit = 150) => {
    const shown = items.slice(0, limit);
    const out = [table(
      ['#', '规则', '来源', '严重度', '位置（文件:行 / 对象）', '问题说明', '状态'],
      shown.map((f, i) => [
        i + 1,
        code(f.ruleId),
        code(`${f.sourceTool}/${f.sourceRule}`),
        f.severity === 'HIGH' ? '🔴 HIGH' : (f.severity === 'MEDIUM' ? '🟠 MEDIUM' : 'LOW'),
        code(f.location),
        f.summary,
        f.status,
      ]),
    )];
    if (items.length > limit) {
      out.push('');
      out.push(`> 仅展示前 ${limit} 条，完整 ${items.length} 条见 \`scan-report.json\`。`);
    }
    return out.join('\n');
  };

  // Findings grouped by severity.
  const highs = findings.filter((f) => f.severity === 'HIGH');
  const meds = findings.filter((f) => f.severity === 'MEDIUM');
  const lows = findings.filter((f) => f.severity === 'LOW');

  lines.push(`### 3.1 高严重度发现（HIGH：${highs.length} 条）`);
  lines.push('');
  lines.push(highs.length ? renderFindingsTable(highs, 120) : '无。');
  lines.push('');
  lines.push(`### 3.2 中严重度发现（MEDIUM：${meds.length} 条）`);
  lines.push('');
  lines.push(meds.length ? renderFindingsTable(meds, 120) : '无。');
  lines.push('');
  lines.push(`### 3.3 低严重度与提示项（LOW：${lows.length} 条，展示前 80 条）`);
  lines.push('');
  lines.push(lows.length ? renderFindingsTable(lows, 80) : '无。');

  // 4. Rules reported clean by the optional catalog.
  lines.push('');
  lines.push('## 4. 已执行且 0 发现的机器规则');
  lines.push('');
  if (!meta.rulesConfigured) {
    lines.push('未配置规则目录（scan.rules.catalog），无法列出规则级元数据。');
  } else if (cleanRules.length) {
    lines.push(table(
      ['规则编号', '规则名', '执行器', '检查内容'],
      cleanRules.map((r) => [code(r.id), r.title, code(r.executor || '—'), r.what]),
    ));
  } else {
    lines.push('无。');
  }
  lines.push('');

  // 5. Pending AI/manual checks from the optional catalog.
  lines.push('## 5. 待执行检查单（AI 读码 + 人工只读 SQL）');
  lines.push('');
  if (!meta.rulesConfigured) {
    lines.push('未配置规则目录（scan.rules.catalog），AI 读码与人工 SQL 检查单为空。');
  } else {
    lines.push('> 以下规则需要沿调用链人工/AI 读码或连接只读库执行 SQL，本次脚本扫描**未自动判定**：');
    lines.push('');
    lines.push(`### 5.1 AI 读码沿调用链检查单（${pendingAiRules.length} 条）`);
    lines.push('');
    lines.push(table(
      ['规则编号', '批次', '规则名', '严重度', '执行方法（摘录）'],
      pendingAiRules.map((r) => [code(r.id), code(r.batch), r.title, r.severity, r.how]),
    ));
    lines.push('');
    lines.push(`### 5.2 人工只读 SQL 检查单（${pendingManualSql.length} 条）`);
    lines.push('');
    lines.push(table(
      ['规则编号', '批次', '规则名', '说明'],
      pendingManualSql.map((r) => [code(r.id), code(r.batch), r.title, r.what]),
    ));
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

export async function runRules() {
  const rulesConfig = SCAN_CONFIG.rules || {};
  const rulesPath = rulesConfig.catalog ? resolveProfilePath(rulesConfig.catalog) : null;
  const rulesDoc = rulesPath ? readJson(rulesPath) : null;
  const rules = Array.isArray(rulesDoc?.rules) ? rulesDoc.rules : [];
  const rulesConfigured = !!rulesDoc;
  if (rulesConfigured) {
    writeText(path.join(OUT_DIR, 'contract-scan-rules.md'), renderRulesMarkdown(rulesDoc));
  }

  const manifest = readJson(path.join(OUT_DIR, 'manifest.json'));
  const dbJson = readJson(path.join(OUT_DIR, '01-database.json'));
  const msgJson = readJson(path.join(OUT_DIR, '02-messages.json'));
  const enumsJson = readJson(path.join(OUT_DIR, '04-enums.json'));
  const javaSnaps = Object.fromEntries(JAVA_REPOS.map((r) => [r, path.join(SNAPSHOT_DIR, r)]));
  const umbrellaRepo = ROLES.umbrella || Object.keys(REPOS).find((name) => REPOS[name].kind === 'umbrella') || null;
  const umbrellaSnap = umbrellaRepo ? path.join(SNAPSHOT_DIR, umbrellaRepo) : null;
  const resolveInUmbrella = (value) => {
    if (!value) return null;
    if (path.isAbsolute(value)) return value;
    return umbrellaSnap ? path.join(umbrellaSnap, value) : null;
  };
  const exceptionsPath = resolveInUmbrella(rulesConfig.exceptionsPath);
  const normalizationRegistry = resolveInUmbrella(rulesConfig.normalizationRegistry);
  const contractRepo = ROLES.contractRepo || ROLES.engine || null;
  const contractModule = ROLES.contractModule || (contractRepo ? REPOS[contractRepo]?.contractModule : null) || null;
  const backendRepo = ROLES.backend || Object.keys(REPOS).find((name) => REPOS[name].kind === 'java' && REPOS[name].migrations) || null;
  const backendGitRoot = backendRepo ? path.join(WORKSPACE, backendRepo) : null;
  const mapping = rulesConfig.mapping && typeof rulesConfig.mapping === 'object' ? rulesConfig.mapping : {};

  const mapFinding = (finding) => {
    const mapped = mapping[finding.ruleId] ?? mapping[finding.sourceRule];
    if (!mapped) return finding;
    const copy = { ...finding };
    if (typeof mapped === 'string') copy.ruleId = mapped;
    else if (typeof mapped === 'object') {
      if (mapped.id) copy.ruleId = mapped.id;
      if (mapped.severity) copy.severity = mapped.severity;
    }
    return copy;
  };

  const toolRuns = [];
  const allFindings = [];
  const recordTool = (name, executed, findings, note = '') => {
    const mapped = (findings || []).map(mapFinding);
    allFindings.push(...mapped);
    toolRuns.push({
      name, executed, count: mapped.length,
      high: mapped.filter((f) => f.severity === 'HIGH').length,
      med: mapped.filter((f) => f.severity === 'MEDIUM').length,
      low: mapped.filter((f) => f.severity === 'LOW').length,
      note,
    });
  };

  // A) Existing checkers
  const cmc = await runCmcOnSnapshots(javaSnaps, {
    exceptionsPath,
    serviceOwnedEnums: rulesConfig.serviceOwnedEnums || [],
    contractRepo,
    contractModule,
  });
  recordTool('contract-consistency', cmc.executed, cmc.findings,
    cmc.executed ? `block=${cmc.counts.block}, warn=${cmc.counts.warn}, rules=${Object.entries(cmc.counts.byRule).map(([k, v]) => `${k}:${v}`).join(' ')}` : cmc.reason);

  const ng = await runNgOnSnapshots(javaSnaps, {
    registryPath: normalizationRegistry,
    exceptionsPath,
    backendRepo,
    contractRepo,
    contractModule,
  });
  recordTool('code-normalization', ng.executed, ng.findings,
    ng.executed ? `block=${ng.counts.block}, warn=${ng.counts.warn}, rules=${Object.entries(ng.counts.byRule).map(([k, v]) => `${k}:${v}`).join(' ')}` : ng.reason);

  const backendSha = backendRepo ? (manifest?.repos?.[backendRepo]?.sha || 'origin/master') : 'origin/master';
  const fw = runFlywayCheck(backendGitRoot, dbJson, backendSha, { backendRepo: backendRepo || 'backend' });
  recordTool('flyway', fw.executed, fw.findings, fw.executed ? (fw.summary || '0 warnings / 0 unhandled') : '未配置 roles.backend 或 Flyway 检查工具缺失');

  // B) Pipeline-owned machine checks
  const optionalGapChannels = (SCAN_CONFIG.messages || {}).optionalGapChannels || [];
  const pipeChecks = [
    ['pipeline:db-column-consistency', () => checkDbColumnConsistency(dbJson), '来自 01-database.json 跨表同名列分析'],
    ['pipeline:db-relation-types', () => checkDbRelationTypes(dbJson), '来自 01-database.json 外键与疑似关联'],
    ['pipeline:valid-on-unconstrained-record', () => checkValidOnUnconstrainedRecord(javaSnaps), '扫描 @Valid 标在零约束 record/DTO 上'],
    ['pipeline:mybatis-numeric-empty-str', () => checkMybatisNumericEmptyStr(javaSnaps, dbJson), '扫描 Mapper XML 数值参数 != \'\''],
    ['pipeline:float-money-or-bigdecimal-equals', () => checkFloatMoneyAndBigDecimalEquals(javaSnaps), '扫描金额浮点与 BigDecimal.equals'],
    ['pipeline:default-timezone', () => checkDefaultTimezone(javaSnaps, { timezoneProperty: rulesConfig.timezoneProperty || '' }), '扫描无参 now() / systemDefault()'],
    ['pipeline:msg-field-diff', () => checkMsgFieldDiff(msgJson, { optionalGapChannels }), '来自 02-messages.json 发布↔消费字段对照'],
    ['pipeline:msg-notif-routing', () => checkMsgNotifRouting(msgJson), '来自 02-messages.json 通知类型路由对照'],
    ['pipeline:msg-no-outbox', () => checkMsgNoOutbox(msgJson), '来自 02-messages.json 无 outbox 直发清单'],
    ['pipeline:contract-registry-gap', () => checkContractRegistryGap(enumsJson, {
      contractLabel: enumsJson?.contractLabel || 'contract',
      registryLabel: rulesConfig.contractRegistryLabel || 'configured registry',
    }), '来自 04-enums.json 契约库登记册对账'],
    ['pipeline:contract-hardcode', () => checkContractHardcode(enumsJson), '来自 04-enums.json 契约大小写冲突硬编码与未登记码'],
  ];
  for (const [name, fn, note] of pipeChecks) {
    const findings = fn();
    recordTool(name, true, findings, note);
  }

  // Optional configured test-schema comparison.
  const schemaTest = rulesConfig.schemaTest;
  if (schemaTest?.path) {
    const target = schemaTest.repo && (REPOS[schemaTest.repo] || ROLES[schemaTest.repo])
      ? (REPOS[schemaTest.repo] ? schemaTest.repo : ROLES[schemaTest.repo])
      : (ROLES.engine || contractRepo || backendRepo);
    const snap = target ? javaSnaps[target] : null;
    if (snap) {
      recordTool('pipeline:schema-test-sync', true,
        checkSchemaTestSync(dbJson, snap, { relativePath: schemaTest.path, repoName: target }),
        '配置的测试 schema 与迁移回放结果对比');
    } else {
      recordTool('pipeline:schema-test-sync', false, [], '未找到 scan.rules.schemaTest.repo 对应的仓库');
    }
  } else {
    recordTool('pipeline:schema-test-sync', false, [], '未配置 scan.rules.schemaTest');
  }

  // Merge duplicate findings from different tools at the same rule/location.
  const deduped = [];
  const byKey = new Map();
  for (const f of allFindings) {
    const k = `${f.ruleId}\0${f.location}`;
    const prev = byKey.get(k);
    if (prev) {
      if (!prev.sourceTool.split('+').includes(f.sourceTool)) prev.sourceTool += `+${f.sourceTool}`;
      if (!prev.sourceRule.split('+').includes(f.sourceRule)) prev.sourceRule += `+${f.sourceRule}`;
      if ((SEV_ORDER[f.severity] ?? 9) < (SEV_ORDER[prev.severity] ?? 9)) prev.severity = f.severity;
    } else {
      const copy = { ...f };
      byKey.set(k, copy);
      deduped.push(copy);
    }
  }
  allFindings.length = 0;
  allFindings.push(...deduped);

  allFindings.sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9)
    || a.ruleId.localeCompare(b.ruleId)
    || a.location.localeCompare(b.location));

  const byRuleMap = new Map();
  for (const r of rules.filter((x) => x.mode === 'script' && x.executor)) {
    byRuleMap.set(r.id, { ruleId: r.id, title: r.title, executor: r.executor, total: 0, high: 0, med: 0, low: 0 });
  }
  for (const f of allFindings) {
    if (!byRuleMap.has(f.ruleId)) {
      const def = rules.find((x) => x.id === f.ruleId);
      byRuleMap.set(f.ruleId, { ruleId: f.ruleId, title: def?.title || f.ruleId, executor: def?.executor || f.sourceTool, total: 0, high: 0, med: 0, low: 0 });
    }
    const row = byRuleMap.get(f.ruleId);
    row.total++;
    if (f.severity === 'HIGH') row.high++;
    else if (f.severity === 'MEDIUM') row.med++;
    else row.low++;
  }
  const byRule = [...byRuleMap.values()].sort((a, b) => b.high - a.high || b.med - a.med || b.total - a.total || a.ruleId.localeCompare(b.ruleId));

  const hitRuleIds = new Set(allFindings.map((f) => f.ruleId));
  const cleanRules = rules.filter((r) => r.mode === 'script' && r.executor && !hitRuleIds.has(r.id));
  const pendingAiRules = rules.filter((r) => r.mode === 'ai-review');
  const pendingManualSql = rules.filter((r) => r.mode === 'manual-sql');

  const bySeverity = { HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const f of allFindings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;

  const summary = {
    totalRules: rules.length,
    scriptRules: rules.filter((r) => r.mode === 'script').length,
    aiRules: pendingAiRules.length,
    manualSqlRules: pendingManualSql.length,
    disciplineRules: rules.filter((r) => r.mode === 'discipline').length,
    executedTools: toolRuns.filter((t) => t.executed).length,
    totalTools: toolRuns.length,
    totalFindings: allFindings.length,
    bySeverity,
    cleanScriptRules: cleanRules.length,
  };

  const rulesNotice = rulesConfigured
    ? ''
    : (rulesPath ? `未找到或无法读取规则目录: ${rulesPath}` : '未配置 scan.rules.catalog');
  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      rulesVersion: rulesDoc?.version || null,
      rulesConfigured,
      rulesNotice,
    },
    summary,
    toolRuns,
    byRule,
    findings: allFindings,
    cleanRules,
    pendingAiRules,
    pendingManualSql,
  };

  writeJson(path.join(OUT_DIR, 'scan-report.json'), report);
  writeText(path.join(OUT_DIR, 'scan-report.md'), renderScanReport(report, manifest));
  return report;
}
