// Java 词法：产出 token 流（跳过注释、字符串字面量单独成 token），每个 token 记录行列与偏移。
// 另产出「字符串字面量」列表，供 SQL 内嵌 / JSON Path 字面量检测使用。
import fs from 'node:fs';

const ID_START = /[A-Za-z_$]/;
const ID_PART = /[A-Za-z0-9_$]/;

export function readSource(p) {
  const buf = fs.readFileSync(p);
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = (bom ? buf.subarray(3) : buf).toString('utf8');
  return { text, bom };
}

// 行首偏移表：把偏移换成 1-based 行号。
export function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

export function lineOf(starts, offset) {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

export function lexJava(text) {
  const toks = [];
  const strings = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') { i++; continue; }
    if (c === '/' && text[i + 1] === '/') {
      const j = text.indexOf('\n', i);
      i = j < 0 ? n : j;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const j = text.indexOf('*/', i + 2);
      i = j < 0 ? n : j + 2;
      continue;
    }
    if (c === '"') {
      if (text.startsWith('"""', i)) {
        // 文本块：找未转义的结束 """
        let j = i + 3;
        while (j < n) {
          if (text[j] === '\\') { j += 2; continue; }
          if (text.startsWith('"""', j)) { j += 3; break; }
          j++;
        }
        const end = Math.min(j, n);
        const dec = decodeJavaString(text.slice(i + 3, end - 3), true);
        strings.push({ start: i, end, value: dec.value, map: dec.map, contentStart: i + 3, textBlock: true });
        toks.push({ k: 'str', v: '', start: i, end });
        i = end;
        continue;
      }
      let j = i + 1;
      while (j < n && text[j] !== '"') { if (text[j] === '\\') j++; j++; if (text[j - 1] === '\n') break; }
      const end = Math.min(j + 1, n);
      const dec = decodeJavaString(text.slice(i + 1, end - 1), false);
      strings.push({ start: i, end, value: dec.value, map: dec.map, contentStart: i + 1, textBlock: false });
      toks.push({ k: 'str', v: '', start: i, end });
      i = end;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < n && text[j] !== "'") { if (text[j] === '\\') j++; j++; }
      const end = Math.min(j + 1, n);
      toks.push({ k: 'char', v: text.slice(i, end), start: i, end });
      i = end;
      continue;
    }
    if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_PART.test(text[j])) j++;
      toks.push({ k: 'id', v: text.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(text[j])) j++;
      toks.push({ k: 'num', v: text.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    toks.push({ k: 'p', v: c, start: i, end: i + 1 });
    i++;
  }
  return { toks, strings };
}

// 解码 Java 字符串转义（够用即可：\n \t \\ \" \' \uXXXX）。同时返回 map[i] = 解码后第 i 个字符在原文中的偏移。
export function decodeJavaString(s, textBlock) {
  let out = '';
  const map = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      const nx = s[i + 1];
      const start = i;
      i += 2;
      switch (nx) {
        case 'n': out += '\n'; break;
        case 't': out += '\t'; break;
        case 'r': out += '\r'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case '"': out += '"'; break;
        case '\'': out += '\''; break;
        case '\\': out += '\\'; break;
        case 's': out += ' '; break;
        case 'u': {
          const hex = s.slice(i, i + 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; } else out += 'u';
          break;
        }
        default: out += nx;
      }
      map.push(start);
      continue;
    }
    out += ch;
    map.push(i);
    i++;
  }
  const value = textBlock ? out.replace(/\r\n/g, '\n') : out;
  if (textBlock && value !== out) {
    // CRLF 归一后长度变化：重算映射
    const m2 = [];
    let oi = 0;
    for (let k = 0; k < out.length; k++) {
      if (out[k] === '\r' && out[k + 1] === '\n') continue;
      m2.push(map[k]);
    }
    return { value, map: m2 };
  }
  return { value: out, map };
}
