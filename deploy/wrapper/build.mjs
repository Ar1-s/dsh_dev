import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCES = [
  "Program.cs",
  "Installer.cs",
  "Verification.cs",
  "ProfileInstaller.cs",
  "Shortcuts.cs",
  "Log.cs",
  "Manifest.cs",
  "YamlValidator.cs",
];

export function findCsc() {
  const candidates = [
    process.env.CSC,
    join(
      process.env.WINDIR || "C:\\Windows",
      "Microsoft.NET",
      "Framework64",
      "v4.0.30319",
      "csc.exe",
    ),
    join(
      process.env.WINDIR || "C:\\Windows",
      "Microsoft.NET",
      "Framework",
      "v4.0.30319",
      "csc.exe",
    ),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    "找不到 .NET Framework 4.8 的 csc.exe；设置 CSC 环境变量后重试",
  );
}

export function buildWrapper({ out, testBuild = false, csc = findCsc() } = {}) {
  if (!out) throw new Error("buildWrapper 需要 out");
  mkdirSync(dirname(out), { recursive: true });
  const args = [
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    "/win32manifest:" + join(HERE, "src", "app.manifest"),
    "/out:" + out,
    ...(testBuild ? ["/define:DSH_WRAPPER_TEST"] : []),
    ...SOURCES.map((file) => join(HERE, "src", file)),
    "/r:System.dll",
    "/r:System.Core.dll",
    "/r:Microsoft.CSharp.dll",
    "/r:System.Windows.Forms.dll",
    "/r:System.Drawing.dll",
    "/r:System.Web.Extensions.dll",
  ];
  const result = spawnSync(csc, args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      "csc 编译失败（" +
        csc +
        "）：\n" +
        (result.stdout || "") +
        (result.stderr || ""),
    );
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const testBuild = process.argv.includes("--test-build");
  const outIndex = process.argv.indexOf("--out");
  const out = outIndex >= 0
    ? resolve(process.argv[outIndex + 1])
    : resolve(".cache/v15-wrapper", testBuild ? "Install-DSH-v1.5-test.exe" : "Install-DSH-v1.5.exe");
  buildWrapper({ out, testBuild });
  console.log(out);
}
