const FORBIDDEN_SEGMENTS = new Set(["node_modules", "__pycache__", ".git"]);
const FORBIDDEN_SUFFIXES = [".xlsx", ".pyc", ".tgz", ".zip"];
const FORBIDDEN_NAMES = new Set([".DS_Store"]);

function assertSafePattern(pattern) {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error("files patterns must be non-empty strings");
  }
  if (pattern.startsWith("/") || /^[A-Za-z]:[\\/]/.test(pattern)) {
    throw new Error(`files pattern must be relative: ${pattern}`);
  }
  if (pattern.split("/").includes("..")) {
    throw new Error(`files pattern must not escape the package: ${pattern}`);
  }
}

function globToRegExp(pattern) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        source += ".*";
        index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

function isForbidden(path) {
  const segments = path.split("/");
  if (segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment))) return true;
  const base = segments[segments.length - 1];
  if (FORBIDDEN_NAMES.has(base)) return true;
  return FORBIDDEN_SUFFIXES.some((suffix) => base.toLowerCase().endsWith(suffix));
}

/**
 * Resolve npm-style "files" patterns against package-relative paths.
 *
 * A pattern without glob characters matches that path or a directory prefix;
 * "*" stays inside one path segment. package.json is always included. Paths
 * that must never ship in a release tarball are rejected.
 */
export function matchPackageFiles(patterns, allPaths) {
  if (!Array.isArray(patterns) || patterns.length === 0) {
    throw new Error("package files list is empty");
  }
  const available = [...allPaths];
  const selected = new Set(["package.json"]);

  for (const pattern of patterns) {
    assertSafePattern(pattern);
    const hasGlob = /[*?]/.test(pattern);
    const matcher = hasGlob ? globToRegExp(pattern) : null;
    let matched = 0;
    for (const path of available) {
      const hit = matcher
        ? matcher.test(path)
        : path === pattern || path.startsWith(`${pattern}/`);
      if (hit) {
        selected.add(path);
        matched += 1;
      }
    }
    if (matched === 0) {
      throw new Error(`files pattern "${pattern}" matched no files`);
    }
  }

  for (const path of selected) {
    if (isForbidden(path)) {
      throw new Error(`forbidden release artifact selected: ${path}`);
    }
  }

  return [...selected].sort();
}
