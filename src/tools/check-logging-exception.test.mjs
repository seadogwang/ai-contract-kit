import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkSource, lex } from "./check-logging-exception.mjs";

const tool = resolve(dirname(fileURLToPath(import.meta.url)), "check-logging-exception.mjs");
const SETTINGS = {
  ruleFile: "docs/rules/logging.md",
  errorCode: { enumName: "AppErrorCode", literalPattern: "[ABC]\\d{4}", docsPath: "docs/error-codes.md" },
  responseTypes: ["ApiEnvelope", "ErrorEnvelope", "ResponseEntity", "ProblemDetail"],
};
const MAIN = "src/main/java/com/example/api/service/Demo.java";

/** Wraps statements in a class body so line numbers are stable: statement N starts on line 4. */
const java = (...body) => ["package com.example.api.service;", "class Demo {", "  void run() {", ...body, "  }", "}", ""].join("\n");
const rules = (source, path = MAIN) => checkSource(path, source, SETTINGS).map(finding => `${finding.rule}:${finding.severity}`);
const has = (source, rule, severity = "block", path = MAIN) => assert.ok(rules(source, path).includes(`${rule}:${severity}`),
  `expected ${rule}:${severity} in ${JSON.stringify(rules(source, path))}`);
const clean = (source, path = MAIN) => assert.deepEqual(rules(source, path), [], source);

test("lexer blanks comments and literal contents but keeps offsets and newlines", () => {
  const source = "a(\"x // y\"); // note\n/* b\n c */ d('{');";
  const { code, noComments } = lex(source);
  assert.equal(code.length, source.length);
  assert.equal(code.split("\n").length, source.split("\n").length);
  assert.equal(noComments.includes("x // y"), true);
  assert.equal(code.includes("x // y"), false);
  assert.equal(code.includes("note"), false);
  assert.equal(code.includes("{"), false);
});

test("only main-source Java is judged", () => {
  const bad = java("    System.out.println(1);");
  assert.deepEqual(rules(bad, "src/test/java/com/example/api/DemoTest.java"), []);
  assert.deepEqual(rules(bad, "README.md"), []);
});

test("stdout, printStackTrace and untyped throws block; mentions in comments or strings do not", () => {
  has(java("    System.out.println(\"x\");"), "R15-stdout");
  has(java("    System.err.printf(\"x\");"), "R15-stdout");
  has(java("    try { a(); } catch (Exception e) { e.printStackTrace(); }"), "R15-print-stack-trace");
  has(java("    throw new RuntimeException(\"failed\", cause);"), "R15-raw-exception");
  has(java("    throw new Exception(\"failed\");"), "R15-raw-exception");
  clean(java("    // System.out.println(e); e.printStackTrace(); throw new RuntimeException(x);",
    "    String hint = \"never call e.printStackTrace() or System.out.println\";",
    "    throw new AppException(AppErrorCode.INTERNAL_ERROR, \"failed\", cause);",
    "    throw new IllegalStateException(\"bad config\");"));
});

test("log messages use placeholders, not concatenation or String.format", () => {
  has(java("    log.info(\"record \" + recordId + \" done\");"), "R15-log-concat");
  has(java("    log.warn(\"done: \" + result);"), "R15-log-concat");
  has(java("    log.error(String.format(\"failed %s\", id), e);"), "R15-log-concat");
  has(java("    log.info(\"failed {}\".formatted(id));"), "R15-log-concat");
  clean(java("    log.info(\"record {} done in {} ms\", recordId, durationMs);",
    "    log.info(\"[REPLAY] skipping value replay but still \" +",
    "            \"replaying items: recordId={}\", recordId);",
    "    log.debug(\"count={}\", a + b);"));
});

test("exception text and sensitive values never reach a log line", () => {
  has(java("    log.warn(\"failed: {}\", e.getMessage());"), "R15-log-exception-message");
  has(java("    log.error(\"failed: {}\",", "        ex.getCause().getLocalizedMessage());"), "R15-log-exception-message");
  has(java("    log.info(\"bind record phone={} ok\", phone);"), "R15-log-sensitive");
  has(java("    log.info(\"login idCardNo: {}\", id);"), "R15-log-sensitive");
  has(java("    log.info(\"bound {}\", record.getMobilePhone());"), "R15-log-sensitive");
  has(java("    log.info(\"payload {}\", request.getBody());"), "R15-log-payload", "warn");
  has(java("    log.info(\"payload {}\", payload);"), "R15-log-payload", "warn");
  clean(java("    log.warn(\"failed: {}\", ExceptionSummary.from(e));",
    "    log.error(\"outbox enqueue failed recordId={}\", recordId, e);",
    "    log.info(\"bind record phonePresent={} emailPresent={} tokenVersion={}\", hasPhone, hasEmail, version);",
    "    log.info(\"recordType={} recordId={}\", type, recordId);",
    "    log.info(\"payloadSize={}\", payload.length());"));
});

test("error codes come only from the configured enum and exception text never drives logic or responses", () => {
  has(java("    return \"A0001\";"), "R15-code-literal");
  clean("enum AppErrorCode { X(\"A0001\") }", "src/main/java/com/example/api/infrastructure/error/AppErrorCode.java");
  has("package x;\npublic enum SampleErrorCode { A }\n", "R15-parallel-error-code", "block", "src/main/java/x/SampleErrorCode.java");
  clean("package x;\npublic enum AppErrorCode { A }\n", "src/main/java/x/AppErrorCode.java");
  has(java("    if (e.getMessage().contains(\"duplicate\")) { retry(); }"), "R15-message-branch");
  has(java("    if (\"x\".equals(e.getMessage())) { retry(); }"), "R15-message-branch");
  has(java("    throw new AppException(AppErrorCode.INVALID_PARAM, e.getMessage());"), "R15-leak-message");
  has(java("    return ApiEnvelope.error(AppErrorCode.INVALID_PARAM, ex.getMessage());"), "R15-response-message", "warn");
  clean(java("    // \"A0001\" is documented in AppErrorCode",
    "    throw new AppException(AppErrorCode.INVALID_PARAM, \"recordId is required\", e);",
    "    if (e instanceof DuplicateKeyException) { retry(); }"));
});

test("MDC is written only by the logging infrastructure", () => {
  has(java("    MDC.put(\"recordId\", id);"), "R15-mdc-direct");
  clean(java("    MDC.put(\"traceId\", id);"), "src/main/java/com/example/api/infrastructure/logging/RequestLoggingContextFilter.java");
  clean(java("    MDC.put(\"traceId\", id);"), "src/main/java/com/example/engine/consumer/KafkaTraceInterceptor.java");
  clean(java("    String traceId = MDC.get(\"traceId\");"));
});

test("catch blocks neither swallow, lose interrupts, nor log and rethrow", () => {
  has(java("    try { a(); } catch (IOException e) { }"), "R15-empty-catch");
  has(java("    try { a(); } catch (IOException e) {", "    }"), "R15-empty-catch");
  has(java("    try { a(); } catch (IOException e) { /* best effort */ }"), "R15-empty-catch", "warn");
  has(java("    try { return Long.parseLong(s); } catch (NumberFormatException ignored) {}"), "R15-empty-catch", "warn");
  assert.equal(rules(java("    if (m != null) MDC.setContextMap(m); else MDC.clear();")).length, 1, "one finding per rule and line");
  has(java("    try { Thread.sleep(5); } catch (InterruptedException e) {", "      log.debug(\"stop\");", "    }"), "R15-interrupt-lost");
  has(java("    try { a(); } catch (InterruptedException | IOException ex) { return null; }"), "R15-interrupt-lost");
  has(java("    try { a(); } catch (SQLException e) {", "      log.error(\"save failed id={}\", id, e);", "      throw e;", "    }"), "R15-log-and-throw", "warn");
  has(java("    try { a(); } catch (SQLException e) {", "      log.warn(\"save failed\", e);",
    "      throw new AppException(AppErrorCode.INTERNAL_ERROR, \"x\", e);", "    }"), "R15-log-and-throw", "warn");
  has(java("    try { a(); } catch (Throwable t) { handle(t); }"), "R15-catch-throwable", "warn");
  clean(java("    try { Thread.sleep(5); } catch (InterruptedException e) {",
    "      Thread.currentThread().interrupt();",
    "      throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE, \"interrupted\", e);", "    }",
    "    try { a(); } catch (InterruptedException e) { throw e; }",
    "    try { a(); } catch (SQLException e) {",
    "      throw new AppException(AppErrorCode.INTERNAL_ERROR, \"save failed\", e);", "    }",
    "    try { a(); } catch (IOException e) { log.warn(\"skip file={}\", name, e); }"));
});

test("findings carry the statement's first line and span multi-line statements", () => {
  const [finding] = checkSource(MAIN, java("    log.warn(\"failed {}\",", "        e.getMessage());"));
  assert.equal(finding.rule, "R15-log-exception-message");
  assert.equal(finding.line, 4);
  assert.equal(finding.endLine, 5);
});

// ---------- repository modes ----------

function repo(t) {
  const work = mkdtempSync(resolve(tmpdir(), "r15-test-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: work, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "r15@test.invalid");
  git("config", "user.name", "r15 test");
  const put = (path, content) => {
    mkdirSync(dirname(resolve(work, path)), { recursive: true });
    writeFileSync(resolve(work, path), content);
  };
  const run = (...args) => spawnSync(process.execPath, [tool, "--repo", work, ...args], { cwd: work, encoding: "utf8" });
  // Legacy violation that predates the base: never reported outside --all.
  put(MAIN, java("    System.out.println(\"legacy\");"));
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return { work, git, put, run };
}

test("diff mode reports only new violations; legacy lines need --all", t => {
  const r = repo(t);
  assert.equal(r.run("--base", "HEAD").status, 0);
  const all = r.run("--all");
  assert.equal(all.status, 1);
  assert.match(all.stderr, /R15-stdout/);

  r.put(MAIN, java("    System.out.println(\"legacy\");", "    log.warn(\"failed {}\", e.getMessage());"));
  const changed = r.run("--base", "HEAD");
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /R15-log-exception-message/);
  assert.doesNotMatch(changed.stderr, /R15-stdout/);
  assert.match(changed.stderr, /日志与异常处理/);

  // Untracked new files are part of local verification.
  r.put("src/main/java/com/example/api/service/NewOne.java", java("    MDC.put(\"k\", v);"));
  assert.match(r.run("--base", "HEAD").stderr, /R15-mdc-direct/);
});

test("staged mode judges the staged blob and warnings only fail with --strict", t => {
  const r = repo(t);
  r.put(MAIN, java("    System.out.println(\"legacy\");", "    log.info(\"payload {}\", payload);"));
  r.git("add", MAIN);
  // An unstaged violation is not part of the commit.
  r.put(MAIN, java("    System.out.println(\"legacy\");", "    log.info(\"payload {}\", payload);", "    log.info(\"x\" + y);"));
  const staged = r.run("--staged");
  assert.equal(staged.status, 0, staged.stderr);
  assert.match(staged.stderr, /R15-log-payload/);
  assert.doesNotMatch(staged.stderr, /R15-log-concat/);
  assert.equal(r.run("--staged", "--strict").status, 1);

  const json = JSON.parse(r.run("--staged", "--json").stdout);
  assert.equal(json.findings.length, 1);
  assert.equal(json.findings[0].rule, "R15-log-payload");
});

test("rejects unknown arguments", t => {
  const r = repo(t);
  assert.equal(r.run("--bogus").status, 2);
});
