import { createHash } from "node:crypto";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  addTgz,
  cleanup,
  createProject,
  laserPackage,
  runCli,
  sha256,
  snapshotTree,
  validLock,
  writeLock,
} from "./helpers/fixture.mjs";

const TGZ_NAME = "local-dsh-laser-report-0.2.0.tgz";
const PLUGIN = "@local/dsh-laser-report";
const BASE = "0.2.2-rc.5";
const INSTALLER = {
  file: "official/deepseek-harness-0.2.2-rc.5-win-x64.exe",
  size: 299593552,
  sha256:
    "013e28bc8c714749331308386d814108336851914d243aa6bcfd14de1ab30923",
  signer: "CN=Hangzhou DeepSeek Artificial Intelligence Co., Ltd.",
  notAfter: "2027-09-01T16:49:44+08:00",
};
const EXPECTED_PACKAGE = {
  name: "dsh-v15-desktop",
  version: "1.5.0",
  private: true,
  dsh: {
    profile: {
      bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", PLUGIN],
    },
  },
  dependencies: {
    [PLUGIN]: "file:./vendor/" + TGZ_NAME,
  },
};
const EXPECTED_ENTRIES = [
  ["ui-plugin-manager", "@deepseek-ai/dsh-client-ui-plugin-manager"],
  ["ui-schedule", "@deepseek-ai/dsh-client-ui-schedule"],
  ["ui-cordis", "@deepseek-ai/dsh-client-ui-cordis"],
  [
    "ui-account-notifications",
    "@deepseek-ai/dsh-client-ui-account-notifications",
  ],
  ["ui-settings-plugins", "@deepseek-ai/dsh-client-ui-settings-plugins"],
];

function expectedPnpmLock(laser, version = "0.2.0") {
  const key = PLUGIN + "@file:" + laser.ref;
  return [
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    "  autoInstallPeers: false",
    "  excludeLinksFromLockfile: false",
    "",
    "importers:",
    "",
    "  .:",
    "    dependencies:",
    "      '" + PLUGIN + "':",
    "        specifier: file:./" + laser.ref,
    "        version: file:" + laser.ref,
    "",
    "packages:",
    "",
    "  '" + key + "':",
    "    resolution: {integrity: sha512-" + laser.sha512Base64 + ", tarball: file:" + laser.ref + "}",
    "    version: " + version,
    "    engines: {dsh: '>=0.2.2-rc.5', node: '>=22'}",
    "",
    "snapshots:",
    "",
    "  '" + key + "': {}",
    "",
  ].join("\n");
}

function toPosix(path) {
  return path.split(sep).join("/");
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function walk(root) {
  const files = [];
  const dirs = [];
  async function visit(dir) {
    for (const dirent of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, dirent.name);
      if (dirent.isSymbolicLink()) {
        assert.fail("unexpected symlink: " + path);
      }
      if (dirent.isDirectory()) {
        dirs.push(path);
        await visit(path);
      } else if (dirent.isFile()) {
        files.push(path);
      } else {
        assert.fail("unexpected filesystem entry: " + path);
      }
    }
  }
  await visit(root);
  return { files, dirs };
}

async function fileSha(path) {
  return sha256(await readFile(path));
}

async function digestTree(root) {
  const { files } = await walk(root);
  const paths = files.map((path) => toPosix(relative(root, path))).sort();
  const hash = createHash("sha256");
  for (const path of paths) {
    hash.update(Buffer.from(path, "utf8"));
    hash.update(Buffer.from([0]));
    hash.update(Buffer.from(await fileSha(join(root, ...path.split("/"))), "utf8"));
    hash.update(Buffer.from("\n"));
  }
  return "sha256:" + hash.digest("hex");
}

function digestPlan(plan) {
  const hash = createHash("sha256");
  const files = [...plan.profileFiles].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  for (const file of files) {
    hash.update(Buffer.from(file.path, "utf8"));
    hash.update(Buffer.from([0]));
    hash.update(Buffer.from(file.sha256, "utf8"));
    hash.update(Buffer.from("\n"));
  }
  return "sha256:" + hash.digest("hex");
}

function packageWith(mutator) {
  const files = laserPackage();
  const pkg = JSON.parse(files["package.json"]);
  mutator(pkg);
  files["package.json"] = JSON.stringify(pkg, null, 2) + "\n";
  return files;
}

async function withProject(run) {
  const project = await createProject();
  try {
    await run(project);
  } finally {
    await cleanup(project);
  }
}

async function prepareCase(project, { files = laserPackage(), lockMutator } = {}) {
  const laser = await addTgz(project, TGZ_NAME, files);
  const lock = validLock(laser);
  if (lockMutator) lockMutator(lock, laser);
  const lockPath = await writeLock(project, lock);
  return { laser, lock, lockPath };
}

async function runPlan(project, lockPath, out, extra = ["--yes"]) {
  return runCli(project, [
    "plan",
    "--lock",
    lockPath,
    "--vendor",
    project.vendor,
    "--out",
    out,
    ...extra,
  ]);
}

async function runBuild(project, lockPath, out, extra = ["--offline"]) {
  return runCli(project, [
    "build",
    "--lock",
    lockPath,
    "--vendor",
    project.vendor,
    "--out",
    out,
    ...extra,
  ]);
}

async function assertNoStaging(project) {
  const names = await readdir(project.root);
  assert.deepEqual(
    names.filter((name) => name.startsWith(".dsh-pack-")),
    [],
    "staging directories must be removed",
  );
}

test("plan writes a reproducible profile plan and no payload", async () => {
  await withProject(async (project) => {
    const { lock, lockPath, laser } = await prepareCase(project);
    const out = join(project.root, "plan.json");
    const before = await snapshotTree(project.root);

    const result = await runPlan(project, lockPath, out, ["--yes", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /license is UNLICENSED/);

    const after = await snapshotTree(project.root);
    const planned = [...after.keys()]
      .filter((path) => path !== out.slice(project.root.length))
      .sort();
    assert.deepEqual(
      planned,
      [...before.keys()].sort(),
      "plan must not write a payload",
    );
    assert.equal(after.size, before.size + 1);

    const plan = await readJson(out);
    assert.deepEqual(JSON.parse(result.stdout), plan);
    assert.equal(plan.schemaVersion, 1);
    assert.equal(plan.release, "1.5.0");
    assert.equal(plan.baseVersion, BASE);
    assert.deepEqual(plan.installer, INSTALLER);
    assert.equal(plan.lock.sourceSha256, await fileSha(lockPath));
    assert.equal(
      plan.lock.payloadSha256,
      sha256(Buffer.from(JSON.stringify(lock, null, 2) + "\n")),
    );
    assert.deepEqual(plan.profile.packageJson, EXPECTED_PACKAGE);
    assert.equal(plan.profile.pnpmLock, expectedPnpmLock(laser));
    assert.match(plan.profile.cordisPatch, /# >>> dsh-v1\.5 managed UI block/);
    assert.match(plan.profile.cordisPatch, /# <<< dsh-v1\.5 managed UI block/);
    assert.equal(
      plan.profile.cordis,
      [
        "# dsh profile root — an empty entry list. The tree is composed as patches:",
        "# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any",
        "# --patch overlays. Edit cordis.patch.yml, not this file.",
        "[]",
        "",
      ].join("\n"),
    );
    assert.equal(
      plan.profile.pnpmWorkspace,
      "packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n",
    );
    assert.equal(plan.plugins.length, 3);
    assert.deepEqual(
      plan.plugins.map((plugin) => plugin.name),
      ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", PLUGIN],
    );
    assert.deepEqual(plan.plugins[0].files, []);
    assert.deepEqual(
      plan.plugins[2].files.map((file) => file.path),
      ["client.js", "index.js", "package.json"],
    );
    assert.equal(plan.plugins[2].sizeBytes, laser.sizeBytes);
    assert.equal(
      plan.plugins[2].sizeMB,
      Math.round((laser.sizeBytes / (1024 * 1024)) * 10) / 10,
    );
    assert.deepEqual(plan.plugins[2].pythonDeps, [
      "openpyxl>=3.1.5",
      "Pillow>=12.3.0",
    ]);
    assert.match(plan.profileDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(plan.profileDigest, digestPlan(plan));
    assert.deepEqual(
      plan.profileFiles.map((file) => file.path),
      [
        "cordis.patch.yml",
        "cordis.yml",
        "node_modules/@local/dsh-laser-report/client.js",
        "node_modules/@local/dsh-laser-report/index.js",
        "node_modules/@local/dsh-laser-report/package.json",
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "vendor/" + TGZ_NAME,
      ],
    );
    assert.deepEqual(plan.outputs, {
      payload: "payload",
      sums: "sha256sums.txt",
    });
    assert.deepEqual(plan.warnings, [
      PLUGIN + ": license is UNLICENSED; release is internal-only",
    ]);
    await assertNoStaging(project);
  });
});

test("plan refuses to write without --yes when stdin is not a TTY", async () => {
  await withProject(async (project) => {
    const { lockPath } = await prepareCase(project);
    const out = join(project.root, "plan.json");
    const result = await runPlan(project, lockPath, out, []);

    assert.equal(result.status, 2);
    assert.match(result.stderr, /--yes is required/);
    await assert.rejects(lstat(out));
  });
});

test("build writes the complete offline payload", async () => {
  await withProject(async (project) => {
    const { lock, lockPath, laser } = await prepareCase(project);
    const out = join(project.root, "out");
    const planPath = join(project.root, "plan.json");
    const planResult = await runPlan(project, lockPath, planPath);
    assert.equal(planResult.status, 0, planResult.stderr);
    const plan = await readJson(planPath);

    const result = await runBuild(project, lockPath, out);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /profileDigest sha256:[0-9a-f]{64}/);
    assert.match(result.stderr, /license is UNLICENSED/);
    assert.match(result.stdout, /build: wrote /);
    await assertNoStaging(project);

    const profile = join(out, "payload", "profile");
    const pkgText = await readFile(join(profile, "package.json"), "utf8");
    assert.equal(pkgText, JSON.stringify(EXPECTED_PACKAGE, null, 2) + "\n");
    assert.deepEqual(Object.keys(JSON.parse(pkgText)), [
      "name",
      "version",
      "private",
      "dsh",
      "dependencies",
    ]);

    const patch = await readFile(join(profile, "cordis.patch.yml"), "utf8");
    assert.match(
      patch,
      /^# >>> dsh-v1\.5 managed UI block（勿手改；升级会替换）$/m,
    );
    assert.match(patch, /^# <<< dsh-v1\.5 managed UI block$/m);
    let cursor = -1;
    for (const [id, name] of EXPECTED_ENTRIES) {
      const marker = "- id: " + id + "\n  name: '" + name + "'\n  disabled: true";
      const index = patch.indexOf(marker);
      assert.notEqual(index, -1, "missing managed block entry " + id);
      assert.ok(index > cursor, "managed block entries must keep their order");
      cursor = index;
    }
    assert.doesNotMatch(patch, /ui-settings-account/);
    assert.doesNotMatch(patch, /ui-settings-plugin-inventory/);

    assert.equal(
      await readFile(join(profile, "cordis.yml"), "utf8"),
      plan.profile.cordis,
    );
    assert.equal(
      await readFile(join(profile, "pnpm-workspace.yaml"), "utf8"),
      plan.profile.pnpmWorkspace,
    );
    assert.equal(
      await readFile(join(profile, "pnpm-lock.yaml"), "utf8"),
      plan.profile.pnpmLock,
    );
    assert.equal(
      await readFile(join(profile, "vendor", TGZ_NAME)).then((data) => sha256(data)),
      laser.sha256,
    );
    assert.equal(
      (await readJson(join(profile, "node_modules", PLUGIN, "package.json")))
        .version,
      "0.2.0",
    );
    assert.ok(await lstat(join(profile, "node_modules", PLUGIN, "client.js")));

    const lockCopy = await readJson(join(out, "payload", "plugins.lock.json"));
    assert.deepEqual(lockCopy, lock);
    assert.equal(
      await readFile(join(out, "payload", "plugins.lock.json"), "utf8"),
      JSON.stringify(lock, null, 2) + "\n",
    );

    const manifestText = await readFile(
      join(out, "payload", "install-manifest.json"),
      "utf8",
    );
    const manifest = JSON.parse(manifestText);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.release, "1.5.0");
    assert.equal(manifest.baseVersion, BASE);
    assert.deepEqual(manifest.installer, INSTALLER);
    assert.equal(manifest.profileDigest, plan.profileDigest);
    assert.equal(manifest.profileDigest, await digestTree(profile));
    assert.equal(manifest.internalOnly, true);
    assert.deepEqual(Object.keys(manifest), [
      "schemaVersion",
      "release",
      "baseVersion",
      "installer",
      "profileDigest",
      "plugins",
      "internalOnly",
    ]);
    assert.equal(manifest.plugins.length, 3);
    assert.deepEqual(
      manifest.plugins.map((plugin) => plugin.name),
      ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", PLUGIN],
    );
    assert.deepEqual(manifest.plugins[2], {
      name: PLUGIN,
      version: "0.2.0",
      source: {
        type: "file",
        ref: "vendor/" + TGZ_NAME,
        sha256: laser.sha256,
      },
      license: "UNLICENSED",
      engines: { dsh: ">=0.2.2-rc.5", node: ">=22" },
      sizeMB: Math.round((laser.sizeBytes / (1024 * 1024)) * 10) / 10,
      enabled: true,
      pythonDeps: ["openpyxl>=3.1.5", "Pillow>=12.3.0"],
    });

    const { files, dirs } = await walk(out);
    const payloadFiles = files
      .filter((path) => path.startsWith(join(out, "payload")))
      .map((path) => toPosix(relative(out, path)))
      .sort();
    const lines = (await readFile(join(out, "sha256sums.txt"), "utf8"))
      .trimEnd()
      .split("\n");
    assert.equal(lines.length, payloadFiles.length);
    const sumsPaths = [];
    for (const line of lines) {
      const match = /^([0-9a-f]{64})  (payload\/.+)$/.exec(line);
      assert.ok(match, "bad sha256sums line: " + line);
      assert.equal(await fileSha(join(out, ...match[2].split("/"))), match[1]);
      sumsPaths.push(match[2]);
    }
    assert.deepEqual(sumsPaths, payloadFiles);
    assert.ok(!lines.some((line) => line.endsWith("sha256sums.txt")));

    assert.deepEqual(
      files
        .filter((path) => path.startsWith(profile))
        .map((path) => toPosix(relative(profile, path)))
        .sort(),
      plan.profileFiles.map((file) => file.path),
    );

    for (const path of files) {
      assert.equal(
        (await lstat(path)).mtimeMs,
        0,
        "file mtime must be fixed: " + path,
      );
    }
    for (const path of dirs) {
      assert.equal(
        (await lstat(path)).mtimeMs,
        0,
        "directory mtime must be fixed: " + path,
      );
    }

    const text = await Promise.all(
      files
        .filter((path) => !path.endsWith(".tgz"))
        .map((path) => readFile(path, "utf8")),
    );
    for (const body of text) {
      assert.ok(!body.includes("%TSD-Header-###%"));
      assert.doesNotMatch(body, /(^|[^a-z])link:/);
      assert.doesNotMatch(body, /[A-Za-z]:[\\/]/);
    }
  });
});

test("two builds produce byte-identical sha256sums and digests", async () => {
  await withProject(async (project) => {
    const { lockPath } = await prepareCase(project);
    const outA = join(project.root, "out-a");
    const outB = join(project.root, "out-b");

    assert.equal((await runBuild(project, lockPath, outA)).status, 0);
    const sumsA = await readFile(join(outA, "sha256sums.txt"), "utf8");
    const digestA = (await readJson(join(outA, "payload", "install-manifest.json")))
      .profileDigest;

    assert.equal((await runBuild(project, lockPath, outB)).status, 0);
    const sumsB = await readFile(join(outB, "sha256sums.txt"), "utf8");
    const digestB = (await readJson(join(outB, "payload", "install-manifest.json")))
      .profileDigest;

    assert.equal(sumsA, sumsB);
    assert.equal(digestA, digestB);

    assert.equal((await runBuild(project, lockPath, outA)).status, 0);
    assert.equal(await readFile(join(outA, "sha256sums.txt"), "utf8"), sumsA);
    await assertNoStaging(project);
  });
});

test("changing the vendor archive rebuilds without a CLI change", async () => {
  await withProject(async (project) => {
    const version = "0.3.0";
    const name = "local-dsh-laser-report-" + version + ".tgz";
    const laser = await addTgz(project, name, laserPackage({ version }));
    const lock = validLock(laser, {}, version);
    const lockPath = await writeLock(project, lock);
    const out = join(project.root, "out");

    const result = await runBuild(project, lockPath, out);
    assert.equal(result.status, 0, result.stderr);

    const pkg = await readJson(join(out, "payload", "profile", "package.json"));
    assert.deepEqual(pkg.dsh.profile.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      PLUGIN,
    ]);
    assert.equal(pkg.dependencies[PLUGIN], "file:./vendor/" + name);
    assert.equal(
      (
        await readJson(
          join(out, "payload", "profile", "node_modules", PLUGIN, "package.json"),
        )
      ).version,
      version,
    );
    const manifest = await readJson(
      join(out, "payload", "install-manifest.json"),
    );
    assert.equal(manifest.plugins[2].version, version);
    assert.equal(manifest.plugins[2].source.ref, "vendor/" + name);
    assert.equal(manifest.plugins[2].source.sha256, laser.sha256);
    assert.ok(await lstat(join(out, "payload", "profile", "vendor", name)));
    await assert.rejects(
      lstat(join(out, "payload", "profile", "vendor", TGZ_NAME)),
    );
  });
});

test("build requires --offline", async () => {
  await withProject(async (project) => {
    const { lockPath } = await prepareCase(project);
    const out = join(project.root, "out");
    const result = await runBuild(project, lockPath, out, []);

    assert.equal(result.status, 2);
    assert.match(result.stderr, /--offline is required/);
    await assert.rejects(lstat(out));
  });
});

test("build failures exit non-zero and leave no payload", async (t) => {
  const cases = [
    {
      name: "missing vendor archive",
      pattern: /vendor archive not found/,
      prepare: async (project) => {
        const prepared = await prepareCase(project);
        await rm(join(project.vendor, TGZ_NAME), { force: true });
        return prepared;
      },
    },
    {
      name: "sha256 mismatch",
      pattern: /sha256 mismatch/,
      lockMutator: (lock) => {
        lock.plugins[2].source.sha256 = "0".repeat(64);
      },
    },
    {
      name: "copyleft license",
      pattern: /copyleft license not allowed/,
      files: packageWith((pkg) => {
        pkg.license = "GPL-3.0-only";
      }),
    },
    {
      name: "missing engines",
      pattern: /missing engines/,
      files: packageWith((pkg) => {
        delete pkg.engines;
      }),
    },
    {
      name: "unparseable client bundle",
      pattern: /parseable classic script/,
      files: (() => {
        const files = laserPackage();
        files["client.js"] = "export default {};\n";
        return files;
      })(),
    },
    {
      name: "link dependency",
      pattern: /link:/,
      files: packageWith((pkg) => {
        pkg.dependencies = { "left-pad": "link:../left-pad" };
      }),
    },
    {
      name: "python dependency outside the runtime",
      pattern: /not bundled in the runtime/,
      files: packageWith((pkg) => {
        pkg.dsh.pythonDeps = ["numpy>=2.0.0"];
      }),
    },
    {
      name: "green-shield ciphertext in the vendor archive",
      pattern: /%TSD-Header-###%/,
      files: (() => {
        const files = laserPackage();
        files["notes.md"] =
          "x".repeat(100) + "\n%TSD-Header-###%\n";
        return files;
      })(),
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      await withProject(async (project) => {
        const prepared = item.prepare
          ? await item.prepare(project)
          : await prepareCase(project, {
              files: item.files,
              lockMutator: item.lockMutator,
            });
        const out = join(project.root, "out");
        const result = await runBuild(project, prepared.lockPath, out);

        assert.notEqual(result.status, 0, result.stdout);
        assert.match(result.stderr, item.pattern);
        await assert.rejects(lstat(out));
        await assertNoStaging(project);
      });
    });
  }
});

test("a failed rebuild preserves an existing payload", async () => {
  await withProject(async (project) => {
    const { lock, lockPath } = await prepareCase(project);
    const out = join(project.root, "out");
    assert.equal((await runBuild(project, lockPath, out)).status, 0);
    const before = await snapshotTree(out);
    const sums = await readFile(join(out, "sha256sums.txt"), "utf8");

    lock.plugins[2].source.sha256 = "0".repeat(64);
    await writeLock(project, lock);
    const result = await runBuild(project, lockPath, out);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /sha256 mismatch/);
    assert.deepEqual(await snapshotTree(out), before);
    assert.equal(await readFile(join(out, "sha256sums.txt"), "utf8"), sums);
    await assertNoStaging(project);
  });
});

test("build refuses to replace the working directory", async () => {
  await withProject(async (project) => {
    const { lockPath } = await prepareCase(project);
    const before = await snapshotTree(project.root);
    const result = await runBuild(project, lockPath, project.root);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refusing to build into the working directory/);
    assert.deepEqual(await snapshotTree(project.root), before);
  });
});
