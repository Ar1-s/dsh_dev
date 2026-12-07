import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PackError } from "../pack/lib/errors.mjs";
import { findCsc, normalizeWrapperBinary } from "../wrapper/build.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

export function buildLauncher({ out, csc = findCsc() } = {}) {
  if (!out) throw new PackError("buildLauncher 需要 out");
  mkdirSync(dirname(out), { recursive: true });
  const args = [
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    "/codepage:65001",
    "/win32manifest:" + join(HERE, "src", "app.manifest"),
    "/win32icon:" + join(HERE, "launcher.ico"),
    "/out:" + out,
    join(HERE, "src", "Launcher.cs"),
    "/r:System.dll",
    "/r:System.Core.dll",
    "/r:System.Windows.Forms.dll",
    "/r:System.Drawing.dll",
  ];
  const result = spawnSync(csc, args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new PackError(
      "csc 编译 launcher 失败（" +
        csc +
        "）：\n" +
        (result.stdout || "") +
        (result.stderr || ""),
    );
  }
  writeFileSync(out, normalizeWrapperBinary(readFileSync(out)));
  return out;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const outIndex = process.argv.indexOf("--out");
  const out =
    outIndex >= 0
      ? resolve(process.argv[outIndex + 1])
      : resolve(".cache/v16-launcher", "帝尔乾坤.exe");
  buildLauncher({ out });
  console.log(out);
}
