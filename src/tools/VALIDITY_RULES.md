# Validity / expiry rules

`aicontract check validity` (alias: `expiry`) runs the generic rule engine in
`check-validity.mjs`. Business-specific validity conventions are supplied by a
rule module, so the public package does not embed a particular project's
points, coupon, tier and retention semantics.

## 设计注意事项（新项目）

有效期问题通常不是单点计算错误，而是业务语义未定义、存储/判断/API/UI 各自换算。新模块设计时先写下以下决定：

- 边界语义：存“最后可用”还是“首个不可用”；字段名、存储层、查询、接口和 UI 必须使用同一口径。
- 固定与滚动：固定日期按业务日转换为排他边界时是否使用 D+1；滚动 N 天的起点与结果已经是排他边界，不能再次 +1。
- 时间的类型、精度和时区：日期还是时刻，UTC 还是业务时区，日末和最后一毫秒如何表示。
- 策略继承与优先级（模板、活动、权益等）：子级时间不能越过父级最后可用时刻；结束瞬间是继承还是重新计算。
- 留存与清理：业务留存期限、下载可用期和清理提前量之间的关系。
- 待确认项：产品未确认的边界要用显式规则、评审或豁免标记记录，不能由实现细节决定。
- 变更兼容：已发放数据不能被新的边界语义重新解释；迁移需要回填、切换和审计方案。

已有项目：

- 将已确认规则编码为 `block` 检查；待确认或缺陷候选作为 `review`，按 `--strict` 策略治理。
- 新增有效期字段或功能时，必须同时补充规则模块和边界测试，否则检查不会自动覆盖。
- 规则模块由项目或 profile 维护；通用引擎不内置具体业务语义。
- 在 CI 中运行检查；静态检查只缩小范围，不能代替需求确认和行为测试。

## Profile

```json
{
  "checks": {
    "validity": {
      "module": "validity-rules.mjs",
      "repos": ["api", "backend", "engine", "transfer"]
    }
  }
}
```

- `module` (required) is an ESM module path, resolved from the config file's
  directory.
- `repos` is optional. Entries may be repository names in `scan.repos` or
  paths resolved from `workspace`. Without it, all repositories with
  `kind: "java"` are scanned.
- A repository's key inside a rule is the directory basename of its root.

## Rule module API

Export a non-empty `checks` array (or a default export containing one):

```js
export const checks = [
  {
    id: "EX01-fixed-date-exclusive",
    severity: "block", // block | review
    title: "Fixed date stores an exclusive end",
    question: "Does this path convert the last usable day to the next day?",
    run: ({ require }) => require(
      "api",
      "src/main/java/example/ExpiryPolicy.java",
      /plusDays\(1\)/,
      "fixed-date expiry must use an exclusive boundary",
    ),
  },
];
```

Each check receives these read-only helpers:

- `selected(repo)` — true when the repository exists and the check is not
  filtered out by `--check`.
- `read(repo, path)` — file contents, or `null` when missing or unselected.
- `lines(repo, path, regex)` — matching rows as `{ lineNumber, line }` with the
  line trimmed.
- `finding(repo, path, match, message, severity?)` — creates a finding using
  the current check metadata; `match` is an object with `lineNumber`/`line`.
- `require(repo, path, regex, message, minCount = 1)` — reports one finding
  when the file is missing or fewer than `minCount` matches exist.

`block` findings fail by default. `review` findings are reported but only fail
with `--strict`. A rule module can implement local exemptions (for example a
`validity-allow:` comment) before producing findings.

## CLI

```bash
aicontract --config <profile> check validity --json
aicontract check validity --repo <repo-root> [--check id[,id]] [--strict]
```

- Exit codes: `0` pass, `1` blocking findings or strict review findings, `2`
  usage/configuration/rule-execution error.
- JSON output: `{ results, findings, skipped, errors }`.
- The check never edits source files.

See [examples/validity-rules.example.mjs](../../examples/validity-rules.example.mjs)
for a complete generic rule module.
