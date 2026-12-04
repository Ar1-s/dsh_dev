# Release bundle builder

Assembles the shippable DSH v1.5 Windows directory from a clean checkout.

## Requirements

- Windows x64 with .NET Framework 4.8 `csc.exe` (used for the C# launcher).
- Node.js 22 or newer.
- The official DeepSeek Harness installer pinned in
  `deploy/pack/lib/release.mjs`. Its filename, size and SHA-256 must match.
- The vendored plugin archive in `deploy/pack/vendor/` (committed).

No network access is used; `--offline` is mandatory.

## Build

```powershell
node deploy/release/cli.mjs build `
  --official C:\path\to\deepseek-harness-0.2.2-rc.5-win-x64.exe `
  --out .cache\v15-release\DSH-v1.5 `
  --company "Your Company" `
  --offline
```

Or through the package script, appending the required arguments:

```powershell
npm run release:build -- --official C:\path\to\deepseek-harness-0.2.2-rc.5-win-x64.exe --out .cache\v15-release\DSH-v1.5 --company "Your Company"
```

The output directory is replaced atomically. It contains:

```
DSH-v1.5/
  安装 DSH v1.5.exe
  official/deepseek-harness-0.2.2-rc.5-win-x64.exe
  payload/{profile,plugins.lock.json,install-manifest.json}
  NOTICE.txt
  README-安装说明.txt
  version.json
  sha256sums.txt
  check-install.ps1
  restore-profile.ps1
```

Everything under the directory except `sha256sums.txt` itself has a line in
`sha256sums.txt` (sorted, forward-slash paths).

## Verify

Re-check a copied or transported release directory before handing it out:

```powershell
node deploy/release/cli.mjs verify --dir .cache\v15-release\DSH-v1.5
```

`verify` re-reads every file, checks the full `sha256sums.txt` and the
`version.json` / `install-manifest.json` linkage, and rejects files that start
with a transparent-encryption header such as `%TSD-Header-###%`. It only
reads; it never repairs a bundle.

## Transparent encryption

Transparent DLP / green-shield products (for example 天锐绿盾/TSD) can decide
to encrypt text files written by a process they do not trust *after that
process exits*. The build then still succeeds and writes correct hashes, but
the directory on disk contains ciphertext and no longer verifies. This is a
property of the build host, not of the bundle format.

On such a host, run the build from a DLP-trusted process (for example the DSH
application's own Node runtime) and run `verify` afterwards. If `verify`
reports `transparently encrypted (TSD header)`, rebuild on a host or with an
interpreter that the DLP policy trusts; do not distribute the affected files.
The release tests exercise the same builder with test-mode launchers and a
stand-in installer, so they are not affected by a host DLP policy.

## Determinism

Two builds from the same lock, vendor archive, official installer and wrapper
sources produce byte-identical files and therefore the same `sha256sums.txt`.
The legacy .NET Framework compiler does not emit deterministic PE files, so
`deploy/wrapper/build.mjs` normalises the PE timestamp and the MVID before the
wrapper is copied into the bundle. All file and directory mtimes are set to the
Unix epoch. Do not pass `--wrapper` for a production build; it exists only so
tests can substitute a test-mode launcher.

The pinned installer metadata is intentionally verified rather than accepted
from an arbitrary JSON file. `--installer-metadata` exists only for tests that
use a compiled stand-in installer, and the CLI rejects it unless `--test-mode`
is passed as well; the library enforces the same rule and only accepts an
override when `testMode: true` is set.

## Exit codes

Release builder CLI:

| Code | Meaning |
| --- | --- |
| 0 | success (or `--help`) |
| 1 | build/verify rejected the bundle, or an internal error |
| 2 | usage error (unknown option, missing required option, metadata without `--test-mode`) |

Wrapper (`安装 DSH v1.5.exe`):

| Code | Meaning |
| --- | --- |
| 0 | installed and launched |
| 1 | unexpected error during installation (see the log) |
| 2 | package/manifest/official-installer verification failed |
| 3 | official installer did not complete successfully (silent and GUI attempts failed, or it timed out) |
| 4 | official installer finished without a usable app |
| 5 | profile installation or digest verification failed |
| 6 | in-app updater could not be disabled |
| 7 | DeepSeek Harness is running |
| 8 | unsupported environment, disk space or target not writable |
| 9 | installed, but the app could not be launched |

Support scripts: `check-install.ps1` returns 0 when all checks pass and 1 when
any check fails. `restore-profile.ps1` returns 0 on success/`-List`, 2 for a
usage or precondition error, and 3 when the selected backup has nothing to
restore.

## Tests

```powershell
node --test "deploy/release/test/*.test.mjs"
```

The suite builds two complete bundles with a test-mode wrapper and a stand-in
installer, compares them, runs the leak scan, and exercises the full
"copy directory -> run wrapper -> launch app -> check-install.ps1" path in a
temporary root. It also checks `restore-profile.ps1` only restores the four
profile config files plus the internal laser plugin and never touches
credentials or sessions.

## Support scripts on encrypted endpoints

`check-install.ps1` is read-only. On endpoints running a transparent DLP /
green-shield product, the profile `cordis.patch.yml` may be stored encrypted
for PowerShell even though the application can read it. When the file starts
with the TSD header, the script calls the application's bundled Node
(`resources/runtime/primary-runtime/dependencies/node/bin/node.exe`) once to
read the plaintext, without writing anything. `-NodeExe` can override that
path for diagnostics. `restore-profile.ps1` only copies files out of a backup;
it never deletes the profile or `.dsh` root and never touches credentials,
sessions, workspaces or attachments.
