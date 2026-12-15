import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkSource } from "./check-contract-consistency.mjs";

const tool = resolve(dirname(fileURLToPath(import.meta.url)), "check-contract-consistency.mjs");
const MAIN = "src/main/java/com/example/api/service/Demo.java";
const MAPPER = "src/main/resources/mapper/DemoMapper.xml";
const MIGRATION = "src/main/resources/db/migration/V1__demo.sql";
const SETTINGS = { serviceOwnedEnums: ["AppErrorCode"] };

/** Wraps statements in a class body so line numbers are stable: statement N starts on line 4. */
const java = (...body) => ["package com.example.api.service;", "class Demo {", "  void run() {", ...body, "  }", "}", ""].join("\n");
const rules = (source, path = MAIN, lookup) => checkSource(path, source, lookup, SETTINGS).map(finding => `${finding.rule}:${finding.severity}`);
const has = (source, rule, severity = "warn", path = MAIN, lookup) =>
  assert.ok(rules(source, path, lookup).includes(`${rule}:${severity}`), `expected ${rule}:${severity} in ${JSON.stringify(rules(source, path, lookup))}`);
const clean = (source, path = MAIN, lookup) => assert.deepEqual(rules(source, path, lookup), [], source);

test("case conversion without a Locale blocks; explicit Locale, comments and strings do not", () => {
  has(java("    String key = eventType.toUpperCase();"), "C02-locale-case", "block");
  has(java("    String key = code.trim().toLowerCase();"), "C02-locale-case", "block");
  clean(java("    String key = eventType.toUpperCase(Locale.ROOT);",
    "    String name = title.toLowerCase(locale);",
    "    // eventType.toUpperCase() is forbidden",
    "    String hint = \"call .toUpperCase() on the code\";"));
});

test("only main-source Java, mapper XML and SQL files are judged", () => {
  const bad = java("    String key = code.toUpperCase();");
  assert.deepEqual(rules(bad, "src/test/java/com/example/api/DemoTest.java"), []);
  assert.deepEqual(rules(bad, "README.md"), []);
  assert.deepEqual(rules("SELECT UPPER(status) FROM t;", "src/test/resources/schema-test.sql"), []);
});

test("annotation SQL in Java is judged", () => {
  has(java("    @Select(\"SELECT COUNT(*) FROM t_record WHERE tenant_id = #{tenantId}\") Object count();"), "C05-sql-aggregate");
  has(java("    @Select(\"\"\"",
    "            SELECT UPPER(status) FROM t_record",
    "            \"\"\") String status();"), "C05-sql-function");
  has(java("    @Update(\"UPDATE t_record SET status = 'PAID'\") int reset();"), "C05-sql-no-filter");
  clean(java("    @Select(\"SELECT id FROM t_record WHERE tenant_id = #{tenantId}\") List<Long> ids();",
    // Session settings and table-less selects are not row scans.
    "    @Update(\"SET LOCAL lock_timeout = '5s'\") void capWait();",
    "    @Select(\"SELECT CURRENT_TIMESTAMP\") Instant now();",
    "    @Select(\"SELECT 1 FROM (SELECT pg_advisory_xact_lock(#{key})) AS locked\") void lock();",
    "    @Update(\"CREATE TABLE IF NOT EXISTS t_lock (id int)\") void ensureLock();"));
});

test("mapper XML statements are judged and XML comments are ignored", () => {
  const xml = statement => `<mapper>\n  ${statement}\n</mapper>\n`;
  has(xml(`<select id="total">SELECT SUM(amount) FROM t_record WHERE tenant_id = #{tenantId}</select>`), "C05-sql-aggregate", "warn", MAPPER);
  has(xml(`<select id="find">SELECT LOWER(name) FROM t_item</select>`), "C05-sql-function", "warn", MAPPER);
  // A comment inside a statement is not SQL, however long it is.
  clean(xml(`<select id="old"><!-- SELECT UPPER(name) FROM t_item WHERE 1 = 1\n  and more -->\n  </select>`), MAPPER);
  has(xml(`<update id="touch">UPDATE t_item SET active = 1</update>`), "C05-sql-no-filter", "warn", MAPPER);
  has(xml(`<delete id="purge">DELETE FROM t_event</delete>`), "C05-sql-no-filter", "warn", MAPPER);
  // A filter made only of optional branches may be empty at run time: reported, and the hint says why.
  const dynamic = rules(xml(`<select id="list">SELECT COUNT(*) FROM t_record <where><if test="tenantId != null">tenant_id = #{tenantId}</if></where></select>`), MAPPER);
  assert.ok(dynamic.includes("C05-sql-no-filter:warn") && dynamic.includes("C05-sql-aggregate:warn"), JSON.stringify(dynamic));
  const whereKeyword = rules(xml(`<select id="list">SELECT id FROM t_record WHERE <if test="id != null">id = #{id}</if></select>`), MAPPER);
  assert.ok(whereKeyword.includes("C05-sql-no-filter:warn") && !whereKeyword.includes("C05-sql-aggregate:warn"), JSON.stringify(whereKeyword));
  // A mandatory condition next to the optional ones is a real filter.
  clean(xml(`<select id="list">SELECT id FROM t_record <where>tenant_id = #{tenantId}<if test="id != null">AND id = #{id}</if></where></select>`), MAPPER);
  clean(xml(`<select id="find">SELECT id FROM t_record WHERE tenant_id = #{tenantId}</select>`), MAPPER);
});

test("a filter inside an included fragment counts; an unresolvable include is not guessed", () => {
  const fragments = `<sql id="scope">WHERE tenant_id = #{tenantId}</sql>\n<sql id="ns.columns">id, status</sql>\n`;
  clean(`<mapper>\n${fragments}  <select id="one">SELECT <include refid="ns.columns"/> FROM t_record <include refid="scope"/></select>\n</mapper>\n`, MAPPER);
  has(`<mapper>\n${fragments}  <select id="one">SELECT <include refid="ns.columns"/> FROM t_record</select>\n</mapper>\n`, "C05-sql-no-filter", "warn", MAPPER);
  // `scope` is defined in another mapper file: the statement cannot be judged either way.
  clean(`<mapper>\n  <select id="one">SELECT id FROM t_record <include refid="common.scope"/></select>\n</mapper>\n`, MAPPER);
  // The fragment itself is still judged for functions and aggregates.
  has(`<mapper>\n  <sql id="total">SELECT COUNT(*) FROM t_record</sql>\n</mapper>\n`, "C05-sql-aggregate", "warn", MAPPER);
  // DDL carried by an <update> tag is not a row scan.
  clean(`<mapper>\n  <update id="partition">CREATE TABLE IF NOT EXISTS t_event_p1 PARTITION OF t_event FOR VALUES FROM ('2026-01-01')</update>\n</mapper>\n`, MAPPER);
});

test("a constant-true WHERE is not a filter, a real one is, and INSERT is exempt", () => {
  has(java("    @Select(\"SELECT id FROM t_record WHERE 1 = 1\") List<Long> all();"), "C05-sql-no-filter");
  clean(java("    @Select(\"SELECT id FROM t_record WHERE tenant_id = #{tenantId}\") List<Long> mine();",
    "    @Insert(\"INSERT INTO t_record(status) VALUES ('PAID')\") int save();"));
});

test("SQL migration files: triggers, functions and unfiltered statements", () => {
  has("CREATE TRIGGER set_updated_at BEFORE UPDATE ON t_item\nFOR EACH ROW EXECUTE FUNCTION bump();\n", "C05-sql-trigger", "warn", MIGRATION);
  has("CREATE FUNCTION bump() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;\n", "C05-sql-trigger", "warn", MIGRATION);
  has("UPDATE t_item SET status = UPPER(status);\n", "C05-sql-function", "warn", MIGRATION);
  has("UPDATE t_item SET status = UPPER(status);\n", "C05-sql-no-filter", "warn", MIGRATION);
  has("SELECT MAX(created_at) FROM t_event;\n", "C05-sql-aggregate", "warn", MIGRATION);
  clean("CREATE TABLE t_item (id bigint PRIMARY KEY, status varchar(32) NOT NULL);\n", MIGRATION);
  clean("-- UPDATE t_item SET status = UPPER(status);\n", MIGRATION);
});

test("a WHERE inside a CTE counts as filtered; the hint stays conservative", () => {
  // The outer scan has no filter, but a WHERE anywhere in the statement counts; never a false alarm.
  assert.deepEqual(rules("WITH x AS (SELECT id FROM t_record WHERE tenant_id = 1) SELECT COUNT(*) FROM x;\n", MIGRATION), ["C05-sql-aggregate:warn"]);
  has("WITH x AS (SELECT id FROM t_record) SELECT COUNT(*) FROM x;\n", "C05-sql-no-filter", "warn", MIGRATION);
});

const lookupOf = (...constants) => () => [{ repo: "backend", constants }];

test("a top-level enum that differs from a same-named enum in another repository blocks", () => {
  const source = "package p;\npublic enum ChangeType {\n  VALUE_EDIT(\"value_edit\"),\n  FIELD_UPDATE(\"field_update\");\n}\n";
  has(source, "C01-cross-repo-enum", "block", MAIN, lookupOf("VALUE_EDIT", "VALUE_CHANGE"));
  const [finding] = checkSource(MAIN, source, lookupOf("VALUE_EDIT"));
  assert.equal(finding.line, 2);
  assert.equal(finding.endLine, 5);
  assert.match(finding.message, /本仓独有：FIELD_UPDATE/);
  assert.match(finding.message, /对方独有：无/);
});

test("identical copies warn, and nested or service-owned enums are not compared", () => {
  const same = "public enum ChangeType {\n  A,\n  B;\n}\n";
  has(same, "C01-cross-repo-enum", "warn", MAIN, lookupOf("B", "A"));
  clean("public record Result {\n  public enum Kind { CORE, TERMINAL }\n}\n", MAIN, lookupOf("USER"));
  clean("public enum AppErrorCode {\n  A0001(\"a\"),\n  A0002(\"b\");\n}\n", MAIN, lookupOf("A9999"));
  clean("public enum Frequency {\n  DAILY,\n  WEEKLY;\n}\n", MAIN);
});

test("enum constants are read from the constant list only, with annotations and bodies", () => {
  const source = ["public enum Kind {", "  @JsonProperty(\"user\")", "  USER(\"u\") {", "    void x() {}", "  },", "  SYSTEM;",
    "  private final String v;", "  Kind(String v) { this.v = v; }", "}", ""].join("\n");
  has(source, "C01-cross-repo-enum", "warn", MAIN, lookupOf("USER", "SYSTEM"));
});

// ---------- repository modes ----------

function repo(t) {
  const work = mkdtempSync(resolve(tmpdir(), "cmc-test-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: work, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "cmc@test.invalid");
  git("config", "user.name", "cmc test");
  const put = (path, content) => {
    mkdirSync(dirname(resolve(work, path)), { recursive: true });
    writeFileSync(resolve(work, path), content);
  };
  const run = (...args) => spawnSync(process.execPath, [tool, "--repo", work, ...args], { cwd: work, encoding: "utf8" });
  // Legacy violations that predate the base: never reported outside --all.
  put(MAIN, java("    String legacy = code.toUpperCase();"));
  put(MAPPER, "<mapper><select id=\"all\">SELECT UPPER(name) FROM t_item</select></mapper>\n");
  put("src/test/resources/schema-test.sql", "UPDATE t_item SET status = UPPER(status);\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return { work, git, put, run };
}

test("diff mode reports only new violations; legacy lines need --all, and test sources are never judged", t => {
  const r = repo(t);
  assert.equal(r.run("--base", "HEAD").status, 0);
  const all = r.run("--all");
  assert.equal(all.status, 1);
  assert.match(all.stderr, /C02-locale-case/);
  assert.match(all.stderr, /C05-sql-no-filter/);
  assert.doesNotMatch(all.stderr, /schema-test\.sql/);

  r.put(MAIN, java("    String legacy = code.toUpperCase();", "    String key = status.toLowerCase();"));
  const changed = r.run("--base", "HEAD");
  assert.equal(changed.status, 1);
  assert.equal(changed.stderr.match(/C02-locale-case/g).length, 1, "only the added line is reported");
  assert.match(changed.stderr, /跨模块契约一致性/);

  // Untracked new files are part of local verification.
  r.put("src/main/java/com/example/api/service/NewOne.java", java("    @Delete(\"DELETE FROM t_record\") int purge();"));
  assert.match(r.run("--base", "HEAD").stderr, /C05-sql-no-filter/);
});

test("staged mode judges the staged blob and hints only fail with --strict", t => {
  const r = repo(t);
  r.put(MAPPER, "<mapper><select id=\"all\">SELECT UPPER(name) FROM t_item</select></mapper>\n"
    + "  <select id=\"total\">SELECT COUNT(*) FROM t_record WHERE tenant_id = #{tenantId}</select></mapper>\n");
  r.git("add", MAPPER);
  // An unstaged violation is not part of the commit.
  r.put(MAPPER, "<mapper><select id=\"all\">SELECT UPPER(name) FROM t_item</select></mapper>\n"
    + "  <select id=\"total\">SELECT COUNT(*) FROM t_record WHERE tenant_id = #{tenantId}</select></mapper>\n"
    + "  <select id=\"bad\">SELECT id FROM t_record</select></mapper>\n");
  const staged = r.run("--staged");
  assert.equal(staged.status, 0, staged.stderr);
  assert.match(staged.stderr, /C05-sql-aggregate/);
  assert.doesNotMatch(staged.stderr, /C05-sql-no-filter/);
  assert.equal(r.run("--staged", "--strict").status, 1);
  assert.equal(JSON.parse(r.run("--staged", "--json").stdout).findings.length, 1);
});

test("the cross-repo enum comparison is skipped, and says so, without sibling repositories", t => {
  const r = repo(t);
  r.put(MAIN, java("    String legacy = code.toUpperCase();", "public enum ChangeType { A, B }"));
  const out = r.run("--base", "HEAD", "--workspace-root", r.work);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /未检出兄弟 Java 仓/);
});
