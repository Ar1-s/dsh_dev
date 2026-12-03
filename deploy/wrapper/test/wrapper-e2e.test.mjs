import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  SECRET,
  buildTemplate,
  clearReadOnly,
  digestProfile,
  failureContext,
  installLog,
  prepareCase,
  readJson,
  readShortcut,
  runWrapper,
  setReadOnly,
  snapshotUserData,
  standinInvocations,
  waitForFile,
  walkFiles,
} from "./helpers.mjs";

const supported = process.platform === "win32";
const skip = supported
  ? false
  : "wrapper e2e requires Windows with .NET Framework 4.8 csc.exe";
const template = supported ? await buildTemplate() : null;
const OFFICIAL_PLACEHOLDER = "official shortcut placeholder\n";

function wrapperTest(name, fn) {
  test(name, { skip }, fn);
}

test.after(async () => {
  if (template) await rm(template.template, { recursive: true, force: true });
});

function posix(path) {
  return path.split(sep).join("/");
}

async function cleanup(ctx) {
  await clearReadOnly(ctx.root);
  await rm(ctx.root, { recursive: true, force: true });
}

async function assertInstalled(ctx, manifest) {
  assert.equal(existsSync(ctx.appExe), true, "app exe should exist");
  assert.ok(await waitForFile(join(ctx.appDir, "app-launched.log")), "app should be launched");
  const launchLog = await readFile(join(ctx.appDir, "app-launched.log"), "utf8");
  assert.ok(
    launchLog.includes("|" + ctx.appDir + "|"),
    "app should be launched with the install directory as cwd: " + launchLog,
  );

  assert.equal(
    existsSync(join(ctx.appDir, "resources", "app.asar")),
    true,
    "resources/app.asar should exist",
  );

  const updateFile = join(ctx.appDir, "resources", "app-update.yml");
  assert.equal(existsSync(updateFile), false, "app-update.yml should be gone");
  assert.equal(existsSync(updateFile + ".disabled"), true, "app-update.yml.disabled should exist");

  const payloadProfile = join(ctx.pkg, "payload", "profile");
  for (const file of await walkFiles(payloadProfile)) {
    const rel = posix(relative(payloadProfile, file));
    const installed = join(ctx.profileDir, rel.replaceAll("/", sep));
    assert.deepEqual(
      await readFile(installed),
      await readFile(file),
      "profile file should match payload: " + rel,
    );
  }

  assert.equal(
    await digestProfile(ctx.profileDir),
    manifest.profileDigest,
    "installed profile digest should match the manifest",
  );

  const installedManifest = await readJson(join(ctx.v15, "install-manifest.json"));
  assert.deepEqual(installedManifest, manifest, "v15 install-manifest copy should match payload");

  const version = await readJson(join(ctx.v15, "version.json"));
  assert.equal(version.release, "1.5.0");
  assert.equal(version.baseVersion, manifest.baseVersion);
  assert.equal(version.profileDigest, manifest.profileDigest);
  assert.ok(version.installedAt, "version.json should record installedAt");
}

wrapperTest("happy path installs profile, disables updater, creates shortcuts and keeps user data", async () => {
  const ctx = await prepareCase(template);
  try {
    const manifest = await readJson(ctx.manifestPath);
    const beforeUserData = await snapshotUserData(ctx);
    const result = runWrapper(ctx);
    assert.equal(result.status, 0, await failureContext(ctx, result));

    assert.deepEqual(await standinInvocations(ctx), ["/S"]);
    await assertInstalled(ctx, manifest);

    const startShortcut = readShortcut(ctx.startMenuLnk);
    assert.equal(startShortcut.TargetPath, ctx.appExe);
    assert.equal(startShortcut.WorkingDirectory, ctx.appDir);
    assert.equal(startShortcut.Description, "DSH v1.5 本地工作台");

    const desktopShortcut = readShortcut(ctx.desktopLnk);
    assert.equal(desktopShortcut.TargetPath, ctx.appExe);
    assert.equal(desktopShortcut.WorkingDirectory, ctx.appDir);

    assert.equal(
      await readFile(join(ctx.startMenu, "DeepSeek Harness.lnk"), "utf8"),
      OFFICIAL_PLACEHOLDER,
      "official shortcut must be untouched",
    );

    assert.deepEqual(await snapshotUserData(ctx), beforeUserData, "credentials/sessions/workspaces must be untouched");

    const log = await installLog(ctx);
    assert.ok(log.includes(manifest.profileDigest), "install log should contain profileDigest");
    assert.equal(log.includes(SECRET), false, "install log must not contain secrets");
    assert.equal(await readdir(ctx.v15).then((names) => names.includes("logs")), true);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("tampered installer hash stops before running the official installer", async () => {
  const ctx = await prepareCase(template);
  try {
    const manifest = await readJson(ctx.manifestPath);
    manifest.installer.sha256 = "0".repeat(64);
    await writeFile(ctx.manifestPath, JSON.stringify(manifest, null, 2) + "\n");

    const result = runWrapper(ctx);
    assert.notEqual(result.status, 0);
    assert.deepEqual(await standinInvocations(ctx), []);
    assert.equal(existsSync(ctx.appDir), false);
    assert.equal(existsSync(ctx.profileDir), false);
    assert.equal(existsSync(join(ctx.v15, "install-manifest.json")), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("silent installer failure falls back to the interactive installer", async () => {
  const ctx = await prepareCase(template);
  try {
    const manifest = await readJson(ctx.manifestPath);
    const result = runWrapper(ctx, { env: { DSH_TEST_STANDIN_MODE: "silent-fail" } });
    assert.equal(result.status, 0, await failureContext(ctx, result));
    assert.deepEqual(await standinInvocations(ctx), ["/S", ""]);
    await assertInstalled(ctx, manifest);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("cancelled interactive installation fails without installing the profile", async () => {
  const ctx = await prepareCase(template);
  try {
    const result = runWrapper(ctx, { env: { DSH_TEST_STANDIN_MODE: "silent-fail-cancel" } });
    assert.notEqual(result.status, 0);
    assert.deepEqual(await standinInvocations(ctx), ["/S", ""]);
    assert.equal(existsSync(ctx.appDir), false);
    assert.equal(existsSync(ctx.profileDir), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("updater rename failure stops before launching the app", async () => {
  const ctx = await prepareCase(template);
  try {
    const result = runWrapper(ctx, { env: { DSH_TEST_STANDIN_DISABLED_DIR: "1" } });
    assert.notEqual(result.status, 0, "rename collision must fail the install");
    assert.equal(existsSync(join(ctx.appDir, "resources", "app-update.yml")), true);
    assert.equal(
      existsSync(join(ctx.v15, "install-manifest.json")),
      false,
      "a failed updater rename must not leave install state claiming success",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(existsSync(join(ctx.appDir, "app-launched.log")), false, "app must not be launched");
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("launch failure exits non-zero with a support hint", async () => {
  const ctx = await prepareCase(template);
  try {
    const result = runWrapper(ctx, { env: { DSH_TEST_STANDIN_INVALID_EXE: "1" } });
    assert.equal(result.status, 9, await failureContext(ctx, result));
    assert.equal(existsSync(ctx.appExe), true, "the app must be installed");
    assert.equal(
      existsSync(join(ctx.appDir, "app-launched.log")),
      false,
      "the app must not be recorded as launched",
    );

    const log = await installLog(ctx);
    assert.match(log, /启动 DSH 失败/);
    assert.match(log, /已安装，但启动失败/);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("missing resources/app.asar fails verification after the official installer runs", async () => {
  const ctx = await prepareCase(template);
  try {
    const result = runWrapper(ctx, { env: { DSH_TEST_STANDIN_NO_ASAR: "1" } });
    assert.notEqual(result.status, 0, "missing app.asar must fail the install");
    assert.deepEqual(await standinInvocations(ctx), ["/S"]);
    assert.equal(existsSync(ctx.profileDir), false, "profile must not be installed");

    const log = await installLog(ctx);
    assert.match(log, /app\.asar/);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("missing payload profile stops before the official installer runs", async () => {
  const ctx = await prepareCase(template);
  try {
    await rm(join(ctx.pkg, "payload", "profile"), { recursive: true, force: true });
    const result = runWrapper(ctx);
    assert.equal(result.status, 5, await failureContext(ctx, result));
    assert.deepEqual(
      await standinInvocations(ctx),
      [],
      "the official installer must not run when the payload is incomplete",
    );
    assert.equal(existsSync(ctx.profileDir), false, "profile must not be installed");

    const log = await installLog(ctx);
    assert.match(log, /payload\/profile/);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("existing profile is backed up, merged and user files are preserved", async () => {
  const ctx = await prepareCase(template);
  try {
    const payloadProfile = join(ctx.pkg, "payload", "profile");
    const payloadPatch = await readFile(join(payloadProfile, "cordis.patch.yml"), "utf8");

    await mkdir(ctx.profileDir, { recursive: true });
    const oldPackage = "{\"name\":\"user-profile\",\"version\":\"9.9.9\"}\n";
    const oldPatch =
      "# user head\n" +
      "# >>> dsh-v1.5 managed UI block（勿手改；升级会替换）\n" +
      "- id: old\n" +
      "  name: '@old/plugin'\n" +
      "  disabled: true\n" +
      "# <<< dsh-v1.5 managed UI block\n" +
      "# user tail\n";
    const customCordis = "# custom cordis\n";
    const customPnpm = "packages:\n  - .\ncustom: true\n";
    const oldLaser = "old laser build\n";
    await writeFile(join(ctx.profileDir, "package.json"), oldPackage);
    await writeFile(join(ctx.profileDir, "cordis.patch.yml"), oldPatch);
    await writeFile(join(ctx.profileDir, "cordis.yml"), customCordis);
    await writeFile(join(ctx.profileDir, "pnpm-workspace.yaml"), customPnpm);
    await mkdir(join(ctx.profileDir, "node_modules", "other-plugin"), { recursive: true });
    await writeFile(join(ctx.profileDir, "node_modules", "other-plugin", "keep.txt"), "keep\n");
    await mkdir(join(ctx.profileDir, "node_modules", "@local", "dsh-laser-report"), { recursive: true });
    await writeFile(
      join(ctx.profileDir, "node_modules", "@local", "dsh-laser-report", "index.js"),
      oldLaser,
    );

    const result = runWrapper(ctx);
    assert.equal(result.status, 0, await failureContext(ctx, result));

    assert.deepEqual(
      await readFile(join(ctx.profileDir, "package.json")),
      await readFile(join(payloadProfile, "package.json")),
    );

    const mergedPatch = await readFile(join(ctx.profileDir, "cordis.patch.yml"), "utf8");
    assert.ok(mergedPatch.includes("# user head"));
    assert.ok(mergedPatch.includes("# user tail"));
    assert.ok(mergedPatch.includes(payloadPatch.trimEnd()), "payload managed block should replace the old block");
    assert.equal(mergedPatch.includes("- id: old"), false, "old managed block should be gone");

    assert.equal(await readFile(join(ctx.profileDir, "cordis.yml"), "utf8"), customCordis);
    assert.equal(await readFile(join(ctx.profileDir, "pnpm-workspace.yaml"), "utf8"), customPnpm);
    assert.equal(
      await readFile(join(ctx.profileDir, "node_modules", "other-plugin", "keep.txt"), "utf8"),
      "keep\n",
    );
    assert.deepEqual(
      await readFile(join(ctx.profileDir, "node_modules", "@local", "dsh-laser-report", "index.js")),
      await readFile(join(payloadProfile, "node_modules", "@local", "dsh-laser-report", "index.js")),
    );

    const backups = (await readdir(join(ctx.v15, "backup"))).filter((name) => name.startsWith("profile-"));
    assert.equal(backups.length, 1, "one profile backup should exist");
    const backupDir = join(ctx.v15, "backup", backups[0]);
    assert.equal(await readFile(join(backupDir, "package.json"), "utf8"), oldPackage);
    assert.equal(await readFile(join(backupDir, "cordis.patch.yml"), "utf8"), oldPatch);
    assert.equal(
      await readFile(
        join(backupDir, "node_modules", "@local", "dsh-laser-report", "index.js"),
        "utf8",
      ),
      oldLaser,
    );
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("shortcut creation failure is non-fatal and the install still succeeds", async () => {
  const ctx = await prepareCase(template);
  try {
    const manifest = await readJson(ctx.manifestPath);
    await rm(ctx.startMenu, { recursive: true, force: true });
    await writeFile(ctx.startMenu, "start menu path is blocked by a file\n");

    const result = runWrapper(ctx);
    assert.equal(result.status, 0, await failureContext(ctx, result));
    await assertInstalled(ctx, manifest);
    assert.equal(existsSync(ctx.startMenuLnk), false, "failed shortcut must not appear");
    assert.equal(existsSync(ctx.desktopLnk), true, "the other shortcut should still be created");

    const log = await installLog(ctx);
    assert.match(log, /创建快捷方式失败（不致命）/);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("production build rejects test mode and test build requires /test-mode", async () => {
  const prodCtx = await prepareCase(template);
  const testCtx = await prepareCase(template);
  try {
    const prodResult = runWrapper(prodCtx, { prod: true });
    assert.notEqual(prodResult.status, 0, "production build must reject /test-mode");
    assert.deepEqual(await standinInvocations(prodCtx), []);
    assert.equal(existsSync(prodCtx.appDir), false);

    const testResult = runWrapper(testCtx, { args: ["/S", "/test-root=" + testCtx.root] });
    assert.notEqual(testResult.status, 0, "test build must require /test-mode");
    assert.deepEqual(await standinInvocations(testCtx), []);
    assert.equal(existsSync(testCtx.appDir), false);
  } finally {
    await cleanup(prodCtx);
    await cleanup(testCtx);
  }
});

function registryHasV15Key() {
  const script =
    "$p='HKCU:\\Software\\DSH-v1.5'; if (Test-Path $p) { 'exists' } else { 'absent' }";
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error("读取注册表失败：" + (result.stderr || ""));
  }
  return result.stdout.trim() === "exists";
}

wrapperTest("upgrade from 1.5.0 to 1.5.1 backs up, replaces the profile and keeps user data", async () => {
  const ctx = await prepareCase(template);
  try {
    const manifest2 = await readJson(ctx.manifestPath2);
    const payload2Profile = join(ctx.pkg2, "payload", "profile");

    const first = runWrapper(ctx);
    assert.equal(first.status, 0, await failureContext(ctx, first));
    assert.equal((await readJson(join(ctx.v15, "version.json"))).release, "1.5.0");

    const installedPackage1 = await readFile(join(ctx.profileDir, "package.json"));
    const installedPatch1 = await readFile(
      join(ctx.profileDir, "cordis.patch.yml"),
      "utf8",
    );
    const laser1 = await readFile(
      join(ctx.profileDir, "node_modules", "@local", "dsh-laser-report", "index.js"),
    );
    const userPatch = "# user head\n" + installedPatch1 + "# user tail\n";
    await writeFile(join(ctx.profileDir, "cordis.patch.yml"), userPatch);
    await mkdir(join(ctx.profileDir, "node_modules", "user-plugin"), {
      recursive: true,
    });
    await writeFile(
      join(ctx.profileDir, "node_modules", "user-plugin", "keep.txt"),
      "keep\n",
    );
    const beforeUserData = await snapshotUserData(ctx);

    const result = runWrapper(ctx, { pkg: ctx.pkg2 });
    assert.equal(result.status, 0, await failureContext(ctx, result));
    assert.deepEqual(
      await standinInvocations(ctx, ctx.pkg2),
      ["/S"],
      "upgrade must run the new official installer silently",
    );
    assert.deepEqual(
      await standinInvocations(ctx),
      ["/S"],
      "the first installer must not run again",
    );

    assert.deepEqual(
      await readFile(join(ctx.profileDir, "package.json")),
      await readFile(join(payload2Profile, "package.json")),
    );
    assert.equal(
      (await readJson(join(ctx.profileDir, "package.json"))).version,
      "1.5.1",
    );

    const merged = await readFile(join(ctx.profileDir, "cordis.patch.yml"), "utf8");
    const payload2Patch = await readFile(
      join(payload2Profile, "cordis.patch.yml"),
      "utf8",
    );
    assert.ok(merged.startsWith("# user head\n"));
    assert.ok(merged.includes("# user tail"));
    assert.ok(merged.includes(payload2Patch.trimEnd()));
    assert.equal(
      (merged.match(/^# >>> dsh-v1\.5 managed UI block/gm) || []).length,
      1,
    );
    assert.equal(
      (merged.match(/^# <<< dsh-v1\.5 managed UI block/gm) || []).length,
      1,
    );
    assert.equal((merged.match(/^- id: /gm) || []).length, 5);
    for (const id of [
      "ui-plugin-manager",
      "ui-schedule",
      "ui-cordis",
      "ui-account-notifications",
      "ui-settings-plugins",
    ]) {
      assert.ok(merged.includes("- id: " + id), "managed block must keep " + id);
    }
    assert.equal(
      (merged.match(/^  disabled: true$/gm) || []).length,
      5,
      "all five managed UI plugins must stay disabled",
    );
    assert.equal(merged.includes("ui-settings-plugin-inventory"), false);

    const laserPackage = await readJson(
      join(
        ctx.profileDir,
        "node_modules",
        "@local",
        "dsh-laser-report",
        "package.json",
      ),
    );
    assert.equal(laserPackage.version, "0.2.1");
    const laserPlugin = manifest2.plugins.find(
      (plugin) => plugin.name === "@local/dsh-laser-report",
    );
    assert.equal(laserPlugin.version, "0.2.1");

    assert.equal(
      existsSync(join(ctx.appDir, "resources", "app-update.yml")),
      false,
    );
    assert.equal(
      existsSync(join(ctx.appDir, "resources", "app-update.yml.disabled")),
      true,
    );

    const version2 = await readJson(join(ctx.v15, "version.json"));
    assert.equal(version2.release, "1.5.1");
    assert.equal(version2.baseVersion, manifest2.baseVersion);
    assert.equal(version2.profileDigest, manifest2.profileDigest);
    assert.deepEqual(
      await readJson(join(ctx.v15, "install-manifest.json")),
      manifest2,
    );

    assert.deepEqual(await snapshotUserData(ctx), beforeUserData);
    assert.equal(
      await readFile(
        join(ctx.profileDir, "node_modules", "user-plugin", "keep.txt"),
        "utf8",
      ),
      "keep\n",
    );

    const backups = (await readdir(join(ctx.v15, "backup"))).filter((name) =>
      name.startsWith("profile-"),
    );
    assert.equal(backups.length, 1, "one pre-upgrade backup should exist");
    const backupDir = join(ctx.v15, "backup", backups[0]);
    assert.deepEqual(
      await readFile(join(backupDir, "package.json")),
      installedPackage1,
    );
    assert.equal(
      await readFile(join(backupDir, "cordis.patch.yml"), "utf8"),
      userPatch,
    );
    assert.deepEqual(
      await readFile(
        join(backupDir, "node_modules", "@local", "dsh-laser-report", "index.js"),
      ),
      laser1,
    );
    const backupFiles = (await walkFiles(backupDir)).map((file) =>
      posix(relative(backupDir, file)),
    );
    assert.equal(
      backupFiles.some((file) => /credentials|sessions/.test(file)),
      false,
      "backup must not contain credentials or sessions",
    );

    const log = await installLog(ctx);
    assert.match(log, /release=1\.5\.1/);
    assert.match(log, /插件版本校验通过/);
    assert.equal(log.includes(SECRET), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("invalid YAML in cordis.patch.yml stops before writing and before backup", async () => {
  const ctx = await prepareCase(template);
  try {
    await mkdir(ctx.profileDir, { recursive: true });
    const oldPackage = "{\"name\":\"user-profile\",\"version\":\"9.9.9\"}\n";
    const oldPatch = "# user config\nsettings:\n  label: \"未闭合\n";
    await writeFile(join(ctx.profileDir, "package.json"), oldPackage);
    await writeFile(join(ctx.profileDir, "cordis.patch.yml"), oldPatch);

    const result = runWrapper(ctx);
    assert.equal(result.status, 5, await failureContext(ctx, result));
    assert.match(await installLog(ctx), /不是合法 YAML/);
    assert.equal(await readFile(join(ctx.profileDir, "package.json"), "utf8"), oldPackage);
    assert.equal(await readFile(join(ctx.profileDir, "cordis.patch.yml"), "utf8"), oldPatch);
    assert.equal(existsSync(join(ctx.profileDir, "pnpm-lock.yaml")), false);
    assert.equal(
      existsSync(join(ctx.v15, "backup")),
      false,
      "no backup should be taken before YAML validation",
    );
    assert.equal(existsSync(ctx.appExe), true, "the official installer has already run");
    assert.equal(existsSync(join(ctx.appDir, "app-launched.log")), false);
    assert.equal(existsSync(join(ctx.v15, "install-manifest.json")), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("managed block is appended to a BOM/CRLF Chinese patch with outside bytes preserved", async () => {
  const ctx = await prepareCase(template);
  try {
    await mkdir(ctx.profileDir, { recursive: true });
    const original = "\uFEFF# 用户注释\r\n- id: user-item\r\n  label: 值\r\n";
    await writeFile(join(ctx.profileDir, "cordis.patch.yml"), original);

    const result = runWrapper(ctx);
    assert.equal(result.status, 0, await failureContext(ctx, result));

    const installed = await readFile(join(ctx.profileDir, "cordis.patch.yml"));
    const originalBytes = Buffer.from(original, "utf8");
    assert.deepEqual(
      installed.subarray(0, originalBytes.length),
      originalBytes,
      "bytes outside the managed block must be preserved, including the BOM",
    );
    const text = installed.toString("utf8");
    assert.ok(text.startsWith(original));
    const payloadPatch = await readFile(
      join(ctx.pkg, "payload", "profile", "cordis.patch.yml"),
      "utf8",
    );
    assert.ok(text.includes(payloadPatch.trimEnd()));
    assert.equal((text.match(/^# >>> dsh-v1\.5 managed UI block/gm) || []).length, 1);
    assert.equal((text.match(/^# <<< dsh-v1\.5 managed UI block/gm) || []).length, 1);
    assert.match(await installLog(ctx), /cordis\.patch\.yml 校验通过/);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("a root mapping patch is rejected instead of receiving a sequence block", async () => {
  const ctx = await prepareCase(template);
  try {
    await mkdir(ctx.profileDir, { recursive: true });
    const oldPatch = "名称: 值\n";
    await writeFile(join(ctx.profileDir, "package.json"), "{\"name\":\"user-profile\"}\n");
    await writeFile(join(ctx.profileDir, "cordis.patch.yml"), oldPatch);

    const result = runWrapper(ctx);
    assert.equal(result.status, 5, await failureContext(ctx, result));
    assert.match(await installLog(ctx), /顶层节点结构不一致/);
    assert.equal(await readFile(join(ctx.profileDir, "cordis.patch.yml"), "utf8"), oldPatch);
    assert.equal(existsSync(join(ctx.v15, "backup")), false);
    assert.equal(existsSync(ctx.appExe), true);
    assert.equal(existsSync(join(ctx.appDir, "app-launched.log")), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("incomplete managed block markers fail without touching the profile", async () => {
  const ctx = await prepareCase(template);
  try {
    await mkdir(ctx.profileDir, { recursive: true });
    const oldPatch =
      "# user\n" +
      "# >>> dsh-v1.5 managed UI block（勿手改；升级会替换）\n" +
      "- id: old\n";
    await writeFile(join(ctx.profileDir, "package.json"), "{\"name\":\"user-profile\"}\n");
    await writeFile(join(ctx.profileDir, "cordis.patch.yml"), oldPatch);

    const result = runWrapper(ctx);
    assert.equal(result.status, 5, await failureContext(ctx, result));
    assert.match(await installLog(ctx), /标记不完整/);
    assert.equal(await readFile(join(ctx.profileDir, "cordis.patch.yml"), "utf8"), oldPatch);
    assert.equal(existsSync(join(ctx.v15, "backup")), false);
    assert.equal(existsSync(ctx.appExe), true);
    assert.equal(existsSync(join(ctx.appDir, "app-launched.log")), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("signature verification failure stops before the official installer", async () => {
  const ctx = await prepareCase(template);
  try {
    const result = runWrapper(ctx, { env: { DSH_TEST_VERIFY_SIGNATURE: "1" } });
    assert.equal(result.status, 2, await failureContext(ctx, result));
    assert.match(await installLog(ctx), /数字签名/);
    assert.deepEqual(await standinInvocations(ctx), []);
    assert.equal(existsSync(ctx.appDir), false);
    assert.equal(existsSync(ctx.profileDir), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("running application is detected and the installer refuses to kill it", async () => {
  const ctx = await prepareCase(template);
  let child = null;
  try {
    await mkdir(ctx.appDir, { recursive: true });
    await copyFile(template.doubleExe, ctx.appExe);
    child = spawn(ctx.appExe, [], {
      env: { ...process.env, DSH_TEST_STANDIN_HOLD: "1" },
      stdio: "ignore",
    });
    assert.ok(
      await waitForFile(join(ctx.appDir, "app-hold.log"), 10000),
      "hold process should start",
    );

    const result = runWrapper(ctx);
    assert.equal(result.status, 7, await failureContext(ctx, result));
    assert.match(await installLog(ctx), /请先关闭/);
    assert.deepEqual(await standinInvocations(ctx), []);
    assert.equal(existsSync(ctx.profileDir), false);
    assert.equal(child.exitCode, null, "wrapper must not kill the running app");
  } finally {
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
    await cleanup(ctx);
  }
});

wrapperTest("read-only profile fails with a readable error and leaves config intact", async () => {
  const ctx = await prepareCase(template);
  try {
    await mkdir(ctx.profileDir, { recursive: true });
    const oldPackage = "{\"name\":\"user-profile\"}\n";
    await writeFile(join(ctx.profileDir, "package.json"), oldPackage);
    await setReadOnly(join(ctx.profileDir, "package.json"));

    const result = runWrapper(ctx);
    assert.notEqual(result.status, 0);
    assert.match(await installLog(ctx), /profile 安装失败/);
    assert.equal(await readFile(join(ctx.profileDir, "package.json"), "utf8"), oldPackage);
    assert.equal(existsSync(ctx.profileDir), true);
    assert.equal(existsSync(ctx.dshHome), true);
    assert.equal(existsSync(join(ctx.profileDir, "pnpm-lock.yaml")), false);
    assert.equal(existsSync(join(ctx.appDir, "app-launched.log")), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("failed upgrades still prune old profile backups", async () => {
  const ctx = await prepareCase(template);
  try {
    const backupRoot = join(ctx.v15, "backup");
    await mkdir(backupRoot, { recursive: true });
    for (let index = 0; index < 6; index += 1) {
      const name = "profile-20200101-00000" + index;
      await mkdir(join(backupRoot, name), { recursive: true });
      await writeFile(join(backupRoot, name, "old.txt"), "old\n");
    }
    await mkdir(ctx.profileDir, { recursive: true });
    await writeFile(
      join(ctx.profileDir, "package.json"),
      "{\"name\":\"user-profile\"}\n",
    );
    await setReadOnly(join(ctx.profileDir, "package.json"));

    const result = runWrapper(ctx);
    assert.notEqual(result.status, 0);
    const names = (await readdir(backupRoot)).filter((name) =>
      name.startsWith("profile-"),
    );
    assert.equal(names.length, 5, "a failed upgrade must still prune to five: " + names.join(","));
    assert.equal(
      names.filter((name) => !name.startsWith("profile-20200101-")).length,
      1,
      "the backup from the failed upgrade should be kept",
    );
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("failure halfway through the profile apply rolls back every change", async () => {
  const ctx = await prepareCase(template);
  try {
    const oldPackage = "{\"name\":\"user-profile\",\"version\":\"9.9.9\"}\n";
    const oldPatch = "# user patch\n- id: user-plugin\n  enabled: true\n";
    const oldCordis = "# custom cordis\n";
    const oldPnpm = "packages:\n  - .\ncustom: true\n";
    const oldLockYaml = "lockfileVersion: '9.0'\n";
    const oldLaser = "old laser build\n";
    await mkdir(join(ctx.profileDir, "node_modules", "@local", "dsh-laser-report"), {
      recursive: true,
    });
    await mkdir(join(ctx.profileDir, "node_modules", "other-plugin"), {
      recursive: true,
    });
    await writeFile(join(ctx.profileDir, "package.json"), oldPackage);
    await writeFile(join(ctx.profileDir, "cordis.patch.yml"), oldPatch);
    await writeFile(join(ctx.profileDir, "cordis.yml"), oldCordis);
    await writeFile(join(ctx.profileDir, "pnpm-workspace.yaml"), oldPnpm);
    await writeFile(join(ctx.profileDir, "pnpm-lock.yaml"), oldLockYaml);
    await writeFile(
      join(ctx.profileDir, "node_modules", "@local", "dsh-laser-report", "index.js"),
      oldLaser,
    );
    await writeFile(
      join(ctx.profileDir, "node_modules", "other-plugin", "keep.txt"),
      "keep\n",
    );
    await setReadOnly(join(ctx.profileDir, "pnpm-lock.yaml"));

    const result = runWrapper(ctx);
    assert.notEqual(result.status, 0);
    assert.match(await installLog(ctx), /profile 安装失败/);
    assert.equal(await readFile(join(ctx.profileDir, "package.json"), "utf8"), oldPackage);
    assert.equal(await readFile(join(ctx.profileDir, "cordis.patch.yml"), "utf8"), oldPatch);
    assert.equal(await readFile(join(ctx.profileDir, "cordis.yml"), "utf8"), oldCordis);
    assert.equal(await readFile(join(ctx.profileDir, "pnpm-workspace.yaml"), "utf8"), oldPnpm);
    assert.equal(await readFile(join(ctx.profileDir, "pnpm-lock.yaml"), "utf8"), oldLockYaml);
    assert.equal(
      await readFile(
        join(ctx.profileDir, "node_modules", "@local", "dsh-laser-report", "index.js"),
        "utf8",
      ),
      oldLaser,
      "the old laser directory must be restored",
    );
    assert.equal(
      await readFile(
        join(ctx.profileDir, "node_modules", "other-plugin", "keep.txt"),
        "utf8",
      ),
      "keep\n",
    );
    const leftovers = (await walkFiles(ctx.profileDir)).filter((file) =>
      file.includes(".dsh-new-"),
    );
    assert.deepEqual(leftovers, []);
    const rootNames = await readdir(ctx.profileDir);
    assert.equal(rootNames.some((name) => name.includes(".dsh-laser-new-")), false);
    assert.equal(existsSync(join(ctx.appDir, "app-launched.log")), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("missing vendor tarball names the missing package before installing", async () => {
  const ctx = await prepareCase(template);
  try {
    const vendorDir = join(ctx.pkg, "payload", "profile", "vendor");
    const tarballs = (await readdir(vendorDir)).filter((name) => name.endsWith(".tgz"));
    assert.ok(tarballs.length > 0, "the payload should contain a vendor tarball");
    await rm(join(vendorDir, tarballs[0]), { force: true });

    const result = runWrapper(ctx);
    assert.equal(result.status, 5, await failureContext(ctx, result));
    assert.match(await installLog(ctx), /安装包缺少 vendor 包/);
    assert.deepEqual(await standinInvocations(ctx), []);
    assert.equal(existsSync(ctx.profileDir), false);
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("profile backups are pruned to the newest five", async () => {
  const ctx = await prepareCase(template);
  try {
    const backupRoot = join(ctx.v15, "backup");
    await mkdir(backupRoot, { recursive: true });
    const fakes = [
      "profile-20200101-000000",
      "profile-20200101-000000-2",
      "profile-20200101-000000-10",
      "profile-20200101-000001",
      "profile-20200101-000002",
      "profile-20200101-000003",
    ];
    for (const name of fakes) {
      await mkdir(join(backupRoot, name), { recursive: true });
      await writeFile(join(backupRoot, name, "old.txt"), "old\n");
    }
    await mkdir(ctx.profileDir, { recursive: true });
    await writeFile(join(ctx.profileDir, "package.json"), "{\"name\":\"user-profile\"}\n");

    const result = runWrapper(ctx);
    assert.equal(result.status, 0, await failureContext(ctx, result));
    const names = (await readdir(backupRoot)).filter((name) =>
      name.startsWith("profile-"),
    );
    assert.equal(
      names.length,
      5,
      "only the newest five profile backups should remain: " + names.join(","),
    );
    assert.equal(names.includes("profile-20200101-000000"), false);
    assert.equal(names.includes("profile-20200101-000000-2"), false);
    for (const kept of [
      "profile-20200101-000000-10",
      "profile-20200101-000001",
      "profile-20200101-000002",
      "profile-20200101-000003",
    ]) {
      assert.ok(names.includes(kept), "expected backup " + kept + " to be kept");
    }
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("wrapper runs as invoker and does not write HKCU", async () => {
  const ctx = await prepareCase(template);
  try {
    const manifestText = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "app.manifest"),
      "utf8",
    );
    assert.match(manifestText, /asInvoker/);
    const before = registryHasV15Key();
    const result = runWrapper(ctx);
    assert.equal(result.status, 0, await failureContext(ctx, result));
    assert.equal(
      registryHasV15Key(),
      before,
      "wrapper must not create HKCU\\Software\\DSH-v1.5",
    );
  } finally {
    await cleanup(ctx);
  }
});

wrapperTest("failed upgrade leaves the previous 1.5.0 profile and install state untouched", async () => {
  const ctx = await prepareCase(template);
  try {
    const manifest1 = await readJson(ctx.manifestPath);
    const first = runWrapper(ctx);
    assert.equal(first.status, 0, await failureContext(ctx, first));
    const packageBefore = await readFile(join(ctx.profileDir, "package.json"));
    const versionBefore = await readJson(join(ctx.v15, "version.json"));

    const result = runWrapper(ctx, {
      pkg: ctx.pkg2,
      env: { DSH_TEST_STANDIN_MODE: "silent-fail-cancel" },
    });
    assert.equal(result.status, 3, await failureContext(ctx, result));
    assert.deepEqual(await standinInvocations(ctx, ctx.pkg2), ["/S", ""]);
    assert.deepEqual(await readFile(join(ctx.profileDir, "package.json")), packageBefore);
    assert.deepEqual(await readJson(join(ctx.v15, "version.json")), versionBefore);
    assert.equal(existsSync(join(ctx.v15, "backup")), false);
    assert.equal((await readJson(join(ctx.v15, "version.json"))).release, "1.5.0");
    assert.equal(
      (await readJson(join(ctx.v15, "install-manifest.json"))).release,
      manifest1.release,
    );
  } finally {
    await cleanup(ctx);
  }
});
