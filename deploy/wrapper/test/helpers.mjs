import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  addTgz,
  cleanup,
  createProject,
  laserPackage,
  runCli,
  validLock,
  writeLock,
} from "../../pack/test/helpers/fixture.mjs";
import { buildWrapper, findCsc } from "../build.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WRAPPER_ROOT = resolve(HERE, "..");
const OFFICIAL_NAME = "deepseek-harness-0.2.2-rc.5-win-x64.exe";
const TGZ_NAME = "local-dsh-laser-report-0.2.0.tgz";
const SECRET = "SECRET-KEY-MUST-NOT-BE-LOGGED";

export { SECRET };

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export async function sha256File(path) {
  return sha256Hex(await readFile(path));
}

function toPosix(path) {
  return path.split(sep).join("/");
}

export async function walkFiles(root) {
  const files = [];
  async function visit(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error("unexpected symlink: " + full);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  await visit(root);
  return files.sort();
}

export async function digestProfile(root) {
  const files = await walkFiles(root);
  const hash = createHash("sha256");
  for (const file of files) {
    const rel = toPosix(relative(root, file));
    hash.update(Buffer.from(rel, "utf8"));
    hash.update(Buffer.from([0]));
    hash.update(Buffer.from(await sha256File(file), "utf8"));
    hash.update(Buffer.from("\n"));
  }
  return "sha256:" + hash.digest("hex");
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function compileDouble(out, csc) {
  mkdirSyncDirname(out);
  const result = spawnSync(
    csc,
    [
      "/nologo",
      "/target:winexe",
      "/platform:x64",
      "/out:" + out,
      "/r:System.dll",
      join(HERE, "fixtures", "TestDouble.cs"),
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(
      "test double 编译失败：\n" + (result.stdout || "") + (result.stderr || ""),
    );
  }
}

function mkdirSyncDirname(path) {
  mkdirSync(dirname(path), { recursive: true });
}

export async function buildTemplate() {
  const template = await mkdtemp(join(tmpdir(), "dsh-wrapper-template-"));
  const project = await createProject();
  try {
    const laser = await addTgz(project, TGZ_NAME, laserPackage());
    const lockPath = await writeLock(project, validLock(laser));
    const out = join(project.root, "out");
    const result = runCli(project, [
      "build",
      "--lock",
      lockPath,
      "--vendor",
      project.vendor,
      "--out",
      out,
      "--offline",
    ]);
    if (result.status !== 0) {
      throw new Error(
        "payload build 失败：\n" + (result.stdout || "") + (result.stderr || ""),
      );
    }
    await cp(join(out, "payload"), join(template, "payload"), {
      recursive: true,
    });
  } finally {
    await cleanup(project);
  }

  const csc = findCsc();
  buildWrapper({ out: join(template, "prod.exe"), csc });
  buildWrapper({ out: join(template, "test.exe"), testBuild: true, csc });
  compileDouble(join(template, "double.exe"), csc);

  return {
    template,
    payloadDir: join(template, "payload"),
    prodExe: join(template, "prod.exe"),
    testExe: join(template, "test.exe"),
    doubleExe: join(template, "double.exe"),
  };
}

export async function prepareCase(template) {
  const root = await mkdtemp(join(tmpdir(), "dsh-wrapper-test-"));
  const pkg = join(root, "pkg");
  await mkdir(join(pkg, "official"), { recursive: true });
  await cp(template.payloadDir, join(pkg, "payload"), { recursive: true });

  const official = join(pkg, "official", OFFICIAL_NAME);
  await copyFile(template.doubleExe, official);
  const manifestPath = join(pkg, "payload", "install-manifest.json");
  const manifest = await readJson(manifestPath);
  manifest.installer = {
    file: "official/" + OFFICIAL_NAME,
    size: (await stat(official)).size,
    sha256: await sha256File(official),
    signer: "CN=DSH Test Stand-in",
    notAfter: "2099-01-01T00:00:00Z",
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  await copyFile(template.testExe, join(pkg, "Install-DSH-v1.5.exe"));
  await copyFile(template.prodExe, join(pkg, "Install-DSH-v1.5-prod.exe"));

  const dshHome = join(root, "home", ".dsh");
  await mkdir(join(dshHome, "credentials"), { recursive: true });
  await mkdir(join(dshHome, "sessions"), { recursive: true });
  await mkdir(join(dshHome, "workspaces", "ws-1"), { recursive: true });
  await writeFile(join(dshHome, "credentials", "key.txt"), SECRET + "\n");
  await writeFile(
    join(dshHome, "sessions", "session-1.json"),
    "{\"id\":\"session-1\",\"secret\":\"" + SECRET + "\"}\n",
  );
  await writeFile(join(dshHome, "workspaces", "ws-1", "notes.txt"), "user data\n");

  const startMenu = join(root, "startmenu");
  const desktop = join(root, "desktop");
  await mkdir(startMenu, { recursive: true });
  await mkdir(desktop, { recursive: true });
  await writeFile(
    join(startMenu, "DeepSeek Harness.lnk"),
    "official shortcut placeholder\n",
  );

  return {
    root,
    pkg,
    appDir: join(root, "app"),
    appExe: join(root, "app", "DeepSeek Harness.exe"),
    localAppData: join(root, "localappdata"),
    v15: join(root, "localappdata", "DSH-v1.5"),
    profileDir: join(dshHome, "profiles", "desktop"),
    dshHome,
    startMenu,
    desktop,
    startMenuLnk: join(startMenu, "DSH v1.5.lnk"),
    desktopLnk: join(desktop, "DSH v1.5.lnk"),
    manifestPath,
    official,
    standinLog: join(pkg, "official", "standin.log"),
  };
}

export function runWrapper(ctx, options = {}) {
  const binary = options.prod ? "Install-DSH-v1.5-prod.exe" : "Install-DSH-v1.5.exe";
  const args = options.args || [
    "/S",
    "/test-mode",
    "/test-root=" + ctx.root,
  ];
  return spawnSync(join(ctx.pkg, binary), args, {
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, ...(options.env || {}) },
  });
}

export async function standinInvocations(ctx) {
  if (!existsSync(ctx.standinLog)) return [];
  const text = await readFile(ctx.standinLog, "utf8");
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export async function logFiles(ctx) {
  const logsDir = join(ctx.v15, "logs");
  if (!existsSync(logsDir)) return [];
  return (await readdir(logsDir))
    .filter((name) => name.startsWith("install-") && name.endsWith(".log"))
    .sort();
}

export async function installLog(ctx) {
  const files = await logFiles(ctx);
  if (files.length === 0) return "";
  return readFile(join(ctx.v15, "logs", files[0]), "utf8");
}

export async function failureContext(ctx, result) {
  return [
    "exit=" + result.status,
    "stdout=" + (result.stdout || ""),
    "stderr=" + (result.stderr || ""),
    "log=" + (await installLog(ctx)),
  ].join("\n");
}

export async function snapshotUserData(ctx) {
  const snapshot = {};
  for (const sub of ["credentials", "sessions", "workspaces"]) {
    for (const file of await walkFiles(join(ctx.dshHome, sub))) {
      snapshot[sub + "/" + toPosix(relative(join(ctx.dshHome, sub), file))] =
        await readFile(file, "utf8");
    }
  }
  return snapshot;
}

export function readShortcut(lnk) {
  const script =
    "$w = New-Object -ComObject WScript.Shell; " +
    "$s = $w.CreateShortcut($env:LNK); " +
    "[pscustomobject]@{TargetPath=$s.TargetPath;WorkingDirectory=$s.WorkingDirectory;Description=$s.Description;IconLocation=$s.IconLocation} | ConvertTo-Json -Compress";
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", env: { ...process.env, LNK: lnk } },
  );
  if (result.status !== 0) {
    throw new Error(
      "读取快捷方式失败：" + lnk + "\n" + (result.stdout || "") + (result.stderr || ""),
    );
  }
  return JSON.parse(result.stdout.trim().replace(/^\uFEFF/, ""));
}

export async function waitForFile(path, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (existsSync(path)) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  return false;
}

export { OFFICIAL_NAME, TGZ_NAME };
