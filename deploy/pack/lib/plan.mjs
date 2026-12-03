import { readFile } from "node:fs/promises";

import { digestProfileFiles, sha256Hex } from "./digest.mjs";
import { PackError } from "./errors.mjs";
import { sizeMB } from "./manifest.mjs";
import { preparePayload } from "./payload.mjs";
import { scanLock } from "./preflight.mjs";
import {
  assertReleaseBaseVersion,
  INSTALLER,
  RELEASE_VERSION,
} from "./release.mjs";

export async function createPlan({ lock, lockPath, vendorDir }) {
  assertReleaseBaseVersion(lock.baseVersion);

  const { report, errors, warnings } = await scanLock(lock, { vendorDir });
  if (errors.length > 0) throw new PackError(errors);

  const prepared = await preparePayload({ report, vendorDir });
  const profileDigest = digestProfileFiles(prepared.profileFiles);
  const lockText = JSON.stringify(lock, null, 2) + "\n";

  const plugins = report.plugins
    .filter((plugin) => plugin.enabled)
    .map((plugin) => {
      const prefix = "node_modules/" + plugin.name + "/";
      const files =
        plugin.source.type === "file"
          ? prepared.profileFiles
              .filter((file) => file.path.startsWith(prefix))
              .map((file) => ({
                path: file.path.slice(prefix.length),
                size: file.size,
                sha256: file.sha256,
              }))
          : [];
      return {
        name: plugin.name,
        version: plugin.version,
        source: { ...plugin.source },
        license: plugin.license,
        engines: { ...plugin.engines },
        sizeBytes: plugin.sizeBytes,
        sizeMB: sizeMB(plugin.sizeBytes),
        pythonDeps: [...plugin.pythonDeps],
        files,
      };
    });

  return {
    schemaVersion: 1,
    release: RELEASE_VERSION,
    baseVersion: lock.baseVersion,
    installer: { ...INSTALLER },
    lock: {
      sourceSha256: sha256Hex(await readFile(lockPath)),
      payloadSha256: sha256Hex(Buffer.from(lockText, "utf8")),
    },
    profile: {
      packageJson: prepared.packageJson,
      cordisPatch: prepared.cordisPatch,
      cordis: prepared.cordis,
      pnpmWorkspace: prepared.pnpmWorkspace,
      pnpmLock: prepared.pnpmLock,
    },
    plugins,
    profileDigest,
    profileFiles: prepared.profileFiles,
    outputs: {
      payload: "payload",
      sums: "sha256sums.txt",
    },
    warnings,
  };
}
