import { PackError } from "./errors.mjs";
import { validateVendorRef } from "./lock.mjs";
import { PROFILE_NAME, RELEASE_VERSION } from "./release.mjs";

export const PROFILE_BUILTINS = [
  "@deepseek-ai/dsh-base",
  "@deepseek-ai/dsh-web-app",
];

export const PROFILE_CORDIS = [
  "# dsh profile root — an empty entry list. The tree is composed as patches:",
  "# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any",
  "# --patch overlays. Edit cordis.patch.yml, not this file.",
  "[]",
  "",
].join("\n");

export const PROFILE_PNPM_WORKSPACE =
  "packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n";

function yamlScalar(value) {
  const text = String(value);
  if (
    /^[A-Za-z0-9][A-Za-z0-9._:/@+~-]*$/.test(text) &&
    !/^(true|false|null|yes|no)$/i.test(text)
  ) {
    return text;
  }
  return "'" + text.replaceAll("'", "''") + "'";
}

export function renderPnpmLock(plugins) {
  if (plugins.length === 0) {
    throw new PackError("pnpm lockfile needs at least one vendor plugin");
  }
  const sorted = [...plugins].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const lines = [
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    "  autoInstallPeers: false",
    "  excludeLinksFromLockfile: false",
    "",
    "importers:",
    "",
    "  .:",
    "    dependencies:",
  ];
  for (const plugin of sorted) {
    lines.push(
      "      " + yamlScalar(plugin.name) + ":",
      "        specifier: " + yamlScalar("file:./" + plugin.ref),
      "        version: " + yamlScalar("file:" + plugin.ref),
    );
  }
  lines.push("", "packages:", "");
  for (const plugin of sorted) {
    lines.push(
      "  " + yamlScalar(plugin.name + "@file:" + plugin.ref) + ":",
      "    resolution: {integrity: " +
        plugin.integrity +
        ", tarball: " +
        yamlScalar("file:" + plugin.ref) +
        "}",
      "    version: " + yamlScalar(plugin.version),
      "    engines: {dsh: " +
        yamlScalar(plugin.engines.dsh) +
        ", node: " +
        yamlScalar(plugin.engines.node) +
        "}",
    );
  }
  lines.push("", "snapshots:", "");
  for (const plugin of sorted) {
    lines.push("  " + yamlScalar(plugin.name + "@file:" + plugin.ref) + ": {}");
  }
  return lines.join("\n") + "\n";
}

const MANAGED_BEGIN = "# >>> dsh-v1.5 managed UI block（勿手改；升级会替换）";
const MANAGED_END = "# <<< dsh-v1.5 managed UI block";
const MANAGED_UI_ROWS = Object.freeze([
  ["ui-plugin-manager", "@deepseek-ai/dsh-client-ui-plugin-manager"],
  ["ui-schedule", "@deepseek-ai/dsh-client-ui-schedule"],
  ["ui-cordis", "@deepseek-ai/dsh-client-ui-cordis"],
  [
    "ui-account-notifications",
    "@deepseek-ai/dsh-client-ui-account-notifications",
  ],
  ["ui-settings-plugins", "@deepseek-ai/dsh-client-ui-settings-plugins"],
]);

export const MANAGED_UI_BLOCK = (() => {
  const lines = [MANAGED_BEGIN];
  for (const [id, name] of MANAGED_UI_ROWS) {
    lines.push("- id: " + id, "  name: '" + name + "'", "  disabled: true");
  }
  lines.push(MANAGED_END);
  return lines.join("\n") + "\n";
})();

export function buildProfilePackageJson(report) {
  const enabled = report.plugins.filter((plugin) => plugin.enabled);
  for (const name of PROFILE_BUILTINS) {
    if (
      !enabled.some(
        (plugin) => plugin.name === name && plugin.source.type === "builtin",
      )
    ) {
      throw new PackError(
        "profile requires the enabled builtin bundle " + name,
      );
    }
  }

  const filePlugins = enabled.filter(
    (plugin) => plugin.source.type === "file",
  );
  if (filePlugins.length === 0) {
    throw new PackError("profile requires at least one enabled vendor bundle");
  }

  const dependencies = {};
  for (const plugin of filePlugins) {
    const ref = plugin.source.ref;
    const refError = validateVendorRef(ref);
    if (refError) {
      throw new PackError(
        "profile dependency must be a vendor archive: " +
          plugin.name +
          ": " +
          refError,
      );
    }
    dependencies[plugin.name] = "file:./" + ref;
  }

  return {
    name: PROFILE_NAME,
    version: RELEASE_VERSION,
    private: true,
    dsh: {
      profile: {
        bundles: [
          ...PROFILE_BUILTINS,
          ...filePlugins.map((plugin) => plugin.name),
        ],
      },
    },
    dependencies,
  };
}
