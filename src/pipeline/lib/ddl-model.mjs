// 回放模型：表/列/约束的内存结构，以及删列、改名、删表这些会连带影响其它对象的操作。
// where 一律是 { file, line }；src(where) 是给人看的「文件:行」。
import { lexSql } from './sql-lex.mjs';
import { isSig } from './sqlscan.mjs';
import { normIdent } from './sql-parse.mjs';

// 位置标记「文件:行」；来自 DO 块或 Java 迁移的语句追加来源标记，文档里如实显示
export const src = (w) => `${w.file}:${w.line}${w.tag ? ` [${w.tag}]` : ''}`;
export const versionOf = (file) => { const m = /^V(\d+)__/.exec(file || ''); return m ? Number(m[1]) : null; };

export function createModel() {
  return {
    tables: {}, droppedTables: [], tempTables: [],
    functions: [], dynamicPartitions: [], dynamicBlocks: [], dataFixes: [],
    unhandled: [], warnings: [], otherStatements: {}, actions: {}, objects: { created: {}, dropped: {} },
  };
}

export function newTable(name, where) {
  return {
    name, createdIn: src(where), droppedIn: null, comment: '', columns: {}, order: [],
    pk: null, pkName: '', uniques: [], fks: [], checks: [], excludes: [], indexes: [], triggers: [],
    partitionBy: null, partitionKey: '', partitionOf: null, partitionBound: '', like: [], renamedFrom: [],
  };
}

// 位置标记里带条件/动态来源时，加上标记词，文档里如实显示
export function tag(where, extra) {
  if (!extra) return src(where);
  if (typeof extra === 'string') return extra ? `${src(where)} [${extra}]` : src(where);
  return src(where);
}

export function tableCtx(st, t, where) {
  const fail = (detail) => st.unhandled.push({ s: `${src(where)} (${t.name})`, detail });
  return {
    table: t.name,
    setPk(cols, name) { t.pk = cols; t.pkName = name || autoName(t.name, [], 'pkey'); },
    addUnique(name, cols) { t.uniques.push({ name: name || uniqueName(t.uniques, autoName(t.name, cols, 'key')), cols }); },
    addFk(name, cols, fk) {
      t.fks.push({ name: name || uniqueName(t.fks, autoName(t.name, cols, 'fkey')), cols, refTable: fk.refTable,
        refCols: fk.refCols || [], onDelete: fk.onDelete || 'no action', onUpdate: fk.onUpdate || 'no action',
        notValid: !!fk.notValid, s: src(where) });
    },
    addCheck(name, expr, flags) {
      // 未命名的 CHECK：列级约束用本列名；表级约束只引用一列时按 <表>_<列>_check，否则 <表>_check
      const cols = name ? [] : (flags && flags.col ? [flags.col] : exprColumns(expr, t));
      const base = name || autoName(t.name, cols.length === 1 ? cols : [], 'check');
      t.checks.push({ name: uniqueName(t.checks, base), expr, notValid: !!(flags && flags.notValid), s: src(where) });
    },
    addExclude(name) { t.excludes.push({ name: name || autoName(t.name, [], 'exclusion'), s: src(where) }); },
    onUnhandled: fail,
  };
}

// 未命名约束的自动编号：PG 对重名的自动名追加 1、2、…
export function uniqueName(list, base) {
  if (!list.some((x) => x.name === base)) return base;
  for (let n = 1; ; n++) if (!list.some((x) => x.name === `${base}${n}`)) return `${base}${n}`;
}

// PG 的自动约束名 <表>_<列…>_<后缀>，超过 63 字符时只裁表名与列名（保留后缀，同 PG makeObjectName）
export function autoName(table, cols, suffix) {
  const parts = [table, (cols || []).join('_'), suffix];
  const len = parts.map((p) => p.length);
  const overhead = (len[0] > 0 ? 1 : 0) + (len[1] > 0 ? 1 : 0);
  while (overhead + len[0] + len[1] + len[2] > 63 && (len[0] > 0 || len[1] > 0)) {
    if (len[0] >= len[1]) len[0]--; else len[1]--;
  }
  return parts.map((p, i) => p.slice(0, len[i])).filter(Boolean).join('_');
}

export function findConstraint(t, name) {
  if (t.pkName === name) return { kind: 'pk', index: -1, obj: { name, cols: t.pk } };
  for (const kind of ['uniques', 'fks', 'checks', 'excludes']) {
    const index = t[kind].findIndex((x) => x.name === name);
    if (index >= 0) return { kind, index, obj: t[kind][index] };
  }
  return null;
}

export function dropConstraint(t, name) {
  const hit = findConstraint(t, name);
  if (!hit) return null;
  if (hit.kind === 'pk') { t.pk = null; t.pkName = ''; } else t[hit.kind].splice(hit.index, 1);
  return hit;
}

// 表达式里引用到的本表列名（排除 a.b 里的 b、函数调用、类型转换）
export function exprColumns(expr, t) {
  if (!expr) return [];
  const { tokens } = lexSql(expr);
  const out = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const x = tokens[i];
    if (x.kind !== 'ident') continue;
    const pv = tokens[i - 1];
    const nx = tokens[i + 1];
    if (pv && pv.kind === 'punct' && (pv.v === '.' || pv.v === '::')) continue;
    if (pv && pv.kind === 'ident' && pv.v === '.') continue;
    if (nx && nx.kind === 'punct' && nx.v === '(') continue;
    const n = normIdent(x);
    if (t.columns[n]) out.add(n);
  }
  return [...out];
}

// 把表达式里的列名 a 改成 b（不动 a.b 里的 b、函数调用）
export function renameInExpr(expr, a, b) {
  if (!expr) return expr;
  const { tokens } = lexSql(expr);
  let out = '';
  let last = 0;
  for (let i = 0; i < tokens.length; i++) {
    const x = tokens[i];
    if (x.kind !== 'ident' || normIdent(x) !== a) continue;
    const pv = tokens[i - 1];
    const nx = tokens[i + 1];
    if (pv && pv.kind === 'punct' && (pv.v === '.' || pv.v === '::')) continue;
    if (nx && nx.kind === 'punct' && nx.v === '(') continue;
    out += `${expr.slice(last, x.start)}${b}`;
    last = x.end;
  }
  return last ? out + expr.slice(last) : expr;
}

export function dropColumn(st, t, name, where, cascade) {
  const col = t.columns[name];
  if (!col) { st.warnings.push({ s: `${src(where)} (${t.name})`, detail: `删除不存在的列 ${name}` }); return false; }
  col.droppedIn = `${src(where)}${cascade ? ' [cascade]' : ''}`;
  delete t.columns[name];
  t.order = t.order.filter((c) => c !== name);
  const pkHad = !!(t.pk && t.pk.includes(name));
  if (pkHad) { t.pk = null; t.pkName = ''; }
  t.uniques = t.uniques.filter((u) => !u.cols.includes(name));
  t.indexes = t.indexes.filter((ix) => !(ix.cols.includes(name) || ix.include.includes(name)));
  t.fks = t.fks.filter((f) => !f.cols.includes(name));
  // 只被这一列引用的 CHECK 随列一起删
  t.checks = t.checks.filter((c) => { const r = exprColumns(c.expr, t); return !(r.length === 1 && r[0] === name); });
  t.triggers = t.triggers.filter((tr) => !exprColumns(tr.when, t).includes(name));
  for (const ot of Object.values(st.tables)) {
    const refs = ot.fks.filter((f) => f.refTable === t.name && (f.refCols.includes(name) || (f.refCols.length === 0 && pkHad)));
    if (!refs.length) continue;
    if (cascade) ot.fks = ot.fks.filter((f) => !refs.includes(f));
    else st.warnings.push({ s: src(where), detail: `DROP COLUMN ${t.name}.${name} 未带 CASCADE，但 ${ot.name} 有外键引用它` });
  }
  st.droppedColumns = st.droppedColumns || [];
  st.droppedColumns.push({ table: t.name, column: name, type: col.type, s: col.droppedIn, addedIn: col.addedIn });
  return true;
}

export function renameColumn(st, t, a, b, where) {
  const col = t.columns[a];
  if (!col) { st.warnings.push({ s: `${src(where)} (${t.name})`, detail: `改名的是不存在的列 ${a}` }); return false; }
  delete t.columns[a];
  col.name = b;
  col.renamed = [...(col.renamed || []), { from: a, s: src(where) }];
  t.columns[b] = col;
  const rn = (list) => list.map((c) => (c === a ? b : c));
  t.order = rn(t.order);
  if (t.pk) t.pk = rn(t.pk);
  t.uniques.forEach((u) => { u.cols = rn(u.cols); });
  t.fks.forEach((f) => { f.cols = rn(f.cols); });
  t.indexes.forEach((ix) => { ix.cols = rn(ix.cols); ix.include = rn(ix.include); ix.where = renameInExpr(ix.where, a, b); });
  t.checks.forEach((c) => { c.expr = renameInExpr(c.expr, a, b); });
  t.triggers.forEach((tr) => { tr.when = renameInExpr(tr.when, a, b); });
  t.partitionKey = renameInExpr(t.partitionKey, a, b);
  return true;
}

export function renameTable(st, a, b, where) {
  const t = st.tables[a];
  if (!t) { st.warnings.push({ s: src(where), detail: `改名的是不存在的表 ${a}` }); return false; }
  delete st.tables[a];
  t.name = b;
  t.renamedFrom.push({ from: a, s: src(where) });
  st.tables[b] = t;
  for (const ot of Object.values(st.tables)) {
    ot.fks.forEach((f) => { if (f.refTable === a) f.refTable = b; });
    if (ot.partitionOf === a) ot.partitionOf = b;
  }
  return true;
}

export function dropTable(st, name, where, opts = {}) {
  const t = st.tables[name];
  if (!t) {
    if (!opts.ifExists) st.warnings.push({ s: src(where), detail: `删除不存在的表 ${name}` });
    return false;
  }
  t.droppedIn = `${src(where)}${opts.cascade ? ' [cascade]' : ''}`;
  delete st.tables[name];
  t.finalColumns = Object.values(t.columns).map((c) => c.name);
  st.droppedTables.push(t);
  for (const c of Object.keys(st.tables)) if (st.tables[c].partitionOf === name) dropTable(st, c, where, { ...opts, ifExists: true });
  for (const ot of Object.values(st.tables)) {
    const refs = ot.fks.filter((f) => f.refTable === name);
    if (!refs.length) continue;
    if (opts.cascade) ot.fks = ot.fks.filter((f) => f.refTable !== name);
    else st.warnings.push({ s: src(where), detail: `DROP TABLE ${name} 未带 CASCADE，但 ${ot.name} 的外键引用它` });
  }
  return true;
}

// 在一段 token 里找所有写语句的目标表（INSERT INTO / UPDATE … SET / DELETE FROM / TRUNCATE / MERGE INTO）
export function dmlTargets(tokens, starts) {
  const out = [];
  const lineOfOff = (tok) => {
    let lo = 0; let hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= tok.start) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  const nameAt = (j) => {
    const x = tokens[j];
    if (!x || x.kind !== 'ident') return { n: '', next: j };
    if (tokens[j + 1]?.kind === 'punct' && tokens[j + 1].v === '.' && tokens[j + 2]?.kind === 'ident') return { n: normIdent(tokens[j + 2]), next: j + 3 };
    return { n: normIdent(x), next: j + 1 };
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'ident') continue;
    const v = t.v.toLowerCase();
    const nx = tokens[i + 1];
    const nxv = nx && nx.kind === 'ident' ? nx.v.toLowerCase() : '';
    if (v === 'insert' && nxv === 'into') {
      let j = i + 2;
      if (tokens[j]?.kind === 'ident' && tokens[j].v.toLowerCase() === 'only') j++;
      const { n } = nameAt(j);
      if (n) out.push({ kind: 'insert', table: n, line: lineOfOff(t) });
    } else if (v === 'delete' && nxv === 'from') {
      let j = i + 2;
      if (tokens[j]?.kind === 'ident' && tokens[j].v.toLowerCase() === 'only') j++;
      const { n } = nameAt(j);
      if (n) out.push({ kind: 'delete', table: n, line: lineOfOff(t) });
    } else if (v === 'merge' && nxv === 'into') {
      const { n } = nameAt(i + 2);
      if (n) out.push({ kind: 'merge', table: n, line: lineOfOff(t) });
    } else if (v === 'update' && nx && nx.kind === 'ident' && !['of', 'set'].includes(nxv)) {
      let j = i + 1;
      if (nxv === 'only') j++;
      const { n, next } = nameAt(j);
      const a1 = tokens[next];
      const isSet = (x) => x && x.kind === 'ident' && x.v.toLowerCase() === 'set';
      const alias = a1 && a1.kind === 'ident' && !isSet(a1) && isSet(tokens[next + 1]);
      if (n && (isSet(a1) || alias)) out.push({ kind: 'update', table: n, line: lineOfOff(t) });
    } else if (v === 'truncate') {
      let j = i + 1;
      if (nxv === 'table') j++;
      for (; j < tokens.length; j++) {
        const x = tokens[j];
        if (!isSig(x)) continue;
        if (x.kind === 'punct' && (x.v === ';' || x.v === ')')) break;
        if (x.kind !== 'ident') continue;
        if (['cascade', 'restrict', 'restart', 'continue', 'identity'].includes(x.v.toLowerCase())) continue;
        if (normIdent(x)) out.push({ kind: 'truncate', table: normIdent(x), line: lineOfOff(x) });
      }
    }
  }
  return out;
}
