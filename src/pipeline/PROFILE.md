# Pipeline profile

The pipeline reads the shared project config (`aicontract.config.json` or `AICONTRACT_CONFIG`). Common fields:

- `roles.umbrella / backend / api / engine / contractRepo`
- `scan.repos.<name>.{kind,path,migrations,javaMigrations,contractModule,api}`
- `scan.ref`, `scan.snapshotDir`, `scan.outDir`, `scan.skipDirs`

Optional profile fields (all default to empty/disabled):

```json
{
  "scan": {
    "api": {
      "contractsDir": "src/test/resources/contracts",
      "planeLabels": { "service": "service", "management": "management" },
      "authRules": [{ "repo": "api", "path": "/auth/token", "label": "token endpoint" }],
      "idempotencyRules": [],
      "idempotencyBusinessKeys": ["requestId", "eventId"],
      "undocumentedPathPattern": "^/(health|metrics)",
      "dynamicRoutes": { "/api/example": ["ExampleService.handle"] },
      "dynamicRouteDtoTypes": { "/api/example": ["ExampleRequest"] }
    },
    "messages": {
      "topics": [],
      "topicMatchers": { "topic-name": ["regex"] },
      "outboxes": [{ "table": "", "role": "" }],
      "retryPolicy": { "topic-name": "retry / DLQ notes" },
      "optionalGapChannels": [],
      "adapter": "./message-adapter.mjs",
      "webhook": {
        "files": { "envelope": "", "signature": "", "service": "" },
        "sourceTopic": "", "consumerGroup": "", "enabledProperty": "",
        "algorithm": "", "securityNotes": []
      }
    },
    "lineage": { "repos": [], "flows": [{ "key": "", "title": "", "tables": [] }] },
    "db": {
      "namePrefixes": [], "dictionaryTables": [], "genericKeyColumns": [],
      "ignoreJoinColumns": [], "tenantColumns": [], "ignoreTablePrefixes": [],
      "knownColumnDiffs": { "column_name": "accepted tradeoff" }
    },
    "docs": {
      "dictionary": "data-dictionary.md",
      "apiReference": "", "errorCodes": "", "fieldTrace": ""
    },
    "contract": { "label": "", "registryPath": "" },
    "rules": {
      "catalog": "",
      "mapping": { "finding-rule-id": "local-rule-id" },
      "serviceOwnedEnums": [],
      "timezoneProperty": "",
      "exceptionsPath": "",
      "normalizationRegistry": "",
      "schemaTest": { "repo": "", "path": "" },
      "contractRegistryLabel": ""
    }
  }
}
```

Relative paths in these fields are resolved by the step that consumes them:

- `scan.rules.catalog` and `scan.messages.adapter` resolve from the config file directory.
- `scan.rules.exceptionsPath`, `scan.rules.normalizationRegistry` and `scan.contract.registryPath`
  resolve inside the configured umbrella snapshot.
- `scan.api.contractsDir` resolves inside the API repository snapshot.
- `scan.docs.dictionary` resolves inside the docs repository snapshot.
- `scan.rules.schemaTest.path` resolves inside the target repository snapshot.

Message adapter contract:

```js
export default async function buildMessageContracts({ javaSnaps, config, helpers }) {
  return {
    channels: [{ id, topic, title, producerLabel, consumerLabel, caseRule, notes, fields }],
    notificationRouting: {
      topic,
      primary: { label, types },
      secondary: { label, types },
      skip: { label, types },
      triggers: { label, types }
    },
    webhook: null,
    extraMarkdown: ''
  };
}
```

Without a rule catalog the pipeline still runs the built-in machine checks and writes
`scan-report.json` / `scan-report.md`; rule-based AI/manual checklists are empty and a notice is emitted.
