// Optional project profile for the standalone checks.
//
// The public tools have no organization-specific defaults. A project can opt
// into settings with AICONTRACT_CONFIG, pointing at the same JSON profile that
// the CLI and pipeline use. Relative paths resolve from the profile file.
import path from "node:path";
import { loadConfig } from "../config.mjs";

let cache = new Map();

export function resetProfileCache() {
  cache = new Map();
}

/** @returns {{file: string, baseDir: string, config: object} | null} */
export function loadProfile() {
  const file = process.env.AICONTRACT_CONFIG;
  if (!file) return null;
  if (!cache.has(file)) cache.set(file, loadConfig(file));
  return cache.get(file);
}

export function profileConfig() {
  return loadProfile()?.config ?? null;
}

/** Resolve a profile-relative path. Explicit CLI paths are resolved by callers. */
export function resolveProfilePath(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const loaded = loadProfile();
  if (!loaded) return path.resolve(String(value));
  return path.resolve(loaded.baseDir, String(value));
}

export function profileSection(key) {
  return profileConfig()?.checks?.[key] ?? {};
}
