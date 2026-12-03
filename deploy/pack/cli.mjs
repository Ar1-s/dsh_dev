#!/usr/bin/env node
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ScanError } from "./lib/errors.mjs";
import { loadLock } from "./lib/lock.mjs";
import { scanLock } from "./lib/preflight.mjs";

const PACK_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_VENDOR = join(PACK_DIR, "vendor");

const USAGE = [
  "usage:",
  "  node deploy/pack/cli.mjs scan --lock <path> [--vendor <dir>] [--json]",
  "",
  "scan validates a release lock and prints the plugin table without writing files.",
  "",
  "  --lock <path>    path to release/plugins.lock.json",
  "  --vendor <dir>   vendor directory (default: deploy/pack/vendor)",
  "  --json           print the report as JSON",
].join("\n");

function usageError(message) {
  if (message) console.error("scan: " + message);
  console.error(USAGE);
  return 2;
}

function parseScanArgs(args) {
  const options = { lock: null, vendor: DEFAULT_VENDOR, json: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--lock" || arg === "--vendor") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(arg + " requires a value");
      }
      options[arg.slice(2)] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--lock=")) {
      options.lock = arg.slice("--lock=".length);
      continue;
    }
    if (arg.startsWith("--vendor=")) {
      options.vendor = arg.slice("--vendor=".length);
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    throw new UsageError("unknown option: " + arg);
  }
  return options;
}

class UsageError extends Error {}

function formatSource(source) {
  if (source.type === "builtin") return "builtin:" + source.ref;
  return "file:" + source.ref + " sha256=" + source.sha256;
}

function formatClient(client) {
  if (client === "builtin") return "builtin";
  if (client === null) return "-";
  return client.path + " (" + client.platform + ")";
}

function printHuman(report) {
  for (const plugin of report.plugins) {
    if (plugin.skipped) {
      console.log(
        [
          plugin.name + " " + plugin.version,
          "source=" + formatSource(plugin.source),
          "license=-",
          "engines=-",
          "size=-",
          "client=-",
          "pythonDeps=-",
          "enabled=false (skipped)",
        ].join("  "),
      );
      continue;
    }
    console.log(
      [
        plugin.name + " " + plugin.version,
        "source=" + formatSource(plugin.source),
        "license=" + plugin.license,
        "engines=dsh:" + plugin.engines.dsh + ",node:" + plugin.engines.node,
        "size=" + plugin.sizeBytes + "B",
        "client=" + formatClient(plugin.client),
        "pythonDeps=" +
          (plugin.pythonDeps.length > 0 ? plugin.pythonDeps.join(", ") : "-"),
      ].join("  "),
    );
  }
  const checked = report.plugins.filter((plugin) => !plugin.skipped).length;
  const skipped = report.plugins.length - checked;
  console.log(
    "scan: " +
      checked +
      " plugin(s) OK" +
      (skipped > 0 ? ", " + skipped + " skipped" : "") +
      " (internalOnly=" +
      report.internalOnly +
      ")",
  );
}

async function main(argv) {
  if (argv.length === 0) return usageError("missing command");
  if (argv[0] === "--help" || argv[0] === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (argv[0] !== "scan") {
    return usageError("unknown command: " + argv[0]);
  }

  let options;
  try {
    options = parseScanArgs(argv.slice(1));
  } catch (error) {
    if (error instanceof UsageError) return usageError(error.message);
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (!options.lock) return usageError("--lock is required");
  if (options.vendor === "") return usageError("--vendor must not be empty");

  try {
    const lock = await loadLock(resolve(process.cwd(), options.lock));
    const { report, errors, warnings } = await scanLock(lock, {
      vendorDir: resolve(process.cwd(), options.vendor),
    });
    for (const warning of warnings) {
      console.error("scan: warning: " + warning);
    }
    if (errors.length > 0) {
      for (const message of errors) console.error("scan: " + message);
      console.error(
        "scan: " + errors.length + " blocking issue(s); no files written",
      );
      return 1;
    }
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else printHuman(report);
    return 0;
  } catch (error) {
    if (error instanceof ScanError) {
      for (const message of error.messages) console.error("scan: " + message);
      console.error("scan: lock rejected; no files written");
      return 1;
    }
    console.error("scan: internal error: " + (error.stack || error));
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
