import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildLauncher } from "../build.mjs";

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function runLauncher(exe, args, env) {
  return spawnSync(exe, args, {
    encoding: "utf8",
    env: Object.assign({}, process.env, { DSH_LAUNCHER_HEADLESS: "1" }, env),
    timeout: 30000,
  });
}

function parseEnvDump(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) map.set(line.slice(0, eq).toUpperCase(), line.slice(eq + 1));
  }
  return map;
}

const work = mkdtempSync(join(tmpdir(), "dsh-launcher-"));
const launcherExe = join(work, "launcher-test.exe");
buildLauncher({ out: launcherExe });

test("launcher 等价 launch.vbs：目录、env、传参、日志", () => {
  const root = join(work, "root-a");
  const fake = join(work, "fake.bat");
  const dump = join(work, "env-a.txt");
  writeFileSync(
    fake,
    "@echo off\r\nset > \"%FAKE_OUT%\"\r\necho ARGS=%* >> \"%FAKE_OUT%\"\r\n",
  );
  const res = runLauncher(
    launcherExe,
    ["--test-mode", "--root=" + root, "--test-exe=" + fake],
    { FAKE_OUT: dump, ELECTRON_RUN_AS_NODE: "1", DSH_PROFILE: "stale" },
  );
  assert.equal(res.status, 0, res.stderr);
  const dirs = [
    "home",
    join("home", ".dsh"),
    join("home", "AppData", "Roaming"),
    join("home", "AppData", "Local"),
    "user-data",
    "temp",
    "work",
  ];
  for (const rel of dirs) {
    assert.ok(existsSync(join(root, rel)), "missing dir " + rel);
  }
  const dumpText = readFileSync(dump, "utf8");
  const env = parseEnvDump(dumpText);
  assert.equal(env.get("DSH_HOME"), join(root, "home", ".dsh"));
  assert.equal(env.get("USERPROFILE"), join(root, "home"));
  assert.equal(env.get("HOME"), join(root, "home"));
  assert.equal(env.get("APPDATA"), join(root, "home", "AppData", "Roaming"));
  assert.equal(env.get("LOCALAPPDATA"), join(root, "home", "AppData", "Local"));
  assert.equal(env.get("TEMP"), join(root, "temp"));
  assert.equal(env.get("TMP"), join(root, "temp"));
  assert.equal(env.get("DSH_PORTABLE_ROOT"), root);
  assert.ok(
    env.get("PATH").startsWith(join(root, "app", "resources", "runtime", "bin") + ";"),
    "PATH prefix",
  );
  assert.equal(env.has("ELECTRON_RUN_AS_NODE"), false, "inherited var removed");
  assert.equal(env.has("DSH_PROFILE"), false, "inherited var removed");
  assert.ok(
    dumpText.includes('ARGS=--user-data-dir="' + join(root, "user-data") + '"'),
    "user-data arg in: " + dumpText.split(/\r?\n/).filter(function (l) { return l.startsWith("ARGS="); }).join(" | "),
  );
  const log = readFileSync(join(root, "temp", "launcher.log"), "utf8");
  assert.ok(log.includes("start "), "log start line");
  assert.ok(log.includes("pid "), "log pid line");
});

test("launch.ini 的 ExtraArgs 追加到子进程参数", () => {
  const root = join(work, "root-b");
  const fake = join(work, "fake.bat");
  const dump = join(work, "env-b.txt");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "launch.ini"),
    "; comment\n# comment\nExtraArgs=--foo=bar --baz\n",
  );
  const res = runLauncher(
    launcherExe,
    ["--test-mode", "--root=" + root, "--test-exe=" + fake],
    { FAKE_OUT: dump },
  );
  assert.equal(res.status, 0, res.stderr);
  const text = readFileSync(dump, "utf8");
  assert.ok(text.includes("--foo=bar --baz"), "extra args appended");
});

test("目标缺失时 test-mode 退出码 1 且不弹窗", () => {
  const root = join(work, "root-empty");
  const res = runLauncher(launcherExe, ["--test-mode", "--root=" + root], {});
  assert.equal(res.status, 1);
  const log = readFileSync(join(root, "temp", "launcher.log"), "utf8");
  assert.ok(log.includes("missing target"), "log missing target");
});

test("无 --test-mode 时拒绝 --test-exe 覆盖", () => {
  const root = join(work, "root-c");
  const fake = join(work, "fake.bat");
  const dump = join(work, "env-c.txt");
  const res = runLauncher(
    launcherExe,
    ["--root=" + root, "--test-exe=" + fake],
    { FAKE_OUT: dump },
  );
  assert.equal(res.status, 1);
  assert.equal(existsSync(dump), false, "fake must not run without --test-mode");
  const log = readFileSync(join(root, "temp", "launcher.log"), "utf8");
  assert.ok(log.includes("refused --test-exe without --test-mode"));
});

test("两次构建产物字节一致（可复现）", () => {
  const dirA = join(work, "repro-a");
  const dirB = join(work, "repro-b");
  const a = join(dirA, "repro.exe");
  const b = join(dirB, "repro.exe");
  buildLauncher({ out: a });
  buildLauncher({ out: b });
  assert.equal(sha256(a), sha256(b));
});
