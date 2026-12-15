// DB CHECK 值域与字典表结构/种子提取（基于已验证的 01-database.json 表模型，零过期约束）。
import fs from 'node:fs';
import path from 'node:path';
import { lexSql } from './sql-lex.mjs';
import { isSig, strValue } from './sqlscan.mjs';
import { readText } from './util.mjs';
import { SCAN_CONFIG } from '../config.mjs';

const CODE_STR_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const DICT_TABLES = Array.isArray(SCAN_CONFIG.db?.dictionaryTables) ? SCAN_CONFIG.db.dictionaryTables : [];

// 从单条 CHECK 表达式抽出每个列允许/排除的字符串值集合
export function parseCheckExpr(expr, tableCols) {
  const { tokens } = lexSql(expr);
  const sig = tokens.filter(isSig);
  const perCol = new Map();
  const ensure = (col) => {
    if (!perCol.has(col)) perCol.set(col, { allow: new Set(), deny: new Set() });
    return perCol.get(col);
  };
  const colBefore = (idx) => {
    // 跳过紧贴的 ::type 和包裹列名的括号
    let j = idx - 1;
    while (j >= 0 && sig[j].kind === 'punct' && sig[j].v === ')') j--;
    if (j >= 1 && sig[j].kind === 'ident' && sig[j - 1]?.kind === 'punct' && sig[j - 1].v === '::') j -= 2;
    while (j >= 0 && sig[j].kind === 'punct' && sig[j].v === ')') j--;
    if (j >= 0 && sig[j].kind === 'ident') {
      const n = sig[j].v.toLowerCase();
      if (tableCols.has(n)) return n;
    }
    return '';
  };

  for (let i = 0; i < sig.length; i++) {
    const t = sig[i];
    // col [NOT] IN ('a', 'b', ...)
    if (t.kind === 'ident' && t.v.toLowerCase() === 'in' && sig[i + 1]?.kind === 'punct' && sig[i + 1].v === '(') {
      const negated = sig[i - 1]?.kind === 'ident' && sig[i - 1].v.toLowerCase() === 'not';
      const col = colBefore(negated ? i - 1 : i);
      if (!col) continue;
      let depth = 0;
      const vals = [];
      for (let j = i + 1; j < sig.length; j++) {
        if (sig[j].kind === 'punct' && sig[j].v === '(') depth++;
        else if (sig[j].kind === 'punct' && sig[j].v === ')') { depth--; if (depth === 0) break; }
        else if (depth === 1 && sig[j].kind === 'str') {
          const v = strValue(sig[j]);
          if (CODE_STR_RE.test(v)) vals.push(v);
        }
      }
      if (vals.length) {
        const entry = ensure(col);
        for (const v of vals) (negated ? entry.deny : entry.allow).add(v);
      }
      continue;
    }
    // col = 'x' / col <> 'x' / col != 'x' / col = ANY(ARRAY['a','b'])
    if (t.kind === 'punct' && ['=', '<>', '!='].includes(t.v)) {
      const col = colBefore(i);
      if (!col) continue;
      const neg = t.v !== '=';
      const nx = sig[i + 1];
      if (nx?.kind === 'str') {
        const v = strValue(nx);
        if (CODE_STR_RE.test(v)) (neg ? ensure(col).deny : ensure(col).allow).add(v);
      } else if (nx?.kind === 'ident' && ['any', 'all'].includes(nx.v.toLowerCase())) {
        let depth = 0;
        for (let j = i + 2; j < sig.length; j++) {
          if (sig[j].kind === 'punct' && (sig[j].v === '(' || sig[j].v === '[')) depth++;
          else if (sig[j].kind === 'punct' && (sig[j].v === ')' || sig[j].v === ']')) { depth--; if (depth <= 0) break; }
          else if (sig[j].kind === 'str') {
            const v = strValue(sig[j]);
            if (CODE_STR_RE.test(v)) (neg ? ensure(col).deny : ensure(col).allow).add(v);
          }
        }
      }
    }
  }
  return perCol;
}

export function extractCheckDomains(schema) {
  const domains = [];
  for (const t of schema.tables) {
    const colSet = new Set(t.columns.map((c) => c.name));
    const byCol = new Map();
    for (const ck of t.checks) {
      const parsed = parseCheckExpr(ck.expr, colSet);
      const multiCol = parsed.size > 1;
      for (const [col, e] of parsed) {
        if (!byCol.has(col)) byCol.set(col, { table: t.name, column: col, allow: new Set(), deny: new Set(), constraints: [], multiCol: false, open: false });
        const d = byCol.get(col);
        for (const v of e.allow) d.allow.add(v);
        for (const v of e.deny) d.deny.add(v);
        if (multiCol) d.multiCol = true;
        if (e.allow.size === 0 || (e.allow.size > 0 && e.deny.size > 0)) d.open = true;
        d.constraints.push({ name: ck.name, expr: ck.expr, s: ck.s });
      }
    }
    for (const d of byCol.values()) {
      const colInfo = t.columns.find((c) => c.name === d.column);
      domains.push({
        table: d.table,
        column: d.column,
        type: colInfo?.displayType || '',
        default: colInfo?.default ?? null,
        allow: [...d.allow],
        deny: [...d.deny],
        open: d.open,
        multiCol: d.multiCol,
        constraints: d.constraints,
      });
    }
  }
  domains.sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
  return domains;
}

// 字典表结构 + 迁移里的种子编码（只取系统预置种子）
export function extractDictionaryTables(schema, migDir) {
  const byName = new Map(schema.tables.map((t) => [t.name, t]));
  const seeds = new Map();
  if (migDir && fs.existsSync(migDir)) {
    const files = fs.readdirSync(migDir).filter((f) => /^V\d+__.*\.sql$/.test(f))
      .sort((a, b) => parseInt(/^V(\d+)/.exec(a)[1], 10) - parseInt(/^V(\d+)/.exec(b)[1], 10));
    for (const f of files) {
      const text = readText(path.join(migDir, f));
      for (const tbl of DICT_TABLES) {
        const re = new RegExp(`INSERT\\s+INTO\\s+(?:public\\.)?${tbl}\\b[\\s\\S]*?;`, 'gi');
        for (const m of text.matchAll(re)) {
          if (!seeds.has(tbl)) seeds.set(tbl, []);
          const codes = [...m[0].matchAll(/'([A-Za-z][A-Za-z0-9_:-]{1,48})'/g)]
            .map((x) => x[1])
            .filter((v) => !['system', 'active', 'ENABLED', 'DISABLED', 'zh-CN', 'zh-TW', 'en', 'fr', 'ja', 'ko', 'es', 'pt', 'de'].includes(v));
          seeds.get(tbl).push({ file: f, sampleCodes: [...new Set(codes)].slice(0, 20) });
        }
      }
    }
  }
  return DICT_TABLES.filter((n) => byName.has(n)).map((n) => {
    const t = byName.get(n);
    return {
      table: t.name,
      comment: t.comment || '',
      pk: t.pk,
      columns: t.columns.map((c) => `${c.name}:${c.displayType}${c.notNull ? '' : '?'}`),
      checks: t.checks.map((c) => c.expr),
      seedMigrations: seeds.get(n) || [],
    };
  });
}
