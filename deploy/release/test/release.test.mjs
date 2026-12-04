import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  addTgz,
  cleanup,
  createProject,
  laserPackage,
  validLock,
  writeLock,
} from "../../pack/test/helpers/fixture.mjs";
import { digestProfile, readJson, SECRET } from "../../wrapper/test/helpers.mjs";
import { buildWrapper, findCsc } from "../../wrapper/build.mjs";
import { buildRelease } from "../lib/bundle.mjs";
import {
  scanRelease,
  sha256File,
  walkReleaseFiles,
} from "../lib/leak.mjs";
import {
  NOTICE_FILE,
  README_FILE,
  SUMS_FILE,
  VERSION_FILE,
  WRAPPER_FILE,
} from "../lib/docs.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RELEASE_ROOT = resolve(HERE, "..");
const RELEASE_CLI = join(RELEASE_ROOT, "cli.mjs");
const OFFICIAL_NAME = "deepseek-harness-0.2.2-rc.5-win-x64.exe";
const TGZ_NAME = "local-dsh-laser-report-0.2.0.tgz";
const SUPPORT_SCRIPTS = ["check-install.ps1", "restore-profile.ps1"];
const POWERSHELL = join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

const supported = process.platform === "win32";
const skip = supported
  ? false
  : "release bundle e2e requires Windows with .NET Framework 4.8 csc.exe";

function posix(path) {
  return path.split(sep).join("/");
}

function runReleaseCli(project, args) {
  return spawnSync(process.execPath, [RELEASE_CLI, ...args], {
    cwd: project.root,
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env },
  });
}

function compile(csc, target, out, source, references = []) {
  const args = ["/nologo", "/target:" + target, "/platform:x64", "/out:" + out];
  for (const reference of references) args.push("/r:" + reference);
  args.push(source);
  const result = spawnSync(csc, args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      "fixture 编译失败 " + source + ":\n" + (result.stdout || "") + (result.stderr || ""),
    );
  }
}

async function createFixture() {
  const project = await createProject();
  const laser = await addTgz(project, TGZ_NAME, laserPackage());
  const lock = validLock(laser);
  const lockPath = await writeLock(project, lock, "release-lock.json");
  const csc = findCsc();

  const wrapperExe = join(project.root, "wrapper-test.exe");
  await buildWrapper({ out: wrapperExe, testBuild: true, csc });

  const officialDir = join(project.root, "official-src");
  await mkdir(officialDir, { recursive: true });
  const officialInstaller = join(officialDir, OFFICIAL_NAME);
  compile(csc, "winexe", officialInstaller, join(RELEASE_ROOT, "..", "wrapper", "test", "fixtures", "TestDouble.cs"), [
    "System.dll",
    "System.Core.dll",
  ]);
  const fakePython = join(project.root, "python.exe");
  compile(csc, "exe", fakePython, join(HERE, "fixtures", "FakePython.cs"));

  const installer = {
    file: "official/" + OFFICIAL_NAME,
    size: (await stat(officialInstaller)).size,
    sha256: await sha256File(officialInstaller),
    signer: "CN=DSH Test Stand-in",
    notAfter: "2099-01-01T00:00:00Z",
  };

  const metadataPath = join(project.root, "installer-metadata.json");
  await writeFile(metadataPath, JSON.stringify(installer, null, 2) + "\n");

  const common = [
    "--official",
    officialInstaller,
    "--installer-metadata",
    metadataPath,
    "--lock",
    lockPath,
    "--vendor",
    project.vendor,
    "--wrapper",
    wrapperExe,
    "--company",
    "测试公司",
    "--test-mode",
    "--offline",
  ];
  const first = join(project.root, "release", "DSH-v1.5");
  const second = join(project.root, "release-2", "DSH-v1.5");
  const firstRun = runReleaseCli(project, ["build", "--out", first, ...common]);
  assert.equal(firstRun.status, 0, firstRun.stderr || firstRun.stdout);
  const secondRun = runReleaseCli(project, ["build", "--out", second, ...common]);
  assert.equal(secondRun.status, 0, secondRun.stderr || secondRun.stdout);

  return {
    project,
    lock,
    lockPath,
    csc,
    wrapperExe,
    officialInstaller,
    installer,
    fakePython,
    first,
    second,
  };
}

async function fileMap(root) {
  const map = new Map();
  for (const file of await walkReleaseFiles(root)) {
    map.set(posix(relative(root, file)), await sha256File(file));
  }
  return map;
}

async function snapshot(root) {
  const map = new Map();
  for (const file of await walkReleaseFiles(root)) {
    const info = await stat(file);
    map.set(posix(relative(root, file)), {
      sha256: await sha256File(file),
      mtimeMs: info.mtimeMs,
    });
  }
  return map;
}

function runPowerShell(script, args = [], env = {}) {
  return spawnSync(
    POWERSHELL,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args],
    { encoding: "utf8", timeout: 120000, env: { ...process.env, ...env } },
  );
}

function outputOf(result) {
  return (result.stdout || "") + (result.stderr || "");
}

const fixture = supported ? await createFixture() : null;

test.after(async () => {
  if (fixture) await cleanup(fixture.project);
});

function releaseTest(name, fn) {
  test(name, { skip }, fn);
}

releaseTest("release directory has the complete layout, metadata and documents", async () => {
  const top = (await readdir(fixture.first, { withFileTypes: true }))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(top, [
    NOTICE_FILE,
    README_FILE,
    SUMS_FILE,
    VERSION_FILE,
    WRAPPER_FILE,
    "check-install.ps1",
    "official",
    "payload",
    "restore-profile.ps1",
  ].sort());

  assert.equal(existsSync(join(fixture.first, "official", OFFICIAL_NAME)), true);
  assert.equal(existsSync(join(fixture.first, "payload", "install-manifest.json")), true);
  assert.equal(existsSync(join(fixture.first, "payload", "plugins.lock.json")), true);

  const manifest = await readJson(join(fixture.first, "payload", "install-manifest.json"));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.release, "1.5.0");
  assert.equal(manifest.baseVersion, "0.2.2-rc.5");
  assert.equal(manifest.internalOnly, true);
  assert.deepEqual(manifest.installer, fixture.installer);

  const version = await readJson(join(fixture.first, VERSION_FILE));
  assert.equal(version.schemaVersion, 1);
  assert.equal(version.release, "1.5.0");
  assert.equal(version.baseVersion, "0.2.2-rc.5");
  assert.equal(version.profileDigest, manifest.profileDigest);
  assert.deepEqual(version.installer, {
    file: fixture.installer.file,
    size: fixture.installer.size,
    sha256: fixture.installer.sha256,
  });
  assert.equal(version.wrapper.file, WRAPPER_FILE);
  assert.equal(version.wrapper.sha256, await sha256File(join(fixture.first, WRAPPER_FILE)));

  const files = await walkReleaseFiles(fixture.first);
  const sums = await readFile(join(fixture.first, SUMS_FILE), "utf8");
  assert.equal(sums.endsWith("\n"), true);
  const lines = sums.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, files.length - 1);
  assert.equal(lines.some((line) => line.includes("\\")), false);
  assert.equal(lines.some((line) => line.includes(SUMS_FILE)), false);
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    assert.ok(match, "sum line should be well formed: " + line);
    assert.equal(await sha256File(join(fixture.first, ...match[2].split("/"))), match[1]);
  }

  const notice = await readFile(join(fixture.first, NOTICE_FILE), "utf8");
  assert.match(notice, /Copyright \(c\) 2026 DeepSeek/);
  for (const required of [
    "MIT",
    "Electron",
    "Chromium",
    "Node.js",
    "pnpm",
    "Python",
    "LibreOffice",
    "MPL-2.0",
    "Anthropic",
    "openpyxl",
    "Pillow",
    "@local/dsh-laser-report",
    "UNLICENSED",
    "不是 DeepSeek 官方发行",
    fixture.installer.sha256.toLowerCase(),
  ]) {
    assert.ok(notice.includes(required), "NOTICE should mention " + required);
  }

  const readme = await readFile(join(fixture.first, README_FILE), "utf8");
  for (const required of [
    WRAPPER_FILE,
    "official/",
    "payload/",
    "NOTICE.txt",
    "sha256sums.txt",
    "安装",
    "卸载",
    "手动升级",
    "%LOCALAPPDATA%\\DSH-v1.5\\logs",
    "%LOCALAPPDATA%\\DSH-v1.5\\backup",
    ".dsh",
    "check-install.ps1",
    "restore-profile.ps1",
    "不是 DeepSeek 官方发行",
  ]) {
    assert.ok(readme.includes(required), "README should mention " + required);
  }

  for (const script of SUPPORT_SCRIPTS) {
    const bytes = await readFile(join(fixture.first, script));
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], script + " must be UTF-8 BOM");
    assert.equal(bytes.includes(Buffer.from("$home")), false, script + " must not use $home");
  }

  const help = runReleaseCli(fixture.project, ["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage:/);
  const incomplete = runReleaseCli(fixture.project, ["build"]);
  assert.equal(incomplete.status, 2);
  assert.match(outputOf(incomplete), /--official is required/);

  const buildOnlyInVerify = runReleaseCli(fixture.project, [
    "verify",
    "--dir",
    fixture.first,
    "--official",
    "x",
  ]);
  assert.equal(buildOnlyInVerify.status, 2);
  assert.match(outputOf(buildOnlyInVerify), /verify: --official is not valid for verify/);

  const verifyOnlyInBuild = runReleaseCli(fixture.project, [
    "build",
    "--dir",
    fixture.first,
  ]);
  assert.equal(verifyOnlyInBuild.status, 2);
  assert.match(outputOf(verifyOnlyInBuild), /build: --dir is not valid for build/);
});

releaseTest("two builds of the same inputs are byte-identical", async () => {
  assert.deepEqual(await fileMap(fixture.first), await fileMap(fixture.second));
  assert.equal(
    await readFile(join(fixture.first, SUMS_FILE), "utf8"),
    await readFile(join(fixture.second, SUMS_FILE), "utf8"),
  );
  for (const root of [fixture.first, fixture.second]) {
    for (const file of await walkReleaseFiles(root)) {
      assert.equal((await stat(file)).mtimeMs, 0, "deterministic mtime: " + file);
    }
  }
});

releaseTest("wrapper build is deterministic for the same output name", async () => {
  // csc derives the assembly name from the output file name, so repeat builds
  // must use the same basename; the release always builds WRAPPER_FILE.
  const first = join(fixture.project.root, "wrapper-deterministic-a", WRAPPER_FILE);
  const second = join(fixture.project.root, "wrapper-deterministic-b", WRAPPER_FILE);
  await buildWrapper({ out: first, testBuild: true, csc: fixture.csc });
  await buildWrapper({ out: second, testBuild: true, csc: fixture.csc });
  assert.equal(await sha256File(first), await sha256File(second));
});

releaseTest("release leak scan rejects secrets, machine paths and user data", async () => {
  const clean = join(fixture.project.root, "leak-clean", "DSH-v1.5");
  await cp(fixture.first, clean, { recursive: true });
  await scanRelease(clean, { officialInstaller: fixture.installer.file });

  await writeFile(join(clean, "leaked.txt"), "token sk-" + "a".repeat(32) + "\n");
  await assert.rejects(
    () => scanRelease(clean, { officialInstaller: fixture.installer.file }),
    /OpenAI-style token/,
  );
  await rm(join(clean, "leaked.txt"));

  await writeFile(join(clean, "machine.txt"), "built in D:\\dsh_dev by s0364\n");
  await assert.rejects(
    () => scanRelease(clean, { officialInstaller: fixture.installer.file }),
    /build-machine/,
  );
  await rm(join(clean, "machine.txt"));

  await mkdir(join(clean, "credentials"), { recursive: true });
  await writeFile(join(clean, "credentials", "key.txt"), "do not ship\n");
  await assert.rejects(
    () => scanRelease(clean, { officialInstaller: fixture.installer.file }),
    /forbidden release path/,
  );
  await rm(join(clean, "credentials"), { recursive: true, force: true });

  await writeFile(join(clean, "encrypted.yml"), "%TSD-Header-###%\n");
  await assert.rejects(
    () => scanRelease(clean, { officialInstaller: fixture.installer.file }),
    /transparently encrypted/,
  );
  await rm(join(clean, "encrypted.yml"));
});

releaseTest("verify command accepts a complete bundle and rejects tampering", async () => {
  const metadata = join(fixture.project.root, "installer-metadata.json");
  const args = [
    "verify",
    "--dir",
    fixture.first,
    "--installer-metadata",
    metadata,
    "--test-mode",
  ];
  const ok = runReleaseCli(fixture.project, args);
  assert.equal(ok.status, 0, outputOf(ok));
  assert.match(ok.stdout, /verify: OK/);

  const copyRoot = join(fixture.project.root, "verify-copy");
  const copy = join(copyRoot, "DSH-v1.5");
  await mkdir(copyRoot, { recursive: true });
  await cp(fixture.first, copy, { recursive: true });

  await writeFile(join(copy, NOTICE_FILE), "tampered\n");
  const tampered = runReleaseCli(fixture.project, [
    "verify",
    "--dir",
    copy,
    "--installer-metadata",
    metadata,
    "--test-mode",
  ]);
  assert.equal(tampered.status, 1);
  assert.match(outputOf(tampered), /hash mismatch/);

  await cp(join(fixture.first, NOTICE_FILE), join(copy, NOTICE_FILE));
  await writeFile(join(copy, "payload", "profile", "cordis.patch.yml"), "%TSD-Header-###%\n");
  const encrypted = runReleaseCli(fixture.project, [
    "verify",
    "--dir",
    copy,
    "--installer-metadata",
    metadata,
    "--test-mode",
  ]);
  assert.equal(encrypted.status, 1);
  assert.match(outputOf(encrypted), /transparently encrypted/);
});

releaseTest("buildRelease refuses installer metadata that does not match the file", async () => {
  const out = join(fixture.project.root, "rejected", "DSH-v1.5");
  await assert.rejects(
    () =>
      buildRelease({
        lock: fixture.lock,
        vendorDir: fixture.project.vendor,
        outDir: out,
        officialInstaller: fixture.officialInstaller,
        installer: { ...fixture.installer, sha256: "0".repeat(64) },
        wrapperExe: fixture.wrapperExe,
        cwd: fixture.project.root,
        testMode: true,
      }),
    /SHA-256 mismatch/,
  );
  assert.equal(existsSync(out), false);
});

releaseTest("installer metadata overrides require test mode", async () => {
  const out = join(fixture.project.root, "no-test-mode", "DSH-v1.5");
  await assert.rejects(
    () =>
      buildRelease({
        lock: fixture.lock,
        vendorDir: fixture.project.vendor,
        outDir: out,
        officialInstaller: fixture.officialInstaller,
        installer: fixture.installer,
        wrapperExe: fixture.wrapperExe,
        cwd: fixture.project.root,
      }),
    /testMode=true/,
  );
  assert.equal(existsSync(out), false);

  const metadata = join(fixture.project.root, "installer-metadata.json");
  for (const args of [
    [
      "build",
      "--out",
      out,
      "--official",
      fixture.officialInstaller,
      "--installer-metadata",
      metadata,
      "--offline",
    ],
    ["verify", "--dir", fixture.first, "--installer-metadata", metadata],
  ]) {
    const result = runReleaseCli(fixture.project, args);
    assert.equal(result.status, 2, outputOf(result));
    assert.match(outputOf(result), /requires --test-mode/);
  }
  assert.equal(existsSync(out), false);
});

releaseTest("copying the release to a temporary root installs and passes check-install.ps1", async () => {
  const root = join(fixture.project.root, "e2e");
  const pkg = join(root, "DSH-v1.5");
  await mkdir(root, { recursive: true });
  await cp(fixture.first, pkg, { recursive: true });

  const install = spawnSync(join(pkg, WRAPPER_FILE), ["/S", "/test-mode", "/test-root=" + root], {
    cwd: root,
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env },
  });
  assert.equal(install.status, 0, outputOf(install));
  assert.equal(existsSync(join(root, "app", "DeepSeek Harness.exe")), true);
  assert.equal(existsSync(join(root, "app", "app-launched.log")), true);
  assert.equal(existsSync(join(root, "app", "resources", "app-update.yml")), false);
  assert.equal(existsSync(join(root, "app", "resources", "app-update.yml.disabled")), true);
  assert.equal(existsSync(join(root, "desktop", "DSH v1.5.lnk")), true);
  assert.equal(existsSync(join(root, "startmenu", "DSH v1.5.lnk")), true);

  const profileDir = join(root, "home", ".dsh", "profiles", "desktop");
  const manifest = await readJson(join(pkg, "payload", "install-manifest.json"));
  assert.equal(await digestProfile(profileDir), manifest.profileDigest);
  assert.equal(
    existsSync(join(profileDir, "node_modules", "@local", "dsh-laser-report", "package.json")),
    true,
  );
  const state = await readJson(join(root, "localappdata", "DSH-v1.5", "version.json"));
  assert.equal(state.release, "1.5.0");
  assert.equal(state.baseVersion, manifest.baseVersion);
  assert.equal(state.profileDigest, manifest.profileDigest);

  const env = { DSH_HOME: join(root, "home", ".dsh") };
  const args = [
    "-InstallRoot",
    join(root, "app"),
    "-V15Root",
    join(root, "localappdata", "DSH-v1.5"),
    "-PythonExe",
    fixture.fakePython,
    "-NodeExe",
    process.execPath,
    "-ExpectedVersion",
    "0.2.2-rc.5",
  ];
  const before = await snapshot(root);
  const check = runPowerShell(join(pkg, "check-install.ps1"), args, env);
  assert.equal(check.status, 0, outputOf(check));
  assert.equal((outputOf(check).match(/\[FAIL\]/g) || []).length, 0);
  assert.deepEqual(await snapshot(root), before, "check-install.ps1 must be read-only");

  const enabled = join(root, "app", "resources", "app-update.yml");
  const disabled = enabled + ".disabled";
  await rename(disabled, enabled);
  const broken = runPowerShell(join(pkg, "check-install.ps1"), args, env);
  assert.equal(broken.status, 1);
  assert.match(outputOf(broken), /\[FAIL\]/);
  await rename(enabled, disabled);
});

releaseTest("restore-profile.ps1 restores configuration without touching user data", async () => {
  const root = join(fixture.project.root, "e2e");
  const profileDir = join(root, "home", ".dsh", "profiles", "desktop");
  const dshHome = join(root, "home", ".dsh");
  const backupRoot = join(root, "localappdata", "DSH-v1.5", "backup");
  const backup = join(backupRoot, "profile-20260101-000000");
  const emptyBackup = join(backupRoot, "profile-20260102-000000");
  await mkdir(join(backup, "node_modules", "@local", "dsh-laser-report"), { recursive: true });
  await writeFile(join(backup, "package.json"), JSON.stringify({ version: "1.4.0" }, null, 2) + "\n");
  await writeFile(join(backup, "cordis.patch.yml"), "# restored managed patch\n");
  await writeFile(
    join(backup, "node_modules", "@local", "dsh-laser-report", "marker.txt"),
    "RESTORED-LASER\n",
  );
  await mkdir(emptyBackup, { recursive: true });

  await mkdir(profileDir, { recursive: true });
  await writeFile(join(profileDir, "package.json"), JSON.stringify({ version: "1.5.0" }, null, 2) + "\n");
  await mkdir(join(dshHome, "credentials"), { recursive: true });
  await mkdir(join(dshHome, "sessions"), { recursive: true });
  await mkdir(join(dshHome, "workspaces", "ws-1"), { recursive: true });
  await writeFile(join(dshHome, "credentials", "key.txt"), SECRET + "\n");
  await writeFile(join(dshHome, "sessions", "session-1.json"), "{\"secret\":\"" + SECRET + "\"}\n");
  await writeFile(join(dshHome, "workspaces", "ws-1", "notes.txt"), "user data\n");

  const script = join(fixture.first, "restore-profile.ps1");
  const env = { DSH_HOME: dshHome };
  const base = ["-BackupRoot", backupRoot];
  const listed = runPowerShell(script, [...base, "-List"], env);
  assert.equal(listed.status, 0, outputOf(listed));
  assert.match(outputOf(listed), /profile-20260101-000000/);

  const restored = runPowerShell(script, [
    ...base,
    "-AppProcessName",
    "DSH-Release-Test-NotRunning",
    "-Backup",
    "profile-20260101-000000",
  ], env);
  assert.equal(restored.status, 0, outputOf(restored));
  assert.equal((await readJson(join(profileDir, "package.json"))).version, "1.4.0");
  assert.equal(
    await readFile(join(profileDir, "node_modules", "@local", "dsh-laser-report", "marker.txt"), "utf8"),
    "RESTORED-LASER\n",
  );
  assert.equal(await readFile(join(dshHome, "credentials", "key.txt"), "utf8"), SECRET + "\n");
  assert.equal(
    await readFile(join(dshHome, "sessions", "session-1.json"), "utf8"),
    "{\"secret\":\"" + SECRET + "\"}\n",
  );
  assert.equal(await readFile(join(dshHome, "workspaces", "ws-1", "notes.txt"), "utf8"), "user data\n");

  const invalid = runPowerShell(script, [...base, "-Backup", "..\\evil"], env);
  assert.equal(invalid.status, 2);
  const empty = runPowerShell(script, [
    ...base,
    "-AppProcessName",
    "DSH-Release-Test-NotRunning",
    "-Backup",
    "profile-20260102-000000",
  ], env);
  assert.equal(empty.status, 3);

  await writeFile(join(profileDir, "package.json"), "UNCHANGED\n");
  const running = runPowerShell(script, [
    ...base,
    "-AppProcessName",
    "powershell",
    "-Backup",
    "profile-20260101-000000",
  ], env);
  assert.equal(running.status, 2);
  assert.equal(await readFile(join(profileDir, "package.json"), "utf8"), "UNCHANGED\n");
});
