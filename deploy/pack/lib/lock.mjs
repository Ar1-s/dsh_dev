import { readFile } from "node:fs/promises";

import { ScanError } from "./errors.mjs";
import { parseVersion } from "./semver.mjs";

export function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

export function validateVendorRef(ref) {
  if (typeof ref !== "string" || ref === "") return "must be a non-empty string";
  if (ref.includes("\\")) return "must use forward slashes";
  if (/^[A-Za-z]:/.test(ref)) return "must not contain a drive letter";
  if (ref.startsWith("/") || ref.startsWith("//")) return "must be relative";
  if (!ref.startsWith("vendor/")) return "must stay under vendor/";
  if (ref.includes("?") || ref.includes("#")) {
    return "must not contain a query or fragment";
  }
  if (!ref.endsWith(".tgz")) return "must end with .tgz";
  const segments = ref.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "must not contain empty, . or .. segments";
  }
  return null;
}

function pluginLabel(index, plugin) {
  const name =
    isPlainObject(plugin) && typeof plugin.name === "string" && plugin.name
      ? ' "' + plugin.name + '"'
      : "";
  return "lock: plugins[" + index + "]" + name;
}

export async function loadLock(lockPath) {
  let source;
  try {
    source = await readFile(lockPath, "utf8");
  } catch (error) {
    throw new ScanError([
      "lock: cannot read " + lockPath + ": " + (error.code || error.message),
    ]);
  }

  let data;
  try {
    data = JSON.parse(source);
  } catch (error) {
    throw new ScanError(["lock: invalid JSON: " + error.message]);
  }
  if (!isPlainObject(data)) {
    throw new ScanError(["lock: root must be a JSON object"]);
  }

  const errors = [];
  if (data.schemaVersion !== 1) {
    errors.push("lock: schemaVersion must be 1");
  }

  let baseVersionText = null;
  if (typeof data.baseVersion !== "string") {
    errors.push("lock: baseVersion must be a string");
  } else {
    try {
      parseVersion(data.baseVersion);
      baseVersionText = data.baseVersion.trim();
      data.baseVersion = baseVersionText;
    } catch (error) {
      errors.push("lock: baseVersion: " + error.message);
    }
  }

  if (!Array.isArray(data.plugins)) {
    errors.push("lock: plugins must be an array");
  } else if (data.plugins.length === 0) {
    errors.push("lock: plugins must contain at least one plugin");
  }

  const names = new Set();
  if (Array.isArray(data.plugins)) {
    data.plugins.forEach((plugin, index) => {
      const where = pluginLabel(index, plugin);
      if (!isPlainObject(plugin)) {
        errors.push(where + ": must be an object");
        return;
      }

      if (typeof plugin.name !== "string" || plugin.name.trim() === "") {
        errors.push(where + ": name must be a non-empty string");
      } else if (names.has(plugin.name)) {
        errors.push(where + ': duplicate plugin name "' + plugin.name + '"');
      } else {
        names.add(plugin.name);
      }

      let pluginVersionText = null;
      if (typeof plugin.version !== "string") {
        errors.push(where + ": version must be a string");
      } else {
        try {
          pluginVersionText = parseVersion(plugin.version).raw;
          plugin.version = pluginVersionText;
        } catch (error) {
          errors.push(where + ": version: " + error.message);
        }
      }

      if (typeof plugin.enabled !== "boolean") {
        errors.push(where + ": enabled must be a boolean");
      }

      if (!isPlainObject(plugin.source)) {
        errors.push(where + ": source must be an object");
        return;
      }

      const source = plugin.source;
      if (source.type !== "builtin" && source.type !== "file") {
        errors.push(
          where +
            ": unknown source.type " +
            JSON.stringify(source.type) +
            ' (allowed: "builtin", "file")',
        );
        return;
      }

      if (typeof source.ref !== "string" || source.ref === "") {
        errors.push(where + ": source.ref must be a non-empty string");
      }

      if (source.type === "builtin") {
        if (baseVersionText !== null && source.ref !== "desktop:" + baseVersionText) {
          errors.push(
            where +
              ': builtin source.ref must be "desktop:' +
              baseVersionText +
              '" (got ' +
              JSON.stringify(source.ref) +
              ")",
          );
        }
        if (
          baseVersionText !== null &&
          pluginVersionText !== null &&
          pluginVersionText !== baseVersionText
        ) {
          errors.push(
            where +
              ': builtin version must match baseVersion "' +
              baseVersionText +
              '" (got ' +
              JSON.stringify(plugin.version) +
              ")",
          );
        }
        if (Object.hasOwn(source, "sha256")) {
          errors.push(where + ": builtin source must not declare sha256");
        }
      }

      if (source.type === "file") {
        const refError =
          typeof source.ref === "string" ? validateVendorRef(source.ref) : null;
        if (refError) {
          errors.push(where + ": source.ref " + refError);
        }
        if (typeof source.sha256 !== "string") {
          errors.push(where + ": file source must declare sha256");
        } else if (!/^[0-9a-f]{64}$/i.test(source.sha256)) {
          errors.push(where + ": sha256 must be 64 hex characters");
        }
      }
    });
  }

  if (errors.length > 0) throw new ScanError(errors);
  return data;
}
