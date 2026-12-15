// 步骤 60：产出契约文档⑤《以数据库表为中心的数据血缘》（05-lineage.json + 05-lineage.md）。
import path from 'node:path';
import { SNAPSHOT_DIR, OUT_DIR, JAVA_REPOS, SCAN_CONFIG } from '../config.mjs';
import { readJson, writeJson, writeText, table, code, uniq } from '../lib/util.mjs';
import { buildLineage } from '../lib/lineage.mjs';

const cap = (arr, n) => (arr.length > n ? [...arr.slice(0, n), `…（另 ${arr.length - n} 项）`] : arr);

function mermaidForChain(chain, maxEdges = 70) {
  const entries = new Map();
  const methods = new Map();
  const tables = new Map();
  const id = (map, prefix, key) => {
    if (!map.has(key)) map.set(key, `${prefix}${map.size}`);
    return map.get(key);
  };
  const lines = ['flowchart LR'];
  const esc = (s) => String(s).replace(/"/g, "'").replace(/\n/g, ' ');
  const seen = new Set();
  const edges = [];
  for (const e of chain.edges) {
    if (e.entry === '(无入口标注)') continue;
    const k = `${e.entry}|${e.method}|${e.table}`;
    if (seen.has(k)) continue;
    seen.add(k);
    edges.push(e);
    if (edges.length >= maxEdges) break;
  }
  for (const t of chain.tables) {
    const tid = id(tables, 'T', t);
    lines.push(`  ${tid}[("${esc(t)}")]`);
  }
  for (const e of edges) {
    const eid = id(entries, 'E', e.entry);
    if (!entries.has(`__label__${eid}`)) {
      entries.set(`__label__${eid}`, true);
      lines.push(`  ${eid}["${esc(e.entry.slice(0, 70))}"]`);
    }
    const mid = e.method ? id(methods, 'M', e.method) : null;
    if (mid && !methods.has(`__label__${mid}`)) {
      methods.set(`__label__${mid}`, true);
      lines.push(`  ${mid}["${esc(e.method)}"]`);
    }
    const tid = id(tables, 'T', e.table);
    if (mid) lines.push(`  ${eid} --> ${mid} --> ${tid}`);
    else lines.push(`  ${eid} --> ${tid}`);
  }
  return lines.join('\n');
}

function renderMarkdown(data, manifest) {
  const { meta, summary, entries, tables, flows, functions, javaMigrationReport, unattributed } = data;
  const lines = [];
  const shas = JAVA_REPOS.map((r) => `\`${r}@${manifest?.repos?.[r]?.shortSha || '?'}\``).join(' · ');
  lines.push('# 05 · 数据血缘（以数据库表为中心）');
  lines.push('');
  lines.push(`> 生成时间：${meta.generatedAt} · 快照：${shas}`);
  lines.push('> 表结构与迁移事实来自 `01-database.json`（离线 Flyway 回放）；读写站点来自配置的 Java 仓的 Mapper XML、注解 SQL、Java SQL 字符串与 MyBatis-Plus 实体操作；入口来自步骤③接口清单、Kafka 监听器、定时任务与启动钩子。静态近似，标注了入口归属缺口。');
  lines.push('');
  lines.push('## 总览');
  lines.push('');
  lines.push(table(
    ['指标', '数值', '说明'],
    [
      ['数据库表', summary.tables, `含 ${summary.columns} 列、${summary.triggers} 个触发器、${summary.dataFixes} 条迁移数据订正`],
      ['SQL / 实体读写站点', summary.sqlSites, `写站点 ${summary.writeSites} · 读站点 ${summary.readSites}`],
      ['归属到入口的站点', `${summary.sitesWithEntries} (${summary.siteEntryCoverage})`, `未归属 ${summary.unattributedSites}（详见第 5 节）`],
      ['有写入方的表', summary.tablesWithWriters, `有读取方的表 ${summary.tablesWithReaders} / ${summary.tables}`],
      ['入口', `${summary.entries.http} HTTP · ${summary.entries.mq} MQ · ${summary.entries.scheduled} 定时 · ${summary.entries.startup} 启动`, 'HTTP 来自步骤③；MQ 来自步骤②；定时/启动来自注解扫描'],
    ],
  ));
  lines.push('');
  lines.push('### 血缘口径与局限');
  lines.push('');
  lines.push('- **写入方 / 读取方**：每条带 `文件:行`、方法名与入口（HTTP 路由 / MQ 主题 / 定时任务 / 启动钩子）。Mapper XML 与注解 SQL 按语句归类到表；MyBatis-Plus 按 Mapper→Entity→`@TableName` 归类到表，写列取同方法内实体 setter 或 wrapper `.set(Entity::getCol)`。');
  lines.push('- **入口归属**：HTTP 复用步骤③的调用链（受深度与绑定限制）；MQ/定时/启动方法单独跑调用图后挂接。入口为空的站点多为 Mapper 方法未被当前调用链覆盖、或由工具/内部通用方法间接调用，列在第 5 节待人工核对。');
  lines.push('- **静态近似**：动态拼接 SQL、Mapper `<foreach>` 动态表名、跨方法拼接的全局变量未覆盖；列清单为该方法内可见的 setter/`set` 列，不代表运行时必写全部列。');
  lines.push('');

  lines.push('## 1. 入口清单');
  lines.push('');
  lines.push(`- **HTTP 接口（${entries.http}）**：服务面 75 条 + 管理面 370 条，详见 \`03-api.md\`。`);
  lines.push(`- **MQ 消费者（${entries.mq.length}）**：`);
  for (const x of entries.mq) lines.push(`  - ${code(x)}`);
  lines.push(`- **定时任务（${entries.scheduled.length}）**：`);
  for (const x of entries.scheduled) lines.push(`  - ${code(x)}`);
  lines.push(`- **启动钩子（${entries.startup.length}）**：`);
  for (const x of entries.startup) lines.push(`  - ${code(x)}`);
  lines.push('');

  lines.push('## 2. 核心链路流图');
  lines.push('');
  if (!flows.length) {
    lines.push('未配置 `scan.lineage.flows`，跳过业务链路流图。');
    lines.push('');
  }
  for (const chain of flows) {
    lines.push(`### ${chain.title}`);
    lines.push('');
    lines.push('```mermaid');
    lines.push(mermaidForChain(chain));
    lines.push('```');
    lines.push('');
    const byTable = new Map();
    for (const e of chain.edges) {
      if (!byTable.has(e.table)) byTable.set(e.table, []);
      byTable.get(e.table).push(e);
    }
    lines.push(table(
      ['核心表', '写入站点数', '写入入口样例', '写入方法样例'],
      chain.tables.map((t) => {
        const list = byTable.get(t) || [];
        const ent = uniq(list.map((e) => e.entry).filter((x) => x !== '(无入口标注)'));
        const met = uniq(list.map((e) => e.method).filter(Boolean));
        return [code(t), list.length, ent.slice(0, 3).map(code).join(' ') || '—', met.slice(0, 3).map(code).join(' ') || '—'];
      }),
    ));
    lines.push('');
  }

  lines.push('## 3. 逐表血缘（177 张表）');
  lines.push('');
  for (const t of tables) {
    lines.push(`### \`${t.name}\`${t.comment ? ` — ${t.comment}` : ''}`);
    lines.push('');
    lines.push(`- **来源**：建表于 ${code(t.createdIn || '?')}；主键 ${t.pk.length ? code(t.pk.join(', ')) : '无'}；分区子表 ${t.partitions}；触发器 ${t.triggers.length}。`);
    if (t.upstream && (t.upstream.physical.length || t.upstream.sqlJoin.length)) {
      const up = [];
      for (const fk of t.upstream.physical) up.push(`FK ${fk.name}: ${(fk.cols || []).map((x) => typeof x === 'string' ? x : `${x.childCol}→${x.parentCol}`).join(',')} → ${code(fk.parent)}`);
      for (const r of t.upstream.sqlJoin.slice(0, 6)) up.push(`SQL_JOIN 疑似: ${code(`${r.childCol} → ${r.parent}.${r.parentCol}`)}`);
      lines.push(`- **上游来源**：${up.join('；')}${t.upstream.sqlJoin.length > 6 ? ` …（另 ${t.upstream.sqlJoin.length - 6} 条疑似）` : ''}`);
    }
    if (t.writers.length) {
      lines.push(`- **写入方（${t.writers.length} 站点）**：`);
      for (const w of cap(t.writers, 25)) {
        if (typeof w === 'string') { lines.push(`  - ${w}`); continue; }
        const cols = w.cols && w.cols.length ? `列 ${w.cols.map(code).join(',')}` : '列未解析';
        const ents = w.entries && w.entries.length ? `入口 ${w.entries.slice(0, 3).map(code).join(' / ')}${w.entries.length > 3 ? ` 等${w.entries.length}个` : ''}` : '入口未归属';
        lines.push(`  - \`${w.op}\` ${cols} ← \`${w.method || '?'}\` @${code(w.site)}；${ents}`);
      }
    } else {
      lines.push('- **写入方**：静态未检出直接写入（可能为外部/动态 SQL/仅查表）。');
    }
    if (t.readers.length) {
      const byMethod = new Map();
      for (const r of t.readers) {
        const k = r.method || '(未解析方法)';
        if (!byMethod.has(k)) byMethod.set(k, { sites: [], entries: new Set(), kinds: new Set() });
        const v = byMethod.get(k);
        if (v.sites.length < 3) v.sites.push(r.site);
        v.kinds.add(r.kind);
        for (const e of r.entries || []) v.entries.add(e);
      }
      const items = [...byMethod.entries()].slice(0, 10).map(([m, v]) => {
        const ents = v.entries.size ? `；入口 ${[...v.entries].slice(0, 2).map(code).join(' / ')}${v.entries.size > 2 ? ` 等${v.entries.size}个` : ''}` : '';
        return `\`${m}\` @${v.sites.map(code).join(', ')}${ents}`;
      });
      lines.push(`- **读取方（${t.readers.length} 站点 / ${byMethod.size} 方法）**：${items.join('；')}${byMethod.size > 10 ? `；…（另 ${byMethod.size - 10} 个方法）` : ''}`);
    } else {
      lines.push('- **读取方**：静态未检出直接读取。');
    }
    if (t.triggers.length) {
      lines.push(`- **触发器**：${t.triggers.map((tr) => `${code(tr.name)}(${tr.timing || '?'} ${(tr.events || []).join('/') || '?'} → ${tr.function || '?'})`).join('；')}`);
    }
    if (t.dataFixes.length) {
      lines.push(`- **迁移订正（${t.dataFixes.length} 处）**：${t.dataFixes.slice(0, 8).map((f) => `${f.kind}@${code(`${f.file}:${f.line}`)}`).join('；')}${t.dataFixes.length > 8 ? ` …（另 ${t.dataFixes.length - 8} 处）` : ''}`);
    }
    lines.push('');
  }

  lines.push('## 4. 触发器、函数与 Java 迁移');
  lines.push('');
  lines.push(`### 4.1 SQL 函数（${functions.length}）`);
  lines.push('');
  if (functions.length) lines.push(table(['函数', '参数', '来源', '写入目标表'], functions.map((f) => [code(f.name), code(f.args || ''), code(f.s || ''), (f.writes || []).map(code).join(', ') || '—'])));
  lines.push('');
  lines.push(`### 4.2 Java 数据迁移（${javaMigrationReport.length}）`);
  lines.push('');
  if (javaMigrationReport.length) lines.push(table(['文件', '执行的 DDL（摘要）', '跳过/动态'], javaMigrationReport.map((j) => [code(j.file), j.applied.map((x) => `L${x.line} ${x.snippet}`).join('；').slice(0, 220) || '—', j.skipped.map((x) => `${x.reason}@L${x.line}`).join(', ') || '—'])));
  lines.push('');

  lines.push('## 5. 入口未归属的读写站点（待人工核对）');
  lines.push('');
  lines.push(`共 ${unattributed.length} 个站点未挂到入口（静态调用链限制或反射/通用封装调用），按规则/方法名汇总前 60 条：`);
  lines.push('');
  lines.push(table(
    ['仓库', '类型', '操作', '表', '方法', '位置'],
    unattributed.slice(0, 60).map((s) => [s.repo, s.kind, s.op, s.tables.map(code).join(', '), code(s.method || '?'), code(`${s.file}:${s.line}`)]),
  ));

  return `${lines.join('\n')}\n`;
}

export function runLineage() {
  const manifest = readJson(path.join(OUT_DIR, 'manifest.json'));
  const dbJson = readJson(path.join(OUT_DIR, '01-database.json'));
  const msgJson = readJson(path.join(OUT_DIR, '02-messages.json'));
  const apiJson = readJson(path.join(OUT_DIR, '03-api.json'));
  if (!dbJson || !msgJson || !apiJson) throw new Error('请先运行 db / messages / api 步骤');

  const lineageConfig = SCAN_CONFIG.lineage || {};
  const repos = Array.isArray(lineageConfig.repos) && lineageConfig.repos.length
    ? lineageConfig.repos
    : JAVA_REPOS;
  const data = buildLineage(SNAPSHOT_DIR, dbJson, msgJson, apiJson, {
    repos,
    flows: Array.isArray(lineageConfig.flows) ? lineageConfig.flows : [],
  });
  const result = {
    meta: { generatedAt: new Date().toISOString() },
    summary: data.summary,
    entries: data.entries,
    functions: dbJson.schema.functions || [],
    javaMigrationReport: dbJson.schema.javaMigrationReport || [],
    tables: data.tables,
    flows: data.flows,
    sites: data.sites,
    unattributed: data.unattributed,
  };
  writeJson(path.join(OUT_DIR, '05-lineage.json'), result);
  writeText(path.join(OUT_DIR, '05-lineage.md'), renderMarkdown({ ...result, functions: result.functions, javaMigrationReport: result.javaMigrationReport }, manifest));
  return result;
}
