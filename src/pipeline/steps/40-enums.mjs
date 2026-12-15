// 步骤 40：产出契约文档④《跨仓/单仓枚举、值域、前端常量与代码硬编码清单》（04-enums.json + 04-enums.md）。
import path from 'node:path';
import { SNAPSHOT_DIR, OUT_DIR, JAVA_REPOS, FRONT_REPOS, REPOS, ROLES, SCAN_CONFIG, findRepoByKind } from '../config.mjs';
import { readJson, readText, writeJson, writeText, exists, table, code, groupBy } from '../lib/util.mjs';
import { indexJavaSources } from '../lib/java-index.mjs';
import { extractCheckDomains, extractDictionaryTables } from '../lib/check-domains.mjs';
import { extractFrontConstants } from '../lib/front-enums.mjs';
import { buildCodeIndex, scanHardcodes } from '../lib/hardcode.mjs';
import { replayMigrations } from '../lib/ddl-replay.mjs';

// 同一枚举名在多个仓定义时，比较取值差异（精确集合 vs 大小写差异）
function analyzeCrossRepoEnumDiffs(javaEnums, contractLabel) {
  const byName = groupBy(javaEnums, (e) => e.name);
  const out = [];
  for (const [name, list] of [...byName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const distinctRepos = [...new Set(list.map((e) => e.repo))];
    if (list.length < 2) continue;
    const hasContract = !!contractLabel && list.some((e) => e.repo === contractLabel);
    const sets = list.map((e) => ({
      repo: e.repo, file: e.file, line: e.line,
      wires: [...new Set(e.constants.map((c) => c.wire))].sort(),
      lowerWires: [...new Set(e.constants.map((c) => c.wire.toLowerCase()))].sort(),
    }));
    const sigs = new Set(sets.map((s) => s.wires.join('|')));
    const lowSigs = new Set(sets.map((s) => s.lowerWires.join('|')));
    let status = 'SAME_VALUES_DUPLICATE';
    if (sigs.size > 1 && lowSigs.size === 1) status = 'CASE_DIFF';
    else if (sigs.size > 1) status = 'VALUE_DIFF';
    out.push({ name, repos: distinctRepos, count: list.length, hasContract, status, definitions: sets });
  }
  const rank = { VALUE_DIFF: 0, CASE_DIFF: 1, SAME_VALUES_DUPLICATE: 2 };
  out.sort((a, b) => rank[a.status] - rank[b.status] || (b.hasContract - a.hasContract) || a.name.localeCompare(b.name));
  return out;
}

// Optionally reconcile contract class names against a configured registry document.
function reconcileCodeRegistry(contractClasses, umbrellaSnapDir, registryPath) {
  if (!registryPath) {
    return { available: false, reason: '未配置 scan.contract.registryPath', categories: [], uncoveredContractClasses: [] };
  }
  if (!path.isAbsolute(registryPath) && !umbrellaSnapDir) {
    return { available: false, reason: '未配置 roles.umbrella，无法解析登记册相对路径', categories: [], uncoveredContractClasses: [] };
  }
  const p = path.isAbsolute(registryPath) ? registryPath : path.join(umbrellaSnapDir, registryPath);
  if (!exists(p)) return { available: false, reason: `未找到 ${registryPath}`, categories: [], uncoveredContractClasses: [] };
  const text = readText(p);
  const categories = [];
  let cur = null;
  for (const line of text.split('\n')) {
    const hm = /^###\s+(\d+)\.\s+(.+?)\s*$/.exec(line);
    if (hm) { cur = { num: Number(hm[1]), title: hm[2], defLine: '', matchedContract: [] }; categories.push(cur); continue; }
    if (cur && /^\|\s*定义位置\s*\|/.test(line)) {
      const cells = line.split('|').map((x) => x.trim());
      cur.defLine = cells[2] || '';
      for (const cls of contractClasses) {
        if (new RegExp(`\\b${cls}\\b`).test(cur.defLine)) cur.matchedContract.push(cls);
      }
    }
  }
  const mentioned = new Set(categories.flatMap((c) => c.matchedContract));
  const uncoveredContractClasses = contractClasses.filter((c) => !mentioned.has(c)).sort();
  return { available: true, totalCategories: categories.length, categories, uncoveredContractClasses };
}

function renderMarkdown(data, manifest) {
  const { meta, summary, contract, repoEnums, crossDiffs, registryCheck, closedSets, checkDomains, dictTables, front, hardcodes, contractLabel } = data;
  const lines = [];
  const shas = Object.entries(manifest?.repos || {})
    .filter(([k]) => [...JAVA_REPOS, ...FRONT_REPOS].includes(k))
    .map(([k, v]) => `\`${k}@${v.shortSha}\``).join(' · ');

  lines.push('# 04 · 跨仓枚举、单仓枚举、值域、前端常量与硬编码清单');
  lines.push('');
  lines.push(`> 生成时间：${meta.generatedAt} · 快照：${shas}`);
  lines.push('');
  lines.push('## 总览指标');
  lines.push('');
  lines.push(table(
    ['类别', '数量', '说明'],
    [
      [`跨仓契约库枚举（${contractLabel || '未配置'}）`, summary.contractEnums, `另含常量类/闭集 ${summary.contractSets} 个（静态字符串常量 ${summary.contractStrings} 条）`],
      ['单仓 Java 枚举', summary.repoEnums, JAVA_REPOS.map((r) => `${r}: ${repoEnums.filter((e) => e.repo === r).length}`).join(' · ')],
      ['同名枚举跨仓冲突 / 重复定义', crossDiffs.length, `取值不同 ${crossDiffs.filter((d) => d.status === 'VALUE_DIFF').length} · 仅大小写不同 ${crossDiffs.filter((d) => d.status === 'CASE_DIFF').length} · 值相同待收敛 ${crossDiffs.filter((d) => d.status === 'SAME_VALUES_DUPLICATE').length}`],
      ['Java 静态闭集（Set/List/Map.of）', summary.closedSets, `另检出行内 Set/List.of 闭集 ${summary.inlineSets} 处`],
      ['数据库 CHECK 字符串值域', summary.checkDomains, `闭集 ${checkDomains.filter((d) => !d.open).length} 列 · 开集/排除 ${checkDomains.filter((d) => d.open).length} 列；字典表 ${dictTables.length} 张`],
      ['前端常量 / 枚举', summary.frontConstants, `TS enum ${front.tsEnums.length} · as const ${front.asConsts.length} · 联合类型 ${front.unionTypes.length}`],
      ['Java 硬编码字面量', summary.javaHardcodes, `命中契约/枚举/常量应改用常量 ${summary.javaHardcodesRegistered}（其中命中契约库 ${summary.javaHardcodesInContract}、大小写不符 ${summary.javaHardcodesCaseMismatch}）· 未登记硬编码定义 ${summary.javaHardcodesUnregistered}`],
      ['SQL / Mapper XML 硬编码字面量', summary.sqlHardcodes, `大小写不符 ${summary.sqlHardcodesCaseMismatch}`],
    ],
  ));

  // 1. 跨仓契约库
  lines.push('');
  lines.push(`## 1. 跨仓契约库枚举与常量（\`${contractLabel || '未配置'}\`）`);
  lines.push('');
  lines.push(table(
    ['枚举名', '包 / 文件', '成员数', 'wire 取值'],
    contract.enums.map((e) => [
      code(e.name),
      `${e.file}:${e.line}`,
      e.constants.length,
      e.constants.map((c) => (c.wire === c.name ? code(c.name) : `${c.name}=${code(c.wire)}`)).join(', '),
    ]),
  ));
  if (contract.sets.length || contract.strings.length) {
    lines.push('');
    lines.push('### 1.1 契约库常量闭集与键表（非 enum）');
    lines.push('');
    const byFile = groupBy(contract.strings, (c) => c.file);
    const rows = [];
    for (const s of contract.sets) {
      rows.push([code(`${path.basename(s.file, '.java')}.${s.name}`), `${s.file}:${s.line}`, s.factory, (s.values || []).slice(0, 12).map(code).join(', ') + (s.values.length > 12 ? ` 等 ${s.values.length} 项` : '')]);
    }
    for (const [file, list] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      rows.push([code(path.basename(file, '.java')), file, `static final (${list.length})`, list.slice(0, 10).map((c) => `${c.name}=${code(c.value)}`).join(', ') + (list.length > 10 ? '…' : '')]);
    }
    lines.push(table(['类 / 成员', '文件', '形式', '取值'], rows));
  }

  // 1.2 Optional registry reconciliation
  lines.push('');
  lines.push('### 1.2 与配置登记册对账');
  lines.push('');
  if (!registryCheck.available) {
    lines.push(`> 未执行登记册对账：${registryCheck.reason || '未配置'}`);
  } else {
    lines.push(`> 登记册共 **${registryCheck.totalCategories}** 类；契约库有 **${registryCheck.uncoveredContractClasses.length}** 个枚举/常量类尚未写入登记册「定义位置」列：${registryCheck.uncoveredContractClasses.length ? registryCheck.uncoveredContractClasses.map(code).join(', ') : '无（全部已登记）'}。`);
    lines.push('');
    lines.push(table(
      ['#', '登记类别', '已映射到契约库类', '登记册所写定义位置（摘录）'],
      registryCheck.categories.map((c) => [
        c.num, c.title,
        c.matchedContract.length ? c.matchedContract.map(code).join(', ') : '（未迁入契约库 / DB 配置）',
        c.defLine.slice(0, 110) + (c.defLine.length > 110 ? '…' : ''),
      ]),
    ));
  }

  // 2. 跨仓同名枚举差异
  lines.push('');
  lines.push('## 2. 同名枚举跨仓差异与重复定义');
  lines.push('');
  if (!crossDiffs.length) {
    lines.push('> 未检出跨仓同名枚举。');
  } else {
    const badge = { VALUE_DIFF: '🔴 取值不同', CASE_DIFF: '🟠 大小写不同', SAME_VALUES_DUPLICATE: '🟡 值相同但多仓重复定义' };
    lines.push(table(
      ['枚举名', '状态', '涉及仓', '各仓定义与 wire 值'],
      crossDiffs.map((d) => [
        code(d.name),
        badge[d.status],
        d.repos.join(', '),
        d.definitions.map((x) => `**${x.repo}**(\`${x.file}:${x.line}\`): ${x.wires.join(',')}`).join(' ； '),
      ]),
    ));
  }

  // 3. 单仓枚举与闭集
  lines.push('');
  lines.push('## 3. 各业务仓枚举与常量闭集');
  lines.push('');
  for (const repo of JAVA_REPOS) {
    const list = repoEnums.filter((e) => e.repo === repo);
    lines.push(`### 3.${JAVA_REPOS.indexOf(repo) + 1} ${repo}（${list.length} 个枚举）`);
    lines.push('');
    if (!list.length) { lines.push('> 无。'); lines.push(''); continue; }
    lines.push(table(
      ['枚举名', '文件:行', '成员数', 'wire 取值'],
      list.map((e) => [
        code(e.name), `${e.file}:${e.line}`, e.constants.length,
        e.constants.slice(0, 14).map((c) => (c.wire === c.name ? code(c.name) : `${c.name}=${code(c.wire)}`)).join(', ') + (e.constants.length > 14 ? ` 等 ${e.constants.length} 项` : ''),
      ]),
    ));
    lines.push('');
  }

  lines.push(`### 3.5 各仓命名闭集（\`static final Set/List/Map.of\`，共 ${closedSets.length} 处）`);
  lines.push('');
  lines.push(table(
    ['仓库', '类.字段', '文件:行', '构造', '取值（最多列 10 项）'],
    closedSets.map((s) => [
      s.repo,
      code(`${path.basename(s.file, '.java')}.${s.name}`),
      `${s.file}:${s.line}`,
      code(s.factory),
      (s.values || []).slice(0, 10).map(code).join(', ') + ((s.values?.length || 0) > 10 ? ` 等 ${s.values.length} 项` : ''),
    ]),
  ));

  // 4. 数据库 CHECK 值域与字典表
  lines.push('');
  lines.push('## 4. 数据库 CHECK 值域与配置字典表');
  lines.push('');
  lines.push('### 4.1 字典表结构与系统种子');
  lines.push('');
  lines.push(table(
    ['表名', '说明', '主键', '主要列', '种子迁移（摘录）'],
    dictTables.map((d) => [
      code(d.table), d.comment || '—', code(d.pk.join(', ')),
      d.columns.slice(0, 8).join(', ') + (d.columns.length > 8 ? ` 等 ${d.columns.length} 列` : ''),
      d.seedMigrations.length ? d.seedMigrations.map((s) => `${s.file}(${s.sampleCodes.slice(0, 5).join(',')})`).join('；') : '无 SQL 种子',
    ]),
  ));
  lines.push('');
  lines.push(`### 4.2 数据库 CHECK 字符串值域（${checkDomains.length} 列）`);
  lines.push('');
  lines.push(table(
    ['表.列', '类型', '默认', '形态', '允许值 / 排除值', '来源迁移'],
    checkDomains.map((d) => [
      code(`${d.table}.${d.column}`),
      code(d.type),
      d.default ? code(d.default) : '—',
      d.open ? '开集/排除' : (d.multiCol ? '多列复合' : '闭集'),
      [d.allow.length ? `IN(${d.allow.map(code).join(', ')})` : '', d.deny.length ? `NOT IN(${d.deny.map(code).join(', ')})` : ''].filter(Boolean).join(' ; '),
      d.constraints.map((c) => `${c.name}@${c.s}`).join('；'),
    ]),
  ));

  // 5. 前端常量与枚举
  lines.push('');
  lines.push('## 5. 前端枚举与常量');
  lines.push('');
  if (front.tsEnums.length) {
    lines.push(`### 5.1 TypeScript enum（${front.tsEnums.length} 个）`);
    lines.push('');
    lines.push(table(
      ['仓库', '枚举名', '文件:行', '成员'],
      front.tsEnums.map((e) => [e.repo, code(e.name), `${e.file}:${e.line}`, e.members.map((m) => `${m.name}=${code(m.wire)}`).join(', ')]),
    ));
    lines.push('');
  }
  lines.push(`### 5.2 前端 \`as const\` 常量与联合类型（\`as const\` ${front.asConsts.length} · 联合类型 ${front.unionTypes.length}）`);
  lines.push('');
  const frontRows = [
    ...front.asConsts.map((c) => [c.repo, `as const (${c.kind})`, code(c.name), `${c.file}:${c.line}`, c.values.slice(0, 10).map(code).join(', ') + (c.values.length > 10 ? ` 等 ${c.values.length} 项` : '')]),
    ...front.unionTypes.map((u) => [u.repo, 'union type', code(u.name), `${u.file}:${u.line}`, u.values.slice(0, 10).map(code).join(', ') + (u.values.length > 10 ? ` 等 ${u.values.length} 项` : '')]),
  ];
  lines.push(table(['仓库', '形式', '名称', '文件:行', '取值'], frontRows));

  // 6. 代码硬编码字面量清单
  lines.push('');
  lines.push('## 6. 代码硬编码字面量清单');
  lines.push('');
  const regJava = hardcodes.java.filter((h) => h.category === 'matches-registry');
  const unregJava = hardcodes.java.filter((h) => h.category === 'unregistered-code-literal');

  // 6.1 命中契约库或大小写不符的高优先硬编码（先排「契约库 + 大小写不符」，再排「契约库一致」，再排「其它大小写不符」）
  const priorityJava = regJava
    .filter((h) => h.inContract || h.caseMismatch)
    .sort((a, b) =>
      ((b.inContract && b.caseMismatch) - (a.inContract && a.caseMismatch))
      || (b.caseMismatch - a.caseMismatch)
      || (b.inContract - a.inContract)
      || a.repo.localeCompare(b.repo)
      || a.file.localeCompare(b.file)
      || a.line - b.line);
  lines.push(`### 6.1 高优先：Java 直接写字面量但契约库已有定义或大小写不符（${priorityJava.length} 处）`);
  lines.push('');
  lines.push(table(
    ['仓库', '文件:行', '字面量', '写法上下文', '已用常量', '大小写一致', '建议改用常量'],
    priorityJava.slice(0, 250).map((h) => [
      h.repo, `${h.file}:${h.line}`, code(h.value), `${h.ctx}: ${h.target}`,
      '否', h.caseMismatch ? '🔴 不符' : '一致', code(h.suggestedConstant),
    ]),
  ));
  if (priorityJava.length > 250) lines.push(`\n> 本表展示前 250 条，全部 ${priorityJava.length} 条见 \`04-enums.json\`。`);

  // 6.2 其余命中单仓枚举/常量/CHECK 的 Java 字面量（按字面量汇总 + 样例位置）
  const otherReg = regJava.filter((h) => !h.inContract && !h.caseMismatch);
  const byVal = [...groupBy(otherReg, (h) => h.value).entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  lines.push('');
  lines.push(`### 6.2 其余命中单仓枚举/常量/CHECK 的 Java 字面量（${otherReg.length} 处 / ${byVal.length} 个值，按值汇总）`);
  lines.push('');
  lines.push(table(
    ['字面量', '次数', '涉及仓', '已有常量/CHECK', '代表位置（最多列 3 处）'],
    byVal.slice(0, 120).map(([val, list]) => [
      code(val), list.length, [...new Set(list.map((x) => x.repo))].join(', '),
      code(list[0].suggestedConstant),
      list.slice(0, 3).map((x) => `${x.repo}:${x.file}:${x.line}`).join('；'),
    ]),
  ));
  if (byVal.length > 120) lines.push(`\n> 展示前 120 个值，完整明细见 \`04-enums.json\`。`);

  // 6.3 未登记硬编码定义（String code = "0001" 类）
  lines.push('');
  lines.push(`### 6.3 未登记硬编码定义（如 \`String code = "0001"\`、\`put("eventType", ...)\`、\`case "..."\`，共 ${unregJava.length} 处）`);
  lines.push('');
  lines.push(table(
    ['仓库', '文件:行', '字面量', '写法上下文', '已用常量'],
    unregJava.slice(0, 200).map((h) => [h.repo, `${h.file}:${h.line}`, code(h.value), `${h.ctx}: ${h.target}`, '否（未登记）']),
  ));
  if (unregJava.length > 200) lines.push(`\n> 展示前 200 条，全部 ${unregJava.length} 条见 \`04-enums.json\`。`);

  // 6.4 SQL / Mapper XML 硬编码
  const sqlCaseBad = hardcodes.sql.filter((s) => s.caseMismatch);
  const sqlByKey = [...groupBy(hardcodes.sql, (s) => `${s.table || '?'}|${s.column || '?'}|${s.value}`).entries()]
    .sort((a, b) => (b[1][0].caseMismatch - a[1][0].caseMismatch) || b[1].length - a[1].length);
  lines.push('');
  lines.push(`### 6.4 SQL / Mapper XML 中的硬编码编码值（共 ${hardcodes.sql.length} 处，大小写不符 ${sqlCaseBad.length} 处）`);
  lines.push('');
  lines.push(table(
    ['表.列', '字面量', '次数', '大小写', '对应常量/CHECK', '样例位置（最多 2 处）'],
    sqlByKey.slice(0, 150).map(([, list]) => {
      const f = list[0];
      return [
        code(f.table ? `${f.table}.${f.column}` : (f.column || '—')),
        code(f.value),
        list.length,
        f.caseMismatch ? '🔴 不符' : '一致',
        code(f.suggestedConstant),
        list.slice(0, 2).map((x) => `${x.repo}:${x.file}:${x.line}`).join('；'),
      ];
    }),
  ));
  if (sqlByKey.length > 150) lines.push(`\n> 展示前 150 组，全部 ${hardcodes.sql.length} 处见 \`04-enums.json\`。`);

  return `${lines.join('\n')}\n`;
}

export function runEnums() {
  const manifest = readJson(path.join(OUT_DIR, 'manifest.json'));
  const javaSnaps = Object.fromEntries(JAVA_REPOS.map((r) => [r, path.join(SNAPSHOT_DIR, r)]));
  const frontSnaps = Object.fromEntries(FRONT_REPOS.map((r) => [r, path.join(SNAPSHOT_DIR, r)]));
  const contractRepo = ROLES.contractRepo || ROLES.engine || null;
  const contractModule = ROLES.contractModule || (contractRepo ? REPOS[contractRepo]?.contractModule : null) || null;
  const contractLabel = SCAN_CONFIG.contract?.label || contractModule || contractRepo || null;
  const umbrellaRepo = ROLES.umbrella || findRepoByKind('umbrella');
  const umbrellaSnap = umbrellaRepo ? path.join(SNAPSHOT_DIR, umbrellaRepo) : null;
  const backendRepo = ROLES.backend || Object.keys(REPOS).find((name) => REPOS[name].kind === 'java' && REPOS[name].migrations) || null;
  const backendSnap = backendRepo ? path.join(SNAPSHOT_DIR, backendRepo) : null;
  const migDir = backendSnap && REPOS[backendRepo].migrations ? path.join(backendSnap, REPOS[backendRepo].migrations) : null;
  const javaMigDir = backendSnap && REPOS[backendRepo].javaMigrations ? path.join(backendSnap, REPOS[backendRepo].javaMigrations) : null;

  // 优先复用步骤 20 已产出的表模型，缺则现场离线回放
  const dbJson = readJson(path.join(OUT_DIR, '01-database.json'));
  const schema = dbJson?.schema || (migDir ? replayMigrations(migDir, javaMigDir) : null);
  if (!schema) throw new Error('配置缺少 roles.backend 的迁移目录，且没有 01-database.json');
  const colMap = new Map(schema.tables.map((t) => [t.name, new Set(t.columns.map((c) => c.name))]));

  const javaIdx = indexJavaSources(javaSnaps, { contractRepo, contractModule, contractLabel });
  const checkDomains = extractCheckDomains(schema);
  const dictTables = extractDictionaryTables(schema, migDir);
  const front = extractFrontConstants(frontSnaps);

  const isContractRepo = (repo) => !!contractLabel && repo === contractLabel;
  const contractEnums = javaIdx.enums.filter((e) => isContractRepo(e.repo)).sort((a, b) => a.name.localeCompare(b.name));
  const repoEnums = javaIdx.enums.filter((e) => !isContractRepo(e.repo)).sort((a, b) => a.repo.localeCompare(b.repo) || a.name.localeCompare(b.name));
  const contractSets = javaIdx.closedSets.filter((s) => isContractRepo(s.repo));
  const contractStrings = javaIdx.constants.filter((c) => isContractRepo(c.repo));
  const repoSets = javaIdx.closedSets.filter((s) => !isContractRepo(s.repo));

  const crossDiffs = analyzeCrossRepoEnumDiffs(javaIdx.enums, contractLabel);
  const contractClassNames = [...new Set([
    ...contractEnums.map((e) => e.name),
    ...contractSets.map((s) => path.basename(s.file, '.java')),
    ...contractStrings.map((c) => path.basename(c.file, '.java')),
  ])].sort();
  const registryCheck = reconcileCodeRegistry(contractClassNames, umbrellaSnap, SCAN_CONFIG.contract?.registryPath || null);

  const codeIndex = buildCodeIndex({
    enums: javaIdx.enums,
    constants: javaIdx.constants,
    closedSets: javaIdx.closedSets,
    checkDomains,
  }, { contractLabel });
  const hardcodes = scanHardcodes(javaSnaps, codeIndex, colMap, { contractModule, contractLabel });

  const regJava = hardcodes.java.filter((h) => h.category === 'matches-registry');
  const unregJava = hardcodes.java.filter((h) => h.category === 'unregistered-code-literal');

  const result = {
    meta: { generatedAt: new Date().toISOString(), javaFilesScanned: javaIdx.files },
    contractLabel,
    summary: {
      contractEnums: contractEnums.length,
      contractSets: contractSets.length,
      contractStrings: contractStrings.length,
      repoEnums: repoEnums.length,
      crossEnumDiffs: crossDiffs.length,
      closedSets: repoSets.length,
      inlineSets: javaIdx.inlineSets.length,
      checkDomains: checkDomains.length,
      dictTables: dictTables.length,
      frontConstants: front.tsEnums.length + front.asConsts.length + front.unionTypes.length,
      javaHardcodes: hardcodes.java.length,
      javaHardcodesRegistered: regJava.length,
      javaHardcodesInContract: regJava.filter((h) => h.inContract).length,
      javaHardcodesCaseMismatch: regJava.filter((h) => h.caseMismatch).length,
      javaHardcodesUnregistered: unregJava.length,
      sqlHardcodes: hardcodes.sql.length,
      sqlHardcodesCaseMismatch: hardcodes.sql.filter((s) => s.caseMismatch).length,
      hardcodes: hardcodes.java.length + hardcodes.sql.length,
    },
    contract: { enums: contractEnums, sets: contractSets, strings: contractStrings },
    repoEnums,
    crossDiffs,
    registryCheck,
    closedSets: repoSets,
    inlineSets: javaIdx.inlineSets,
    constants: javaIdx.constants.filter((c) => !isContractRepo(c.repo)),
    checkDomains,
    dictTables,
    front,
    hardcodes,
  };

  writeJson(path.join(OUT_DIR, '04-enums.json'), result);
  writeText(path.join(OUT_DIR, '04-enums.md'), renderMarkdown(result, manifest));
  return result;
}
