// DDL 解析的通用件：token 游标、标识符、键列表、列定义、表级约束、类型归一。
// 只覆盖 PostgreSQL DDL 里迁移脚本用到的写法；不认识的片段上报到 onUnhandled，不静默吞掉。

export const normSp = (s) => s.replace(/\s+/g, ' ').trim();
export const normIdent = (t) => (t && t.kind === 'ident' ? (t.quoted ? t.v : t.v.toLowerCase()) : '');

// 列定义里类型之后可能出现的约束起始词
const COL_STOP = new Set([
  'not', 'null', 'default', 'check', 'primary', 'unique', 'references', 'constraint',
  'generated', 'collate', 'identity', 'stored',
]);

// 在外键 REFERENCES 子句后，遇到这些词说明已回到外层列约束或 ALTER TABLE 下一动作
const REF_STOP = new Set([
  'null', 'default', 'check', 'primary', 'unique', 'references', 'constraint', 'generated', 'collate',
  'add', 'drop', 'alter', 'rename', 'validate',
]);

export class Cur {
  // starts 是整段原文的行首偏移表，用来把 token 偏移换成行号
  constructor(tokens, text, starts = null) { this.t = tokens; this.text = text; this.starts = starts; this.i = 0; }
  lineAt(tok) {
    if (!this.starts || !tok) return 0;
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= tok.start) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  }
  eof() { return this.i >= this.t.length; }
  peek(k = 0) { return this.t[this.i + k]; }
  lw(k = 0) { const x = this.t[this.i + k]; return x && x.kind === 'ident' ? x.v.toLowerCase() : ''; }
  is(...words) { return words.includes(this.lw()); }
  isP(...vals) { const x = this.peek(); return !!x && x.kind === 'punct' && vals.includes(x.v); }
  next() { return this.t[this.i++]; }
  skip(...words) { if (this.is(...words)) { this.i++; return true; } return false; }
  skipP(...vals) { if (this.isP(...vals)) { this.i++; return true; } return false; }
  skipIfExists() { if (this.is('if') && this.lw(1) === 'exists') { this.i += 2; return true; } return false; }
  skipIfNotExists() { if (this.is('if') && this.lw(1) === 'not' && this.lw(2) === 'exists') { this.i += 3; return true; } return false; }
  // [schema.]name → 小写名（带引号的保留原样）
  name() {
    const a = this.next();
    let n = normIdent(a);
    if (this.isP('.')) { this.next(); n = normIdent(this.next()); }
    return n;
  }
  slice(from, to = this.i) {
    if (from >= to || !this.t[from]) return '';
    return normSp(this.text.slice(this.t[from].start, this.t[to - 1].end));
  }
  // 收集到「顶层遇到 stops 里的词、逗号、分号或收尾右括号」为止
  collect(stops, minTokens = 0) {
    let depth = 0;
    const from = this.i;
    let taken = 0;
    while (!this.eof()) {
      const x = this.peek();
      if (x.kind === 'punct') {
        if (x.v === '(') depth++;
        else if (x.v === ')') { if (depth === 0) break; depth--; }
        else if (depth === 0 && (x.v === ',' || x.v === ';')) break;
      } else if (depth === 0 && taken >= minTokens && x.kind === 'ident' && stops.has(x.v.toLowerCase())) break;
      this.i++;
      taken++;
    }
    return { text: this.slice(from), n: taken };
  }
  toComma() { return this.collect(new Set()); }
  skipParens() {
    if (!this.isP('(')) return;
    let depth = 0;
    while (!this.eof()) {
      const x = this.next();
      if (x.kind !== 'punct') continue;
      if (x.v === '(') depth++;
      else if (x.v === ')') { depth--; if (depth === 0) return; }
    }
  }
  parenText() {
    if (!this.isP('(')) return '';
    const from = this.i + 1;
    let depth = 0;
    while (!this.eof()) {
      const x = this.next();
      if (x.kind !== 'punct') continue;
      if (x.v === '(') depth++;
      else if (x.v === ')') { depth--; if (depth === 0) return this.slice(from, this.i - 1); }
    }
    return this.slice(from);
  }
  parenItems() { return splitTop(this.parenText()); }
  // 当前在 '(' 上：按顶层逗号切成若干组 token 并越过 ')'；每组保留原 token（可取行号与原文）
  parenTokenItems() {
    const groups = [];
    let group = [];
    let depth = 0;
    this.next();
    while (!this.eof()) {
      const x = this.peek();
      if (x.kind === 'punct') {
        if (x.v === '(') depth++;
        else if (x.v === ')') {
          if (depth === 0) { this.next(); break; }
          depth--;
        } else if (x.v === ',' && depth === 0) {
          this.next();
          if (group.length) groups.push(group);
          group = [];
          continue;
        }
      }
      group.push(x);
      this.next();
    }
    if (group.length) groups.push(group);
    return groups;
  }
}

// 按顶层逗号切分 SQL 文本（括号和字符串内部不切）
export function splitTop(text) {
  const out = [];
  let depth = 0;
  let inStr = false;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      cur += ch;
      if (ch === "'") { if (text[i + 1] === "'") { cur += text[++i]; } else inStr = false; }
      continue;
    }
    if (ch === "'") { inStr = true; cur += ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const stripOrder = (s) => s
  .replace(/\s+(asc|desc)(\s+nulls\s+(first|last))?\s*$/i, '')
  .replace(/\s+nulls\s+(first|last)\s*$/i, '')
  .replace(/\s+[a-z0-9_]+_ops\s*$/i, '')
  .trim();
const isPlain = (s) => /^[a-z_][a-z0-9_]*$/.test(s);

export function keyItems(items) {
  const cleaned = items
    .map(stripOrder)
    .map((s) => s.replace(/^"([^"]+)"$/, '$1'))
    .map((s) => (isPlain(s.toLowerCase()) ? s.toLowerCase() : s));
  return { items: cleaned, plain: cleaned.filter(isPlain) };
}

// 类型归一：统一成 PostgreSQL format_type 语义，便于迁移回放与 pg_catalog 导出互相对账
const TYPE_ALIAS = {
  int: 'integer', int4: 'integer', int2: 'smallint', int8: 'bigint',
  decimal: 'numeric', bool: 'boolean',
  timestamptz: 'timestamp with time zone', timetz: 'time with time zone',
  char: 'character', bpchar: 'character', varchar: 'character varying',
  bigserial: 'bigint', serial: 'integer', smallserial: 'smallint',
  float8: 'double precision', float4: 'real', float: 'double precision',
};
const SERIALS = new Set(['bigserial', 'serial', 'smallserial']);

export function normType(raw) {
  let t = normSp(String(raw || '').toLowerCase())
    .replace(/\s*\(\s*/g, '(').replace(/\s*,\s*/g, ',').replace(/\s*\)/g, ')');
  let array = '';
  while (t.endsWith('[]')) { array += '[]'; t = t.slice(0, -2).trim(); }
  t = t.replace(/^character varying/, 'varchar');
  let zone = '';
  const zm = /( with time zone| without time zone)$/.exec(t);
  if (zm) { zone = zm[1]; t = t.slice(0, -zm[1].length).trim(); }
  let params = [];
  const m = /^([a-z0-9_ ]+?)\(([^()]*)\)$/.exec(t);
  if (m) { t = m[1].trim(); params = m[2].split(',').filter(Boolean); }
  const serial = SERIALS.has(t);
  let base = TYPE_ALIAS[t] || t;
  if (t === 'float') base = params.length && Number(params[0]) <= 24 ? 'real' : 'double precision';
  if (base === 'double precision' || base === 'real') params = [];
  if (base === 'timestamp' || base === 'time') base += zone || ' without time zone';
  const paramStr = params.length ? `(${params.join(',')})` : '';
  const text = base.includes(' time zone')
    ? `${base.replace(/ (with|without) time zone$/, `${paramStr} $1 time zone`)}${array}`
    : `${base}${paramStr}${array}`;
  return { base, params, serial, array, text };
}

export function displayType(n) {
  if (!n) return '';
  const map = {
    'character varying': 'varchar', 'timestamp with time zone': 'timestamptz',
    'timestamp without time zone': 'timestamp', integer: 'int',
    'double precision': 'float8', 'time without time zone': 'time', 'time with time zone': 'timetz',
  };
  const p = n.params && n.params.length ? `(${n.params.join(',')})` : '';
  return `${map[n.base] || n.base}${p}${n.array || ''}`;
}

export function parseColumnDef(cur, ctx) {
  const name = normIdent(cur.next());
  const type = cur.collect(COL_STOP);
  const nt = normType(type.text);
  const col = {
    name, type: nt, rawType: type.text, notNull: nt.serial,
    default: nt.serial ? 'IDENTITY' : null, identity: nt.serial ? 'd' : null,
    generated: null, serial: nt.serial, collation: '',
  };
  let cname = '';
  while (!cur.eof() && !cur.isP(',', ';', ')')) {
    const w = cur.lw();
    if (w === 'constraint') { cur.next(); cname = normIdent(cur.next()); continue; }
    if (w === 'not' && cur.lw(1) === 'null') { cur.i += 2; col.notNull = true; continue; }
    if (w === 'null') { cur.next(); continue; }
    if (w === 'default') { cur.next(); col.default = cur.collect(COL_STOP, 1).text; continue; }
    if (w === 'check') {
      cur.next();
      const expr = cur.isP('(') ? cur.parenText() : cur.collect(COL_STOP, 1).text;
      if (cur.is('no') && cur.lw(1) === 'inherit') cur.i += 2;
      ctx.addCheck(cname, expr, { col: name });
      cname = '';
      continue;
    }
    if (w === 'primary' && cur.lw(1) === 'key') {
      cur.i += 2;
      col.notNull = true;
      ctx.setPk([name], cname);
      cname = '';
      continue;
    }
    if (w === 'unique') {
      cur.next();
      if (cur.is('nulls')) { cur.next(); cur.skip('not'); cur.skip('distinct'); }
      ctx.addUnique(cname, [name]);
      cname = '';
      continue;
    }
    if (w === 'references') {
      cur.next();
      const fk = parseRefTail(cur, ctx);
      ctx.addFk(cname, [name], fk);
      cname = '';
      continue;
    }
    if (w === 'generated') { cur.next(); parseGenerated(cur, col); continue; }
    if (w === 'identity') { cur.next(); if (!col.identity) col.identity = 'd'; col.notNull = true; continue; }
    if (w === 'collate') { cur.next(); col.collation = normIdent(cur.next()); continue; }
    if (w === 'stored') { cur.next(); continue; }
    ctx.onUnhandled(`column ${ctx.table}.${name} trailing '${cur.peek()?.v || ''}'`);
    cur.next();
  }
  return col;
}

export function parseGenerated(cur, col) {
  const mode = cur.lw();
  if (mode === 'always' && cur.lw(1) === 'as' && cur.peek(2)?.v === '(') {
    cur.i += 2;
    col.generated = cur.parenText();
    cur.skip('stored');
    return;
  }
  if (mode === 'always' && cur.lw(1) === 'as') { cur.i += 2; col.identity = 'a'; col.notNull = true; }
  else if (mode === 'by' && cur.lw(1) === 'default') { cur.i += 2; cur.skip('as'); col.identity = 'd'; col.notNull = true; }
  cur.skip('identity');
  if (cur.isP('(')) cur.skipParens();
}

export function parseRefTail(cur, ctx) {
  const refTable = cur.name();
  let refCols = [];
  if (cur.isP('(')) refCols = cur.parenItems().map((s) => s.toLowerCase());
  const fk = { refTable, refCols };
  while (!cur.eof() && !cur.isP(',', ';', ')')) {
    const w = cur.lw();
    if (REF_STOP.has(w)) break;
    if (w === 'not' && !['deferrable', 'valid'].includes(cur.lw(1))) break;
    if (cur.skip('match')) { cur.next(); continue; }
    if (w === 'on' && ['delete', 'update'].includes(cur.lw(1))) {
      const which = cur.lw(1);
      cur.i += 2;
      let act = cur.lw();
      cur.next();
      if (act === 'no' || act === 'set') { act = `${act} ${cur.lw()}`; cur.next(); }
      if (cur.isP('(')) cur.skipParens();
      fk[which === 'delete' ? 'onDelete' : 'onUpdate'] = act;
      continue;
    }
    if (cur.skip('deferrable')) continue;
    if (w === 'not' && cur.lw(1) === 'deferrable') { cur.i += 2; continue; }
    if (w === 'initially') { cur.i += 2; continue; }
    if (w === 'not' && cur.lw(1) === 'valid') { fk.notValid = true; cur.i += 2; continue; }
    ctx.onUnhandled(`fk tail '${cur.peek()?.v || ''}'`);
    cur.next();
  }
  return fk;
}

export function parseTableConstraint(cur, ctx, name) {
  const w = cur.lw();
  if (w === 'primary' && cur.lw(1) === 'key') {
    cur.i += 2;
    const { plain } = keyItems(cur.parenItems());
    skipConstraintTail(cur);
    ctx.setPk(plain, name);
  } else if (w === 'unique') {
    cur.next();
    if (cur.is('nulls')) { cur.next(); cur.skip('not'); cur.skip('distinct'); }
    const { plain } = keyItems(cur.parenItems());
    skipConstraintTail(cur);
    ctx.addUnique(name, plain);
  } else if (w === 'foreign' && cur.lw(1) === 'key') {
    cur.i += 2;
    const cols = cur.parenItems().map((s) => s.toLowerCase());
    cur.skip('references');
    const fk = parseRefTail(cur, ctx);
    ctx.addFk(name, cols, fk);
  } else if (w === 'check') {
    cur.next();
    const expr = cur.isP('(') ? cur.parenText() : cur.toComma().text;
    const flags = skipConstraintTail(cur);
    ctx.addCheck(name, expr, flags);
  } else if (w === 'exclude') {
    cur.next();
    ctx.addExclude(name);
    cur.toComma();
  } else {
    ctx.onUnhandled(`constraint ${ctx.table}.${name} kind '${w}'`);
    cur.toComma();
  }
}

function skipConstraintTail(cur) {
  const flags = {};
  while (!cur.eof() && !cur.isP(',', ';', ')')) {
    if (cur.skip('deferrable')) continue;
    if (cur.is('not') && cur.lw(1) === 'deferrable') { cur.i += 2; continue; }
    if (cur.is('initially')) { cur.i += 2; continue; }
    if (cur.is('not') && cur.lw(1) === 'valid') { cur.i += 2; flags.notValid = true; continue; }
    if (cur.is('no') && cur.lw(1) === 'inherit') { cur.i += 2; continue; }
    if (cur.is('using') && cur.lw(1) === 'index') { cur.i += 2; if (!cur.eof()) cur.next(); continue; }
    if (cur.is('with') && cur.peek(1)?.v === '(') { cur.next(); cur.skipParens(); continue; }
    if (cur.is('include') && cur.peek(1)?.v === '(') { cur.next(); cur.skipParens(); continue; }
    break;
  }
  return flags;
}
