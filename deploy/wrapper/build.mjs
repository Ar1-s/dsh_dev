import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PackError } from "../pack/lib/errors.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const MZ_HEADER = 0x5a4d;
const PE_SIGNATURE = 0x00004550;
const PE32_MAGIC = 0x10b;
const PE32_PLUS_MAGIC = 0x20b;
const CLI_DATA_DIRECTORY_INDEX = 14;
const BSJB_SIGNATURE = 0x424a5342;
const GUID_STREAM_SIZE = 16;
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
  throw new PackError(
    "找不到 .NET Framework 4.8 的 csc.exe；设置 CSC 环境变量后重试",
  );
}

function align4(value) {
  return (value + 3) & ~3;
}

function rvaToOffset(buffer, peOffset, sectionCount, optionalSize, rva) {
  const sectionTable = peOffset + 24 + optionalSize;
  for (let index = 0; index < sectionCount; index += 1) {
    const section = sectionTable + index * 40;
    const virtualSize = buffer.readUInt32LE(section + 8);
    const virtualAddress = buffer.readUInt32LE(section + 12);
    const rawSize = buffer.readUInt32LE(section + 16);
    const rawPointer = buffer.readUInt32LE(section + 20);
    const span = Math.max(virtualSize, rawSize);
    if (rva >= virtualAddress && rva < virtualAddress + span) {
      return rawPointer + (rva - virtualAddress);
    }
  }
  throw new PackError("RVA 不在任何节内：" + rva);
}

function guidOffset(buffer) {
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== MZ_HEADER) {
    throw new PackError("不是 PE 文件：缺少 MZ 头");
  }
  const peOffset = buffer.readUInt32LE(0x3c);
  if (buffer.readUInt32LE(peOffset) !== PE_SIGNATURE) {
    throw new PackError("不是 PE 文件：缺少 PE 签名");
  }
  const sectionCount = buffer.readUInt16LE(peOffset + 6);
  const optionalSize = buffer.readUInt16LE(peOffset + 20);
  const optional = peOffset + 24;
  const magic = buffer.readUInt16LE(optional);
  const isPlus = magic === PE32_PLUS_MAGIC;
  if (magic !== PE32_MAGIC && !isPlus) {
    throw new PackError("不支持的 PE 可选头 magic：" + magic.toString(16));
  }
  const directoryOffset = optional + (isPlus ? 112 : 96);
  const directoryCount = buffer.readUInt32LE(optional + (isPlus ? 108 : 92));
  if (directoryCount <= CLI_DATA_DIRECTORY_INDEX) {
    throw new PackError("PE 文件没有 CLI 数据目录");
  }
  const cliRva = buffer.readUInt32LE(
    directoryOffset + CLI_DATA_DIRECTORY_INDEX * 8,
  );
  if (!cliRva) {
    throw new PackError("PE 文件没有 CLI 头");
  }
  const cliOffset = rvaToOffset(
    buffer,
    peOffset,
    sectionCount,
    optionalSize,
    cliRva,
  );
  const metadataRva = buffer.readUInt32LE(cliOffset + 8);
  const metadataOffset = rvaToOffset(
    buffer,
    peOffset,
    sectionCount,
    optionalSize,
    metadataRva,
  );
  if (buffer.readUInt32LE(metadataOffset) !== BSJB_SIGNATURE) {
    throw new PackError("元数据签名不是 BSJB");
  }
  const versionLength = buffer.readUInt32LE(metadataOffset + 12);
  let cursor = metadataOffset + 16 + align4(versionLength);
  const streamCount = buffer.readUInt16LE(cursor + 2);
  cursor += 4;
  for (let index = 0; index < streamCount; index += 1) {
    const streamOffset = buffer.readUInt32LE(cursor);
    let nameEnd = cursor + 8;
    while (nameEnd < buffer.length && buffer[nameEnd] !== 0) nameEnd += 1;
    const name = buffer.toString("utf8", cursor + 8, nameEnd);
    const headerLength = 8 + align4(nameEnd - (cursor + 8) + 1);
    if (name === "#GUID") {
      if (buffer.readUInt32LE(cursor + 4) < GUID_STREAM_SIZE) {
        throw new PackError("#GUID 流不足 16 字节");
      }
      return metadataOffset + streamOffset;
    }
    cursor += headerLength;
  }
  throw new PackError("元数据里找不到 #GUID 流");
}

/**
 * 把 .NET Framework csc（无 /deterministic）的产物变成可复现文件：
 * PE 时间戳归零，MVID 用归零后全文的 SHA-256 前 16 字节填充。
 * 安装器不签名，MVID 只参与程序集标识，不影响运行。
 */
export function normalizeWrapperBinary(input) {
  const buffer = Buffer.from(input);
  const peOffset = buffer.readUInt32LE(0x3c);
  const mvid = guidOffset(buffer);
  buffer.writeUInt32LE(0, peOffset + 8);
  buffer.fill(0, mvid, mvid + 16);
  const digest = createHash("sha256").update(buffer).digest();
  digest.copy(buffer, mvid, 0, 16);
  return buffer;
}

export function buildWrapper({ out, testBuild = false, csc = findCsc() } = {}) {
  if (!out) throw new PackError("buildWrapper 需要 out");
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
    throw new PackError(
      "csc 编译失败（" +
        csc +
        "）：\n" +
        (result.stdout || "") +
        (result.stderr || ""),
    );
  }
  writeFileSync(out, normalizeWrapperBinary(readFileSync(out)));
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
