#!/usr/bin/env node
// Local code-normalization check.
//
// By default only lines added or changed relative to a base are judged, so legacy content does not
// block new work; `--all` reports the whole tree as a baseline. NG-R6 is a whole-repository judgement
// in every mode. A finding on a line that carries `norm-allow: <reason>` is exempt; a marker without
// a reason fails (requirement 8.3).
//
// Blocking:
//   NG-R1-locale-case        toUpperCase()/toLowerCase() without a Locale in main-source Java
//   NG-R2-sql-case-function  lower/upper/btrim on a registered coding column inside WHERE / JOIN ON / index expressions
//   NG-R3-sql-object         CREATE FUNCTION / CREATE TRIGGER in a migration without a reason and not in the governance registry
//   NG-R4-event-literal      an event producer receives its event type as a string literal
//   NG-R5-ignore-case        equalsIgnoreCase / CASE_INSENSITIVE in main-source Java
//   NG-R6-enum-domain        an enum linked to a column differs from the column's closed constraint domain
//   NG-R7-sql-literal        a literal compared with a closed-set coding column lies outside its domain
//   NG-allow-no-reason       `norm-allow:` without a reason
// Hints:
//   NG-R2-unresolved         the function argument is a coding column name shared by the tables of its scope
//   NG-R6-unresolved         a linked column has no closed constraint (or its table was dropped)
//   NG-R7-unresolved         a literal on an unqualified coding column shared by the tables of its scope
//
// SQL resolution: an unqualified column is resolved in the innermost query scope that owns it (a
// parenthesised subquery or CTE body, a UNION branch, else the statement, the UPDATE / DELETE target
// first), using the column inventory read from the migrations; several owners there turn the finding
// into a hint instead of a guess. `<include>` fragments are judged where they are included and
// reported at the first include. A migration file may name codes that were valid at an earlier
// migration version; runtime SQL is judged against the final constraint domain.
//
// Usage:
//   node src/tools/check-code-normalization.mjs [--repo <dir>]... [--staged | --base <ref> | --all]
//                                                [--strict] [--json] [--registry <file>] [--migrations <dir>]
//                                                [--repo-name <name>]
//   --staged          judge the staged blobs (used by the pre-commit hook)
//   --base <ref>      judge the working tree against merge-base(<ref>, HEAD), plus untracked files
//                     (default: origin/master, else origin/main, else HEAD)
//   --all             judge every main-source file
//   --strict          also fail on "warn" findings
//   --repo            repository to check (repeatable; default: the repository containing the cwd)
//   --repo-name       repository name used for the registry (default: the directory name)
//   --registry        coding-column / link / governance registry (default: checks.codeNormalization.registry)
//   --migrations      Flyway migration directory the constraint domains and column inventory are read
//                     from (default: checks.codeNormalization.migrations); R6 and R7 are skipped without it
//
// Exit codes: 0 clean (or hints only), 1 blocking findings or invalid exceptions, 2 usage/error.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { addedLines, fingerprint, loadExceptions } from "./gate.mjs";
import { lex } from "./check-logging-exception.mjs";
import { profileSection, resolveProfilePath } from "./config.mjs";

const LABEL = "[NG]";
const MAIN_JAVA = /(^|\/)src\/main\/java\/.+\.java$/;
const MAIN_XML = /(^|\/)src\/main\/resources\/.+\.xml$/;
const MAIN_SQL = /(^|\/)src\/main\/resources\/.+\.sql$/i;
const JUDGED = path => MAIN_JAVA.test(path) || MAIN_XML.test(path) || MAIN_SQL.test(path);
const CASE_CONVERSION = /\.\s*(?:toUpperCase|toLowerCase)\s*\(\s*\)/g;
const IGNORE_CASE = /\bequalsIgnoreCase\s*\(|\bCASE_INSENSITIVE(?:_ORDER)?\b/g;
const SQL_FUNCTION = /\b(lower|upper|btrim|trim|ltrim|rtrim)\s*\(/gi;
const SQL_OBJECT = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?(FUNCTION|PROCEDURE|TRIGGER)\s+([A-Za-z_][\w$]*)/g;
const SQL_ANNOTATION = /@(Select|Update|Delete|Insert)\s*\(/g;
const XML_STATEMENT = /<(select|insert|update|delete|sql)\b[^>]*>([\s\S]*?)<\/\1\s*>/g;
const XML_INCLUDE = /<include\b[^>]*\/>|<include\b[^>]*>[\s\S]*?<\/include\s*>/gi;
const XML_ID = /\bid\s*=\s*"([^"]+)"/;
const ALLOW = /norm-allow:([^\n]*)/;
const KINDS = new Set(["fixed-enum", "db-config", "external"]);
const RELATIONS = new Set(["exact", "subset"]);
const WIRES = new Set(["ctor", "name", "lower-name"]);
const DOLLAR_TAG = /^\$[A-Za-z_0-9]*\$/;
const ALIAS_STOP = new Set(["on", "where", "left", "right", "inner", "outer", "full", "cross", "natural", "join", "group", "order",
  "limit", "offset", "union", "set", "values", "returning", "using", "as", "fetch", "with", "for", "window", "when", "then", "else",
  "end", "and", "or", "not", "only", "lateral", "into", "from", "except", "intersect", "conflict", "do", "select", "table"]);
const TABLE_FUNCTIONS = new Set(["unnest", "generate_series", "string_to_array", "values", "lateral", "only", "select", "table"]);
const CLAUSE_WORDS = /\b(select|where|on|set|values|order|group|having|returning|using|from|join|insert|update|delete|create|unique|index|into|conflict|when|then|else|by|as)\b/gi;
const DML_HEADS = new Set(["select", "insert", "update", "delete", "with", "merge", "table"]);
const CONSTRAINT_HEADS = new Set(["constraint", "check", "primary", "foreign", "unique", "exclude", "like"]);
const IDENTIFIER = /^(?:"([^"]+)"|([a-z_][\w$]*))/i;
const TABLE_REFERENCE = /^\s*([a-z_][\w.]*)(?:\s+(?:as\s+)?([a-z_]\w*))?/i;
const LOCKING_CLAUSE = /\bfor\s+(?:no\s+key\s+)?$/i;

const M = {
  r1: "大小写转换未指定 Locale；编码类值用 Locale.ROOT 并走定义处的比较方法，确需保留时在同一行写 norm-allow: 原因。",
  r2: (fn, entry) => `SQL 在编码列 ${entry.table}.${entry.column}（类别 ${entry.category}）上用了 ${fn}()；参数应在入口归一、列靠约束保证标准写法，直接比较原值。确需保留时在同一行写 norm-allow: 原因。`,
  r2Unresolved: (fn, column) => `${fn}() 的参数 ${column} 是多张表都有的编码列，无法判定属于哪张表；写成 表别名.列。`,
  r3: (kind, name) => `新增${kind === "trigger" ? "触发器" : "自定义函数"} ${name}；触发器只用于维护更新时间、禁止改写和校验不变量，函数不承担业务转换。确需新增时在同一行写 norm-allow: 原因（触发表、时机、原因），并补进治理清单。`,
  r4: (producer, literal) => `事件生产调用 ${producer} 的事件类型以字符串字面量给出（${literal}）；改用契约库常量或类型化工厂（需求 3.1）。`,
  r5: "忽略大小写的比较会掩盖来源不一致；编码值用精确比较，归一放在入口。确需保留时在同一行写 norm-allow: 原因。",
  r6: (name, link, extra, missing, domain) => `枚举 ${name} 与 ${link.table}.${link.column} 的约束值域不一致：枚举多出：${extra.join(", ") || "无"}；枚举缺少：${missing.join(", ") || "无"}；约束值域：${domain.values.join(", ")}（来源 ${domain.sources.join("、")}）。修复前按 G06 登记带到期时间的例外。`,
  r6Unresolved: (name, link) => `登记表把枚举 ${name} 链接到 ${link.table}.${link.column}，但该列没有生效的闭集约束（或表已删除），NG-R6 未判定。`,
  r7: (value, entry, domain) => `SQL 写死的值 '${value}' 不在闭集编码列 ${entry.table}.${entry.column} 的值域 {${domain.values.join(", ")}} 内（类别 ${entry.category}；来源 ${domain.sources.join("、")}）。`,
  r7Unresolved: (column, value) => `未加表别名的编码列 ${column} 在多张表中都存在，值 '${value}' 无法判定；写成 表别名.列。`,
  allow: "norm-allow 标记缺少原因；在同一行写 norm-allow: <原因>（需求 8.3）。",
};

// ---------- registry ----------

export function validateRegistry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("登记表必须是 JSON 对象");
  const fail = message => { throw new Error("登记表无效：" + message); };
  const list = key => { if (!Array.isArray(raw[key])) fail(`${key} 必须是数组`); return raw[key]; };
  const need = (entry, keys, where) => { for (const key of keys) if (typeof entry?.[key] !== "string" || !entry[key].trim()) fail(`${where} 缺少 ${key}`); };
  const columns = list("columns").map((entry, index) => {
    need(entry, ["table", "column", "category", "kind"], `columns[${index}]`);
    if (!KINDS.has(entry.kind)) fail(`columns[${index}].kind 必须是 ${[...KINDS].join(" / ")}`);
    return { table: entry.table.toLowerCase(), column: entry.column.toLowerCase(), category: entry.category, kind: entry.kind };
  });
  const seen = new Set();
  for (const entry of columns) {
    const key = `${entry.table}.${entry.column}`;
    if (seen.has(key)) fail(`columns 重复登记 ${key}`);
    seen.add(key);
  }
  const links = list("links").map((entry, index) => {
    need(entry, ["repo", "enum", "table", "column", "relation"], `links[${index}]`);
    if (!RELATIONS.has(entry.relation)) fail(`links[${index}].relation 必须是 exact / subset`);
    if (entry.wire !== undefined && !WIRES.has(entry.wire)) fail(`links[${index}].wire 必须是 ${[...WIRES].join(" / ")}`);
    return { repo: entry.repo, enum: entry.enum, table: entry.table.toLowerCase(), column: entry.column.toLowerCase(), relation: entry.relation, wire: entry.wire ?? "ctor" };
  });
  const sqlObjects = list("sqlObjects").map((entry, index) => {
    need(entry, ["repo", "kind", "name", "decision", "reason"], `sqlObjects[${index}]`);
    if (entry.kind !== "function" && entry.kind !== "trigger") fail(`sqlObjects[${index}].kind 必须是 function / trigger`);
    return { repo: entry.repo, kind: entry.kind, name: entry.name, decision: entry.decision, reason: entry.reason };
  });
  const eventProducers = list("eventProducers").map((entry, index) => {
    need(entry, ["method"], `eventProducers[${index}]`);
    if (!Number.isInteger(entry.argument) || entry.argument < 0) fail(`eventProducers[${index}].argument 必须是非负整数`);
    return entry.key === undefined ? { method: entry.method, argument: entry.argument } : { method: entry.method, argument: entry.argument, key: String(entry.key) };
  });
  return { columns, links, sqlObjects, eventProducers };
}

export const DEFAULT_REGISTRY = validateRegistry({
  schemaVersion: 1,
  columns: [],
  links: [],
  sqlObjects: [],
  // Producers are project-specific. Configure checks.codeNormalization.registry
  // with the signatures this codebase uses; the public default enables none.
  eventProducers: [],
});

// ---------- small helpers ----------

const blank = text => text.replace(/[^\n]/g, " ");
const lineAt = (text, index) => text.slice(0, index).split("\n").length;
const lineText = (text, line) => text.split("\n")[line - 1] ?? "";
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stripSchema = name => name.toLowerCase().replace(/^.*\./, "");
const identifier = text => { const match = IDENTIFIER.exec(text.trim()); return (match?.[1] ?? match?.[2] ?? "").toLowerCase(); };

/** True when code[i] starts `word` as a whole word. */
const wordAt = (code, i, word) => code.slice(i, i + word.length).toLowerCase() === word
  && !/[\w$]/.test(code[i - 1] ?? "") && !/[\w$]/.test(code[i + word.length] ?? "");

/** Reason written after `norm-allow:` on a line: null without a marker, "" when the reason is missing. */
function allowReason(line) {
  const match = ALLOW.exec(line);
  if (!match) return null;
  return match[1].replace(/\*\/\s*$|-->?\s*$|<\/[^>]*>\s*$|\/\/\s*$/g, "").trim();
}

/** Index of the bracket closing the one at `open` in a blanked view, or -1. */
function closing(code, open) {
  const want = code[open] === "(" ? ")" : code[open] === "{" ? "}" : "]";
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === code[open]) depth += 1;
    else if (code[i] === want && --depth === 0) return i;
  }
  return -1;
}

/** Top-level comma-separated pieces of code[from, to) as [start, end) offsets. */
function splitArgs(code, from, to) {
  const parts = [];
  let depth = 0, start = from;
  for (let i = from; i < to; i += 1) {
    const c = code[i];
    if (c === "(" || c === "{" || c === "[") depth += 1;
    else if (c === ")" || c === "}" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) { parts.push([start, i]); start = i + 1; }
  }
  parts.push([start, to]);
  return parts;
}

/**
 * Same-length view of SQL text: comments, string contents and dollar-quoted bodies become blanks
 * (the single quotes stay so literals can still be located); `literals` maps the offset of each
 * opening quote to its value. Double-quoted identifiers are left alone.
 */
function sqlView(text) {
  const code = text.split("");
  const literals = new Map();
  const blankRange = (from, to) => { for (let i = from; i < to; i += 1) if (code[i] !== "\n") code[i] = " "; };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "-" && text[i + 1] === "-") {
      let end = text.indexOf("\n", i);
      if (end < 0) end = text.length;
      blankRange(i, end); i = end; continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      let end = text.indexOf("*/", i + 2);
      end = end < 0 ? text.length : end + 2;
      blankRange(i, end); i = end; continue;
    }
    const tag = c === "$" ? DOLLAR_TAG.exec(text.slice(i, i + 64)) : null;
    if (tag) {
      let end = text.indexOf(tag[0], i + tag[0].length);
      end = end < 0 ? text.length : end + tag[0].length;
      blankRange(i, end); i = end; continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== "\n") {
        if (text[j] === "'" && text[j + 1] === "'") { j += 2; continue; }
        if (text[j] === "'") break;
        j += 1;
      }
      const close = Math.min(j, text.length);
      literals.set(i, text.slice(i + 1, close).replace(/''/g, "'"));
      blankRange(i + 1, close); i = close + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"' && text[j] !== "\n") j += 1;
      i = j + 1; continue;
    }
    i += 1;
  }
  return { code: code.join(""), literals };
}

/** Maps offsets in a text assembled from pieces back to offsets in the original source. */
function locator(pieces) {
  let text = "";
  const starts = [];
  for (const piece of pieces) { starts.push(text.length); text += piece.text; }
  return { text, toOrig: offset => {
    let k = pieces.length - 1;
    while (k > 0 && starts[k] > offset) k -= 1;
    // A fixed piece (an include tag) owns every offset of its text.
    return pieces[k].orig + (pieces[k].fixed ? 0 : offset - starts[k]);
  } };
}

// ---------- column resolution ----------

/**
 * Table reference at `offset` of `text`: table, alias and the offset after it. A table function names
 * no table; a keyword read as an alias starts the next clause, so the scan resumes there.
 */
function tableRef(text, offset) {
  const match = TABLE_REFERENCE.exec(text.slice(offset));
  if (!match) return null;
  const table = stripSchema(match[1]);
  const alias = match[2]?.toLowerCase();
  const stop = alias !== undefined && ALIAS_STOP.has(alias);
  return { table: TABLE_FUNCTIONS.has(table) || text[offset + match[0].length] === "(" ? null : table,
    alias: alias && !stop ? alias : null, end: offset + (stop ? match[0].length - alias.length : match[0].length) };
}

/** Tables and aliases of a statement: alias → table, every table name, and aliases bound to several tables. */
function tablesOf(code, start, end) {
  const text = code.slice(start, end);
  const aliases = new Map(), names = new Set(), ambiguous = new Set();
  const bind = (alias, table) => {
    if (aliases.has(alias) && aliases.get(alias) !== table) ambiguous.add(alias);
    aliases.set(alias, table);
  };
  // `CREATE [UNIQUE] INDEX name ON table (…)`: the indexed table follows ON instead of FROM.
  const keyword = /^\s*create\s+(?:unique\s+)?index\b/i.test(text) ? /\b(from|join|update|into|on)\b/gi : /\b(from|join|update|into)\b/gi;
  let match;
  while ((match = keyword.exec(text)) !== null) {
    const kind = match[1].toLowerCase();
    // `FOR [NO KEY] UPDATE OF alias` is a locking clause, not a table reference.
    if (kind === "update" && LOCKING_CLAUSE.test(text.slice(Math.max(0, match.index - 16), match.index))) continue;
    const refer = offset => {
      const ref = tableRef(text, offset);
      if (ref?.table) { names.add(ref.table); if (ref.alias) bind(ref.alias, ref.table); }
      return ref ? ref.end : offset;
    };
    let cursor = refer(match.index + match[1].length);
    keyword.lastIndex = cursor;
    // `FROM a, b`: comma-separated table references share the FROM keyword.
    if (kind === "from") {
      for (let guard = 0; guard < 64; guard += 1) {
        const comma = /^\s*,/.exec(text.slice(cursor));
        if (!comma) break;
        cursor = refer(cursor + comma[0].length);
        keyword.lastIndex = cursor;
      }
    }
  }
  return { names, aliases, ambiguous };
}

/** Target table of the UPDATE / DELETE at depth zero of code[from, to), or null. */
function dmlTarget(code, from, to) {
  let depth = 0;
  for (let i = from; i < to; i += 1) {
    const c = code[i];
    if (c === "(") depth += 1;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth !== 0 || !/[ud]/i.test(c)) continue;
    const update = wordAt(code, i, "update"), del = update || wordAt(code, i, "delete");
    if (!del) continue;
    if (LOCKING_CLAUSE.test(code.slice(Math.max(from, i - 16), i))) { i += 5; continue; }
    const after = i + 6;
    const fromClause = update ? null : /^\s*from\b/i.exec(code.slice(after, after + 12));
    return tableRef(code, fromClause ? after + fromClause[0].length : after)?.table ?? null;
  }
  return null;
}

/**
 * The SELECT branch (up to the next UNION at the same depth) or the DML statement around `index`
 * inside code[from, to); null for a plain expression such as a boolean group or a function argument.
 */
function queryBranch(code, from, to, index) {
  let depth = 0, selectAt = -1;
  for (let i = from; i < index; i += 1) {
    const c = code[i];
    if (c === "(") depth += 1;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /s/i.test(c) && wordAt(code, i, "select")) { selectAt = i; i += 5; }
  }
  if (selectAt < 0) return DML_HEADS.has(/^\s*(\w+)/.exec(code.slice(from, to))?.[1]?.toLowerCase()) ? [from, to] : null;
  depth = 0;
  for (let i = selectAt + 6; i < to; i += 1) {
    const c = code[i];
    if (c === "(") depth += 1;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /u/i.test(c) && wordAt(code, i, "union")) return [selectAt, i];
  }
  return [selectAt, to];
}

/** Innermost to outermost query scopes around `index`: parenthesised bodies, then the whole statement. */
function scopesAt(code, index) {
  const open = [];
  const scopes = [];
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === "(") open.push(i);
    else if (code[i] === ")" && open.length) {
      const from = open.pop();
      if (from < index && i > index) scopes.push([from + 1, i]);
    }
  }
  scopes.push([0, code.length]);
  return scopes;
}

/**
 * Tables of every query scope around `index`, innermost first. An alias reused in another scope
 * (a CTE and a subquery, two UNION branches) is not ambiguous in the scope that uses it.
 */
function scopeTables(code, index) {
  const list = [];
  for (const [from, to] of scopesAt(code, index)) {
    const branch = queryBranch(code, from, to, index);
    if (branch) list.push({ from, to, branch, tables: tablesOf(code, branch[0], branch[1]) });
  }
  return list;
}

/**
 * Tables of the innermost query scope around `index` that own `column`, or null when no scope names
 * an owner (the caller then falls back to the statement's tables).
 */
function owningScope(code, index, column, inventory) {
  const owns = table => inventory.get(table)?.has(column);
  for (const { from, to, branch, tables } of scopeTables(code, index)) {
    // PostgreSQL searches the UPDATE / DELETE target before the other tables of the statement.
    const target = branch[0] === from ? dmlTarget(code, from, to) : null;
    if (target && owns(target)) return new Set([target]);
    const owners = new Set([...tables.names].filter(owns));
    if (owners.size) return owners;
  }
  return null;
}

/**
 * Column reference → catalog entry (`col`, `alias.col`, `table.col`): status none when the column is
 * unknown (or its qualifier is unknown), ambiguous when several tables of its scope carry it. An
 * unqualified column is decided by `owners` when a scope owns it, else by the statement's tables.
 */
function resolveColumn(ref, tables, catalog, owners = null) {
  const parts = ref.replace(/"/g, "").split(".").map(part => part.toLowerCase());
  const column = parts.pop();
  const entries = catalog.filter(entry => entry.column === column);
  if (!entries.length) return { status: "none", column };
  if (parts.length) {
    const qualifier = parts.pop();
    let table = null;
    if (tables.aliases.has(qualifier)) {
      if (tables.ambiguous.has(qualifier)) return { status: "ambiguous", column };
      table = tables.aliases.get(qualifier);
    } else if (tables.names.has(qualifier)) table = qualifier;
    else return { status: "none", column };
    const entry = entries.find(item => item.table === table);
    return entry ? { status: "ok", entry } : { status: "none", column };
  }
  if (owners) {
    // Several owners are ambiguous even when only one is registered: the check does not guess.
    if (owners.size > 1) return { status: "ambiguous", column };
    const entry = entries.find(item => item.table === [...owners][0]);
    return entry ? { status: "ok", entry } : { status: "none", column };
  }
  const inStatement = entries.filter(entry => tables.names.has(entry.table));
  if (inStatement.length === 1) return { status: "ok", entry: inStatement[0] };
  return inStatement.length ? { status: "ambiguous", column } : { status: "none", column };
}

/** Clause that directly contains `index`: the last clause keyword before it with no unmatched `)` in between. */
function clauseAt(text, index) {
  const prefix = text.slice(0, index);
  let last = null, match;
  CLAUSE_WORDS.lastIndex = 0;
  while ((match = CLAUSE_WORDS.exec(prefix)) !== null) {
    let depth = 0, enclosing = true;
    for (const ch of prefix.slice(match.index + match[0].length)) {
      if (ch === ")") { if (depth === 0) { enclosing = false; break; } depth -= 1; }
      else if (ch === "(") depth += 1;
    }
    if (enclosing) last = match[1].toLowerCase();
  }
  return last;
}

// ---------- SQL findings (R2, R7) ----------

function sqlFindings(view, start, end, tables, ctx, locate) {
  const { code, literals } = view;
  const text = code.slice(start, end);
  if (!text.trim()) return [];
  const findings = [];
  const add = (rule, severity, offset, message) => findings.push({ rule, severity, start: locate(start + offset), end: locate(start + offset), message });
  const offsetOf = index => start + index;
  const valueAt = index => literals.get(offsetOf(index));
  // A qualified reference resolves its alias in the innermost scope that binds it; a bare one is
  // resolved in the innermost scope that owns the column.
  const resolve = (ref, index) => {
    if (!ref.includes(".")) {
      return resolveColumn(ref, tables, ctx.catalog, ctx.inventory ? owningScope(text, index, ref.replace(/"/g, "").toLowerCase(), ctx.inventory) : null);
    }
    const qualifier = ref.replace(/"/g, "").split(".").at(-2)?.toLowerCase();
    for (const { tables: local } of scopeTables(text, index)) {
      if (local.aliases.has(qualifier) || local.ambiguous.has(qualifier)) return resolveColumn(ref, local, ctx.catalog);
    }
    return resolveColumn(ref, tables, ctx.catalog);
  };

  SQL_FUNCTION.lastIndex = 0;
  let match;
  while ((match = SQL_FUNCTION.exec(text)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = closing(text, open);
    if (close < 0) continue;
    // Only a plain column (possibly through another trim/case function) is judged; parameters,
    // constants and expressions are not the column normalisation this rule is about.
    const inner = text.slice(open + 1, close).replace(/\b[a-z_][\w.]*\s*\(/gi, " ").replace(/[()]/g, " ").trim();
    if (!/^[\w."]+$/.test(inner)) continue;
    const clause = clauseAt(text, match.index);
    if (clause !== "where" && clause !== "on") continue;
    const resolved = resolve(inner, match.index);
    const fn = match[1].toLowerCase();
    if (resolved.status === "ok") add("NG-R2-sql-case-function", "block", match.index, M.r2(fn, resolved.entry));
    else if (resolved.status === "ambiguous") add("NG-R2-unresolved", "warn", match.index, M.r2Unresolved(fn, resolved.column));
  }

  if (!ctx.domains || !DML_HEADS.has(/^\s*(\w+)/.exec(text)?.[1]?.toLowerCase())) return findings;

  const judge = (resolved, value, index) => {
    if (resolved.status === "none" || value === undefined) return;
    if (resolved.status === "ambiguous") { add("NG-R7-unresolved", "warn", index, M.r7Unresolved(resolved.column, value)); return; }
    const entry = resolved.entry;
    // Only fixed enumerations have a closed domain; database-configured and external codes are open.
    if (entry.kind !== "fixed-enum") return;
    const domain = ctx.domains.get(`${entry.table}.${entry.column}`);
    if (!domain || domain.dropped || !domain.closed) return;
    // A migration may name codes that a later file retires; runtime SQL only sees the final domain.
    const allowed = ctx.migration && domain.ever ? domain.ever : domain.values;
    if (!allowed.includes(value)) add("NG-R7-sql-literal", "block", index, M.r7(value, entry, domain));
  };
  const compare = /\b[\w"]+(?:\.[\w"]+)*\s*(?:<>|!=|=)\s*'/gi;
  while ((match = compare.exec(text)) !== null) {
    const index = match.index + match[0].length - 1;
    judge(resolve(match[0].replace(/\s*(?:<>|!=|=)\s*'$/, ""), match.index), valueAt(index), index);
  }
  const inList = /\b[\w"]+(?:\.[\w"]+)*\s+(?:not\s+)?in\s*\(/gi;
  while ((match = inList.exec(text)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = closing(text, open);
    if (close < 0 || /\bselect\b/i.test(text.slice(open + 1, close))) continue;
    const resolved = resolve(match[0].replace(/\s+(?:not\s+)?in\s*\($/i, ""), match.index);
    for (const [offset, value] of literals) {
      if (offset > offsetOf(open) && offset < offsetOf(close)) judge(resolved, value, offset - start);
    }
  }
  const insert = /^\s*insert\s+into\s+([a-z_][\w.]*)(?:\s+(?:as\s+)?([a-z_]\w*))?\s*\(([^()]*)\)\s*values\b/i.exec(text);
  if (insert) {
    const table = stripSchema(insert[1]);
    const columns = insert[3].split(",").map(column => column.trim().replace(/"/g, "").toLowerCase());
    let cursor = insert.index + insert[0].length;
    for (let guard = 0; guard < 4096; guard += 1) {
      // Another row follows only when nothing but whitespace and a comma separates it from the previous one.
      const open = text.indexOf("(", cursor);
      if (open < 0 || !/^[\s,]*$/.test(text.slice(cursor, open))) break;
      const close = closing(text, open);
      if (close < 0) break;
      splitArgs(text, open + 1, close).forEach(([from, to], position) => {
        const entry = ctx.catalog.find(item => item.table === table && item.column === columns[position]);
        const item = text.slice(from, to);
        const quote = item.indexOf("'");
        if (entry && quote >= 0 && /^\s*'[^']*'\s*$/.test(item)) judge({ status: "ok", entry }, valueAt(from + quote), from + quote);
      });
      cursor = close + 1;
    }
  }
  return findings;
}

// ---------- Java findings (R1, R4, R5, annotation SQL) ----------

/** Contents of the string and text-block literals inside annotation arguments, with their source offsets. */
function annotationSql(args, argsOffset) {
  const pieces = [];
  for (const match of args.matchAll(/"""([\s\S]*?)"""|"((?:[^"\\\n]|\\.)*)"/g)) {
    pieces.push({ text: match[1] !== undefined ? match[1].replace(/\\"/g, '"') : "\n" + match[2].replace(/\\n/g, "\n").replace(/\\(.)/g, "$1"),
      orig: argsOffset + match.index + (match[1] !== undefined ? 3 : 1) });
  }
  return locator(pieces);
}

function javaChecks(source, ctx) {
  const { code, noComments } = lex(source);
  const findings = [];
  const add = (rule, severity, start, end, message) => findings.push({ rule, severity, start, end, message });
  let match;
  CASE_CONVERSION.lastIndex = 0;
  while ((match = CASE_CONVERSION.exec(code)) !== null) add("NG-R1-locale-case", "block", match.index, match.index + match[0].length, M.r1);
  IGNORE_CASE.lastIndex = 0;
  while ((match = IGNORE_CASE.exec(code)) !== null) add("NG-R5-ignore-case", "block", match.index, match.index + match[0].length, M.r5);
  for (const producer of ctx.registry.eventProducers) {
    const call = new RegExp("\\b" + escapeRegExp(producer.method) + "\\s*\\(", "g");
    while ((match = call.exec(code)) !== null) {
      const open = match.index + match[0].length - 1;
      const close = closing(code, open);
      if (close < 0) continue;
      const args = splitArgs(code, open + 1, close);
      // Keyed producers (`put("eventType", value)`) only count when the key matches.
      if (producer.key !== undefined && noComments.slice(...args[0]).trim() !== JSON.stringify(producer.key)) continue;
      const target = args[producer.argument];
      const literal = target ? noComments.slice(...target).trim() : "";
      if (literal.startsWith("\"")) add("NG-R4-event-literal", "block", match.index, close, M.r4(`${producer.method}(${producer.key !== undefined ? JSON.stringify(producer.key) + ", " : ""}…`, literal.slice(1, literal.lastIndexOf("\""))));
    }
  }
  SQL_ANNOTATION.lastIndex = 0;
  while ((match = SQL_ANNOTATION.exec(noComments)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = closing(code, open);
    if (close < 0) continue;
    const located = annotationSql(noComments.slice(open + 1, close), open + 1);
    if (!located.text.trim()) continue;
    const view = sqlView(located.text);
    findings.push(...sqlFindings(view, 0, located.text.length, tablesOf(view.code, 0, located.text.length), ctx, located.toOrig));
  }
  return findings;
}

// ---------- mapper XML findings ----------

/** `<include refid>` replaced by the fragment; every character of a fragment maps to the include tag. */
function inlinePieces(body, fragments, depth = 0) {
  const pieces = [];
  let last = 0;
  for (const match of body.matchAll(XML_INCLUDE)) {
    if (match.index > last) pieces.push({ text: body.slice(last, match.index), orig: last });
    const id = /\brefid\s*=\s*"([^"]+)"/.exec(match[0])?.[1];
    const fragment = id === undefined || depth > 8 ? undefined : fragments.get(id);
    // An unresolved include says nothing about the statement, so it contributes a blank.
    for (const piece of fragment === undefined ? [{ text: " ", orig: 0 }] : inlinePieces(fragment, fragments, depth + 1)) {
      pieces.push({ text: piece.text, orig: match.index, fixed: true });
    }
    last = match.index + match[0].length;
  }
  if (last < body.length) pieces.push({ text: body.slice(last), orig: last });
  return pieces;
}

/** Same-length view of a statement body: tags, CDATA markers and entities become plain SQL text. */
function prepareSqlText(text) {
  const entity = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
  // Two-character operators written as entities keep their characters adjacent; the padding follows them.
  const pair = { "&lt;&gt;": "<>", "&amp;&amp;": "&&" };
  return text
    .replace(/<!\[CDATA\[|\]\]>/g, blank)
    .replace(/<\/?[a-z][^>]*>/gi, blank)
    .replace(/&lt;&gt;|&amp;&amp;/g, whole => pair[whole] + " ".repeat(whole.length - 2))
    .replace(/&(lt|gt|amp|quot|apos);/g, (whole, name) => entity[name] + " ".repeat(whole.length - 1));
}

const refidOf = tag => /\brefid\s*=\s*"([^"]+)"/.exec(tag)?.[1];

function xmlChecks(source, ctx) {
  const visible = source.replace(/<!--[\s\S]*?-->/g, blank);
  const fragments = new Map();
  const included = new Set();
  for (const match of visible.matchAll(/<sql\b[^>]*\bid\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/sql\s*>/g)) {
    fragments.set(match[1], match[2]);
    fragments.set(match[1].slice(match[1].lastIndexOf(".") + 1), match[2]);
  }
  for (const match of visible.matchAll(XML_INCLUDE)) {
    const id = refidOf(match[0]);
    if (id !== undefined) { included.add(id); included.add(id.slice(id.lastIndexOf(".") + 1)); }
  }
  const findings = [];
  const seen = new Set();
  XML_STATEMENT.lastIndex = 0;
  let match;
  while ((match = XML_STATEMENT.exec(visible)) !== null) {
    // A fragment included in this file is judged where it is used, with the tables of the using statement.
    if (match[1].toLowerCase() === "sql" && included.has(XML_ID.exec(match[0])?.[1])) continue;
    const bodyStart = visible.indexOf(">", match.index) + 1;
    const body = visible.slice(bodyStart, bodyStart + match[2].length);
    const inlined = locator(inlinePieces(body, fragments));
    const text = prepareSqlText(inlined.text);
    const view = sqlView(text);
    const includes = new Map();
    for (const include of body.matchAll(XML_INCLUDE)) includes.set(bodyStart + include.index, refidOf(include[0]));
    for (const finding of sqlFindings(view, 0, text.length, tablesOf(view.code, 0, text.length), ctx, offset => bodyStart + inlined.toOrig(offset))) {
      // The same violation pulled in by one fragment is reported at its first include only.
      if (!includes.has(finding.start)) { findings.push(finding); continue; }
      const key = `${finding.rule}|${includes.get(finding.start)}|${finding.message}`;
      if (!seen.has(key)) { seen.add(key); findings.push(finding); }
    }
  }
  return findings;
}

// ---------- migration SQL findings (R3, R2, R7) ----------

function sqlFileChecks(source, ctx) {
  const view = sqlView(source);
  const findings = [];
  let offset = 0;
  for (const line of source.split("\n")) {
    for (const match of line.matchAll(SQL_OBJECT)) {
      const at = offset + match.index;
      // A definition inside a comment is not code.
      if (view.code[at] === " " || allowReason(line)) continue;
      const kind = match[1].toUpperCase() === "TRIGGER" ? "trigger" : "function";
      const governed = ctx.registry.sqlObjects.some(entry => entry.kind === kind && entry.name.toLowerCase() === match[2].toLowerCase()
        && (!ctx.repo || entry.repo === ctx.repo));
      if (!governed) findings.push({ rule: "NG-R3-sql-object", severity: "block", start: at, end: at + match[0].length, message: M.r3(kind, match[2]) });
    }
    offset += line.length + 1;
  }
  let start = 0;
  for (let i = 0; i <= view.code.length; i += 1) {
    if (i !== view.code.length && view.code[i] !== ";") continue;
    findings.push(...sqlFindings(view, start, i, tablesOf(view.code, start, i), ctx, index => index));
    start = i + 1;
  }
  return findings;
}

function markerChecks(source) {
  const findings = [];
  let offset = 0;
  for (const line of source.split("\n")) {
    const at = line.search(/norm-allow:/);
    if (at >= 0 && allowReason(line) === "") findings.push({ rule: "NG-allow-no-reason", severity: "block", start: offset + at, end: offset + line.length, message: M.allow });
    offset += line.length + 1;
  }
  return findings;
}

/**
 * Columns the SQL rules judge: the registered coding columns plus every column whose live CHECK
 * constraint gives a closed value set (design 5.1: "约束或登记给出全集"), so the registry only has to
 * name the codes the database does not constrain.
 */
function catalogOf(registry, domains) {
  const catalog = [...registry.columns];
  if (!domains) return catalog;
  for (const [key, domain] of domains) {
    if (domain.closed && !domain.dropped && !registry.columns.some(entry => entry.table === domain.table && entry.column === domain.column)) {
      catalog.push({ table: domain.table, column: domain.column, category: key, kind: "fixed-enum" });
    }
  }
  return catalog;
}

/**
 * Findings for one source file. `schema` is the result of extractDomains() (or only its `domains`
 * Map); `repo` scopes the governance registry.
 */
export function checkSource(path, source, registry = DEFAULT_REGISTRY, schema = null, repo = "") {
  registry = validateRegistry(registry);
  if (!JUDGED(path)) return [];
  const domains = schema instanceof Map ? { domains: schema } : schema ?? { domains: new Map() };
  const ctx = { registry, domains: domains.domains, inventory: domains.inventory ?? null, repo, migration: MAIN_SQL.test(path),
    catalog: catalogOf(registry, domains.domains) };
  const raw = MAIN_JAVA.test(path) ? javaChecks(source, ctx) : MAIN_XML.test(path) ? xmlChecks(source, ctx) : MAIN_SQL.test(path) ? sqlFileChecks(source, ctx) : [];
  raw.push(...markerChecks(source));
  const unique = [];
  for (const finding of raw) {
    const line = lineAt(source, finding.start);
    // One report per rule and line: nested functions and repeated literals would otherwise repeat.
    if (unique.some(other => other.rule === finding.rule && lineAt(source, other.start) === line)) continue;
    const reason = allowReason(lineText(source, line));
    if (reason) continue;
    unique.push({ rule: finding.rule, severity: finding.severity, path, line, endLine: lineAt(source, finding.end),
      text: lineText(source, line).trim().slice(0, 200), message: finding.message });
  }
  return unique.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

// ---------- constraint domains (R6, R7 data) ----------

const COLUMN_REF = "[\\w\"]+(?:\\.[\\w\"]+)?";
const CAST = "(?:\\s*::\\s*[\\w\"]+(?:\\([^()]*\\))?)*";
const LITERAL = "'\\s*'";
const P_IN = new RegExp(`^(${COLUMN_REF})${CAST}\\s+(not\\s+)?in\\s*\\(\\s*${LITERAL}(?:\\s*,\\s*${LITERAL})*\\s*\\)${CAST}$`, "i");
const P_ANY = new RegExp(`^(${COLUMN_REF})${CAST}\\s*=\\s*any\\s*\\(\\s*array\\s*\\[\\s*${LITERAL}(?:\\s*,\\s*${LITERAL})*\\s*\\]${CAST}\\s*\\)$`, "i");
const P_CMP = new RegExp(`^(${COLUMN_REF})${CAST}\\s*(=|<>|!=)\\s*${LITERAL}${CAST}$`, "i");
const P_CMP_REVERSED = new RegExp(`^${LITERAL}${CAST}\\s*(=|<>|!=)\\s*(${COLUMN_REF})${CAST}$`, "i");

/** Splits `text` by `word` at parenthesis depth zero; the pieces keep their offset. */
function splitTop(text, word) {
  const pieces = [];
  const pattern = new RegExp(`\\b${word}\\b`, "gi");
  let depth = 0, start = 0, cursor = 0, match;
  while ((match = pattern.exec(text)) !== null) {
    for (; cursor < match.index; cursor += 1) {
      if (text[cursor] === "(") depth += 1;
      else if (text[cursor] === ")") depth -= 1;
    }
    if (depth === 0) { pieces.push({ text: text.slice(start, match.index), start }); start = match.index + match[0].length; }
  }
  pieces.push({ text: text.slice(start), start });
  return pieces.filter(piece => piece.text.trim());
}

/** Values of the string literals inside code[from, to). */
function literalValues(code, literals, from, to) {
  const values = [];
  for (let i = from; i < to; i += 1) {
    if (code[i] !== "'") continue;
    values.push(literals.get(i));
    const close = code.indexOf("'", i + 1);
    if (close < 0) break;
    i = close;
  }
  return values;
}

/**
 * Per-column allow/deny sets of a CHECK expression, or null when the expression is not a pure
 * conjunction of string comparisons on its columns (an OR across columns, a numeric comparison or a
 * function makes the domain unknowable from the text alone).
 */
function columnPredicates(code, from, to, literals) {
  const result = new Map();
  const merge = (column, allow, deny) => {
    const key = column.replace(/"/g, "").toLowerCase().replace(/^.*\./, "");
    if (!result.has(key)) result.set(key, { allow: new Set(), deny: new Set() });
    for (const value of allow) result.get(key).allow.add(value);
    for (const value of deny) result.get(key).deny.add(value);
  };
  for (const piece of splitTop(code.slice(from, to), "and")) {
    const text = piece.text.trim();
    const local = from + piece.start + (piece.text.length - piece.text.trimStart().length);
    if (text.startsWith("(") && closing(text, 0) === text.length - 1) {
      // A parenthesised group is an OR: it only closes a domain when every branch names the same column and excludes nothing.
      const group = new Map();
      let pure = true;
      for (const branch of splitTop(text.slice(1, -1), "or")) {
        const inner = columnPredicates(code, local + 1 + branch.start, local + 1 + branch.end, literals);
        if (!inner) { pure = false; break; }
        for (const [column, sets] of inner) {
          if (sets.deny.size) pure = false;
          if (!group.has(column)) group.set(column, new Set());
          for (const value of sets.allow) group.get(column).add(value);
        }
      }
      if (!pure || group.size !== 1) return null;
      for (const [column, values] of group) merge(column, values, []);
      continue;
    }
    let match = P_IN.exec(text), column, kind;
    if (match) { column = match[1]; kind = match[2] ? "deny" : "allow"; }
    else if ((match = P_CMP.exec(text))) { column = match[1]; kind = match[2] === "=" ? "allow" : "deny"; }
    else if ((match = P_CMP_REVERSED.exec(text))) { column = match[4]; kind = match[3] === "=" ? "allow" : "deny"; }
    else if ((match = P_ANY.exec(text))) { column = match[1]; kind = "allow"; }
    else return null;
    const values = literalValues(code, literals, local, local + text.length).filter(value => value !== undefined);
    if (!values.length) return null;
    merge(column, kind === "allow" ? values : [], kind === "deny" ? values : []);
  }
  return result;
}

function recordConstraint(schema, table, code, open, where, { name = "", column = null, autoNames = [], literals }) {
  const close = closing(code, open);
  if (close < 0) return;
  const predicates = columnPredicates(code, open + 1, close, literals);
  if (!predicates) return;
  for (const [columnName, sets] of predicates) {
    // An inline column check that names other columns is not a domain of the declared column.
    if (column !== null && columnName !== column) continue;
    const key = `${table}.${columnName}`;
    // A recreated table keeps the values its earlier definition accepted: migrations may still name them.
    if (!schema.records.has(key)) schema.records.set(key, { table, column: columnName, constraints: [], ever: new Set(schema.everCarry.get(key) ?? []) });
    schema.records.get(key).constraints.push({ name, autoNames, allow: [...sets.allow], deny: [...sets.deny], closing: sets.allow.size > 0, where, droppedBy: null });
  }
}

const compareMigrations = (a, b) => {
  const version = name => /^V(\d+)__/.exec(name)?.[1];
  const va = version(a), vb = version(b);
  if (va && vb) return Number(va) - Number(vb);
  if (va) return -1;
  if (vb) return 1;
  return a.localeCompare(b);
};

const columnsOf = (schema, table) => {
  if (!schema.inventory.has(table)) schema.inventory.set(table, new Set());
  return schema.inventory.get(table);
};

function applyStatement(schema, code, start, end, view, place) {
  const text = code.slice(start, end);
  const abs = index => start + index;
  const head = /^\s*([a-z]+)/i.exec(text)?.[1]?.toLowerCase();
  if (head === "drop") {
    const drop = /^\s*drop\s+table\s+(?:if\s+exists\s+)?([a-z_][\w. ]*)/i.exec(text);
    if (!drop) return;
    for (const name of drop[1].split(",").map(part => stripSchema(part.trim().split(/\s+/)[0]))) {
      schema.dropped.set(name, place.file);
      schema.inventory.delete(name);
      for (const record of schema.records.values()) {
        if (record.table !== name) continue;
        const values = liveValues(record);
        if (values) for (const value of values) record.ever.add(value);
        if (!record.dropped) record.dropped = place.file;
      }
    }
    return;
  }
  if (head === "create") {
    const create = /^\s*create\s+(?:temp(?:orary)?\s+)?table\s+(if\s+not\s+exists\s+)?([a-z_][\w.]*)\s*\(/i.exec(text);
    if (!create) return;
    const table = stripSchema(create[2]);
    // `CREATE TABLE IF NOT EXISTS` on a live table is skipped by PostgreSQL: the earlier definition stays.
    if (create[1] && schema.inventory.has(table) && !schema.dropped.has(table)) return;
    // A table created after a DROP starts over: nothing of the old definition survives, but the codes
    // its earlier definition accepted are remembered for migrations that still name them.
    schema.dropped.delete(table);
    schema.inventory.delete(table);
    for (const [key, record] of [...schema.records]) {
      if (record.table !== table) continue;
      if (record.ever.size) schema.everCarry.set(key, new Set(record.ever));
      schema.records.delete(key);
    }
    const columns = columnsOf(schema, table);
    const open = abs(create[0].length - 1);
    const close = closing(code, open);
    if (close < 0) return;
    for (const [from, to] of splitArgs(code, open + 1, close)) {
      const item = code.slice(from, to);
      const first = identifier(item);
      const named = /^\s*constraint\s+([a-z_]\w*)\s+check\b/i.exec(item);
      if (named) {
        recordConstraint(schema, table, code, from + item.indexOf("(", named[0].length - 1), place.at, { name: named[1], autoNames: [`${table}_check`], literals: view.literals });
        continue;
      }
      // An unnamed table-level `CHECK (…)` names its columns itself.
      if (first === "check") {
        recordConstraint(schema, table, code, from + item.indexOf("("), place.at, { autoNames: [`${table}_check`], literals: view.literals });
        continue;
      }
      if (CONSTRAINT_HEADS.has(first)) continue;
      columns.add(first);
      // The CHECK keyword of a column definition sits at depth zero; type lengths and defaults are already closed.
      let check = -1, depth = 0;
      for (let i = 0; i < item.length; i += 1) {
        if (item[i] === "(") depth += 1;
        else if (item[i] === ")") depth -= 1;
        else if (depth === 0 && wordAt(item, i, "check")) { check = i; break; }
      }
      if (check >= 0) recordConstraint(schema, table, code, from + item.indexOf("(", check), place.at, { autoNames: [`${table}_${first}_check`], column: first, literals: view.literals });
    }
    return;
  }
  if (head !== "alter") return;
  const alter = /^\s*alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([a-z_][\w.]*)/i.exec(text);
  if (!alter) return;
  let table = stripSchema(alter[1]);
  const ops = [];
  const collect = (pattern, kind) => { for (const m of text.matchAll(pattern)) ops.push({ index: m.index, kind, m }); };
  collect(/\badd\s+(?:constraint\s+([a-z_]\w*)\s+)?check\b/gi, "check");
  collect(/\badd\s+column\s+(?:if\s+not\s+exists\s+)?[a-z_]\w*\b[\s\S]*?\bcheck\b/gi, "column-check");
  collect(/\badd\s+(?!(?:constraint|primary|foreign|unique|exclude|check)\b)(?:column\s+)?(?:if\s+not\s+exists\s+)?[a-z_]\w*/gi, "add-column");
  collect(/\bdrop\s+constraint\s+(?:if\s+exists\s+)?([a-z_]\w*)/gi, "drop");
  collect(/\brename\s+column\s+([a-z_]\w*)\s+to\s+([a-z_]\w*)/gi, "rename-column");
  collect(/\brename\s+to\s+([a-z_]\w*)/gi, "rename-table");
  collect(/\bdrop\s+column\s+(?:if\s+exists\s+)?([a-z_]\w*)/gi, "drop-column");
  for (const op of ops.sort((a, b) => a.index - b.index)) {
    const m = op.m;
    if (op.kind === "check") {
      const paren = text.indexOf("(", m.index + m[0].length);
      recordConstraint(schema, table, code, abs(paren), place.at, m[1] !== undefined
        ? { name: m[1], autoNames: [`${table}_check`], literals: view.literals }
        : { autoNames: [`${table}_check`], literals: view.literals });
    } else if (op.kind === "column-check") {
      // `ADD COLUMN c type CHECK (...)`: a CONSTRAINT keyword in between means the ADD CHECK op already owns it.
      if (/\bconstraint\b/i.test(text.slice(m.index, m.index + m[0].length))) continue;
      const column = /^\s*add\s+column\s+(?:if\s+not\s+exists\s+)?([a-z_]\w*)/i.exec(m[0])[1];
      recordConstraint(schema, table, code, abs(text.indexOf("(", m[0].length - 1 + m.index)), place.at, { autoNames: [`${table}_${column.toLowerCase()}_check`], column, literals: view.literals });
    } else if (op.kind === "add-column") {
      columnsOf(schema, table).add(identifier(m[0].replace(/^\s*add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?/i, "")));
    } else if (op.kind === "drop") {
      const name = m[1].toLowerCase();
      for (const record of schema.records.values()) {
        if (record.table !== table) continue;
        for (const constraint of record.constraints) {
          if (!constraint.droppedBy && (constraint.name.toLowerCase() === name || constraint.autoNames.includes(name))) constraint.droppedBy = place.file;
        }
      }
    } else if (op.kind === "rename-column") {
      const from = m[1].toLowerCase(), to = m[2].toLowerCase();
      const columns = schema.inventory.get(table);
      if (columns?.has(from)) { columns.delete(from); columns.add(to); }
      const key = `${table}.${from}`, moved = `${table}.${to}`;
      if (schema.records.has(key)) { schema.records.get(key).column = to; schema.records.set(moved, schema.records.get(key)); schema.records.delete(key); }
    } else if (op.kind === "rename-table") {
      const from = table, to = m[1].toLowerCase();
      if (schema.inventory.has(from)) { schema.inventory.set(to, schema.inventory.get(from)); schema.inventory.delete(from); }
      if (schema.dropped.has(from)) { schema.dropped.set(to, schema.dropped.get(from)); schema.dropped.delete(from); }
      for (const [key, record] of [...schema.records]) {
        if (record.table !== from) continue;
        record.table = to;
        schema.records.set(`${record.table}.${record.column}`, record);
        schema.records.delete(key);
      }
      table = to;
    } else if (op.kind === "drop-column") {
      schema.inventory.get(table)?.delete(m[1].toLowerCase());
      schema.records.delete(`${table}.${m[1].toLowerCase()}`);
    }
  }
}

/** Values a column may hold under the constraints alive so far, or null when only exclusions are alive. */
function liveValues(record) {
  const alive = record.constraints.filter(constraint => !constraint.droppedBy);
  const closing = alive.filter(constraint => constraint.closing);
  if (!closing.length) return null;
  const denied = new Set(alive.flatMap(constraint => constraint.deny));
  return closing[0].allow.filter(value => closing.every(constraint => constraint.allow.includes(value)) && !denied.has(value));
}

/**
 * Schema facts read from the Flyway migrations in version order:
 *   domains    Map(`table.column` → { table, column, closed, values, sources, ever?, dropped? }): `closed`
 *              is false when only exclusions (`<>`, `NOT IN`) are alive, `sources` lists the closing
 *              constraints, `ever` every value valid at some migration version;
 *   inventory  Map(table → Set(columns)) of the final schema;
 *   errors     unreadable files.
 */
export function extractDomains(migDir) {
  const schema = { records: new Map(), inventory: new Map(), dropped: new Map(), everCarry: new Map() };
  const errors = [];
  if (!existsSync(migDir)) return { domains: new Map(), inventory: schema.inventory, errors };
  const files = readdirSync(migDir).filter(name => /\.sql$/i.test(name)).sort(compareMigrations);
  for (const file of files) {
    let source;
    try { source = readFileSync(join(migDir, file), "utf8"); } catch (error) { errors.push(`${file}: ${error.message}`); continue; }
    const view = sqlView(source);
    let start = 0;
    for (let i = 0; i <= view.code.length; i += 1) {
      if (i !== view.code.length && view.code[i] !== ";") continue;
      const statement = view.code.slice(start, i);
      if (statement.trim()) applyStatement(schema, view.code, start, i, view, { file, at: `${file}:${lineAt(source, start + statement.search(/\S/))}` });
      start = i + 1;
    }
    // Values valid after this file: a later migration may retire codes that this one still names.
    for (const record of schema.records.values()) {
      if (schema.dropped.has(record.table)) continue;
      const values = liveValues(record);
      if (values) for (const value of values) record.ever.add(value);
    }
  }
  const domains = new Map();
  for (const [key, record] of schema.records) {
    const values = liveValues(record);
    const domain = { table: record.table, column: record.column, closed: values !== null, values: values ?? [],
      sources: record.constraints.filter(constraint => !constraint.droppedBy && constraint.closing).map(constraint => constraint.where) };
    if (values) domain.ever = [...record.ever];
    if (schema.dropped.has(record.table)) domain.dropped = schema.dropped.get(record.table);
    domains.set(key, domain);
  }
  return { domains, inventory: schema.inventory, errors };
}

// ---------- R6: enums versus constraint domains ----------

/** Source file name (without .java) of the top-level type that holds a possibly nested enum. */
const typeFileOf = fqn => fqn.split(".").find(part => /^[A-Z]/.test(part)) ?? fqn.split(".").pop();

/**
 * Enums declared in Java source (nested ones included): fully qualified name, declaration line,
 * constant names and wire values (the first constructor string, else the constant name).
 */
export function enumsIn(source) {
  const { code } = lex(source);
  const types = [];
  const declaration = /\b(class|interface|record|enum)\s+([A-Za-z_$][\w$]*)[^{;]*\{/g;
  let match;
  while ((match = declaration.exec(code)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = closing(code, open);
    if (close >= 0) types.push({ kind: match[1], name: match[2], at: match.index, open, close });
  }
  const pkg = /\bpackage\s+([\w.]+)\s*;/.exec(source)?.[1] ?? "";
  return types.filter(type => type.kind === "enum").map(type => {
    const names = [], wires = [];
    // The first top-level semicolon ends the constant list; fields and methods follow.
    let end = type.close, depth = 0;
    for (let i = type.open + 1; i < type.close; i += 1) {
      if (code[i] === "(" || code[i] === "{" || code[i] === "[") depth += 1;
      else if (code[i] === ")" || code[i] === "}" || code[i] === "]") depth = Math.max(0, depth - 1);
      else if (depth === 0 && code[i] === ";") { end = i; break; }
    }
    for (const [from, to] of splitArgs(code, type.open + 1, end)) {
      const piece = source.slice(from, to);
      const literal = /"((?:[^"\\\n]|\\.)*)"/.exec(piece);
      const name = /([A-Za-z_$][\w$]*)/.exec(piece.replace(/@[\w.]+\s*(?:\([^()]*\))?\s*/, ""));
      if (!name) continue;
      names.push(name[1]);
      wires.push(literal ? JSON.parse(literal[0]) : name[1]);
    }
    const parents = types.filter(other => other !== type && other.open < type.open && other.close > type.close)
      .sort((a, b) => a.open - b.open).map(other => other.name);
    return { name: type.name, fqn: [pkg, ...parents, type.name].filter(Boolean).join("."), line: lineAt(source, type.at),
      endLine: lineAt(source, type.close), names, wires };
  });
}

/** NG-R6 findings for the enums of `repo` linked in the registry; `notes` collects links whose enum is absent. */
export function checkEnumDomains(repo, files, domains, registry = DEFAULT_REGISTRY, notes = []) {
  registry = validateRegistry(registry);
  const links = registry.links.filter(link => link.repo === repo);
  const wanted = new Set(links.map(link => typeFileOf(link.enum)));
  const enums = new Map();
  for (const [path, source] of files) {
    if (!MAIN_JAVA.test(path) || !wanted.has(path.split("/").pop().replace(/\.java$/, ""))) continue;
    for (const item of enumsIn(source)) enums.set(item.fqn, { ...item, path, source });
  }
  const findings = [];
  for (const link of links) {
    const item = enums.get(link.enum);
    if (!item) { notes.push(`登记表链接的枚举 ${link.enum} 不在 ${repo} 的主代码中，NG-R6 未判定`); continue; }
    if (allowReason(lineText(item.source, item.line))) continue;
    const name = link.enum.split(".").pop();
    // How a constant reaches the column is a per-enum fact: constructor string (default), the name, or the lower-cased name.
    const wires = link.wire === "lower-name" ? item.names.map(constant => constant.toLowerCase()) : link.wire === "name" ? item.names : item.wires;
    const domain = domains.get(`${link.table}.${link.column}`);
    if (!domain || domain.dropped || !domain.closed) {
      findings.push({ rule: "NG-R6-unresolved", severity: "warn", path: "registry.json", line: 0, endLine: 0, text: link.enum, message: M.r6Unresolved(name, link) });
      continue;
    }
    const extra = [...new Set(wires)].filter(wire => !domain.values.includes(wire));
    const missing = domain.values.filter(value => !wires.includes(value));
    if (extra.length || (link.relation === "exact" && missing.length)) {
      findings.push({ rule: "NG-R6-enum-domain", severity: "block", path: item.path, line: item.line, endLine: item.endLine, text: wires.join(", "), message: M.r6(name, link, extra, missing, domain) });
    }
  }
  return findings;
}

// ---------- repository plumbing ----------

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + (result.stderr || "").trim());
  return result.stdout;
}
const tryGit = (cwd, args) => { try { return git(cwd, args).trim(); } catch { return ""; } };
const realPath = path => { try { return realpathSync(path); } catch { return path; } };
const read = file => { try { return readFileSync(file, "utf8"); } catch { return null; } };

/** Findings for one repository in the requested mode, plus NG-R6 over the whole repository. */
export function checkRepo(dir, mode, registry = DEFAULT_REGISTRY, migrationsDir = null, repoName = null, notes = []) {
  const root = realpathSync(git(dir, ["rev-parse", "--show-toplevel"]).trim());
  const repo = repoName ?? (basename(realPath(resolve(dir))) === basename(resolve(dir)) ? basename(root) : basename(resolve(dir)));
  registry = validateRegistry(registry);
  let domains = new Map(), inventory = null;
  if (migrationsDir) {
    const extracted = extractDomains(migrationsDir);
    domains = extracted.domains;
    inventory = extracted.inventory;
    if (!existsSync(migrationsDir)) notes.push(`迁移目录不存在（${migrationsDir}），NG-R6 / NG-R7 未判定`);
    for (const error of extracted.errors) notes.push(`迁移读取失败：${error}`);
  } else notes.push("未指定迁移目录，NG-R6 / NG-R7 未判定");
  const collect = (path, source) => checkSource(path, source, registry, { domains, inventory }, repo);
  const findings = [];
  let scope;
  if (mode.kind === "all") {
    // Tracked files only: a stray nested checkout (worktrees, prototypes) must not be judged as this repository.
    for (const path of git(root, ["ls-files", "-z"]).split("\0").filter(JUDGED)) {
      const source = read(join(root, path));
      if (source !== null) findings.push(...collect(path, source));
    }
    scope = "全部受控主代码";
  } else {
    let diffText, readAt, untracked = [];
    if (mode.kind === "staged") {
      diffText = git(root, ["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "-M", "--diff-filter=ACMR"]);
      readAt = path => git(root, ["show", ":" + path]);
      scope = "暂存区新增行";
    } else {
      const ref = mode.base ?? ["origin/master", "origin/main", "HEAD"].find(name => tryGit(root, ["rev-parse", "--verify", "--quiet", name + "^{commit}"]));
      if (!ref) throw new Error(`${repo}: 找不到比较基线，请用 --base 指定`);
      const base = tryGit(root, ["merge-base", ref, "HEAD"]) || ref;
      diffText = git(root, ["diff", "-U0", "--no-color", "--no-ext-diff", "-M", "--diff-filter=ACMR", base]);
      readAt = path => read(join(root, path)) ?? "";
      untracked = git(root, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter(path => JUDGED(path) && !path.startsWith(".worktrees/"));
      scope = `相对 ${ref}（merge-base ${base.slice(0, 12)}）的新增行与未跟踪文件`;
    }
    const added = new Map();
    for (const { path, line } of addedLines(diffText)) {
      if (!added.has(path)) added.set(path, new Set());
      added.get(path).add(line);
    }
    const touches = finding => { for (let line = finding.line; line <= finding.endLine; line += 1) if (added.get(finding.path)?.has(line)) return true; return false; };
    for (const path of added.keys()) {
      if (!JUDGED(path)) continue;
      findings.push(...collect(path, readAt(path)).filter(touches));
    }
    for (const path of untracked) { const source = read(join(root, path)); if (source !== null) findings.push(...collect(path, source)); }
  }
  // NG-R6 is a whole-repository judgement: the mismatch stays until the enum or the constraint changes, whoever touches the file.
  const simpleNames = new Set(registry.links.filter(link => link.repo === repo).map(link => typeFileOf(link.enum)));
  if (simpleNames.size) {
    const files = git(root, ["ls-files", "-z", "--", "src/main/java"]).split("\0")
      .filter(path => MAIN_JAVA.test(path) && simpleNames.has(path.split("/").pop().replace(/\.java$/, "")))
      .map(path => [path, read(join(root, path))]).filter(([, source]) => source !== null);
    findings.push(...checkEnumDomains(repo, files, domains, registry, notes));
  }
  return { repo, root, scope, findings: findings.map(finding => ({ ...finding, repo })) };
}

// ---------- reporting ----------

function format(finding, ruleFile) {
  return [
    `[${finding.rule}] ${finding.severity === "block" ? "阻断" : "提示"} ${finding.repo}:${finding.path}${finding.line ? ":" + finding.line : ""}`,
    `  ${finding.text}`,
    `  问题：${finding.message}`,
    `  依据：编码归一${ruleFile ? `（详见 ${ruleFile}）` : ""}；类型：静态检查；指纹：${fingerprint(finding)}`,
  ].join("\n");
}

function parseArgs(argv) {
  const options = { repos: [], mode: { kind: "base" }, strict: false, json: false, registry: null, migrations: null, repoName: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => { if (argv[i + 1] === undefined) throw new Error(`${arg} 缺少参数值`); return argv[++i]; };
    if (arg === "--repo") options.repos.push(value());
    else if (arg === "--staged") options.mode = { kind: "staged" };
    else if (arg === "--all") options.mode = { kind: "all" };
    else if (arg === "--base") options.mode = { kind: "base", base: value() };
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--registry") options.registry = resolve(value());
    else if (arg === "--migrations") options.migrations = resolve(value());
    else if (arg === "--repo-name") options.repoName = value();
    else throw new Error("未知参数 " + arg);
  }
  if (!options.repos.length) options.repos.push(process.cwd());
  return options;
}

export function main(argv, today) {
  let options;
  const usage = "Usage: node src/tools/check-code-normalization.mjs [--repo <dir>]... [--staged | --base <ref> | --all] [--strict] [--json] [--registry <file>] [--migrations <dir>] [--repo-name <name>]";
  try { options = parseArgs(argv); } catch (error) { console.error(LABEL + " " + error.message); console.error(usage); return 2; }
  const settings = profileSection("codeNormalization");
  const registryPath = options.registry ?? resolveProfilePath(settings.registry);
  const migrations = options.migrations ?? resolveProfilePath(settings.migrations);
  let registry;
  if (registryPath) {
    try { registry = validateRegistry(JSON.parse(read(registryPath) ?? "null")); }
    catch (error) { console.error(`${LABEL} 登记表 ${registryPath} 无法使用：${error.message}`); return 2; }
  } else {
    registry = DEFAULT_REGISTRY;
  }
  try {
    const { entries, errors } = loadExceptions(undefined, today);
    const notes = [];
    if (!registryPath) notes.push("未配置 checks.codeNormalization.registry，登记表中的规则未覆盖（使用空登记表）");
    const results = options.repos.map(dir => checkRepo(resolve(dir), options.mode, registry, migrations, options.repoName, notes));
    const findings = results.flatMap(result => result.findings).filter(finding => !entries.some(entry =>
      entry.rule === finding.rule && entry.repo === finding.repo && entry.path === finding.path && entry.fingerprint === fingerprint(finding)));
    if (!registry.links.length) notes.push("登记表没有强链接，NG-R6 未覆盖任何编码类别");
    const blocking = findings.filter(finding => finding.severity === "block" || options.strict);
    if (options.json) {
      console.log(JSON.stringify({ results: results.map(({ repo, scope }) => ({ repo, scope })), findings, exceptionErrors: errors, notes }, null, 2));
    } else {
      for (const error of errors) console.error(LABEL + " " + error);
      for (const note of notes) console.error(LABEL + " " + note);
      for (const finding of findings) console.error(format(finding, settings.ruleFile));
      for (const result of results) {
        const own = findings.filter(finding => finding.repo === result.repo);
        const block = own.filter(finding => finding.severity === "block").length;
        console.error(`${LABEL} ${result.repo}（${result.scope}）：阻断 ${block}，提示 ${own.length - block}`);
      }
      if (blocking.length) {
        const ruleHint = settings.ruleFile ? `（${settings.ruleFile}）` : "";
        const exceptionHint = settings.exceptionsReadme ? `按 ${settings.exceptionsReadme} 登记例外` : "按项目流程登记例外";
        console.error(`${LABEL} 请按项目规则修改${ruleHint}；确需豁免在同一行写 norm-allow: 原因，存量与值域不一致${exceptionHint}。`);
      }
    }
    return blocking.length || errors.length ? 1 : 0;
  } catch (error) {
    console.error(LABEL + " " + error.message);
    return 2;
  }
}

const invokedDirectly = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
