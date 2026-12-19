#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_ENV, ConfigError, loadConfig } from '../src/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const CHECK_TOOLS = [
  {
    name: 'contract-consistency',
    aliases: ['cmc', 'contract'],
    file: 'check-contract-consistency.mjs',
    description: 'Cross-repo enum drift and C02/C05 SQL/code checks.',
  },
  {
    name: 'code-normalization',
    aliases: ['normalization', 'ng'],
    file: 'check-code-normalization.mjs',
    description: 'Code-value normalization checks (NG-R1..NG-R7).',
  },
  {
    name: 'validity',
    aliases: ['expiry'],
    file: 'check-validity.mjs',
    description: 'Checks validity/expiry boundary rules from a configured rule module.',
  },
  {
    name: 'flyway',
    aliases: ['flyway-migrations'],
    file: 'check-flyway-migrations.mjs',
    description: 'Checks published migration immutability and new migration versions.',
  },
  {
    name: 'api-fields',
    aliases: ['api-contract-fields'],
    file: 'check-api-contract-fields.mjs',
    description: 'Compares the reflected API field inventory with the reference document.',
  },
  {
    name: 'api-reference',
    aliases: ['reference'],
    file: 'check-api-reference.mjs',
    description: 'Checks documented routes and the external reference subset.',
  },
  {
    name: 'contract-anchor',
    aliases: ['anchor'],
    file: 'check-contract-anchor.mjs',
    description: 'Checks the documentation commit anchor and contract-path drift.',
  },
  {
    name: 'backend-rules',
    aliases: ['rules-assets'],
    file: 'check-backend-rules.mjs',
    description: 'Checks rule asset integrity and routing.',
  },
  {
    name: 'logging-exception',
    aliases: ['logging'],
    file: 'check-logging-exception.mjs',
    description: 'Checks logging and exception handling rules (R15).',
  },
];

// Additional non-check utilities that live in the same tools directory.
const UTILITY_TOOLS = [
  {
    name: 'api-contract',
    file: 'api-contract.mjs',
    description: 'Generates API reference/lock/coverage and verifies API docs.',
  },
];

const ALL_TOOLS = [...CHECK_TOOLS, ...UTILITY_TOOLS];

function findTool(name) {
  return ALL_TOOLS.find((tool) => tool.name === name || tool.aliases?.includes(name));
}

function fail(message, code = 2) {
  console.error(message);
  return code;
}

function parseGlobalArgs(argv) {
  const rest = [];
  let config;
  let workspace;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equal = argument.indexOf('=');
    const key = equal >= 0 ? argument.slice(0, equal) : argument;
    const valueFromEqual = equal >= 0 ? argument.slice(equal + 1) : undefined;
    if (key === '--config') {
      if (config !== undefined) return { error: '--config was provided twice' };
      config = valueFromEqual ?? argv[++index];
      if (!config) return { error: '--config requires a file path' };
    } else if (key === '--workspace') {
      if (workspace !== undefined) return { error: '--workspace was provided twice' };
      workspace = valueFromEqual ?? argv[++index];
      if (!workspace) return { error: '--workspace requires a directory' };
    } else {
      rest.push(argument);
    }
  }
  return { rest, config, workspace };
}

function loadProjectConfig(explicitPath, required) {
  try {
    return loadConfig(explicitPath);
  } catch (error) {
    // Missing implicit config is not an error for standalone tool invocations.
    if (!required && !explicitPath && !process.env[CONFIG_ENV] && error instanceof ConfigError) return null;
    throw error;
  }
}

function runNode(script, args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  if (result.error) {
    fail(`Failed to start ${path.relative(ROOT, script)}: ${result.error.message}`, 2);
    return 2;
  }
  if (result.signal) {
    fail(`Tool stopped by signal ${result.signal}`, 1);
    return 1;
  }
  return result.status ?? 1;
}

function hasFlag(args, names) {
  return args.some((argument) => {
    const key = argument.includes('=') ? argument.slice(0, argument.indexOf('=')) : argument;
    return names.includes(key);
  });
}

function repoDir(project, name) {
  const spec = project.scan.repos[name];
  return spec?.path || path.join(project.workspace, name);
}

function javaRepos(project) {
  return Object.entries(project.scan.repos)
    .filter(([, spec]) => spec.kind === 'java')
    .map(([name]) => name);
}

/**
 * Fill the common project-layout flags from the config. Explicit CLI flags always win.
 * The tools retain their own argument parsers; this layer only maps the shared profile.
 */
function injectProjectArgs(toolName, args, project) {
  if (!project?.config) return args;
  const config = project.config;
  const injected = [];
  const addFlagValue = (flag, value) => {
    if (value && !hasFlag(args, [flag])) injected.push(flag, value);
  };
  const addRepoFlags = (repos) => {
    if (repos.length && !hasFlag(args, ['--repo'])) {
      for (const repo of repos) injected.push('--repo', repo);
    }
  };
  const java = javaRepos(config).map((name) => repoDir(config, name));
  const api = config.checks?.api || {};
  const umbrella = config.roles?.umbrella ? repoDir(config, config.roles.umbrella) : null;
  const backend = config.roles?.backend ? repoDir(config, config.roles.backend) : null;
  const backendMigrations = config.roles?.backend && config.scan.repos[config.roles.backend]?.migrations
    ? path.join(backend, config.scan.repos[config.roles.backend].migrations)
    : null;
  const codeNormalizationMigrations = config.checks?.codeNormalization?.migrations
    ? path.resolve(project.baseDir, config.checks.codeNormalization.migrations)
    : backendMigrations;
  const registry = config.checks?.codeNormalization?.registry
    ? path.resolve(project.baseDir, config.checks.codeNormalization.registry)
    : null;

  switch (toolName) {
    case 'contract-consistency':
      addFlagValue('--workspace-root', config.workspace);
      addRepoFlags(java);
      break;
    case 'code-normalization':
      addFlagValue('--registry', registry);
      addFlagValue('--migrations', codeNormalizationMigrations);
      addRepoFlags(java);
      break;
    case 'logging-exception':
      addRepoFlags(java);
      break;
    case 'flyway':
      if (backend) addFlagValue('--repo', backend);
      break;
    case 'api-fields':
    case 'api-reference':
    case 'contract-anchor':
    case 'api-contract':
      addFlagValue('--api-dir', api.apiDir);
      addFlagValue('--docs-dir', api.docsDir);
      addFlagValue('--contract-dir', api.contractDir);
      break;
    case 'backend-rules':
      addFlagValue('--root', umbrella);
      break;
    default:
      break;
  }
  return [...injected, ...args];
}

function printUsage() {
  const checkNames = CHECK_TOOLS.map((tool) => `  ${tool.name.padEnd(22)}${tool.description}`).join('\n');
  console.log(`AI Contract Kit ${packageJson.version}

Usage:
  aicontract [--config <file>] [--workspace <dir>] scan [pipeline options]
  aicontract [--config <file>] check <name> [tool options]
  aicontract [--config <file>] <tool-name> [tool options]
  aicontract list [checks|tools]
  aicontract --help
  aicontract --version

scan:
  snapshots repositories, extracts database/API/message/enum/lineage contracts,
  runs the rule checks, and writes JSON + Markdown under the configured out directory.
  Use "scan --help" or "scan --step <name>" for individual steps.

checks:
${checkNames}

Standalone tools:
${UTILITY_TOOLS.map((tool) => `  ${tool.name.padEnd(22)}${tool.description}`).join('\n')}

Configuration:
  Provide an aicontract.config.json in the current directory, pass --config <file>,
  or set ${CONFIG_ENV}. A config describes the workspace, repositories and outputs.
  See README.md and aicontract.config.example.json.
`);
}

function printList(filter) {
  const groups = filter === 'checks' ? [['checks', CHECK_TOOLS]] : filter === 'tools' ? [['tools', ALL_TOOLS]] : [['checks', CHECK_TOOLS], ['tools', UTILITY_TOOLS]];
  for (const [title, tools] of groups) {
    console.log(`${title}:`);
    for (const tool of tools) {
      const aliases = tool.aliases?.length ? ` (${tool.aliases.join(', ')})` : '';
      console.log(`  ${tool.name}${aliases} — ${tool.description}`);
    }
  }
}

function main() {
  const parsed = parseGlobalArgs(process.argv.slice(2));
  if (parsed.error) return fail(parsed.error);
  const { rest, config, workspace } = parsed;
  const [command, ...args] = rest;

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return 0;
  }
  if (command === '--version' || command === 'version') {
    console.log(packageJson.version);
    return 0;
  }
  if (command === 'list') {
    printList(args[0]);
    return 0;
  }

  if (command === 'scan') {
    let loaded;
    try {
      loaded = loadProjectConfig(config, true);
    } catch (error) {
      return fail(error.message, 2);
    }
    const env = { [CONFIG_ENV]: loaded.file };
    if (workspace) env.CONTRACT_SCAN_WORKSPACE = path.resolve(workspace);
    return runNode(path.join(ROOT, 'src', 'pipeline', 'run.mjs'), args, env);
  }

  let checkName = command;
  let checkArgs = args;
  if (command === 'check') {
    checkName = args[0];
    checkArgs = args.slice(1);
    if (!checkName) {
      printList('checks');
      return fail('Missing check name. Use "aicontract check <name>".', 2);
    }
  }

  const tool = findTool(checkName);
  if (!tool) return fail(`Unknown command or check: ${checkName}\nUse "aicontract --help".`, 2);

  // Validate an explicitly supplied config for standalone tools, and pass it through
  // for future adapters. The bundled tools also accept their own CLI options.
  let loadedProject;
  try {
    loadedProject = loadProjectConfig(config, false);
  } catch (error) {
    return fail(error.message, 2);
  }
  const configEnv = loadedProject ? { [CONFIG_ENV]: loadedProject.file } : {};
  const toolArgs = injectProjectArgs(tool.name, checkArgs, loadedProject);
  return runNode(path.join(ROOT, 'src', 'tools', tool.file), toolArgs, configEnv);
}

process.exitCode = main();
