# Standalone check profile

The standalone checks use the same project config as the pipeline. Put the
project-specific values under `checks`; the public package ships no
organization-specific defaults.

Paths in `checks.api` and resolving helpers such as
`checks.codeNormalization.registry` are resolved from the config file's
directory. `checks.backendRules` asset paths are resolved from the command's
workspace root (`--root` or `workspace` in the profile).

```json
{
  "checks": {
    "api": {
      "apiDir": "api",
      "docsDir": "docs",
      "contractDir": "api/src/test/resources/contracts",
      "surface": "api-surface.json",
      "fields": "api-fields.json",
      "reference": "docs/api-reference.md",
      "external": "docs/api-reference-external.md",
      "errors": "docs/reference/error-codes.md",
      "lock": "docs/api-contract-lock.json",
      "coverage": "docs/api-contract-coverage.json",
      "prefix": "/api/v1",
      "errorCodePattern": "\\bAPI-\\d{4}\\b",
      "errorAppendix": "Appendix A",
      "contractPaths": ["src/main/java", "src/test/resources/contracts"],
      "anchor": {
        "repo": "api",
        "branch": "main"
      },
      "baseRef": "origin/main",
      "fieldsGenerator": {
        "command": "mvn",
        "args": ["test", "-Dtest=ApiFieldsTest", "-Dcontract.fields.write=true"],
        "cwd": "."
      }
    },
    "contractConsistency": {
      "serviceOwnedEnums": [],
      "siblingRepos": ["api", "backend", "engine", "transfer"],
      "ruleFiles": {
        "C01-cross-repo-enum": "docs/rules/code-normalization.md",
        "C02-locale-case": "docs/rules/code-normalization.md",
        "C05-sql-no-filter": "docs/rules/sql.md"
      },
      "exceptionsReadme": "docs/rules/exceptions.md"
    },
    "codeNormalization": {
      "registry": "checks/code-normalization.json",
      "migrations": "backend/src/main/resources/db/migration",
      "ruleFile": "docs/rules/code-normalization.md",
      "exceptionsReadme": "docs/rules/exceptions.md"
    },
    "logging": {
      "ruleFile": "docs/rules/logging.md",
      "exceptionsReadme": "docs/rules/exceptions.md",
      "errorCode": {
        "enumName": "ApiErrorCode",
        "literalPattern": "[A-Z]{2,}-\\d{4}",
        "docsPath": "docs/reference/error-codes.md"
      },
      "responseTypes": ["ApiResponse", "ErrorResponse"],
      "mdc": {
        "ignorePath": "/logging/",
        "ignoreFile": "(Filter|Interceptor|Decorator|LoggingContext)\\.java$"
      }
    },
    "gate": {
      "hooksDir": ".contract/gate/hooks",
      "exceptions": ".contract/gate/exceptions.json",
      "exceptionsReadme": "docs/rules/exceptions.md",
      "secretRulePrefix": "SECRET",
      "secretBasis": "No hard-coded secrets; tests use synthetic material.",
      "secretAdvice": "Use a secret manager or environment injection and rotate exposed values.",
      "backendOrigin": "^https://git.example.com/acme/backend(?:[.]git)?/?$",
      "baseRef": "origin/main"
    },
    "backendRules": {
      "backendDir": ".ai/rules/backend",
      "deliveryFile": ".ai/rules/ai-delivery.md",
      "adapterEntry": ".ai/adapters/backend-rule-entry.md",
      "index": "docs/dev-rule/rules.md",
      "registry": ".ai/registry.json",
      "topics": ["01-baseline.md", "02-security.md"],
      "services": ["api", "backend"],
      "routes": ["data-access", "non-backend"],
      "routeTopics": [[0], [-1]],
      "rules": [
        { "id": "R01", "title": "R01 Data access", "topic": 1 },
        { "id": "G01", "title": "G01 Generated checks", "topic": -1 }
      ],
      "ruleIdPattern": "^[RG]\\d+\\b",
      "entryTarget": "AGENTS.md",
      "entrySource": ".ai/adapters/backend-rule-entry.md",
      "markers": {
        "start": "<!-- RULES:START -->",
        "end": "<!-- RULES:END -->"
      },
      "allowedRoots": [".."]
    }
  }
}
```

The `api` check tools require `apiDir`, `prefix`, `anchor.repo/branch` and
`contractPaths`; document paths may be omitted only when the default layout
under `docsDir` is intended. `api-contract verify` additionally needs a
configured lock/coverage pair. `check-backend-rules` requires the fields
listed in its `backendRules` example above.

The pipeline-specific fields (`scan.messages`, `scan.lineage`, `scan.rules`,
`scan.db`, etc.) are documented in
[`../pipeline/PROFILE.md`](../pipeline/PROFILE.md).

## Validity / expiry rules

The `validity` check uses an external rule module. Paths are resolved from the
config file's directory; when `repos` is omitted, all `kind: "java"` entries in
`scan.repos` are scanned.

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

The rule module API, context helpers, output and exit codes are documented in
[VALIDITY_RULES.md](VALIDITY_RULES.md).
