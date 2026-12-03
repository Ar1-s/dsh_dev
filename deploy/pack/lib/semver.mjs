const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(input) {
  if (typeof input !== "string") {
    throw new TypeError("version must be a string");
  }
  const match = VERSION_RE.exec(input.trim());
  if (!match) {
    throw new TypeError("not an exact semver: " + JSON.stringify(input));
  }
  const prerelease = match[4]
    ? match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    raw: input.trim(),
  };
}

function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNumeric = typeof left === "number";
    const rightNumeric = typeof right === "number";
    if (leftNumeric && rightNumeric) {
      if (left !== right) return left < right ? -1 : 1;
      continue;
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

export function compareVersions(left, right) {
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

function upperBound(version, kind) {
  if (kind === "caret") {
    if (version.major > 0) {
      return parseVersion(version.major + 1 + ".0.0");
    }
    if (version.minor > 0) {
      return parseVersion("0." + (version.minor + 1) + ".0");
    }
    return parseVersion("0.0." + (version.patch + 1));
  }
  if (kind === "tilde") {
    return parseVersion(version.major + "." + (version.minor + 1) + ".0");
  }
  throw new Error("unknown upper bound kind: " + kind);
}

function parseRangeVersion(text) {
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const parts = text.split(".").map(Number);
    while (parts.length < 3) parts.push(0);
    return parseVersion(parts.join("."));
  }
  return parseVersion(text);
}

function parseComparator(token) {
  const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
  if (!match) throw new TypeError("invalid range token: " + token);
  const operator = match[1] || "=";
  const version = parseRangeVersion(match[2]);
  if (operator === "^" || operator === "~") {
    return [
      { operator: ">=", version },
      {
        operator: "<",
        version: upperBound(version, operator === "^" ? "caret" : "tilde"),
      },
    ];
  }
  return [{ operator, version }];
}

function parseAlternative(alternative) {
  const rawTokens = alternative.trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) throw new TypeError("empty version range");
  const tokens = [];
  for (let index = 0; index < rawTokens.length; index += 1) {
    const token = rawTokens[index];
    if (/^(>=|<=|>|<|=|\^|~)$/.test(token) && rawTokens[index + 1]) {
      tokens.push(token + rawTokens[index + 1]);
      index += 1;
    } else {
      tokens.push(token);
    }
  }
  const comparators = [];
  for (const token of tokens) comparators.push(...parseComparator(token));
  return comparators;
}

export function parseRange(input) {
  if (typeof input !== "string" || input.trim() === "") {
    throw new TypeError("version range must be a non-empty string");
  }
  return input
    .split("||")
    .map((alternative) => parseAlternative(alternative))
    .filter((comparators) => comparators.length > 0);
}

function satisfiesComparator(version, comparator) {
  const order = compareVersions(version, comparator.version);
  switch (comparator.operator) {
    case "=":
      return order === 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    default:
      throw new Error("unknown comparator: " + comparator.operator);
  }
}

export function satisfies(versionInput, rangeInput) {
  const version =
    typeof versionInput === "string" ? parseVersion(versionInput) : versionInput;
  const alternatives = parseRange(rangeInput);
  return alternatives.some((comparators) =>
    comparators.every((comparator) => satisfiesComparator(version, comparator)),
  );
}
