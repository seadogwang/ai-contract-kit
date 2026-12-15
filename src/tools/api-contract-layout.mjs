import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadProfile } from "./config.mjs";

const FLAGS = new Set(["json", "update", "ci", "write"]);
const VALUE_OPTIONS = new Set([
  "api-dir",
  "docs-dir",
  "contract-dir",
  "surface",
  "fields",
  "reference",
  "external",
  "errors",
  "lock",
  "coverage",
  "prefix",
  "anchor-repo",
  "anchor-branch",
  "error-code-pattern",
  "error-appendix",
  "tools-repo",
  "base",
  "report",
  "docs-sha",
  "tools-sha",
]);
const REPEATABLE = new Map([
  ["contract-path", "contractPaths"],
  ["tools-path", "toolsPaths"],
]);

export function parseOptions(argv) {
  const options = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) {
      options._.push(argument);
      continue;
    }
    const equal = argument.indexOf("=");
    const name = argument.slice(2, equal < 0 ? undefined : equal);
    if (FLAGS.has(name)) {
      if (equal >= 0) throw new Error(`--${name} 不接受值`);
      options[name] = true;
      continue;
    }
    if (!VALUE_OPTIONS.has(name) && !REPEATABLE.has(name)) throw new Error(`未知参数：--${name}`);
    const value = equal >= 0 ? argument.slice(equal + 1) : argv[++index];
    if (value === undefined || value === null || (value === "" && name !== "prefix") || value.startsWith("--")) {
      throw new Error(`--${name} 缺少值`);
    }
    if (REPEATABLE.has(name)) {
      const key = REPEATABLE.get(name);
      if (!Array.isArray(options[key])) options[key] = [];
      options[key].push(value);
      continue;
    }
    options[name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
  }
  return options;
}

/**
 * Resolve API paths from explicit options first, then an optional project
 * profile. There are no repository- or organization-specific fallbacks.
 */
export function resolveLayout(options = {}) {
  const loaded = loadProfile();
  const api = loaded?.config?.checks?.api ?? {};
  const baseDir = loaded?.baseDir;

  const optionPath = (value) => (value === undefined || value === "" ? undefined : resolve(value));
  const profilePath = (value) => {
    if (value === undefined || value === null || value === "") return undefined;
    return resolve(baseDir ?? process.cwd(), String(value));
  };
  const filePath = (optionName, profileKey, directory, defaultName) => {
    if (options[optionName] !== undefined) return resolve(options[optionName]);
    if (api[profileKey] !== undefined) return profilePath(api[profileKey]);
    return directory ? resolve(directory, defaultName) : undefined;
  };
  const list = (optionName, profileKey) => {
    if (Array.isArray(options[optionName])) return options[optionName].map((value) => resolve(value));
    if (Array.isArray(api[profileKey])) return api[profileKey].map((value) => resolve(baseDir ?? process.cwd(), String(value)));
    if (typeof api[profileKey] === "string" && api[profileKey]) return [profilePath(api[profileKey])];
    return [];
  };
  const pathList = (optionName, profileKey) => {
    const values = Array.isArray(options[optionName])
      ? options[optionName]
      : Array.isArray(api[profileKey])
        ? api[profileKey]
        : typeof api[profileKey] === "string" && api[profileKey]
          ? [api[profileKey]]
          : [];
    return values.map((value) => String(value).replace(/\\/g, "/"));
  };

  const apiDir = optionPath(options.apiDir) ?? profilePath(api.apiDir);
  const docsDir = optionPath(options.docsDir) ?? profilePath(api.docsDir);
  const contractDir = optionPath(options.contractDir) ?? profilePath(api.contractDir);

  const anchor = api.anchor ?? {};
  return {
    apiDir,
    docsDir,
    contractDir,
    surface: filePath("surface", "surface", contractDir, "api-surface.json"),
    fields: filePath("fields", "fields", contractDir, "api-fields.json"),
    reference: filePath("reference", "reference", docsDir, "api-reference.md"),
    external: filePath("external", "external", docsDir, "api-reference-external.md"),
    errors: filePath("errors", "errors", docsDir, "reference/error-codes.md"),
    lock: filePath("lock", "lock", docsDir, "api-contract-lock.json"),
    coverage: filePath("coverage", "coverage", docsDir, "api-contract-coverage.json"),
    prefix: options.prefix ?? api.prefix,
    anchor: {
      repo: options.anchorRepo ?? anchor.repo ?? api.anchorRepo,
      branch: options.anchorBranch ?? anchor.branch ?? api.anchorBranch,
      pattern: anchor.pattern,
    },
    contractPaths: pathList("contractPaths", "contractPaths"),
    toolsRepo: optionPath(options.toolsRepo) ?? profilePath(api.toolsRepo),
    toolsPaths: pathList("toolsPaths", "toolsPaths"),
    errorCodePattern: options.errorCodePattern ?? api.errorCodePattern,
    errorAppendix: options.errorAppendix ?? api.errorAppendix ?? "附录 A",
    fieldsGenerator: api.fieldsGenerator,
    baseRef: api.baseRef,
    docsPaths: list("docsPaths", "docsPaths"),
  };
}

export function readText(path, label) {
  if (!path) throw new Error(`缺少${label}路径配置`);
  if (!existsSync(path)) throw new Error(`缺少${label}：${path}`);
  return readFileSync(path, "utf8");
}

export function readJson(path, label) {
  return JSON.parse(readText(path, label));
}

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function git(repo, args, allowFailure = false) {
  try {
    return {
      ok: true,
      output: execFileSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    };
  } catch (error) {
    if (allowFailure) return { ok: false, output: "" };
    const detail = (error.stderr || error.stdout || error.message || "").toString().trim();
    throw new Error(`git ${args.join(" ")} 失败：${detail}`);
  }
}

export function isFullSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

export function invokedDirectly(metaUrl) {
  try {
    return Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === pathToFileURL(fileURLToPath(metaUrl)).href;
  } catch {
    return false;
  }
}
