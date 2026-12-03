import { gunzipSync } from "node:zlib";

function isZeroBlock(block) {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

function readString(block, start, length) {
  let end = start;
  const limit = start + length;
  while (end < limit && block[end] !== 0) end += 1;
  return block.toString("utf8", start, end);
}

function readOctal(block, start, length) {
  const text = block
    .toString("ascii", start, start + length)
    .replace(/\0.*$/, "")
    .trim();
  if (text === "") return 0;
  if (/^[0-7]+$/.test(text)) return parseInt(text, 8);
  return null;
}

function readSize(block) {
  if ((block[124] & 0x80) !== 0) {
    let value = block[124] & 0x7f;
    for (let index = 125; index < 136; index += 1) {
      value = value * 256 + block[index];
    }
    return value;
  }
  const value = readOctal(block, 124, 12);
  if (value === null) throw new Error("invalid tar size field");
  return value;
}

function readChecksum(block) {
  const value = readOctal(block, 148, 8);
  if (value === null) throw new Error("invalid tar checksum field");
  return value;
}

function entryName(block) {
  const name = readString(block, 0, 100);
  const prefix = readString(block, 345, 155);
  return prefix ? prefix + "/" + name : name;
}

function assertSafeName(name) {
  if (!name || name.includes("\0")) {
    throw new Error("unsafe tar entry name: " + JSON.stringify(name));
  }
  if (name.startsWith("/") || name.startsWith("\\") || /^[A-Za-z]:/.test(name)) {
    throw new Error("absolute path in tar entry: " + name);
  }
  const parts = name.replaceAll("\\", "/").split("/");
  if (parts.some((part) => part === ".." || part === ".")) {
    throw new Error("path escape in tar entry: " + name);
  }
  return name.replaceAll("\\", "/");
}

function parsePax(data) {
  const values = new Map();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number(data.toString("ascii", offset, space));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = data.toString("utf8", space + 1, offset + length);
    const equals = record.indexOf("=");
    if (equals !== -1) {
      const key = record.slice(0, equals);
      const value = record.slice(equals + 1).replace(/\n$/, "");
      values.set(key, value);
    }
    offset += length;
  }
  return values;
}

/**
 * Extract a .tgz entirely in memory. We never write the archive to disk.
 * Returns Map<package-relative path, Buffer> with the leading package/ removed.
 */
export function extractTgz(buffer, label = "archive") {
  let tar;
  try {
    tar = gunzipSync(buffer);
  } catch (error) {
    throw new Error(label + " is not a valid gzip archive: " + error.message);
  }

  const entries = new Map();
  let offset = 0;
  let pendingPath = null;
  let extended = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (isZeroBlock(header)) break;

    const expected = readChecksum(header);
    const checksumHeader = Buffer.from(header);
    checksumHeader.fill(0x20, 148, 156);
    let actual = 0;
    for (const byte of checksumHeader) actual += byte;
    if (actual !== expected) {
      throw new Error(label + " has a corrupt tar header at byte " + offset);
    }

    const size = readSize(header);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new Error(label + " is truncated at byte " + offset);
    }
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / 512) * 512;

    const type = String.fromCharCode(header[156] || 0x30);
    if (type === "x") {
      extended = parsePax(data);
      continue;
    }
    if (type === "g" || type === "K") continue;
    if (type === "L") {
      pendingPath = data.toString("utf8").replace(/\0.*$/, "");
      continue;
    }

    let name = pendingPath || (extended && extended.get("path")) || entryName(header);
    pendingPath = null;
    extended = null;
    name = assertSafeName(name);

    if (type === "0" || type === "\0" || type === "7") {
      if (!name.startsWith("package/")) {
        throw new Error(label + " entry is outside package/: " + name);
      }
      const relative = name.slice("package/".length);
      if (entries.has(relative)) {
        throw new Error(label + " contains duplicate entry: " + relative);
      }
      entries.set(relative, Buffer.from(data));
    }
  }

  if (!entries.has("package.json")) {
    throw new Error(label + " has no package/package.json");
  }
  return entries;
}
