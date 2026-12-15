// SQL 语义提取：在 lexSql 的 token 流上做三件事——
//   L2：CASE（含 PL/pgSQL IF）按值分支的结构化解析；
//   L3：字符串 / 数字字面量的角色标注（谓词比较、IN 列表、THEN/ELSE、DEFAULT、LIMIT…）；
//   语句内表名与别名解析，供「表.列 → CHECK 值域」交叉比对。
import { lexSql, describeStatements } from './sql-lex.mjs';

export const CMP_OPS = new Set(['=', '<>', '!=', '<', '>', '<=', '>=']);
const BRACKET_OPEN = new Set(['(', '[', '{']);
const BRACKET_CLOSE = new Set([')', ']', '}']);
const CLAUSE_LABELS = new Set(['select', 'from', 'where', 'group', 'having', 'order', 'limit', 'offset', 'fetch', 'on',
  'set', 'returning', 'case', 'default', 'join', 'union', 'intersect', 'except', 'window', 'conflict']);
// 操作数回溯的边界词：这些关键字左边的才是操作数本体。
const OPERAND_BOUNDARY = new Set(['and', 'or', 'not', 'when', 'then', 'else', 'where', 'select', 'on', 'case', 'by',
  'having', 'limit', 'offset', 'set', 'values', 'distinct', 'as', 'exists', 'returning', 'into', 'from', 'join',
  'using', 'is', 'in', 'like', 'ilike', 'between', 'union', 'all', 'intersect', 'except', 'if', 'elsif', 'while', 'do',
  'declare', 'begin', 'return', 'perform', 'raise', 'with', 'order', 'group', 'asc', 'desc', 'nulls', 'first', 'next',
  'fetch', 'only', 'off', 'isnull', 'notnull', 'collate', 'filter', 'over', 'partition', 'any', 'some', 'default',
  'check', 'constraint', 'conflict', 'end', 'window', 'lateral', 'against', 'similar', 'escape', 'symmetric',
  'precedes', 'follows', 'siblings', 'chain', 'nowait', 'update', 'duplicate', 'interval']);
const TABLE_HEADS = new Set(['from', 'join', 'update', 'into']);
const ALIAS_STOP = new Set(['on', 'where', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'natural', 'join',
  'group', 'order', 'limit', 'offset', 'union', 'set', 'values', 'returning', 'using', 'as', 'fetch', 'with', 'for',
  'window', 'when', 'then', 'else', 'end', 'and', 'or', 'not', 'only', 'tablesample', 'lateral', 'into', 'from',
  'except', 'intersect', 'conflict', 'do']);
const FROM_IN_FUNCTIONS = new Set(['extract', 'substring', 'trim', 'position', 'overlay', 'cast', 'convert', 'translate',
  'div', 'fetch', 'similarity', 'ts_rank', 'ts_rank_cd', 'array_to_string', 'string_to_array', 'unnest', 'listagg']);
const MESSAGE_HEADS = new Set(['notice', 'exception', 'warning', 'log', 'debug', 'info', 'context', 'hint']);
const FALLBACK_CALLS = new Set(['coalesce', 'ifnull', 'nvl', 'nullif', 'greatest', 'least']);

export const isSig = (t) => !!t && t.kind !== 'bodyopen' && t.kind !== 'bodyclose';
export function prevIdx(tokens, k) { for (let j = k - 1; j >= 0; j--) if (isSig(tokens[j])) return j; return -1; }
export function nextIdx(tokens, k) { for (let j = k + 1; j < tokens.length; j++) if (isSig(tokens[j])) return j; return -1; }
export const strValue = (t) => t.v.slice(1, -1).replace(/''/g, "'");
export const idOf = (t) => (t && t.kind === 'ident' ? t.v.toLowerCase() : '');

export function leftOperandText(tokens, endIdx, text) {
  let j = endIdx;
  let depth = 0;
  while (j >= 0) {
    const t = tokens[j];
    if (t.kind === 'punct' && BRACKET_CLOSE.has(t.v)) { depth++; j--; continue; }
    if (t.kind === 'punct' && BRACKET_OPEN.has(t.v)) {
      if (depth === 0) break;
      depth--; j--; continue;
    }
    if (depth === 0) {
      if (t.kind === 'punct' && (t.v === ',' || t.v === ';' || CMP_OPS.has(t.v) || t.v === '||' || t.v === '::'
        || t.v === '+' || t.v === '-' || t.v === '*' || t.v === '/' || t.v === '%' || t.v === '=>')) break;
      if (t.kind === 'ident' && OPERAND_BOUNDARY.has(t.v.toLowerCase())) break;
      if (t.kind === 'str') break;
      if (t.kind === 'num' && j !== endIdx) break;
    }
    j--;
  }
  const from = j + 1;
  if (from > endIdx) return '';
  return text.slice(tokens[from].start, tokens[endIdx].end).replace(/\s+/g, ' ').trim();
}

function rightOperandText(tokens, startIdx, text) {
  let j = startIdx;
  let depth = 0;
  while (j < tokens.length) {
    const t = tokens[j];
    if (t.kind === 'punct' && BRACKET_OPEN.has(t.v)) { depth++; j++; continue; }
    if (t.kind === 'punct' && BRACKET_CLOSE.has(t.v)) { if (depth === 0) break; depth--; j++; continue; }
    if (depth === 0) {
      if (t.kind === 'punct' && (t.v === ',' || t.v === ';' || CMP_OPS.has(t.v) || t.v === '||' || t.v === '=>')) break;
      if (t.kind === 'ident' && OPERAND_BOUNDARY.has(t.v.toLowerCase())) break;
      if (t.kind === 'str') break;
    }
    j++;
  }
  return text.slice(tokens[startIdx].start, tokens[j - 1].end).replace(/\s+/g, ' ').trim();
}

// 每个下标的上下文。clause = 最内层子句标签或括号组类型；outer = 往外最近的子句标签（标签优先于括号组类型）。
export function buildContext(tokens) {
  const n = tokens.length;
  const clause = new Array(n).fill('');
  const outer = new Array(n).fill('');
  const inCheck = new Uint8Array(n);
  const openOf = new Int32Array(n).fill(-1);
  const groupOpen = new Int32Array(n).fill(-1);
  const groupKind = new Array(n).fill('');
  const labels = [''];
  const kinds = [''];
  const opens = [-1];
  let checkDepth = 0;
  const caseStack = [];
  for (let k = 0; k < n; k++) {
    const t = tokens[k];
    if (!isSig(t)) continue;
    if (t.kind === 'punct') {
      if (BRACKET_OPEN.has(t.v)) {
        const pi = prevIdx(tokens, k);
        const pv = idOf(tokens[pi]);
        let kind = '';
        if (pv === 'check') { kind = 'check'; checkDepth++; }
        else if (pv === 'values') kind = 'values';
        else if (pv === 'in' || pv === 'any' || pv === 'some' || pv === 'all') kind = 'in';
        else if (pv === 'array') kind = 'array';
        else if (pv === 'enum') kind = 'pg-enum';
        // 多行 VALUES (...),(...)：外层标签已是 values 且本组以逗号接续
        else if (tokens[pi] && tokens[pi].kind === 'punct' && tokens[pi].v === ',' && labels[labels.length - 1] === 'values') kind = 'values';
        kinds.push(kind); labels.push(''); opens.push(t.v === '(' ? k : -1);
      } else if (BRACKET_CLOSE.has(t.v)) {
        if (labels.length > 1) {
          if (kinds[kinds.length - 1] === 'check') checkDepth = Math.max(0, checkDepth - 1);
          const closedKind = kinds[kinds.length - 1];
          kinds.pop(); labels.pop(); opens.pop();
          if (closedKind === 'values') labels[labels.length - 1] = 'values';
        }
      } else if (t.v === ',' && labels[labels.length - 1] === 'default') {
        labels[labels.length - 1] = '';
      }
    } else if (t.kind === 'ident') {
      const v = t.v.toLowerCase();
      const d = labels.length - 1;
      if (CLAUSE_LABELS.has(v)) {
        if (v === 'group' || v === 'order') labels[d] = `${v} by`;
        else if (v === 'join') labels[d] = 'join';
        else if (v === 'when' || v === 'then' || v === 'else') {
          if (caseStack.length && caseStack[caseStack.length - 1].depth === d) labels[d] = v;
        } else if (v === 'case') {
          if (idOf(tokens[prevIdx(tokens, k)]) !== 'end') { caseStack.push({ depth: d, label: labels[d] }); labels[d] = 'case'; }
        } else if (v === 'default') labels[d] = 'default';
        else if (v === 'first' || v === 'next') { if (labels[d] === 'fetch') labels[d] = 'limit'; }
        else if (v === 'by') { /* 已并入 group/order by */ }
        else labels[d] = v;
      }
    }
    let c = '';
    let o = '';
    for (let d = labels.length - 1; d >= 0; d--) {
      if (labels[d]) { if (!o) o = labels[d]; if (!c) c = labels[d]; break; }
      if (!c && kinds[d]) c = kinds[d];
    }
    clause[k] = c;
    outer[k] = o;
    inCheck[k] = checkDepth > 0 ? 1 : 0;
    openOf[k] = opens.length > 1 ? opens[opens.length - 1] : -1;
    let g = '';
    let go = -1;
    for (let d = kinds.length - 1; d >= 1; d--) {
      if (kinds[d] === 'values') { g = 'values'; go = opens[d]; break; }
      if (kinds[d] && kinds[d] !== 'array' && !g) { g = kinds[d]; go = opens[d]; }
    }
    groupKind[k] = g;
    groupOpen[k] = go;
  }
  return { clause, outer, inCheck, openOf, groupKind, groupOpen };
}

// 语句里的表与别名（from/join/update/into 后的标识符）。
export function statementTables(tokens, stmts) {
  const out = stmts.map(() => []);
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind !== 'ident' || !TABLE_HEADS.has(t.v.toLowerCase())) continue;
    const list = out[t.stmt];
    if (!list) continue;
    const pi = prevIdx(tokens, k);
    const pv = idOf(tokens[pi]);
    if (pv === 'for' || pv === 'do' || pv === 'duplicate') continue;
    const o = openParenBefore(tokens, k);
    if (o >= 0 && FROM_IN_FUNCTIONS.has(idOf(tokens[prevIdx(tokens, o)]))) continue;
    const ni = nextIdx(tokens, k);
    const nx = ni >= 0 ? tokens[ni] : null;
    if (!nx || nx.kind !== 'ident' || OPERAND_BOUNDARY.has(nx.v.toLowerCase()) || CLAUSE_LABELS.has(nx.v.toLowerCase())) continue;
    let name = nx.v.toLowerCase();
    let after = nextIdx(tokens, ni);
    if (after >= 0 && tokens[after].kind === 'punct' && tokens[after].v === '.') {
      const si = nextIdx(tokens, after);
      if (si >= 0 && tokens[si].kind === 'ident') { name = `${name}.${tokens[si].v.toLowerCase()}`; after = nextIdx(tokens, si); }
    }
    let alias = '';
    if (after >= 0 && tokens[after].kind === 'ident') {
      const av = tokens[after].v.toLowerCase();
      if (av === 'as') {
        const a2 = nextIdx(tokens, after);
        if (a2 >= 0 && tokens[a2].kind === 'ident') alias = tokens[a2].v.toLowerCase();
      } else if (!ALIAS_STOP.has(av)) alias = av;
    }
    // INTO/UPDATE 之后是目标表，FROM/JOIN 之后是来源表（INSERT … SELECT / UPDATE … FROM 两类都有）
    const role = ['update', 'into'].includes(t.v.toLowerCase()) ? 'target' : 'source';
    if (!list.some((x) => x.table === name && x.alias === alias)) list.push({ table: name, alias, role });
  }
  return out;
}

// k 之前最近的、把 k 包在里面的 '(' 的下标。
function openParenBefore(tokens, k) {
  let d = 0;
  for (let j = k - 1; j >= 0; j--) {
    const t = tokens[j];
    if (t.kind !== 'punct') continue;
    if (t.v === ')') d++;
    else if (t.v === '(') { if (d === 0) return j; d--; }
  }
  return -1;
}

export function sliceText(text, tokens, a, b) {
  if (a > b || a < 0 || b >= tokens.length || !tokens[a] || !tokens[b]) return '';
  return text.slice(tokens[a].start, tokens[b].end).replace(/\s+/g, ' ').trim();
}

export function extractCases(text, tokens) {
  const cases = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'ident' || t.v.toLowerCase() !== 'case') continue;
    if (idOf(tokens[prevIdx(tokens, i)]) === 'end') continue;            // END CASE;
    let depth = 0;
    let endIdx = -1;
    for (let j = i + 1; j < tokens.length; j++) {
      const u = tokens[j];
      if (u.kind !== 'ident') continue;
      const lv = u.v.toLowerCase();
      if (lv === 'case') depth++;
      else if (lv === 'end') {
        if (depth === 0) { endIdx = j; break; }
        depth--;
      }
    }
    if (endIdx < 0) continue;
    const marks = [];
    let nested = 0;
    for (let j = i + 1; j < endIdx; j++) {
      const u = tokens[j];
      if (u.kind !== 'ident') continue;
      const lv = u.v.toLowerCase();
      if (lv === 'case') { nested++; continue; }
      if (lv === 'end') { nested--; continue; }
      if (nested !== 0) continue;
      if (lv === 'when' || lv === 'else') marks.push({ kind: lv, idx: j });
    }
    // 简单 CASE（CASE x WHEN v THEN…）：CASE 与第一个 WHEN/ELSE 之间有实际 token 才有被比较对象。
    const first = marks[0];
    const between = tokens.slice(i + 1, first ? first.idx : endIdx).filter(isSig);
    const subject = between.length ? sliceText(text, tokens, i + 1, (first ? first.idx : endIdx) - 1) : '';
    const whens = [];
    let elseResult = null;
    for (let m = 0; m < marks.length; m++) {
      const mk = marks[m];
      const nextIdx2 = m + 1 < marks.length ? marks[m + 1].idx : endIdx;
      if (mk.kind === 'else') { elseResult = { result: sliceText(text, tokens, mk.idx + 1, nextIdx2 - 1), range: [mk.idx + 1, nextIdx2 - 1] }; continue; }
      let thenIdx = -1;
      let d2 = 0;
      for (let j = mk.idx + 1; j < nextIdx2; j++) {
        const u = tokens[j];
        if (u.kind !== 'ident') continue;
        const lv = u.v.toLowerCase();
        if (lv === 'case') d2++;
        else if (lv === 'end') d2--;
        else if (lv === 'then' && d2 === 0) { thenIdx = j; break; }
      }
      if (thenIdx < 0) continue;
      whens.push({ cond: sliceText(text, tokens, mk.idx + 1, thenIdx - 1), range: [mk.idx + 1, thenIdx - 1],
        result: sliceText(text, tokens, thenIdx + 1, nextIdx2 - 1), resultRange: [thenIdx + 1, nextIdx2 - 1] });
    }
    cases.push({ start: t.start, end: tokens[endIdx].end, stmt: t.stmt, body: t.body, paren: t.paren, subject, whens, elseResult,
      text: sliceText(text, tokens, i, endIdx) });
  }
  return cases;
}

// PL/pgSQL 函数体里的 IF / ELSIF 条件。
export function extractIfs(text, tokens) {
  const ifs = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'ident' || t.v.toLowerCase() !== 'if' || t.body <= 0) continue;
    const pv = idOf(tokens[prevIdx(tokens, i)]);
    if (pv === 'end') continue;
    const ni = nextIdx(tokens, i);
    if (ni >= 0 && idOf(tokens[ni]) === 'exists') continue;
    let caseDepth = 0;
    let ifDepth = 0;
    let thenIdx = -1;
    let condStart = i + 1;
    const conds = [];
    let hasElse = false;
    for (let j = i + 1; j < tokens.length; j++) {
      const u = tokens[j];
      if (u.kind !== 'ident') continue;
      const lv = u.v.toLowerCase();
      if (lv === 'case') { caseDepth++; continue; }
      if (lv === 'end') {
        if (caseDepth > 0) { caseDepth--; continue; }
        if (ifDepth === 0) { if (idOf(tokens[nextIdx(tokens, j)]) === 'if') break; continue; }
        if (idOf(tokens[nextIdx(tokens, j)]) === 'if') ifDepth--;
        continue;
      }
      if (caseDepth > 0) continue;
      if (thenIdx < 0) {
        if (lv === 'then') { thenIdx = j; conds.push({ cond: sliceText(text, tokens, condStart, j - 1), range: [condStart, j - 1] }); }
        continue;
      }
      if (lv === 'if') { ifDepth++; continue; }
      if (ifDepth > 0) continue;
      if (lv === 'elsif') {
        condStart = j + 1;
        let d = 0;
        let th = -1;
        for (let q = condStart; q < tokens.length; q++) {
          const w = tokens[q];
          if (w.kind !== 'ident') continue;
          const wv = w.v.toLowerCase();
          if (wv === 'case') d++;
          else if (wv === 'end') d--;
          else if (wv === 'then' && d === 0) { th = q; break; }
        }
        conds.push({ cond: sliceText(text, tokens, condStart, th > 0 ? th - 1 : condStart + 20), range: [condStart, th > 0 ? th - 1 : condStart + 20] });
      } else if (lv === 'else') hasElse = true;
    }
    if (thenIdx < 0) continue;
    ifs.push({ start: t.start, end: tokens[thenIdx].end, stmt: t.stmt, body: t.body, conds, hasElse });
    // 记录 IF 所在函数名
    let fn = '';
    for (let q = i - 1; q >= 0; q--) { if (tokens[q].kind === 'ident' && tokens[q].v.toLowerCase() === 'function' && tokens[q + 1] && tokens[q + 1].kind === 'ident') { fn = tokens[q + 1].v; break; } }
    ifs[ifs.length - 1].fn = fn;
  }
  return ifs;
}

export function valueKind(value, prevWord) {
  const v = String(value);
  if (prevWord === 'interval') return 'interval';
  if (/^-?\d+$/.test(v)) return 'int';
  if (/^-?\d+\.\d+$/.test(v)) return 'decimal';
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return 'date';
  if (/^\d{2}:\d{2}/.test(v)) return 'time';
  if (/^[01]$/.test(v)) return 'bit';
  if (/^[a-z][a-z0-9_]*$/.test(v)) return 'lower-ident';
  if (/^[A-Z][A-Z0-9_]*$/.test(v)) return 'upper-ident';
  if (/^[A-Za-z][A-Za-z0-9_]*$/.test(v)) return 'mixed-ident';
  if (/^\d+[a-z]+$/.test(v)) return 'interval';
  if (/^[{[]/.test(v)) return 'json';
  if (/%|_\*/.test(v) && v.length > 2) return 'pattern';
  if (/\s/.test(v)) return 'text';
  if (/^[a-z0-9_.:-]+$/i.test(v)) return 'ident-like';
  return 'other';
}

// IN (...) / = ANY(ARRAY[...]) 列表对应的左操作数。
// 列表谓词的左操作数与否定标记：x NOT IN (...) / x <> ALL (...) 为否定列表。
function listOperand(tokens, open, text) {
  let j = open - 1;                                     // in / any / some / all
  let neg = false;
  if (['any', 'some', 'all'].includes(idOf(tokens[j]))) {
    j = prevIdx(tokens, j);
    if (tokens[j] && tokens[j].kind === 'punct' && CMP_OPS.has(tokens[j].v)) { if (tokens[j].v === '<>' || tokens[j].v === '!=') neg = true; j = prevIdx(tokens, j); }
  } else {
    j = prevIdx(tokens, j);
    if (idOf(tokens[j]) === 'not') { neg = true; j = prevIdx(tokens, j); }
  }
  return { left: leftOperandText(tokens, j, text), neg };
}

function columnBeforeDefault(tokens, k) {
  // 从 DEFAULT 往前找列名：列定义形如「col [type [(precision)]] [NOT NULL] DEFAULT v」，
  // 列名是这一段里第一个标识符（再往前是逗号 / 开括号 / 行首）。跳过修饰词，穿过类型精度括号组。
  const skip = new Set(['default', 'set', 'to', 'not', 'null', 'alter', 'column', 'constraint', 'add', 'generated', 'always',
    'as', 'identity', 'primary', 'key', 'unique', 'references', 'collate']);
  let j = prevIdx(tokens, k);
  let depth = 0;
  let first = '';
  while (j >= 0) {
    const t = tokens[j];
    if (t.kind === 'punct') {
      if (t.v === ')' || t.v === ']') { depth++; j = prevIdx(tokens, j); continue; }
      if (t.v === '(' || t.v === '[') { depth = Math.max(0, depth - 1); j = prevIdx(tokens, j); continue; }
      if (depth === 0) break;                      // 逗号 / 分号 / 段落起点
    }
    if (t.kind === 'ident' && depth === 0 && !skip.has(t.v.toLowerCase())) first = t.v.toLowerCase();
    j = prevIdx(tokens, j);
  }
  return first;
}

// 单个字面量的角色、左操作数、所属调用名。
function describeLiteral(text, tokens, ctx, k) {
  const t = tokens[k];
  const isStr = t.kind === 'str';
  const value = isStr ? strValue(t) : t.v;
  const pi = prevIdx(tokens, k);
  const ni = nextIdx(tokens, k);
  const p = pi >= 0 ? tokens[pi] : null;
  const n = ni >= 0 ? tokens[ni] : null;
  const pv = idOf(p);
  const isP = (x, v) => !!x && x.kind === 'punct' && v.split(' ').includes(x.v);
  const r = { value, isStr, start: t.start, end: t.end, stmt: t.stmt, body: t.body, clause: ctx.clause[k], outer: ctx.outer[k],
    inCheck: !!ctx.inCheck[k], role: 'other', op: '', left: '', call: '', side: 'right', kind2: '' };
  r.kind2 = valueKind(value, pv);

  if (isP(p, '= <> != < > <= >=')) { r.role = 'compare'; r.op = p.v; r.left = leftOperandText(tokens, pi - 1, text); return r; }
  if (isP(p, '~ ~*') || (isP(p, '!') && pi > 0 && isP(tokens[pi - 1], '~'))) { r.role = 'regex'; return r; }
  if (p && p.kind === 'ident' && (pv === 'like' || pv === 'ilike')) { r.role = 'pattern'; r.op = pv; r.left = leftOperandText(tokens, pi - 1, text); return r; }
  if (isP(n, '= <> != < > <= >=')) { r.role = 'compare'; r.op = n.v; r.left = rightOperandText(tokens, ni + 1, text); r.side = 'left'; return r; }
  if (n && n.kind === 'ident' && ['like', 'ilike'].includes(n.v.toLowerCase())) { r.role = 'pattern'; r.side = 'left'; return r; }
  if (isP(n, '~ ~*')) { r.role = 'regex'; r.side = 'left'; return r; }
  if (pv === 'then') { r.role = 'case-then'; return r; }
  if (pv === 'else') { r.role = 'case-else'; return r; }
  if (pv === 'when') { r.role = 'case-subject'; return r; }
  if (pv === 'default' || ctx.clause[k] === 'default') { r.role = 'default'; r.left = columnBeforeDefault(tokens, pi); return r; }
  if (pv === 'limit' || pv === 'offset' || pv === 'first' || pv === 'next') { r.role = 'limit'; return r; }
  if (pv === 'execute') { r.role = 'template'; return r; }
  if (p && p.kind === 'ident' && MESSAGE_HEADS.has(pv)) { r.role = 'message'; return r; }
  if (p && (isP(p, '( [ {') || isP(p, ',') || pv === 'values')) {
    const gk = ctx.groupKind[k];
    if (gk === 'in') {
      const lo = listOperand(tokens, ctx.groupOpen[k], text);
      r.role = lo.neg ? 'not-in-list' : 'in-list'; r.left = lo.left; r.group = ctx.groupOpen[k]; return r;
    }
    if (gk === 'values') { r.role = 'insert-value'; return r; }
    if (gk === 'pg-enum') { r.role = 'pg-enum-label'; return r; }
    const o = ctx.openOf[k];
    const head = o > 0 ? idOf(tokens[o - 1]) : '';
    const head2 = o > 1 ? idOf(tokens[o - 2]) : '';
    r.call = head;
    if (FALLBACK_CALLS.has(head)) { r.role = 'fallback'; return r; }
    if (MESSAGE_HEADS.has(head) || head2 === 'raise' || head === 'format') { r.role = 'message'; return r; }
    if (head) { r.role = 'call-arg'; return r; }
    if (ctx.clause[k] === 'select' || ctx.clause[k] === 'returning') { r.role = 'select-const'; return r; }
    if (ctx.clause[k] === 'order by') { r.role = 'order-const'; return r; }
    if (ctx.clause[k] === 'where' || ctx.clause[k] === 'on' || ctx.clause[k] === 'having') { r.role = 'cond-const'; return r; }
    r.role = 'list-item';
    return r;
  }
  if (pv === 'as' || n?.kind === 'ident' && idOf(n) === 'as') { r.role = 'alias'; return r; }
  if (isP(p, '::')) {
    if (isP(n, '= <> != < > <= >=')) { r.role = 'compare'; r.op = n.v; r.side = 'left'; r.left = rightOperandText(tokens, nextIdx(tokens, ni), text); return r; }
    if (n && n.kind === 'ident' && ['in', 'any'].includes(idOf(n))) { r.role = 'other'; return r; }
    if (ctx.clause[k] === 'then' || ctx.clause[k] === 'else') { r.role = ctx.clause[k] === 'then' ? 'case-then' : 'case-else'; return r; }
    if (ctx.clause[k] === 'select') { r.role = 'select-const'; return r; }
    if (ctx.clause[k] === 'where' || ctx.clause[k] === 'on') { r.role = 'cond-const'; return r; }
    return r;
  }
  if (isP(p, '||') || isP(n, '||')) { r.role = 'concat-part'; return r; }
  const cl = ctx.clause[k];
  if (cl === 'select' || cl === 'returning') { r.role = 'select-const'; return r; }
  if (cl === 'order by') { r.role = 'order-const'; return r; }
  return r;
}

// CASE 的语法位置：update-set:col / select-expr / where / order-by / function-arg / trigger-assign
function casePlacement(tokens, i, s) {
  let depth = 0;
  for (let j = i - 1; j >= 0; j--) {
    const u = tokens[j];
    if (u.kind === 'punct') {
      if (u.v === ')') depth++;
      else if (u.v === '(') { if (depth === 0) { const h = tokens[j - 1]; return h && h.kind === 'ident' ? 'fn-arg:' + h.v.toLowerCase() : 'paren'; } depth--; }
      else if (depth === 0 && (u.v === ';' )) break;
      else if (depth === 0 && u.v === '=') {
        // col = CASE …：再往前取列名（跳过 NEW. / OLD. / 别名.）
        let q = j - 1;
        let col = '';
        while (q >= 0 && tokens[q].kind === 'ident') { col = tokens[q].v.toLowerCase(); q--; if (q >= 0 && tokens[q].kind === 'punct' && tokens[q].v === '.') { q--; continue; } break; }
        if (col) return 'assign:' + col;
        return 'compare';
      }
    } else if (depth === 0 && u.kind === 'ident') {
      const v = u.v.toLowerCase();
      if (v === 'set') return 'update-set';
      if (v === 'select' || v === 'distinct') return 'select-expr';
      if (v === 'where' || v === 'on' || v === 'and' || v === 'or' || v === 'not' || v === 'when' || v === 'then' || v === 'else' || v === 'having') return 'where';
      if (v === 'by') return 'order-by';
      if (v === 'as') return 'select-expr';
      if (v === 'values') return 'insert-value';
      if (v === 'join') return 'where';
      if (v === 'returning') return 'select-expr';
    }
  }
  return s && s.kind === 'dml' ? 'other' : 'other';
}

// 字面量所在最小查询块的表与别名：往前扫，括号深度只减不增；遇到 select（子查询起点）/ with / 分号即停。
// SELECT 列表在 FROM 之前：往前没扫到表时，再从所在的 select 往后找到同层的第一个 from。
function scopeTables(tokens, k) {
  const out = [];
  let depth = 0;
  let selectIdx = -1;
  for (let j = k - 1; j >= 0; j--) {
    const u = tokens[j];
    if (u.kind === 'bodyopen' || u.kind === 'bodyclose') continue;
    if (u.kind === 'punct') {
      if (u.v === ')') { depth++; continue; }
      if (u.v === '(') { depth--; if (depth < 0) depth = 0; continue; }     // 穿出括号到外层，深度归零继续
      if (u.v === ';' && depth === 0) break;
      continue;
    }
    if (u.kind !== 'ident' || depth !== 0) continue;
    const v = u.v.toLowerCase();
    if (v === 'select' || v === 'with') { selectIdx = j; break; }
    if (v === 'values' || v === 'returning') break;
    if (!TABLE_HEADS.has(v)) continue;
    const found = tableAfter(tokens, j);
    if (found && !out.some((x) => x.table === found.table && x.alias === found.alias)) out.push(found);
  }
  if (!out.length && selectIdx >= 0) {
    // 从 select 往后到同层第一个 from（跳过子查询括号）
    let d = 0;
    for (let j = selectIdx + 1; j < tokens.length; j++) {
      const u = tokens[j];
      if (u.kind === 'bodyopen' || u.kind === 'bodyclose') continue;
      if (u.kind === 'punct') { if (u.v === '(') d++; else if (u.v === ')') { if (d === 0) break; d--; } else if (d === 0 && u.v === ';') break; continue; }
      if (d !== 0 || u.kind !== 'ident') continue;
      const v = u.v.toLowerCase();
      if (v === 'from') { const found = tableAfter(tokens, j); if (found) out.push(found); break; }
      if (v === 'where' || v === 'set') break;
    }
  }
  return out;
}
function tableAfter(tokens, j) {
  const pv = idOf(tokens[prevIdx(tokens, j)]);
  if (pv === 'for' || pv === 'do' || pv === 'duplicate') return null;
  const ni = nextIdx(tokens, j);
  const nx = ni >= 0 ? tokens[ni] : null;
  if (!nx || nx.kind !== 'ident' || OPERAND_BOUNDARY.has(nx.v.toLowerCase()) || CLAUSE_LABELS.has(nx.v.toLowerCase())) return null;
  let name = nx.v.toLowerCase();
  let after = nextIdx(tokens, ni);
  if (after >= 0 && tokens[after].kind === 'punct' && tokens[after].v === '.') {
    const si = nextIdx(tokens, after);
    if (si >= 0 && tokens[si].kind === 'ident') { name = `${name}.${tokens[si].v.toLowerCase()}`; after = nextIdx(tokens, si); }
  }
  let alias = '';
  if (after >= 0 && tokens[after].kind === 'ident') {
    const av = tokens[after].v.toLowerCase();
    if (av === 'as') { const a2 = nextIdx(tokens, after); if (a2 >= 0 && a2.kind === 'ident') alias = tokens[a2].v.toLowerCase(); }
    else if (!ALIAS_STOP.has(av)) alias = av;
  }
  const role = ['update', 'into'].includes(tokens[j].v.toLowerCase()) ? 'target' : 'source';
  return { table: name, alias, role };
}

export function scanSql(text, opts = {}) {
  const dialect = opts.dialect || 'postgres';
  const { tokens, statementCount } = lexSql(text, { backslashEscapes: dialect === 'mysql' });
  const stmts = describeStatements(tokens, statementCount);
  const ctx = buildContext(tokens);
  const cases = extractCases(text, tokens);
  const ifs = extractIfs(text, tokens);
  const tables = statementTables(tokens, stmts);
  const literals = [];
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind !== 'str' && t.kind !== 'num') continue;
    const d = describeLiteral(text, tokens, ctx, k);
    d.idx = k;
    const s = stmts[t.stmt];
    d.stmtKind = s ? s.kind : '';
    d.head = s ? s.heads.join(' ') : '';
    d.tables = tables[t.stmt] || [];
    // 就近作用域的表：只看字面量所在子查询/CTE 内的 FROM/JOIN/UPDATE/INTO（不跨出括号），避免把子查询里的列归给外层目标表
    d.scopeTables = scopeTables(tokens, k);
    literals.push(d);
  }
  const within = (a, b) => literals.filter((l) => l.idx >= a && l.idx <= b);
  const brief = (l) => ({ value: l.value, isStr: l.isStr, role: l.role, left: l.left, op: l.op, kind2: l.kind2, idx: l.idx, clause: l.clause, outer: l.outer, group: l.group });
  cases.forEach((c, ci) => {
    c.index = ci;
    const s = stmts[c.stmt];
    c.stmtKind = s ? s.kind : '';
    c.head = s ? s.heads.join(' ') : '';
    c.tables = tables[c.stmt] || [];
    // 所在上下文：SET col = CASE … / SELECT … AS alias / ORDER BY / WHERE / 函数实参
    c.placement = casePlacement(tokens, tokens.findIndex((x) => x.start === c.start), s);
    for (const w of c.whens) { w.literals = within(w.range[0], w.range[1]).map(brief); w.resultLiterals = within(w.resultRange[0], w.resultRange[1]).map(brief); }
    if (c.elseResult) c.elseResult.literals = within(c.elseResult.range[0], c.elseResult.range[1]).map(brief);
  });
  ifs.forEach((f) => {
    const s = stmts[f.stmt];
    f.stmtKind = s ? s.kind : '';
    f.head = s ? s.heads.join(' ') : '';
    f.tables = tables[f.stmt] || [];
    for (const c of f.conds) c.literals = within(c.range[0], c.range[1]).map(brief);
  });
  return { tokens, stmts, ctx, cases, ifs, tables, literals };
}
