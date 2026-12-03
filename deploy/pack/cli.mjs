#!/usr/bin/env node
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { buildPayload } from "./lib/build.mjs";
import { PackError, ScanError } from "./lib/errors.mjs";
import { loadLock } from "./lib/lock.mjs";
import { createPlan } from "./lib/plan.mjs";
import { scanLock } from "./lib/preflight.mjs";

const PACK_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_VENDOR = join(PACK_DIR, "vendor");
const COMMANDS = ["scan", "plan", "build"];

const USAGE = [
  "usage:",
  "  node deploy/pack/cli.mjs scan --lock <path> [--vendor <dir>] [--json]",
  "  node deploy/pack/cli.mjs plan --lock <path> --out <plan.json> [--vendor <dir>] [--json] [--yes]",
  "  node deploy/pack/cli.mjs build --lock <path> --out <dir> --offline [--vendor <dir>]",
  "",
  "scan validates a release lock and prints the plugin table without writing files.",
  "plan validates the lock and writes the deterministic build plan.",
  "build writes payload/ and sha256sums.txt for the installer.",
  "",
  "  --lock <path>    path to release/plugins.lock.json",
  "  --vendor <dir>   vendor directory (default: deploy/pack/vendor)",
  "  --out <path>     plan file (plan) or output directory (build)",
  "  --json           print the report/plan as JSON (scan/plan)",
  "  --yes            confirm plan without an interactive prompt",
  "  --offline        required for build; the builder never uses the network",
].join("\n");

class UsageError extends Error {}

function usageError(command, message) {
  if (message) console.error(command + ": " + message);
  console.error(USAGE);
  return 2;
}

function parseArgs(command, args) {
  const options = {
    lock: null,
    vendor: DEFAULT_VENDOR,
    out: null,
    json: false,
    yes: false,
    offline: false,
    help: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--json") {
      if (command === "build") throw new UsageError("unknown option: " + arg);
      options.json = true;
      continue;
    }
    if (arg === "--yes") {
      if (command !== "plan") throw new UsageError("unknown option: " + arg);
      options.yes = true;
      continue;
    }
    if (arg === "--offline") {
      if (command !== "build") throw new UsageError("unknown option: " + arg);
      options.offline = true;
      continue;
    }
    if (arg === "--lock" || arg === "--vendor" || arg === "--out") {
      if (arg === "--out" && command === "scan") {
        throw new UsageError("unknown option: " + arg);
      }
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
    if (arg.startsWith("--out=")) {
      if (command === "scan") throw new UsageError("unknown option: " + arg);
      options.out = arg.slice("--out=".length);
      continue;
    }
    throw new UsageError("unknown option: " + arg);
  }

  return options;
}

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

async function writePlan(path, plan) {
  await mkdir(dirname(path), { recursive: true });
  const text = JSON.stringify(plan, null, 2) + "\n";
  const temp = path + ".tmp-" + process.pid + "-" + Date.now();
  try {
    await writeFile(temp, text, "utf8");
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function confirm(message) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(message)).trim());
  } finally {
    rl.close();
  }
}

function reportCommandError(command, error, noun) {
  if (error instanceof ScanError) {
    for (const message of error.messages) {
      console.error(command + ": " + message);
    }
    console.error(command + ": lock rejected; no " + noun + " written");
    return 1;
  }
  if (error instanceof PackError) {
    for (const message of error.messages) {
      console.error(command + ": " + message);
    }
    console.error(
      command +
        ": " +
        error.messages.length +
        " blocking issue(s); no " +
        noun +
        " written",
    );
    return 1;
  }
  console.error(command + ": internal error: " + (error.stack || error));
  return 1;
}

async function runScanCommand(options) {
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
    return reportCommandError("scan", error, "files");
  }
}

async function runPlanCommand(options) {
  const cwd = process.cwd();
  const lockPath = resolve(cwd, options.lock);
  const outPath = resolve(cwd, options.out);

  try {
    const lock = await loadLock(lockPath);
    const plan = await createPlan({
      lock,
      lockPath,
      vendorDir: resolve(cwd, options.vendor),
    });

    if (!options.yes) {
      const accepted = await confirm(
        "plan: write " +
          outPath +
          " (" +
          plan.plugins.length +
          " plugins, " +
          plan.profileDigest +
          ")? [y/N] ",
      );
      if (!accepted) {
        console.error("plan: cancelled; no plan written");
        return 1;
      }
    }

    for (const warning of plan.warnings) {
      console.error("plan: warning: " + warning);
    }
    await writePlan(outPath, plan);
    if (options.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log("plan: wrote " + outPath);
      console.log(
        "plan: " +
          plan.plugins.length +
          " plugin(s), profileDigest " +
          plan.profileDigest,
      );
    }
    return 0;
  } catch (error) {
    return reportCommandError("plan", error, "plan");
  }
}

async function runBuildCommand(options) {
  const cwd = process.cwd();
  try {
    const lock = await loadLock(resolve(cwd, options.lock));
    const result = await buildPayload({
      lock,
      vendorDir: resolve(cwd, options.vendor),
      outDir: resolve(cwd, options.out),
      cwd,
    });
    for (const warning of result.warnings) {
      console.error("build: warning: " + warning);
    }
    console.log("build: wrote " + result.outDir);
    console.log(
      "build: " +
        result.fileCount +
        " file(s), profileDigest " +
        result.profileDigest,
    );
    return 0;
  } catch (error) {
    return reportCommandError("build", error, "payload");
  }
}

async function main(argv) {
  if (argv.length === 0) return usageError("pack", "missing command");
  if (argv[0] === "--help" || argv[0] === "-h") {
    console.log(USAGE);
    return 0;
  }

  const command = argv[0];
  if (!COMMANDS.includes(command)) {
    return usageError("pack", "unknown command: " + command);
  }

  let options;
  try {
    options = parseArgs(command, argv.slice(1));
  } catch (error) {
    if (error instanceof UsageError) return usageError(command, error.message);
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (!options.lock) return usageError(command, "--lock is required");
  if (options.vendor === "") {
    return usageError(command, "--vendor must not be empty");
  }
  if (command === "plan" || command === "build") {
    if (!options.out) return usageError(command, "--out is required");
  }
  if (command === "build" && !options.offline) {
    return usageError(command, "--offline is required");
  }
  if (command === "plan" && !options.yes && !process.stdin.isTTY) {
    return usageError(
      command,
      "--yes is required when stdin is not a TTY",
    );
  }

  if (command === "scan") return runScanCommand(options);
  if (command === "plan") return runPlanCommand(options);
  return runBuildCommand(options);
}

process.exitCode = await main(process.argv.slice(2));
