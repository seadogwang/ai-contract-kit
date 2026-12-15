// 对账工具（只读）：离线回放结果 vs 数据字典文档（从实时库 pg_catalog 导出）。
// 用法: node tests/reconcile-dictionary.mjs <migrationDir> <javaMigrationDir|-> <dictionary.md>
// 表名集合应只差框架表；列名/类型/可空/默认、主键、唯一、索引名、外键定义逐项比对，差异逐条列出。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replayMigrations } from '../lib/ddl-replay.mjs';
import { normType } from '../lib/sql-parse.mjs';

const FRAMEWORK_TABLES = ['flyway_schema_history', 'shedlock'];

const unq = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const namedItems = (s) => {
  const out = [];
  for (const m of s.matchAll(/`([^`]+)`\(([^)]*)\)/g)) out.push({ name: m[1], cols: m[2].split(',').map((x) => x.trim()) });
  return out;
};

export function parseDictionary(text) {
  const tables = new Map();
  let cur = null;
  for (const line of text.split('\n')) {
    const m = /^## ([a-z0-9_]+)\s*$/.exec(line);
    if (m) { cur = { name: m[1], cols: new Map(), pk: [], uniques: [], indexes: [], fks: [], checks: [] }; tables.set(m[1], cur); continue; }
    if (!cur) continue;
    if (line.startsWith('| `')) {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((x) => x.trim());
      if (cells.length >= 5) cur.cols.set(cells[0].replace(/`/g, ''), { type: cells[1].replace(/`/g, ''), nullable: cells[2], def: cells[3] });
      continue;
    }
    if (!line.startsWith('> ')) continue;
    const body = line.slice(2);
    const keyPart = body.split(' · ').find((s) => /^主键：/.test(s));
    const uniqPart = body.split(' · ').find((s) => /^唯一：/.test(s));
    const idxPart = body.split(' · ').find((s) => /^索引：/.test(s));
    if (keyPart) cur.pk = [...keyPart.matchAll(/`([^`]+)`/g)].map((x) => x[1]);
    if (uniqPart) cur.uniques = namedItems(uniqPart);
    if (idxPart) cur.indexes = namedItems(idxPart);
    if (body.startsWith('外键：')) for (const x of body.matchAll(/`([^`]+)`/g)) cur.fks.push(x[1]);
    if (body.startsWith('约束：')) cur.checks.push(body.slice(3));
  }
  return tables;
}

const normDefault = (d) => {
  let s = String(d ?? '').trim();
  if (!s || s === '—' || s === '-' || /^null$/i.test(s)) return '';
  s = s.replace(/::[a-z0-9_ ()]+$/i, '').replace(/^\((.*)\)$/, '$1').replace(/\s+/g, ' ').trim();
  if (/^now\(\)$/i.test(s) || /^current_timestamp$/i.test(s)) return 'CURRENT_TIMESTAMP';
  if (/^'(-?\d+(?:\.\d+)?)'$/.test(s)) s = s.slice(1, -1);
  return s.toLowerCase();
};

export function reconcile(replay, dictTables, options = {}) {
  const rp = new Map(replay.tables.map((t) => [t.name, t]));
  const out = {
    onlyInReplay: [...rp.keys()].filter((k) => !dictTables.has(k)),
    onlyInDict: [...dictTables.keys()].filter((k) => !rp.has(k)),
    colDiffs: [], pkDiffs: [], uniqueDiffs: [], indexDiffs: [], fkDiffs: [], defaultDiffs: [], checkedDefaults: 0,
  };
  for (const [name, dt] of dictTables) {
    const rt = rp.get(name);
    if (!rt) continue;
    if (unq(rt.pk.join(',')) !== unq(dt.pk.join(','))) out.pkDiffs.push({ table: name, replay: rt.pk, dict: dt.pk });
    const rUniq = [...rt.uniques.map((u) => u.name), ...rt.indexes.filter((ix) => ix.unique).map((ix) => ix.name)].sort();
    const dUniq = dt.uniques.map((u) => u.name).sort();
    if (unq(rUniq.join(',')) !== unq(dUniq.join(','))) out.uniqueDiffs.push({ table: name, replay: rUniq, dict: dUniq });
    const rIdx = rt.indexes.filter((ix) => !ix.unique).map((ix) => ix.name).sort();
    const dIdx = dt.indexes.map((u) => u.name).sort();
    if (unq(rIdx.join(',')) !== unq(dIdx.join(','))) out.indexDiffs.push({ table: name, onlyReplay: rIdx.filter((x) => !dIdx.includes(x)), onlyDict: dIdx.filter((x) => !rIdx.includes(x)) });
    const rFk = rt.fks.map((f) => {
      const refCols = f.refCols.length ? f.refCols : (rp.get(f.refTable)?.pk || []);
      return unq(`FOREIGN KEY (${f.cols.join(',')}) REFERENCES ${f.refTable}${refCols.length ? `(${refCols.join(',')})` : ''}${f.onDelete !== 'no action' ? ` ON DELETE ${f.onDelete}` : ''}${f.onUpdate !== 'no action' ? ` ON UPDATE ${f.onUpdate}` : ''}`);
    }).sort();
    const dFk = dt.fks.map((s) => unq(s.replace(/\s+deferrable(?:\s+initially\s+(?:deferred|immediate))?/gi, ''))).sort();
    if (unq(rFk.join('|')) !== unq(dFk.join('|'))) out.fkDiffs.push({ table: name, replay: rFk, dict: dFk });

    const rCols = new Map(rt.columns.map((c) => [c.name, c]));
    for (const [cn, dc] of dt.cols) {
      const rc = rCols.get(cn);
      if (!rc) { out.colDiffs.push({ kind: 'missing-in-replay', table: name, column: cn, dict: dc.type }); continue; }
      const want = normType(dc.type).text;
      if (rc.type !== want) out.colDiffs.push({ kind: 'type', table: name, column: cn, replay: rc.type, dict: want });
      if ((rc.notNull ? 'N' : 'Y') !== dc.nullable) out.colDiffs.push({ kind: 'nullable', table: name, column: cn, replay: rc.notNull ? 'N' : 'Y', dict: dc.nullable });
      out.checkedDefaults++;
      if (normDefault(rc.default) !== normDefault(dc.def)) out.defaultDiffs.push({ table: name, column: cn, replay: rc.default ?? '∅', dict: dc.def });
    }
    for (const cn of rCols.keys()) {
      if (!dt.cols.has(cn)) out.colDiffs.push({ kind: 'extra-in-replay', table: name, column: cn, replay: rCols.get(cn).type });
    }
  }
  // Optionally ignore extra replay columns that were added by configured migration patterns.
  const ignoreAddedIn = (options.ignoreAddedIn || []).map((pattern) => pattern instanceof RegExp ? pattern : new RegExp(String(pattern)));
  const isIgnored = (addedIn) => ignoreAddedIn.some((pattern) => pattern.test(String(addedIn)));
  out.colDiffs = out.colDiffs.filter((d) => !(d.kind === 'extra-in-replay' && isIgnored(rp.get(d.table)?.columns.find((c) => c.name === d.column)?.addedIn)));
  out.ignoredExtraColumns = replay.tables.flatMap((t) => t.columns.filter((c) => isIgnored(c.addedIn)).map((c) => `${t.name}.${c.name}`));
  out.frameworkOnlyInDict = out.onlyInDict.filter((k) => FRAMEWORK_TABLES.includes(k));
  out.unexplained = [...out.onlyInDict.filter((k) => !FRAMEWORK_TABLES.includes(k)), ...out.onlyInReplay];
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [migDir, javaMigDir, dictPath] = process.argv.slice(2);
  if (!migDir || !dictPath) {
    console.error('用法: node tests/reconcile-dictionary.mjs <migrationDir> <javaMigrationDir|-> <dictionary.md>');
    process.exit(2);
  }
  const replay = replayMigrations(migDir, javaMigDir && javaMigDir !== '-' ? javaMigDir : null);
  const dictTables = parseDictionary(fs.readFileSync(dictPath, 'utf8'));
  const r = reconcile(replay, dictTables);
  const total = (k) => replay.tables.reduce((s, t) => s + t[k].length, 0);
  console.log(`replay ${replay.meta.maxVersion}: tables=${replay.tables.length} cols=${total('columns')} fks=${total('fks')} uniques=${total('uniques')} checks=${total('checks')} indexes=${total('indexes')} triggers=${total('triggers')} dropped=${replay.droppedTables.length}`);
  console.log(`dictionary: tables=${dictTables.size}`);
  console.log(`onlyInDict=${JSON.stringify(r.onlyInDict)} onlyInReplay=${JSON.stringify(r.onlyInReplay)} ignoredExtraColumns=${JSON.stringify(r.ignoredExtraColumns)}`);
  console.log(`colDiffs=${r.colDiffs.length} pkDiffs=${r.pkDiffs.length} uniqueDiffs=${r.uniqueDiffs.length} indexDiffs=${r.indexDiffs.length} fkDiffs=${r.fkDiffs.length} defaultDiffs=${r.defaultDiffs.length}/${r.checkedDefaults}`);
  for (const d of r.colDiffs) console.log('  COL', d.kind, `${d.table}.${d.column}`, d.replay || '', d.dict || '');
  for (const d of r.pkDiffs) console.log('  PK', d.table, 'replay=', d.replay, 'dict=', d.dict);
  for (const d of r.uniqueDiffs) console.log('  UNIQ', d.table, 'replay=', d.replay, 'dict=', d.dict);
  for (const d of r.indexDiffs) console.log('  IDX', d.table, 'onlyReplay=', d.onlyReplay, 'onlyDict=', d.onlyDict);
  for (const d of r.fkDiffs) console.log('  FK', d.table, 'replay=', d.replay, 'dict=', d.dict);
  for (const d of r.defaultDiffs) console.log('  DEF', `${d.table}.${d.column}`, 'replay=', d.replay, 'dict=', d.dict);
  console.log(`warnings=${replay.warnings.length} unhandled=${replay.unhandled.length}`);
  for (const w of replay.warnings) console.log('  WARN', w.s, w.detail);
  for (const u of replay.unhandled) console.log('  UNHANDLED', u.s, u.detail);
}
