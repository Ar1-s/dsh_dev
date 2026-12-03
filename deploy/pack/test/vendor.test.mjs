import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { extractTgz } from "../lib/tar.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const PACK_DIR = join(REPO_ROOT, "deploy", "pack");
const VENDOR = join(PACK_DIR, "vendor");
const TGZ = join(VENDOR, "local-dsh-laser-report-0.2.0.tgz");
const MANIFEST = join(VENDOR, "local-dsh-laser-report-0.2.0.manifest.json");
const LOCK = join(REPO_ROOT, "release", "plugins.lock.json");
const PACKER = join(PACK_DIR, "pack-laser.mjs");
const CLI = join(PACK_DIR, "cli.mjs");

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("vendored tgz matches its manifest byte for byte", () => {
  const manifest = readJson(MANIFEST);
  const archive = readFileSync(TGZ);
  assert.equal(manifest.source.ref, "vendor/local-dsh-laser-report-0.2.0.tgz");
  assert.equal(manifest.source.sha256, sha256(archive));
  assert.equal(manifest.sizeBytes, archive.length);
  assert.equal(manifest.name, "@local/dsh-laser-report");
  assert.equal(manifest.version, "0.2.0");
  assert.equal(manifest.license, "UNLICENSED");
  assert.equal(manifest.internalOnly, true);
  assert.deepEqual(manifest.engines, { dsh: ">=0.2.2-rc.5", node: ">=22" });
  assert.deepEqual(manifest.pythonDeps, ["openpyxl>=3.1.5", "Pillow>=12.3.0"]);
});

test("vendored tgz has a clean, plaintext, complete file list", () => {
  const manifest = readJson(MANIFEST);
  const entries = extractTgz(readFileSync(TGZ), "local-dsh-laser-report-0.2.0.tgz");
  const expected = manifest.files.map((file) => file.path).sort();
  assert.deepEqual([...entries.keys()].sort(), expected);
  assert.ok(entries.has("package.json"));
  assert.ok(entries.has("python/laser.py"));
  assert.ok(entries.has("client.js"));
  assert.ok(entries.has("cordis.patch.yml"));
  for (const file of manifest.files) {
    const data = entries.get(file.path);
    assert.equal(data.length, file.size, file.path + " size");
    assert.equal(sha256(data), file.sha256, file.path + " sha256");
  }
  for (const [path, data] of entries) {
    assert.ok(!data.includes("%TSD-Header-###%"), path + " must not contain ciphertext");
    assert.ok(!path.split("/").includes("node_modules"), path + " must not contain node_modules");
    assert.ok(!path.split("/").includes("__pycache__"), path + " must not contain __pycache__");
    assert.ok(!path.endsWith(".xlsx"), path + " must not contain generated workbooks");
  }
  const python = entries.get("python/laser.py").toString("utf8");
  assert.ok(python.startsWith("# -*- coding: utf-8 -*-"));
  assert.ok(python.includes("def main("));
});

test("release lock scans cleanly through the real CLI", () => {
  const result = spawnSync(
    process.execPath,
    [CLI, "scan", "--lock", LOCK],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /@local\/dsh-laser-report 0\.2\.0/);
  assert.match(result.stdout, /license=UNLICENSED/);
  assert.match(result.stdout, /engines=dsh:>=0\.2\.2-rc\.5,node:>=22/);
  assert.match(result.stdout, /pythonDeps=openpyxl>=3\.1\.5, Pillow>=12\.3\.0/);
  assert.match(result.stdout, /scan: 3 plugin\(s\) OK/);
  assert.match(result.stderr, /UNLICENSED/);
});

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), "dsh-laser-pack-"));
  const repo = join(root, "plugin");
  mkdirSync(join(repo, "python"), { recursive: true });
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify(
      {
        name: "@local/dsh-laser-report",
        version: "0.2.0",
        private: true,
        license: "UNLICENSED",
        engines: { dsh: ">=0.2.2-rc.5", node: ">=22" },
        type: "module",
        exports: { ".": "./index.js", "./client": "./client.js" },
        files: ["index.js", "client.js", "python/laser.py", "README.md"],
        dsh: {
          client: { platform: "web", immediately: true, inject: [] },
          pythonDeps: ["openpyxl>=3.1.5", "Pillow>=12.3.0"],
        },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(repo, "index.js"), "export const plugin = true;\n");
  writeFileSync(join(repo, "client.js"), "console.log('laser client');\n");
  writeFileSync(join(repo, "README.md"), "# fixture\n");
  writeFileSync(
    join(repo, "python", "laser.py"),
    "# -*- coding: utf-8 -*-\n\ndef main(argv):\n    return 0\n",
  );
  git(repo, ["init", "-q"]);
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "fixture"]);
  git(repo, ["tag", "v0.2.0"]);
  return { root, repo };
}

function packFixture(repo, out) {
  return spawnSync(
    process.execPath,
    [PACKER, "--repo", repo, "--ref", "v0.2.0", "--out", out],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
}

test("packing the same git ref twice is byte-identical", () => {
  const fixture = makeFixtureRepo();
  try {
    const outA = join(fixture.root, "out-a");
    const outB = join(fixture.root, "out-b");
    const first = packFixture(fixture.repo, outA);
    const second = packFixture(fixture.repo, outB);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    const a = readFileSync(join(outA, "local-dsh-laser-report-0.2.0.tgz"));
    const b = readFileSync(join(outB, "local-dsh-laser-report-0.2.0.tgz"));
    assert.deepEqual(a, b);
    assert.equal(sha256(a), sha256(b));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("packer refuses green-shield ciphertext in a tagged blob", () => {
  const fixture = makeFixtureRepo();
  try {
    writeFileSync(
      join(fixture.repo, "python", "laser.py"),
      "%TSD-Header-###%\nname: fake ciphertext\n",
    );
    git(fixture.repo, ["add", "python/laser.py"]);
    git(fixture.repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "ciphertext"]);
    git(fixture.repo, ["tag", "-f", "v0.2.0"]);
    const result = packFixture(fixture.repo, join(fixture.root, "out"));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ciphertext/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("packer rejects an engines range below the release floor", () => {
  const fixture = makeFixtureRepo();
  try {
    const packagePath = join(fixture.repo, "package.json");
    const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
    pkg.engines.node = ">=18";
    writeFileSync(packagePath, JSON.stringify(pkg, null, 2) + "\n");
    git(fixture.repo, ["add", "package.json"]);
    git(fixture.repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "lower engines"]);
    git(fixture.repo, ["tag", "-f", "v0.2.0"]);
    const result = packFixture(fixture.repo, join(fixture.root, "out"));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /engines\.node/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("packer supports --help and --key=value options", () => {
  const help = spawnSync(process.execPath, [PACKER, "--help"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /usage:/);

  const fixture = makeFixtureRepo();
  try {
    const out = join(fixture.root, "out");
    const result = spawnSync(
      process.execPath,
      [PACKER, "--repo=" + fixture.repo, "--ref=v0.2.0", "--out=" + out],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const manifest = readJson(join(out, "local-dsh-laser-report-0.2.0.manifest.json"));
    assert.equal(manifest.internalOnly, true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("official runtime python reads the packaged laser.py and meets the spec floor", (t) => {
  const localAppData = process.env.LOCALAPPDATA || "";
  const python = join(
    localAppData,
    "Programs",
    "DeepSeek Harness",
    "resources",
    "runtime",
    "primary-runtime",
    "dependencies",
    "python",
    "python.exe",
  );
  if (!existsSync(python)) {
    t.skip("official runtime python is not installed on this machine");
    return;
  }
  const temp = mkdtempSync(join(tmpdir(), "dsh-laser-py-"));
  try {
    const entries = extractTgz(readFileSync(TGZ), "local-dsh-laser-report-0.2.0.tgz");
    const script = join(temp, "laser.py");
    writeFileSync(script, entries.get("python/laser.py"));
    const code = [
      "import importlib.util, sys",
      "import openpyxl, PIL",
      "spec = importlib.util.spec_from_file_location('laser', sys.argv[1])",
      "module = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(module)",
      "assert callable(module.main), 'laser.py has no main()'",
      "def tri(s):",
      "    return tuple(int(x) for x in s.split('.')[:3])",
      "assert tri(openpyxl.__version__) >= (3, 1, 5), openpyxl.__version__",
      "assert tri(PIL.__version__) >= (12, 3, 0), PIL.__version__",
      "print('PY OK', openpyxl.__version__, PIL.__version__)",
    ].join("\n");
    const result = spawnSync(python, ["-c", code, script], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PY OK \d+\.\d+\.\d+ \d+\.\d+\.\d+/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("committed vendor artifact is reproducible from the plugin tag when available", (t) => {
  const repo = join(REPO_ROOT, ".cache", "file_analysis");
  if (!existsSync(join(repo, ".git"))) {
    t.skip("plugin clone .cache/file_analysis is not available");
    return;
  }
  const temp = mkdtempSync(join(tmpdir(), "dsh-laser-repack-"));
  try {
    const result = spawnSync(
      process.execPath,
      [PACKER, "--repo", repo, "--ref", "v0.2.0", "--out", temp],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const built = readFileSync(join(temp, "local-dsh-laser-report-0.2.0.tgz"));
    const committed = readFileSync(TGZ);
    assert.equal(sha256(built), sha256(committed));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
