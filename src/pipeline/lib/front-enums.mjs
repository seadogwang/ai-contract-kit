// 前端枚举与常量提取：支持单仓与 monorepo（TS enum / as const / 联合类型）。
import fs from 'node:fs';
import path from 'node:path';
import { walk, readText, lineStarts, lineOf, toPosix } from './util.mjs';

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|__mocks__|e2e|mocks|fixtures)\/|\.(?:test|spec|d|old)\.[tj]sx?$/;

// 保留换行、抹掉注释，保证行号映射不变
function stripComments(text) {
  let out = '';
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      out += c;
      i++;
      while (i < n && text[i] !== q) {
        if (text[i] === '\\' && i + 1 < n) { out += text[i] + text[i + 1]; i += 2; continue; }
        out += text[i++];
      }
      if (i < n) out += text[i++];
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) { out += text[i] === '\n' ? '\n' : ' '; i++; }
      if (i < n) { out += '  '; i += 2; }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function matchBracket(text, openIdx) {
  const open = text[openIdx];
  const close = open === '[' ? ']' : open === '{' ? '}' : ')';
  let depth = 0;
  let q = '';
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '\\') { i++; continue; } if (ch === q) q = ''; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function extractStrings(body) {
  const vals = [];
  for (const m of body.matchAll(/['"]([^'"\\]{1,80})['"]/g)) vals.push(m[1]);
  return vals;
}

function extractObjectKeysAndValues(body) {
  const pairs = [];
  for (const m of body.matchAll(/(?:^|[,{\n])\s*(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))\s*:\s*['"]([^'"\\]{0,80})['"]/g)) {
    pairs.push([m[1] || m[2], m[3]]);
  }
  return pairs;
}

export function extractFrontConstants(frontRoots) {
  const tsEnums = [];
  const asConsts = [];
  const unionTypes = [];

  for (const [repo, root] of Object.entries(frontRoots)) {
    // 兼容单仓 src/ 与 monorepo 的 packages/*/src/
    const scanDirs = [];
    const rootSrc = path.join(root, 'src');
    if (fs.existsSync(rootSrc)) scanDirs.push(rootSrc);
    const pkgsDir = path.join(root, 'packages');
    if (fs.existsSync(pkgsDir)) {
      for (const ent of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const ps = path.join(pkgsDir, ent.name, 'src');
        if (fs.existsSync(ps)) scanDirs.push(ps);
      }
    }
    const files = scanDirs.flatMap((d) => {
      try { return walk(d).filter((f) => /\.[tj]sx?$/.test(f)); } catch { return []; }
    });
    for (const abs of files) {
      const rel = toPosix(path.relative(root, abs));
      if (TEST_PATH_RE.test(rel)) continue;
      const raw = readText(abs);
      if (!/\b(enum|as\s+const|export\s+type)\b/.test(raw)) continue;
      const text = stripComments(raw);
      const starts = lineStarts(text);

      // 1) TypeScript enum
      for (const m of text.matchAll(/\b(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_]\w*)\s*\{/g)) {
        const open = m.index + m[0].length - 1;
        const close = matchBracket(text, open);
        if (close < 0) continue;
        const body = text.slice(open + 1, close);
        const members = [];
        for (const line of body.split(',')) {
          const t = line.trim();
          if (!t) continue;
          const mm = /^([A-Za-z_]\w*)(?:\s*=\s*(?:['"]([^'"]*)['"]|(-?\d+)))?/.exec(t);
          if (mm) members.push({ name: mm[1], wire: mm[2] ?? mm[3] ?? mm[1] });
        }
        if (members.length) {
          tsEnums.push({ repo, file: rel, name: m[1], line: lineOf(starts, m.index), members });
        }
      }

      // 2) const X = [...] as const / { ... } as const
      for (const m of text.matchAll(/\b(?:export\s+)?const\s+([A-Za-z_]\w*)(?:\s*:[^=]+)?\s*=\s*([[{])/g)) {
        const open = m.index + m[0].length - 1;
        const close = matchBracket(text, open);
        if (close < 0) continue;
        const after = text.slice(close + 1, close + 24);
        if (!/^\s*as\s+const\b/.test(after)) continue;
        const body = text.slice(open + 1, close);
        const line = lineOf(starts, m.index);
        if (m[2] === '[') {
          const vals = extractStrings(body);
          if (vals.length) asConsts.push({ repo, file: rel, name: m[1], kind: 'array', line, values: [...new Set(vals)] });
        } else {
          const pairs = extractObjectKeysAndValues(body);
          if (pairs.length) {
            asConsts.push({
              repo, file: rel, name: m[1], kind: 'object', line,
              values: [...new Set(pairs.map((p) => p[1]).filter(Boolean))],
              keys: pairs.map((p) => p[0]),
              pairs,
            });
          }
        }
      }

      // 3) 仅在 types/ 与 constants/ 目录下抽纯字符串字面量联合类型（export type Foo = 'a' | 'b'）
      if (/(?:^|\/)(?:types|constants)\//.test(rel)) {
        for (const m of text.matchAll(/\bexport\s+type\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g)) {
          const rhs = m[2].trim();
          if (!/^\|?\s*['"][^'"]+['"](?:\s*\|\s*['"][^'"]+['"])+\s*$/.test(rhs)) continue;
          const vals = extractStrings(rhs);
          if (vals.length >= 2) {
            unionTypes.push({ repo, file: rel, name: m[1], line: lineOf(starts, m.index), values: [...new Set(vals)] });
          }
        }
      }
    }
  }
  return { tsEnums, asConsts, unionTypes };
}
