import { INSTALLER, RELEASE_VERSION } from "./release.mjs";

export function sizeMB(sizeBytes) {
  return Math.round((sizeBytes / (1024 * 1024)) * 10) / 10;
}

export function buildInstallManifest({ baseVersion, report, profileDigest, installer = INSTALLER }) {
  const plugins = report.plugins
    .filter((plugin) => plugin.enabled)
    .map((plugin) => ({
      name: plugin.name,
      version: plugin.version,
      source: { ...plugin.source },
      license: plugin.license,
      engines: { ...plugin.engines },
      sizeMB: sizeMB(plugin.sizeBytes),
      enabled: true,
      pythonDeps: [...plugin.pythonDeps],
    }));

  return {
    schemaVersion: 1,
    release: RELEASE_VERSION,
    baseVersion,
    installer: { ...installer },
    profileDigest,
    plugins,
    internalOnly: true,
  };
}
