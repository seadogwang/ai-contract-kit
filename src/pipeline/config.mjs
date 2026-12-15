// Pipeline configuration. Runtime values come from a project config, with the
// CONTRACT_SCAN_* environment variables retained for direct step invocation.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_ENV, loadConfig } from '../config.mjs';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));

function load() {
  if (!process.env[CONFIG_ENV]) return { config: {}, file: null, baseDir: process.cwd() };
  try {
    return loadConfig(process.env[CONFIG_ENV]);
  } catch (error) {
    throw new Error(`Invalid pipeline config: ${error.message}`);
  }
}

const loaded = load();
const { config: project, baseDir } = loaded;
const scan = project.scan || {};

export const PROFILE = project;
export const SCAN_CONFIG = scan;
export const ROLES = project.roles || {};
export const CHECKS_CONFIG = project.checks || {};
export const CONFIG_BASE = baseDir || process.cwd();

// The workspace is the directory containing the sibling repositories.
export const WORKSPACE = (
  process.env.CONTRACT_SCAN_WORKSPACE || scan.workspace || project.workspace || path.resolve(ROOT, '..', '..')
).replace(/\\/g, '/');
export const SNAPSHOT_DIR = process.env.CONTRACT_SCAN_SNAPSHOTS || scan.snapshotDir || path.join(ROOT, 'snapshots');
export const OUT_DIR = process.env.CONTRACT_SCAN_OUT || scan.outDir || path.join(ROOT, 'out');

export const REPOS = scan.repos || {};
export const JAVA_REPOS = Object.keys(REPOS).filter((name) => REPOS[name].kind === 'java');
export const FRONT_REPOS = Object.keys(REPOS).filter((name) => REPOS[name].kind === 'front');
export const REF = process.env.CONTRACT_SCAN_REF || scan.ref || 'origin/master';

// Directories always skipped while walking a snapshot.
export const SKIP_DIRS = scan.skipDirs || [
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  '.idea',
  '.gradle',
  'coverage',
];

// Resolve a profile-supplied path relative to the project config file.
export function resolveProfilePath(value, fallback = null) {
  if (!value) return fallback;
  return path.isAbsolute(value) ? value : path.resolve(CONFIG_BASE, value);
}

export function roleRepo(role) {
  return ROLES[role] || null;
}

export function findRepoByKind(kind) {
  return Object.keys(REPOS).find((name) => REPOS[name].kind === kind) || null;
}
