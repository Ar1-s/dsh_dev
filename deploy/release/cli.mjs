#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PackError } from "../pack/lib/errors.mjs";
import { loadLock } from "../pack/lib/lock.mjs";
import { buildRelease, verifyRelease } from "./lib/bundle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const DEFAULT_LOCK = resolve(REPO_ROOT, "release", "plugins.lock.json");
const DEFAULT_VENDOR = resolve(REPO_ROOT, "deploy", "pack", "vendor");
const DEFAULT_COMPANY_NAME = "<" + "公司" + ">";

const USAGE = [
  "usage:",
  "  node deploy/release/cli.mjs build --official <installer.exe> --out <dir> --offline [options]",
  "",
  "build assembles a complete DSH v1.5 release directory:",
  "  wrapper, official/, payload/, NOTICE.txt, README, version.json,",
  "  sha256sums.txt and the support scripts.",
  "",
  "  --official <path>  official DeepSeek Harness installer (required)",
  "  --out <dir>        release output directory (required; replaced atomically)",
  "  --lock <path>      release/plugins.lock.json",
  "  --vendor <dir>     vendored plugin directory",
  "  --company <name>   company name in the unofficial statement",
  "  --wrapper <path>   prebuilt wrapper (testing only)",
  "  --installer-metadata <json>  override the pinned installer metadata (testing)",
  "  --test-mode        required with --installer-metadata (testing)",
  "  --offline          required; the builder never uses the network",
  "  --help, -h         show this help",
  "",
  "  node deploy/release/cli.mjs verify --dir <release dir> [options]",
  "",
  "verify re-checks layout, sha256sums.txt, version metadata and rejects",
  "transparently encrypted files (for example a DLP/green-shield header).",
  "",
  "  --dir <dir>        release directory to verify (required)",
  "  --installer-metadata <json>  override the pinned installer metadata (testing)",
  "  --test-mode        required with --installer-metadata (testing)",
].join("\n");

class UsageError extends Error {}

const BUILD_OPTIONS = new Set([
  "help",
  "offline",
  "lock",
  "vendor",
  "out",
  "official",
  "company",
  "wrapper",
  "installer-metadata",
  "test-mode",
]);
const VERIFY_OPTIONS = new Set(["help", "dir", "installer-metadata", "test-mode"]);

function usageError(command, message) {
  if (message) console.error(command + ": " + message);
  console.error(USAGE);
  return 2;
}

function parseArgs(args, command) {
  const options = {
    dir: null,
    lock: DEFAULT_LOCK,
    vendor: DEFAULT_VENDOR,
    out: null,
    official: null,
    company: DEFAULT_COMPANY_NAME,
    wrapper: null,
    installerMetadata: null,
    offline: false,
    testMode: false,
    help: false,
    provided: new Set(),
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      options.provided.add("help");
      continue;
    }
    if (arg === "--offline") {
      options.offline = true;
      options.provided.add("offline");
      continue;
    }
    if (arg === "--test-mode") {
      options.testMode = true;
      options.provided.add("test-mode");
      continue;
    }
    if (
      arg === "--lock" ||
      arg === "--vendor" ||
      arg === "--dir" ||
      arg === "--out" ||
      arg === "--official" ||
      arg === "--company" ||
      arg === "--wrapper" ||
      arg === "--installer-metadata"
    ) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(arg + " requires a value");
      }
      const name = arg.slice(2);
      options[name === "installer-metadata" ? "installerMetadata" : name] = value;
      options.provided.add(name);
      index += 1;
      continue;
    }
    const match = /^--(dir|lock|vendor|out|official|company|wrapper|installer-metadata)=(.*)$/.exec(arg);
    if (match) {
      options[match[1] === "installer-metadata" ? "installerMetadata" : match[1]] =
        match[2];
      options.provided.add(match[1]);
      continue;
    }
    throw new UsageError("unknown option: " + arg);
  }
  const allowed = command === "build" ? BUILD_OPTIONS : VERIFY_OPTIONS;
  for (const name of options.provided) {
    if (!allowed.has(name)) {
      throw new UsageError("--" + name + " is not valid for " + command);
    }
  }
  return options;
}

async function main(argv) {
  if (argv.length === 0) return usageError("release", "missing command");
  if (argv[0] === "--help" || argv[0] === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (argv[0] !== "build" && argv[0] !== "verify") {
    return usageError("release", "unknown command: " + argv[0]);
  }
  const command = argv[0];

  let options;
  try {
    options = parseArgs(argv.slice(1), command);
  } catch (error) {
    if (error instanceof UsageError) return usageError(command, error.message);
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (options.installerMetadata && !options.testMode) {
    return usageError(command, "--installer-metadata requires --test-mode");
  }

  const cwd = process.cwd();
  let installer;
  if (options.installerMetadata) {
    try {
      installer = JSON.parse(
        await readFile(resolve(cwd, options.installerMetadata), "utf8"),
      );
    } catch (error) {
      console.error(
        command + ": cannot read installer metadata " +
          options.installerMetadata +
          ": " +
          (error.message || error),
      );
      return 2;
    }
  }
  if (command === "verify") {
    if (!options.dir) return usageError(command, "--dir is required");
    try {
      const result = await verifyRelease({
        dir: resolve(cwd, options.dir),
        ...(installer ? { installer } : {}),
        testMode: options.testMode,
      });
      console.log("verify: OK " + result.outDir);
      console.log(
        "verify: " +
          result.fileCount +
          " file(s), wrapper sha256 " +
          result.wrapperSha256,
      );
      return 0;
    } catch (error) {
      if (error instanceof PackError) {
        for (const message of error.messages) console.error("verify: " + message);
        console.error(
          "verify: " + error.messages.length + " blocking issue(s); release is not shippable",
        );
        return 1;
      }
      console.error("verify: internal error: " + (error.stack || error));
      return 1;
    }
  }

  if (!options.official) return usageError(command, "--official is required");
  if (!options.out) return usageError(command, "--out is required");
  if (!options.offline) return usageError(command, "--offline is required");
  if (!options.lock) return usageError(command, "--lock must not be empty");
  if (!options.vendor) return usageError(command, "--vendor must not be empty");
  if (options.company === "") return usageError(command, "--company must not be empty");

  try {
    const lock = await loadLock(resolve(cwd, options.lock));
    const result = await buildRelease({
      lock,
      vendorDir: resolve(cwd, options.vendor),
      outDir: resolve(cwd, options.out),
      officialInstaller: resolve(cwd, options.official),
      wrapperExe: options.wrapper ? resolve(cwd, options.wrapper) : null,
      company: options.company,
      ...(installer ? { installer } : {}),
      testMode: options.testMode,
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
    console.log("build: wrapper sha256 " + result.wrapperSha256);
    return 0;
  } catch (error) {
    if (error instanceof PackError) {
      for (const message of error.messages) console.error("build: " + message);
      console.error(
        "build: " + error.messages.length + " blocking issue(s); no release written",
      );
      return 1;
    }
    console.error("build: internal error: " + (error.stack || error));
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
