# Pack scan, plan, build

deploy/pack/cli.mjs turns a release lock into the v1.5 desktop payload. It has
three stages:

- scan — validate the lock and every enabled plugin; writes no files.
- plan — materialize the profile in memory, compute the profile digest, and
  write one readable plan JSON. It does not write a payload.
- build — write the deterministic payload and checksums.

Issue #49 introduced the lock contract and scan/preflight. Issue #50 added the
release-grade laser tarball and its manifest. Issue #51 adds plan/build and the
materialized profile.

## Usage

    node deploy/pack/cli.mjs scan --lock release/plugins.lock.json
    node deploy/pack/cli.mjs plan --lock release/plugins.lock.json --out .cache/v15-pack/plan.json
    node deploy/pack/cli.mjs build --lock release/plugins.lock.json --out .cache/v15-pack/out --offline

--lock is required. --vendor defaults to deploy/pack/vendor (relative to this
directory). Relative paths resolve from the current working directory. plan
requires --out and --yes when stdin is not a TTY. build requires --out and
--offline.

The npm scripts use the canonical lock and output paths:

    npm run pack:scan
    npm run pack:plan -- --yes
    npm run pack:build

Exit codes:

| code | meaning |
| --- | --- |
| 0 | the command completed; the plan or payload was written |
| 1 | the lock was rejected, a preflight check failed, or the plan was cancelled |
| 2 | usage error (missing/unknown option, non-TTY plan without --yes) |

All commands read the lock and vendor archives only. They never consult the
network, a user profile, or the installed desktop app. Tests enforce this with a
network guard and temporary fixture directories.

## scan

scan prints one line per lock entry and a summary. --json prints the
machine-readable report. It writes no files. The lock schema and preflight
checks are described below.

## plan

plan runs preflight, materializes the profile file set, and writes one JSON
document. It never creates payload/. Fields:

| field | meaning |
| --- | --- |
| schemaVersion, release, baseVersion | plan format, release 1.5.0, lock base version |
| installer | the official installer record embedded in the manifest |
| lock.sourceSha256 | sha256 of the lock file bytes |
| lock.payloadSha256 | sha256 of the canonical lock JSON copied into the payload |
| profile.packageJson | the exact profile package.json object |
| profile.cordisPatch, profile.cordis, profile.pnpmWorkspace, profile.pnpmLock | exact text written into the profile |
| plugins | enabled plugins in lock order, with source, license, engines, size, Python deps, and package file hashes |
| profileFiles | every materialized profile file, sorted by path, with size and sha256 |
| profileDigest | digest of profileFiles (algorithm below) |
| outputs | relative payload and checksum paths |
| warnings | non-blocking preflight warnings such as UNLICENSED |

By default plan asks for confirmation after preparing the plan and shows the
digest; refusing the prompt exits 1 without writing. --yes is required for CI.
--json prints the same document that is written to --out.

## build

build writes:

    out/
      payload/
        profile/
          package.json
          cordis.patch.yml
          cordis.yml
          pnpm-workspace.yaml
          pnpm-lock.yaml
          vendor/<name>-<version>.tgz
          node_modules/@local/dsh-laser-report/...
        plugins.lock.json
        install-manifest.json
      sha256sums.txt

--offline is required to make the contract explicit: the builder never uses the
network, never runs pnpm, and never reads the desktop app. The complete profile
is extracted from the vendored tarballs into payload/profile.

The command reads every written file back and compares its sha256 with the
in-memory payload. It then sets every file and directory mtime to the epoch
(SOURCE_DATE_EPOCH=0), writes and verifies sha256sums.txt, and only then swaps
the finished directory into --out. A failure removes the staging directory and
leaves an existing --out untouched; a half-written payload is never exposed. The
builder refuses to use the current working directory (or an ancestor) as --out.

### profile package.json

With the canonical lock the file is:

    {
      "name": "dsh-v15-desktop",
      "version": "1.5.0",
      "private": true,
      "dsh": {
        "profile": {
          "bundles": [
            "@deepseek-ai/dsh-base",
            "@deepseek-ai/dsh-web-app",
            "@local/dsh-laser-report"
          ]
        }
      },
      "dependencies": {
        "@local/dsh-laser-report": "file:./vendor/local-dsh-laser-report-0.2.0.tgz"
      }
    }

The bundle order is fixed: the two builtins first, then enabled file plugins in
lock order. Only the vendor packages are dependencies. There are no link:
dependencies, absolute paths, drive letters, or junctions. The base and web-app
builtins stay in dsh.profile.bundles and are not copied into
profile/node_modules; the official app supplies them.

profile/node_modules is materialized by extracting the vendored tarballs. It
does not contain node_modules, __pycache__, or .DS_Store entries from inside a
package. The installer never runs pnpm.

### Managed UI block

profile/cordis.patch.yml is a managed block with id, single-quoted plugin name,
and disabled: true for exactly these five plugin rows:

- ui-plugin-manager / @deepseek-ai/dsh-client-ui-plugin-manager
- ui-schedule / @deepseek-ai/dsh-client-ui-schedule
- ui-cordis / @deepseek-ai/dsh-client-ui-cordis
- ui-account-notifications / @deepseek-ai/dsh-client-ui-account-notifications
- ui-settings-plugins / @deepseek-ai/dsh-client-ui-settings-plugins

The block is bounded by the markers "# >>> dsh-v1.5 managed UI block（勿手改；升级会替换）"
and "# <<< dsh-v1.5 managed UI block". ui-settings-account is not disabled.
ui-settings-plugin-inventory is never added.

### pnpm-lock.yaml

profile/pnpm-lock.yaml is generated deterministically from the enabled vendor
plugins. It uses lockfileVersion 9.0, one file: dependency per vendor tarball,
and the sha512 integrity of that tarball. The builder never runs pnpm and never
resolves npm dependencies; the lockfile exists so the profile tree matches spec
5.1 and so a later pnpm check has a canonical starting point. The app and
installer never read it.

## Install manifest and profileDigest

payload/install-manifest.json has this key order:

    {
      "schemaVersion": 1,
      "release": "1.5.0",
      "baseVersion": "0.2.2-rc.5",
      "installer": {
        "file": "official/deepseek-harness-0.2.2-rc.5-win-x64.exe",
        "size": 299593552,
        "sha256": "013e28bc8c714749331308386d814108336851914d243aa6bcfd14de1ab30923",
        "signer": "CN=Hangzhou DeepSeek Artificial Intelligence Co., Ltd.",
        "notAfter": "2027-09-01T16:49:44+08:00"
      },
      "profileDigest": "sha256:<64 hex>",
      "plugins": [
        {
          "name": "@deepseek-ai/dsh-base",
          "version": "0.2.2-rc.5",
          "source": { "type": "builtin", "ref": "desktop:0.2.2-rc.5" },
          "license": "MIT",
          "engines": { "dsh": ">=0.2.2-rc.5", "node": ">=22" },
          "sizeMB": 0,
          "enabled": true,
          "pythonDeps": []
        },
        {
          "name": "@deepseek-ai/dsh-web-app",
          "version": "0.2.2-rc.5",
          "source": { "type": "builtin", "ref": "desktop:0.2.2-rc.5" },
          "license": "MIT",
          "engines": { "dsh": ">=0.2.2-rc.5", "node": ">=22" },
          "sizeMB": 0,
          "enabled": true,
          "pythonDeps": []
        },
        {
          "name": "@local/dsh-laser-report",
          "version": "0.2.0",
          "source": {
            "type": "file",
            "ref": "vendor/local-dsh-laser-report-0.2.0.tgz",
            "sha256": "<64 hex>"
          },
          "license": "UNLICENSED",
          "engines": { "dsh": ">=0.2.2-rc.5", "node": ">=22" },
          "sizeMB": 0.1,
          "enabled": true,
          "pythonDeps": ["openpyxl>=3.1.5", "Pillow>=12.3.0"]
        }
      ],
      "internalOnly": true
    }

Only enabled plugins are listed, in lock order. sizeMB is the archive size in
MiB rounded to one decimal. The installer record is pinned in lib/release.mjs;
the lock baseVersion must match the version embedded in the installer file name.

profileDigest is the wrapper/installer contract:

1. Collect every regular file under payload/profile, keyed by its
   profile-relative POSIX path.
2. Sort the paths bytewise.
3. For each file, update sha256 with the UTF-8 path, one NUL byte, the file's
   sha256 as 64 lowercase hex characters, and one LF.
4. Format the result as sha256:<64 lowercase hex>.

Mtime, mode, and directory entries are not part of the digest. Recomputing this
after copying the profile must equal install-manifest.json.profileDigest.

sha256sums.txt contains one line per file under payload/, sorted by path:
<64 hex>  payload/<path>. The checksum file itself is not listed. Running
sha256sum -c sha256sums.txt from out/ verifies the payload.

## Determinism

The same lock and vendor archives produce byte-identical sha256sums.txt on every
run: JSON key order is fixed, files are sorted, vendored tarballs are copied
byte-for-byte, extracted files get mtime 0 and mode 0644, and the output
directory is assembled in a staging directory before the swap. There is no
timestamp, random id, host name, user name, or absolute path in any payload file.

Changing the lock to a different vendor tarball (for example laser 0.3.0)
requires no CLI change: the new ref changes the dependency, the materialized
package, and the manifest source/size/sha together.

### Green shield (TSD)

On a build machine with transparent encryption, the Node process can read back
%TSD-Header-###% ciphertext even when it wrote plaintext. Every non-tgz payload
file is checked after write; the build fails with a readable error, exits
non-zero, and leaves no payload. Produce the payload and the vendored tarballs in
a clean environment. The vendor packer applies the same check to its source
blobs.

## Lock schema

    {
      "schemaVersion": 1,
      "baseVersion": "0.2.2-rc.5",
      "plugins": [
        {
          "name": "@deepseek-ai/dsh-base",
          "version": "0.2.2-rc.5",
          "source": { "type": "builtin", "ref": "desktop:0.2.2-rc.5" },
          "enabled": true
        },
        {
          "name": "@local/dsh-laser-report",
          "version": "0.2.0",
          "source": {
            "type": "file",
            "ref": "vendor/local-dsh-laser-report-0.2.0.tgz",
            "sha256": "<64 hex characters>"
          },
          "enabled": true
        }
      ]
    }

Schema rules:

- schemaVersion must be 1; baseVersion must be an exact semver.
- Plugin names must be unique and non-empty; versions must be exact semvers.
- source.type is builtin or file. No npm, link:, or floating version source is
  accepted.
- A builtin ref must be desktop:<baseVersion> and must not declare a sha256.
- A file ref must stay under vendor/, end in .tgz, use forward slashes, and
  contain no drive letter, absolute path, query, fragment, empty segment, or ..
  segment. sha256 is required.
- enabled: false is valid; the entry stays in the lock, is skipped by preflight,
  and does not need its vendor archive to exist. At least one plugin must be
  enabled.

## Preflight checks

1. License. SPDX identifiers must be in the allowlist (MIT, Apache-2.0,
   BSD-2-Clause, BSD-3-Clause, ISC, MPL-2.0, Python-2.0). GPL/AGPL/LGPL/SSPL/EUPL
   are blocked. UNLICENSED is accepted only because this release is internal-only,
   and emits a warning.
2. Engines. engines.dsh and engines.node must exist, accept the base version and
   runtime Node, and not accept versions below the release floor (dsh
   0.2.2-rc.5, node 22). Builtin descriptors provide their own values.
3. Client half. If a client is declared or client.js exists, its path must stay
   inside the package, the file must exist, and it must parse as a classic
   script. dsh.client.platform must be "web".
4. Paths. Dependencies and package entry points must not escape the payload via
   link:, absolute paths, drive letters, or ... A local file dependency is only
   accepted as file:./vendor/<name>.tgz.
5. Python. dsh.pythonDeps must be a subset of the bundled runtime (openpyxl
   3.1.5, Pillow 12.3.0) and its requirements must be satisfied.
6. Redistribution. This release is internal-only. UNLICENSED packages are
   tolerated only under that flag and are reported as warnings. The build writes
   the pinned installer hash/signature record and the license metadata into
   install-manifest.json.

All blocking issues are printed to stderr as <command>: <plugin>: <reason>.
The command exits non-zero and writes no plan or payload when any check fails.
Warnings are also printed to stderr so stdout stays machine-readable.

## Laser release tarball

pack-laser.mjs builds the internal laser plugin tarball from a git ref. It reads
every file from the commit's blobs, never from the worktree, so a local
green-shield (TSD) encryption of .py/.md cannot leak into the archive. The packer
rejects any blob containing the %TSD-Header-###% marker and requires
python/laser.py to start with the plaintext Python coding line.

    node deploy/pack/pack-laser.mjs --repo ../file_analysis --ref v0.2.0

Outputs in deploy/pack/vendor/:

- local-dsh-laser-report-0.2.0.tgz
- local-dsh-laser-report-0.2.0.manifest.json (tgz sha256, size, license,
  internalOnly, engines, pythonDeps, git ref/commit, and per-file size/sha256)

The archive is byte-reproducible: entries are sorted, mtime is 0, mode is 0644,
uid/gid are 0, uname/gname are empty, and the gzip header carries no timestamp.
Build twice and compare the tgz sha256 before updating release/plugins.lock.json.

## Tests

    npm test

The suite uses node:test and builds deterministic fixture tarballs in temporary
directories. It reads release/plugins.lock.json read-only and does not write to
release/ or deploy/sandbox. Fixture cases cover successful plan/build,
byte-identical rebuilds, a vendor version change, and missing vendor, hash
mismatch, copyleft license, missing engines, unparseable client, link:
dependency, unsupported Python dependency, and green-shield ciphertext failures.

On a workstation with green-shield, the plan-build tests must run under a
trusted Node process (for example the desktop application's Electron binary with
ELECTRON_RUN_AS_NODE=1); a plain node.exe writes ciphertext and the builder
correctly rejects it. Normal CI runs the whole suite with npm test.
