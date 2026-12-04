import { randomBytes } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildPayload } from "../../pack/lib/build.mjs";
import { PackError } from "../../pack/lib/errors.mjs";
import { INSTALLER, RELEASE_VERSION } from "../../pack/lib/release.mjs";
import { buildWrapper } from "../../wrapper/build.mjs";
import {
  buildVersionJson,
  NOTICE_FILE,
  README_FILE,
  renderNotice,
  renderReadme,
  SUMS_FILE,
  SUPPORT_SCRIPTS,
  VERSION_FILE,
  WRAPPER_FILE,
} from "./docs.mjs";
import {
  scanRelease,
  sha256File,
  toPosix,
  walkReleaseFiles,
} from "./leak.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPTS = join(HERE, "..", "scripts");
const DEFAULT_COMPANY = "<公司>";
const CHECKSUM_FILE_COUNT = 1;

function isSameOrInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function sameInstallerMetadata(left, right) {
  return (
    String(left.file) === String(right.file) &&
    Number(left.size) === Number(right.size) &&
    String(left.sha256).toLowerCase() === String(right.sha256).toLowerCase() &&
    String(left.signer) === String(right.signer) &&
    String(left.notAfter) === String(right.notAfter)
  );
}

function assertInstallerAllowed(installer, testMode) {
  if (testMode || sameInstallerMetadata(installer, INSTALLER)) return;
  throw new PackError(
    "installer metadata differs from the pinned official installer; " +
      "custom metadata is only allowed with testMode=true",
  );
}

function assertInstallerMetadata(installer) {
  if (!installer || typeof installer !== "object") {
    throw new PackError("installer metadata is required");
  }
  const file = String(installer.file || "");
  if (!/^official\/[^/]+$/.test(file)) {
    throw new PackError(
      "installer.file must be a single file under official/: " + file,
    );
  }
  if (!Number.isSafeInteger(installer.size) || installer.size <= 0) {
    throw new PackError("installer.size must be a positive integer");
  }
  if (!/^[0-9a-f]{64}$/i.test(String(installer.sha256 || ""))) {
    throw new PackError("installer.sha256 must be a SHA-256 hex digest");
  }
  if (!installer.signer || !installer.notAfter) {
    throw new PackError("installer.signer and installer.notAfter are required");
  }
}

async function verifyOfficialInstaller(path, installer) {
  const info = await stat(path).catch((error) => {
    if (error.code === "ENOENT") {
      throw new PackError("official installer not found: " + path);
    }
    throw error;
  });
  if (!info.isFile()) {
    throw new PackError("official installer is not a file: " + path);
  }
  if (basename(path) !== basename(installer.file)) {
    throw new PackError(
      "official installer file name " +
        basename(path) +
        " does not match installer.file " +
        installer.file,
    );
  }
  if (info.size !== installer.size) {
    throw new PackError(
      "official installer size mismatch: expected " +
        installer.size +
        ", got " +
        info.size,
    );
  }
  const digest = await sha256File(path);
  if (digest.toLowerCase() !== installer.sha256.toLowerCase()) {
    throw new PackError(
      "official installer SHA-256 mismatch: expected " +
        installer.sha256.toLowerCase() +
        ", got " +
        digest,
    );
  }
}

async function copySupportScripts(staging, scriptsDir) {
  for (const name of SUPPORT_SCRIPTS) {
    const source = join(scriptsDir, name);
    if (!(await exists(source))) {
      throw new PackError("support script not found: " + source);
    }
    await copyFile(source, join(staging, name));
  }
}

async function countExpectedLayout(staging, installer) {
  const required = [
    WRAPPER_FILE,
    installer.file,
    join("payload", "install-manifest.json"),
    join("payload", "plugins.lock.json"),
    join("payload", "profile", "cordis.patch.yml"),
    NOTICE_FILE,
    README_FILE,
    VERSION_FILE,
    SUMS_FILE,
    ...SUPPORT_SCRIPTS,
  ];
  const missing = [];
  for (const path of required) {
    if (!(await exists(join(staging, path)))) missing.push(toPosix(path));
  }
  if (missing.length > 0) {
    throw new PackError(missing.map((path) => "missing release file: " + path));
  }
}

export function renderFullSha256Sums(entries) {
  return (
    [...entries]
      .sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      )
      .map((entry) => entry.sha256 + "  " + entry.path)
      .join("\n") + "\n"
  );
}

async function writeFullSha256Sums(staging) {
  const files = await walkReleaseFiles(staging);
  const entries = [];
  for (const path of files) {
    const rel = toPosix(relative(staging, path));
    if (rel === SUMS_FILE) continue;
    entries.push({ path: rel, sha256: await sha256File(path) });
  }
  const text = renderFullSha256Sums(entries);
  await writeFile(join(staging, SUMS_FILE), text, "utf8");
  return {
    text,
    count: entries.length,
    fileCount: entries.length + CHECKSUM_FILE_COUNT,
  };
}

export async function verifySha256Sums(root) {
  const sumsPath = join(root, SUMS_FILE);
  const text = await readFile(sumsPath, "utf8");
  const expected = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (line === "") continue;
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match) throw new PackError("malformed " + SUMS_FILE + " line: " + line);
    expected.set(match[2], match[1]);
  }
  const files = await walkReleaseFiles(root);
  const actual = new Map();
  for (const path of files) {
    const rel = toPosix(relative(root, path));
    if (rel === SUMS_FILE) continue;
    actual.set(rel, await sha256File(path));
  }
  const missing = [...expected.keys()].filter((path) => !actual.has(path));
  const extra = [...actual.keys()].filter((path) => !expected.has(path));
  const mismatched = [...expected.keys()].filter(
    (path) => actual.has(path) && actual.get(path) !== expected.get(path),
  );
  if (missing.length || extra.length || mismatched.length) {
    const messages = [];
    for (const path of missing) messages.push(SUMS_FILE + ": missing entry " + path);
    for (const path of extra) messages.push(SUMS_FILE + ": unlisted file " + path);
    for (const path of mismatched) messages.push(SUMS_FILE + ": hash mismatch " + path);
    throw new PackError(messages);
  }
  return { count: actual.size };
}

export async function verifyRelease({
  dir,
  installer = { ...INSTALLER },
  testMode = false,
}) {
  assertInstallerMetadata(installer);
  assertInstallerAllowed(installer, testMode);
  const root = resolve(dir);
  const info = await stat(root).catch((error) => {
    if (error.code === "ENOENT") {
      throw new PackError("release directory not found: " + root);
    }
    throw error;
  });
  if (!info.isDirectory()) {
    throw new PackError("release path is not a directory: " + root);
  }

  await scanRelease(root, { officialInstaller: installer.file });
  const sums = await verifySha256Sums(root);
  await countExpectedLayout(root, installer);

  let version;
  let manifest;
  try {
    version = JSON.parse(await readFile(join(root, VERSION_FILE), "utf8"));
    manifest = JSON.parse(
      await readFile(join(root, "payload", "install-manifest.json"), "utf8"),
    );
  } catch (error) {
    throw new PackError("cannot parse release metadata: " + (error.message || error));
  }

  const problems = [];
  if (version.schemaVersion !== 1) problems.push("version.json schemaVersion is not 1");
  if (version.release !== RELEASE_VERSION) {
    problems.push("version.json release is " + version.release + ", expected " + RELEASE_VERSION);
  }
  if (!version.baseVersion || version.baseVersion !== manifest.baseVersion) {
    problems.push("version.json baseVersion does not match install-manifest.json");
  }
  if (version.profileDigest !== manifest.profileDigest) {
    problems.push("version.json profileDigest does not match install-manifest.json");
  }
  if (manifest.schemaVersion !== 1) {
    problems.push("install-manifest.json schemaVersion is not 1");
  }
  if (manifest.release !== version.release) {
    problems.push("install-manifest.json release does not match version.json");
  }
  if (manifest.internalOnly !== true) {
    problems.push("install-manifest.json internalOnly is not true");
  }
  for (const [label, value] of [
    ["file", installer.file],
    ["size", installer.size],
    ["sha256", installer.sha256.toLowerCase()],
  ]) {
    if (String(manifest.installer?.[label]).toLowerCase() !== String(value).toLowerCase()) {
      problems.push(
        "install-manifest.json installer." +
          label +
          " does not match the pinned installer",
      );
    }
  }
  for (const [label, value] of [
    ["file", installer.file],
    ["size", installer.size],
    ["sha256", installer.sha256.toLowerCase()],
  ]) {
    if (String(version.installer?.[label]).toLowerCase() !== String(value).toLowerCase()) {
      problems.push("version.json installer." + label + " does not match the pinned installer");
    }
  }
  const wrapperSha256 = await sha256File(join(root, WRAPPER_FILE));
  if (version.wrapper?.file !== WRAPPER_FILE) {
    problems.push("version.json wrapper.file does not match " + WRAPPER_FILE);
  }
  if (String(version.wrapper?.sha256).toLowerCase() !== wrapperSha256) {
    problems.push("version.json wrapper.sha256 does not match the wrapper file");
  }
  if (problems.length > 0) throw new PackError(problems);

  return {
    outDir: root,
    fileCount: sums.count + CHECKSUM_FILE_COUNT,
    wrapperSha256,
  };
}

async function fixDeterministicTimes(root) {
  const files = [];
  const dirs = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.push(path);
        await walk(path);
      } else if (entry.isFile()) {
        files.push(path);
      } else {
        throw new PackError("release bundle contains a non-regular entry: " + path);
      }
    }
  }
  await walk(root);
  dirs.push(root);
  for (const file of files) await utimes(file, 0, 0);
  dirs.sort((left, right) => right.length - left.length);
  for (const dir of dirs) await utimes(dir, 0, 0);
}

async function replaceDirectory(staging, outDir) {
  const hadOut = await exists(outDir);
  const backup = outDir + ".dsh-release-backup-" + process.pid + "-" + Date.now();
  if (hadOut) {
    if (await exists(backup)) {
      throw new PackError("refusing to overwrite an existing backup path: " + backup);
    }
    await rename(outDir, backup);
  }
  try {
    await rename(staging, outDir);
  } catch (error) {
    if (hadOut) await rename(backup, outDir);
    throw error;
  }
  if (hadOut) await rm(backup, { recursive: true, force: true });
  await utimes(outDir, 0, 0).catch(() => {});
}

export async function buildRelease({
  lock,
  vendorDir,
  outDir,
  officialInstaller,
  installer = { ...INSTALLER },
  wrapperExe = null,
  scriptsDir = DEFAULT_SCRIPTS,
  company = DEFAULT_COMPANY,
  cwd = process.cwd(),
  csc,
  testMode = false,
}) {
  assertInstallerMetadata(installer);
  assertInstallerAllowed(installer, testMode);
  const resolvedOut = resolve(outDir);
  if (isSameOrInside(resolvedOut, resolve(cwd))) {
    throw new PackError(
      "refusing to write the release into the working directory or one of its ancestors",
    );
  }
  await verifyOfficialInstaller(officialInstaller, installer);

  const parent = dirname(resolvedOut);
  await mkdir(parent, { recursive: true });
  const staging = join(
    parent,
    ".dsh-release-" + process.pid + "-" + Date.now() + "-" + randomBytes(4).toString("hex"),
  );

  try {
    const payload = await buildPayload({
      lock,
      vendorDir,
      outDir: staging,
      cwd,
      installer,
    });

    const officialTarget = join(staging, ...installer.file.split("/"));
    await mkdir(dirname(officialTarget), { recursive: true });
    await copyFile(officialInstaller, officialTarget);
    if ((await sha256File(officialTarget)) !== installer.sha256.toLowerCase()) {
      throw new PackError("official installer copy read-back mismatch");
    }

    const wrapperTarget = join(staging, WRAPPER_FILE);
    if (wrapperExe) {
      await copyFile(wrapperExe, wrapperTarget);
    } else {
      await buildWrapper({ out: wrapperTarget, csc });
    }
    const wrapperSha256 = await sha256File(wrapperTarget);

    const notice = renderNotice({
      release: RELEASE_VERSION,
      baseVersion: lock.baseVersion,
      installer,
      company,
    });
    const readme = renderReadme({
      release: RELEASE_VERSION,
      baseVersion: lock.baseVersion,
      installer,
      company,
    });
    const versionJson = buildVersionJson({
      release: RELEASE_VERSION,
      baseVersion: lock.baseVersion,
      profileDigest: payload.profileDigest,
      installer,
      wrapperSha256,
    });
    await writeFile(join(staging, NOTICE_FILE), notice, "utf8");
    await writeFile(join(staging, README_FILE), readme, "utf8");
    await writeFile(join(staging, VERSION_FILE), versionJson, "utf8");
    await copySupportScripts(staging, scriptsDir);

    await rm(join(staging, SUMS_FILE), { force: true });
    await scanRelease(staging, { officialInstaller: installer.file });
    const sums = await writeFullSha256Sums(staging);
    await verifySha256Sums(staging);
    await countExpectedLayout(staging, installer);
    await fixDeterministicTimes(staging);
    await replaceDirectory(staging, resolvedOut);

    return {
      outDir: resolvedOut,
      profileDigest: payload.profileDigest,
      fileCount: sums.fileCount,
      wrapperSha256,
      warnings: payload.warnings,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
