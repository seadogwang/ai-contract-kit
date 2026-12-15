// CREATE / DROP / COMMENT 语句的回放。约定：各入口调用时 cur 均停在语句首关键字上。
import { Cur, normIdent, normSp, keyItems, parseColumnDef, parseTableConstraint } from './sql-parse.mjs';
import { newTable, tableCtx, src, dropTable, findConstraint, dmlTargets } from './ddl-model.mjs';

const OBJECT_KINDS = ['view', 'materialized', 'sequence', 'type', 'domain', 'extension', 'schema', 'aggregate', 'cast',
  'collation', 'operator', 'policy', 'rule', 'statistics', 'publication', 'subscription', 'text', 'server', 'tablespace', 'procedure'];

function note(st, kind, verb, where) {
  st.objects[verb][kind] = st.objects[verb][kind] || [];
  st.objects[verb][kind].push(src(where));
}

export function tableOrWarn(st, name, where, what) {
  const t = st.tables[name];
  if (!t) st.warnings.push({ s: src(where), detail: `${what} 作用于回放模型里不存在的表 ${name}` });
  return t;
}

export function createStmt(st, cur, where, flags = {}) {
  cur.skip('create');
  let kind = cur.lw();
  if (kind === 'or' && cur.lw(1) === 'replace') { cur.i += 2; flags.replace = true; kind = cur.lw(); }
  if (kind === 'unique') { cur.next(); flags.unique = true; kind = cur.lw(); }
  if (['temp', 'temporary', 'unlogged', 'global', 'local'].includes(kind)) {
    flags.temp = kind !== 'unlogged';
    cur.next();
    if (cur.is('temp', 'temporary')) { flags.temp = true; cur.next(); }
    kind = cur.lw();
  }
  if (kind === 'table') return createTable(st, cur, where, flags);
  if (kind === 'index') return createIndex(st, cur, where, flags);
  if (kind === 'trigger' || (kind === 'constraint' && cur.lw(1) === 'trigger')) return createTrigger(st, cur, where, flags);
  if (kind === 'function' || kind === 'procedure') return createFunction(st, cur, where, flags);
  if (OBJECT_KINDS.includes(kind)) { note(st, kind, 'created', where); return; }
  st.unhandled.push({ s: src(where), detail: `CREATE ${kind || cur.peek()?.v || ''}` });
}

function createTable(st, cur, where, flags) {
  cur.skip('table');
  const ine = cur.skipIfNotExists();
  const name = cur.name();
  if (flags.temp) { st.tempTables.push({ name, s: src(where) }); return; }
  if (cur.is('partition') && cur.lw(1) === 'of') {
    cur.i += 2;
    const parent = cur.name();
    const bound = cur.toComma().text;
    return addPartitionChild(st, name, parent, bound, where);
  }
  if (!cur.isP('(')) {
    st.unhandled.push({ s: src(where), detail: `CREATE TABLE ${name} 没有列清单（AS / LIKE 写法）` });
    return;
  }
  if (st.tables[name]) {
    if (ine) return;
    st.warnings.push({ s: src(where), detail: `重复建表 ${name}` });
    dropTable(st, name, where, { cascade: true });
  }
  const t = newTable(name, where);
  st.tables[name] = t;
  const ctx = tableCtx(st, t, where);
  for (const item of cur.parenTokenItems()) {
    const sub = new Cur(item, cur.text, cur.starts);
    const line = cur.lineAt(item[0]);
    const w = sub.lw();
    if (w === 'constraint') { sub.next(); parseTableConstraint(sub, ctx, normIdent(sub.next())); }
    else if (['primary', 'unique', 'foreign', 'check', 'exclude'].includes(w)) parseTableConstraint(sub, ctx, '');
    else if (w === 'like') { sub.next(); t.like.push({ source: sub.name(), s: `${where.file}:${line}` }); sub.toComma(); }
    else {
      const col = parseColumnDef(sub, ctx);
      if (t.columns[col.name]) { ctx.onUnhandled(`CREATE TABLE ${name} 重复列 ${col.name}`); continue; }
      col.addedIn = `${where.file}:${line}`;
      t.columns[col.name] = col;
      t.order.push(col.name);
    }
    if (!sub.eof()) ctx.onUnhandled(`CREATE TABLE ${name} 项尾部多余 '${sub.peek()?.v || ''}'`);
  }
  while (!cur.eof()) {
    if (cur.is('partition') && cur.lw(1) === 'by') {
      cur.i += 2;
      t.partitionBy = cur.lw();
      cur.next();
      t.partitionKey = cur.parenItems().join(',');
      continue;
    }
    if (cur.is('using')) { cur.i += 2; continue; }
    if (cur.is('inherits') && cur.peek(1)?.v === '(') { cur.next(); t.inherits = cur.parenItems(); continue; }
    if (cur.is('with', 'without', 'on', 'tablespace')) {
      cur.next();
      if (cur.isP('(')) cur.skipParens(); else cur.toComma();
      continue;
    }
    ctx.onUnhandled(`CREATE TABLE ${name} 表选项 '${cur.peek()?.v || ''}'`);
    break;
  }
  if (t.like.length) copyLike(st, t);
}

function copyLike(st, t) {
  for (const l of t.like) {
    const s = l.source.includes('.') ? l.source.split('.').pop() : l.source;
    const from = st.tables[s];
    if (!from) { st.warnings.push({ s: l.s, detail: `CREATE TABLE ${t.name} LIKE 的源表 ${s} 不在回放模型里` }); continue; }
    for (const cn of from.order) {
      if (t.columns[cn]) continue;
      t.columns[cn] = { ...from.columns[cn], addedIn: l.s, viaLike: from.name };
      t.order.push(cn);
    }
  }
}

function addPartitionChild(st, name, parent, bound, where) {
  const p = tableOrWarn(st, parent, where, `CREATE TABLE ${name} PARTITION OF`);
  const t = newTable(name, where);
  t.partitionOf = parent;
  t.partitionBound = normSp(bound);
  st.tables[name] = t;
  if (p) {
    for (const cn of p.order) t.columns[cn] = { ...p.columns[cn], addedIn: src(where), viaPartitionOf: parent };
    t.order = [...p.order];
  }
}

function createIndex(st, cur, where, flags) {
  cur.skip('index');
  cur.skip('concurrently');
  const ine = cur.skipIfNotExists();
  const name = cur.is('on') ? '' : cur.name();
  cur.skip('on');
  cur.skip('only');
  const tableName = cur.name();
  let method = 'btree';
  if (cur.is('using')) { cur.next(); method = cur.lw(); cur.next(); }
  const groups = cur.isP('(') ? cur.parenTokenItems() : [];
  const itemTexts = groups.map((g) => normSp(cur.text.slice(g[0].start, g[g.length - 1].end)));
  const { items, plain } = keyItems(itemTexts);
  let include = [];
  if (cur.is('include')) { cur.next(); include = cur.parenItems().map((s) => s.toLowerCase()); }
  if (cur.is('nulls')) { cur.next(); cur.skip('not'); cur.skip('distinct'); }
  if (cur.is('with') && cur.peek(1)?.v === '(') { cur.next(); cur.skipParens(); }
  if (cur.is('tablespace')) { cur.i += 2; }
  let predicate = '';
  if (cur.is('where')) { cur.next(); predicate = cur.slice(cur.i); }
  const idxName = name || `${tableName}_${plain.join('_') || 'expr'}_idx`;
  const t = tableOrWarn(st, tableName, where, `CREATE INDEX ${idxName}`);
  const idx = {
    name: idxName, table: tableName, unique: !!flags.unique, method,
    cols: plain, exprs: items.filter((x) => !plain.includes(x)),
    include, where: predicate, s: src(where),
  };
  if (t) {
    const dup = t.indexes.find((x) => x.name === idxName);
    if (dup && ine) return;
    if (dup) st.warnings.push({ s: src(where), detail: `重复建索引 ${idxName}` });
    t.indexes = t.indexes.filter((x) => x.name !== idxName);
    t.indexes.push(idx);
  }
}

function createTrigger(st, cur, where, flags) {
  if (cur.skip('constraint')) flags.constraint = true;
  cur.skip('trigger');
  cur.skipIfNotExists();
  const name = cur.name();
  let timing = '';
  if (cur.is('before', 'after')) { timing = cur.lw(); cur.next(); }
  else if (cur.is('instead')) { cur.i += 2; timing = 'instead of'; }
  const events = [];
  const ofCols = [];
  for (;;) {
    const e = cur.lw();
    if (!['insert', 'update', 'delete', 'truncate'].includes(e)) break;
    events.push(e);
    cur.next();
    if (e === 'update' && cur.is('of')) {
      cur.next();
      for (;;) { ofCols.push(cur.lw()); cur.next(); if (!cur.skipP(',')) break; }
    }
    if (!cur.skip('or')) break;
  }
  if (!cur.skip('on')) { st.unhandled.push({ s: src(where), detail: `CREATE TRIGGER ${name} 缺 ON` }); return; }
  const tableName = cur.name();
  let forEach = 'statement';
  let when = '';
  let fn = '';
  while (!cur.eof()) {
    const w = cur.lw();
    if (w === 'from') { cur.next(); cur.name(); continue; }
    if (cur.skip('deferrable')) continue;
    if (w === 'not' && cur.lw(1) === 'deferrable') { cur.i += 2; continue; }
    if (w === 'initially') { cur.i += 2; continue; }
    if (w === 'referencing') { while (!cur.eof() && !cur.is('for', 'when', 'execute')) cur.next(); continue; }
    if (w === 'for') { cur.next(); cur.skip('each'); forEach = cur.lw() || 'statement'; cur.next(); continue; }
    if (w === 'when') { cur.next(); when = cur.parenText(); continue; }
    if (w === 'execute') { cur.next(); cur.skip('function', 'procedure'); fn = cur.name(); break; }
    st.unhandled.push({ s: src(where), detail: `CREATE TRIGGER ${name} 片段 '${w || cur.peek()?.v || ''}'` });
    break;
  }
  const t = tableOrWarn(st, tableName, where, `CREATE TRIGGER ${name}`);
  const trg = { name, timing, events, ofCols, forEach, function: fn, when, constraint: !!flags.constraint, s: src(where) };
  if (t) {
    t.triggers = t.triggers.filter((x) => x.name !== name);
    t.triggers.push(trg);
  }
}

function createFunction(st, cur, where, flags) {
  cur.skip('function', 'procedure');
  const name = cur.name();
  const args = cur.isP('(') ? cur.parenText() : '';
  const body = cur.t.slice(cur.i).filter((x) => x.body > 0);
  const writes = body.length ? dmlTargets(body, cur.starts) : [];
  st.functions = st.functions.filter((f) => !(f.name === name && f.args === args));
  st.functions.push({ name, args, s: src(where), replace: !!flags.replace, writes });
}

export function dropStmt(st, cur, where) {
  cur.skip('drop');
  const kind = cur.lw();
  const names = () => {
    const out = [];
    while (!cur.eof()) {
      if (cur.is('cascade', 'restrict', 'only')) { cur.next(); continue; }
      const n = cur.name();
      if (cur.isP('(')) cur.skipParens();
      if (n) out.push(n);
      if (!cur.skipP(',')) break;
    }
    return out;
  };
  const hasCascade = () => /\bcascade\b/i.test(cur.slice(cur.i));
  if (kind === 'table') {
    cur.next();
    const ie = cur.skipIfExists();
    const cas = hasCascade();
    for (const n of names()) dropTable(st, n, where, { cascade: cas, ifExists: ie });
    return;
  }
  if (kind === 'index') {
    cur.next();
    cur.skip('concurrently');
    const ie = cur.skipIfExists();
    for (const n of names()) {
      const owner = Object.values(st.tables).find((t) => t.indexes.some((ix) => ix.name === n));
      if (!owner) { if (!ie) st.warnings.push({ s: src(where), detail: `删除的索引 ${n} 不在回放模型里` }); continue; }
      owner.indexes = owner.indexes.filter((ix) => ix.name !== n);
    }
    return;
  }
  if (kind === 'trigger') {
    cur.next();
    const ie = cur.skipIfExists();
    const n = cur.name();
    cur.skip('on');
    const tableName = cur.name();
    const t = tableOrWarn(st, tableName, where, `DROP TRIGGER ${n}`);
    if (t) {
      const before = t.triggers.length;
      t.triggers = t.triggers.filter((x) => x.name !== n);
      if (t.triggers.length === before && !ie) st.warnings.push({ s: src(where), detail: `DROP TRIGGER ${tableName}.${n} 不存在` });
    }
    return;
  }
  if (kind === 'function' || kind === 'procedure') {
    cur.next();
    const ie = cur.skipIfExists();
    for (const n of names()) {
      const before = st.functions.length;
      st.functions = st.functions.filter((f) => f.name !== n);
      if (st.functions.length === before && !ie) st.warnings.push({ s: src(where), detail: `DROP FUNCTION ${n} 不存在` });
    }
    note(st, 'function', 'dropped', where);
    return;
  }
  if (OBJECT_KINDS.includes(kind) || kind === 'owned' || kind === 'role') { note(st, kind, 'dropped', where); return; }
  st.unhandled.push({ s: src(where), detail: `DROP ${kind || cur.peek()?.v || ''}` });
}

export function commentStmt(st, cur, where) {
  cur.skip('comment');
  cur.skip('on');
  const kind = cur.lw();
  cur.next();
  const decodeStr = (s) => (s.toLowerCase() === 'null' ? '' : s.replace(/^'|'$/g, '').replace(/''/g, "'"));
  if (kind === 'table') {
    const t = tableOrWarn(st, cur.name(), where, 'COMMENT ON TABLE');
    cur.skip('is');
    const c = decodeStr(cur.slice(cur.i));
    if (t && c) t.comment = c;
    return;
  }
  if (kind === 'column') {
    const parts = [normIdent(cur.next())];
    while (cur.skipP('.')) parts.push(normIdent(cur.next()));
    const colName = parts[parts.length - 1];
    const tblName = parts[parts.length - 2] || '';
    const t = st.tables[tblName];
    if (!t || !t.columns[colName]) { st.warnings.push({ s: src(where), detail: `COMMENT ON COLUMN 列不存在 ${tblName}.${colName}` }); return; }
    cur.skip('is');
    const c = decodeStr(cur.slice(cur.i));
    if (c) t.columns[colName].comment = c;
  }
}

export { findConstraint };
