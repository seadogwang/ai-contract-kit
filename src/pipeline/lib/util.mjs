// 通用小工具：遍历、读写、路径归一。
import fs from 'node:fs';
import path from 'node:path';
import { SKIP_DIRS } from '../config.mjs';

export const toPosix = (p) => p.replace(/\\/g, '/');

// 列出 dir 下所有文件（绝对路径，排序），跳过构建产物目录
export function walk(dir, skipDirs = SKIP_DIRS) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!skipDirs.includes(e.name)) stack.push(p); }
      else if (e.isFile()) out.push(p);
    }
  }
  return out.sort();
}

export function readText(p) {
  const buf = fs.readFileSync(p);
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  return (bom ? buf.subarray(3) : buf).toString('utf8');
}

export function exists(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }
export function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

export function writeText(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}

export function writeJson(p, data) {
  writeText(p, `${JSON.stringify(data, null, 1)}\n`);
}

export function readJson(p) {
  try { return JSON.parse(readText(p)); } catch { return null; }
}

// 把任意值压成一个 markdown 表格单元：去换行、转义未转义的竖线（幂等，不重复加反斜杠）
export function cell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v).replace(/\r/g, '').replace(/\n+/g, ' ').trim();
  return s.replace(/(?<!\\)\|/g, '\\|');
}

export function code(v) {
  const s = cell(v);
  return s ? `\`${s.replace(/`/g, "'")}\`` : '';
}

// markdown 表格：headers 数组 + rows（每个 row 是与 headers 等长的数组）
export function table(headers, rows) {
  const line = (cells) => `| ${cells.map(cell).join(' | ')} |`;
  const out = [line(headers), `| ${headers.map(() => '---').join(' | ')} |`];
  for (const r of rows) out.push(line(r));
  return out.join('\n');
}

export function uniq(arr) { return [...new Set(arr)]; }

export function groupBy(arr, keyFn) {
  const m = new Map();
  for (const x of arr) {
    const k = keyFn(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

// 1-based 行号
export function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

export function lineOf(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}
