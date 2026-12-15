// 步骤 20：产出契约文档①《数据库表结构、同名字段一致性与疑似关联》（01-database.json + 01-database.md）。
import path from 'node:path';
import { SNAPSHOT_DIR, OUT_DIR, JAVA_REPOS, REPOS, ROLES, SCAN_CONFIG, findRepoByKind } from '../config.mjs';
import { readJson, readText, writeJson, writeText, exists, table, code } from '../lib/util.mjs';
import { replayMigrations } from '../lib/ddl-replay.mjs';
import { exportFromCatalog, parseDbSpec } from '../lib/ddl-catalog.mjs';
import { analyzeColumnConsistency } from '../lib/db-consistency.mjs';
import { analyzeRelations } from '../lib/db-relations.mjs';

// 复用 docs/data-dictionary.md 里的表/列业务说明（只补空缺，不覆盖库内 COMMENT）
function loadDictDescriptions(docsSnapDir, dictionaryPath = 'data-dictionary.md') {
  const td = new Map();
  const cd = new Map();
  const p = path.isAbsolute(dictionaryPath) ? dictionaryPath : path.join(docsSnapDir || '.', dictionaryPath);
  if (!exists(p)) return { td, cd };
  let cur = '';
  for (const line of readText(p).split('\n')) {
    const m = /^## ([a-z0-9_]+)\s*$/.exec(line);
    if (m) { cur = m[1]; continue; }
    if (!cur) continue;
    const descM = /^> (.+?) · PostgreSQL\s*$/.exec(line);
    if (descM && descM[1] !== '—' && descM[1] !== '-') td.set(cur, descM[1].trim());
    if (line.startsWith('| `')) {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((x) => x.trim());
      if (cells.length >= 6) {
        const desc = cells.slice(5).join(' | ').trim();
        if (desc) cd.set(`${cur}.${cells[0].replace(/`/g, '')}`, desc);
      }
    }
  }
  return { td, cd };
}

function keyBadges(t) {
  const map = new Map();
  for (const c of t.pk) map.set(c, 'PRI');
  for (const u of t.uniques) if (u.cols[0] && !map.has(u.cols[0])) map.set(u.cols[0], 'UNI');
  for (const ix of t.indexes) {
    if (!ix.cols[0] || map.has(ix.cols[0])) continue;
    map.set(ix.cols[0], ix.unique ? 'UNI' : 'MUL');
  }
  return map;
}

function renderMarkdown(data, manifest) {
  const { meta, summary, schema, consistency, relations } = data;
  const lines = [];
  const backendRepo = ROLES.backend || Object.keys(REPOS).find((name) => REPOS[name].kind === 'java' && REPOS[name].migrations) || null;
  const docsRepo = findRepoByKind('docs');
  const backendSha = backendRepo ? (manifest?.repos?.[backendRepo]?.shortSha || '?') : '?';
  const docsSha = docsRepo ? (manifest?.repos?.[docsRepo]?.shortSha || '?') : '?';

  lines.push('# 01 · 数据库表结构、字段一致性与疑似关联契约');
  lines.push('');
  lines.push(`> 生成时间：${meta.generatedAt} · 来源：**${meta.source}**（版本上限 \`${meta.maxVersion}\`，\`${backendRepo || 'backend'}@${backendSha}\`${docsRepo ? `，\`${docsRepo}@${docsSha}\`` : ''}）`);
  if (meta.source === 'flyway-offline-replay') {
    lines.push(`> **说明**：当前未指定已迁移到最新版本的本地库，结构由 ${meta.sqlMigrations} 个 SQL 迁移与 ${meta.javaMigrations} 个 Java 迁移离线回放生成（告警 ${schema.warnings.length}，未识别 ${schema.unhandled.length}）。`);
  }
  lines.push('');
  lines.push('## 总览指标');
  lines.push('');
  lines.push(table(
    ['指标', '数量', '说明'],
    [
      ['主表数', summary.tables, `月分区子表并入父表（另有 ${schema.droppedTables.length} 张历史已删除表）`],
      ['总列数', summary.columns, `跨表共享列名 ${consistency.totalSharedColumns} 个`],
      ['物理外键', summary.foreignKeys, `列类型不一致 ${relations.summary.physicalFkMismatches} 条`],
      ['唯一约束 / CHECK / 索引 / 触发器', `${summary.uniques} / ${summary.checks} / ${summary.indexes} / ${summary.triggers}`, '仅统计存活主表'],
      ['同名字段不一致组', summary.inconsistentGroups, `高风险(红) ${consistency.highCount} · 中风险 ${consistency.mediumCount} · 低风险 ${consistency.lowCount}`],
      ['疑似关联（无物理外键）', summary.inferredRelations, `有 SQL JOIN 证据 ${relations.summary.bySqlJoin} · 仅命名吻合 ${relations.summary.byNamingOnly} · 数据抽样 ${relations.summary.byDataSample} · 两端类型不一致 ${relations.summary.inferredTypeMismatches}`],
    ],
  ));

  // 1. 回放边界与动态块
  lines.push('');
  lines.push('## 1. 结构来源与动态 DDL 留痕');
  lines.push('');
  if (schema.dynamicPartitions.length) {
    lines.push('### 1.1 动态月分区创建（未展开具体月份子表）');
    lines.push('');
    lines.push(table(
      ['迁移位置', '父表', 'DDL 片段'],
      schema.dynamicPartitions.map((d) => [`${d.file}:${d.line}`, d.parents.map(code).join(', '), code(d.snippet)]),
    ));
    lines.push('');
  }
  if (schema.dynamicBlocks.length) {
    lines.push('### 1.2 DO 块内的条件 / 动态 DDL 处理记录');
    lines.push('');
    lines.push(table(
      ['迁移位置', '状态', '类别', '说明'],
      schema.dynamicBlocks.map((b) => [
        `${b.file}:${b.line}`,
        b.status,
        b.kind || '',
        b.reason || (b.targets ? `展开到 ${b.targets.join(', ')}` : (b.table ? `${b.table} (${b.needle || b.to || ''})` : code(b.snippet || ''))),
      ]),
    ));
    lines.push('');
  }
  if (schema.javaMigrationReport?.length) {
    lines.push('### 1.3 Java 迁移 DDL 处理记录');
    lines.push('');
    lines.push(table(
      ['Java 迁移', '已回放持久 DDL', '跳过（临时表 / 触发器开关 / 动态表名）'],
      schema.javaMigrationReport.map((j) => [
        code(j.file),
        j.applied.length ? j.applied.map((a) => `L${a.line}: ${a.snippet}`).join('；') : '无',
        j.skipped.length ? j.skipped.map((s) => `L${s.line}(${s.reason})`).join('，') : '无',
      ]),
    ));
    lines.push('');
  }

  // 2. 物理外键与一致性
  lines.push('## 2. 物理外键清单与列类型一致性');
  lines.push('');
  lines.push(table(
    ['子表', '子表列（类型）', '父表', '父表列（类型）', '类型一致', '级联', '约束名', '来源'],
    relations.physicalFks.map((f) => [
      code(f.childTable),
      f.pairs.map((p) => `${p.childCol}(${p.childType})`).join(', '),
      code(f.parentTable),
      f.pairs.map((p) => `${p.parentCol}(${p.parentType})`).join(', '),
      f.allTypesMatch ? '一致' : '🔴 不一致',
      `DEL:${f.onDelete} / UPD:${f.onUpdate}`,
      code(f.name),
      f.s,
    ]),
  ));

  // 3. 跨表同名字段一致性
  lines.push('');
  lines.push('## 3. 跨表同名字段一致性检查');
  lines.push('');
  lines.push('### 3.1 高风险差异（🔴 金额·比例·时间·编码·标识类的类型/长度/精度/时区不一致）');
  lines.push('');
  const highs = consistency.groups.filter((g) => g.severity === 'HIGH');
  lines.push(table(
    ['列名', '分类', '涉及表数', '类型分布', '备注 / 已知口径'],
    highs.map((g) => [
      code(g.column),
      g.category,
      g.tableCount,
      g.byType.map((b) => `\`${b.type}\`(${b.count}: ${b.tables.slice(0, 4).join(', ')}${b.tables.length > 4 ? '…' : ''})`).join(' ； '),
      g.acceptedNote || (g.nullDiff ? '同时存在可空差异' : ''),
    ]),
  ));

  lines.push('');
  lines.push('### 3.2 中风险差异（🟡 其它类型差异，或核心字段可空不一致）');
  lines.push('');
  const meds = consistency.groups.filter((g) => g.severity === 'MEDIUM');
  lines.push(table(
    ['列名', '分类', '涉及表数', '差异维度', '类型 / 可空分布'],
    meds.map((g) => [
      code(g.column),
      g.category,
      g.tableCount,
      [g.typeDiff && '类型', g.nullDiff && '可空', g.defaultDiff && '默认'].filter(Boolean).join('+'),
      g.typeDiff
        ? g.byType.map((b) => `\`${b.type}\`(${b.count})`).join(' / ')
        : `类型统一 \`${g.types[0]}\`；可空：${g.nulls.join(' vs ')}`,
    ]),
  ));
  lines.push('');
  lines.push(`> 另有低风险差异（仅非核心列可空或默认值不同）**${consistency.lowCount}** 组，完整明细见 \`01-database.json\`。`);

  // 4. 疑似关联
  lines.push('');
  lines.push('## 4. 无物理外键的疑似关联（全部标「疑似」）');
  lines.push('');
  lines.push(`> 推断分级：**SQL JOIN 证据**（从配置的 Java 仓 Mapper XML 与 Java SQL 的等值连接中抽出，${relations.summary.bySqlJoin} 条）> **数据抽样吻合**（${relations.sampling.executed ? `${relations.summary.byDataSample} 条` : `未执行：${relations.sampling.reason}`}）> **仅命名吻合**（按唯一业务键或 \`<表>_id → <表>.id\` 推断，${relations.summary.byNamingOnly} 条）。另检测到 ${relations.sqlHitsPhysical} 处 SQL 连接直接命中现有物理外键。`);
  lines.push('');

  const relMismatches = relations.inferredRelations.filter((r) => !r.typeMatch);
  if (relMismatches.length) {
    lines.push('### 4.1 疑似关联两端字段类型不一致（🔴 重点核查）');
    lines.push('');
    lines.push(table(
      ['状态', '子表.列（类型）', '父表.列（类型）', '证据级别', '关系类型', '证据 / 依据'],
      relMismatches.map((r) => [
        '疑似',
        `${code(`${r.childTable}.${r.childCol}`)} (${r.childType})`,
        `${code(`${r.parentTable}.${r.parentCol}`)} (${r.parentType})`,
        r.level,
        r.kind,
        r.evidence.length ? r.evidence.slice(0, 3).map(code).join('；') : r.note,
      ]),
    ));
    lines.push('');
  }

  const sqlRels = relations.inferredRelations.filter((r) => r.level === 'SQL_JOIN');
  lines.push(`### 4.2 级别一：有 SQL JOIN / WHERE 等值证据的疑似关联（${sqlRels.length} 条）`);
  lines.push('');
  lines.push(table(
    ['状态', '表 A.列（类型）', '→ 表 B.列（类型）', '一致', '形态', '仓库', '证据位置（最多列 3 处）'],
    sqlRels.map((r) => [
      '疑似',
      `${code(`${r.childTable}.${r.childCol}`)} (${r.childType})`,
      `${code(`${r.parentTable}.${r.parentCol}`)} (${r.parentType})`,
      r.typeMatch ? '一致' : '🔴 不一致',
      r.kind,
      r.repos.join(', '),
      r.evidence.slice(0, 3).map(code).join('；') + (r.evidence.length > 3 ? ` 等 ${r.evidence.length} 处` : ''),
    ]),
  ));

  const nameRels = relations.inferredRelations.filter((r) => r.level === 'NAMING');
  lines.push('');
  lines.push(`### 4.3 级别二：仅命名规则吻合的疑似关联（${nameRels.length} 条）`);
  lines.push('');
  lines.push(table(
    ['状态', '子表.列（类型）', '→ 父表.列（类型）', '一致', '依据'],
    nameRels.map((r) => [
      '疑似',
      `${code(`${r.childTable}.${r.childCol}`)} (${r.childType})`,
      `${code(`${r.parentTable}.${r.parentCol}`)} (${r.parentType})`,
      r.typeMatch ? '一致' : '🔴 不一致',
      r.note,
    ]),
  ));

  const sampleRels = relations.inferredRelations.filter((r) => r.level === 'DATA_SAMPLE');
  lines.push('');
  lines.push(`### 4.4 级别三：数据抽样吻合的疑似关联（${sampleRels.length} 条）`);
  lines.push('');
  if (!relations.sampling.executed) {
    lines.push(`> ${relations.sampling.reason}`);
  } else if (!sampleRels.length) {
    lines.push('> 已执行只读抽样，无额外升级项。');
  } else {
    lines.push(table(
      ['状态', '子表.列', '→ 父表.列', '抽样命中'],
      sampleRels.map((r) => ['疑似', code(`${r.childTable}.${r.childCol}`), code(`${r.parentTable}.${r.parentCol}`), `${r.sample.hit}/${r.sample.total}`]),
    ));
  }

  // 5. 全库表目录与明细
  lines.push('');
  lines.push(`## 5. 全库表结构明细（${schema.tables.length} 张表）`);
  lines.push('');
  lines.push('### 5.1 表目录');
  lines.push('');
  lines.push(table(
    ['表名', '说明', '列数', '主键', '外键', 'CHECK', '触发器', '分区', '建表来源'],
    schema.tables.map((t) => [
      `[${t.name}](#tbl-${t.name})`,
      t.comment || '—',
      t.columns.length,
      t.pk.length ? code(t.pk.join(', ')) : '—',
      t.fks.length || '—',
      t.checks.length || '—',
      t.triggers.length || '—',
      t.partitionBy ? `${t.partitionBy}(${t.partitionKey})` : '—',
      t.createdIn,
    ]),
  ));

  for (const t of schema.tables) {
    lines.push('');
    lines.push(`<a id="tbl-${t.name}"></a>`);
    lines.push(`### ${t.name}`);
    lines.push('');
    const metaBits = [
      t.comment || '—',
      `主键：${t.pk.length ? t.pk.map(code).join(', ') : '无'}`,
      t.partitionBy ? `分区：${t.partitionBy.toUpperCase()}(${t.partitionKey})${t.partitions.length ? `，静态子表 ${t.partitions.length} 个` : ''}` : '',
      `建表：\`${t.createdIn}\``,
    ].filter(Boolean);
    lines.push(`> ${metaBits.join(' · ')}`);
    if (t.uniques.length) lines.push(`> 唯一约束：${t.uniques.map((u) => `\`${u.name}\`(${u.cols.join(',')})`).join('；')}`);
    if (t.fks.length) lines.push(`> 物理外键：${t.fks.map((f) => `\`(${f.cols.join(',')}) → ${f.refTable}(${f.refCols.join(',')})\` [${f.name}]`).join('；')}`);
    if (t.checks.length) lines.push(`> CHECK：${t.checks.map((c) => `\`${c.name}\`: \`${c.expr}\``).join('；')}`);
    if (t.triggers.length) lines.push(`> 触发器：${t.triggers.map((tr) => `\`${tr.name}\`(${tr.timing} ${tr.events.join('/')} → ${tr.function})`).join('；')}`);
    lines.push('');
    const km = keyBadges(t);
    lines.push(table(
      ['字段', '类型', '可空', '默认', '键', '说明'],
      t.columns.map((c) => [
        code(c.name),
        code(c.displayType),
        c.notNull ? 'N' : 'Y',
        c.default === null ? (c.notNull ? '—' : 'NULL') : code(c.default),
        km.get(c.name) || '',
        c.comment || '',
      ]),
    ));
  }

  return `${lines.join('\n')}\n`;
}

export function runDatabase(opts = {}) {
  const manifest = readJson(path.join(OUT_DIR, 'manifest.json'));
  const backendRepo = ROLES.backend || Object.keys(REPOS).find((name) => REPOS[name].kind === 'java' && REPOS[name].migrations) || null;
  const docsRepo = findRepoByKind('docs');
  const docsSnap = docsRepo ? path.join(SNAPSHOT_DIR, docsRepo) : null;
  const dbConfig = SCAN_CONFIG.db || {};

  let schema;
  let dbSpec = null;
  if (opts.db) {
    dbSpec = parseDbSpec(opts.db);
    schema = exportFromCatalog({ runtime: opts.runtime || 'podman', ...dbSpec });
  } else {
    if (!backendRepo) throw new Error('配置缺少 roles.backend（需为带 migrations 的 Java 仓库）');
    const backendSnap = path.join(SNAPSHOT_DIR, backendRepo);
    const migDir = path.join(backendSnap, REPOS[backendRepo].migrations);
    const javaMigDir = REPOS[backendRepo].javaMigrations
      ? path.join(backendSnap, REPOS[backendRepo].javaMigrations)
      : null;
    schema = replayMigrations(migDir, javaMigDir);
  }

  // 补齐 docs/data-dictionary.md 里的中文说明（只在原说明为空时填入）
  const dictionaryPath = (SCAN_CONFIG.docs || {}).dictionary || 'data-dictionary.md';
  const { td, cd } = (docsSnap || path.isAbsolute(dictionaryPath))
    ? loadDictDescriptions(docsSnap, dictionaryPath)
    : { td: new Map(), cd: new Map() };
  for (const t of schema.tables) {
    if (!t.comment && td.has(t.name)) { t.comment = td.get(t.name); t.commentSource = dictionaryPath; }
    for (const c of t.columns) {
      if (!c.comment && cd.has(`${t.name}.${c.name}`)) c.comment = cd.get(`${t.name}.${c.name}`);
    }
  }

  const consistency = analyzeColumnConsistency(schema, { knownAccepted: dbConfig.knownColumnDiffs || {} });
  const javaSnaps = Object.fromEntries(JAVA_REPOS.map((r) => [r, path.join(SNAPSHOT_DIR, r)]));
  const relations = analyzeRelations(schema, javaSnaps, { dbSpec, runtime: opts.runtime });

  const sum = (k) => schema.tables.reduce((s, t) => s + t[k].length, 0);
  const result = {
    meta: {
      generatedAt: new Date().toISOString(),
      ...schema.meta,
    },
    summary: {
      tables: schema.tables.length,
      columns: sum('columns'),
      foreignKeys: sum('fks'),
      uniques: sum('uniques'),
      checks: sum('checks'),
      indexes: sum('indexes'),
      triggers: sum('triggers'),
      inconsistentGroups: consistency.inconsistentGroups,
      highConsistencyDiffs: consistency.highCount,
      inferredRelations: relations.summary.inferredTotal,
      inferredBySqlJoin: relations.summary.bySqlJoin,
      inferredByNaming: relations.summary.byNamingOnly,
      inferredTypeMismatches: relations.summary.inferredTypeMismatches,
    },
    schema,
    consistency,
    relations,
  };

  writeJson(path.join(OUT_DIR, '01-database.json'), result);
  writeText(path.join(OUT_DIR, '01-database.md'), renderMarkdown(result, manifest));
  return result;
}
