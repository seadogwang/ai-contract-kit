// Mapper XML 预处理：等长抹掉标签 / 注释 / 实体（行号与列偏移不变），块级标签处换成分号以便分句；
// 同时抽出 <if>/<when>/<unless> 的 test 属性，解析其中的字面量比较（OGNL）。
const BLOCK_KINDS = new Set(['select', 'insert', 'update', 'delete', 'sql']);
const TEST_TAGS = new Set(['if', 'when', 'unless', 'bind']);
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", '#x27': "'", '#39': "'" };

export function decodeEntities(s) {
  return s.replace(/&(lt|gt|amp|quot|apos|#x27|#39);/g, (m, ent) => ENTITIES[ent] ?? m);
}

export function prepareXml(text) {
  const blocks = [];
  const stack = [];
  const tests = [];
  const out = text.split('');
  const n = text.length;
  const blank = (from, to, lead) => {
    for (let i = from; i < to; i++) out[i] = text[i] === '\n' ? '\n' : ' ';
    if (lead) out[from] = lead;
  };
  let i = 0;
  while (i < n) {
    if (text[i] !== '<') { i++; continue; }
    if (text.startsWith('<!--', i)) { const j = text.indexOf('-->', i + 4); const end = j < 0 ? n : j + 3; blank(i, end); i = end; continue; }
    if (text.startsWith('<![CDATA[', i)) {
      blank(i, i + 9);
      const j = text.indexOf(']]>', i + 9);
      if (j < 0) break;
      blank(j, j + 3);
      i = j + 3;
      continue;
    }
    if (text.startsWith('<?', i)) { const j = text.indexOf('?>', i + 2); const end = j < 0 ? n : j + 2; blank(i, end); i = end; continue; }
    if (text.startsWith('<!', i)) { const j = text.indexOf('>', i + 2); const end = j < 0 ? n : j + 1; blank(i, end); i = end; continue; }
    const m = /^<\/?([A-Za-z_][\w.:-]*)/.exec(text.slice(i, i + 80));
    if (!m) { i++; continue; }
    // 标签结束符：属性引号里的 > 不算
    let j = i + m[0].length;
    let quote = '';
    for (; j < n; j++) {
      const d = text[j];
      if (quote) { if (d === quote) quote = ''; }
      else if (d === '"' || d === "'") quote = d;
      else if (d === '>') break;
    }
    const end = Math.min(j + 1, n);
    const raw = text.slice(i, end);
    const name = m[1].toLowerCase();
    const closing = m[0].startsWith('</');
    const line = countLines(text, i);
    if (BLOCK_KINDS.has(name)) {
      if (!closing) {
        const idm = /\bid\s*=\s*["']([^"']*)["']/.exec(raw);
        const b = { kind: name, id: idm ? idm[1] : '', start: end, end: n, line };
        blocks.push(b);
        stack.push(b);
      } else {
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s].kind === name) { stack[s].end = i; stack.splice(s, 1); break; }
        }
      }
      blank(i, end, ';');
    } else {
      if (!closing && TEST_TAGS.has(name)) {
        const tm = /\btest\s*=\s*(["'])([\s\S]*?)\1/.exec(raw);
        if (tm) tests.push({ tag: name, expr: decodeEntities(tm[2]), line });
      }
      blank(i, end);
    }
    i = end;
  }
  let s = out.join('');
  s = s.replace(/&(lt|gt|amp|quot|apos|#x27|#39);/g, (m, ent) => (ENTITIES[ent] ?? '&').padEnd(m.length));
  return { text: s, blocks, tests };
}

function countLines(text, off) { let c = 1; for (let i = 0; i < off; i++) if (text.charCodeAt(i) === 10) c++; return c; }

// OGNL test 表达式里的字面量比较：a == 'x' / 'x' == a / a != 'x' / a.equals('x') / 'x'.equals(a) / a.contains('x') / a == 1
const OPS = new Set(['==', '!=', 'eq', 'ne', 'eq_', 'neq']);
export function parseOgnl(expr) {
  const out = [];
  const push = (left, op, value, isStr, form) => {
    if (!value) return;
    out.push({ left: (left || '').replace(/\(\)$/, ''), op: op === '!=' || op === 'ne' || op === 'neq' ? '!=' : '==', value, isStr, form });
  };
  const re1 = /([A-Za-z_][\w.]*(?:\(\))?)\s*(==|!=|eq|ne|neq)\s*(?:'([^']*)'|"([^"]*)")/g;
  let m;
  while ((m = re1.exec(expr))) push(m[1], m[2], m[3] !== undefined ? m[3] : m[4], true, 'cmp');
  const re2 = /(?:'([^']*)'|"([^"]*)")\s*(==|!=)\s*([A-Za-z_][\w.]*(?:\(\))?)/g;
  while ((m = re2.exec(expr))) push(m[4], m[3], m[1] !== undefined ? m[1] : m[2], true, 'cmp-rev');
  const re3 = /([A-Za-z_][\w.]*(?:\(\))?)\s*(==|!=)\s*(-?\d+)/g;
  while ((m = re3.exec(expr))) push(m[1], m[2], m[3], false, 'cmp-num');
  const re4 = /(!?)\s*([A-Za-z_][\w.]*(?:\(\))?)\s*\.(equals|equalsIgnoreCase|contains|startsWith|endsWith)\s*\(\s*(?:'([^']*)'|"([^"]*)")\s*\)/g;
  while ((m = re4.exec(expr))) push(m[2], m[1] ? '!=' : '==', m[5] !== undefined ? m[5] : m[6], true, `.${m[3]}`);
  const re5 = /(?:'([^']*)'|"([^"]*)")\s*\.(equals|equalsIgnoreCase)\s*\(\s*([A-Za-z_][\w.]*(?:\(\))?)\s*\)/g;
  while ((m = re5.exec(expr))) push(m[4], '==', m[1] !== undefined ? m[1] : m[2], true, 'literal.equals');
  return out;
}
