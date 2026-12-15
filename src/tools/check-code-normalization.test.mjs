import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkSource, extractDomains, checkEnumDomains, DEFAULT_REGISTRY } from "./check-code-normalization.mjs";

const tool = resolve(dirname(fileURLToPath(import.meta.url)), "check-code-normalization.mjs");
const MAIN = "src/main/java/com/example/api/service/Demo.java";
const MAPPER = "src/main/resources/mapper/DemoMapper.xml";
const MIGRATION = "src/main/resources/db/migration/V9__demo.sql";

/** Wraps statements in a class body so line numbers are stable: statement N starts on line 4. */
const java = (...body) => ["package com.example.api.service;", "class Demo {", "  void run() {", ...body, "  }", "}", ""].join("\n");
const xml = statement => `<mapper>\n  ${statement}\n</mapper>\n`;

const REGISTRY = {
  ...DEFAULT_REGISTRY,
  columns: [
    { table: "record", column: "status", category: "record-status", kind: "fixed-enum" },
    { table: "item_config", column: "source_code", category: "external-code", kind: "db-config" },
    { table: "source_config", column: "source_type", category: "source-type", kind: "fixed-enum" },
    { table: "sample_batch", column: "status", category: "sample-status", kind: "fixed-enum" },
  ],
  links: [
    { repo: "backend", enum: "com.example.api.constant.ExampleStatus", table: "sample_batch", column: "status", relation: "exact" },
  ],
  sqlObjects: [{ repo: "backend", kind: "trigger", name: "guard_audit_record", decision: "keep", reason: "审计记录写入保护" }],
  eventProducers: [
    { method: "publish", argument: 2 },
    { method: "prepare", argument: 1 },
    { method: "put", key: "eventType", argument: 1 },
  ],
};

const rules = (source, path, registry = REGISTRY, schema = null, repo = "") =>
  checkSource(path, source, registry, schema, repo).map(finding => `${finding.rule}:${finding.severity}`);
const has = (source, rule, severity = "block", path = MAIN, registry = REGISTRY, schema = null, repo = "") =>
  assert.ok(rules(source, path, registry, schema, repo).includes(`${rule}:${severity}`), `expected ${rule}:${severity} in ${JSON.stringify(rules(source, path, registry, schema, repo))}`);
const clean = (source, path = MAIN, registry = REGISTRY, schema = null, repo = "") => assert.deepEqual(rules(source, path, registry, schema, repo), [], source);

// ---------- R1 无 Locale 的大小写转换 ----------

test("R1: case conversion without a Locale blocks; explicit Locale, comments and strings do not", () => {
  has(java("    String key = eventType.toUpperCase();"), "NG-R1-locale-case");
  has(java("    String key = code.trim().toLowerCase();"), "NG-R1-locale-case");
  clean(java("    String key = eventType.toUpperCase(Locale.ROOT);",
    "    String name = title.toLowerCase(locale);",
    "    // eventType.toUpperCase() is forbidden",
    "    String hint = \"call .toUpperCase() on the code\";"));
});

test("only main-source Java, mapper XML and SQL files are judged", () => {
  const bad = java("    String key = code.toUpperCase();");
  assert.deepEqual(rules(bad, "src/test/java/com/example/api/DemoTest.java"), []);
  assert.deepEqual(rules(bad, "README.md"), []);
  assert.deepEqual(rules("CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;\n", "src/test/resources/schema-test.sql"), []);
});

// ---------- 豁免标记 ----------

test("norm-allow with a reason exempts the line; a marker without a reason fails", () => {
  clean(java("    String title = name.toUpperCase(); // norm-allow: 仅用于展示，不参与编码比较"));
  const marked = rules(java("    String title = name.toUpperCase(); // norm-allow:"), MAIN);
  assert.ok(marked.includes("NG-allow-no-reason:block") && marked.includes("NG-R1-locale-case:block"), JSON.stringify(marked));
  clean(java("    String title = name.toUpperCase(); // norm-allow: 展示用", "    String other = code.toUpperCase(); // norm-allow: 日志输出"));
});

test("a norm-allow marker on another line does not exempt a violation", () => {
  has(java("    // norm-allow: 上一行的注释不算", "    String key = code.toUpperCase();"), "NG-R1-locale-case");
});

// ---------- R4 事件生产调用传字面量 ----------

test("R4: event producers must not receive a string literal event type", () => {
  // publish(ctx, eventId, eventType, payload…): the event type is the third argument.
  has(java("    publisher.publish(ctx, eventId, \"ITEM_UPDATED\", payload);"), "NG-R4-event-literal");
  // prepare(ctx, eventType, payload…): the event type is the second argument.
  has(java("    outbox.prepare(ctx, \"record_created\", record);"), "NG-R4-event-literal");
  has(java("    envelope.put(\"eventType\", \"RECORD_UPDATED\");"), "NG-R4-event-literal");
  has(java("    event.put(\"eventType\", \"ITEM_\" + status);"), "NG-R4-event-literal");
  clean(java("    publisher.publish(ctx, \"evt-1\", ItemEventType.COMPLETED.code(), payload);",
    "    outbox.prepare(ctx, eventKey, record);",
    "    envelope.put(\"eventType\", eventKey);",
    "    envelope.put(\"tenantId\", \"6\");",
    "    logger.put(\"message\", \"done\");"));
});

test("R4: producer names come from the registry", () => {
  const registry = { ...REGISTRY, eventProducers: [{ method: "emit", argument: 1 }, { method: "header", key: "type", argument: 1 }] };
  has(java("    bus.emit(ctx, \"ITEM_UPDATED\", body);"), "NG-R4-event-literal", "block", MAIN, registry);
  has(java("    bus.header(\"type\", \"ITEM_UPDATED\");"), "NG-R4-event-literal", "block", MAIN, registry);
  clean(java("    bus.emit(ctx, eventKey, body);", "    bus.header(\"other\", \"ITEM_UPDATED\");"), MAIN, registry);
});

// ---------- R5 忽略大小写比较 ----------

test("R5: ignoring case when comparing blocks", () => {
  has(java("    if (\"pos\".equalsIgnoreCase(binding.getSourceCode())) return;"), "NG-R5-ignore-case");
  has(java("    Pattern p = Pattern.compile(regex, Pattern.CASE_INSENSITIVE);"), "NG-R5-ignore-case");
  has(java("    Comparator<String> c = String.CASE_INSENSITIVE_ORDER;"), "NG-R5-ignore-case");
  clean(java("    if (\"pos\".equals(binding.getSourceCode())) return;",
    "    Pattern p = Pattern.compile(regex);"));
});

// ---------- R2 编码列上的大小写/去空白函数 ----------

test("R2: case or trim functions on a coding column in WHERE / JOIN / index block", () => {
  has(xml(`<select id="a">SELECT id FROM record WHERE lower(record.status) = #{status}</select>`), "NG-R2-sql-case-function", "block", MAPPER);
  has(xml(`<select id="a">SELECT id FROM record WHERE LOWER(status) = #{status}</select>`), "NG-R2-sql-case-function", "block", MAPPER);
  has(xml(`<select id="a">SELECT b.id FROM item_config b JOIN source_config r ON UPPER(b.source_code) = UPPER(r.code)</select>`),
    "NG-R2-sql-case-function", "block", MAPPER);
  has(xml(`<select id="a">SELECT id FROM source_config WHERE BTRIM(source_type) = 'online'</select>`), "NG-R2-sql-case-function", "block", MAPPER);
  has("CREATE UNIQUE INDEX item_config_code_uk ON item_config (lower(source_code));\n", "NG-R2-sql-case-function", "block", MIGRATION);
  has(java("    @Select(\"SELECT id FROM record WHERE lower(status) = #{status}\") Long find();"), "NG-R2-sql-case-function");
});

test("R2: other columns, parameters, the select list and session settings are not R2", () => {
  clean(xml(`<select id="a">SELECT id FROM record WHERE lower(record.nickname) = #{name}</select>`), MAPPER);
  clean(xml(`<select id="a">SELECT id FROM record WHERE record.status = lower(#{status})</select>`), MAPPER);
  clean(xml(`<select id="a">SELECT lower(record.status) FROM record</select>`), MAPPER);
  clean(xml(`<select id="a">SELECT id FROM record ORDER BY lower(record.status)</select>`), MAPPER);
  clean("CREATE INDEX record_nickname_ix ON record (lower(nickname));\n", MIGRATION);
  clean("ALTER TABLE record ALTER COLUMN status SET DEFAULT 'active';\n", MIGRATION);
});

test("R2: a norm-allow marker on the statement line exempts it", () => {
  clean(xml(`<select id="a">SELECT id FROM record WHERE lower(record.status) = #{status} -- norm-allow: 存量未订正，订正后删除</select>`), MAPPER);
  clean("CREATE UNIQUE INDEX item_config_code_uk ON item_config (lower(source_code)); -- norm-allow: 订正数据前保留\n", MIGRATION);
});

test("R2: an unqualified coding column name shared by two joined tables is unresolved, not blocked", () => {
  has(xml(`<select id="a">SELECT m.id FROM record m JOIN sample_batch c ON m.id = c.id WHERE LOWER(status) = #{s}</select>`),
    "NG-R2-unresolved", "warn", MAPPER);
});

// ---------- R3 自定义函数与触发器 ----------

test("R3: a new function or trigger definition needs a reason or a registry entry", () => {
  has("CREATE FUNCTION bump_updated_at() RETURNS trigger AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;\n", "NG-R3-sql-object", "block", MIGRATION);
  has("CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON record FOR EACH ROW EXECUTE FUNCTION bump_updated_at();\n", "NG-R3-sql-object", "block", MIGRATION);
  clean("CREATE TRIGGER guard_audit_record BEFORE UPDATE ON audit_record FOR EACH ROW EXECUTE FUNCTION guard_audit_record();\n", MIGRATION);
  clean("CREATE FUNCTION bump_updated_at() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql; -- norm-allow: 维护更新时间，不改业务值\n", MIGRATION);
  clean("DROP FUNCTION IF EXISTS bump_updated_at();\nCREATE INDEX record_status_ix ON record (status);\nCREATE TABLE t (id int);\n", MIGRATION);
});

test("R3: only a registry entry of the same repository exempts", () => {
  const registry = { ...REGISTRY, sqlObjects: [{ repo: "engine", kind: "trigger", name: "guard_audit_record", decision: "keep", reason: "x" }] };
  const source = "CREATE TRIGGER guard_audit_record BEFORE UPDATE ON audit_record FOR EACH ROW EXECUTE FUNCTION g();\n";
  has(source, "NG-R3-sql-object", "block", MIGRATION, registry, null, "backend");
  clean(source, MIGRATION, registry, null, "engine");
});

// ---------- R6 枚举与约束值域 ----------

const MIGRATIONS = {
  "V1__init.sql": [
    "CREATE TABLE sample_batch (",
    "  id bigint PRIMARY KEY,",
    "  status varchar(32) NOT NULL,",
    "  source varchar(32) NOT NULL,",
    "  CONSTRAINT sample_batch_status_check CHECK (status IN ('pending', 'cooling', 'executing')),",
    "  CONSTRAINT sample_batch_source_check CHECK (source IN ('self_service', 'admin_proxy'))",
    ");",
    "CREATE TABLE record (id bigint PRIMARY KEY, status varchar(16) NOT NULL);",
    "ALTER TABLE record ADD CONSTRAINT record_status_check CHECK (status IN ('active', 'inactive'));"].join("\n"),
  "V2__widen.sql": "ALTER TABLE record DROP CONSTRAINT record_status_check;\nALTER TABLE record ADD CONSTRAINT record_status_ck CHECK (status IN ('active', 'inactive', 'blacklisted'));",
  "V3__narrow.sql": "ALTER TABLE sample_batch ADD CONSTRAINT sample_batch_status_narrow CHECK (status IN ('pending', 'executing'));",
};
const MIG_DIR = resolve(tmpdir(), "ng-test-migrations");
const writeMigrations = (t, files) => {
  rmSync(MIG_DIR, { recursive: true, force: true });
  mkdirSync(MIG_DIR, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(resolve(MIG_DIR, name), content + "\n");
  t.after(() => rmSync(MIG_DIR, { recursive: true, force: true }));
  return MIG_DIR;
};

test("R6: constraint domains accumulate by version, drop by name and intersect", t => {
  const dir = writeMigrations(t, MIGRATIONS);
  const { domains, errors } = extractDomains(dir);
  assert.deepEqual(errors, []);
  const domain = (table, column) => domains.get(`${table}.${column}`);
  assert.deepEqual(domain("record", "status"), { table: "record", column: "status", closed: true, values: ["active", "inactive", "blacklisted"],
    sources: ["V2__widen.sql:2"], ever: ["active", "inactive", "blacklisted"] });
  assert.deepEqual(domain("sample_batch", "status").values, ["pending", "executing"]);
  // `cooling` was valid before V3: a migration may still name it.
  assert.deepEqual(domain("sample_batch", "status").ever, ["pending", "cooling", "executing"]);
  assert.deepEqual(domain("sample_batch", "source").values, ["self_service", "admin_proxy"]);
  assert.equal(domain("sample_batch", "source").closed, true);
});

test("R6: open sets and single-value equality are recognised", t => {
  const dir = writeMigrations(t, { "V1__a.sql": "CREATE TABLE t (kind varchar(8) CHECK (kind <> 'legacy'), flag varchar(8) CHECK (flag = 'on'));", "V2__b.sql": "ALTER TABLE t ADD CONSTRAINT t_kind_check2 CHECK (kind IN ('a', 'b'));" });
  const { domains } = extractDomains(dir);
  assert.deepEqual(domains.get("t.kind"), { table: "t", column: "kind", closed: true, values: ["a", "b"], sources: ["V2__b.sql:1"], ever: ["a", "b"] });
  assert.deepEqual(domains.get("t.flag"), { table: "t", column: "flag", closed: true, values: ["on"], sources: ["V1__a.sql:1"], ever: ["on"] });
  const open = extractDomains(writeMigrations(t, { "V1__c.sql": "CREATE TABLE u (kind varchar(8) CHECK (kind <> 'legacy'));" })).domains.get("u.kind");
  assert.equal(open.closed, false);
});

test("R6: dollar-quoted bodies, column renames and dropped tables are handled", t => {
  const dir = writeMigrations(t, {
    "V1__a.sql": "CREATE TABLE s (state varchar(8) CHECK (state IN ('a', 'b')), note text);\nCREATE FUNCTION f() RETURNS trigger AS $$ BEGIN IF NEW.state = 'zzz' THEN RAISE NOTICE 'x'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql;",
    "V2__b.sql": "ALTER TABLE s RENAME COLUMN state TO phase;",
    "V3__c.sql": "DROP TABLE IF EXISTS s;",
  });
  const { domains } = extractDomains(dir);
  assert.equal(domains.has("s.phase"), true);
  assert.equal(domains.has("s.state"), false);
  assert.equal(domains.get("s.phase").dropped, "V3__c.sql");
});

test("R6: a table-level CHECK is read, a recreated table starts over and IF NOT EXISTS on a live table changes nothing", t => {
  const dir = writeMigrations(t, {
    "V1__a.sql": "CREATE TABLE scheduled_job (\n  task_id bigint,\n  status varchar(16) NOT NULL DEFAULT 'PENDING',\n  count_state varchar(16) NOT NULL CHECK (count_state IN ('NONE', 'RESERVED')),\n  CHECK (status IN ('PENDING', 'DONE'))\n);",
    "V2__b.sql": "CREATE TABLE IF NOT EXISTS scheduled_job (task_id bigint, other varchar(8));\nDROP TABLE scheduled_job;",
    "V3__c.sql": "CREATE TABLE scheduled_job (\n  task_id bigint,\n  status varchar(16) NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW', 'OLD')),\n  PRIMARY KEY (task_id)\n);",
  });
  const { domains, inventory } = extractDomains(dir);
  const status = domains.get("scheduled_job.status");
  assert.deepEqual(status.values, ["NEW", "OLD"]);
  assert.equal(status.dropped, undefined, "the recreated table is live");
  assert.deepEqual(status.ever, ["PENDING", "DONE", "NEW", "OLD"]);
  assert.equal(domains.has("scheduled_job.count_state"), false);
  assert.deepEqual([...inventory.get("scheduled_job")], ["task_id", "status"]);
});

test("R6: the column inventory follows CREATE TABLE, ADD / RENAME / DROP COLUMN, RENAME TO and DROP TABLE", t => {
  const dir = writeMigrations(t, {
    "V1__a.sql": "CREATE TABLE t (id bigint PRIMARY KEY, note text, CONSTRAINT t_note_check CHECK (note <> ''));\nCREATE TABLE u (id bigint, status varchar(8) CHECK (status = 'on'));",
    "V2__b.sql": "ALTER TABLE t ADD COLUMN status varchar(8), ADD CONSTRAINT t_x CHECK (id > 0);\nALTER TABLE t ADD COLUMN IF NOT EXISTS memo_extra int;\nALTER TABLE t RENAME COLUMN note TO memo;",
    "V3__c.sql": "ALTER TABLE t DROP COLUMN memo;\nALTER TABLE t RENAME TO t2;",
    "V4__d.sql": "DROP TABLE u;",
  });
  const { inventory } = extractDomains(dir);
  assert.deepEqual([...inventory.get("t2")].sort(), ["id", "memo_extra", "status"]);
  assert.equal(inventory.has("t"), false);
  assert.equal(inventory.has("u"), false);
});

test("R6: an enum linked to a column must match the closed constraint domain", t => {
  const dir = writeMigrations(t, MIGRATIONS);
  const { domains } = extractDomains(dir);
  const enumSource = wires => `package com.example.api.constant;\npublic enum ExampleStatus {\n${wires.map(w => `  S${w.toUpperCase()}("${w}"),`).join("\n")}\n}` + "\n";
  const files = [["src/main/java/com/example/api/constant/ExampleStatus.java", enumSource(["pending", "cooling", "executing"])]];
  const [finding] = checkEnumDomains("backend", files, domains, REGISTRY);
  assert.equal(finding.rule, "NG-R6-enum-domain");
  assert.equal(finding.severity, "block");
  assert.equal(finding.path, "src/main/java/com/example/api/constant/ExampleStatus.java");
  assert.match(finding.message, /枚举多出：cooling/);
  assert.match(finding.message, /pending, executing/);
  assert.deepEqual(checkEnumDomains("backend", [[files[0][0], enumSource(["pending", "executing"])]], domains, REGISTRY), []);
});

test("R6: subset relations, unlinked repositories and unconstrained columns", t => {
  const dir = writeMigrations(t, MIGRATIONS);
  const { domains } = extractDomains(dir);
  const source = `package com.example.api.constant;\npublic enum ExampleStatus {\n  PENDING("pending"),\n  EXECUTING("executing"),\n}` + "\n";
  const file = ["src/main/java/com/example/api/constant/ExampleStatus.java", source];
  const subset = { ...REGISTRY, links: [{ repo: "backend", enum: "com.example.api.constant.ExampleStatus", table: "sample_batch", column: "status", relation: "subset" }] };
  assert.deepEqual(checkEnumDomains("backend", [file], domains, subset), []);
  assert.deepEqual(checkEnumDomains("engine", [file], domains, REGISTRY), [], "links are per repository");
  const missing = { ...REGISTRY, links: [{ repo: "backend", enum: "com.example.api.constant.ExampleStatus", table: "sample_batch", column: "nope", relation: "exact" }] };
  const [unresolved] = checkEnumDomains("backend", [file], domains, missing);
  assert.equal(unresolved.rule, "NG-R6-unresolved");
  assert.equal(unresolved.severity, "warn");
});

// ---------- R7 SQL 写死的值与闭集值域 ----------

const CLOSED = {
  ...REGISTRY,
  columns: [
    { table: "record", column: "status", category: "record-status", kind: "fixed-enum" },
    { table: "sample_batch", column: "status", category: "sample-status", kind: "fixed-enum" },
    { table: "item_config", column: "source_code", category: "external-code", kind: "db-config" },
  ],
};
const withDomains = (t, files = MIGRATIONS) => ({ registry: CLOSED, domains: extractDomains(writeMigrations(t, files)).domains });
// The full extractDomains() result is what checkRepo passes; record_note carries an unconstrained `status`.
const withSchema = (t, files = MIGRATIONS) => ({ registry: CLOSED, ...extractDomains(writeMigrations(t, { ...files, "V9__note.sql": "CREATE TABLE record_note (id bigint, status varchar(8));" })) });
const runWith = schema => (source, path) => checkSource(path, source, schema.registry, schema).map(finding => `${finding.rule}:${finding.severity}`);

test("R7: literals outside the closed domain block; records and parameters pass", t => {
  const { registry, domains } = withDomains(t);
  const run = (source, path) => checkSource(path, source, registry, domains).map(finding => `${finding.rule}:${finding.severity}`);
  assert.deepEqual(run(xml(`<select id="a">SELECT id FROM record WHERE record.status = 'actve'</select>`), MAPPER), ["NG-R7-sql-literal:block"]);
  assert.deepEqual(run(xml(`<select id="a">SELECT id FROM record WHERE status = 'active' AND id = #{id}</select>`), MAPPER), []);
  assert.deepEqual(run(xml(`<select id="a">SELECT id FROM sample_batch WHERE status IN ('pending', 'nope')</select>`), MAPPER), ["NG-R7-sql-literal:block"]);
  assert.deepEqual(run(xml(`<select id="a">SELECT id FROM sample_batch WHERE status &lt;&gt; 'unknown'</select>`), MAPPER), ["NG-R7-sql-literal:block"]);
  assert.deepEqual(run("INSERT INTO record (id, status) VALUES (1, 'actve');\n", MIGRATION), ["NG-R7-sql-literal:block"]);
  assert.deepEqual(run("INSERT INTO record (id, status) VALUES (1, 'inactive');\n", MIGRATION), []);
});

test("R7: aliases resolve, open and unregistered columns are not judged, DDL literals are skipped", t => {
  const { registry, domains } = withDomains(t);
  const run = (source, path) => checkSource(path, source, registry, domains).map(finding => `${finding.rule}:${finding.severity}`);
  assert.deepEqual(run(xml(`<select id="a">SELECT b.id FROM sample_batch b WHERE b.status = 'pending'</select>`), MAPPER), []);
  assert.deepEqual(run(xml(`<select id="a">SELECT b.id FROM sample_batch b WHERE b.status = 'zzz'</select>`), MAPPER), ["NG-R7-sql-literal:block"]);
  assert.deepEqual(run(xml(`<select id="a">SELECT id FROM item_config WHERE source_code = 'whatever'</select>`), MAPPER), [], "database-configured codes are open");
  assert.deepEqual(run(xml(`<select id="a">SELECT id FROM record WHERE nickname = 'anything'</select>`), MAPPER), []);
  assert.deepEqual(run("ALTER TABLE record ADD CONSTRAINT record_x CHECK (status = 'legacy');\nCREATE TABLE t2 (status varchar(8) NOT NULL DEFAULT 'weird');\n", MIGRATION), []);
  const [finding] = checkSource(MAPPER, xml(`<select id="a">SELECT b.id FROM sample_batch b WHERE b.status = 'zzz'</select>`), registry, domains);
  assert.match(finding.message, /sample_batch\.status/);
});

test("R2/R7: an included fragment is judged where it is used; an unresolved include is not guessed", t => {
  const { registry, domains } = withDomains(t);
  const run = (source, path) => checkSource(path, source, registry, domains).map(finding => `${finding.rule}:${finding.line}`);
  const fragments = `<sql id="scope">WHERE status = 'actve' AND lower(status) = #{s}</sql>\n<sql id="ns.cols">id</sql>\n`;
  // Findings inside a fragment are reported on the line of the include tag that pulls it in.
  assert.deepEqual(run(`<mapper>\n${fragments}  <select id="one">SELECT <include refid="ns.cols"/> FROM record <include refid="scope"/></select>\n</mapper>\n`, MAPPER),
    ["NG-R2-sql-case-function:4", "NG-R7-sql-literal:4"]);
  assert.deepEqual(run(`<mapper>\n${fragments}  <select id="one">SELECT id FROM record <include refid="common.scope"/></select>\n</mapper>\n`, MAPPER), []);
});

test("R2/R7: a fragment included several times is reported once, at its first include, whatever the offset inside it", t => {
  const { registry, domains } = withDomains(t);
  const run = (source, path) => checkSource(path, source, registry, domains).map(finding => `${finding.rule}:${finding.line}`);
  const padding = " ".repeat(300);
  assert.deepEqual(run(`<mapper>\n<sql id="bad">SELECT id FROM record${padding} WHERE status = 'actve'</sql>\n<select id="a"><include refid="bad"/></select>\n<select id="b"><include refid="bad"/></select>\n</mapper>\n`, MAPPER),
    ["NG-R7-sql-literal:3"]);
});

test("R7: an ambiguous unqualified column is reported as unresolved, never as a violation", t => {
  const { registry, domains } = withDomains(t);
  const run = (source, path) => checkSource(path, source, registry, domains).map(finding => `${finding.rule}:${finding.severity}`);
  assert.deepEqual(run(xml(`<select id="a">SELECT m.id FROM record m JOIN sample_batch c ON m.id = c.id WHERE status = 'zzz'</select>`), MAPPER), ["NG-R7-unresolved:warn"]);
  assert.deepEqual(run(xml(`<select id="a">SELECT m.id FROM record m JOIN sample_batch c ON m.id = c.id WHERE c.status = 'zzz'</select>`), MAPPER), ["NG-R7-sql-literal:block"]);
});

test("R7: an unqualified column is resolved in its own query scope; the UPDATE target comes first", t => {
  const run = runWith(withSchema(t));
  const statements = {
    cte: `WITH picked AS (UPDATE sample_batch SET status = 'pending' WHERE id = #{id} RETURNING id) UPDATE record SET note = 'x' FROM picked WHERE status = 'active'`,
    cteWrong: `WITH picked AS (UPDATE sample_batch SET status = 'active' WHERE id = #{id} RETURNING id) UPDATE record SET note = 'x'`,
    targetWins: `UPDATE record m SET note = 'x' FROM sample_batch c ON c.id = m.id WHERE status = 'pending'`,
    union: `SELECT id FROM record WHERE status = 'active' UNION ALL SELECT id FROM sample_batch WHERE status IN ('pending', 'executing')`,
    unionWrong: `SELECT id FROM record WHERE status = 'active' UNION ALL SELECT id FROM sample_batch WHERE status = 'active'`,
    subquery: `SELECT m.id FROM record m WHERE m.id IN (SELECT c.id FROM sample_batch c WHERE status = 'pending')`,
    subqueryWrong: `SELECT m.id FROM record m WHERE m.id IN (SELECT c.id FROM sample_batch c WHERE status = 'active')`,
    correlated: `SELECT m.id FROM record m WHERE EXISTS (SELECT 1 FROM record_note n WHERE n.id = m.id AND status = 'actve')`,
    filter: `SELECT count(*) FILTER(WHERE status = 'active') FROM record`,
    filterWrong: `SELECT count(*) FILTER(WHERE status = 'pending') FROM record`,
    locking: `UPDATE record o SET note = 'x' WHERE o.id IN (SELECT o2.id FROM record o2 JOIN sample_batch c ON c.id = o2.id WHERE o2.status = 'actve' ORDER BY o2.id LIMIT 1 FOR UPDATE OF o2 SKIP LOCKED)`,
    deleteUsing: `DELETE FROM record WHERE id IN (SELECT id FROM sample_batch WHERE status = 'pending')`,
  };
  assert.deepEqual(run(xml(`<select id="a">${statements.cte}</select>`), MAPPER), []);
  assert.deepEqual(run(xml(`<select id="a">${statements.cteWrong}</select>`), MAPPER), ["NG-R7-sql-literal:block"]);
  const [target] = checkSource(MAPPER, xml(`<update id="b">${statements.targetWins}</update>`), CLOSED.registry, withSchema(t));
  assert.match(target.message, /record\.status/, "the UPDATE target owns a bare column before the FROM tables");
  assert.deepEqual(run(xml(`<select id="c">${statements.union}</select>`), MAPPER), []);
  const [branch] = checkSource(MAPPER, xml(`<select id="d">${statements.unionWrong}</select>`), CLOSED.registry, withSchema(t));
  assert.match(branch.message, /sample_batch\.status/, "each UNION branch has its own tables");
  assert.deepEqual(run(xml(`<select id="e">${statements.subquery}</select>`), MAPPER), []);
  assert.deepEqual(run(xml(`<select id="f">${statements.subqueryWrong}</select>`), MAPPER), ["NG-R7-sql-literal:block"]);
  // The inner scope owns the bare column even though only the outer table has a constraint: nothing is judged.
  assert.deepEqual(run(xml(`<select id="g">${statements.correlated}</select>`), MAPPER), []);
  assert.deepEqual(run(xml(`<select id="h">${statements.filter}</select>`), MAPPER), []);
  assert.deepEqual(run(xml(`<select id="i">${statements.filterWrong}</select>`), MAPPER), ["NG-R7-sql-literal:block"]);
  assert.deepEqual(run(xml(`<update id="j">${statements.locking}</update>`), MAPPER), ["NG-R7-sql-literal:block"], "FOR UPDATE OF is not a table reference");
  assert.deepEqual(run(xml(`<delete id="k">${statements.deleteUsing}</delete>`), MAPPER), []);
});

test("R7: a column shared with a table that has no constraint is unresolved", t => {
  const run = runWith(withSchema(t));
  assert.deepEqual(run(xml(`<select id="a">SELECT m.id FROM record m JOIN record_note n ON n.id = m.id WHERE status = 'active'</select>`), MAPPER), ["NG-R7-unresolved:warn"]);
  assert.deepEqual(run(xml(`<select id="b">SELECT m.id FROM record m JOIN record_note n ON n.id = m.id WHERE m.status = 'active'</select>`), MAPPER), []);
});

test("R7: a migration may name codes valid at an earlier migration version; runtime SQL may not", t => {
  const schema = { registry: CLOSED, ...extractDomains(writeMigrations(t, {
    "V1__init.sql": "CREATE TABLE category_type (category_type varchar(32) CHECK (category_type IN ('active', 'legacy_active')));\nINSERT INTO category_type (category_type) VALUES ('legacy_active');",
    "V2__narrow.sql": "ALTER TABLE category_type DROP CONSTRAINT category_type_value_check;\nALTER TABLE category_type ADD CONSTRAINT category_type_kind_check CHECK (category_type IN ('active'));\nDELETE FROM category_type WHERE category_type = 'legacy_active';\nINSERT INTO category_type (category_type) VALUES ('legac_active');",
  })) };
  const run = (source, path) => checkSource(path, source, schema.registry, schema).map(finding => `${finding.rule}:${finding.line}`);
  assert.deepEqual(run(readRows("V2__narrow.sql"), "src/main/resources/db/migration/V2__narrow.sql"), ["NG-R7-sql-literal:4"]);
  assert.deepEqual(run(xml(`<select id="a">SELECT 1 FROM category_type WHERE category_type = 'legacy_active'</select>`), MAPPER), ["NG-R7-sql-literal:2"]);
});

// Reads the lines of a file just written by writeMigrations.
const readRows = name => readFileSync(resolve(MIG_DIR, name), "utf8");

test("R6: nested enums are addressed by their outer type, and the wire policy decides how a constant reaches the column", t => {
  const dir = writeMigrations(t, MIGRATIONS);
  const { domains } = extractDomains(dir);
  const nested = ["src/main/java/com/example/api/constant/Outer.java",
    "package com.example.api.constant;\npublic final class Outer {\n    public enum Kind {\n        ACTIVE(\"active\"),\n        INACTIVE(\"inactive\");\n        Kind(String wire) { }\n    }\n}\n"];
  const link = (enumName, extra = {}) => ({ ...REGISTRY, links: [{ repo: "backend", enum: enumName, table: "record", column: "status", relation: "exact", ...extra }] });
  assert.deepEqual(checkEnumDomains("backend", [nested], domains, link("com.example.api.constant.Outer.Kind", { relation: "subset" })), []);
  assert.deepEqual(checkEnumDomains("backend", [nested], domains, link("com.example.api.constant.Kind", { relation: "subset" })), [], "unknown links are notes, not findings");
  const upper = ["src/main/java/com/example/api/constant/ExampleKind.java", "package com.example.api.constant;\npublic enum ExampleKind {\n    ACTIVE,\n    INACTIVE;\n}\n"];
  const byName = checkEnumDomains("backend", [upper], domains, link("com.example.api.constant.ExampleKind", { relation: "subset" }));
  assert.equal(byName[0].rule, "NG-R6-enum-domain");
  assert.match(byName[0].message, /枚举多出：ACTIVE, INACTIVE/);
  assert.deepEqual(checkEnumDomains("backend", [upper], domains, link("com.example.api.constant.ExampleKind", { relation: "subset", wire: "lower-name" })), []);
});

// ---------- repository modes ----------

function repo(t) {
  const work = mkdtempSync(resolve(tmpdir(), "ng-test-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: work, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ng@test.invalid");
  git("config", "user.name", "ng test");
  const put = (path, content) => {
    mkdirSync(dirname(resolve(work, path)), { recursive: true });
    writeFileSync(resolve(work, path), content);
  };
  const registryFile = resolve(work, "registry.json");
  writeFileSync(registryFile, JSON.stringify(REGISTRY));
  const run = (...args) => spawnSync(process.execPath, [tool, "--repo", work, "--repo-name", "backend", "--registry", registryFile, "--migrations", MIG_DIR, ...args], { cwd: work, encoding: "utf8" });
  // Without --repo-name the directory name is the repository name.
  const runBare = (...args) => spawnSync(process.execPath, [tool, "--repo", work, "--registry", registryFile, "--migrations", MIG_DIR, ...args], { cwd: work, encoding: "utf8" });
  // Legacy violations that predate the base: never reported outside --all.
  put(MAIN, java("    String legacy = code.toUpperCase();", "    if (\"a\".equalsIgnoreCase(code)) return;"));
  put(MAPPER, "<mapper><select id=\"all\">SELECT id FROM record WHERE lower(status) = #{s}</select></mapper>\n");
  put(MIGRATION, "CREATE FUNCTION bump() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return { work, git, put, run, runBare };
}

test("diff mode reports only new violations; legacy lines need --all; test sources are never judged", t => {
  writeMigrations(t, MIGRATIONS);
  const r = repo(t);
  assert.equal(r.run("--base", "HEAD").status, 0);
  assert.equal(r.runBare("--base", "HEAD").status, 0, r.runBare("--base", "HEAD").stderr);
  const all = r.run("--all");
  assert.equal(all.status, 1);
  assert.match(all.stderr, /NG-R1-locale-case/);
  assert.match(all.stderr, /NG-R5-ignore-case/);
  assert.match(all.stderr, /NG-R2-sql-case-function/);
  assert.match(all.stderr, /NG-R3-sql-object/);
  assert.match(all.stderr, /编码归一/);

  r.put(MAIN, java("    String legacy = code.toUpperCase();", "    String key = status.toLowerCase();"));
  const changed = r.run("--base", "HEAD");
  assert.equal(changed.status, 1);
  assert.equal(changed.stderr.match(/NG-R1-locale-case/g).length, 1, "only the added line is reported");
  r.put("src/test/resources/schema-test.sql", "CREATE FUNCTION x() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;\n");
  assert.doesNotMatch(r.run("--base", "HEAD").stderr, /schema-test\.sql/);
});

test("R6 is a whole-repository judgement: an unchanged enum mismatch blocks in diff mode", t => {
  writeMigrations(t, MIGRATIONS);
  const r = repo(t);
  const file = "src/main/java/com/example/api/constant/ExampleStatus.java";
  r.put(file, "package com.example.api.constant;\npublic enum ExampleStatus {\n  A(\"pending\"),\n  B(\"something_else\");\n}\n");
  r.git("add", ".");
  r.git("commit", "-q", "-m", "enum");
  const out = r.run("--base", "HEAD");
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /NG-R6-enum-domain/);
});

test("staged mode judges the staged blob, hints only fail with --strict, and --json lists findings", t => {
  writeMigrations(t, MIGRATIONS);
  const r = repo(t);
  r.put(MAPPER, "<mapper><select id=\"a\">SELECT m.id FROM record m JOIN sample_batch c ON m.id = c.id WHERE status = 'zzz'</select></mapper>\n"
    + "  <select id=\"b\">SELECT id FROM record WHERE lower(status) = #{s}</select></mapper>\n");
  r.git("add", MAPPER);
  const staged = r.run("--staged");
  assert.equal(staged.status, 1, staged.stderr);
  assert.match(staged.stderr, /NG-R2-sql-case-function/);
  assert.match(staged.stderr, /NG-R7-unresolved/);
  assert.equal(JSON.parse(r.run("--staged", "--json").stdout).findings.length, 2);
});

test("registry problems are reported as errors", () => {
  const bad = { ...REGISTRY, links: [{ repo: "backend", enum: "com.x.Y", table: "t", column: "c", relation: "sometimes" }] };
  assert.deepEqual(DEFAULT_REGISTRY.columns, []);
  assert.throws(() => checkSource(MAIN, java("    int x = 1;"), bad), /relation/);
});
