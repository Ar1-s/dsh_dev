# Pack scan

`deploy/pack/cli.mjs scan` validates a release lock before packaging. It is the
gate that fails fast when a plugin cannot legally or technically ship in the
v1.5 desktop payload.

Issue #49 implements the lock contract and the scan/preflight command. Issue
#50 adds the release-grade laser tarball and its manifest. The deterministic
`plan` and `build` commands live in #51 and are deliberately not part of this
command yet.

## Usage

```sh
node deploy/pack/cli.mjs scan --lock release/plugins.lock.json
node deploy/pack/cli.mjs scan --lock release/plugins.lock.json --vendor deploy/pack/vendor
node deploy/pack/cli.mjs scan --lock release/plugins.lock.json --json
```

`--lock` is required. `--vendor` defaults to `deploy/pack/vendor` (relative to
this directory). Relative paths are resolved from the current working directory.

Exit codes:

| code | meaning |
| --- | --- |
| 0 | the lock and every enabled plugin passed preflight |
| 1 | the lock was rejected, or at least one preflight check failed |
| 2 | command line usage error |

The command never writes files and never uses the network. Tests enforce both by
running it in a temporary directory with network primitives patched and comparing
a before/after tree snapshot.

## Laser release tarball

`pack-laser.mjs` builds the internal laser plugin tarball from a git ref. It
reads every file from the commit's blobs, never from the worktree, so a local
green-shield (TSD) encryption of `.py`/`.md` cannot leak into the archive. The
packer rejects any blob containing the `%TSD-Header-###%` marker and requires
`python/laser.py` to start with the plaintext Python coding line.

```sh
node deploy/pack/pack-laser.mjs --repo ../file_analysis --ref v0.2.0
```

Outputs in `deploy/pack/vendor/`:

- `local-dsh-laser-report-0.2.0.tgz`
- `local-dsh-laser-report-0.2.0.manifest.json` (tgz sha256, size, license,
  internalOnly, engines, pythonDeps, git ref/commit, and per-file size/sha256)

The packer applies the same license and engines checks as `scan`, so a package
that cannot pass those preflight gates fails before an artifact is written. The
manifest always records `internalOnly: true`; `UNLICENSED` packages emit the
same internal-only warning as the lock scan.

The archive is byte-reproducible: entries are sorted, mtime is 0, mode is 0644,
uid/gid are 0, uname/gname are empty, and the gzip header carries no timestamp.
Build twice and compare the tgz sha256 before updating `release/plugins.lock.json`.

## Lock schema

```json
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
```

Schema rules enforced by `scan`:

- `schemaVersion` must be `1`; `baseVersion` must be an exact semver.
- Plugin names must be unique and non-empty; versions must be exact semvers.
- `source.type` is `builtin` or `file`. No `npm`, `link:`, or floating version
  source is accepted.
- A builtin `ref` must be `desktop:<baseVersion>` and must not declare a
  `sha256`.
- A file `ref` must stay under `vendor/`, end in `.tgz`, use forward slashes,
  and contain no drive letter, absolute path, query, fragment, empty segment, or
  `..` segment. `sha256` is required.
- `enabled: false` is valid; the entry stays in the lock, is skipped by preflight,
  and does not need its vendor archive to exist. At least one plugin must be
  enabled.

## Package metadata

For each enabled file plugin, `scan` reads `package/package.json` and `package/*`
from the vendored tarball. The metadata it understands:

| field | use |
| --- | --- |
| `license` | SPDX expression or `UNLICENSED`; a missing license blocks the scan |
| `engines.dsh` | must accept the lock `baseVersion` and must not accept versions below `0.2.2-rc.5` |
| `engines.node` | must accept the bundled Node runtime (`24.21.0`) and must not accept versions below `22` |
| `dsh.client.platform` | must be `"web"` when a client half is declared |
| `exports["./client"]` | browser entry; defaults to `./client.js` |
| `dsh.pythonDeps` | requirements checked against the bundled Python runtime |
| `dependencies` / `optionalDependencies` / `peerDependencies` | no `link:`, absolute, drive-letter, or `..` paths; `file:` only as `file:./vendor/<name>.tgz` |
| `types` / `typings` / `imports` / `workspaces` / `directories` | same path-escape rules as dependencies |

The builtin packages `@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app` are
described from pinned descriptors (MIT, `dsh >=0.2.2-rc.5`, `node >=22`) rather
than by reading the installed desktop app. That keeps `scan` offline and
deterministic on a release host.

## Preflight checks

1. **License.** SPDX identifiers must be in the allowlist (MIT, Apache-2.0,
   BSD-2-Clause, BSD-3-Clause, ISC, MPL-2.0, Python-2.0). GPL/AGPL/LGPL/SSPL/EUPL
   are blocked. `UNLICENSED` is accepted only because this release is
   internal-only, and emits a warning.
2. **Engines.** `engines.dsh` and `engines.node` must exist, accept the base
   version and runtime Node, and not accept versions below the release floor
   (`dsh 0.2.2-rc.5`, `node 22`). Builtin descriptors provide their own values
   and are checked against the lock `baseVersion`.
3. **Client half.** If a client is declared or `client.js` exists, its path must
   stay inside the package, the file must exist, and it must parse as a classic
   script. `dsh.client.platform` must be `"web"`.
4. **Paths.** Dependencies and package entry points must not escape the payload
   via `link:`, absolute paths, drive letters, or `..`. A local file dependency
   is only accepted as `file:./vendor/<name>.tgz`.
5. **Python.** `dsh.pythonDeps` must be a subset of the bundled runtime
   (`openpyxl 3.1.5`, `Pillow 12.3.0`) and its requirements must be satisfied.
6. **Redistribution.** This release is internal-only. `UNLICENSED` packages are
   tolerated only under that flag and are reported as warnings. Notice files and
   installer hashes are assembled by the build stage (#51), not by `scan`.

All blocking issues are printed to stderr as `scan: <plugin>: <reason>`. The
command exits non-zero and produces no report when any check fails. Warnings are
also printed to stderr so stdout stays machine-readable.

## Output

Human-readable mode prints one line per plugin plus a summary. `--json` prints
the report to stdout:

```json
{
  "schemaVersion": 1,
  "baseVersion": "0.2.2-rc.5",
  "internalOnly": true,
  "plugins": [
    {
      "name": "@local/dsh-laser-report",
      "version": "0.2.0",
      "source": {
        "type": "file",
        "ref": "vendor/local-dsh-laser-report-0.2.0.tgz",
        "sha256": "<64 hex characters>"
      },
      "license": "UNLICENSED",
      "engines": { "dsh": ">=0.2.2-rc.5", "node": ">=22" },
      "sizeBytes": 12345,
      "pythonDeps": ["openpyxl>=3.1.5", "Pillow>=12.3.0"],
      "client": { "path": "client.js", "platform": "web" },
      "enabled": true
    }
  ]
}
```

The plugin array follows lock order. Disabled entries are included with
`"enabled": false` and `"skipped": true`, and their metadata fields are
`null` (or `[]` for `pythonDeps`) because the scan deliberately does not open
their archives.

## Tests

```sh
npm test
```

The suite uses `node:test` and builds deterministic fixture tarballs in a
temporary directory. It reads `release/plugins.lock.json` read-only and does not
write to `release/` or `deploy/sandbox`.
