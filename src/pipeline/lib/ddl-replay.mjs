// 离线 Flyway 迁移回放器：按版本号顺序回放 V*.sql 与 V*.java，产出与 pg_catalog 导出同构的表结构模型。
import fs from 'node:fs';
import path from 'node:path';
import { lexSql } from './sql-lex.mjs';
import { isSig } from './sqlscan.mjs';
import { lexJava } from './java-lex.mjs';
import { readText, lineStarts, lineOf } from './util.mjs';
import { Cur, normSp, normIdent, displayType } from './sql-parse.mjs';
import { createModel, src, dmlTargets, findConstraint } from './ddl-model.mjs';
import { createStmt, dropStmt, commentStmt } from './ddl-create.mjs';
import { alterTable } from './ddl-alter.mjs';

const VER_RE = /^V(\d+)__/;

// PG18 把 NOT NULL 也记成命名约束 <表>_<列>_not_null；回放模型只在列上记 notNull，这里按命名规则反查
function notNullColumnOf(t, cname) {
  for (const cn of t.order) {
    if (cname === `${t.name}_${cn}_not_null`) return cn;
  }
  return '';
}
function notNullConstraintExists(t, cname) {
  const cn = notNullColumnOf(t, cname);
  return !!cn && !!t.columns[cn]?.notNull;
}
// 改名后的 NOT NULL 约束名对不上旧列名时，PG 会报错；回放模型只在列上留痕
function renameNotNullConstraint(t, from, to) {
  const cn = notNullColumnOf(t, from);
  if (!cn) return;
  const col = t.columns[cn];
  col.notNullName = to;
}

function splitTopStatements(tokens) {
  const stmts = [];
  let cur = [];
  for (const t of tokens) {
    if (t.kind === 'punct' && t.v === ';' && t.body === 0) {
      if (cur.length) { stmts.push(cur); cur = []; }
      continue;
    }
    cur.push(t);
  }
  if (cur.length) stmts.push(cur);
  return stmts;
}

function firstSentence(s) {
  let out = s.trim().replace(/^-+\s*/, '').trim();
  for (const sep of ['。', '；', '. ', '; ']) {
    if (out.includes(sep)) { out = out.split(sep)[0] + (sep === '。' ? '。' : ''); break; }
  }
  out = out.replace(/[;.,，。 ]+$/, '');
  return out.length > 160 ? `${out.slice(0, 160)}…` : out;
}

// 抽每个 CREATE TABLE 前面的注释首句，跟 docs/tools/gen-data-dictionary.py 保持一致
function extractPreComments(text) {
  const map = new Map();
  const block = [];
  for (const rawLine of text.split('\n')) {
    const s = rawLine.trim();
    if (s.startsWith('--')) {
      const t = s.replace(/^-+/, '').trim();
      if (t && !/^[=\-]+$/.test(t) && !/^\d+\.\s/.test(t)) block.push(t);
      continue;
    }
    const m = /^create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?([a-z0-9_]+)/i.exec(s);
    if (m) {
      if (block.length) map.set(m[1].toLowerCase(), firstSentence(block.join(' ')));
      block.length = 0;
      continue;
    }
    if (s) block.length = 0;
  }
  return map;
}

function dispatchStmt(st, sigs, text, starts, file, extraTag = '') {
  if (!sigs.length) return;
  const line = lineOf(starts, sigs[0].start);
  const where = { file, line, tag: extraTag };
  const h0 = sigs[0].kind === 'ident' ? sigs[0].v.toLowerCase() : '';
  const cur = new Cur(sigs, text, starts);
  if (h0 === 'create') return createStmt(st, cur, where);
  if (h0 === 'alter') {
    const h1 = sigs[1]?.kind === 'ident' ? sigs[1].v.toLowerCase() : '';
    if (h1 === 'table') return alterTable(st, cur, where);
    st.otherStatements[`alter ${h1}`] = (st.otherStatements[`alter ${h1}`] || 0) + 1;
    return;
  }
  if (h0 === 'drop') return dropStmt(st, cur, where);
  if (h0 === 'comment') return commentStmt(st, cur, where);
  if (h0 === 'do') return replayDoBlock(st, sigs, text, starts, file, line);
  if (['insert', 'update', 'delete', 'with', 'truncate', 'merge'].includes(h0)) {
    const targets = dmlTargets(sigs, starts);
    for (const tg of targets) st.dataFixes.push({ ...tg, file });
    return;
  }
  if (['set', 'lock', 'analyze', 'select', 'revoke', 'grant', 'perform'].includes(h0)) {
    st.otherStatements[h0] = (st.otherStatements[h0] || 0) + 1;
    return;
  }
  st.unhandled.push({ s: src(where), detail: `未处理顶层语句 '${h0}'` });
}

// 处理 DO $$ ... $$：
//  1) 块内直接写的 DDL（如 V97 ADD CONSTRAINT、V136 RENAME CONSTRAINT、V137 ALTER COLUMN TYPE）按子语句回放；
//  2) EXECUTE format(...) 里的分区建表、ARRAY 循环建触发器（V112）、按 LIKE 删约束（V128）做有限展开并留痕；
//  3) 其余带 DDL 的 EXECUTE 记入 dynamicBlocks[unreplayed]，绝不静默跳过。
function replayDoBlock(st, sigs, text, starts, file, startLine) {
  const body = sigs.filter((t) => t.body > 0);
  if (!body.length) return;
  const bodyText = text.slice(body[0].start, body[body.length - 1].end);

  // 1) 切分块内以 ; 结束的子语句，找其中直接写的 DDL（排除 EXECUTE 里的字符串）
  let sub = [];
  const flushSub = () => {
    if (!sub.length) return;
    // 子语句形如 IF … THEN <DDL> / ELSE <DDL> / BEGIN <DDL>：从第一个 DDL 关键字起回放
    for (let i = 0; i < sub.length; i++) {
      if (sub[i].kind !== 'ident') continue;
      const w = sub[i].v.toLowerCase();
      const w1 = sub[i + 1]?.kind === 'ident' ? sub[i + 1].v.toLowerCase() : '';
      const isDdl = (w === 'alter' && w1 === 'table')
        || (w === 'create' && ['table', 'index', 'unique', 'trigger', 'or', 'constraint'].includes(w1))
        || (w === 'drop' && ['table', 'index', 'trigger'].includes(w1));
      if (!isDdl) continue;
      const stmtText = normSp(text.slice(sub[i].start, sub[sub.length - 1].end));
      const stmtLine = lineOf(starts, sub[i].start);
      // IF NOT EXISTS(…pg_constraint…) THEN ADD CONSTRAINT n：约束已在 → 条件为假，跳过
      const addM = /^alter\s+table\s+(?:if\s+exists\s+)?(?:public\.)?([a-z0-9_]+)\s+add\s+constraint\s+([a-z0-9_]+)/i.exec(stmtText);
      if (addM && st.tables[addM[1].toLowerCase()] && findConstraint(st.tables[addM[1].toLowerCase()], addM[2].toLowerCase())) {
        st.dynamicBlocks.push({ file, line: stmtLine, status: 'skipped', reason: `约束 ${addM[2]} 已存在`, kind: 'conditional-add-constraint' });
        break;
      }
      // IF EXISTS(…pg_constraint…) THEN RENAME CONSTRAINT a TO b：约束不在 → 条件为假，跳过
      const renM = /^alter\s+table\s+(?:public\.)?([a-z0-9_]+)\s+rename\s+constraint\s+([a-z0-9_]+)\s+to\s+([a-z0-9_]+)/i.exec(stmtText);
      if (renM) {
        const tt = st.tables[renM[1].toLowerCase()];
        const fromC = renM[2].toLowerCase();
        const toC = renM[3].toLowerCase();
        if (!tt || (!findConstraint(tt, fromC) && !notNullConstraintExists(tt, fromC))) {
          st.dynamicBlocks.push({ file, line: stmtLine, status: 'skipped', reason: `约束 ${fromC} 不存在`, kind: 'conditional-rename-constraint' });
          break;
        }
        if (tt && !findConstraint(tt, fromC)) {
          renameNotNullConstraint(tt, fromC, toC);
          st.dynamicBlocks.push({ file, line: stmtLine, status: 'applied', kind: 'rename-not-null-constraint', table: tt.name, from: fromC, to: toC });
          break;
        }
      }
      dispatchStmt(st, sub.slice(i), text, starts, file, 'DO');
      st.dynamicBlocks.push({ file, line: stmtLine, status: 'applied', kind: 'static-ddl-in-do', snippet: stmtText.slice(0, 140) });
      break;
    }
    sub = [];
  };
  for (const t of body) {
    if (t.kind === 'punct' && t.v === ';') flushSub();
    else sub.push(t);
  }
  flushSub();

  // 2) 检查块内 EXECUTE 字符串
  const arrayTargets = [];
  const arrMatch = /ARRAY\s*\[([^\]]+)\]/i.exec(bodyText);
  if (arrMatch) {
    for (const m of arrMatch[1].matchAll(/'([a-z0-9_]+)'/gi)) arrayTargets.push(m[1].toLowerCase());
  }
  for (let i = 0; i < body.length; i++) {
    if (body[i].kind !== 'ident' || body[i].v.toLowerCase() !== 'execute') continue;
    // 取本 EXECUTE 语句到 ; 为止里的第一个字符串字面量
    let sqlStr = '';
    for (let j = i + 1; j < body.length; j++) {
      if (body[j].kind === 'punct' && body[j].v === ';') break;
      if (body[j].kind === 'str') { sqlStr = body[j].v.slice(1, -1).replace(/''/g, "'"); break; }
    }
    if (!sqlStr) continue;
    const execLine = lineOf(starts, body[i].start);
    const hasDdl = /\b(create\s+table|alter\s+table|drop\s+table|create\s+(or\s+replace\s+)?trigger|create\s+(unique\s+)?index|drop\s+constraint|drop\s+index)\b/i.test(sqlStr);
    if (!hasDdl) {
      // 动态 DML（表名靠参数拼出来）：只登记，供血缘文档引用
      const dm = /\b(insert\s+into|update|delete\s+from)\s+([a-z0-9_]+)/i.exec(sqlStr);
      if (dm) st.dynamicBlocks.push({ file, line: execLine, status: 'dml', kind: 'dynamic-dml', verb: normSp(dm[1]), table: dm[2].toLowerCase(), snippet: normSp(sqlStr).slice(0, 120) });
      continue;
    }

    if (/partition\s+of/i.test(sqlStr)) {
      const pm = /partition\s+of\s+([a-z0-9_%]+)/i.exec(sqlStr);
      const parents = pm && pm[1] === '%I' ? arrayTargets : (pm ? [pm[1].toLowerCase()] : []);
      st.dynamicPartitions.push({ file, line: execLine, parents, snippet: normSp(sqlStr).slice(0, 140) });
      continue;
    }
    // V112: FOREACH relation IN ARRAY [...] EXECUTE format('CREATE OR REPLACE TRIGGER ... ON %I ...', relation)
    if (/create\s+(or\s+replace\s+)?trigger\b[\s\S]*\bon\s+%I\b/i.test(sqlStr) && arrayTargets.length) {
      for (const rel of arrayTargets) {
        const concrete = sqlStr.replace(/%I/g, rel);
        replayInlineSql(st, concrete, file, execLine, 'DO-expanded');
      }
      st.dynamicBlocks.push({ file, line: execLine, status: 'expanded', kind: 'trigger-loop', targets: arrayTargets, snippet: normSp(sqlStr).slice(0, 140) });
      continue;
    }
    // V128: SELECT conname ... LIKE '%needle%' -> EXECUTE format('ALTER TABLE tbl DROP CONSTRAINT %I', ...)
    const dropCk = /alter\s+table\s+([a-z0-9_]+)\s+drop\s+constraint\s+%I/i.exec(sqlStr);
    if (dropCk) {
      const tbl = st.tables[dropCk[1].toLowerCase()];
      const likeM = /pg_get_constraintdef\([^)]+\)\s+like\s+'%([^%']+)%'/i.exec(bodyText);
      if (tbl && likeM) {
        // SELECT … LIMIT 1：PG 只删第一条命中的约束
        const needle = likeM[1].toLowerCase();
        const hitIdx = tbl.checks.findIndex((c) => c.expr.toLowerCase().includes(needle));
        if (hitIdx >= 0) tbl.checks.splice(hitIdx, 1);
        st.dynamicBlocks.push({ file, line: execLine, status: hitIdx >= 0 ? 'expanded' : 'skipped', kind: 'drop-check-by-like',
          table: tbl.name, needle, dropped: hitIdx >= 0 ? 1 : 0 });
        continue;
      }
    }
    st.dynamicBlocks.push({ file, line: execLine, status: 'unreplayed', snippet: normSp(sqlStr).slice(0, 160) });
  }
  // 同时记块内 DML 写表（仅统计，供文档⑤使用）
  for (const tg of dmlTargets(body, starts)) st.dataFixes.push({ ...tg, file, inDo: true });
  void startLine;
}

function replayInlineSql(st, sqlText, file, origLine, tag) {  const { tokens } = lexSql(sqlText);
  const starts = lineStarts(sqlText);
  for (const raw of splitTopStatements(tokens)) {
    const sigs = raw.filter(isSig);
    if (!sigs.length) continue;
    const h0 = sigs[0].kind === 'ident' ? sigs[0].v.toLowerCase() : '';
    const cur = new Cur(sigs, sqlText, starts);
    const where = { file, line: origLine, tag };
    if (h0 === 'create') createStmt(st, cur, where);
    else if (h0 === 'alter' && sigs[1]?.v?.toLowerCase() === 'table') alterTable(st, cur, where);
    else if (h0 === 'drop') dropStmt(st, cur, where);
  }
}

// 从 Java 迁移里抽出持久 DDL（合并同表达式内 "..." + "..."，忽略 CREATE TEMP TABLE 与同文件里自建自删的临时表）
function replayJavaMigration(st, absPath, file) {
  const text = readText(absPath);
  const starts = lineStarts(text);
  const { toks, strings } = lexJava(text);
  // 把相邻以 '+' 连接的字符串字面量合并为一条 SQL 候选
  const byStart = new Map(strings.map((s) => [s.start, s]));
  const exprs = [];
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].k !== 'str') continue;
    const first = byStart.get(toks[i].start);
    if (!first) continue;
    let combined = first.value;
    let j = i;
    while (toks[j + 1]?.k === 'p' && toks[j + 1].v === '+' && toks[j + 2]?.k === 'str') {
      const nx = byStart.get(toks[j + 2].start);
      if (!nx) break;
      combined += nx.value;
      j += 2;
    }
    exprs.push({ line: lineOf(starts, first.start), value: combined });
    i = j;
  }
  const applied = [];
  const skipped = [];
  for (const e of exprs) {
    const s = e.value.trim();
    if (/^create\s+temp\s+table\b/i.test(s)) { skipped.push({ line: e.line, reason: 'temp-table', snippet: normSp(s).slice(0, 80) }); continue; }
    if (/^(create\s+table|alter\s+table|create\s+(unique\s+)?index|drop\s+table)\b/i.test(s)) {
      if (/\b(disable|enable)\s+trigger\b/i.test(s)) { skipped.push({ line: e.line, reason: 'trigger-toggle', snippet: normSp(s).slice(0, 80) }); continue; }
      // 跳过只写了一半带变量拼接的（如 "CREATE TABLE IF NOT EXISTS " + PROGRESS_TABLE），由下方记录为 dynamic
      if (/^(create\s+table(\s+if\s+not\s+exists)?|drop\s+table(\s+if\s+exists)?)\s*$/i.test(s)) {
        skipped.push({ line: e.line, reason: 'dynamic-table-name', snippet: normSp(s).slice(0, 80) });
        continue;
      }
      replayInlineSql(st, s, file, e.line, 'java-migration');
      applied.push({ line: e.line, snippet: normSp(s).slice(0, 120) });
    }
  }
  st.javaMigrations = st.javaMigrations || [];
  st.javaMigrations.push({ file, applied, skipped });
}

export function replayMigrations(migDir, javaMigDir = null) {
  const st = createModel();
  st.javaMigrations = [];
  const entries = [];
  for (const f of fs.readdirSync(migDir)) {
    const m = VER_RE.exec(f);
    if (m && f.endsWith('.sql')) entries.push({ ver: Number(m[1]), kind: 'sql', file: f, abs: path.join(migDir, f) });
  }
  if (javaMigDir && fs.existsSync(javaMigDir)) {
    for (const f of fs.readdirSync(javaMigDir)) {
      const m = VER_RE.exec(f);
      if (m && f.endsWith('.java')) entries.push({ ver: Number(m[1]), kind: 'java', file: f, abs: path.join(javaMigDir, f) });
    }
  }
  entries.sort((a, b) => a.ver - b.ver || (a.kind === 'sql' ? -1 : 1));

  const preComments = new Map();
  for (const e of entries) {
    if (e.kind === 'sql') {
      const text = readText(e.abs);
      for (const [tbl, desc] of extractPreComments(text)) {
        if (!preComments.has(tbl)) preComments.set(tbl, desc);
      }
      const { tokens } = lexSql(text);
      const starts = lineStarts(text);
      for (const raw of splitTopStatements(tokens)) {
        dispatchStmt(st, raw.filter(isSig), text, starts, e.file);
      }
    } else {
      replayJavaMigration(st, e.abs, e.file);
    }
  }

  // 把静态建的分区子表归并到父表，不在主表清单里单列（与 data-dictionary.md 同口径）
  const partitionsByParent = new Map();
  const liveTables = {};
  for (const [name, t] of Object.entries(st.tables)) {
    if (t.partitionOf) {
      if (!partitionsByParent.has(t.partitionOf)) partitionsByParent.set(t.partitionOf, []);
      partitionsByParent.get(t.partitionOf).push({ name, bound: t.partitionBound, createdIn: t.createdIn });
      continue;
    }
    liveTables[name] = t;
  }

  // 补默认说明（数据库 COMMENT 优先，其次建表前注释首句）
  const tables = Object.values(liveTables)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => {
      const pkSet = new Set(t.pk || []);
      const columns = t.order.map((cn) => {
        const c = t.columns[cn];
        const hasDefault = c.default !== null && c.default !== undefined && !/^null$/i.test(String(c.default));
        return {
          name: c.name,
          type: c.type.text,
          displayType: displayType(c.type),
          typeInfo: c.type,
          notNull: !!(c.notNull || pkSet.has(c.name)),
          default: c.identity ? 'IDENTITY' : (c.generated ? 'GENERATED' : (hasDefault ? c.default : null)),
          generatedExpr: c.generated || null,
          identity: c.identity || null,
          generated: c.generated || null,
          comment: c.comment || '',
          addedIn: c.addedIn || t.createdIn,
          ...(c.renamed ? { renamed: c.renamed } : {}),
          ...(c.typeHistory ? { typeHistory: c.typeHistory } : {}),
        };
      });
      return {
        name: t.name,
        createdIn: t.createdIn,
        comment: t.comment || preComments.get(t.name) || '',
        commentSource: t.comment ? 'COMMENT' : (preComments.has(t.name) ? 'migration-header' : ''),
        partitionBy: t.partitionBy,
        partitionKey: t.partitionKey,
        partitions: partitionsByParent.get(t.name) || [],
        pk: t.pk || [],
        pkName: t.pkName || '',
        columns,
        uniques: t.uniques,
        fks: t.fks,
        checks: t.checks,
        excludes: t.excludes,
        indexes: t.indexes,
        triggers: t.triggers,
      };
    });

  const maxVer = entries.length ? `V${entries[entries.length - 1].ver}` : '?';
  return {
    meta: {
      source: 'flyway-offline-replay',
      maxVersion: maxVer,
      sqlMigrations: entries.filter((e) => e.kind === 'sql').length,
      javaMigrations: entries.filter((e) => e.kind === 'java').length,
    },
    tables,
    droppedTables: st.droppedTables.map((t) => ({ name: t.name, createdIn: t.createdIn, droppedIn: t.droppedIn })),
    functions: st.functions,
    dynamicPartitions: st.dynamicPartitions,
    dynamicBlocks: st.dynamicBlocks,
    javaMigrationReport: st.javaMigrations,
    dataFixes: st.dataFixes,
    warnings: st.warnings,
    unhandled: st.unhandled,
  };
}

// 解析单个独立 SQL schema 文件（例如仓库内的测试表结构文件）
export function replaySqlFile(absPath) {
  const st = createModel();
  // schema-test.sql 使用 Spring ScriptUtils 的 @@ 作为语句分隔符，替换为 ; 再按标准 SQL 词法切分
  const text = readText(absPath).replace(/^\s*@@\s*$/gm, ';');
  const { tokens } = lexSql(text);
  const starts = lineStarts(text);
  const fname = path.basename(absPath);
  for (const raw of splitTopStatements(tokens)) {
    dispatchStmt(st, raw.filter(isSig), text, starts, fname);
  }
  const tables = Object.values(st.tables)
    .filter((t) => !t.partitionOf)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({
      name: t.name,
      columns: t.order.map((cn) => {
        const c = t.columns[cn];
        return { name: c.name, type: c.type.text, displayType: displayType(c.type), typeInfo: c.type, notNull: !!c.notNull };
      }),
    }));
  return { tables, warnings: st.warnings, unhandled: st.unhandled };
}
