import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

import { PackError } from "../../pack/lib/errors.mjs";

const BINARY_EXTENSIONS = new Set([
  ".7z",
  ".asar",
  ".bin",
  ".dll",
  ".exe",
  ".gif",
  ".gz",
  ".ico",
  ".jpeg",
  ".jpg",
  ".node",
  ".pdf",
  ".png",
  ".tgz",
  ".ttf",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);

const FORBIDDEN_SEGMENTS = [
  "/.git/",
  "/.env",
  "/__pycache__/",
  "/credentials/",
  "/sessions/",
  "/workspaces/",
  "/attachments/",
  "/node_modules/.cache/",
];

const TEXT_RULES = [
  {
    name: "private key block",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
  },
  { name: "OpenAI-style token", pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { name: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  {
    name: "GitHub fine-grained token",
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  },
  { name: "Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{30,}/ },
  {
    name: "test secret marker",
    pattern: /SECRET-KEY-MUST-NOT-BE-LOGGED/,
  },
  {
    name: "absolute Windows path",
    pattern: /[A-Za-z]:\\[A-Za-z0-9_.-]{2,}/,
  },
  {
    name: "absolute POSIX user path",
    pattern: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//,
  },
];

const CIPHERTEXT_HEADER = Buffer.from("%TSD-Header-", "latin1");

// Derived from the build process rather than a single developer machine, so
// the scanner protects every checkout and does not ship one user's path.
function buildMachineMarkers() {
  const markers = new Set(["SECRET-KEY-MUST-NOT-BE-LOGGED"]);
  for (const value of [
    process.env.USERPROFILE,
    process.env.HOME,
    process.cwd(),
  ]) {
    if (!value) continue;
    const normalized = value.replace(/[\\/]+$/, "");
    if (normalized.length >= 6) markers.add(normalized);
  }
  return [...markers];
}

export function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export async function sha256File(path) {
  const hash = createHash("sha256");
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolvePromise);
  });
  return hash.digest("hex");
}

export async function walkReleaseFiles(root) {
  const files = [];
  async function visit(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new PackError("release bundle contains a symlink: " + path);
      }
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile()) {
        files.push(path);
      } else {
        throw new PackError("release bundle contains a non-regular entry: " + path);
      }
    }
  }
  await visit(root);
  return files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

export function toPosix(path) {
  return path.split(sep).join("/");
}

async function readHead(path) {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(CIPHERTEXT_HEADER.length);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function isBinaryLike(path) {
  return BINARY_EXTENSIONS.has(extname(path).toLowerCase());
}

function hasNeedle(buffer, needle) {
  return (
    buffer.indexOf(Buffer.from(needle, "utf8")) !== -1 ||
    buffer.indexOf(Buffer.from(needle, "utf16le")) !== -1
  );
}

export async function scanRelease(root, options = {}) {
  const officialInstaller = options.officialInstaller
    ? options.officialInstaller.split(sep).join("/")
    : null;
  const files = await walkReleaseFiles(root);
  const messages = [];

  for (const path of files) {
    const rel = toPosix(relative(root, path));
    const wrapped = "/" + rel.toLowerCase() + "/";
    for (const segment of FORBIDDEN_SEGMENTS) {
      if (wrapped.includes(segment)) {
        messages.push(rel + ": forbidden release path (" + segment + ")");
      }
    }

    const head = await readHead(path);
    if (head.equals(CIPHERTEXT_HEADER)) {
      messages.push(
        rel +
          ": file is transparently encrypted (TSD header); build on a DLP-trusted process or host",
      );
      continue;
    }

    const info = await stat(path);
    if (info.size <= 2 * 1024 * 1024 && rel !== officialInstaller) {
      const buffer = await readFile(path);
      for (const needle of buildMachineMarkers()) {
        if (hasNeedle(buffer, needle)) {
          messages.push(rel + ": contains build-machine/private marker " + needle);
        }
      }
    }

    if (isBinaryLike(path) || rel === officialInstaller) continue;
    const text = await readFile(path, "utf8");
    if (text.includes("\u0000")) continue;
    for (const rule of TEXT_RULES) {
      if (rule.pattern.test(text)) {
        messages.push(rel + ": contains " + rule.name);
      }
    }
  }

  if (messages.length > 0) {
    throw new PackError(messages);
  }
  return { files: files.length };
}
