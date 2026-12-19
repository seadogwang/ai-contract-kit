# AI Contract Kit

[![test](https://github.com/seadogwang/ai-contract-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/seadogwang/ai-contract-kit/actions/workflows/ci.yml)

跨仓契约与字段血缘工具集：用一个入口完成代码/数据库/API/消息/枚举扫描，生成契约文档和字段级血缘，并运行一组可复用的检查器。

这个仓库是从一组分散的检查脚本和一次性扫描流水线中整理出来的独立工具。它不依赖某个业务仓库才能启动；项目之间的仓库、路径和角色由一份 JSON 配置描述。

## 它能做什么

- 从多仓的只读快照中提取数据库表结构，跟踪同名列的类型、长度、精度差异，以及外键/疑似关联。
- 提取 API 路由和请求/响应字段、Kafka 消息发布/消费字段、跨仓同名的 Java 枚举、前端枚举与硬编码值。
- 生成 `01-database.md/json`、`02-messages.md/json`、`03-api.md/json`、`04-enums.md/json`、`05-lineage.md/json`，以及增量报告和规则扫描报告。
- 生成以数据库表为中心的读写血缘，并挂接 HTTP、MQ、定时任务等入口。
- 执行跨仓枚举差异、SQL 约束、迁移不可变性、API 契约文档、字段清单、证据锚点和编码归一化检查。
- 所有扫描默认只读：不修改业务仓库、不写数据库。

## 与 ai-dev-guardrails 的关系

`ai-dev-guardrails` 负责规范、规则、审查和门禁；这个工具负责**提取事实、生成契约和字段血缘**。两者解耦：

```text
ai-dev-guardrails  -->  调用 aicontract  -->  读取 out/scan-report.json / 01..06 JSON
                                                       |
                                                       +--> 人工审阅和治理
```

ai-dev-guardrails 不需要把本工具的源码复制进去，只需通过命令行调用并读取 `out/` 下的 JSON。反过来，这个工具也不需要读取 ai-dev-guardrails 的模板才能工作。

## 环境要求

- Node.js 20 或更高版本。
- `git`、`tar`。
- `ast-grep`（仅在 API 抽取步骤使用；可用 `AST_GREP` 指向可执行文件）。
- 可选的 `podman`/`docker` 和 `psql`，用于从只读数据库读取 `pg_catalog`；默认不需要数据库，离线回放迁移。

本工具源码没有 npm 运行时依赖。

## 快速开始

在工具目录中运行：

```bash
node bin/aicontract.mjs --help
node bin/aicontract.mjs list checks
```

也可以安装本地命令：

```bash
npm link
aicontract --help
```

建立一个项目配置（参考 [aicontract.config.example.json](aicontract.config.example.json)），然后执行：

```bash
node bin/aicontract.mjs --config <project>/aicontract.config.json scan --all
node bin/aicontract.mjs --config <project>/aicontract.config.json scan --step lineage
node bin/aicontract.mjs --config <project>/aicontract.config.json check api-reference --json
```

`scan` 会先打开配置的仓库快照，再依次执行 `snapshot → db → messages → api → enums → lineage → rules → diff`。可以单独使用 `--step` 执行某个步骤。

## 单一入口

```text
aicontract [--config FILE] scan [pipeline options]
aicontract [--config FILE] check <name> [tool options]
aicontract [--config FILE] <tool-name> [tool options]
aicontract list [checks|tools]
```

`check` 和 `<tool-name>` 都可以直接执行单个检查，例如：

```bash
aicontract check contract-consistency --json
aicontract contract-consistency --json
aicontract check flyway --repo <backend> --target HEAD --candidate HEAD
```

可单独运行的检查：

- `contract-consistency`：跨仓同名枚举常量差异、C02 Locale 检查和 C05 SQL 检查。
- `code-normalization`：NG-R1 到 NG-R7 的编码归一检查。
- `validity`：按 profile 中的规则模块检查有效期/过期时间的跨模块一致性和业务边界。
- `flyway`：已发布迁移不可变性、版本连续性和命名检查。
- `api-fields`：代码反射得到的 API 字段清单与权威文档对照。
- `api-reference`：路由清单与权威/外部 API 文档对照。
- `contract-anchor`：API 文档证据锚点对应提交的可解析性和契约路径漂移。
- `backend-rules`：按 `checks.backendRules` 配置检查规则资产、路由和适配文件完整性。
- `logging-exception`：日志脱敏、异常处理和空 catch 检查。
- `api-contract`：API 契约文档生成、锁定和覆盖度校验。

配置存在时，命令行会把配置里的仓库、API 目录、文档目录、迁移目录、注册表等常用路径转换成各工具的参数；显式传入的参数优先。配置也可以直接传给各工具自己执行，例如：

```bash
node src/tools/check-api-reference.mjs --api-dir ... --docs-dir ... --contract-dir ...
```

`validity` 的业务规则不内置在公开包中；把项目有效期约定写成规则模块，并在
`checks.validity.module` 配置。规则模块 API 见
[VALIDITY_RULES.md](src/tools/VALIDITY_RULES.md)，可运行的模板见
[examples/validity-rules.example.mjs](examples/validity-rules.example.mjs)。

## 配置

配置文件名可以是任意名称，默认在当前目录查找 `aicontract.config.json`，也可用 `--config` 或 `AICONTRACT_CONFIG` 指定。相对路径相对配置文件所在目录解析。

核心结构：

```json
{
  "workspace": ".",
  "roles": {
    "api": "api",
    "backend": "backend",
    "engine": "engine",
    "umbrella": "umbrella",
    "contractRepo": "engine",
    "contractModule": "contract"
  },
  "scan": {
    "ref": "origin/main",
    "snapshotDir": "./contract-snapshots",
    "outDir": "./contract-out",
    "repos": {
      "api": { "kind": "java", "api": true },
      "backend": { "kind": "java", "migrations": "src/main/resources/db/migration" },
      "engine": { "kind": "java", "contractModule": "contract" },
      "docs": { "kind": "docs" },
      "umbrella": { "kind": "umbrella" }
    }
  },
  "checks": {
    "api": {
      "docsDir": "docs",
      "contractDir": "api/src/test/resources/contracts"
    }
  }
}
```

- `workspace`：包含各仓库的工作区目录。
- `scan.repos[*].kind`：`java`、`front`、`docs`、`umbrella` 或 `other`。
- 未显式写 `roles` 时，按 `kind`、`migrations`、`contractModule`、`api` 自动推导常用角色。
- `scan.snapshotDir` 和 `scan.outDir` 为快照和产物目录；环境变量 `CONTRACT_SCAN_WORKSPACE`、`CONTRACT_SCAN_SNAPSHOTS`、`CONTRACT_SCAN_OUT`、`CONTRACT_SCAN_REF` 可覆盖对应值。
- `checks.api` 描述 API 契约目录、权威/外部文档、错误码、锁文件、覆盖度文件、路由前缀、证据锚点仓库/分支和契约路径。
- 消息主题/Outbox、字段血缘 flows、数据库命名约定与例外、规则目录、规则映射和各类检查策略由 profile 提供；完整字段见 [src/pipeline/PROFILE.md](src/pipeline/PROFILE.md)。

本仓库不内置任何具体项目的规则目录、API 前缀、仓库名、业务表或检查服务清单。缺少 profile 字段时核心扫描与通用检查仍可运行；与该字段绑定的特定输出会安全跳过，并在报告或命令输出中说明。

例如 API 检查至少需要：

```json
{
  "checks": {
    "api": {
      "apiDir": "api",
      "docsDir": "docs",
      "contractDir": "api/src/test/resources/contracts",
      "prefix": "/api/v1",
      "reference": "docs/api/api-reference.md",
      "external": "docs/api/api-reference-external.md",
      "errorCodePattern": "\\bAPI-\\d{4}\\b",
      "anchor": { "repo": "api", "branch": "main" }
    }
  }
}
```

项目配置字段见 [流水线 profile](src/pipeline/PROFILE.md) 和 [检查 profile](src/tools/PROFILE.md)。

快照可以通过 `--no-fetch` 复用已有快照；`--force` 重新导出。

## 产物

`out/` 下（默认）会生成：

| 文件 | 内容 |
| --- | --- |
| `01-database.md/json` | 表结构、跨表同名列一致性、外键与疑似关联 |
| `02-messages.md/json` | Topic、生产/消费、Outbox、Webhook、字段对照 |
| `03-api.md/json` | 服务面/管理面路由与逐字段处理链 |
| `04-enums.md/json` | 契约库/仓库枚举、约束值域、前端常量、硬编码字面量 |
| `05-lineage.md/json` | 以表为中心的读写血缘、入口挂接、核心链路 |
| `06-incremental.md/json` | 与上次基线的增量 |
| `scan-report.md/json` | 规则扫描报告与去重后的发现 |
| `manifest.json` | 快照提交号、引用和扫描范围 |

快照和输出目录不是仓库源码；建议在项目仓库中忽略它们，或放入 CI 产物目录。

## 去重与复用

- 流水线的 CMC / NG / Flyway 检查直接导入本工具 `src/tools` 中的实现，不再从目标仓库复制检查代码。
- 单独检查与流水线规则使用同一份检查代码；统一入口只负责参数映射和结果退出码。
- 流水线内对同一位置、同一规则的重复发现会合并。

## 已知边界

- 仓库角色、工作区路径、API/文档路径、消息主题/Outbox、血缘 flows、数据库命名约定、规则目录、规则映射和各类检查策略均通过 profile 提供。未配置的项目专属能力会明确跳过或输出空清单，不会猜测或回落到某个参考项目。
- 静态分析不能证明覆盖全部动态 SQL、MyBatis `<foreach>`、运行时拼接和反射。字段落点按 A/B/C 分级，血缘入口覆盖率并不等同于业务正确性。
- 规则目录中的 AI 读码和人工只读 SQL 规则只输出待执行清单，不自动判定。
- 本仓库不创建系统定时任务。定时执行由外部任务计划、CI/Jenkins 或宿主工具调度，调用 `aicontract scan` 即可。

## 开发与测试

```bash
npm test
```

默认套件包含 CLI/配置测试、契约与 API 检查测试、规则资产检查测试和流水线夹具测试。没有提供真实快照和项目配置时，唯一依赖项目快照的聚合测试会跳过。完整集成测试需要先准备对应快照和 profile。

## 许可证

MIT。见 [LICENSE](LICENSE)。
