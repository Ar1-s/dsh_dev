import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
export const CLI = resolve(HERE, "../../cli.mjs");

export const BASE = "0.2.2-rc.5";
export const BUILTIN = [
  {
    name: "@deepseek-ai/dsh-base",
    source: { type: "builtin", ref: "desktop:0.2.2-rc.5" },
    version: "0.2.2-rc.5",
    enabled: true,
  },
  {
    name: "@deepseek-ai/dsh-web-app",
    source: { type: "builtin", ref: "desktop:0.2.2-rc.5" },
    version: "0.2.2-rc.5",
    enabled: true,
  },
];

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function octal(value, width) {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function tarHeader(name, size) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write(octal(0o644, 8), 100);
  header.write(octal(0, 8), 108);
  header.write(octal(0, 8), 116);
  header.write(octal(size, 12), 124);
  header.write(octal(0, 12), 136);
  header.fill(0x20, 148, 156);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return header;
}

/** Build a deterministic npm-pack-shaped .tgz in memory. */
export function createTgz(files) {
  const chunks = [];
  for (const [path, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    chunks.push(tarHeader("package/" + path, data.length), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

export function laserPackage(overrides = {}) {
  const pkg = {
    name: "@local/dsh-laser-report",
    version: "0.2.0",
    license: "UNLICENSED",
    engines: { dsh: ">=0.2.2-rc.5", node: ">=22" },
    dsh: {
      client: { platform: "web" },
      pythonDeps: ["openpyxl>=3.1.5", "Pillow>=12.3.0"],
    },
    exports: { ".": "./index.js", "./client": "./client.js" },
    ...overrides,
  };
  return {
    "package.json": JSON.stringify(pkg, null, 2) + "\n",
    "client.js":
      'window.__ModuleLoader__.load({ id: "@local/dsh-laser-report", factory: () => ({}) });\n',
    "index.js": "exports.name = \"laser\";\n",
  };
}

export async function createProject() {
  const root = await mkdtemp(join(tmpdir(), "dsh-pack-test-"));
  const vendor = join(root, "vendor");
  await mkdir(vendor, { recursive: true });
  const guard = join(root, "network-guard.cjs");
  await writeFile(guard, NETWORK_GUARD);
  return { root, vendor, guard };
}

export async function addTgz(project, filename, files) {
  const data = createTgz(files);
  await writeFile(join(project.vendor, filename), data);
  return {
    ref: "vendor/" + filename,
    sha256: sha256(data),
    sha512Base64: createHash("sha512").update(data).digest("base64"),
    sizeBytes: data.length,
  };
}

export function validLock(laser, overrides = {}, fileVersion = "0.2.0") {
  return {
    schemaVersion: 1,
    baseVersion: BASE,
    plugins: [
      ...BUILTIN.map((entry) => ({ ...entry, source: { ...entry.source } })),
      {
        name: "@local/dsh-laser-report",
        source: {
          type: "file",
          ref: laser.ref,
          sha256: laser.sha256,
        },
        version: fileVersion,
        enabled: true,
      },
    ],
    ...overrides,
  };
}

export async function writeLock(project, lock, name = "plugins.lock.json") {
  const path = join(project.root, name);
  await writeFile(path, JSON.stringify(lock, null, 2) + "\n");
  return path;
}

export function runCli(project, args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: project.root,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: [
        process.env.NODE_OPTIONS,
        '--require "' + project.guard.replaceAll("\\", "/") + '"',
      ]
        .filter(Boolean)
        .join(" "),
      ...env,
    },
  });
}

export function runScan(project, lockPath, args = [], env = {}) {
  return runCli(
    project,
    ["scan", "--lock", lockPath, "--vendor", project.vendor, ...args],
    env,
  );
}

export async function snapshotTree(root) {
  const entries = new Map();
  async function walk(dir) {
    for (const dirent of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        await walk(path);
      } else {
        const info = await stat(path);
        entries.set(path.slice(root.length), {
          size: info.size,
          mtimeMs: info.mtimeMs,
        });
      }
    }
  }
  await walk(root);
  return entries;
}

export async function cleanup(project) {
  await rm(project.root, { recursive: true, force: true });
}

export const NETWORK_GUARD = String.raw`"use strict";
const fail = (what) => {
  throw new Error("network access attempted: " + what);
};
try {
  const net = require("node:net");
  for (const name of ["connect", "createConnection"]) {
    if (typeof net[name] === "function") net[name] = () => fail("net." + name);
  }
  for (const moduleName of ["node:http", "node:https"]) {
    const mod = require(moduleName);
    for (const name of ["request", "get"]) {
      if (typeof mod[name] === "function") mod[name] = () => fail(moduleName + "." + name);
    }
  }
  const tls = require("node:tls");
  if (typeof tls.connect === "function") tls.connect = () => fail("tls.connect");
  const dns = require("node:dns");
  for (const name of ["lookup", "resolve", "resolve4", "resolve6"]) {
    if (typeof dns[name] === "function") dns[name] = () => fail("dns." + name);
  }
  globalThis.fetch = () => fail("fetch");
} catch (error) {
  throw new Error("network guard failed to install: " + error.message);
}
`;
