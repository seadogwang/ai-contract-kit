// 可选路径：从本地运行中的 PostgreSQL 容器 pg_catalog 导出表结构，输出与 ddl-replay 同构。
// 只执行只读 SELECT；默认由 --db container/db[:user] 触发。
import { spawnSync } from 'node:child_process';
import { normType, displayType } from './sql-parse.mjs';

const SCHEMA_SQL = `
\\pset format unaligned
\\pset tuples_only on
select 'TABLES=' || coalesce(json_agg(x order by x.name)::text, '[]') from (
  select c.relname as name,
         obj_description(c.oid,'pg_class') as comment,
         case when c.relkind='p' then pg_get_partkeydef(c.oid) else null end as partkey,
         (select p.relname from pg_inherits i join pg_class p on p.oid=i.inhparent where i.inhrelid=c.oid limit 1) as parent
  from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relkind in ('r','p')
) x;
select 'COLUMNS=' || coalesce(json_agg(y order by y.tbl, y.num)::text, '[]') from (
  select c.relname as tbl, a.attnum as num, a.attname as name,
         format_type(a.atttypid,a.atttypmod) as type,
         a.attnotnull as notnull,
         pg_get_expr(d.adbin,d.adrelid) as default_expr,
         a.attidentity as identity,
         a.attgenerated as generated,
         col_description(a.attrelid,a.attnum) as comment
  from pg_attribute a
  join pg_class c on c.oid=a.attrelid
  join pg_namespace n on n.oid=c.relnamespace
  left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
  where n.nspname='public' and c.relkind in ('r','p') and a.attnum>0 and not a.attisdropped
) y;
select 'INDEXES=' || coalesce(json_agg(z)::text, '[]') from (
  select c.relname as tbl, ic.relname as idx, ix.indisprimary as pk, ix.indisunique as uniq,
         pg_get_expr(ix.indpred, ix.indrelid) as pred,
         (select json_agg(pg_get_indexdef(ix.indexrelid, k.ord::int, true) order by k.ord)
          from generate_series(1, ix.indnkeyatts) as k(ord)) as cols
  from pg_index ix
  join pg_class c on c.oid=ix.indrelid
  join pg_class ic on ic.oid=ix.indexrelid
  join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relkind in ('r','p')
) z;
select 'CONSTRAINTS=' || coalesce(json_agg(w)::text, '[]') from (
  select c.relname as tbl, con.conname as name, con.contype as type,
         pg_get_constraintdef(con.oid) as def, not con.convalidated as not_valid
  from pg_constraint con
  join pg_class c on c.oid=con.conrelid
  join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and con.contype in ('p','c','u','f','x')
) w;
select 'TRIGGERS=' || coalesce(json_agg(tr)::text, '[]') from (
  select c.relname as tbl, t.tgname as name, pg_get_triggerdef(t.oid) as def
  from pg_trigger t
  join pg_class c on c.oid=t.tgrelid
  join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and not t.tgisinternal
) tr;
`;

const FLYWAY_SQL = "select 'FLYWAY=' || coalesce((select version from flyway_schema_history order by installed_rank desc limit 1), '?');";

export function parseDbSpec(spec) {
  const m = /^([^/:]+)\/([^/:]+)(?::([^/:]+))?$/.exec(String(spec || '').trim());
  if (!m) throw new Error(`--db 格式应为 container/db 或 container/db:user，收到: ${spec}`);
  return { container: m[1], db: m[2], user: m[3] || 'postgres' };
}

function psql(runtime, spec, sql, strict) {
  const args = ['exec', '-i', spec.container, 'psql', '-U', spec.user, '-d', spec.db, '-At'];
  if (strict) args.push('-v', 'ON_ERROR_STOP=1');
  args.push('-f', '-');
  return spawnSync(runtime, args, { input: sql, encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
}

export function exportFromCatalog({ runtime = 'podman', container, db, user = 'postgres' }) {
  const spec = { container, db, user };
  const res = psql(runtime, spec, SCHEMA_SQL, true);
  if (res.status !== 0) {
    throw new Error(`pg_catalog 导出失败 (${runtime} ${container}/${db}): ${(res.stderr || '').trim().slice(0, 300)}`);
  }
  const text = (res.stdout || '').replace(/Output format is unaligned\.\r?\n/g, '');
  const parts = text.split(/^(TABLES|COLUMNS|INDEXES|CONSTRAINTS|TRIGGERS)=/m);
  const raw = {};
  for (let i = 1; i < parts.length; i += 2) {
    const payload = parts[i + 1].replace(/\r?\n/g, '').trim();
    raw[parts[i]] = JSON.parse(payload || '[]');
  }
  // Flyway 版本单独查：测试库可能没有 flyway_schema_history，失败时记 (none)
  const fw = psql(runtime, spec, FLYWAY_SQL, false);
  raw.FLYWAY = fw.status === 0 ? (fw.stdout || '').trim().replace(/^FLYWAY=/, '') : '(none)';
  const byTbl = (arr) => {
    const m = new Map();
    for (const x of arr || []) { if (!m.has(x.tbl)) m.set(x.tbl, []); m.get(x.tbl).push(x); }
    return m;
  };
  const colsMap = byTbl(raw.COLUMNS);
  const idxMap = byTbl(raw.INDEXES);
  const conMap = byTbl(raw.CONSTRAINTS);
  const trgMap = byTbl(raw.TRIGGERS);
  const partsByParent = new Map();
  for (const t of raw.TABLES || []) {
    if (t.parent) {
      if (!partsByParent.has(t.parent)) partsByParent.set(t.parent, []);
      partsByParent.get(t.parent).push({ name: t.name, bound: '', createdIn: 'pg_catalog' });
    }
  }
  const tables = (raw.TABLES || []).filter((t) => !t.parent && t.name !== 'flyway_schema_history').map((t) => {
    const cons = conMap.get(t.name) || [];
    const pkCon = cons.find((c) => c.type === 'p');
    const pkCols = pkCon ? parseParenList(pkCon.def) : [];
    const uniques = cons.filter((c) => c.type === 'u').map((c) => ({ name: c.name, cols: parseParenList(c.def) }));
    const fks = cons.filter((c) => c.type === 'f').map((c) => parseFkDef(c));
    const checks = cons.filter((c) => c.type === 'c').map((c) => ({ name: c.name, expr: c.def.replace(/^CHECK\s*\(([\s\S]*)\)$/i, '$1'), notValid: !!c.not_valid, s: 'pg_catalog' }));
    const indexes = (idxMap.get(t.name) || []).filter((ix) => !ix.pk).map((ix) => ({
      name: ix.idx, table: t.name, unique: !!ix.uniq, method: 'btree',
      cols: (ix.cols || []).filter((s) => /^[a-z_][a-z0-9_]*$/.test(s)),
      exprs: (ix.cols || []).filter((s) => !/^[a-z_][a-z0-9_]*$/.test(s)),
      include: [], where: ix.pred || '', s: 'pg_catalog',
    }));
    const triggers = (trgMap.get(t.name) || []).map((tr) => ({ name: tr.name, timing: '', events: [], function: '', def: tr.def, s: 'pg_catalog' }));
    const columns = (colsMap.get(t.name) || []).map((c) => {
      const nt = normType(c.type);
      return {
        name: c.name, type: nt.text, displayType: displayType(nt), typeInfo: nt,
        notNull: !!c.notnull,
        default: c.identity ? 'IDENTITY' : (c.generated === 's' ? `GENERATED(${c.default_expr || ''})` : (c.default_expr ?? null)),
        identity: c.identity || null, generated: c.generated === 's' ? (c.default_expr || '') : null,
        comment: c.comment || '', addedIn: 'pg_catalog',
      };
    });
    return {
      name: t.name, createdIn: 'pg_catalog', comment: t.comment || '', commentSource: t.comment ? 'COMMENT' : '',
      partitionBy: t.partkey ? t.partkey.split(' ')[0].toLowerCase() : null,
      partitionKey: t.partkey ? t.partkey.replace(/^[A-Z]+\s*\((.*)\)$/i, '$1') : '',
      partitions: partsByParent.get(t.name) || [],
      pk: pkCols, pkName: pkCon?.name || '', columns, uniques, fks, checks, excludes: [], indexes, triggers,
    };
  });
  return {
    meta: { source: 'pg_catalog', container, db, maxVersion: `V${raw.FLYWAY || '?'}` },
    tables, droppedTables: [], functions: [], dynamicPartitions: [], dynamicBlocks: [],
    javaMigrationReport: [], dataFixes: [], warnings: [], unhandled: [],
  };
}

function parseParenList(def) {
  const m = /\(([^()]+)\)/.exec(def || '');
  return m ? m[1].split(',').map((s) => s.trim().replace(/^"|"$/g, '').toLowerCase()) : [];
}

function parseFkDef(c) {
  const m = /FOREIGN KEY\s*\(([^)]+)\)\s*REFERENCES\s+(?:public\.)?([a-z0-9_]+)\s*(?:\(([^)]+)\))?/i.exec(c.def || '');
  return {
    name: c.name,
    cols: m ? m[1].split(',').map((s) => s.trim().toLowerCase()) : [],
    refTable: m ? m[2].toLowerCase() : '',
    refCols: m && m[3] ? m[3].split(',').map((s) => s.trim().toLowerCase()) : [],
    onDelete: /ON DELETE ([A-Z ]+?)(?: ON UPDATE| NOT VALID|$)/i.exec(c.def || '')?.[1]?.toLowerCase() || 'no action',
    onUpdate: /ON UPDATE ([A-Z ]+?)(?: ON DELETE| NOT VALID|$)/i.exec(c.def || '')?.[1]?.toLowerCase() || 'no action',
    notValid: !!c.not_valid, s: 'pg_catalog',
  };
}
