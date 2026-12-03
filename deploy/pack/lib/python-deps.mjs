export const PYTHON_RUNTIME = new Map([
  ["openpyxl", "3.1.5"],
  ["pillow", "12.3.0"],
]);

export function canonicalPythonName(name) {
  return name.toLowerCase().replaceAll("_", "-").replaceAll(".", "-");
}

function parseVersion(text) {
  if (!/^\d+(?:\.\d+){0,3}$/.test(text)) return null;
  const raw = text.split(".").map(Number);
  const parts = [...raw];
  while (parts.length < 4) parts.push(0);
  return { parts, count: raw.length };
}

function compareVersions(left, right) {
  for (let index = 0; index < 4; index += 1) {
    if (left.parts[index] !== right.parts[index]) {
      return left.parts[index] < right.parts[index] ? -1 : 1;
    }
  }
  return 0;
}

function compatibleUpperBound(version) {
  const parts = [...version.parts];
  const index = Math.max(0, version.count - 2);
  parts[index] += 1;
  for (let after = index + 1; after < parts.length; after += 1) {
    parts[after] = 0;
  }
  return parts;
}

const REQUIREMENT_RE =
  /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:(==|>=|<=|>|<|~=|!=)\s*(\d+(?:\.\d+){0,3}))?$/;

export function checkPythonRequirements(value) {
  if (!Array.isArray(value)) {
    return { errors: ["pythonDeps must be an array"] };
  }
  const errors = [];
  for (const requirement of value) {
    if (typeof requirement !== "string" || requirement.trim() === "") {
      errors.push("pythonDeps entries must be non-empty strings");
      continue;
    }
    const match = REQUIREMENT_RE.exec(requirement.trim());
    if (!match) {
      errors.push(
        'pythonDeps entry is not a supported requirement: "' + requirement + '"',
      );
      continue;
    }
    const name = canonicalPythonName(match[1]);
    const operator = match[2];
    const versionText = match[3];
    const installedText = PYTHON_RUNTIME.get(name);
    if (!installedText) {
      errors.push(
        "pythonDeps: " + match[1] + " is not bundled in the runtime",
      );
      continue;
    }
    if (!operator) continue;

    const wanted = parseVersion(versionText);
    const installed = parseVersion(installedText);
    if (!wanted || !installed) {
      errors.push(
        'pythonDeps: cannot compare "' + requirement + '" with runtime ' + installedText,
      );
      continue;
    }
    const order = compareVersions(installed, wanted);
    let ok = false;
    switch (operator) {
      case "==":
        ok = order === 0;
        break;
      case "!=":
        ok = order !== 0;
        break;
      case ">=":
        ok = order >= 0;
        break;
      case ">":
        ok = order > 0;
        break;
      case "<=":
        ok = order <= 0;
        break;
      case "<":
        ok = order < 0;
        break;
      case "~=":
        ok =
          order >= 0 &&
          compareVersions(installed, {
            parts: compatibleUpperBound(wanted),
            count: wanted.count,
          }) < 0;
        break;
      default:
        ok = false;
    }
    if (!ok) {
      errors.push(
        "pythonDeps: " +
          match[1] +
          " " +
          operator +
          " " +
          versionText +
          " is not satisfied by runtime " +
          installedText,
      );
    }
  }
  return { errors };
}

export function readPythonRequirements(pkg) {
  if (pkg.dsh && Object.hasOwn(pkg.dsh, "pythonDeps")) {
    return pkg.dsh.pythonDeps;
  }
  if (Object.hasOwn(pkg, "pythonDeps")) {
    return pkg.pythonDeps;
  }
  return [];
}
