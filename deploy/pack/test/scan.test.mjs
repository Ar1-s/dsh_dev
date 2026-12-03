import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";

import {
  CLI,
  addTgz,
  cleanup,
  createProject,
  laserPackage,
  runScan,
  snapshotTree,
  validLock,
  writeLock,
} from "./helpers/fixture.mjs";

const TGZ_NAME = "local-dsh-laser-report-0.2.0.tgz";
const PLUGIN = "@local/dsh-laser-report";

async function assertNoWrites(before, after) {
  assert.deepEqual(
    [...after.keys()].sort(),
    [...before.keys()].sort(),
    "scan must not create or remove files",
  );
  for (const [path, info] of before) {
    assert.deepEqual(after.get(path), info, "scan must not modify " + path);
  }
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

async function expectBlocked({
  files = laserPackage(),
  mutateLock,
  pattern,
  pluginName = PLUGIN,
}) {
  await withProject(async (project) => {
    const laser = await addTgz(project, TGZ_NAME, files);
    const lock = validLock(laser);
    if (mutateLock) mutateLock(lock, laser);
    const lockPath = await writeLock(project, lock);
    const before = await snapshotTree(project.root);
    const result = runScan(project, lockPath, ["--json"]);
    const after = await snapshotTree(project.root);

    assert.notEqual(
      result.status,
      0,
      "expected non-zero exit; stdout=" + result.stdout,
    );
    assert.match(result.stderr, pattern);
    assert.match(result.stderr, new RegExp(pluginName.replace("/", "\\/")));
    await assertNoWrites(before, after);
  });
}

test("scan reports builtin and file plugins and writes nothing", async () => {
  await withProject(async (project) => {
    const laser = await addTgz(project, TGZ_NAME, laserPackage());
    const lock = await writeLock(project, validLock(laser));
    const before = await snapshotTree(project.root);

    const result = runScan(project, lock, ["--json"]);
    const after = await snapshotTree(project.root);

    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.baseVersion, "0.2.2-rc.5");
    assert.equal(report.internalOnly, true);
    assert.equal(report.plugins.length, 3);

    const [base, webApp, laserEntry] = report.plugins;
    assert.deepEqual(base, {
      name: "@deepseek-ai/dsh-base",
      version: "0.2.2-rc.5",
      source: { type: "builtin", ref: "desktop:0.2.2-rc.5" },
      license: "MIT",
      engines: { dsh: ">=0.2.2-rc.5", node: ">=22" },
      sizeBytes: 0,
      pythonDeps: [],
      client: "builtin",
      enabled: true,
    });
    assert.equal(webApp.name, "@deepseek-ai/dsh-web-app");
    assert.deepEqual(webApp.source, {
      type: "builtin",
      ref: "desktop:0.2.2-rc.5",
    });

    assert.equal(laserEntry.name, PLUGIN);
    assert.equal(laserEntry.version, "0.2.0");
    assert.deepEqual(laserEntry.source, {
      type: "file",
      ref: "vendor/" + TGZ_NAME,
      sha256: laser.sha256,
    });
    assert.equal(laserEntry.license, "UNLICENSED");
    assert.deepEqual(laserEntry.engines, {
      dsh: ">=0.2.2-rc.5",
      node: ">=22",
    });
    assert.equal(laserEntry.sizeBytes, laser.sizeBytes);
    assert.deepEqual(laserEntry.pythonDeps, [
      "openpyxl>=3.1.5",
      "Pillow>=12.3.0",
    ]);
    assert.deepEqual(laserEntry.client, {
      path: "client.js",
      platform: "web",
    });
    assert.equal(laserEntry.enabled, true);

    await assertNoWrites(before, after);
  });
});

test("human output contains every documented field", async () => {
  await withProject(async (project) => {
    const laser = await addTgz(project, TGZ_NAME, laserPackage());
    const lock = await writeLock(project, validLock(laser));
    const result = runScan(project, lock);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /@deepseek-ai\/dsh-base 0\.2\.2-rc\.5/);
    assert.match(result.stdout, /source=builtin:desktop:0\.2\.2-rc\.5/);
    assert.match(result.stdout, /license=MIT/);
    assert.match(result.stdout, /engines=dsh:>=0\.2\.2-rc\.5,node:>=22/);
    assert.match(result.stdout, /size=\d+B/);
    assert.match(result.stdout, /client=client\.js \(web\)/);
    assert.match(result.stdout, /pythonDeps=openpyxl>=3\.1\.5, Pillow>=12\.3\.0/);
    assert.match(result.stdout, /3 plugin\(s\) OK/);
  });
});

test("enabled:false is skipped without reading its vendor archive", async () => {
  await withProject(async (project) => {
    const laser = await addTgz(project, TGZ_NAME, laserPackage());
    const lock = validLock(laser);
    lock.plugins[2].enabled = false;
    const lockPath = await writeLock(project, lock);
    await cleanupTgz(project);

    const result = runScan(project, lockPath, ["--json"]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.plugins.length, 3);
    assert.deepEqual(report.plugins[2], {
      name: PLUGIN,
      version: "0.2.0",
      source: {
        type: "file",
        ref: "vendor/" + TGZ_NAME,
        sha256: laser.sha256,
      },
      license: null,
      engines: null,
      sizeBytes: null,
      pythonDeps: [],
      client: null,
      enabled: false,
      skipped: true,
    });
  });
});

async function cleanupTgz(project) {
  const { rm } = await import("node:fs/promises");
  await rm(project.vendor + "/" + TGZ_NAME, { force: true });
}

test("missing license blocks the scan", async () => {
  await expectBlocked({
    files: packageWith((pkg) => delete pkg.license),
    pattern: /missing license/,
  });
});

test("missing engines blocks the scan", async () => {
  await expectBlocked({
    files: packageWith((pkg) => delete pkg.engines),
    pattern: /missing engines/,
  });
});

test("unparseable client bundle blocks the scan", async () => {
  const files = laserPackage();
  files["client.js"] = "export default {};\n";
  await expectBlocked({
    files,
    pattern: /parseable classic script/,
  });
});

test("link: dependency blocks the scan", async () => {
  await expectBlocked({
    files: packageWith((pkg) => {
      pkg.dependencies = { "left-pad": "link:../left-pad" };
    }),
    pattern: /link:/,
  });
});

test("absolute dependency path blocks the scan", async () => {
  await expectBlocked({
    files: packageWith((pkg) => {
      pkg.dependencies = { evil: "/opt/evil" };
    }),
    pattern: /must be relative/,
  });
});

test("Python package outside the runtime subset blocks the scan", async () => {
  await expectBlocked({
    files: packageWith((pkg) => {
      pkg.dsh.pythonDeps = ["numpy>=2.0.0"];
    }),
    pattern: /not bundled in the runtime/,
  });
});

test("Python requirement above the runtime version blocks the scan", async () => {
  await expectBlocked({
    files: packageWith((pkg) => {
      pkg.dsh.pythonDeps = ["openpyxl>=9.0.0"];
    }),
    pattern: /not satisfied by runtime/,
  });
});


test("Python compatible release requirements and browser object are accepted", async () => {
  await withProject(async (project) => {
    const files = packageWith((pkg) => {
      pkg.dsh.pythonDeps = ["openpyxl~=3.1.5", "Pillow~=12.3"];
      pkg.browser = { "./server.js": "./client.js", fs: false };
    });
    const laser = await addTgz(project, TGZ_NAME, files);
    const lock = await writeLock(project, validLock(laser));
    const result = runScan(project, lock, ["--json"]);

    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.plugins[2].pythonDeps, [
      "openpyxl~=3.1.5",
      "Pillow~=12.3",
    ]);
  });
});

test("non-array pythonDeps blocks the scan", async () => {
  await expectBlocked({
    files: packageWith((pkg) => {
      pkg.dsh.pythonDeps = "openpyxl";
    }),
    pattern: /pythonDeps must be an array/,
  });
});

test("builtin version must match baseVersion", async () => {
  await expectBlocked({
    mutateLock: (lock) => {
      lock.plugins[0].version = "0.2.2-rc.4";
    },
    pattern: /builtin version must match baseVersion/,
    pluginName: "@deepseek-ai/dsh-base",
  });
});

test("engines below the release floor are rejected", async () => {
  await expectBlocked({
    files: packageWith((pkg) => {
      pkg.engines = { dsh: ">=0.2.0", node: ">=18" };
    }),
    pattern: /engines\.dsh .*below required|engines\.node .*below required/,
  });
});

test("builtin descriptors must accept the lock baseVersion", async () => {
  await expectBlocked({
    mutateLock: (lock) => {
      lock.baseVersion = "0.2.0";
      for (const plugin of lock.plugins) {
        if (plugin.source.type === "builtin") {
          plugin.version = "0.2.0";
          plugin.source.ref = "desktop:0.2.0";
        }
      }
    },
    pattern: /builtin .* does not accept baseVersion 0\.2\.0/,
    pluginName: "@deepseek-ai/dsh-base",
  });
});

test("all plugins disabled is rejected", async () => {
  await expectBlocked({
    mutateLock: (lock) => {
      for (const plugin of lock.plugins) plugin.enabled = false;
    },
    pattern: /at least one plugin must be enabled/,
    pluginName: "lock",
  });
});

test("types path outside the payload blocks the scan", async () => {
  await expectBlocked({
    files: packageWith((pkg) => {
      pkg.types = "../evil.d.ts";
    }),
    pattern: /package\.json types must not contain \.\./,
  });
});

test("imports path outside the payload blocks the scan", async () => {
  await expectBlocked({
    files: packageWith((pkg) => {
      pkg.imports = { "#evil": "/opt/evil.js" };
    }),
    pattern: /package\.json imports\.#evil must be relative/,
  });
});

test("duplicate plugin name is rejected", async () => {
  await expectBlocked({
    mutateLock: (lock) => {
      lock.plugins.push({ ...lock.plugins[0] });
    },
    pattern: /duplicate plugin name/,
    pluginName: "@deepseek-ai/dsh-base",
  });
});

test("unknown source.type is rejected", async () => {
  await expectBlocked({
    mutateLock: (lock) => {
      lock.plugins[2].source.type = "npm";
    },
    pattern: /unknown source\.type/,
  });
});

test("vendor ref containing .. is rejected", async () => {
  await expectBlocked({
    mutateLock: (lock) => {
      lock.plugins[2].source.ref = "vendor/../evil.tgz";
    },
    pattern: /\.\. segments/,
  });
});

test("vendor ref containing a drive letter is rejected", async () => {
  await expectBlocked({
    mutateLock: (lock) => {
      lock.plugins[2].source.ref = "C:/evil.tgz";
    },
    pattern: /drive letter/,
  });
});

test("sha256 mismatch is rejected", async () => {
  await expectBlocked({
    mutateLock: (lock) => {
      lock.plugins[2].source.sha256 = "0".repeat(64);
    },
    pattern: /sha256 mismatch/,
  });
});

test("missing --lock is a usage error", () => {
  const result = spawnSync(process.execPath, [CLI, "scan"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--lock is required/);
});
