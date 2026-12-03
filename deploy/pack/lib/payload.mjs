import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { sha256Hex, sha512Base64 } from "./digest.mjs";
import { PackError } from "./errors.mjs";
import { validateVendorRef } from "./lock.mjs";
import {
  buildProfilePackageJson,
  MANAGED_UI_BLOCK,
  PROFILE_CORDIS,
  PROFILE_PNPM_WORKSPACE,
  renderPnpmLock,
} from "./profile.mjs";
import { extractTgz } from "./tar.mjs";

const CIPHERTEXT_MARKER = "%TSD-Header-###%";

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

function assertSafeRelativePath(path, label) {
  if (typeof path !== "string" || path.length === 0) {
    throw new PackError(label + " must be a non-empty relative path");
  }
  if (
    path.includes("\\") ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path)
  ) {
    throw new PackError(label + " must be a relative POSIX path: " + path);
  }
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new PackError(
        label + " contains an unsafe path segment: " + path,
      );
    }
  }
}

function assertPackageName(name) {
  if (!PACKAGE_NAME.test(name)) {
    throw new PackError("unsafe package name in the lock: " + JSON.stringify(name));
  }
}

function isExcludedPath(path) {
  return path
    .split("/")
    .some(
      (segment) =>
        segment === "node_modules" ||
        segment === "__pycache__" ||
        segment === ".DS_Store",
    );
}

export function assertNoCiphertext(path, data) {
  if (data.includes(CIPHERTEXT_MARKER)) {
    throw new PackError(
      "payload file is transparently encrypted by the build machine (green-shield?): " +
        path +
        " contains " +
        CIPHERTEXT_MARKER,
    );
  }
}

/**
 * Build the profile file set in memory. The returned Map is keyed by
 * profile-relative POSIX paths; every value is a regular file buffer.
 */
export async function preparePayload({ report, vendorDir }) {
  const packageJson = buildProfilePackageJson(report);
  const files = new Map();

  function put(path, data) {
    assertSafeRelativePath(path, "payload path");
    if (files.has(path)) {
      throw new PackError("duplicate payload path: " + path);
    }
    files.set(path, Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"));
  }

  put("package.json", JSON.stringify(packageJson, null, 2) + "\n");
  put("cordis.patch.yml", MANAGED_UI_BLOCK);
  put("cordis.yml", PROFILE_CORDIS);
  put("pnpm-workspace.yaml", PROFILE_PNPM_WORKSPACE);

  const vendorPlugins = [];
  for (const plugin of report.plugins) {
    if (!plugin.enabled || plugin.source.type !== "file") continue;
    assertPackageName(plugin.name);
    const ref = plugin.source.ref;
    const refError = validateVendorRef(ref);
    if (refError) {
      throw new PackError("invalid vendor ref " + ref + ": " + refError);
    }

    let archive;
    try {
      archive = await readFile(
        join(vendorDir, ...ref.slice("vendor/".length).split("/")),
      );
    } catch (error) {
      if (error.code === "ENOENT") {
        throw new PackError("vendor archive not found: " + ref);
      }
      throw error;
    }
    const actual = sha256Hex(archive);
    if (actual !== plugin.source.sha256) {
      throw new PackError(
        "sha256 mismatch for " +
          ref +
          ": expected " +
          plugin.source.sha256 +
          ", got " +
          actual,
      );
    }
    put(ref, archive);
    vendorPlugins.push({
      name: plugin.name,
      version: plugin.version,
      ref,
      integrity: "sha512-" + sha512Base64(archive),
      engines: {
        dsh: plugin.engines.dsh,
        node: plugin.engines.node,
      },
    });

    const packageDir = "node_modules/" + plugin.name;
    let sawPackageJson = false;
    const entries = extractTgz(archive, plugin.name + "@" + plugin.version);
    for (const [entryPath, data] of entries) {
      if (isExcludedPath(entryPath)) continue;
      assertSafeRelativePath(entryPath, "vendor file");
      if (entryPath === "package.json") sawPackageJson = true;
      put(packageDir + "/" + entryPath, data);
    }
    if (!sawPackageJson) {
      throw new PackError("vendor archive is missing package.json: " + ref);
    }
  }

  const pnpmLock = renderPnpmLock(vendorPlugins);
  put("pnpm-lock.yaml", pnpmLock);

  for (const [path, data] of files) {
    if (!path.endsWith(".tgz")) assertNoCiphertext(path, data);
  }

  const profileFiles = [...files.entries()]
    .map(([path, data]) => ({
      path,
      size: data.length,
      sha256: sha256Hex(data),
    }))
    .sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );

  return {
    packageJson,
    cordisPatch: MANAGED_UI_BLOCK,
    cordis: PROFILE_CORDIS,
    pnpmWorkspace: PROFILE_PNPM_WORKSPACE,
    pnpmLock,
    files,
    profileFiles,
  };
}
