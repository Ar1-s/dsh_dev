import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import test from "node:test";

import {
  SECRET,
  buildTemplate,
  digestProfile,
  failureContext,
  installLog,
  prepareCase,
  readJson,
  readShortcut,
  runWrapper,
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
