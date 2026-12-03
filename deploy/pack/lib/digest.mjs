import { createHash } from "node:crypto";

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function sha512Base64(data) {
  return createHash("sha512").update(data).digest("base64");
}

function byPath(left, right) {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

export function digestProfileFiles(files) {
  const hash = createHash("sha256");
  for (const file of [...files].sort(byPath)) {
    const sha = file.sha256;
    hash.update(Buffer.from(file.path, "utf8"));
    hash.update(Buffer.from([0]));
    hash.update(Buffer.from(sha, "utf8"));
    hash.update(Buffer.from("\n"));
  }
  return "sha256:" + hash.digest("hex");
}

export function renderSha256Sums(files) {
  return (
    [...files]
      .sort(byPath)
      .map((file) => file.sha256 + "  payload/" + file.path)
      .join("\n") + "\n"
  );
}
