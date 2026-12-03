#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { matchPackageFiles } from "./lib/plugin-files.mjs";
import { analyzeEngines, analyzeLicense, INTERNAL_ONLY } from "./lib/preflight.mjs";
import { createDeterministicTgz } from "./lib/tgz.mjs";

const PACK_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = join(PACK_DIR, "vendor");
const TSD_MARKER = "%TSD-Header-###%";

const USAGE = [
  "usage:",
  "  node deploy/pack/pack-laser.mjs --repo <path> [--ref <tag>] [--out <dir>]",
  "",
  "Builds the release-grade laser tgz from a git ref and records its manifest.",
  "Files are read from git blobs, never from the worktree, so a local",
  "green-shield (TSD) encryption of .py/.md cannot leak into the tarball.",
  "",
  "  --repo <path>       clone of the private laser plugin repository",
  "  --ref <tag>         git ref to pack (default: v0.2.0)",
  "  --out <dir>         output directory (default: deploy/pack/vendor)",
  "  --name <name>       expected package name (default: @local/dsh-laser-report)",
  "  --version <version> expected package version (default: 0.2.0)",
  "  --base-version <v>  dsh base version used for engines checks (default: 0.2.2-rc.5)",
  "  --json              print the manifest instead of a summary",
].join("\n");

class PackError extends Error {}

function parseArgs(args) {
  const options = {
    repo: null,
    ref: "v0.2.0",
    out: DEFAULT_OUT,
    name: "@local/dsh-laser-report",
    version: "0.2.0",
    baseVersion: "0.2.2-rc.5",
    json: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const key = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
      if (!["repo", "ref", "out", "name", "version", "base-version"].includes(key)) {
        throw new PackError("unknown option: " + arg);
      }
      let value;
      if (equals === -1) {
        value = args[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new PackError(arg + " requires a value");
        }
        index += 1;
      } else {
        value = arg.slice(equals + 1);
      }
      if (value === "") throw new PackError("--" + key + " requires a value");
      const name = key === "base-version" ? "baseVersion" : key;
      options[name] = value;
      continue;
    }
    throw new PackError("unexpected argument: " + arg);
  }
  if (options.help) return options;
  if (!options.repo) throw new PackError("--repo is required");
  return options;
}

function git(repo, args, encoding) {
  return execFileSync("git", ["-C", repo, ...args], {
    maxBuffer: 64 * 1024 * 1024,
    encoding: encoding || "buffer",
  });
}

function listTree(repo, ref) {
  const raw = git(repo, ["ls-tree", "-r", "-z", ref]).toString("utf8");
  const entries = [];
  for (const record of raw.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab < 0) throw new PackError("cannot parse git ls-tree record");
    const meta = record.slice(0, tab).split(" ");
    entries.push({
      mode: meta[0],
      type: meta[1],
      sha: meta[2],
      path: record.slice(tab + 1),
    });
  }
  return entries;
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function tarballBase(name, version) {
  const unscoped = name.startsWith("@") ? name.slice(1).replace("/", "-") : name;
  return unscoped + "-" + version;
}

function invariant(condition, message) {
  if (!condition) throw new PackError(message);
}

function build(options) {
  const repo = resolve(process.cwd(), options.repo);
  const outDir = resolve(process.cwd(), options.out);
  const commit = git(repo, ["rev-parse", "--verify", options.ref + "^{commit}"], "utf8").trim();
  const tagObject = git(repo, ["rev-parse", "--verify", options.ref], "utf8").trim();
  const tree = listTree(repo, commit);
  const blobsByPath = new Map();
  for (const entry of tree) {
    if (entry.type !== "blob") continue;
    blobsByPath.set(entry.path, entry);
  }

  const packageEntry = blobsByPath.get("package.json");
  invariant(packageEntry, "git ref has no package.json");
  const pkgBuffer = git(repo, ["cat-file", "blob", packageEntry.sha]);
  const pkg = JSON.parse(pkgBuffer.toString("utf8"));

  invariant(pkg.name === options.name, "package name is " + JSON.stringify(pkg.name) + ", expected " + JSON.stringify(options.name));
  invariant(pkg.version === options.version, "package version is " + JSON.stringify(pkg.version) + ", expected " + JSON.stringify(options.version));
  invariant(pkg.private === true, "package must stay private");
  const license = analyzeLicense(pkg.license, INTERNAL_ONLY);
  if (license.error) throw new PackError(license.error);
  if (license.warning) console.error("pack-laser: warning: " + license.warning);
  const engines = analyzeEngines(pkg, options.baseVersion);
  if (engines.errors.length > 0) throw new PackError(engines.errors.join("; "));
  invariant(pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === "web", "package dsh.client.platform must be web");
  invariant(Array.isArray(pkg.dsh && pkg.dsh.pythonDeps) && pkg.dsh.pythonDeps.length > 0, "package dsh.pythonDeps is required");
  invariant(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, "package must not declare npm dependencies");
  invariant(Array.isArray(pkg.files) && pkg.files.length > 0, "package files list is required");

  const selected = matchPackageFiles(pkg.files, [...blobsByPath.keys()]);
  const entries = [];
  const fileRecords = [];
  for (const path of selected) {
    const record = blobsByPath.get(path);
    invariant(record, "selected path is not a blob: " + path);
    const data = git(repo, ["cat-file", "blob", record.sha]);
    if (data.includes(TSD_MARKER)) {
      throw new PackError("green-shield ciphertext found in " + path + "; commit the plaintext blob");
    }
    entries.push({ path, data });
    fileRecords.push({ path, size: data.length, sha256: sha256(data) });
  }

  const pythonEntry = entries.find((entry) => entry.path === "python/laser.py");
  invariant(pythonEntry, "python/laser.py is missing from the package files");
  const pythonFirstLine = pythonEntry.data.toString("utf8").split("\n")[0];
  invariant(
    pythonFirstLine.startsWith("# -*- coding: utf-8 -*-"),
    "python/laser.py is not plaintext Python (first line: " + JSON.stringify(pythonFirstLine) + ")",
  );

  const tgz = createDeterministicTgz(entries);
  const base = tarballBase(pkg.name, pkg.version);
  const filename = base + ".tgz";
  const manifestName = base + ".manifest.json";
  const manifest = {
    schemaVersion: 1,
    name: pkg.name,
    version: pkg.version,
    source: {
      type: "file",
      ref: "vendor/" + filename,
      sha256: sha256(tgz),
    },
    sizeBytes: tgz.length,
    license: pkg.license.trim(),
    internalOnly: INTERNAL_ONLY,
    engines: { dsh: engines.engines.dsh, node: engines.engines.node },
    pythonDeps: pkg.dsh.pythonDeps,
    git: {
      ref: options.ref,
      tag: tagObject === commit ? null : tagObject,
      commit,
    },
    files: fileRecords,
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, filename), tgz);
  writeFileSync(join(outDir, manifestName), JSON.stringify(manifest, null, 2) + "\n");
  return { tgzPath: join(outDir, filename), manifestPath: join(outDir, manifestName), manifest };
}

function main(argv) {
  if (argv.length === 0) {
    console.error(USAGE);
    return 2;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof PackError) {
      console.error("pack-laser: " + error.message);
      console.error(USAGE);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const result = build(options);
    if (options.json) {
      console.log(JSON.stringify(result.manifest, null, 2));
    } else {
      console.log("packed " + result.manifest.name + " " + result.manifest.version);
      console.log("  tgz:    " + result.tgzPath);
      console.log("  sha256: " + result.manifest.source.sha256);
      console.log("  size:   " + result.manifest.sizeBytes + " bytes");
      console.log("  files:  " + result.manifest.files.length);
      console.log("  commit: " + result.manifest.git.commit);
      console.log("  manifest: " + result.manifestPath);
    }
    return 0;
  } catch (error) {
    if (error instanceof PackError) {
      console.error("pack-laser: " + error.message);
      return 1;
    }
    throw error;
  }
}

process.exitCode = main(process.argv.slice(2));
