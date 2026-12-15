// Shared configuration discovery for the CLI and the bundled pipeline.
// A project supplies a JSON file; no machine-specific paths belong in the tool.
import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_ENV = 'AICONTRACT_CONFIG';
export const CONFIG_FILE = 'aicontract.config.json';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function existingFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Find a config from an explicit path, the environment, or the current directory. */
export function findConfigPath(explicit, cwd = process.cwd()) {
  const candidate = explicit || process.env[CONFIG_ENV] || path.join(cwd, CONFIG_FILE);
  const absolute = path.resolve(cwd, candidate);
  if (!existingFile(absolute)) {
    throw new ConfigError(
      explicit
        ? `Config file not found: ${absolute}`
        : `Config file not found: ${absolute}. Pass --config <file> or set ${CONFIG_ENV}.`,
    );
  }
  return absolute;
}

function resolvePath(baseDir, value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return path.resolve(baseDir, String(value));
}

function normalizeRepos(repos, baseDir) {
  if (!repos || typeof repos !== 'object' || Array.isArray(repos)) return {};
  const normalized = {};
  for (const [name, spec] of Object.entries(repos)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new ConfigError(`scan.repos.${name} must be an object`);
    }
    const kind = spec.kind ?? 'java';
    if (!['java', 'front', 'docs', 'umbrella', 'other'].includes(kind)) {
      throw new ConfigError(`scan.repos.${name}.kind must be java, front, docs, umbrella or other`);
    }
    normalized[name] = {
      ...spec,
      kind,
      ...(spec.path ? { path: resolvePath(baseDir, spec.path) } : {}),
    };
  }
  return normalized;
}

/** Load and validate a project config. Relative paths resolve from the config file's directory. */
export function loadConfig(explicitPath, cwd = process.cwd()) {
  const file = findConfigPath(explicitPath, cwd);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new ConfigError(`Config is not valid JSON: ${file} (${error.message})`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(`Config root must be an object: ${file}`);
  }

  const baseDir = path.dirname(file);
  const workspace = resolvePath(baseDir, raw.workspace, process.cwd());
  const scan = { ...(raw.scan || {}) };
  const repos = normalizeRepos(scan.repos ?? raw.repos, baseDir);
  const roles = { ...(raw.roles || {}) };

  // Derive the common roles when the project does not name them explicitly.
  const names = Object.keys(repos);
  roles.umbrella ??= names.find((name) => repos[name].kind === 'umbrella') ?? null;
  roles.backend ??= names.find((name) => repos[name].kind === 'java' && repos[name].migrations) ?? null;
  roles.api ??= names.find((name) => repos[name].kind === 'java' && repos[name].api) ?? null;
  roles.engine ??= names.find((name) => repos[name].kind === 'java' && repos[name].contractModule) ?? null;
  roles.contractRepo ??= roles.engine ?? null;
  roles.contractModule ??= roles.contractRepo ? repos[roles.contractRepo]?.contractModule ?? null : null;
  for (const role of ['umbrella', 'backend', 'api', 'engine', 'contractRepo']) {
    if (roles[role] && !repos[roles[role]]) {
      throw new ConfigError(`roles.${role} references an unknown repository: ${roles[role]}`);
    }
  }

  const checks = { ...(raw.checks || {}) };
  const api = { ...(checks.api || {}) };
  const repoDir = (name) => repos[name]?.path || path.join(workspace, name);
  const apiDir = api.apiDir ? resolvePath(baseDir, api.apiDir) : roles.api ? repoDir(roles.api) : null;
  const docsDir = api.docsDir ? resolvePath(baseDir, api.docsDir) : path.join(workspace, 'docs');
  const contractDir = api.contractDir
    ? resolvePath(baseDir, api.contractDir)
    : apiDir
      ? path.join(apiDir, 'src/test/resources/contracts')
      : null;

  return {
    file,
    baseDir,
    config: {
      ...raw,
      workspace,
      roles,
      checks: {
        ...checks,
        api: { ...api, apiDir, docsDir, contractDir },
      },
      scan: {
        ...scan,
        repos,
        ...(scan.snapshotDir ? { snapshotDir: resolvePath(baseDir, scan.snapshotDir) } : {}),
        ...(scan.outDir ? { outDir: resolvePath(baseDir, scan.outDir) } : {}),
      },
    },
  };
}
