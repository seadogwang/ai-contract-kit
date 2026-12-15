// SQL 词法：产出 token 列表（跳过注释与 '...' 字符串），每个 token 记录偏移、括号深度、所属语句下标。
// $$ 函数体视为可继续扫描的 SQL；$$ 普通字符串（内容不以 SQL 关键字开头）整体当作字符串。
import { DDL_HEADS, DML_HEADS } from './sql-funcs.mjs';

const ID_START = /[A-Za-z_\u0080-\uffff]/;
const ID_PART = /[A-Za-z0-9_$\u0080-\uffff]/;
const DOLLAR_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/;
const SQL_START_RE = /^(select|insert|update|delete|with|create|alter|drop|do|begin|merge|values|set)\b/i;
const TWO_CHAR = new Set(['::', '>=', '<=', '<>', '!=', '||', '->', '#>', '@>', '<@', '~*', '=>']);

// 去掉开头的空白与注释，用于判断 $$ 内容是否以 SQL 关键字开头。
function trimSqlLead(s) {
  let i = 0;
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s.startsWith('--', i)) { const j = s.indexOf('\n', i); i = j < 0 ? s.length : j; continue; }
    if (s.startsWith('/*', i)) { const j = s.indexOf('*/', i + 2); i = j < 0 ? s.length : j + 2; continue; }
    return s.slice(i);
  }
}

export function lexSql(text, opts = {}) {
  const backslashEscapes = !!opts.backslashEscapes;
  const toks = [];
  const n = text.length;
  let i = 0;
  let paren = 0;
  let stmt = 0;
  const bodyStack = [];
  let prevSig = null;

  const push = (kind, v, start, end, extra) => {
    const t = { kind, v, start, end, paren, body: bodyStack.length, stmt, ...(extra || {}) };
    toks.push(t);
    prevSig = t;
    return t;
  };
  const skipQuoted = (quote, allowBackslash) => {
    let j = i + 1;
    while (j < n) {
      if (allowBackslash && text[j] === '\\') { j += 2; continue; }
      if (text[j] === quote) {
        if (text[j + 1] === quote) { j += 2; continue; }
        return j + 1;
      }
      j++;
    }
    return n;
  };

  while (i < n) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v') { i++; continue; }
    if (c === '-' && text[i + 1] === '-') {
      const j = text.indexOf('\n', i);
      i = j < 0 ? n : j;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (text[j] === '/' && text[j + 1] === '*') { depth++; j += 2; continue; }
        if (text[j] === '*' && text[j + 1] === '/') { depth--; j += 2; continue; }
        j++;
      }
      i = j;
      continue;
    }
    if (c === "'") {
      const escaped = backslashEscapes
        || (i > 0 && (text[i - 1] === 'e' || text[i - 1] === 'E') && !ID_PART.test(text[i - 2] || ' '));
      const end = skipQuoted("'", escaped);
      push('str', text.slice(i, end), i, end);
      i = end;
      continue;
    }
    if (c === '"' || c === '`') {
      const end = skipQuoted(c, false);
      push('ident', text.slice(i + 1, Math.max(end - 1, i + 1)), i, end, { quoted: true });
      i = end;
      continue;
    }
    if (c === '$') {
      const m = DOLLAR_RE.exec(text.slice(i, i + 80));
      if (!m) { i++; continue; }
      const tag = m[0];
      const top = bodyStack[bodyStack.length - 1];
      if (top && top.tag === tag) {
        bodyStack.pop();
        push('bodyclose', tag, i, i + tag.length);
        paren = top.savedParen;
        i += tag.length;
        continue;
      }
      const head = prevSig && prevSig.kind === 'ident' ? prevSig.v.toLowerCase() : '';
      const after = trimSqlLead(text.slice(i + tag.length, i + tag.length + 200));
      const isSqlBody = head === 'as' || head === 'do' || SQL_START_RE.test(after);
      if (!isSqlBody) {
        const close = text.indexOf(tag, i + tag.length);
        const end = close < 0 ? n : close + tag.length;
        push('str', text.slice(i, end), i, end);
        i = end;
        continue;
      }
      bodyStack.push({ tag, savedParen: paren });
      push('bodyopen', tag, i, i + tag.length);
      paren = 0;
      i += tag.length;
      continue;
    }
    if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_PART.test(text[j])) j++;
      push('ident', text.slice(i, j), i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.]/.test(text[j])) j++;
      push('num', text.slice(i, j), i, j);
      i = j;
      continue;
    }
    if (c === '(') { paren++; push('punct', c, i, i + 1); i++; continue; }
    if (c === ')') { paren = Math.max(paren - 1, 0); push('punct', c, i, i + 1); i++; continue; }
    if (c === ';') { push('punct', c, i, i + 1); stmt++; i++; continue; }
    const two = text.slice(i, i + 2);
    if (TWO_CHAR.has(two)) { push('punct', two, i, i + 2); i += 2; continue; }
    push('punct', c, i, i + 1);
    i++;
  }
  return { tokens: toks, statementCount: stmt + 1 };
}

// 把 token 流按语句下标分组，并给出每条语句的类型（ddl / dml / plpgsql / other）与前几个词。
export function describeStatements(tokens, statementCount) {
  const stmts = Array.from({ length: statementCount }, () => ({ first: null, last: null, heads: [], kind: 'other' }));
  for (const t of tokens) {
    const s = stmts[t.stmt];
    if (!s) continue;
    if (t.kind === 'bodyopen' || t.kind === 'bodyclose') continue;
    if (!s.first) s.first = t;
    s.last = t;
    if (t.kind === 'ident' && s.heads.length < 5) s.heads.push(t.v.toLowerCase());
  }
  for (const s of stmts) {
    const head = s.heads[0] || '';
    if (DDL_HEADS.has(head)) s.kind = 'ddl';
    else if (DML_HEADS.has(head)) s.kind = 'dml';
    else s.kind = s.first && s.first.body > 0 ? 'plpgsql' : 'other';
  }
  return stmts;
}
