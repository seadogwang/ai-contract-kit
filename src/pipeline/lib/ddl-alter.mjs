// ALTER TABLE 的回放：单条语句支持多个逗号分隔的动作。调用时 cur 停在 ALTER 上。
import { normIdent, normType, parseColumnDef, parseGenerated, parseTableConstraint } from './sql-parse.mjs';
import { tableCtx, src, dropConstraint, dropColumn, renameColumn, renameTable, findConstraint } from './ddl-model.mjs';
import { tableOrWarn } from './ddl-create.mjs';

const PASS_ACTIONS = new Set(['owner', 'cluster', 'force', 'attach', 'detach', 'inherit',
  'set', 'reset', 'replica', 'server', 'access', 'option', 'of']);

export function alterTable(st, cur, where) {
  cur.skip('alter');
  if (!cur.skip('table')) return;
  cur.skipIfExists();
  cur.skip('only');
  const tableName = cur.name();
  const t = tableOrWarn(st, tableName, where, 'ALTER TABLE');
  while (!cur.eof()) {
    const startI = cur.i;
    cur.skipP(',');
    if (cur.eof()) break;
    const w = cur.lw();
    st.actions[w] = (st.actions[w] || 0) + 1;
    if (t && w === 'add') addAction(st, cur, t, where);
    else if (t && w === 'drop') dropAction(st, cur, t, where);
    else if (t && w === 'alter') alterAction(st, cur, t, where);
    else if (t && w === 'rename') renameAction(st, cur, t, where);
    else if (w === 'validate') {
      cur.next();
      cur.skip('constraint');
      const n = normIdent(cur.next());
      cur.toComma();
      if (t) {
        const hit = findConstraint(t, n);
        if (!hit) st.warnings.push({ s: src(where), detail: `VALIDATE CONSTRAINT 约束不存在 ${tableName}.${n}` });
        else if (hit.obj) hit.obj.notValid = false;
      }
    } else if (t && (w === 'enable' || w === 'disable')) {
      const enable = w === 'enable';
      cur.next();
      cur.skip('always', 'replica');
      if (cur.skip('trigger')) {
        const trgName = cur.name();
        if (!['all', 'user'].includes(trgName)) {
          const trg = t.triggers.find((x) => x.name === trgName);
          if (trg) trg.enabled = enable;
        }
      }
      cur.toComma();
    } else if (t && (PASS_ACTIONS.has(w) || w === 'no' || w === 'without')) {
      cur.toComma();
    } else {
      cur.toComma();
    }
    if (cur.i === startI) cur.next();
  }
}

function addAction(st, cur, t, where) {
  cur.next();
  const hadCol = cur.skip('column');
  const ctx = tableCtx(st, t, where);
  if (!hadCol && cur.is('constraint')) { cur.next(); parseTableConstraint(cur, ctx, normIdent(cur.next())); return; }
  if (!hadCol && ['primary', 'unique', 'foreign', 'check', 'exclude'].includes(cur.lw())) { parseTableConstraint(cur, ctx, ''); return; }
  const ine = cur.skipIfNotExists();
  const line = cur.lineAt(cur.peek());
  const col = parseColumnDef(cur, ctx);
  if (t.columns[col.name]) {
    if (!ine) st.warnings.push({ s: `${where.file}:${line}`, detail: `重复加列 ${t.name}.${col.name}` });
    return;
  }
  col.addedIn = `${where.file}:${line}`;
  t.columns[col.name] = col;
  t.order.push(col.name);
}

function dropAction(st, cur, t, where) {
  cur.next();
  const isColumn = cur.skip('column');
  if (isColumn || (!cur.is('constraint') && (cur.is('if') || cur.peek()?.kind === 'ident'))) {
    const ie = cur.skipIfExists();
    const name = cur.name();
    const cas = /\bcascade\b/i.test(cur.toComma().text);
    if (!t.columns[name] && ie) return;
    dropColumn(st, t, name, where, cas);
    return;
  }
  cur.skip('constraint');
  const ie = cur.skipIfExists();
  const name = cur.name();
  cur.toComma();
  if (!dropConstraint(t, name) && !ie) {
    st.warnings.push({ s: src(where), detail: `DROP CONSTRAINT 约束不存在 ${t.name}.${name}` });
  }
}

function alterAction(st, cur, t, where) {
  cur.next();
  cur.skip('column');
  const cname = cur.name();
  const col = t.columns[cname];
  const w = cur.lw();
  const w1 = cur.lw(1);
  const w2 = cur.lw(2);
  const hist = (verb) => { if (col) (col.typeHistory = col.typeHistory || []).push({ verb, s: src(where) }); };
  if (!col) {
    cur.toComma();
    st.warnings.push({ s: src(where), detail: `ALTER COLUMN 列不存在 ${t.name}.${cname}` });
    return;
  }
  if (w === 'set' && w1 === 'not' && w2 === 'null') { cur.i += 3; col.notNull = true; hist('set not null'); }
  else if (w === 'drop' && w1 === 'not' && w2 === 'null') { cur.i += 3; col.notNull = false; hist('drop not null'); }
  else if (w === 'set' && w1 === 'default') { cur.i += 2; col.default = cur.toComma().text; hist('set default'); }
  else if (w === 'drop' && w1 === 'default') { cur.i += 2; col.default = null; hist('drop default'); }
  else if (w === 'type' || (w === 'set' && w1 === 'data' && w2 === 'type')) {
    cur.i += w === 'type' ? 1 : 3;
    const ty = cur.collect(new Set(['using', 'collate']));
    const nt = normType(ty.text);
    if (nt.text !== col.type.text) hist(`type ${col.type.text} → ${nt.text}`);
    col.type = nt;
    col.rawType = ty.text;
    cur.toComma();
  } else if (w === 'add' && w1 === 'generated') {
    cur.next();
    parseGenerated(cur, col);
    cur.toComma();
    hist('generated');
  } else if (w === 'drop' && w1 === 'identity') {
    cur.i += 2;
    cur.skipIfExists();
    col.identity = null;
    hist('drop identity');
  } else if (w === 'set' && (w1 === 'statistics' || w1 === 'storage' || w1 === 'compression' || cur.peek(1)?.v === '(')) {
    cur.toComma();
  } else if (w === 'reset' || w === 'cast' || w === 'transform') {
    cur.toComma();
  } else {
    tableCtx(st, t, where).onUnhandled(`ALTER COLUMN ${cname} '${w} ${w1}'`);
    cur.toComma();
  }
}

function renameAction(st, cur, t, where) {
  cur.next();
  if (cur.is('to')) { cur.next(); renameTable(st, t.name, cur.name(), where); return; }
  if (cur.is('option', 'access')) { cur.toComma(); return; }
  if (cur.lw() === 'constraint') {
    cur.next();
    const a = cur.name();
    cur.skip('to');
    const b = cur.name();
    cur.toComma();
    const hit = findConstraint(t, a);
    if (!hit) { st.warnings.push({ s: src(where), detail: `RENAME CONSTRAINT 约束不存在 ${t.name}.${a}` }); return; }
    if (hit.kind === 'pk') t.pkName = b; else hit.obj.name = b;
    return;
  }
  cur.skip('column');
  const a = cur.name();
  cur.skip('to');
  const b = cur.name();
  cur.toComma();
  renameColumn(st, t, a, b, where);
}
