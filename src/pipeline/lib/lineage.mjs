// 文档⑤数据血缘提取器：以数据库表为中心，汇总 写/读 站点、入口挂接、触发器、迁移订正。
import path from 'node:path';
import fs from 'node:fs';
import { walk, readText, toPosix, lineStarts, lineOf, uniq } from './util.mjs';
import { lexJava } from './java-lex.mjs';
import { index, graph } from './api.mjs';

const snake = (s) => s.replace(/([A-Z])/g, '_$1').toLowerCase();
const SQL_ANNOT = /^@(Select|Update|Insert|Delete)\b/;

export function parseSql(sql, schema) {
  const clean = sql
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/#\{[^}]*\}/g, '?').replace(/\$\{[^}]*\}/g, '?');
  const colsOf = (t) => schema.colsByTable.get(t) || new Set();
  const writes = [];
  const readTables = new Set();
  for (const m of clean.matchAll(/\binsert\s+into\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*(?:\(([^)]*)\))?/gi)) {
    const table = m[1].toLowerCase();
    if (!schema.tables.has(table)) continue;
    const cols = m[2]
      ? uniq(m[2].split(',').map((x) => x.trim().replace(/["`]/g, '').toLowerCase()).filter((c) => colsOf(table).has(c)))
      : [];
    writes.push({ op: 'INSERT', table, cols });
    readTables.add(table);
  }
  for (const m of clean.matchAll(/\bupdate\s+(?:public\.)?([a-z_][a-z0-9_]*)\s+(?:(?:as\s+)?(?!(?:set|from|where|returning)\b)[a-z_][a-z0-9_]*\s+)?set\s+/gi)) {
    const table = m[1].toLowerCase();
    if (!schema.tables.has(table)) continue;
    const from = m.index + m[0].length;
    const rest = clean.slice(from);
    const endMatch = /\b(?:from|where|returning)\b/i.exec(rest);
    const setPart = endMatch ? rest.slice(0, endMatch.index) : rest;
    const cols = [];
    for (const cm of setPart.matchAll(/(?:^|,)\s*(?:[a-z_]\w*\.)?["`]?([a-z_][a-z0-9_]*)["`]?\s*=/gi)) {
      const c = cm[1].toLowerCase();
      if (colsOf(table).has(c)) cols.push(c);
    }
    writes.push({ op: 'UPDATE', table, cols: uniq(cols) });
    readTables.add(table);
  }
  for (const m of clean.matchAll(/\bdelete\s+from\s+(?:public\.)?([a-z_][a-z0-9_]*)/gi)) {
    const table = m[1].toLowerCase();
    if (!schema.tables.has(table)) continue;
    writes.push({ op: 'DELETE', table, cols: [] });
    readTables.add(table);
  }
  for (const m of clean.matchAll(/\b(?:from|join)\s+(?:public\.)?([a-z_][a-z0-9_]*)/gi)) {
    const t = m[1].toLowerCase();
    if (schema.tables.has(t)) readTables.add(t);
  }
  const head = clean.trim().slice(0, 160).toLowerCase();
  let op = 'SELECT';
  if (writes.length) {
    op = writes.some((w) => w.op === 'DELETE') ? 'DELETE' : (writes.some((w) => w.op === 'UPDATE') ? 'UPDATE' : 'INSERT');
  } else if (/^\s*with\b/.test(head) && /\binsert\s+into\b|\bupdate\s+|\bdelete\s+from\b/.test(head)) {
    op = 'UPDATE';
  } else if (!/\bselect\b|\bwith\b|\btable\b/.test(head)) {
    // 跳过明显非 SQL 的字符串（如日志/异常文案）
    if (!/\b(?:from|join|into)\s+(?:public\.)?[a-z_][a-z0-9_]*\b/i.test(clean)) return null;
  }
  const tables = writes.length ? uniq([...writes.map((w) => w.table), ...readTables]) : [...readTables];
  if (!tables.length) return null;
  return { op, tables, writes, readTables: [...readTables] };
}

function xmlSqlSites(repo, root, schema) {
  const sites = [];
  const resDir = path.join(root, 'src/main/resources');
  if (!fs.existsSync(resDir)) return sites;
  for (const abs of walk(resDir)) {
    if (!abs.endsWith('.xml')) continue;
    const text = readText(abs);
    if (!/<(select|insert|update|delete|sql)\b/.test(text)) continue;
    const rel = toPosix(path.relative(root, abs));
    const starts = lineStarts(text);
    const ns = /<mapper\b[^>]*namespace="([^"]+)"/.exec(text)?.[1] || '';
    const nsSimple = ns.split('.').pop();
    const fragments = new Map();
    for (const m of text.matchAll(/<sql\s+[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/sql>/g)) fragments.set(m[1], m[2]);
    for (const m of text.matchAll(/<(select|insert|update|delete)\s+([^>]*)>([\s\S]*?)<\/\1\s*>/g)) {
      const tag = m[1].toLowerCase();
      const attrs = m[2];
      const id = /\bid="([^"]+)"/.exec(attrs)?.[1] || '';
      let body = m[3];
      for (let k = 0; k < 3; k++) {
        body = body.replace(/<include\b[^>]*\brefid="([^"]+)"[^>]*\/?>(?:<\/include\s*>)?/g, (_, ref) => fragments.get(ref) || ' ');
      }
      const parsed = parseSql(body, schema);
      if (!parsed) continue;
      sites.push({
        repo, file: rel, line: lineOf(starts, m.index), kind: 'XML_MAPPER',
        method: nsSimple ? `${nsSimple}.${id}` : id, mapper: nsSimple, op: parsed.op,
        tables: parsed.tables, writes: parsed.writes, readTables: parsed.readTables,
      });
    }
  }
  return sites;
}

function findEnclosingMethod(methods, line) {
  for (const m of methods) if (line >= m.line && line <= m.endLine) return m;
  return null;
}

function javaSqlSites(repo, root, idx, schema, methodByFile) {
  const sites = [];
  const dir = path.join(root, 'src/main/java');
  if (!fs.existsSync(dir)) return sites;
  for (const abs of walk(dir)) {
    if (!abs.endsWith('.java')) continue;
    const text = readText(abs);
    if (!/\b(select|insert|update|delete)\b/i.test(text)) continue;
    const rel = toPosix(path.relative(root, abs));
    const starts = lineStarts(text);
    const { strings } = lexJava(text);
    const fileMethods = methodByFile.get(`${repo}|${rel}`) || [];
    const seen = new Set();
    const addSite = (sqlText, line, opHint) => {
      const parsed = parseSql(sqlText, schema);
      if (!parsed) return;
      if (opHint) parsed.op = opHint === 'Select' ? 'SELECT' : opHint.toUpperCase();
      const enc = findEnclosingMethod(fileMethods, line);
      const key = `${rel}|${line}|${parsed.op}|${parsed.tables.join(',')}`;
      if (seen.has(key)) return;
      seen.add(key);
      sites.push({
        repo, file: rel, line, kind: enc ? 'JAVA_SQL' : 'JAVA_SQL_ANNO',
        method: enc ? `${enc.className}.${enc.handler}` : (idxClassNameForLine(idx, rel, line) || ''),
        op: parsed.op, tables: parsed.tables, writes: parsed.writes, readTables: parsed.readTables,
      });
    };
    // 1) @Select/@Update/@Insert/@Delete 注解：括号配对抽全部字符串并拼接（支持数组与 <script> 片段）
    const annotSpans = [];
    for (const m of text.matchAll(/@(Select|Update|Insert|Delete)\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      let depth = 1, i = open + 1, inStr = false, inTextBlock = false;
      for (; i < text.length && depth > 0; i++) {
        if (inTextBlock) { if (text.startsWith('"""', i)) { inTextBlock = false; i += 2; } continue; }
        if (inStr) { if (text[i] === '\\') i++; else if (text[i] === '"') inStr = false; continue; }
        if (text.startsWith('"""', i)) { inTextBlock = true; i += 2; continue; }
        if (text[i] === '"') { inStr = true; continue; }
        if (text[i] === '(') depth++;
        else if (text[i] === ')') depth--;
      }
      annotSpans.push([open, i]);
      const content = text.slice(open + 1, i - 1);
      const strs = lexJava(content).strings.map((s) => s.value).join(' ');
      addSite(strs, lineOf(starts, m.index), m[1]);
    }
    // 2) Java 文本块或普通字符串里的 SQL（JdbcTemplate / 拼接 SQL），跳过注解内字符串避免重复
    for (const s of strings) {
      if (annotSpans.some(([a, b]) => s.start >= a && s.start < b)) continue;
      const v = s.value || '';
      if (v.length < 12) continue;
      if (!/^\s*(?:select|with|insert\s+into|update\s+\w+\s+set|delete\s+from)\b/i.test(v)) continue;
      if (!/\b(?:from|join|into|update|delete)\s+(?:public\.)?[a-z_][a-z0-9_]*\b/i.test(v)) continue;
      const line = lineOf(starts, s.start);
      addSite(v, line, null);
    }
  }
  return sites;
}

function idxClassNameForLine(idx, rel, line) {
  const cls = idx.classes.filter((c) => c.file === rel).find((c) => c.line <= line);
  return cls ? cls.name : '';
}

function mpSites(repo, root, idx) {
  const sites = [];
  const entityTables = idx.entities;
  const mapperEntities = idx.mappers;
  for (const cls of idx.classes) {
    for (const m of cls.methods || []) {
      const body = m.body || '';
      if (!/\b(insert|updateById|update|save|saveOrUpdate|deleteById|delete|selectList|selectPage|selectOne|selectCount|selectById|selectObjs|selectMaps|exists|getById|listByIds|selectBatchIds|selectByMap)\s*\(/.test(body)) continue;
      const lines = body.split('\n');
      const entityVars = new Map();
      const mapperVars = new Map();
      for (const [k, t] of Object.entries(cls.types || {})) {
        if (mapperEntities[t]) mapperVars.set(k, mapperEntities[t]);
      }
      for (const [k, t] of Object.entries(cls.types || {})) {
        if (entityTables[t]) entityVars.set(k, t);
      }
      for (const l of lines) {
        for (const em of l.matchAll(/\b([A-Z]\w*)\s+([a-z_]\w*)\s*=/g)) {
          if (entityTables[em[1]]) entityVars.set(em[2], em[1]);
          if (mapperEntities[em[1]]) mapperVars.set(em[2], mapperEntities[em[1]]);
        }
        for (const em of l.matchAll(/\bvar\s+([a-z_]\w*)\s*=\s*new\s+([A-Z]\w*)\(/g)) {
          if (entityTables[em[2]]) entityVars.set(em[1], em[2]);
        }
      }
      // 方法内所有 wrapper set 列：.set(Entity::getCol, ...)
      const wrapperSetCols = new Map(); // entity -> Set(col)
      for (const l of lines) {
        for (const wm of l.matchAll(/\.set\s*\(\s*([A-Z]\w*)::(?:get|is)([A-Z]\w*)/g)) {
          const ent = wm[1]; if (!entityTables[ent]) continue;
          if (!wrapperSetCols.has(ent)) wrapperSetCols.set(ent, new Set());
          wrapperSetCols.get(ent).add(snake(wm[2][0].toLowerCase() + wm[2].slice(1)));
        }
      }
      for (const [i, l] of lines.entries()) {
        for (const cm of l.matchAll(/\b([a-z_]\w*)\s*\.\s*(insert|updateById|update|save|saveOrUpdate|deleteById|delete|selectById|selectList|selectPage|selectCount|selectOne|selectObjs|selectMaps|exists|getById|listByIds|selectBatchIds|selectByMap)\s*\(/g)) {
          const recv = cm[1], method = cm[2];
          let entity = mapperVars.get(recv) || entityVars.get(recv);
          if (!entity) continue;
          const table = entityTables[entity];
          if (!table) continue;
          const isWrite = /^(insert|updateById|update|save|saveOrUpdate|deleteById|delete)$/.test(method);
          const op = /^(deleteById|delete)$/.test(method) ? 'DELETE'
            : /^(updateById|update)$/.test(method) ? 'UPDATE'
              : /^(insert|save|saveOrUpdate)$/.test(method) ? 'INSERT' : 'SELECT';
          const line = m.line + i;
          const writes = [];
          if (isWrite && op !== 'DELETE') {
            const cols = new Set(wrapperSetCols.get(entity) || []);
            // 根据 insert(x)/updateById(x)/update(x, w) 第一实参变量收集 setter 列
            const close = l.indexOf(')', cm.index + cm[0].length);
            const argPart = close > 0 ? l.slice(cm.index + cm[0].length, close) : '';
            const firstArg = argPart.split(',')[0].trim();
            const argVar = /^([a-z_]\w*)$/.exec(firstArg)?.[1];
            if (argVar && entityVars.get(argVar) === entity) {
              for (const sl of lines) {
                for (const sm of sl.matchAll(new RegExp(`\\b${argVar}\\s*\\.\\s*set([A-Z]\\w*)\\s*\\(`, 'g'))) {
                  const prop = sm[1][0].toLowerCase() + sm[1].slice(1);
                  const col = snake(prop);
                  if ((idx.tables?.get(table)?.columns || []).some((c) => c.name === col)) cols.add(col);
                }
              }
            } else if (!argVar) {
              // 例如 insert(new Entity()...) 或 builder：保守取 wrapper 设置列
            }
            writes.push({ op, table, cols: [...cols] });
          }
          // 查询/更新条件列：同方法内 Entity::getCol 条件引用
          const readTables = new Set([table]);
          if (op === 'SELECT' || isWrite) {
            for (const wm of lines.join('\n').matchAll(new RegExp(`\\.(?:eq|ne|in|notIn|like|likeLeft|likeRight|ge|gt|le|lt|between|isNull|isNotNull)\\s*\\(\\s*${entity}::(?:get|is)([A-Z]\\w*)`, 'g'))) {
              readTables.add(table);
              void wm;
            }
          }
          sites.push({
            repo, file: cls.file, line, kind: 'MP_MPLUS',
            method: `${cls.name}.${m.handler}`, op, tables: [...readTables],
            writes, readTables: [...readTables],
          });
        }
      }
    }
  }
  return sites;
}

function argCountAt(text, openParen) {
  let depth = 0, inStr = false, count = 0, hasToken = false;
  for (let i = openParen; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === '(') { depth++; continue; }
    if (c === ')') { depth--; if (depth === 0) return hasToken ? count + 1 : 0; continue; }
    if (depth === 1) {
      if (c === ',') { count++; continue; }
      if (!/\s/.test(c)) hasToken = true;
    }
  }
  return -1;
}

function makeCalleeResolver(idx) {
  const cache = new WeakMap();
  const oneType = (name) => idx.types[name]?.length === 1 ? idx.types[name][0] : undefined;
  return (m) => {
    if (cache.has(m)) return cache.get(m);
    const out = [];
    const seen = new Set();
    const body = m.body || '';
    for (const hit of body.matchAll(/\b(?:(\w+)\s*\.\s*)?(\w+)\s*\(/g)) {
      const [, varName, method] = hit;
      const openParen = hit.index + hit[0].length - 1;
      const argc = argCountAt(body, openParen);
      let target;
      if (!varName || varName === 'this') target = m.owner;
      else target = oneType(m.types?.[varName] || varName);
      if (!target) continue;
      let cands = (target.methods || []).filter((x) => x.handler === method);
      if (argc >= 0) {
        const byArity = cands.filter((x) => (x.params || []).length === argc);
        if (byArity.length) cands = byArity;
      }
      for (const c of cands) {
        const k = `${c.file}:${c.line}:${c.handler}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(c);
      }
    }
    cache.set(m, out);
    return out;
  };
}

function reachFrom(rootMethod, idx, resolver) {
  const result = [];
  const visited = new Set();
  const stack = [rootMethod];
  while (stack.length) {
    const m = stack.pop();
    const k = `${m.owner.name}.${m.handler}@${m.file}:${m.line}`;
    if (visited.has(k)) continue;
    visited.add(k);
    result.push(m);
    for (const c of resolver(m)) stack.push(c);
  }
  return result;
}

function resolveEntries(idxByRepo, apiJson, msgJson) {
  const reach = new Map(); // `${repo}|${Class}.${handler}` -> Set(label)
  const add = (key, label) => {
    if (!reach.has(key)) reach.set(key, new Set());
    reach.get(key).add(label);
  };
  const addMethod = (repo, m, label) => {
    add(`${repo}|${m.owner.name}.${m.handler}`, label);
  };
  // 预建每个仓的方法解析器
  const resolvers = new Map();
  for (const [repo, idx] of idxByRepo) resolvers.set(repo, makeCalleeResolver(idx));
  const reachCache = new Map(); // repo|class|handler|file|line -> methods[]
  const reachFor = (repo, cls, handler, file, line) => {
    const idx = idxByRepo.get(repo);
    if (!idx) return [];
    const ck = `${repo}|${cls}|${handler}|${file}|${line}`;
    if (reachCache.has(ck)) return reachCache.get(ck);
    const clsList = idx.types[cls] || [];
    let m = clsList.flatMap((c) => c.methods || []).find((x) => x.handler === handler && (!file || x.file === file) && (line == null || x.line === line));
    if (!m) m = clsList.flatMap((c) => c.methods || []).find((x) => x.handler === handler);
    const res = m ? reachFrom(m, idx, resolvers.get(repo)) : [];
    reachCache.set(ck, res);
    return res;
  };
  // HTTP：覆盖全部服务面/管理面端点（使用独立调用图，不依赖字段绑定）
  for (const ep of [...(apiJson?.servicePlane || []), ...(apiJson?.managementPlane || [])]) {
    const label = `HTTP ${ep.method} ${ep.path}`;
    for (const m of reachFor(ep.repo, ep.className, ep.handler, ep.file, ep.line)) addMethod(ep.repo, m, label);
    add(`${ep.repo}|${ep.className}.${ep.handler}`, label);
  }
  // MQ listeners
  for (const l of msgJson?.listeners || []) {
    const label = `MQ ${l.topic} → ${l.className}.${l.method}`;
    const file = (l.file || '').replace(/^.*?src\//, 'src/');
    for (const m of reachFor(l.repo, l.className, l.method, file, null)) addMethod(l.repo, m, label);
    add(`${l.repo}|${l.className}.${l.method}`, label);
  }
  // 定时任务 / 启动钩子
  for (const repo of idxByRepo.keys()) {
    const idx = idxByRepo.get(repo);
    if (!idx) continue;
    const fileTextCache = new Map();
    const fileText = (file) => {
      if (!fileTextCache.has(file)) fileTextCache.set(file, readText(path.join(idx.root, file)));
      return fileTextCache.get(file);
    };
    const addFrom = (cls, method, label) => {
      for (const m of reachFor(repo, cls, method, null, null)) addMethod(repo, m, label);
      add(`${repo}|${cls}.${method}`, label);
    };
    for (const cls of idx.classes) {
      for (const m of cls.methods || []) {
        if ((m.a || []).some((a) => /^@Scheduled\b/.test(a)) && !/^@Scheduled\b.*\bdisabled\b/i.test(m.a.join(' '))) {
          addFrom(cls.name, m.handler, `SCHEDULED ${cls.name}.${m.handler} @${cls.file}:${m.line}`);
        }
        if ((m.a || []).some((a) => /^@PostConstruct\b/.test(a))) {
          addFrom(cls.name, m.handler, `STARTUP @PostConstruct ${cls.name}.${m.handler} @${cls.file}:${m.line}`);
        }
      }
      const txt = cls.file && fs.existsSync(path.join(idx.root, cls.file)) ? fileText(cls.file) : '';
      const esc = cls.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:class|record)\\s+${esc}\\b[^{]*implements[^{]*(?:ApplicationRunner|CommandLineRunner)`).test(txt)) {
        if ((cls.methods || []).some((x) => x.handler === 'run')) addFrom(cls.name, 'run', `STARTUP ApplicationRunner ${cls.name}.run @${cls.file}`);
      }
      if (new RegExp(`(?:class|record)\\s+${esc}\\b[^{]*implements[^{]*(?:SmartInitializingSingleton|InitializingBean)`).test(txt)) {
        for (const m of cls.methods || []) {
          if (/^(afterPropertiesSet|afterSingletonsInstantiated)$/.test(m.handler)) addFrom(cls.name, m.handler, `STARTUP ${cls.name}.${m.handler} @${cls.file}:${m.line}`);
        }
      }
    }
  }
  return reach;
}

export function buildLineage(snapshotDir, dbJson, msgJson, apiJson, options = {}) {
  const repos = Array.isArray(options.repos) ? options.repos : [];
  const schemaTables = new Map();
  const colsByTable = new Map();
  for (const t of dbJson.schema.tables) {
    schemaTables.set(t.name, t);
    colsByTable.set(t.name, new Set((t.columns || []).map((c) => c.name)));
  }
  const schema = { tables: schemaTables, colsByTable };

  const idxByRepo = new Map();
  const methodByFile = new Map();
  for (const repo of repos) {
    const root = path.join(snapshotDir, repo);
    if (!fs.existsSync(root)) continue;
    const idx = index(root);
    idx.root = root;
    idx.tables = schemaTables;
    idxByRepo.set(repo, idx);
    for (const cls of idx.classes) {
      for (const m of cls.methods || []) {
        const endLine = m.line + (m.body ? m.body.split('\n').length - 1 : 0);
        const key = `${repo}|${cls.file}`;
        if (!methodByFile.has(key)) methodByFile.set(key, []);
        methodByFile.get(key).push({ line: m.line, endLine, className: cls.name, handler: m.handler });
      }
    }
  }

  const sites = [];
  for (const repo of repos) {
    const idx = idxByRepo.get(repo);
    if (!idx) continue;
    const root = path.join(snapshotDir, repo);
    sites.push(...xmlSqlSites(repo, root, schema));
    sites.push(...javaSqlSites(repo, root, idx, schema, methodByFile));
    sites.push(...mpSites(repo, root, idx));
  }

  // 去重：同一 repo/file/line/method/op/table 合并
  const dedup = new Map();
  for (const s of sites) {
    const key = `${s.repo}|${s.file}|${s.line}|${s.kind === 'MP_MPLUS' ? 'MP' : 'SQL'}|${s.op}|${s.tables.join(',')}|${(s.writes || []).map((w) => w.table + ':' + w.cols.join('+')).join(';')}`;
    if (!dedup.has(key)) dedup.set(key, s);
  }
  const uniqueSites = [...dedup.values()];

  const reach = resolveEntries(idxByRepo, apiJson, msgJson);
  for (const s of uniqueSites) {
    const labels = s.method ? [...(reach.get(`${s.repo}|${s.method}`) || [])] : [];
    s.entries = uniq(labels);
  }

  // 按表聚合
  const byTable = new Map();
  for (const t of dbJson.schema.tables) {
    const writers = [];
    const readers = [];
    for (const s of uniqueSites) {
      const w = (s.writes || []).filter((x) => x.table === t.name);
      if (w.length) {
        writers.push({
          op: w[0].op, cols: uniq(w.flatMap((x) => x.cols || [])), site: `${s.repo}:${s.file}:${s.line}`,
          method: s.method, kind: s.kind, entries: s.entries,
        });
      } else if (s.op === 'SELECT' && (s.readTables || s.tables || []).includes(t.name)) {
        readers.push({
          site: `${s.repo}:${s.file}:${s.line}`, method: s.method, kind: s.kind, entries: s.entries,
        });
      } else if ((s.readTables || s.tables || []).includes(t.name) && s.op !== 'SELECT') {
        readers.push({
          site: `${s.repo}:${s.file}:${s.line}`, method: s.method, kind: s.kind, entries: s.entries,
        });
      }
    }
    const triggers = (t.triggers || []).map((tr) => ({
      name: tr.name, timing: tr.timing, events: tr.events, ofCols: tr.ofCols || [], function: tr.function,
    }));
    const colsSource = (t.columns || []).map((c) => ({ name: c.name, addedIn: c.addedIn || t.createdIn || '' }));
    const dataFixes = (dbJson.schema.dataFixes || []).filter((f) => f.table === t.name).map((f) => ({ kind: f.kind, file: f.file, line: f.line }));
    byTable.set(t.name, {
      name: t.name,
      comment: t.comment || '',
      createdIn: t.createdIn,
      columns: (t.columns || []).map((c) => ({ name: c.name, type: c.displayType || c.type, notNull: !!c.notNull, addedIn: c.addedIn || t.createdIn || '' })),
      pk: t.pk || [],
      fks: (t.fks || []),
      partitions: (t.partitions || []).length,
      triggers,
      dataFixes,
      writers: writers.sort((a, b) => a.site.localeCompare(b.site)),
      readers: readers.sort((a, b) => a.site.localeCompare(b.site)),
    });
  }

  // 表间关系（上游）
  const fkUpstream = new Map();
  for (const fk of dbJson.relations?.physicalFks || []) {
    if (!fkUpstream.has(fk.childTable)) fkUpstream.set(fk.childTable, []);
    fkUpstream.get(fk.childTable).push({ parent: fk.parentTable, cols: fk.pairs || fk.cols || [], kind: 'FK', name: fk.name });
  }
  const inferredUpstream = new Map();
  for (const r of dbJson.relations?.inferredRelations || []) {
    if (r.level === 'SQL_JOIN') {
      if (!inferredUpstream.has(r.childTable)) inferredUpstream.set(r.childTable, []);
      inferredUpstream.get(r.childTable).push({ parent: r.parentTable, childCol: r.childCol, parentCol: r.parentCol, level: r.level, kind: r.kind });
    }
  }
  for (const [name, t] of byTable) {
    t.upstream = {
      physical: fkUpstream.get(name) || [],
      sqlJoin: (inferredUpstream.get(name) || []).slice(0, 15),
    };
  }

  // 入口统计
  const entries = { http: 0, mq: (msgJson?.listeners || []).length, scheduled: 0, startup: 0 };
  const scheduledList = [];
  const startupList = [];
  for (const repo of repos) {
    const idx = idxByRepo.get(repo);
    if (!idx) continue;
    for (const cls of idx.classes) {
      for (const m of cls.methods || []) {
        if ((m.a || []).some((a) => /^@Scheduled\b/.test(a))) scheduledList.push(`${repo}:${cls.name}.${m.handler} @${cls.file}:${m.line}`);
        if ((m.a || []).some((a) => /^@PostConstruct\b/.test(a))) startupList.push(`${repo}:${cls.name}.${m.handler} @${cls.file}:${m.line}`);
      }
    }
  }
  entries.http = (apiJson?.servicePlane?.length || 0) + (apiJson?.managementPlane?.length || 0);
  entries.scheduled = scheduledList.length;
  entries.startup = startupList.length;

  // 覆盖率：SQL/MP 站点有多少归属到入口
  const withEntries = uniqueSites.filter((s) => s.entries.length).length;
  const writeSites = uniqueSites.filter((s) => (s.writes || []).length);
  const readSites = uniqueSites.filter((s) => s.op === 'SELECT');

  // Configured business chains (scan.lineage.flows).
  const chains = Array.isArray(options.flows) ? options.flows : [];
  const flowData = chains.map((c) => {
    const edges = [];
    for (const t of c.tables) {
      const tb = byTable.get(t);
      if (!tb) continue;
      for (const w of tb.writers.slice(0, 12)) {
        for (const e of (w.entries.length ? w.entries.slice(0, 3) : ['(无入口标注)'])) {
          edges.push({ entry: e, method: w.method || '', table: t, op: w.op, site: w.site });
        }
      }
    }
    return { ...c, edges };
  });

  // 未归属站点的聚合（便于人工核对）
  const unattributed = uniqueSites.filter((s) => !s.entries.length).map((s) => ({
    repo: s.repo, file: s.file, line: s.line, kind: s.kind, op: s.op, tables: s.tables, method: s.method,
  }));

  const summary = {
    tables: byTable.size,
    columns: dbJson.schema.tables.reduce((a, t) => a + (t.columns || []).length, 0),
    triggers: dbJson.schema.tables.reduce((a, t) => a + (t.triggers || []).length, 0),
    dataFixes: dbJson.schema.dataFixes?.length || 0,
    sqlSites: uniqueSites.length,
    writeSites: writeSites.length,
    readSites: readSites.length,
    sitesWithEntries: withEntries,
    siteEntryCoverage: uniqueSites.length ? `${((withEntries * 100) / uniqueSites.length).toFixed(1)}%` : '0%',
    entries,
    unattributedSites: unattributed.length,
    tablesWithWriters: [...byTable.values()].filter((t) => t.writers.length).length,
    tablesWithReaders: [...byTable.values()].filter((t) => t.readers.length).length,
  };

  return {
    summary,
    entries: { http: entries.http, mq: (msgJson?.listeners || []).map((l) => `${l.repo}:${l.className}.${l.method} (${l.topic})`), scheduled: uniq(scheduledList), startup: uniq(startupList) },
    sites: uniqueSites,
    tables: [...byTable.values()],
    flows: flowData,
    unattributed,
    scheduledList: uniq(scheduledList),
    startupList: uniq(startupList),
  };
}
