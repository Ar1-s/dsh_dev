import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Script } from "node:vm";

import { isPlainObject, validateVendorRef } from "./lock.mjs";
import {
  checkPythonRequirements,
  readPythonRequirements,
} from "./python-deps.mjs";
import { satisfies } from "./semver.mjs";
import { extractTgz } from "./tar.mjs";

export const RUNTIME_NODE_VERSION = "24.21.0";
export const INTERNAL_ONLY = true;
const DSH_FLOOR = "0.2.2-rc.5";
const NODE_FLOOR = "22.0.0";

const BUILTINS = new Map([
  [
    "@deepseek-ai/dsh-base",
    {
      license: "MIT",
      engines: { dsh: ">=0.2.2-rc.5", node: ">=22" },
    },
  ],
  [
    "@deepseek-ai/dsh-web-app",
    {
      license: "MIT",
      engines: { dsh: ">=0.2.2-rc.5", node: ">=22" },
    },
  ],
]);

const ALLOWED_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "MPL-2.0",
  "Python-2.0",
]);

export function analyzeLicense(value, internalOnly) {
  if (typeof value !== "string" || value.trim() === "") {
    return { error: 'missing license (package.json "license")' };
  }
  const license = value.trim();
  if (license === "UNLICENSED") {
    if (!internalOnly) {
      return { error: "UNLICENSED requires internalOnly" };
    }
    return { warning: "license is UNLICENSED; release is internal-only" };
  }
  const tokens = license
    .replace(/[()]/g, " ")
    .split(/\s+/)
    .filter((token) => token && !/^(AND|OR|WITH)$/i.test(token));
  const copyleft = tokens.find((token) =>
    /^(A?GPL|LGPL|AGPL|SSPL|EUPL)/i.test(token),
  );
  if (copyleft) {
    return { error: "copyleft license not allowed: " + copyleft };
  }
  const unknown = tokens.filter((token) => !ALLOWED_LICENSES.has(token));
  if (unknown.length > 0) {
    return { error: "license not in allowlist: " + unknown.join(", ") };
  }
  return {};
}

export function analyzeEngines(pkg, baseVersion) {
  const errors = [];
  if (!isPlainObject(pkg.engines)) {
    return { errors: ['missing engines (package.json "engines")'] };
  }
  const engines = { ...pkg.engines };
  for (const key of ["dsh", "node"]) {
    const value = engines[key];
    if (typeof value !== "string" || value.trim() === "") {
      errors.push("missing engines." + key);
      delete engines[key];
    }
  }
  const targets = [
    ["dsh", baseVersion, DSH_FLOOR, "0.2.2-rc.4"],
    ["node", RUNTIME_NODE_VERSION, NODE_FLOOR, "21.9.9"],
  ];
  for (const [key, version, floor, belowFloor] of targets) {
    if (typeof engines[key] !== "string") continue;
    try {
      if (!satisfies(version, engines[key])) {
        errors.push(
          'engines.' +
            key +
            " " +
            JSON.stringify(engines[key]) +
            " does not accept " +
            version,
        );
      } else if (satisfies(belowFloor, engines[key])) {
        errors.push(
          "engines." +
            key +
            " " +
            JSON.stringify(engines[key]) +
            " accepts versions below required floor " +
            floor,
        );
      }
    } catch (error) {
      errors.push(
        "engines." + key + " is not a supported range: " + error.message,
      );
    }
  }
  return { errors, engines };
}

function exportTarget(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = exportTarget(item);
      if (found !== null) return found;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const key of ["default", "import", "require", "node", "browser"]) {
      if (typeof value[key] === "string") return value[key];
    }
  }
  return null;
}

function normalizeClientPath(target) {
  if (typeof target !== "string" || !target.startsWith("./")) {
    return { error: 'client bundle path must start with "./"' };
  }
  const path = target.slice(2);
  const problem = pathEscapeProblem(path);
  if (problem) return { error: "client bundle path " + problem };
  return { path };
}

function analyzeClient(pkg, entries) {
  const declared = pkg.dsh && pkg.dsh.client;
  const exported = pkg.exports && pkg.exports["./client"];
  const target = exportTarget(exported);
  const hasClientFile = entries.has("client.js");
  const hasClient =
    declared !== undefined || target !== null || hasClientFile;
  if (!hasClient) return { client: null, errors: [] };

  const errors = [];
  if (!isPlainObject(declared) || declared.platform !== "web") {
    errors.push('client bundle requires dsh.client.platform = "web"');
  }
  const resolved = normalizeClientPath(target || "./client.js");
  if (resolved.error) {
    errors.push(resolved.error);
    return { client: null, errors };
  }
  if (!entries.has(resolved.path)) {
    errors.push("client bundle not found in archive: " + resolved.path);
    return { client: null, errors };
  }
  try {
    new Script(entries.get(resolved.path).toString("utf8"), {
      filename: resolved.path,
    });
  } catch (error) {
    errors.push(
      "client bundle is not a parseable classic script: " +
        String(error.message).split("\n")[0],
    );
  }
  return {
    client: { path: resolved.path, platform: "web" },
    errors,
  };
}

function pathEscapeProblem(value) {
  if (typeof value !== "string") return "must be a string";
  const normalized = value.replaceAll("\\", "/");
  if (/^[A-Za-z]:/.test(normalized)) return "must not contain a drive letter";
  if (normalized.startsWith("/") || normalized.startsWith("//")) {
    return "must be relative";
  }
  if (normalized.split("/").some((part) => part === "..")) {
    return "must not contain ..";
  }
  return null;
}

function checkPathValue(value, label, errors) {
  const problem = pathEscapeProblem(value);
  if (problem) errors.push(label + " " + problem);
}

function analyzePaths(pkg) {
  const errors = [];

  for (const field of ["main", "module", "types", "typings"]) {
    if (pkg[field] === undefined) continue;
    checkPathValue(pkg[field], "package.json " + field, errors);
  }
  if (pkg.browser !== undefined) {
    if (typeof pkg.browser === "string") {
      checkPathValue(pkg.browser, "package.json browser", errors);
    } else if (isPlainObject(pkg.browser)) {
      for (const [name, value] of Object.entries(pkg.browser)) {
        if (typeof value === "string") {
          checkPathValue(value, "package.json browser." + name, errors);
        } else if (value !== false) {
          errors.push(
            "package.json browser." + name + " must be a string or false",
          );
        }
      }
    } else {
      errors.push("package.json browser must be a string or an object");
    }
  }

  if (pkg.bin !== undefined) {
    if (typeof pkg.bin === "string") {
      checkPathValue(pkg.bin, "package.json bin", errors);
    } else if (isPlainObject(pkg.bin)) {
      for (const [name, value] of Object.entries(pkg.bin)) {
        checkPathValue(value, "package.json bin." + name, errors);
      }
    } else {
      errors.push("package.json bin must be a string or an object");
    }
  }

  if (pkg.files !== undefined) {
    if (!Array.isArray(pkg.files)) {
      errors.push("package.json files must be an array");
    } else {
      for (const [index, value] of pkg.files.entries()) {
        if (typeof value !== "string") {
          errors.push("package.json files[" + index + "] must be a string");
          continue;
        }
        checkPathValue(value, "package.json files[" + index + "]", errors);
      }
    }
  }

  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    if (pkg[field] === undefined) continue;
    if (!isPlainObject(pkg[field])) {
      errors.push("package.json " + field + " must be an object");
      continue;
    }
    for (const [name, spec] of Object.entries(pkg[field])) {
      const label = "package.json " + field + "." + name;
      if (typeof spec !== "string" || spec.trim() === "") {
        errors.push(label + " must be a non-empty string");
        continue;
      }
      if (spec.startsWith("link:")) {
        errors.push(label + " uses link: (not allowed)");
        continue;
      }
      if (spec.startsWith("file:")) {
        const target = spec.slice("file:".length);
        if (
          !/^\.\/vendor\/[^/]+\.tgz$/.test(target) ||
          pathEscapeProblem(target)
        ) {
          errors.push(label + " must use file:./vendor/<name>.tgz");
        }
        continue;
      }
      const problem = pathEscapeProblem(spec);
      if (problem) errors.push(label + " " + problem);
    }
  }

  function walkExports(value, label) {
    if (typeof value === "string") {
      const problem = pathEscapeProblem(value);
      if (problem) errors.push(label + " " + problem);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walkExports(item, label + "[" + index + "]"));
      return;
    }
    if (isPlainObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        walkExports(item, label + "." + key);
      }
    }
  }
  if (pkg.exports !== undefined) walkExports(pkg.exports, "package.json exports");
  if (pkg.imports !== undefined) {
    if (isPlainObject(pkg.imports)) {
      walkExports(pkg.imports, "package.json imports");
    } else {
      errors.push("package.json imports must be an object");
    }
  }

  if (pkg.workspaces !== undefined) {
    const list = Array.isArray(pkg.workspaces)
      ? pkg.workspaces
      : isPlainObject(pkg.workspaces) && Array.isArray(pkg.workspaces.packages)
        ? pkg.workspaces.packages
        : null;
    if (list === null) {
      errors.push(
        "package.json workspaces must be an array or an object with a packages array",
      );
    } else {
      list.forEach((value, index) => {
        if (typeof value !== "string") {
          errors.push("package.json workspaces[" + index + "] must be a string");
        } else {
          checkPathValue(
            value,
            "package.json workspaces[" + index + "]",
            errors,
          );
        }
      });
    }
  }

  if (pkg.directories !== undefined) {
    if (!isPlainObject(pkg.directories)) {
      errors.push("package.json directories must be an object");
    } else {
      for (const [name, value] of Object.entries(pkg.directories)) {
        if (typeof value !== "string") {
          errors.push("package.json directories." + name + " must be a string");
        } else {
          checkPathValue(value, "package.json directories." + name, errors);
        }
      }
    }
  }

  const patch = pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch;
  if (typeof patch === "string") {
    checkPathValue(patch, "package.json dsh.bundle.patch", errors);
  } else if (Array.isArray(patch)) {
    patch.forEach((value, index) =>
      checkPathValue(value, "package.json dsh.bundle.patch[" + index + "]", errors),
    );
  } else if (patch !== undefined) {
    errors.push("package.json dsh.bundle.patch must be a string or an array");
  }

  return errors;
}

function parsePackageJson(entries, label) {
  let pkg;
  try {
    const text = entries
      .get("package.json")
      .toString("utf8")
      .replace(/^\uFEFF/, "");
    pkg = JSON.parse(text);
  } catch (error) {
    return { error: label + " package.json is not valid JSON: " + error.message };
  }
  if (!isPlainObject(pkg)) {
    return { error: label + " package.json must be a JSON object" };
  }
  return { pkg };
}

function scanBuiltin(entry, lock) {
  const errors = [];
  const descriptor = BUILTINS.get(entry.name);
  if (!descriptor) {
    errors.push(
      entry.name +
        ": unknown builtin plugin (v1.5 knows @deepseek-ai/dsh-base and @deepseek-ai/dsh-web-app)",
    );
  }
  if (entry.version !== lock.baseVersion) {
    errors.push(
      entry.name +
        ": version " +
        entry.version +
        " does not match baseVersion " +
        lock.baseVersion,
    );
  }
  if (descriptor) {
    try {
      if (!satisfies(lock.baseVersion, descriptor.engines.dsh)) {
        errors.push(
          entry.name +
            ": builtin descriptor does not accept baseVersion " +
            lock.baseVersion,
        );
      }
    } catch (error) {
      errors.push(entry.name + ": " + error.message);
    }
  }
  if (errors.length > 0) return { errors };
  return {
    plugin: {
      name: entry.name,
      version: entry.version,
      source: { type: "builtin", ref: entry.source.ref },
      license: descriptor.license,
      engines: { ...descriptor.engines },
      sizeBytes: 0,
      pythonDeps: [],
      client: "builtin",
      enabled: true,
    },
  };
}

async function scanFile(entry, lock, vendorDir) {
  const errors = [];
  const warnings = [];
  const refError = validateVendorRef(entry.source.ref);
  if (refError) {
    return { errors: [entry.name + ": source.ref " + refError] };
  }

  const relative = entry.source.ref.slice("vendor/".length);
  const archivePath = join(vendorDir, ...relative.split("/"));
  let archive;
  try {
    archive = await readFile(archivePath);
  } catch (error) {
    return {
      errors: [
        entry.name +
          ": vendor archive not found: " +
          entry.source.ref +
          (error.code ? " (" + error.code + ")" : ""),
      ],
    };
  }

  const actualSha = createHash("sha256").update(archive).digest("hex");
  const expectedSha = entry.source.sha256.toLowerCase();
  if (actualSha !== expectedSha) {
    return {
      errors: [
        entry.name +
          ": sha256 mismatch for " +
          entry.source.ref +
          " (lock " +
          expectedSha +
          ", archive " +
          actualSha +
          ")",
      ],
    };
  }

  let entries;
  try {
    entries = extractTgz(archive, entry.source.ref);
  } catch (error) {
    return { errors: [entry.name + ": " + error.message] };
  }

  const parsed = parsePackageJson(entries, entry.source.ref);
  if (parsed.error) return { errors: [entry.name + ": " + parsed.error] };
  const pkg = parsed.pkg;

  if (pkg.name !== entry.name) {
    errors.push(
      entry.name +
        ": package.json name is " +
        JSON.stringify(pkg.name) +
        ", lock says " +
        JSON.stringify(entry.name),
    );
  }
  if (pkg.version !== entry.version) {
    errors.push(
      entry.name +
        ": package.json version is " +
        JSON.stringify(pkg.version) +
        ", lock says " +
        JSON.stringify(entry.version),
    );
  }

  const license = analyzeLicense(pkg.license, INTERNAL_ONLY);
  if (license.error) errors.push(entry.name + ": " + license.error);
  if (license.warning) warnings.push(entry.name + ": " + license.warning);

  const engines = analyzeEngines(pkg, lock.baseVersion);
  for (const error of engines.errors) errors.push(entry.name + ": " + error);

  const client = analyzeClient(pkg, entries);
  for (const error of client.errors) errors.push(entry.name + ": " + error);

  for (const error of analyzePaths(pkg)) {
    errors.push(entry.name + ": " + error);
  }

  const pythonDeps = readPythonRequirements(pkg);
  const python = checkPythonRequirements(pythonDeps);
  for (const error of python.errors) {
    errors.push(entry.name + ": " + error);
  }

  if (errors.length > 0) return { errors, warnings };
  return {
    warnings,
    plugin: {
      name: pkg.name,
      version: pkg.version,
      source: {
        type: "file",
        ref: entry.source.ref,
        sha256: expectedSha,
      },
      license: pkg.license.trim(),
      engines: { dsh: engines.engines.dsh, node: engines.engines.node },
      sizeBytes: archive.length,
      pythonDeps,
      client: client.client,
      enabled: true,
    },
  };
}

export async function scanLock(lock, { vendorDir }) {
  const errors = [];
  const warnings = [];
  const plugins = [];

  if (!lock.plugins.some((entry) => entry.enabled)) {
    errors.push("lock: at least one plugin must be enabled");
  }

  for (const entry of lock.plugins) {
    if (!entry.enabled) {
      plugins.push({
        name: entry.name,
        version: entry.version,
        source: { ...entry.source },
        license: null,
        engines: null,
        sizeBytes: null,
        pythonDeps: [],
        client: null,
        enabled: false,
        skipped: true,
      });
      continue;
    }
    if (entry.source.type === "builtin") {
      const result = scanBuiltin(entry, lock);
      if (result.errors) errors.push(...result.errors);
      else plugins.push(result.plugin);
      continue;
    }
    const result = await scanFile(entry, lock, vendorDir);
    errors.push(...(result.errors || []));
    warnings.push(...(result.warnings || []));
    if (result.plugin) plugins.push(result.plugin);
  }

  return {
    report: {
      schemaVersion: 1,
      baseVersion: lock.baseVersion,
      internalOnly: INTERNAL_ONLY,
      plugins,
    },
    errors,
    warnings,
  };
}
