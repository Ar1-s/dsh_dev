import assert from "node:assert/strict";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import { matchPackageFiles } from "../lib/plugin-files.mjs";
import { createDeterministicTgz } from "../lib/tgz.mjs";
import { extractTgz } from "../lib/tar.mjs";

function entry(path, text) {
  return { path, data: Buffer.from(text, "utf8") };
}

const SAMPLE = [
  entry("package.json", '{"name":"@local/demo","version":"0.2.0"}\n'),
  entry("README.md", "# demo\n"),
  entry("lib/a.js", "export const a = 1;\n"),
];

test("writes a valid npm-shaped tgz that extractTgz can read", () => {
  const tgz = createDeterministicTgz(SAMPLE);
  const entries = extractTgz(tgz, "sample.tgz");
  assert.deepEqual([...entries.keys()].sort(), [
    "README.md",
    "lib/a.js",
    "package.json",
  ]);
  assert.equal(entries.get("package.json").toString("utf8"), SAMPLE[0].data.toString("utf8"));
});

test("same content in a different order produces identical bytes", () => {
  const forward = createDeterministicTgz(SAMPLE);
  const backward = createDeterministicTgz([...SAMPLE].reverse());
  assert.deepEqual(forward, backward);
});

test("gzip and tar metadata are fixed", () => {
  const tgz = createDeterministicTgz(SAMPLE);
  assert.deepEqual([...tgz.subarray(4, 8)], [0, 0, 0, 0]);
  const tar = gunzipSync(tgz);
  const header = tar.subarray(0, 512);
  assert.equal(header.toString("ascii", 0, 100).replace(/\0.*$/, ""), "package/README.md");
  assert.equal(header.toString("ascii", 100, 108).replace(/\0.*$/, ""), "0000644");
  assert.equal(header.toString("ascii", 108, 116).replace(/\0.*$/, ""), "0000000");
  assert.equal(header.toString("ascii", 116, 124).replace(/\0.*$/, ""), "0000000");
  assert.equal(header.toString("ascii", 124, 136).replace(/\0.*$/, ""), "00000000007");
  assert.equal(header.toString("ascii", 136, 148).replace(/\0.*$/, ""), "00000000000");
  assert.equal(header.toString("ascii", 265, 297).replace(/\0.*$/, ""), "");
  assert.equal(header.toString("ascii", 297, 329).replace(/\0.*$/, ""), "");
});

test("rejects unsafe and duplicate archive paths", () => {
  assert.throws(
    () => createDeterministicTgz([entry("../escape.txt", "x")]),
    /path escape/,
  );
  assert.throws(
    () => createDeterministicTgz([entry("a//b.txt", "x")]),
    /empty path segment/,
  );
  assert.throws(
    () => createDeterministicTgz([entry("a\\b.txt", "x")]),
    /path escape/,
  );
  assert.throws(
    () => createDeterministicTgz([entry("package/a.txt", "1"), entry("package/a.txt", "2")]),
    /duplicate/,
  );
});

test("matchPackageFiles applies npm files patterns, adds package.json, and sorts", () => {
  const paths = [
    "package.json",
    "README.md",
    "extra.txt",
    "lib/a.js",
    "lib/nested/b.js",
    "locale/en.json",
    "python/laser.py",
    "python/__pycache__/laser.cpython-313.pyc",
    "node_modules/dep/index.js",
    "out.xlsx",
  ];
  const selected = matchPackageFiles(
    ["README.md", "lib/*.js", "locale/*.json", "python/laser.py"],
    paths,
  );
  assert.deepEqual(selected, [
    "README.md",
    "lib/a.js",
    "locale/en.json",
    "package.json",
    "python/laser.py",
  ]);
});

test("matchPackageFiles expands directory patterns and rejects empty patterns", () => {
  const paths = ["package.json", "lib/a.js", "lib/nested/b.js", "README.md"];
  assert.deepEqual(matchPackageFiles(["lib"], paths), [
    "lib/a.js",
    "lib/nested/b.js",
    "package.json",
  ]);
  assert.throws(() => matchPackageFiles(["missing/*.js"], paths), /matched no files/);
});

test("matchPackageFiles rejects forbidden release artifacts", () => {
  const paths = ["package.json", "node_modules/dep/index.js"];
  assert.throws(
    () => matchPackageFiles(["node_modules/dep/index.js"], paths),
    /forbidden/,
  );
  assert.throws(
    () => matchPackageFiles(["out.xlsx"], ["package.json", "out.xlsx"]),
    /forbidden/,
  );
});
