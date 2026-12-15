// Java 源码索引：枚举、static final 字符串常量、闭集（Set.of / List.of / Map.of）与行内闭集。
// Scan each repository's src/main/java; an optional configured contract module is scanned as well.
import path from 'node:path';
import { walk, readText, lineStarts, lineOf, toPosix } from './util.mjs';
import { lexJava } from './java-lex.mjs';

const P = (t) => t && t.k === 'p';
const ID = (t) => t && t.k === 'id';
const FACTORY = new Set(['of', 'copyOf', 'ofEntries', 'asList', 'unmodifiableSet', 'unmodifiableList', 'unmodifiableMap']);

function matchClose(toks, open) {
  const pair = { '(': ')', '[': ']', '{': '}' };
  let depth = 0;
  for (let j = open; j < toks.length; j++) {
    if (!P(toks[j])) continue;
    if (toks[j].v === toks[open].v) depth++;
    else if (toks[j].v === pair[toks[open].v]) { depth--; if (depth === 0) return j; }
  }
  return -1;
}

function parseEnums(text, toks, byStart, starts, repo, rel) {
  const out = [];
  const valueOf = (tok) => byStart.get(tok.start)?.value ?? null;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!ID(t) || t.v !== 'enum') continue;
    const nx = toks[i + 1];
    if (!ID(nx) || ['class', 'interface', 'enum'].includes(nx.v)) continue;
    if (P(toks[i - 1]) && toks[i - 1].v === '.') continue;
    let bodyIdx = -1;
    for (let j = i + 1; j < toks.length; j++) {
      if (P(toks[j]) && toks[j].v === '{') { bodyIdx = j; break; }
      if (P(toks[j]) && (toks[j].v === ';' || toks[j].v === '}')) break;
    }
    if (bodyIdx < 0) continue;
    const endIdx = matchClose(toks, bodyIdx);
    if (endIdx < 0) continue;
    let constEnd = endIdx;
    for (let j = bodyIdx + 1; j < endIdx; j++) if (P(toks[j]) && toks[j].v === ';') { constEnd = j; break; }
    const constants = [];
    let j = bodyIdx + 1;
    while (j < constEnd) {
      // 跳过注解 @Foo(...)
      if (P(toks[j]) && toks[j].v === '@') {
        j += 2;
        if (P(toks[j]) && toks[j].v === '(') { const c = matchClose(toks, j); j = c > 0 ? c + 1 : j + 1; }
        continue;
      }
      const tk = toks[j];
      if (!ID(tk) || ['public', 'private', 'static', 'final'].includes(tk.v)) { j++; continue; }
      let wire = null;
      let k = j + 1;
      if (P(toks[j + 1]) && toks[j + 1].v === '(') {
        const close = matchClose(toks, j + 1);
        if (close > 0) {
          for (let q = j + 2; q < close; q++) if (toks[q].k === 'str') { wire = valueOf(toks[q]); break; }
          k = close + 1;
        }
      }
      if (P(toks[k]) && toks[k].v === '{') {
        const close = matchClose(toks, k);
        if (close > 0) k = close + 1;
      }
      constants.push({ name: tk.v, wire, line: lineOf(starts, tk.start) });
      j = k;
      if (P(toks[j]) && toks[j].v === ',') j++;
    }
    const bodyText = text.slice(toks[constEnd]?.start ?? 0, toks[endIdx]?.end ?? 0);
    const lowerWire = !constants.some((c) => c.wire !== null) && /\bname\(\)\s*\.toLowerCase\s*\(/.test(bodyText);
    const hasCtorArg = constants.some((c) => c.wire !== null);
    for (const c of constants) {
      if (c.wire === null) c.wire = lowerWire ? c.name.toLowerCase() : c.name;
      c.implicit = !hasCtorArg && !lowerWire;
    }
    out.push({ repo, file: rel, name: nx.v, line: lineOf(starts, t.start), constants, hasCtorArg, lowerWire, range: [bodyIdx + 1, constEnd] });
  }
  return out;
}

function statementSpans(toks) {
  const spans = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!P(t)) continue;
    if (t.v === '(' || t.v === '[') depth++;
    else if (t.v === ')' || t.v === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (t.v === ';' || t.v === '{' || t.v === '}')) {
      if (i > start) spans.push([start, i]);
      start = i + 1;
    }
  }
  if (start < toks.length) spans.push([start, toks.length]);
  return spans;
}

function splitArgs(args) {
  const items = [];
  let depth = 0;
  let cur = [];
  for (const t of args) {
    if (P(t) && (t.v === '(' || t.v === '[' || t.v === '{')) depth++;
    else if (P(t) && (t.v === ')' || t.v === ']' || t.v === '}')) depth = Math.max(0, depth - 1);
    if (depth === 0 && P(t) && t.v === ',') { if (cur.length) items.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length) items.push(cur);
  return items;
}

function evalRhs(toks, a, b, byStart, starts) {
  const valueOf = (tok) => byStart.get(tok.start)?.value ?? null;
  const rhs = toks.slice(a, b);
  if (!rhs.length) return null;

  // 1) 纯字符串或字符串拼接
  if (rhs.some((t) => t.k === 'str')) {
    let onlyConcat = true;
    let depth = 0;
    for (const t of rhs) {
      if (P(t) && (t.v === '(' || t.v === '[')) depth++;
      else if (P(t) && (t.v === ')' || t.v === ']')) depth--;
      else if (depth > 0) continue;
      else if (t.k === 'str' || (P(t) && t.v === '+')) continue;
      else { onlyConcat = false; break; }
    }
    if (onlyConcat) {
      let value = '';
      for (const t of rhs) if (t.k === 'str') value += valueOf(t) ?? '';
      return { kind: 'string', value, values: value !== '' ? [value] : [] };
    }
  }

  // 2) 集合工厂：Set.of / List.of / Arrays.asList / Map.of / Map.ofEntries
  const factoryIdx = rhs.findIndex((t, idx) => ID(t) && FACTORY.has(t.v) && P(rhs[idx + 1]) && rhs[idx + 1].v === '(');
  if (factoryIdx < 0) return null;
  const open = factoryIdx + 1;
  const close = matchClose(rhs, open);
  if (close < 0) return null;
  const owner = factoryIdx >= 2 && P(rhs[factoryIdx - 1]) && rhs[factoryIdx - 1].v === '.' ? (rhs[factoryIdx - 2]?.v || '') : '';
  const name = rhs[factoryIdx].v;
  const args = rhs.slice(open + 1, close);
  const items = splitArgs(args);

  const itemText = (it) => {
    if (it.length === 1 && it[0].k === 'str') return { lit: true, v: valueOf(it[0]) ?? '' };
    if (it.length === 1 && ID(it[0])) return { ref: true, v: it[0].v };
    return { expr: true, v: it.map((t) => (t.k === 'str' ? `"${valueOf(t) ?? ''}"` : t.v)).join('') };
  };

  if (name === 'ofEntries') {
    const pairs = [];
    const refs = [];
    for (const it of items) {
      const eIdx = it.findIndex((t, idx) => ID(t) && t.v === 'entry' && P(it[idx + 1]) && it[idx + 1].v === '(');
      if (eIdx < 0) continue;
      const ec = matchClose(it, eIdx + 1);
      if (ec < 0) continue;
      const kv = splitArgs(it.slice(eIdx + 2, ec));
      if (kv.length >= 2) {
        const k = itemText(kv[0]);
        const v = itemText(kv[1]);
        if (k.lit && v.lit) pairs.push([k.v, v.v]);
        else { pairs.push([k.v, v.v]); if (k.ref) refs.push(k.v); if (v.ref) refs.push(v.v); }
      }
    }
    return { kind: 'map', factory: `${owner}.${name}`, values: pairs.map((p) => p[0]), pairs, refs, line: lineOf(starts, rhs[factoryIdx].start) };
  }

  if (owner === 'Map' || /Map$/.test(owner)) {
    const pairs = [];
    const refs = [];
    for (let i = 0; i + 1 < items.length; i += 2) {
      const k = itemText(items[i]);
      const v = itemText(items[i + 1]);
      pairs.push([k.v, v.v]);
      if (k.ref) refs.push(k.v);
      if (v.ref) refs.push(v.v);
    }
    return { kind: 'map', factory: `${owner}.${name}`, values: pairs.map((p) => p[0]), pairs, refs, line: lineOf(starts, rhs[factoryIdx].start) };
  }

  const values = [];
  const refs = [];
  for (const it of items) {
    const p = itemText(it);
    if (p.lit) values.push(p.v);
    else if (p.ref) refs.push(p.v);
  }
  return { kind: 'set', factory: `${owner}.${name}`, values, refs, line: lineOf(starts, rhs[factoryIdx].start) };
}

function parseConstants(toks, byStart, starts, repo, rel, fileEnums) {
  const strConsts = [];
  const sets = [];
  const localConstVal = new Map();
  // 把同文件枚举常量也放入本地查找表，供 List.of(BLACKLISTED, INACTIVE, ...) 展开 wire 值
  for (const e of fileEnums || []) {
    for (const c of e.constants) localConstVal.set(c.name, c.wire);
  }
  for (const [s, e] of statementSpans(toks)) {
    const eq = toks.findIndex((t, i) => i >= s && i < e && P(t) && t.v === '=' && !(P(toks[i + 1]) && toks[i + 1].v === '='));
    if (eq < 0) continue;
    let isStatic = false;
    let isFinal = false;
    let hasParen = false;
    for (let i = s; i < eq; i++) {
      if (ID(toks[i]) && toks[i].v === 'static') isStatic = true;
      if (ID(toks[i]) && toks[i].v === 'final') isFinal = true;
      if (P(toks[i]) && toks[i].v === '(') { hasParen = true; break; }
    }
    if (!isStatic || !isFinal || hasParen) continue;
    const nameTok = [...toks.slice(s, eq)].reverse().find(ID);
    if (!nameTok) continue;
    const rhs = evalRhs(toks, eq + 1, e, byStart, starts);
    if (!rhs) continue;
    const base = { repo, file: rel, name: nameTok.v, line: lineOf(starts, nameTok.start), ...rhs };
    if (rhs.kind === 'string') {
      strConsts.push(base);
      localConstVal.set(nameTok.v, rhs.value);
    } else if (rhs.values.length || rhs.refs?.length) {
      sets.push(base);
    }
  }
  // 用同文件内 static final String 常量展开 Set.of(CONST_A, CONST_B)
  for (const set of sets) {
    if (!set.refs?.length) continue;
    for (const r of set.refs) {
      if (localConstVal.has(r) && !set.values.includes(localConstVal.get(r))) set.values.push(localConstVal.get(r));
    }
  }
  return { strConsts, sets };
}

function parseInlineSets(toks, byStart, starts, repo, rel, enumSpans, namedLines) {
  const out = [];
  const inEnum = (idx) => enumSpans.some(([a, b]) => idx >= a && idx <= b);
  for (let i = 0; i + 1 < toks.length; i++) {
    const t = toks[i];
    if (!ID(t) || !FACTORY.has(t.v) || !P(toks[i + 1]) || toks[i + 1].v !== '(') continue;
    const owner = i >= 2 && P(toks[i - 1]) && toks[i - 1].v === '.' ? (toks[i - 2]?.v || '') : '';
    if (!/^(Set|List|Map|Arrays|Collections)$/.test(owner)) continue;
    if (inEnum(i)) continue;
    const line = lineOf(starts, t.start);
    if (namedLines.has(line)) continue;
    const close = matchClose(toks, i + 1);
    if (close < 0) continue;
    const rhs = evalRhs(toks, Math.max(0, i - 2), close + 1, byStart, starts);
    if (!rhs || !rhs.values?.length) continue;
    out.push({ repo, file: rel, owner: `${owner}.${t.v}`, line, ...rhs });
  }
  return out;
}

export function indexJavaSources(roots, options = {}) {
  const enums = [];
  const constants = [];
  const closedSets = [];
  const inlineSets = [];
  let files = 0;
  for (const [repo, root] of Object.entries(roots)) {
    const mainDir = path.join(root, 'src', 'main', 'java');
    const contractModule = repo === options.contractRepo ? options.contractModule : null;
    const contractDir = contractModule ? path.join(root, contractModule, 'src', 'main', 'java') : null;
    let list = [];
    try { list = walk(mainDir).filter((f) => f.endsWith('.java')); } catch { list = []; }
    let contractList = [];
    if (contractDir) {
      try { contractList = walk(contractDir).filter((f) => f.endsWith('.java')); } catch { contractList = []; }
    }
    for (const abs of [...contractList, ...list]) {
      const isContract = contractList.includes(abs);
      const label = isContract ? (options.contractLabel || contractModule || 'contract') : repo;
      const rel = toPosix(path.relative(root, abs));
      files++;
      const text = readText(abs);
      if (!/\b(enum|static\s+final|\.of\(|copyOf\(|ofEntries\(|asList\()/.test(text)) continue;
      const starts = lineStarts(text);
      const { toks, strings } = lexJava(text);
      const byStart = new Map(strings.map((s) => [s.start, s]));
      const fileEnums = parseEnums(text, toks, byStart, starts, label, rel);
      enums.push(...fileEnums);
      const { strConsts, sets } = parseConstants(toks, byStart, starts, label, rel, fileEnums);
      constants.push(...strConsts);
      closedSets.push(...sets);
      const namedLines = new Set(sets.map((x) => x.line));
      inlineSets.push(...parseInlineSets(toks, byStart, starts, label, rel, fileEnums.map((e) => e.range), namedLines));
    }
  }
  return { enums, constants, closedSets, inlineSets, files };
}
