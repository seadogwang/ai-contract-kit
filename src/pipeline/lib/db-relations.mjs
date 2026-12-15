// 表间关联分析：物理外键类型一致性 + 无物理外键时的疑似关联推断（SQL 等值证据 + 命名规则 + 可选只读抽样）。
// 推断出的关联一律标「疑似」，带证据来源与级别，不冒充物理约束。
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { walk, readText, lineStarts, lineOf, toPosix } from './util.mjs';
import { prepareXml } from './xmlprep.mjs';
import { lexJava } from './java-lex.mjs';
import { lexSql, describeStatements } from './sql-lex.mjs';
import { statementTables, isSig } from './sqlscan.mjs';
import { SCAN_CONFIG } from '../config.mjs';

const DB_CONFIG = SCAN_CONFIG.db || {};
const NAME_PREFIXES = Array.isArray(DB_CONFIG.namePrefixes) ? DB_CONFIG.namePrefixes : [];
const IGNORE_JOIN_COLS = new Set(DB_CONFIG.ignoreJoinColumns || ['tenant_id', 'account_id', 'status', 'created_at', 'updated_at', 'deleted_at', 'version', 'lock_version', 'locale', 'currency', 'date', 'type', 'kind', 'name', 'code', 'id']);
// 仅靠「同名」容易跨业务域误连的通用列名（有 SQL JOIN 证据时仍会保留）
const GENERIC_KEY_COLS = new Set(DB_CONFIG.genericKeyColumns || [
  'tenant_id', 'account_id', 'status', 'created_at', 'updated_at', 'deleted_at', 'version', 'lock_version',
  'sort_order', 'name', 'code', 'id', 'key', 'type', 'kind', 'scope', 'locale', 'field', 'seq', 'line_no',
  'version_no', 'field_name', 'entry_id', 'batch_no', 'reference_id', 'source_id', 'external_id', 'object_id',
  'object_key', 'business_key', 'request_id', 'trace_id', 'idempotency_key', 'message_id', 'period_key',
  'cycle_key', 'execution_id',
]);
const TENANT_COLS = new Set(DB_CONFIG.tenantColumns || ['tenant_id', 'account_id']);
const IGNORE_TABLE_PREFIXES = DB_CONFIG.ignoreTablePrefixes || ['qrtz_'];
const COMPOUND_OPS = new Set(['->', '->>', '#>', '#>>', '+', '-', '*', '/', '||']);

// 从所有建表信息里找出每张表的「可作为父表被引用」的键列：单列 PK/UK，或 (tenant_id, account_id, col) 形式的业务主键
function buildParentKeys(schema) {
  const tableMap = new Map(schema.tables.map((t) => [t.name, t]));
  const colMap = new Map();
  for (const t of schema.tables) {
    colMap.set(t.name, new Map(t.columns.map((c) => [c.name, c])));
  }
  const uniqueKeysOf = new Map(); // table -> Set(colName)
  const addKey = (tbl, cols) => {
    const nonTenant = cols.filter((c) => !TENANT_COLS.has(c));
    if (nonTenant.length !== 1) return;
    if (!uniqueKeysOf.has(tbl)) uniqueKeysOf.set(tbl, new Set());
    uniqueKeysOf.get(tbl).add(nonTenant[0]);
  };
  for (const t of schema.tables) {
    if (t.pk.length) addKey(t.name, t.pk);
    for (const u of t.uniques) addKey(t.name, u.cols);
    for (const ix of t.indexes) if (ix.unique && !ix.where && ix.cols.length) addKey(t.name, ix.cols);
  }

  // Resolve a business key column to its most likely authoritative parent table.
  const ownersByCol = new Map(); // colName -> [tableName, ...]
  for (const [tbl, keys] of uniqueKeysOf) {
    for (const k of keys) {
      if (GENERIC_KEY_COLS.has(k)) continue;
      if (!ownersByCol.has(k)) ownersByCol.set(k, []);
      ownersByCol.get(k).push(tbl);
    }
  }
  const scoreOwner = (tbl, col) => {
    const stem = col.replace(/_(id|code|key|no)$/, '');
    if (tbl === stem) return 100;
    if (NAME_PREFIXES.some((prefix) => tbl === `${prefix}${stem}`)) return 90;
    if (tbl.endsWith(`_${stem}`)) return 80;
    if (tbl.startsWith(`${stem}_`)) return 50;
    // 更短、更基础的表名优先（排除 archive/staging/snapshot/log/audit/history/outbox/compat）
    let s = 30 - tbl.length * 0.2;
    if (/(archive|staging|snapshot|log|audit|history|outbox|compat|override|item|detail|change|receipt|claim|execution|retry|dlq|temp|attention)/.test(tbl)) s -= 40;
    return s;
  };
  const canonicalOwner = new Map(); // colName -> { table, col, candidates }
  for (const [col, tbls] of ownersByCol) {
    const ranked = [...tbls].sort((a, b) => scoreOwner(b, col) - scoreOwner(a, col) || a.localeCompare(b));
    // 排除全是日志/暂存表的情况（最高分 < 0 不当权威父表）
    if (scoreOwner(ranked[0], col) >= 0) {
      canonicalOwner.set(col, { table: ranked[0], col, candidates: ranked });
    }
  }
  return { tableMap, colMap, uniqueKeysOf, canonicalOwner, scoreOwner };
}

// 简单类型家族兼容性：避免 varchar 列被命名规则错连到 bigint id 列
function typeFamily(t) {
  if (!t) return '';
  if (/^(bigint|integer|smallint|int)/.test(t)) return 'int';
  if (/^(character|varchar|text)/.test(t)) return 'str';
  if (/^(numeric|decimal|double|real)/.test(t)) return 'num';
  if (/^uuid/.test(t)) return 'uuid';
  return t;
}

// 从一段 SQL 文本里提取「不同真表之间的等值连接条件」t1.c1 = t2.c2
function extractPairsFromSql(sqlText, file, baseLine, repo, tableMap, colMap, out) {
  const { tokens, statementCount } = lexSql(sqlText);
  if (!tokens.length) return;
  const starts = lineStarts(sqlText);
  const stmts = describeStatements(tokens, statementCount);
  const tablesPerStmt = statementTables(tokens, stmts);

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!isSig(t) || t.kind !== 'punct' || t.v !== '=') continue;
    // 匹配 a.c1 = b.c2（前后必须都是 ident '.' ident）
    const lDot = tokens[i - 2];
    const lTbl = tokens[i - 3];
    const lCol = tokens[i - 1];
    const rTbl = tokens[i + 1];
    const rDot = tokens[i + 2];
    const rCol = tokens[i + 3];
    if (!lTbl || !lDot || !lCol || !rTbl || !rDot || !rCol) continue;
    if (lDot.kind !== 'punct' || lDot.v !== '.' || rDot.kind !== 'punct' || rDot.v !== '.') continue;
    if (lTbl.kind !== 'ident' || lCol.kind !== 'ident' || rTbl.kind !== 'ident' || rCol.kind !== 'ident') continue;
    // Skip JSONB path extraction and arithmetic/concatenation expressions.
    if (tokens[i + 4]?.kind === 'punct' && COMPOUND_OPS.has(tokens[i + 4].v)) continue;
    if (tokens[i - 4]?.kind === 'punct' && COMPOUND_OPS.has(tokens[i - 4].v)) continue;

    const tblList = tablesPerStmt[t.stmt] || [];
    const resolve = (aliasOrTbl) => {
      const low = aliasOrTbl.toLowerCase();
      const byAlias = tblList.find((x) => x.alias === low);
      if (byAlias) return byAlias.table.replace(/^public\./, '');
      const byName = tblList.find((x) => x.table.replace(/^public\./, '') === low);
      if (byName) return byName.table.replace(/^public\./, '');
      return tableMap.has(low) ? low : '';
    };
    const t1 = resolve(lTbl.v);
    const t2 = resolve(rTbl.v);
    const c1 = lCol.v.toLowerCase();
    const c2 = rCol.v.toLowerCase();
    if (!t1 || !t2 || t1 === t2) continue;
    if (!colMap.get(t1)?.has(c1) || !colMap.get(t2)?.has(c2)) continue;
    if (c1 === c2 && IGNORE_JOIN_COLS.has(c1)) continue;

    out.push({
      t1, c1, t2, c2,
      repo, file,
      line: baseLine + lineOf(starts, t.start) - 1,
    });
  }
}

// 扫配置的 Java 仓的 Mapper XML 与 Java 注解/JdbcTemplate SQL 里的 JOIN/WHERE 等值条件
function scanSqlJoinEvidence(repoSnapshots, tableMap, colMap) {
  const raw = [];
  for (const [repo, root] of Object.entries(repoSnapshots)) {
    const mainDir = path.join(root, 'src', 'main');
    const files = walk(mainDir);
    for (const abs of files) {
      const rel = toPosix(path.relative(root, abs));
      if (rel.endsWith('.xml') && /mapper/i.test(rel)) {
        const text = readText(abs);
        const { text: cleaned } = prepareXml(text);
        extractPairsFromSql(cleaned, rel, 1, repo, tableMap, colMap, raw);
      } else if (rel.endsWith('.java')) {
        const text = readText(abs);
        // 仅扫含注解 SQL、JdbcTemplate 或显式多表 JOIN/FROM 的 Java 文件，避免对普通业务类跑词法
        if (!/(@Select|@Update|@Delete|@Insert|JdbcTemplate|\bJOIN\b)/i.test(text)) continue;
        const starts = lineStarts(text);
        const { toks, strings } = lexJava(text);
        const byStart = new Map(strings.map((s) => [s.start, s]));
        for (let i = 0; i < toks.length; i++) {
          if (toks[i].k !== 'str') continue;
          const first = byStart.get(toks[i].start);
          if (!first) continue;
          let combined = first.value;
          let j = i;
          while (toks[j + 1]?.k === 'p' && toks[j + 1].v === '+' && toks[j + 2]?.k === 'str') {
            const nx = byStart.get(toks[j + 2].start);
            if (!nx) break;
            combined += nx.value;
            j += 2;
          }
          i = j;
          if (/\b(JOIN|FROM)\b/i.test(combined) && combined.includes('=') && combined.includes('.')) {
            extractPairsFromSql(combined, rel, lineOf(starts, first.start), repo, tableMap, colMap, raw);
          }
        }
      }
    }
  }
  return raw;
}

export function analyzeRelations(schema, repoSnapshots, opts = {}) {
  const { tableMap, colMap, uniqueKeysOf, canonicalOwner, scoreOwner } = buildParentKeys(schema);

  // 1) 物理外键集合 + 物理外键列定义一致性检查
  const physicalKey = (ct, cc, pt, pc) => `${ct}.${cc}->${pt}.${pc}`;
  const physicalSet = new Set();
  const physicalFks = [];
  for (const t of schema.tables) {
    for (const fk of t.fks) {
      const parent = tableMap.get(fk.refTable);
      const refCols = fk.refCols.length ? fk.refCols : (parent?.pk || []);
      const pairs = fk.cols.map((c, idx) => {
        const rc = refCols[idx] || '';
        physicalSet.add(physicalKey(t.name, c, fk.refTable, rc));
        const lc = colMap.get(t.name)?.get(c);
        const pc = colMap.get(fk.refTable)?.get(rc);
        return {
          childCol: c, childType: lc?.displayType || '?',
          parentCol: rc, parentType: pc?.displayType || '?',
          typeMatch: !!(lc && pc && lc.type === pc.type),
        };
      });
      physicalFks.push({
        name: fk.name,
        childTable: t.name,
        parentTable: fk.refTable,
        onDelete: fk.onDelete,
        onUpdate: fk.onUpdate,
        notValid: fk.notValid,
        allTypesMatch: pairs.every((p) => p.typeMatch),
        pairs,
        s: fk.s,
      });
    }
  }

  // 2) SQL JOIN 证据聚合与定方向
  const rawJoins = scanSqlJoinEvidence(repoSnapshots, tableMap, colMap);
  const sqlMap = new Map(); // key -> { childTable, childCol, parentTable, parentCol, kind, evidence:[] }
  let sqlHitsPhysical = 0;

  for (const j of rawJoins) {
    const u1 = uniqueKeysOf.get(j.t1)?.has(j.c1) || false;
    const u2 = uniqueKeysOf.get(j.t2)?.has(j.c2) || false;
    let childTable, childCol, parentTable, parentCol, kind;
    if (u1 && !u2) {
      parentTable = j.t1; parentCol = j.c1; childTable = j.t2; childCol = j.c2; kind = 'child-to-parent';
    } else if (u2 && !u1) {
      parentTable = j.t2; parentCol = j.c2; childTable = j.t1; childCol = j.c1; kind = 'child-to-parent';
    } else if (u1 && u2) {
      // 两边都唯一（1:1 扩展表）：分数高的作父表
      const s1 = scoreOwner(j.t1, j.c1);
      const s2 = scoreOwner(j.t2, j.c2);
      if (s1 >= s2) { parentTable = j.t1; parentCol = j.c1; childTable = j.t2; childCol = j.c2; }
      else { parentTable = j.t2; parentCol = j.c2; childTable = j.t1; childCol = j.c1; }
      kind = 'one-to-one';
    } else {
      // 两边都不是唯一键：多为两个明细表挂同一个父实体的兄弟连接，
      // 若同名列已有权威父表，则它已由「子 → 父」推断覆盖，这里不重复列
      if (j.c1 === j.c2 && canonicalOwner.has(j.c1)) continue;
      const [a, b] = j.t1 < j.t2 ? [[j.t1, j.c1], [j.t2, j.c2]] : [[j.t2, j.c2], [j.t1, j.c1]];
      childTable = a[0]; childCol = a[1]; parentTable = b[0]; parentCol = b[1]; kind = 'peer-join';
    }
    if (physicalSet.has(physicalKey(childTable, childCol, parentTable, parentCol))
      || physicalSet.has(physicalKey(parentTable, parentCol, childTable, childCol))) {
      sqlHitsPhysical++;
      continue;
    }
    const k = physicalKey(childTable, childCol, parentTable, parentCol);
    if (!sqlMap.has(k)) {
      sqlMap.set(k, { childTable, childCol, parentTable, parentCol, kind, evidence: [], repos: new Set() });
    }
    const rec = sqlMap.get(k);
    rec.repos.add(j.repo);
    const loc = `${j.repo}:${j.file}:${j.line}`;
    if (!rec.evidence.includes(loc)) rec.evidence.push(loc);
  }

  // 3) 命名规则推断：对每张表的非物理外键列，匹配权威业务父表或 <table>_id -> <table>.id
  const inferred = new Map();
  const putInferred = (childTable, childCol, parentTable, parentCol, level, kind, evidence = [], repos = [], note = '') => {
    const k = physicalKey(childTable, childCol, parentTable, parentCol);
    if (physicalSet.has(k)) return;
    const lc = colMap.get(childTable)?.get(childCol);
    const pc = colMap.get(parentTable)?.get(parentCol);
    if (!lc || !pc) return;
    const prev = inferred.get(k);
    if (prev) {
      if (level === 'SQL_JOIN' && prev.level !== 'SQL_JOIN') prev.level = 'SQL_JOIN';
      for (const e of evidence) if (!prev.evidence.includes(e)) prev.evidence.push(e);
      for (const r of repos) if (!prev.repos.includes(r)) prev.repos.push(r);
      return;
    }
    inferred.set(k, {
      suspected: true,
      level, // 'SQL_JOIN' | 'NAMING' | 'DATA_SAMPLE'
      kind,
      childTable,
      childCol,
      childType: lc.displayType,
      parentTable,
      parentCol,
      parentType: pc.displayType,
      typeMatch: lc.type === pc.type,
      evidence,
      repos,
      note,
    });
  };

  for (const r of sqlMap.values()) {
    putInferred(r.childTable, r.childCol, r.parentTable, r.parentCol, 'SQL_JOIN', r.kind, r.evidence, [...r.repos].sort());
  }

  for (const t of schema.tables) {
    // Framework tables are excluded from naming-based inference.
    if (IGNORE_TABLE_PREFIXES.some((prefix) => t.name.startsWith(prefix))) continue;
    for (const c of t.columns) {
      // 命名规则只认非泛化的「引用样」列名：*_id / *_code；其它同名列只凭 SQL 证据
      if (GENERIC_KEY_COLS.has(c.name) || !/_(id|code)$/.test(c.name)) continue;
      // Rule A: the column is the unique business key of an authoritative parent table.
      const owner = canonicalOwner.get(c.name);
      if (owner && owner.table !== t.name) {
        const pc = colMap.get(owner.table)?.get(owner.col);
        if (pc && typeFamily(c.type) === typeFamily(pc.type)) {
          putInferred(t.name, c.name, owner.table, owner.col, 'NAMING', 'child-to-parent', [], [], `同名唯一业务键 ${owner.table}.${owner.col}`);
          continue;
        }
      }
      // 规则 B：<parent_table>_id -> <parent_table>.id（仅限父表有单列 id 且类型族一致）
      const m = /^([a-z0-9_]+)_id$/.exec(c.name);
      if (m && m[1] !== t.name) {
        const stem = m[1];
        const cand = [stem, ...NAME_PREFIXES.map((prefix) => `${prefix}${stem}`)]
          .find((tn) => tn !== t.name && tableMap.has(tn));
        if (cand) {
          const pId = colMap.get(cand)?.get('id');
          if (pId && tableMap.get(cand).pk.length === 1 && tableMap.get(cand).pk[0] === 'id' && typeFamily(c.type) === typeFamily(pId.type)) {
            putInferred(t.name, c.name, cand, 'id', 'NAMING', 'child-to-parent', [], [], `列名 ${c.name} 吻合 ${cand}.id`);
          }
        }
      }
    }
  }

  // 4) 可选：当用户显式提供 --db 时，对命名吻合的疑似关联做只读抽样核对
  let sampling = { executed: false, reason: '未指定本地库（仅传入 --db container/db[:user] 时启用只读抽样）' };
  if (opts.dbSpec) {
    sampling = sampleRelationsReadOnly([...inferred.values()], opts.dbSpec, opts.runtime || 'podman');
  }

  const list = [...inferred.values()].sort((a, b) => {
    const rank = { SQL_JOIN: 0, DATA_SAMPLE: 1, NAMING: 2 };
    return (rank[a.level] ?? 9) - (rank[b.level] ?? 9)
      || (a.typeMatch - b.typeMatch)
      || b.evidence.length - a.evidence.length
      || a.childTable.localeCompare(b.childTable)
      || a.childCol.localeCompare(b.childCol);
  });

  return {
    physicalFks,
    physicalFkTypeMismatches: physicalFks.filter((f) => !f.allTypesMatch),
    sqlHitsPhysical,
    inferredRelations: list,
    summary: {
      physicalFks: physicalFks.length,
      physicalFkMismatches: physicalFks.filter((f) => !f.allTypesMatch).length,
      inferredTotal: list.length,
      bySqlJoin: list.filter((x) => x.level === 'SQL_JOIN').length,
      byNamingOnly: list.filter((x) => x.level === 'NAMING').length,
      byDataSample: list.filter((x) => x.level === 'DATA_SAMPLE').length,
      inferredTypeMismatches: list.filter((x) => !x.typeMatch).length,
    },
    sampling,
  };
}

function sampleRelationsReadOnly(relations, dbSpec, runtime) {
  const candidates = relations.filter((r) => r.level === 'NAMING' && /^[a-z0-9_]+$/.test(r.childTable) && /^[a-z0-9_]+$/.test(r.parentTable)).slice(0, 80);
  if (!candidates.length) return { executed: true, checked: 0, matched: 0 };
  const sql = candidates.map((r, i) =>
    `SELECT ${i} AS idx, (SELECT count(*) FROM (SELECT DISTINCT "${r.childCol}" AS v FROM "${r.childTable}" WHERE "${r.childCol}" IS NOT NULL LIMIT 200) s) AS total, `
    + `(SELECT count(*) FROM (SELECT DISTINCT "${r.childCol}" AS v FROM "${r.childTable}" WHERE "${r.childCol}" IS NOT NULL LIMIT 200) s WHERE EXISTS (SELECT 1 FROM "${r.parentTable}" p WHERE p."${r.parentCol}" = s.v)) AS hit;`
  ).join('\n');
  const res = spawnSync(runtime, ['exec', '-i', dbSpec.container, 'psql', '-U', dbSpec.user, '-d', dbSpec.db, '-At', '-F', '|', '-f', '-'], {
    input: sql, encoding: 'utf8', timeout: 60000,
  });
  if (res.status !== 0) return { executed: false, reason: `只读抽样失败: ${(res.stderr || '').trim().slice(0, 200)}` };
  let matched = 0;
  for (const line of (res.stdout || '').split('\n')) {
    const [idx, total, hit] = line.trim().split('|').map(Number);
    if (!Number.isFinite(idx) || !candidates[idx]) continue;
    candidates[idx].sample = { total, hit };
    if (total > 0 && hit / total >= 0.8) { candidates[idx].level = 'DATA_SAMPLE'; matched++; }
  }
  return { executed: true, checked: candidates.length, matched };
}
