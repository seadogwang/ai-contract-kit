// 硬编码字面量扫描：覆盖两类——
//   A) 命中已有契约/单仓枚举、常量、CHECK 值域的字面量（标记「已有常量可替换」）；
//   B) 形如 String code = "0001" / setStatus("...") / map.put("eventType", "...") / case "X": 的硬编码定义（含纯数字编码串）。
// 跳过枚举与 static final 自身定义、注解、日志、异常消息以及 map.get("key") 这类纯字段键位。
import path from 'node:path';
import { walk, readText, lineStarts, lineOf, toPosix, uniq } from './util.mjs';
import { lexJava } from './java-lex.mjs';
import { scanSql } from './sqlscan.mjs';
import { prepareXml, parseOgnl } from './xmlprep.mjs';

const SQL_ROLES = new Set(['compare', 'in-list', 'not-in-list', 'case-then', 'case-else', 'insert-value', 'default', 'cond-const']);
const SQL_HEAD_RE = /^\s*(select|insert|update|delete|with|merge)\b/i;
const CMP_METHODS = new Set(['equals', 'equalsIgnoreCase', 'contentEquals']);
const LOG_OWNERS = new Set(['log', 'logger', 'LOG', 'LOGGER']);
const KEY_ONLY_METHODS = new Set(['get', 'containsKey', 'remove', 'path', 'has', 'hasNonNull', 'getProperty', 'getHeader', 'getParameter', 'getAttribute', 'setAttribute', 'addAttribute']);
const CODE_VAR_RE = /(?:^|_)(?:code|status|type|kind|state|mode|channel|event|action|reason|category|scope|source|level|algorithm|currency|locale|direction|priority|op|operator)$|(?:Code|Status|Type|Kind|State|Mode|Channel|Event|Action|Reason|Category|Scope|Source|Level|Algorithm|Currency|Locale|Direction)$/;
const CODE_VAL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const PURE_ENGLISH_WORD_NOISE = new Set(['true', 'false', 'null', 'none', 'all', 'default', 'unknown', 'other', 'system', 'id', 'name', 'value', 'key', 'data', 'list', 'map', 'set', 'item', 'items', 'count', 'total', 'page', 'size', 'limit', 'offset', 'asc', 'desc', 'utf8', 'utf-8', 'http', 'https', 'json', 'text', 'string', 'number', 'boolean', 'object', 'array', 'date', 'time', 'public', 'private', 'internal', 'external', 'local', 'global', 'root', 'main', 'index', 'start', 'end', 'from', 'to', 'in', 'out', 'on', 'off', 'yes', 'no', 'ok', 'error', 'warn', 'info', 'debug', 'application', 'user', 'type', 'status', 'code', 'kind', 'mode', 'source', 'reason', 'action', 'state', 'field', 'order', 'member', 'event', 'rule', 'group', 'tier', 'point', 'coupon', 'store', 'channel', 'batch', 'task', 'day', 'month', 'year', 'week', 'once', 'daily', 'weekly', 'monthly', 'yearly']);
const stripSchema = (t) => String(t || '').toLowerCase().replace(/^public\./, '');

export const isCodeLike = (v) => typeof v === 'string' && CODE_VAL_RE.test(v) && !PURE_ENGLISH_WORD_NOISE.has(v.toLowerCase()) && !/^\d+(\.\d+)?$/.test(v);

export function buildCodeIndex({ enums, constants, closedSets, checkDomains }, options = {}) {
  const exact = new Map();
  const lower = new Map();
  const contractLabel = options.contractLabel || null;
  const add = (value, meta) => {
    if (!isCodeLike(value)) return;
    if (!exact.has(value)) exact.set(value, []);
    exact.get(value).push(meta);
    const l = value.toLowerCase();
    if (!lower.has(l)) lower.set(l, new Set());
    lower.get(l).add(value);
  };
  for (const e of enums) {
    for (const c of e.constants) {
      add(c.wire, { kind: 'enum', repo: e.repo, type: e.name, member: c.name, isContract: !!contractLabel && e.repo === contractLabel, file: e.file, line: c.line });
    }
  }
  for (const c of constants) {
    add(c.value, { kind: 'constant', repo: c.repo, type: path.basename(c.file, '.java'), member: c.name, isContract: !!contractLabel && c.repo === contractLabel, file: c.file, line: c.line });
  }
  for (const s of closedSets) {
    for (const v of s.values || []) {
      add(v, { kind: 'set', repo: s.repo, type: path.basename(s.file, '.java'), member: s.name, isContract: !!contractLabel && s.repo === contractLabel, file: s.file, line: s.line });
    }
  }
  for (const d of checkDomains || []) {
    for (const v of d.allow) {
      add(v, { kind: 'check', repo: 'db-check', type: 'CHECK', member: `${d.table}.${d.column}`, isContract: false, file: d.constraints[0]?.s || '', line: 0 });
    }
  }
  return { exact, lower };
}

function bestSuggestion(defs) {
  if (!defs || !defs.length) return '';
  const ranked = [...defs].sort((a, b) => (b.isContract - a.isContract) || ((a.kind === 'enum' ? 0 : a.kind === 'constant' ? 1 : 2) - (b.kind === 'enum' ? 0 : b.kind === 'constant' ? 1 : 2)));
  const top = ranked[0];
  return top.kind === 'check' ? `CHECK(${top.member})` : `${top.repo}:${top.type}.${top.member}`;
}

const looksSql = (v) => SQL_HEAD_RE.test(v) && (v.match(/\b(select|insert|update|delete|from|where|join|set|values|order|group)\b/gi) || []).length >= 3;

function findOpen(toks, i) {
  let depth = 0;
  for (let j = i - 1; j >= 0; j--) {
    if (toks[j].k !== 'p') continue;
    if (toks[j].v === ')') depth++;
    else if (toks[j].v === '(') { if (depth === 0) return j; depth--; }
  }
  return -1;
}

function callHead(toks, open) {
  const name = toks[open - 1]?.k === 'id' ? toks[open - 1].v : '';
  let owner = '';
  if (toks[open - 2]?.k === 'p' && toks[open - 2].v === '.' && toks[open - 3]?.k === 'id') owner = toks[open - 3].v;
  const isNew = toks[open - 2]?.k === 'id' && toks[open - 2].v === 'new';
  return { name, owner, isNew };
}

// 跳过注解括号内、enum 常量体、static final 常量声明体
function skipMask(toks) {
  const mask = new Uint8Array(toks.length);
  for (let i = 0; i < toks.length; i++) {
    // 1) @Annotation(...)
    if (toks[i].k === 'p' && toks[i].v === '@') {
      let j = i + 1;
      while (toks[j]?.k === 'id' || (toks[j]?.k === 'p' && toks[j].v === '.')) j++;
      if (toks[j]?.k === 'p' && toks[j].v === '(') {
        let d = 0;
        for (let q = j; q < toks.length; q++) {
          mask[q] = 1;
          if (toks[q].k === 'p' && toks[q].v === '(') d++;
          else if (toks[q].k === 'p' && toks[q].v === ')') { d--; if (d === 0) break; }
        }
      }
    }
    // 2) enum Foo { A("x"), B("y"); ... } 的常量段
    if (toks[i].k === 'id' && toks[i].v === 'enum' && toks[i + 1]?.k === 'id') {
      let b = -1;
      for (let j = i + 2; j < toks.length; j++) {
        if (toks[j].k === 'p' && toks[j].v === '{') { b = j; break; }
        if (toks[j].k === 'p' && (toks[j].v === ';' || toks[j].v === '}')) break;
      }
      if (b >= 0) {
        let d = 0;
        for (let q = b; q < toks.length; q++) {
          if (toks[q].k === 'p' && toks[q].v === '{') d++;
          else if (toks[q].k === 'p' && toks[q].v === '}') { d--; if (d === 0) break; }
          else if (d === 1 && toks[q].k === 'p' && toks[q].v === ';') break;
          mask[q] = 1;
        }
      }
    }
  }
  return mask;
}

function isStaticFinalDecl(toks, i) {
  let depth = 0;
  let sawEq = false;
  const words = new Set();
  for (let j = i - 1; j >= 0; j--) {
    const t = toks[j];
    if (t.k !== 'p') { if (sawEq) words.add(t.v); continue; }
    if (t.v === ')' || t.v === ']') { depth++; continue; }
    if (t.v === '(' || t.v === '[') { depth = Math.max(0, depth - 1); continue; }
    if (depth > 0) continue;
    if (t.v === ';' || t.v === '{' || t.v === '}') break;
    if (t.v === '=') sawEq = true;
  }
  return sawEq && words.has('static') && words.has('final');
}

function classifyJavaLiteral(toks, i, byStart) {
  const prev = toks[i - 1];
  const next = toks[i + 1];
  // "active".equals(x) / "active".equalsIgnoreCase(x)
  if (next?.k === 'p' && next.v === '.' && toks[i + 2]?.k === 'id' && CMP_METHODS.has(toks[i + 2].v)) {
    return { ctx: 'compare', target: `"…".${toks[i + 2].v}(…)`, codeContext: true };
  }
  // case "ACTIVE": / case "ACTIVE" ->
  if (prev?.k === 'id' && prev.v === 'case') {
    return { ctx: 'switch-case', target: 'case "…"', codeContext: true };
  }
  // String code = "0001" / this.status = "active"
  if (prev?.k === 'p' && prev.v === '=') {
    const varName = toks[i - 2]?.k === 'id' ? toks[i - 2].v : '';
    return { ctx: 'assign', target: varName || '=', codeContext: CODE_VAR_RE.test(varName), varName };
  }
  // return "ACTIVE"
  if (prev?.k === 'id' && prev.v === 'return') {
    return { ctx: 'return', target: 'return', codeContext: false };
  }
  // 函数参数：区分日志/异常/字段键 vs 比较/Map值/setter
  const open = findOpen(toks, i);
  if (open >= 0) {
    const { name, owner, isNew } = callHead(toks, open);
    if (LOG_OWNERS.has(owner) || /^(info|warn|error|debug|trace|format|printf)$/.test(name)) return { skip: true };
    if (isNew && /Exception|Error$/.test(name)) return { skip: true };
    if (CMP_METHODS.has(name)) {
      return { ctx: 'compare', target: `${owner ? `${owner}.` : ''}${name}(…)`, codeContext: true };
    }
    // 识别参数序号（0 = 第一个参数，1 = 第二个参数）
    let argPos = 0;
    let d = 0;
    for (let j = open + 1; j < i; j++) {
      if (toks[j].k === 'p' && (toks[j].v === '(' || toks[j].v === '[')) d++;
      else if (toks[j].k === 'p' && (toks[j].v === ')' || toks[j].v === ']')) d = Math.max(0, d - 1);
      else if (d === 0 && toks[j].k === 'p' && toks[j].v === ',') argPos++;
    }
    // map.get("status") / node.path("status") / map.put("eventType", val) 的第 0 参是字段键，跳过
    if (argPos === 0 && (KEY_ONLY_METHODS.has(name) || name === 'put' || name === 'putIfAbsent')) return { skip: true };
    // e.g. the first argument of map.put("field", "VALUE")
    if (argPos === 1 && (name === 'put' || name === 'putIfAbsent' || name === 'entry')) {
      const kTok = toks[open + 1];
      const key = kTok?.k === 'str' ? (byStart.get(kTok.start)?.value ?? '') : '';
      return { ctx: 'map-put', target: `${name}("${key}", …)`, codeContext: CODE_VAR_RE.test(key), varName: key };
    }
    // setter / builder：setStatus("active") / .eventType("...")
    const prop = name.replace(/^(?:set|with)/, '');
    const isCodeMethod = CODE_VAR_RE.test(prop) || CODE_VAR_RE.test(name);
    return { ctx: 'call-arg', target: `${owner ? `${owner}.` : ''}${name}(…)`, codeContext: isCodeMethod, varName: prop || name };
  }
  return { ctx: 'other', target: '', codeContext: false };
}

function resolveSqlTarget(lit, colMap) {
  const left = String(lit.left || '').toLowerCase().replace(/[()]/g, '').trim();
  if (!/^[a-z_][\w]*(\.[a-z_][\w]*)?$/.test(left)) return { table: '', column: left };
  const [a, b] = left.includes('.') ? left.split('.') : [null, left];
  const tabs = [...(lit.scopeTables || []), ...(lit.tables || [])];
  if (a) {
    const hit = tabs.find((t) => t.alias === a);
    const table = stripSchema(hit ? hit.table : a);
    return colMap.get(table)?.has(b) ? { table, column: b } : { table: '', column: left };
  }
  const cands = uniq(tabs.map((t) => stripSchema(t.table))).filter((t) => colMap.get(t)?.has(b));
  return { table: cands.join('|'), column: b };
}

export function scanHardcodes(roots, index, colMap, options = {}) {
  const java = [];
  const sql = [];
  const seen = new Set();
  const push = (list, rec) => {
    const k = `${list === java ? 'j' : 's'}|${rec.repo}|${rec.file}|${rec.line}|${rec.value}|${rec.ctx || rec.role}`;
    if (seen.has(k)) return;
    seen.add(k);
    list.push(rec);
  };
  const defsFor = (value) => {
    const exact = index.exact.get(value) || [];
    const variants = index.lower.get(value.toLowerCase());
    if (!exact.length && !variants) return null;
    const allDefs = variants ? [...variants].flatMap((v) => index.exact.get(v) || []) : exact;
    const contractDefs = allDefs.filter((d) => d.isContract);
    if (contractDefs.length) {
      const exactContract = exact.filter((d) => d.isContract);
      // 契约库里有权威定义时，一律以契约库为准判断大小写是否一致（避免被单仓 LEGACY_ROUTES 掩盖）
      return { defs: exactContract.length ? exactContract : contractDefs, caseMismatch: exactContract.length === 0 };
    }
    if (exact.length) return { defs: exact, caseMismatch: false };
    return { defs: allDefs, caseMismatch: true };
  };

  for (const [repo, root] of Object.entries(roots)) {
    const mainDir = path.join(root, 'src', 'main');
    let files = [];
    try { files = walk(mainDir); } catch { files = []; }
    for (const abs of files) {
      const rel = toPosix(path.relative(root, abs));
      // 1) Mapper XML SQL & <if test>
      if (rel.endsWith('.xml') && /mapper/i.test(rel)) {
        const text = readText(abs);
        if (!/<(select|insert|update|delete|sql)\b/.test(text)) continue;
        const starts = lineStarts(text);
        const { text: cleaned, tests } = prepareXml(text);
        const r = scanSql(cleaned);
        for (const lit of r.literals) {
          if (!lit.isStr || !SQL_ROLES.has(lit.role)) continue;
          const hit = defsFor(lit.value);
          if (!hit) continue;
          const target = resolveSqlTarget(lit, colMap);
          push(sql, {
            repo, file: rel, line: lineOf(starts, lit.start), value: lit.value,
            role: lit.role, op: lit.op || '', kind: 'mapper-xml',
            table: target.table, column: target.column,
            caseMismatch: hit.caseMismatch, usesConstant: false,
            hasExistingConstant: hit.defs.some((d) => d.kind !== 'check'),
            suggestedConstant: bestSuggestion(hit.defs),
          });
        }
        for (const t of tests) {
          for (const c of parseOgnl(t.expr)) {
            if (!c.isStr) continue;
            const hit = defsFor(c.value);
            if (!hit) continue;
            push(sql, {
              repo, file: rel, line: t.line, value: c.value,
              role: `xml-${t.tag}`, op: c.op, kind: 'xml-if',
              table: '', column: c.left,
              caseMismatch: hit.caseMismatch, usesConstant: false,
              hasExistingConstant: hit.defs.some((d) => d.kind !== 'check'),
              suggestedConstant: bestSuggestion(hit.defs),
            });
          }
        }
        continue;
      }
      // 2) Java business code (exclude the configured contract module, which is the source of authority).
      const contractModulePrefix = options.contractModule ? `${options.contractModule.replace(/\\/g, '/')}/` : null;
      if (!rel.endsWith('.java') || (contractModulePrefix && rel.startsWith(contractModulePrefix))) continue;
      const text = readText(abs);
      if (!/"/.test(text)) continue;
      const starts = lineStarts(text);
      const { toks, strings } = lexJava(text);
      const byStart = new Map(strings.map((s) => [s.start, s]));
      const mask = skipMask(toks);

      for (let i = 0; i < toks.length; i++) {
        if (toks[i].k !== 'str') continue;
        const first = byStart.get(toks[i].start);
        if (!first) continue;
        // 合并相邻字符串拼接以识别多行 Java SQL
        let combined = first.value;
        let j = i;
        while (toks[j + 1]?.k === 'p' && toks[j + 1].v === '+' && toks[j + 2]?.k === 'str') {
          const nx = byStart.get(toks[j + 2].start);
          if (!nx) break;
          combined += nx.value;
          j += 2;
        }
        if (looksSql(combined)) {
          const baseLine = lineOf(starts, first.start);
          const r = scanSql(combined);
          for (const lit of r.literals) {
            if (!lit.isStr || !SQL_ROLES.has(lit.role)) continue;
            const hit = defsFor(lit.value);
            if (!hit) continue;
            const target = resolveSqlTarget(lit, colMap);
            push(sql, {
              repo, file: rel, line: baseLine, value: lit.value,
              role: lit.role, op: lit.op || '', kind: mask[i] ? 'annotation-sql' : 'java-sql',
              table: target.table, column: target.column,
              caseMismatch: hit.caseMismatch, usesConstant: false,
              hasExistingConstant: hit.defs.some((d) => d.kind !== 'check'),
              suggestedConstant: bestSuggestion(hit.defs),
            });
          }
          i = j;
          continue;
        }
        if (mask[i] || isStaticFinalDecl(toks, i)) continue;
        const value = first.value;
        if (!value || value.length > 64) continue;
        const info = classifyJavaLiteral(toks, i, byStart);
        if (info.skip) continue;

        const hit = defsFor(value);
        // 路径 A：命中已登记编码/枚举/CHECK（要求在比较/分支/赋值/map-put/带编码语境的入参处，过滤纯其它噪音）
        if (hit && (info.codeContext || info.ctx === 'return' || hit.defs.some((d) => d.isContract || d.kind === 'enum'))) {
          push(java, {
            repo, file: rel, line: lineOf(starts, first.start), value,
            category: 'matches-registry',
            ctx: info.ctx, target: info.target,
            caseMismatch: hit.caseMismatch, usesConstant: false,
            hasExistingConstant: hit.defs.some((d) => d.kind !== 'check'),
            inContract: hit.defs.some((d) => d.isContract),
            suggestedConstant: bestSuggestion(hit.defs),
          });
          continue;
        }
        // 路径 B：未在枚举/常量表里登记，但落在强编码赋值/比较位置（如 String code = "0001"、setStatus("X")、put("eventType","X")）
        if (!hit && info.codeContext && CODE_VAL_RE.test(value) && !PURE_ENGLISH_WORD_NOISE.has(value.toLowerCase()) && (info.ctx === 'assign' || info.ctx === 'map-put' || info.ctx === 'switch-case' || (info.ctx === 'call-arg' && /^(?:[A-Z][A-Z0-9_]{1,}|[0-9]{2,}|[a-z]+_[a-z0-9_]+)$/.test(value)))) {
          push(java, {
            repo, file: rel, line: lineOf(starts, first.start), value,
            category: 'unregistered-code-literal',
            ctx: info.ctx, target: info.target,
            caseMismatch: false, usesConstant: false,
            hasExistingConstant: false, inContract: false,
            suggestedConstant: '（未登记常量）',
          });
        }
      }
    }
  }
  return { java, sql };
}
