// 规则执行器底层检查集合：
//   1) 复用既有检查器：契约一致性、代码归一、Flyway 迁移
//   2) 流水线自有机器规则：列精度、表关联类型、可选测试 schema 同步、@Valid 无约束类型、
//      MyBatis 数值 != ''、金额浮点与 BigDecimal.equals、默认时区、消息字段对照、通知路由、无 Outbox 直发、契约硬编码
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { walk, readText, exists, isDir, toPosix, lineStarts, lineOf } from './util.mjs';
import { lexJava } from './java-lex.mjs';
import { replaySqlFile } from './ddl-replay.mjs';
import { REPOS } from '../config.mjs';
import { checkSource as checkCmcSource } from '../../tools/check-contract-consistency.mjs';
import {
  checkSource as checkNgSource,
  checkEnumDomains,
  enumsIn,
  extractDomains,
  validateRegistry,
} from '../../tools/check-code-normalization.mjs';
import { fingerprint, loadExceptions } from '../../tools/gate.mjs';

const TOOLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools');

const MAIN_JAVA = /(^|\/)src\/main\/java\/.+\.java$/;
const MAIN_XML = /(^|\/)src\/main\/resources\/.+\.xml$/;
const MAIN_SQL = /(^|\/)src\/main\/resources\/.+\.sql$/i;

function collectMainFiles(repoRoot, contractModule) {
  const out = [];
  const submount = ['src/main/java', 'src/main/resources'];
  if (contractModule) submount.push(`${contractModule.replace(/\\/g, '/')}/src/main/java`);
  for (const sub of submount) {
    const dir = path.join(repoRoot, sub);
    if (!fs.existsSync(dir)) continue;
    for (const abs of walk(dir)) {
      const rel = toPosix(path.relative(repoRoot, abs));
      if (MAIN_JAVA.test(rel) || MAIN_XML.test(rel) || MAIN_SQL.test(rel)) out.push({ abs, rel });
    }
  }
  return out;
}

// ---------- 1) 既有检查器适配（纯只读跑在快照目录上，不依赖快照含 .git） ----------

export async function runCmcOnSnapshots(javaSnaps, options = {}) {
  const excPath = options.exceptionsPath;
  const { entries: exceptions, errors: exceptionErrors } = excPath && exists(excPath)
    ? loadExceptions(excPath)
    : { entries: [], errors: [] };
  const serviceOwnedEnums = new Set(options.serviceOwnedEnums || []);

  // 先在内存中建 4 仓枚举索引，替代 CMC 原先对兄弟仓跑 git grep
  const repoEnums = new Map(); // repo -> Map<enumName, Set<const>>
  const filesByRepo = new Map();
  for (const [repo, root] of Object.entries(javaSnaps)) {
    const contractModule = repo === options.contractRepo ? options.contractModule : null;
    const files = collectMainFiles(root, contractModule);
    filesByRepo.set(repo, files);
    const emap = new Map();
    for (const { abs, rel } of files) {
      if (!MAIN_JAVA.test(rel)) continue;
      for (const e of enumsIn(readText(abs))) {
        if (serviceOwnedEnums.has(e.name) || !e.names.length) continue;
        if (!emap.has(e.name)) emap.set(e.name, []);
        emap.get(e.name).push({ repo, constants: e.names });
      }
    }
    repoEnums.set(repo, emap);
  }

  const findings = [];
  const rawCounts = { block: 0, warn: 0, byRule: {} };
  for (const [repo] of Object.entries(javaSnaps)) {
    const lookup = (name) => {
      const others = [];
      for (const [otherRepo, emap] of repoEnums.entries()) {
        if (otherRepo === repo) continue;
        if (emap.has(name)) others.push(...emap.get(name));
      }
      return others;
    };
    for (const { abs, rel } of filesByRepo.get(repo)) {
      const hits = checkCmcSource(rel, readText(abs), lookup);
      for (const h of hits) {
        const f = { ...h, repo };
        const fp = fingerprint(f);
        if (exceptions.some((e) => e.rule === f.rule && e.repo === f.repo && e.path === f.path && e.fingerprint === fp)) continue;
        rawCounts.byRule[f.rule] = (rawCounts.byRule[f.rule] || 0) + 1;
        if (f.severity === 'block') rawCounts.block++; else rawCounts.warn++;
        findings.push({
          ruleId: f.rule,
          sourceTool: 'contract-consistency',
          sourceRule: f.rule,
          severity: f.severity === 'block' ? (f.rule === 'C01-cross-repo-enum' ? 'HIGH' : 'MEDIUM') : 'LOW',
          toolSeverity: f.severity,
          location: `${repo}:${f.path}:${f.line}`,
          summary: f.message,
          snippet: f.text,
          status: '已确认',
        });
      }
    }
  }
  return { executed: true, tool: 'check-contract-consistency.mjs', counts: rawCounts, exceptionErrors, findings };
}

export async function runNgOnSnapshots(javaSnaps, options = {}) {
  const regPath = options.registryPath;
  const excPath = options.exceptionsPath;
  const backend = options.backendRepo
    || Object.entries(REPOS).find(([, spec]) => spec.kind === 'java' && spec.migrations)?.[0];
  const migDir = backend && javaSnaps[backend]
    ? path.join(javaSnaps[backend], REPOS[backend].migrations)
    : null;
  if (!regPath || !exists(regPath) || !migDir) {
    return {
      executed: false,
      reason: '未配置代码归一规则注册表（scan.rules.normalizationRegistry），或配置中没有带 migrations 路径的 Java 仓库',
      findings: [],
      notes: [],
    };
  }
  const registry = validateRegistry(JSON.parse(readText(regPath)));
  const { entries: exceptions, errors: exceptionErrors } = excPath && exists(excPath)
    ? loadExceptions(excPath)
    : { entries: [], errors: [] };
  const { domains, inventory, errors: domErrors } = extractDomains(migDir);
  const notes = domErrors.map((e) => `迁移读取失败: ${e}`);

  const findings = [];
  const rawCounts = { block: 0, warn: 0, byRule: {} };
  for (const [repo, root] of Object.entries(javaSnaps)) {
    const contractModule = repo === options.contractRepo ? options.contractModule : null;
    const files = collectMainFiles(root, contractModule);
    const javaContents = [];
    for (const { abs, rel } of files) {
      const src = readText(abs);
      if (MAIN_JAVA.test(rel)) javaContents.push([rel, src]);
      for (const h of checkNgSource(rel, src, registry, { domains, inventory }, repo)) {
        const f = { ...h, repo };
        const fp = fingerprint(f);
        if (exceptions.some((e) => e.rule === f.rule && e.repo === f.repo && e.path === f.path && e.fingerprint === fp)) continue;
        rawCounts.byRule[f.rule] = (rawCounts.byRule[f.rule] || 0) + 1;
        if (f.severity === 'block') rawCounts.block++; else rawCounts.warn++;
        findings.push({
          ruleId: f.rule,
          sourceTool: 'code-normalization',
          sourceRule: f.rule,
          severity: f.severity === 'block' ? (['NG-R6-enum-domain', 'NG-R7-sql-literal'].includes(f.rule) ? 'HIGH' : 'MEDIUM') : 'LOW',
          toolSeverity: f.severity,
          location: `${repo}:${f.path}${f.line ? ':' + f.line : ''}`,
          summary: f.message,
          snippet: f.text,
          status: '已确认',
        });
      }
    }
    // NG-R6 全仓枚举与 CHECK 值域同步
    const simpleNames = new Set(registry.links.filter((l) => l.repo === repo).map((l) => l.enum.split('.').pop()));
    if (simpleNames.size) {
      const matched = javaContents.filter(([rel]) => simpleNames.has(rel.split('/').pop().replace(/\.java$/, '')));
      for (const h of checkEnumDomains(repo, matched, domains, registry, notes)) {
        const f = { ...h, repo };
        const fp = fingerprint(f);
        if (exceptions.some((e) => e.rule === f.rule && e.repo === f.repo && e.path === f.path && e.fingerprint === fp)) continue;
        rawCounts.byRule[f.rule] = (rawCounts.byRule[f.rule] || 0) + 1;
        if (f.severity === 'block') rawCounts.block++; else rawCounts.warn++;
        findings.push({
          ruleId: f.rule,
          sourceTool: 'code-normalization',
          sourceRule: f.rule,
          severity: f.severity === 'block' ? 'HIGH' : 'LOW',
          toolSeverity: f.severity,
          location: `${repo}:${f.path}${f.line ? ':' + f.line : ''}`,
          summary: f.message,
          snippet: f.text,
          status: '已确认',
        });
      }
    }
  }
  return { executed: true, tool: 'check-code-normalization.mjs', counts: rawCounts, notes, exceptionErrors, findings };
}

export function runFlywayCheck(backendGitRoot, dbJson, backendSha = 'origin/master', options = {}) {
  const fwPath = path.join(TOOLS_DIR, 'check-flyway-migrations.mjs');
  const backendRepoName = options.backendRepo || 'backend';
  const findings = [];
  let toolSummary = '';
  let executed = false;
  if (exists(fwPath) && isDir(backendGitRoot)) {
    const realBackend = fs.realpathSync(backendGitRoot);
    const rev = backendSha || 'origin/master';
    const res = spawnSync(process.execPath, [fwPath, '--repo', realBackend, '--target', rev, '--candidate', rev], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    executed = true;
    toolSummary = `${(res.stdout || '').trim()} ${(res.stderr || '').trim()}`.trim();
    if (res.status !== 0) {
      for (const line of toolSummary.split('\n').filter(Boolean)) {
        findings.push({
          ruleId: 'flyway.migration', sourceTool: 'Flyway', sourceRule: 'flyway-migrations',
          severity: 'HIGH', location: `${backendRepoName}:db/migration`, summary: line, snippet: '', status: '已确认',
        });
      }
    }
  }
  for (const w of dbJson?.schema?.warnings || []) {
    findings.push({
      ruleId: 'flyway.ddl-replay', sourceTool: 'pipeline:ddl-replay', sourceRule: 'ddl-replay-warning',
      severity: 'MEDIUM', location: `${backendRepoName}:db/migration/${w.file || '?'}`, summary: String(w.msg || w), snippet: '', status: '已确认',
    });
  }
  for (const u of dbJson?.schema?.unhandled || []) {
    findings.push({
      ruleId: 'flyway.ddl-replay', sourceTool: 'pipeline:ddl-replay', sourceRule: 'ddl-replay-unhandled',
      severity: 'LOW', location: `${backendRepoName}:db/migration/${u.file || '?'}`, summary: String(u.stmt || u), snippet: '', status: '疑似',
    });
  }
  return { executed, tool: 'check-flyway-migrations.mjs', summary: toolSummary, findings };
}

// ---------- 2) 流水线自有机器检查 ----------

// Database: same-named columns across tables with different types/precision/nullability/defaults.
export function checkDbColumnConsistency(dbJson) {
  const findings = [];
  for (const g of dbJson?.consistency?.groups || []) {
    const varSummary = (g.byType || []).map((v) => `${v.type}×${v.count}表(${(v.tables || []).slice(0, 3).join(', ')}${(v.tables || []).length > 3 ? '…' : ''})`).join(' vs ');
    const flags = [g.typeDiff && '类型', g.familyDiff && '字族', g.paramDiff && '精度', g.nullDiff && '可空', g.defaultDiff && '默认值'].filter(Boolean).join('/');
    findings.push({
      ruleId: 'db.column-consistency',
      sourceTool: 'pipeline:db-column-consistency',
      sourceRule: `col-diff:${g.category}`,
      severity: g.severity,
      location: `db:${g.column} (${g.tableCount}表)`,
      summary: `同名列 ${g.column} [${g.category}] 跨 ${g.tableCount} 表定义不一致（${flags}）：${varSummary}${g.acceptedNote ? `（已确认口径：${g.acceptedNote}）` : ''}`,
      snippet: flags,
      status: g.acceptedNote ? '已确认口径' : '已确认',
    });
  }
  return findings;
}

// Database: physical foreign keys and inferred SQL joins whose endpoint types differ.
export function checkDbRelationTypes(dbJson) {
  const findings = [];
  for (const r of dbJson?.relations?.inferredRelations || []) {
    if (r.typeMatch) continue;
    findings.push({
      ruleId: 'db.relation-types',
      sourceTool: 'pipeline:db-relation-types',
      sourceRule: `inferred-type-mismatch:${r.level}`,
      severity: r.level === 'SQL_JOIN' ? 'MEDIUM' : 'LOW',
      location: `db:${r.childTable}.${r.childCol} -> ${r.parentTable}.${r.parentCol}`,
      summary: `疑似关联（${r.level}）两侧列类型不一致：${r.childType} vs ${r.parentType}`,
      snippet: (r.evidence && r.evidence[0]) || '',
      status: r.level === 'SQL_JOIN' ? '已确认' : '疑似',
    });
  }
  for (const fk of dbJson?.relations?.physicalFks || []) {
    if (fk.allTypesMatch) continue;
    findings.push({
      ruleId: 'db.relation-types',
      sourceTool: 'pipeline:db-relation-types',
      sourceRule: 'fk-type-mismatch',
      severity: 'HIGH',
      location: `db:${fk.childTable} -> ${fk.parentTable} (${fk.name})`,
      summary: `物理外键 ${fk.name}（${fk.childTable} → ${fk.parentTable}）两侧列类型不一致：${JSON.stringify(fk.pairs)}`,
      snippet: '', status: '已确认',
    });
  }
  return findings;
}

// Optional check: a configured test schema file compared with the schema replayed from migrations.
export function checkSchemaTestSync(dbJson, engineSnap, options = {}) {
  const relativePath = options.relativePath;
  if (!relativePath || !engineSnap) return [];
  const repoName = options.repoName || 'engine';
  const locationBase = `${repoName}:${relativePath}`;
  const schemaPath = path.join(engineSnap, relativePath);
  if (!exists(schemaPath)) {
    return [{
      ruleId: 'schema.test-sync', sourceTool: 'pipeline:schema-test-sync', sourceRule: 'schema-test-missing',
      severity: 'HIGH', location: locationBase,
      summary: `未找到配置的测试表结构文件 ${relativePath}`, snippet: '', status: '已确认',
    }];
  }
  const testSchema = replaySqlFile(schemaPath);
  const prodTables = new Map((dbJson?.schema?.tables || []).map((t) => [t.name, t]));
  const findings = [];

  for (const tt of testSchema.tables) {
    const pt = prodTables.get(tt.name);
    if (!pt) {
      findings.push({
        ruleId: 'schema.test-sync', sourceTool: 'pipeline:schema-test-sync', sourceRule: 'schema-test-extra-table',
        severity: 'LOW', location: `${locationBase} (${tt.name})`,
        summary: `${relativePath} 含表 ${tt.name}，但当前迁移回放结果中不存在该表（可能已删除或为测试专用表）`,
        snippet: '', status: '疑似',
      });
      continue;
    }
    const testCols = new Map(tt.columns.map((c) => [c.name, c]));
    const prodCols = new Map(pt.columns.map((c) => [c.name, c]));
    const missing = pt.columns.filter((c) => !testCols.has(c.name));
    const extra = tt.columns.filter((c) => !prodCols.has(c.name));
    const typeDiffs = [];
    for (const pc of pt.columns) {
      const tc = testCols.get(pc.name);
      if (!tc) continue;
      if (tc.type !== pc.type) typeDiffs.push(`${pc.name}(test=${tc.displayType} vs prod=${pc.displayType})`);
    }
    if (missing.length) {
      const preview = missing.slice(0, 8).map((c) => `${c.name}:${c.displayType}`).join(', ') + (missing.length > 8 ? ` …共${missing.length}列` : '');
      findings.push({
        ruleId: 'schema.test-sync', sourceTool: 'pipeline:schema-test-sync', sourceRule: 'schema-test-missing-columns',
        severity: missing.some((c) => /amount|price|balance|point|rate|birth|status|type|code|tenant|account/i.test(c.name)) ? 'HIGH' : 'MEDIUM',
        location: `${locationBase} (${tt.name})`,
        summary: `测试抄本表 ${tt.name} 缺 ${missing.length} 个生产列：${preview}`,
        snippet: `prod=${pt.columns.length}列 / test=${tt.columns.length}列`,
        status: '已确认',
      });
    }
    if (extra.length) {
      findings.push({
        ruleId: 'schema.test-sync', sourceTool: 'pipeline:schema-test-sync', sourceRule: 'schema-test-extra-columns',
        severity: 'LOW',
        location: `${locationBase} (${tt.name})`,
        summary: `测试抄本表 ${tt.name} 多出 ${extra.length} 个非生产列：${extra.map((c) => c.name).join(', ')}`,
        snippet: '', status: '已确认',
      });
    }
    if (typeDiffs.length) {
      findings.push({
        ruleId: 'schema.test-sync', sourceTool: 'pipeline:schema-test-sync', sourceRule: 'schema-test-type-drift',
        severity: typeDiffs.some((s) => /numeric|decimal|amount|rate|point|timestamp/i.test(s)) ? 'MEDIUM' : 'LOW',
        location: `${locationBase} (${tt.name})`,
        summary: `测试抄本表 ${tt.name} 有 ${typeDiffs.length} 列类型与生产迁移不一致：${typeDiffs.slice(0, 5).join('；')}${typeDiffs.length > 5 ? '…' : ''}`,
        snippet: '', status: '已确认',
      });
    }
  }
  return findings;
}

// Java: @Valid arguments whose type has no Bean Validation constraints.
const VALIDATION_ANN_RE = /@(?:NotNull|NotBlank|NotEmpty|Size|Min|Max|DecimalMin|DecimalMax|Pattern|Email|Positive|PositiveOrZero|Negative|NegativeOrZero|Digits|Past|PastOrPresent|Future|FutureOrPresent|AssertTrue|AssertFalse|Null|Valid|Length|Range|URL)\b/;

export function checkValidOnUnconstrainedRecord(javaSnaps) {
  // 1) 索引全部 record 与 DTO 类是否声明了任意验证约束注解
  const typesByRepoName = new Map(); // `${repo}:${simpleName}` -> { repo, file, line, kind, name, hasConstraint, extendsName, isJsonNodeRecord }
  const typesByName = new Map();

  for (const [repo, root] of Object.entries(javaSnaps)) {
    const dir = path.join(root, 'src', 'main', 'java');
    if (!fs.existsSync(dir)) continue;
    for (const abs of walk(dir)) {
      if (!abs.endsWith('.java')) continue;
      const text = readText(abs);
      if (!/\b(record|class)\s+[A-Z]/.test(text)) continue;
      const rel = toPosix(path.relative(root, abs));
      const starts = lineStarts(text);
      // 去掉注释再扫描类/record 声明
      const clean = stripJavaCommentsPreserveLines(text);
      const declRe = /\b(?:public|protected|private)?\s*(?:static\s+)?(?:final\s+|abstract\s+|sealed\s+)?(record|class)\s+([A-Z][A-Za-z0-9_]*)\s*(?:<[^>]+>)?\s*(?:\(([^)]*)\))?(?:\s+extends\s+([A-Z][A-Za-z0-9_]*))?[^{;]*\{/g;
      let m;
      while ((m = declRe.exec(clean)) !== null) {
        const [, kind, name, recParams = '', extendsName = ''] = m;
        const braceStart = clean.indexOf('{', m.index + m[0].length - 1);
        const braceEnd = findMatchingBrace(clean, braceStart);
        const body = braceEnd > braceStart ? clean.slice(braceStart, braceEnd + 1) : '';
        const declAndBody = recParams + '\n' + body;
        const hasConstraint = VALIDATION_ANN_RE.test(declAndBody)
          || /jakarta\.validation\.constraints|javax\.validation\.constraints|org\.hibernate\.validator\.constraints/.test(text);
        const isJsonNodeRecord = kind === 'record' && /\bJsonNode\b/.test(recParams);
        const info = {
          repo, file: rel, line: lineOf(starts, m.index), kind, name, hasConstraint,
          extendsName, isJsonNodeRecord,
        };
        typesByRepoName.set(`${repo}:${name}`, info);
        if (!typesByName.has(name)) typesByName.set(name, info);
      }
    }
  }

  const hasEffectiveConstraint = (info, depth = 0) => {
    if (!info || depth > 5) return true; // 查不到外部类时不误报
    if (info.hasConstraint) return true;
    if (info.extendsName) {
      const parent = typesByRepoName.get(`${info.repo}:${info.extendsName}`) || typesByName.get(info.extendsName);
      if (parent) return hasEffectiveConstraint(parent, depth + 1);
    }
    return false;
  };

  // 2) 扫描所有 @Valid 方法参数
  const findings = [];
  const seen = new Set();
  const paramValidRe = /@Valid\b(?:\s+@[A-Za-z_]\w*(?:\s*\([^)]*\))?)*\s+([A-Z][A-Za-z0-9_]*(?:<\s*([A-Z][A-Za-z0-9_]*)\s*>)?)\s+([a-z_][A-Za-z0-9_]*)/g;
  const bodyFirstValidRe = /@RequestBody(?:\s*\([^)]*\))?\s+@Valid\b\s+([A-Z][A-Za-z0-9_]*(?:<\s*([A-Z][A-Za-z0-9_]*)\s*>)?)\s+([a-z_][A-Za-z0-9_]*)/g;

  for (const [repo, root] of Object.entries(javaSnaps)) {
    const dir = path.join(root, 'src', 'main', 'java');
    if (!fs.existsSync(dir)) continue;
    for (const abs of walk(dir)) {
      if (!abs.endsWith('.java')) continue;
      const text = readText(abs);
      if (!/@Valid\b/.test(text)) continue;
      if (!/@RestController|@Controller|@PostMapping|@PutMapping|@PatchMapping|@DeleteMapping|@GetMapping|@RequestMapping/.test(text)) continue;
      const rel = toPosix(path.relative(root, abs));
      const starts = lineStarts(text);
      const clean = stripJavaCommentsPreserveLines(text);
      for (const re of [paramValidRe, bodyFirstValidRe]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(clean)) !== null) {
          const fullType = m[1];
          const innerType = m[2];
          const typeName = (/^(List|Set|Collection)$/.test(fullType.split('<')[0]) && innerType) ? innerType : fullType.split('<')[0];
          const paramName = m[3];
          const line = lineOf(starts, m.index);
          const key = `${repo}:${rel}:${line}:${typeName}`;
          if (seen.has(key)) continue;
          const info = typesByRepoName.get(`${repo}:${typeName}`) || typesByName.get(typeName);
          if (!info) continue;
          if (!hasEffectiveConstraint(info)) {
            seen.add(key);
            findings.push({
              ruleId: 'java.valid-unconstrained',
              sourceTool: 'pipeline:valid-on-unconstrained-record',
              sourceRule: info.kind === 'record' ? 'valid-empty-record' : 'valid-empty-dto',
              severity: info.isJsonNodeRecord ? 'MEDIUM' : 'LOW',
              location: `${repo}:${rel}:${line}`,
              summary: `@Valid 标在零约束注解的 ${info.kind} ${typeName}（${info.file}:${info.line}${info.isJsonNodeRecord ? '，JsonNode 字段' : ''}）上，Bean Validation 不产生任何校验`,
              snippet: `@Valid ${fullType} ${paramName}`,
              status: '已确认',
            });
          }
        }
      }
    }
  }
  return findings;
}

// MyBatis: numeric/boolean parameters compared with the empty string in OGNL tests.
const STRING_ID_RE = /^(?:tenant|account|group|series|rule|campaign|app|channel|event|trace|batch|template|external|global|parent|operator|request|reference|source|user|role|org|dept|merchant|branch|action|execution|task|webhook|delivery|client|platform|biz|out|orig|original|item|sku|product|category|brand|region|city|province|country|code|key|type|status|name|title|remark|note|reason|email|phone|mobile|tag|label|locale|lang|currency|timezone|cursor|token|secret|hash|sign|url|path|ip|host|owner|creator|updater|modifier).*$/i;
const NUMERIC_PARAM_RE = /(?:^|[._])(amount|points|balance|delta|rate|ratio|price|fee|freight|qty|quantity|count|total|limit|offset|page|pageNum|pageSize|size|version|seq|sequence|sort|priority|level|rank|weight|year|month|day|hour|minute|second|days|hours|months|min|max|score|age|debt|shortfall|remaining|enabled|deleted|active|isDefault|isSystem|has[A-Z]\w*)$/;

export function checkMybatisNumericEmptyStr(javaSnaps, dbJson) {
  // 建库表纯数值/布尔列名集（在所有出现表中都是整数/数值/布尔才归入）
  const colTypes = new Map();
  for (const t of dbJson?.schema?.tables || []) {
    for (const c of t.columns || []) {
      const camel = c.name.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
      const base = c.typeInfo?.base || '';
      const isNumBool = /^(bigint|integer|smallint|numeric|boolean|double precision|real)$/.test(base);
      for (const k of [c.name, camel]) {
        if (!colTypes.has(k)) colTypes.set(k, new Set());
        colTypes.get(k).add(isNumBool ? 'num' : 'other');
      }
    }
  }
  const pureNumCols = new Set([...colTypes.entries()].filter(([, s]) => s.size === 1 && s.has('num')).map(([k]) => k));

  const findings = [];
  for (const [repo, root] of Object.entries(javaSnaps)) {
    const dir = path.join(root, 'src', 'main', 'resources');
    if (!fs.existsSync(dir)) continue;
    for (const abs of walk(dir)) {
      if (!abs.endsWith('.xml')) continue;
      const text = readText(abs);
      if (!/!=\s*''/.test(text)) continue;
      const rel = toPosix(path.relative(root, abs));
      const starts = lineStarts(text);
      for (const m of text.matchAll(/<(?:if|when)\b[^>]*\btest="([^"]+)"/g)) {
        const expr = m[1];
        for (const cm of expr.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*!=\s*''/g)) {
          const ident = cm[1];
          const leaf = ident.split('.').pop();
          const byName = NUMERIC_PARAM_RE.test(ident) && !STRING_ID_RE.test(leaf);
          const byDb = pureNumCols.has(leaf);
          if (!byName && !byDb) continue;
          const line = lineOf(starts, m.index);
          findings.push({
            ruleId: 'java.mybatis-numeric-empty',
            sourceTool: 'pipeline:mybatis-numeric-empty-str',
            sourceRule: 'mybatis-ognl-zero-eq-empty',
            severity: 'HIGH',
            location: `${repo}:${rel}:${line}`,
            summary: `MyBatis 动态 SQL 对数值/布尔参数 ${ident} 判断 != ''（OGNL 中 0 == '' 为真，传入 0 时条件将被静默丢弃）`,
            snippet: expr.slice(0, 140),
            status: byDb ? '已确认' : '疑似',
          });
        }
      }
    }
  }
  return findings;
}

// Java: money-like values held in float/double, and BigDecimal.equals used for numeric comparison.
const MONEY_VAR_RE = /(?:amount|price|balance|points|discount|fee|freight|money|quota|budget|cost|refund|paid|payable|debt|shortfall|remaining|earned|spent|subtotal|discountRate|refundRatio|exchangeRate|pointRate|earnRate)/i;
const NON_MONEY_EXEMPT_RE = /(?:backoff|multiplier|latency|duration|millis|seconds|sample|hitRate|errorRate|successRate|failureRate|deadRatio|cpu|memory|qps|tps|perSecond|permitsPerSecond|loadFactor)/i;
const NON_MONEY_FILE_RE = /(?:RateLimit|PartitionMaintenance|Metrics|Health|Bench|LoadTest)/i;

export function checkFloatMoneyAndBigDecimalEquals(javaSnaps) {
  const findings = [];
  for (const [repo, root] of Object.entries(javaSnaps)) {
    const dir = path.join(root, 'src', 'main', 'java');
    if (!fs.existsSync(dir)) continue;
    for (const abs of walk(dir)) {
      if (!abs.endsWith('.java')) continue;
      const text = readText(abs);
      if (!/\b(double|Double|float|Float|BigDecimal)\b/.test(text)) continue;
      const rel = toPosix(path.relative(root, abs));
      const starts = lineStarts(text);
      const clean = stripJavaCommentsPreserveLines(text);
      const lines = text.split('\n');

      // 1) new BigDecimal(0.1) 浮点字面量构造
      for (const m of clean.matchAll(/new\s+BigDecimal\s*\(\s*(\d+\.\d+[dDfF]?)\s*\)/g)) {
        const line = lineOf(starts, m.index);
        findings.push({
          ruleId: 'java.float-money', sourceTool: 'pipeline:float-money-or-bigdecimal-equals', sourceRule: 'new-bigdecimal-double-literal',
          severity: 'HIGH', location: `${repo}:${rel}:${line}`,
          summary: `new BigDecimal(${m[1]}) 用浮点字面量构造会引入二进制精度误差，应改用 String 构造或 BigDecimal.valueOf`,
          snippet: lines[line - 1]?.trim().slice(0, 140) || '', status: '已确认',
        });
      }

      // 2) double/float 声明金额/数值/比例变量（跳过限流/运维维护/指标类文件）
      if (!NON_MONEY_FILE_RE.test(rel)) {
        for (const m of clean.matchAll(/\b(?:double|Double|float|Float)\s+([a-zA-Z_][A-Za-z0-9_]*)\s*[=;,)]/g)) {
          const v = m[1];
          if (!MONEY_VAR_RE.test(v) || NON_MONEY_EXEMPT_RE.test(v)) continue;
          const line = lineOf(starts, m.index);
          if (/norm-allow:/.test(lines[line - 1] || '')) continue;
          findings.push({
            ruleId: 'java.float-money', sourceTool: 'pipeline:float-money-or-bigdecimal-equals', sourceRule: 'float-double-money-var',
            severity: 'MEDIUM', location: `${repo}:${rel}:${line}`,
            summary: `疑似金额/数值/比例变量 ${v} 使用浮点类型（double/float），请核实是否应改用 BigDecimal`,
            snippet: lines[line - 1]?.trim().slice(0, 140) || '', status: '疑似',
          });
        }
      }

      // 3) BigDecimal.equals(...)：就近作用域确认两侧类型，防止同名 String 参数误报
      const closestType = (varName, pos) => {
        const win = clean.slice(Math.max(0, pos - 2500), pos);
        const re = new RegExp(`\\b(BigDecimal|String|Long|Integer|Boolean|Object)\\s+(?:final\\s+)?${varName}\\b`, 'g');
        let last = null;
        let tm;
        while ((tm = re.exec(win)) !== null) last = tm[1];
        return last;
      };
      for (const m of clean.matchAll(/\b(BigDecimal\.(?:ZERO|ONE|TEN)|[a-z_][A-Za-z0-9_]*)\s*\.equals\s*\(\s*(BigDecimal\.(?:ZERO|ONE|TEN)|[a-z_][A-Za-z0-9_]*)\s*\)/g)) {
        const lhs = m[1];
        const rhs = m[2];
        const isBdConst = (x) => x.startsWith('BigDecimal.');
        const lhsBd = isBdConst(lhs) || closestType(lhs, m.index) === 'BigDecimal';
        const rhsBd = isBdConst(rhs) || closestType(rhs, m.index) === 'BigDecimal';
        if (!lhsBd || !rhsBd) continue;
        const line = lineOf(starts, m.index);
        if (/norm-allow:/.test(lines[line - 1] || '')) continue;
        findings.push({
          ruleId: 'java.bigdecimal-equals', sourceTool: 'pipeline:float-money-or-bigdecimal-equals', sourceRule: 'bigdecimal-equals',
          severity: 'HIGH',
          location: `${repo}:${rel}:${line}`,
          summary: `BigDecimal ${lhs}.equals(${rhs}) 按标度比较（1.00 != 1.0），数值比较必须改用 compareTo(...) == 0`,
          snippet: lines[line - 1]?.trim().slice(0, 140) || '', status: '已确认',
        });
      }
    }
  }
  return findings;
}

// Java: production code relying implicitly on the JVM default time zone.
export function checkDefaultTimezone(javaSnaps, options = {}) {
  const findings = [];
  const re = /\b(?:ZoneId\.systemDefault|TimeZone\.getDefault|(?:LocalDate|LocalDateTime|OffsetDateTime|ZonedDateTime|YearMonth)\.now)\s*\(\s*\)/g;
  for (const [repo, root] of Object.entries(javaSnaps)) {
    const dir = path.join(root, 'src', 'main', 'java');
    if (!fs.existsSync(dir)) continue;
    for (const abs of walk(dir)) {
      if (!abs.endsWith('.java')) continue;
      const text = readText(abs);
      if (!/systemDefault|getDefault|\.now\s*\(\s*\)/.test(text)) continue;
      const rel = toPosix(path.relative(root, abs));
      if (/Application\.java$/.test(rel)) continue;
      const starts = lineStarts(text);
      const clean = stripJavaCommentsPreserveLines(text);
      const lines = text.split('\n');
      for (const m of clean.matchAll(re)) {
        const line = lineOf(starts, m.index);
        if (/norm-allow:/.test(lines[line - 1] || '')) continue;
        findings.push({
          ruleId: 'java.default-timezone', sourceTool: 'pipeline:default-timezone', sourceRule: 'implicit-system-timezone',
          severity: 'MEDIUM', location: `${repo}:${rel}:${line}`,
          summary: `隐式依赖 JVM 默认时区：${m[0].replace(/\s+/g, '')}（应注入 Clock${options.timezoneProperty ? ` / ${options.timezoneProperty}` : ' / 统一时区配置'}）`,
          snippet: lines[line - 1]?.trim().slice(0, 140) || '', status: '已确认',
        });
      }
    }
  }
  return findings;
}

// Messages: produced/consumed field comparison (case differences, required-but-missing fields).
export function checkMsgFieldDiff(msgJson, options = {}) {
  const findings = [];
  const optionalGapChannels = new Set(options.optionalGapChannels || []);
  for (const ch of msgJson?.channels || []) {
    for (const f of ch.fields || []) {
      if (f.status.startsWith('CASE_DIFF')) {
        findings.push({
          ruleId: 'msg.field-diff', sourceTool: 'pipeline:msg-field-diff', sourceRule: 'msg-field-case-diff',
          severity: 'HIGH', location: `msg:${ch.id}.${f.field}`,
          summary: `消息链路 ${ch.id} 字段 ${f.field} 发布与消费大小写不一致：${f.status}`,
          snippet: '', status: '已确认',
        });
      } else if (f.status === 'READ_REQUIRED_NOT_PRODUCED') {
        findings.push({
          ruleId: 'msg.field-diff', sourceTool: 'pipeline:msg-field-diff', sourceRule: 'msg-required-not-produced',
          severity: 'HIGH', location: `msg:${ch.id}.${f.field}`,
          summary: `消息链路 ${ch.id} 消费方必读字段 ${f.field}（${f.cVia}），但发布方未显式写出`,
          snippet: '', status: '已确认',
        });
      } else if (optionalGapChannels.has(ch.id) && f.status === 'READ_OPTIONAL_NOT_PRODUCED') {
        findings.push({
          ruleId: 'msg.field-diff', sourceTool: 'pipeline:msg-field-diff', sourceRule: 'msg-optional-consumer-gap',
          severity: 'LOW', location: `msg:${ch.id}.${f.field}`,
          summary: `消息链路 ${ch.id} 的消费方读取选读字段 ${f.field}（${f.cVia}），但发布方未显式写入`,
          snippet: '', status: '已确认',
        });
      }
    }
  }
  return findings;
}

// Messages: optional notification routing gaps between two configured routing sets.
export function checkMsgNotifRouting(msgJson) {
  const findings = [];
  const nr = msgJson?.notificationRouting;
  if (!nr?.primary || !nr?.secondary) return findings;
  const secondaryTypes = new Set(nr.secondary.types || []);
  const skipTypes = new Set(nr.skip?.types || []);
  const primaryLabel = nr.primary.label || 'primary';
  const secondaryLabel = nr.secondary.label || 'secondary';
  for (const t of nr.primary.types || []) {
    if (!secondaryTypes.has(t) && !skipTypes.has(t)) {
      findings.push({
        ruleId: 'msg.notification-routing', sourceTool: 'pipeline:msg-notif-routing', sourceRule: 'notif-type-primary-only',
        severity: 'MEDIUM', location: `msg:${nr.topic || 'notification-routing'}.type=${t}`,
        summary: `通知类型 ${t} 出现在 ${primaryLabel}，但未列入 ${secondaryLabel}（可能命名不一致或路由缺口）`,
        snippet: '', status: '已确认',
      });
    }
  }
  return findings;
}

// Messages: after-commit in-memory Kafka sends without a durable outbox.
export function checkMsgNoOutbox(msgJson) {
  const findings = [];
  for (const p of msgJson?.producers || []) {
    if (p.reliability === 'after-commit-no-outbox') {
      findings.push({
        ruleId: 'msg.after-commit-no-outbox', sourceTool: 'pipeline:msg-no-outbox', sourceRule: 'after-commit-no-outbox',
        severity: 'MEDIUM', location: `${p.repo}:${p.file}`,
        summary: `${p.className} 经 afterCommit 内存异步直发 ${p.topics.join(', ')}（无持久化 outbox 表，进程崩溃或队列满会丢失消息）`,
        snippet: `partitionKey=${p.partitionKey}`, status: '已确认',
      });
    }
  }
  return findings;
}

// Contracts: enum/constant classes missing from an optionally configured registry document.
export function checkContractRegistryGap(enumsJson, options = {}) {
  const rc = enumsJson?.registryCheck;
  const uncovered = rc?.uncoveredContractClasses || [];
  if (!rc?.available || !uncovered.length) return [];
  const sample = uncovered.slice(0, 17).map((x) => (typeof x === 'string' ? x : x.name || JSON.stringify(x))).join(', ');
  const contractLabel = options.contractLabel || 'contract';
  const registryLabel = options.registryLabel || 'configured registry';
  return [{
    ruleId: 'contract.registry-gap', sourceTool: 'pipeline:contract-registry-gap', sourceRule: 'contract-unregistered',
    severity: 'LOW', location: contractLabel,
    summary: `${contractLabel} 有 ${uncovered.length} 个枚举/常量类未被 ${registryLabel} 的 ${rc.totalCategories} 个登记类别覆盖：${sample}`,
    snippet: '', status: '已确认',
  }];
}

// Contracts: hardcoded literals that differ in case from contract constants, plus unregistered code literals.
export function checkContractHardcode(enumsJson) {
  const findings = [];
  for (const h of enumsJson?.hardcodes?.java || []) {
    if (h.inContract && h.caseMismatch) {
      findings.push({
        ruleId: 'contract.hardcode', sourceTool: 'pipeline:contract-hardcode', sourceRule: 'contract-case-mismatch-literal',
        severity: 'MEDIUM', location: `${h.repo}:${h.file}:${h.line}`,
        summary: `硬编码字面量 "${h.value}" 与契约常量 ${h.suggestedConstant} 大小写不一致`,
        snippet: h.target ? `${h.ctx}: ${h.target}` : (h.ctx || ''), status: '已确认',
      });
    }
  }
  const unreg = (enumsJson?.hardcodes?.java || []).filter((h) => h.category === 'unregistered-code-literal');
  if (unreg.length) {
    findings.push({
      ruleId: 'contract.hardcode', sourceTool: 'pipeline:contract-hardcode', sourceRule: 'unregistered-code-literal-summary',
      severity: 'LOW', location: 'all-java-repos (详见 04-enums.md §6.1)',
      summary: `扫描到 ${unreg.length} 处未在枚举/契约登记的业务编码字面量（如 String code="0001" 形态），示例：${unreg.slice(0, 4).map((x) => `${x.repo}:${path.basename(x.file)}:${x.line} "${x.value}"`).join('；')}`,
      snippet: '', status: '疑似',
    });
  }
  return findings;
}

// ---------- 辅助：保留行号的 Java 去注释与花括号配对（单次正则扫描，避免 O(N²) 字符串拼接） ----------

const JAVA_STRIP_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;

function stripJavaCommentsPreserveLines(src) {
  return src.replace(JAVA_STRIP_RE, (m) => {
    if (m.startsWith('"') || m.startsWith("'")) {
      return m[0] + m.slice(1, -1).replace(/[^\n]/g, ' ') + m[m.length - 1];
    }
    return m.replace(/[^\n]/g, ' ');
  });
}

function findMatchingBrace(text, open) {
  if (open < 0 || text[open] !== '{') return -1;
  let d = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') d++;
    else if (text[i] === '}') { d--; if (d === 0) return i; }
  }
  return -1;
}
