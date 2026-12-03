import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { digestProfileFiles, renderSha256Sums, sha256Hex } from "./digest.mjs";
import { PackError } from "./errors.mjs";
import { buildInstallManifest } from "./manifest.mjs";
import { assertNoCiphertext, preparePayload } from "./payload.mjs";
import { scanLock } from "./preflight.mjs";
import { assertReleaseBaseVersion } from "./release.mjs";

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function isSameOrInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function fixDeterministicTimes(root) {
  const files = [];
  const dirs = [];
  async function walk(dir) {
    for (const dirent of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        dirs.push(path);
        await walk(path);
      } else if (dirent.isFile()) {
        files.push(path);
      } else {
        throw new PackError("payload contains a non-regular entry: " + path);
      }
    }
  }
  await walk(root);
  dirs.push(root);
  for (const file of files) await utimes(file, 0, 0);
  dirs.sort((left, right) => right.length - left.length);
  for (const dir of dirs) await utimes(dir, 0, 0);
}

export async function buildPayload({ lock, vendorDir, outDir, cwd, installer }) {
  assertReleaseBaseVersion(lock.baseVersion);

  const resolvedOut = resolve(outDir);
  const resolvedCwd = resolve(cwd);
  if (isSameOrInside(resolvedOut, resolvedCwd)) {
    throw new PackError(
      "refusing to build into the working directory or one of its ancestors; choose a dedicated --out directory",
    );
  }

  const { report, errors, warnings } = await scanLock(lock, { vendorDir });
  if (errors.length > 0) throw new PackError(errors);

  const prepared = await preparePayload({ report, vendorDir });
  const profileDigest = digestProfileFiles(prepared.profileFiles);
  const manifest = buildInstallManifest({
    baseVersion: lock.baseVersion,
    report,
    profileDigest,
    ...(installer ? { installer } : {}),
  });

  const payload = new Map();
  for (const [path, data] of prepared.files) {
    payload.set("profile/" + path, data);
  }
  payload.set(
    "plugins.lock.json",
    Buffer.from(JSON.stringify(lock, null, 2) + "\n", "utf8"),
  );
  payload.set(
    "install-manifest.json",
    Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8"),
  );

  const paths = [...payload.keys()].sort();
  const sums = renderSha256Sums(
    paths.map((path) => ({ path, sha256: sha256Hex(payload.get(path)) })),
  );

  const parent = dirname(resolvedOut);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, ".dsh-pack-"));

  try {
    for (const path of paths) {
      const data = payload.get(path);
      const destination = join(staging, "payload", ...path.split("/"));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, data);
      await chmod(destination, 0o644).catch(() => {});
      const readBack = await readFile(destination);
      if (sha256Hex(readBack) !== sha256Hex(data)) {
        throw new PackError("payload read-back mismatch: " + path);
      }
      if (!path.endsWith(".tgz")) assertNoCiphertext(path, readBack);
    }

    const sumsPath = join(staging, "sha256sums.txt");
    await writeFile(sumsPath, sums, "utf8");
    await chmod(sumsPath, 0o644).catch(() => {});
    if ((await readFile(sumsPath, "utf8")) !== sums) {
      throw new PackError("sha256sums.txt read-back mismatch");
    }

    await fixDeterministicTimes(staging);

    const hadOut = await exists(resolvedOut);
    const backup = resolvedOut + ".dsh-pack-backup-" + process.pid + "-" + Date.now();
    if (hadOut) {
      if (await exists(backup)) {
        throw new PackError("refusing to overwrite an existing backup path: " + backup);
      }
      await rename(resolvedOut, backup);
    }
    try {
      await rename(staging, resolvedOut);
    } catch (error) {
      if (hadOut) await rename(backup, resolvedOut);
      throw error;
    }
    if (hadOut) await rm(backup, { recursive: true, force: true });
    await utimes(resolvedOut, 0, 0).catch(() => {});

    return {
      outDir: resolvedOut,
      profileDigest,
      warnings,
      fileCount: payload.size + 1,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
