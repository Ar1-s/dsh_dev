import { gzipSync } from "node:zlib";

const BLOCK = 512;

function writeField(header, offset, length, value) {
  const bytes = Buffer.from(value, "ascii");
  if (bytes.length > length) {
    throw new Error(`tar field overflow: ${value}`);
  }
  bytes.copy(header, offset);
}

function toBuffer(data, path) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof data === "string") return Buffer.from(data, "utf8");
  throw new Error(`unsupported data for ${path}`);
}

function splitName(path) {
  if (path.length <= 100) return { name: path, prefix: "" };
  const index = path.lastIndexOf("/");
  if (index <= 0) throw new Error(`tar path too long: ${path}`);
  const prefix = path.slice(0, index);
  const name = path.slice(index + 1);
  if (name.length > 100 || prefix.length > 155) {
    throw new Error(`tar path too long: ${path}`);
  }
  return { name, prefix };
}

function writeHeader(path, size) {
  const header = Buffer.alloc(BLOCK, 0);
  const { name, prefix } = splitName(path);
  writeField(header, 0, 100, name);
  writeField(header, 100, 8, "0000644\0");
  writeField(header, 108, 8, "0000000\0");
  writeField(header, 116, 8, "0000000\0");
  writeField(header, 124, 12, `${size.toString(8).padStart(11, "0")}\0`);
  writeField(header, 136, 12, "00000000000\0");
  header.fill(0x20, 148, 156);
  writeField(header, 156, 1, "0");
  writeField(header, 257, 6, "ustar\0");
  writeField(header, 263, 2, "00");
  writeField(header, 329, 8, "0000000\0");
  writeField(header, 337, 8, "0000000\0");
  writeField(header, 345, 155, prefix);

  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeField(header, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  return header;
}

function normalizeEntryPath(path, prefix) {
  if (typeof path !== "string" || path.length === 0) {
    throw new Error("empty archive path");
  }
  const relative = prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
  if (
    relative.startsWith("/") ||
    relative.includes("\\") ||
    /^[A-Za-z]:[\\/]/.test(relative)
  ) {
    throw new Error(`path escape: ${path}`);
  }
  const segments = relative.split("/");
  if (segments.includes("..")) {
    throw new Error(`path escape: ${path}`);
  }
  if (segments.some((segment) => segment === "")) {
    throw new Error(`empty path segment: ${path}`);
  }
  if (segments.includes(".")) {
    throw new Error(`invalid path segment: ${path}`);
  }
  return prefix + relative;
}

/**
 * Build a byte-reproducible npm-style tgz.
 *
 * Entries are package-relative paths (for example "python/laser.py"); the
 * archive prefix defaults to "package/". All tar metadata is fixed: mtime 0,
 * mode 0644, uid/gid 0, empty uname/gname, and a gzip header without timestamp.
 */
export function createDeterministicTgz(entries, { prefix = "package/" } = {}) {
  const normalized = [];
  for (const entry of entries) {
    if (!entry || typeof entry.path !== "string") {
      throw new Error("entry requires a string path");
    }
    normalized.push({
      path: normalizeEntryPath(entry.path, prefix),
      data: toBuffer(entry.data, entry.path),
    });
  }

  const seen = new Set();
  for (const entry of normalized) {
    if (seen.has(entry.path)) {
      throw new Error(`duplicate archive path: ${entry.path}`);
    }
    seen.add(entry.path);
  }
  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const blocks = [];
  for (const entry of normalized) {
    blocks.push(writeHeader(entry.path, entry.data.length));
    blocks.push(entry.data);
    const remainder = entry.data.length % BLOCK;
    if (remainder !== 0) blocks.push(Buffer.alloc(BLOCK - remainder, 0));
  }
  blocks.push(Buffer.alloc(BLOCK, 0), Buffer.alloc(BLOCK, 0));

  const gz = gzipSync(Buffer.concat(blocks), { level: 9 });
  if (gz.length < 10 || gz[0] !== 0x1f || gz[1] !== 0x8b) {
    throw new Error("gzip header not produced");
  }
  gz.fill(0, 4, 8);
  gz[8] = 0;
  gz[9] = 255;
  return gz;
}
