# T6 acceptance report: local plugin admin sandbox

- Ticket: [#21](https://github.com/Ar1-s/dsh_dev/issues/21) (parent [#15](https://github.com/Ar1-s/dsh_dev/issues/15))
- Date: 2026-11-27
- Repository: `Ar1-s/dsh_dev`, branch `main`
- Base commits: T1 `9ee72dd`, T2 `28ad994`, T3 `51ce884`, T4 `1f71740` + `677214f`, T5 `4e0182c`; T6 `7a41a33` + `fecd56c` + `948d14c`, plus review follow-ups
- Scope: local acceptance of T2-T5 plus the admin-token and audit checks required by #21. Production deployment is **not** performed; the execution path is in `docs/runbooks/plugin-admin-production.md`.
- Local environment: Windows host, Docker Desktop 28.3.3 with Linux containers (x86_64), Docker Compose v2.39.2-desktop.1, Node.js 24.21.0 (bundled DSH runtime), sandbox image `dsh-sandbox:0.2.2-rc.5`.

## 1. How to reproduce

From the repository root:

```bash
# Contract tests only (also executed by verify)
node --test deploy/sandbox/test/*.test.mjs plugins/dsh-plugin-admin/test/api.test.mjs

# Full clean-room acceptance: offline suites, destroy, build/start, smoke,
# collect logs, destroy, seed-lifecycle check, destroy
export DSH_PLUGIN_ADMIN_TOKEN="$(openssl rand -hex 24)"   # >= 32 characters
node deploy/sandbox/sandbox.mjs verify
```

PowerShell equivalent for the token line:

```powershell
$env:DSH_PLUGIN_ADMIN_TOKEN = -join (1..24 | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
```

The token is required for the authorized smoke path. Without it, `smoke`
checks the 503 path and skips the authorized assertions (the offline suite
still covers the authorized path).

Expected final line of `verify`:

```text
sandbox verify passed; logs collected and all sandbox resources were removed
```

`verify` intentionally leaves the container, network, and volume in place when
a step fails, so the failure can be inspected; run
`node deploy/sandbox/sandbox.mjs down` afterwards. The green run summarized in
section 2 exported a token, so the authorized smoke path and the rotation phase
both ran.

## 2. Result summary

| Check | Evidence | Result |
| --- | --- | --- |
| Offline contract suites | `node --test ...`: 65 tests, 65 pass, 0 fail | PASS |
| Clean-room run in one command | `sandbox.mjs verify` (token exported); final success line above | PASS |
| Token generation/injection/rotation/failure-close | `lifecycle` phase 5, executed inside `verify`; section 4 | PASS |
| Audit location/format/retention | `lifecycle` phase 5; smoke step 7; section 5 | PASS (append is best-effort; section 7.3) |
| T2 admin API | offline `api.test.mjs`; smoke step 6 | PASS |
| T3 single-row toggle + audit | offline `api.test.mjs`; smoke step 7 | PASS |
| T4 seed lifecycle | `sandbox.mjs lifecycle` (part of `verify`); offline `lifecycle.test.mjs` | PASS |
| T5 client sync | smoke steps 8-9 | PASS, with the limitations in section 7 |
| Production deployment | not executed, by ticket scope | N/A |

## 3. Acceptance criteria for #21

| Criterion | Where satisfied | Status |
| --- | --- | --- |
| A clean sandbox starts with one command and the full suite is green | `sandbox.mjs verify` now runs the offline suites first, then the clean-room smoke and lifecycle. Section 2 records the green run. Export a token for the authorized smoke path; without one the offline suite still covers authorization and the smoke checks the 503 path. | PASS |
| The acceptance report covers the T2-T5 acceptance items and failure scenarios | Sections 4-7 and the contract tests listed there; audit append failures remain a documented limitation (section 7.3) | PASS |
| The production integration runbook is executable and contains verification and rollback | `docs/runbooks/plugin-admin-production.md` | PASS (documented; execution belongs to the production change) |
| #15 records implementation status and known limitations, and stays open | #15 body update; section 7 is the source text | PASS |

## 4. Admin token checks

### 4.1 Generation and injection

- Production generation: `openssl rand -hex 32` (64 hex characters) as documented in `plugins/dsh-plugin-admin/README.md`. The API accepts any value of at least 32 characters; the sandbox uses a 48-hex random value.
- Injection: `DSH_PLUGIN_ADMIN_TOKEN` is passed to the DSH container and to the smoke container through Compose. The plugin reads the variable per request. Changing it in production is an environment change, so it takes effect on container recreate, not by hot reload.
- Missing or short token: the admin routes answer `503` with `error.code = "admin-token-unconfigured"`, while DSH itself starts normally and the Web UI stays usable. Offline tests: `reports 503 without failing startup when the admin token is not configured` and `reports 503 when the configured admin token is shorter than 32 characters`.
- Wrong or missing `X-Admin-Token`: `401` with `error.code = "admin-token-invalid"`; covered by two offline tests, smoke step 6, and the live rotation step below.
- The token never appears in a response body, the DSH log, or the audit file. The offline suite asserts the response/log path, and smoke step 7 greps the audit file and DSH log.

### 4.2 Rotation (automated in `verify`)

`deploy/sandbox/lifecycle.mjs` phase 5 runs the rotation after the four seed
phases, so it is part of `node deploy/sandbox/sandbox.mjs verify`:

| Step | Assertion |
| --- | --- |
| Write audit records under token A | both accepted toggles add a record; the actor equals `sha256(A).slice(0, 16)`; the daily file is `600 1000:1000` |
| Recreate the container with token B | old A answers `401`; new B answers `200` with `protocol: 1` |
| Read the audit records after the recreate | every record written before the recreate is still present and unchanged |
| Toggle under token B | new records carry `sha256(B).slice(0, 16)`, which differs from the A actor |
| Recreate with an empty token | DSH login still works; the admin list answers `503` |
| Teardown | after phase 5, `main` runs `down -v`; no token or audit file is left behind |

Token values are random per run and are not recorded; the phase asserts the
fingerprints and the status transitions instead. The rotation path is a
container recreate, so plan it as a short maintenance-window action; there is
no dual-token overlap (section 7).

### 4.3 Failure-close behavior

- No token or a token shorter than 32 characters closes only the admin API (`503`); DSH startup and ordinary Web use are unaffected. This is what "fail closed without failing startup" means here.
- Read and toggle routes use the same check, so a toggle cannot be written before the token check. Offline test: `checks the token before reading the toggle body`.
- A rejected request is not audited; the audit file only records admitted toggle attempts.

## 5. Audit checks

### 5.1 Location

- Default: `$DSH_HOME/logs/plugin-admin-audit-YYYY-MM-DD.jsonl`, where the date is the UTC day of the record. In the sandbox this is `/data/dsh-home/logs/plugin-admin-audit-YYYY-MM-DD.jsonl` on the named volume `dsh-sandbox-dsh-home`; smoke reads every matching daily file through a read-only mount, so a run that crosses UTC midnight still finds the records.
- Override: `DSH_PLUGIN_ADMIN_AUDIT_LOG` (absolute path, one file). If `DSH_HOME` is unset, the plugin falls back to `$HOME/logs`.
- The plugin creates the `logs` directory with mode `0700` when it is missing and the file with mode `0600`. It does not change the mode of an existing `DSH_HOME`. Lifecycle phase 5 asserts that the daily file is `600 1000:1000` (the runtime uid:gid).

### 5.2 Format

Append-only JSONL, one object per admitted toggle, in request order:

| Field | Meaning |
| --- | --- |
| `time` | ISO-8601 timestamp written by the plugin |
| `event` | `"toggle"` |
| `route` | `/api/admin/plugins/toggle` |
| `entryId` | the toggled row key |
| `from` / `to` | requested boolean transition |
| `changed` | whether the native state actually changed |
| `application` | `applied`, `restart-required`, `failed`, or `cancelled` |
| `restartReason` | null or the native reason |
| `result` | `accepted` unless the native result was `failed`/`cancelled` |
| `actor` | first 16 hex of SHA-256(token) |

No token value is stored. Reads and rejected requests are not audited. Writes are serialized; a failed write is swallowed so it cannot fail the toggle response (best-effort audit, not a transactional outbox).

### 5.3 Retention

The plugin starts a new file at each UTC day boundary and does not prune old daily files; retention is an operator policy (backup and retention are covered by the runbook and spec §11.5). Phase 5 proved the files survive a container recreate because they live on the named volume, and the pre-recreate records were parsed as JSONL and compared unchanged after the recreate.

## 6. T2-T5 acceptance and failure scenarios

### 6.1 T2 (#17): read-only admin API

Acceptance: owner authentication plus `X-Admin-Token`; `GET /api/admin/plugins`; protocol 1; exactly the seven public fields; bundle/enabled/q filters; stable `entryId` ordering; no token in responses or logs.

| Scenario | Expected | Evidence |
| --- | --- | --- |
| No owner cookie | `401` | smoke step 6 (carrier-level) |
| Missing token header | `401 admin-token-invalid` | offline test; smoke step 6 |
| Wrong token | `401 admin-token-invalid` | offline test; smoke step 6 |
| Token unconfigured | `503 admin-token-unconfigured` | offline test; smoke without token |
| Token shorter than 32 characters | `503 admin-token-unconfigured` | offline test |
| Value-less / repeated / non-boolean filters | `400 invalid-query` | offline test; smoke malformed-query step |
| Unknown bundle filter | empty result, not an error | offline tests |
| Two bundles declare one `entryId` | row is listed with an empty `bundle`, not guessed | offline test |
| Inventory read failure | generic `500`, cause not leaked | offline test |

The API exposes only the row read and row toggle routes; a source-level test asserts that no bundle-level or install/remove operation is referenced.

### 6.2 T3 (#18): single-row toggle and audit

Acceptance: `POST /api/admin/plugins/toggle` with `{entryId, enabled}`; `200` with `changed`/`application`/`restartReason`; same-state repeat is idempotent; single-row isolation; no bundle/install operations; one audit record per admitted toggle.

| Scenario | Expected | Evidence |
| --- | --- | --- |
| Malformed body | `400 invalid-body` | offline test; smoke step 7 |
| Unknown `entryId` | `404`; native call not made | offline test; smoke step 7 |
| Read-only row | `409` with the native reason; no native call | offline test |
| Unreadable inventory | `500` without leaking the cause | offline test |
| Native throws | `500` without leaking the cause | offline test |
| Native return is `failed` | `200` pass-through in the documented shape | offline test |
| Identical repeat | `changed: false`; audited as a second accepted record | offline test; smoke step 7 |
| Sibling rows | unchanged by a single-row toggle | offline test; smoke step 7 |
| Audit write fails | toggle still answers successfully | offline test |
| Audit content | complete fields, no token | offline test; smoke step 7; section 5 |
| Bundle-level operations | absent | offline source-level test; smoke never calls them |

In the sandbox the web profile has HMR, so an accepted leaf toggle reports `application: "applied"`. The `restart-required` result is covered by the offline suite, not by the live sandbox, because no no-HMR profile is built.

### 6.3 T4 (#19): seed lifecycle

Acceptance: one entrypoint contract handles clean start, restart, seed refresh after an upgrade image, a new bundle appearing through the seed, and a stale patch entry; user toggle state survives; old patch is preserved rather than overwritten.

The `lifecycle` phase run inside `verify` executes four phases:

1. Clean start: volume seeded from the image; three fixture rows enabled; `sandbox-extra` absent; volume and image seed ids equal; no profile backup.
2. Restart: disable `sandbox-host` through the admin API; the patch file records `disabled: true`; restart the container; state persists; patch bytes and seed ids unchanged; no backup.
3. Seed refresh: build the upgrade image, assert the seed fingerprint differs, recreate; logs show the refresh and the preserved `cordis.patch.yml`; exactly one new backup (at most three kept); toggle state survives; the new `sandbox-extra` row appears enabled and can be toggled; the old patch is restored byte-for-byte.
4. Stale patch: append a removed row to the patch; restart; the log warns that the entry is not found; startup and the row list continue; the removed row is not listed; the remaining toggles still work.

Failure scenarios covered: container restart, seed fingerprint change, bundle added by a later image, stale patch entry. Not covered: a partial or corrupt backup, a read-only volume at seed-refresh time, and a failed upgrade image build (section 7).

### 6.4 T5 (#20): client sync

Acceptance: a browser-level test toggles a visible client-UI row through the API; with HMR the UI and sidebar entry disappear and return without a navigation; sibling UI survives; a `restart-required` answer is asserted rather than faked; the native page and the API agree.

Smoke steps 8-9 assert:

- disabling `@local/sandbox-ui` returns `application: "applied"`; the Sandbox panel and its sidebar entry disappear; `performance.timeOrigin`, the document marker, and browser-side workspace storage are unchanged; the other cards stay running;
- re-enabling restores the panel and the entry in the same document;
- the native package page toggles the same row and an API list call observes the real state after each transition (the settings page may paint a cached row first; the test waits for settlement);
- the `restart-required` branch is exercised by the offline `no-hmr` test, not by the sandbox browser (section 7).

## 7. Known limitations and uncovered risks

1. **No chat session is created.** The sandbox profile has no workspace and no model credentials. Clicking "new session" stops at "无法创建默认工作区，请通过'选择工作区'选择文件夹" because the container root is read-only and the sandbox Compose file mounts no workspace volume at `/data/workspaces/main`; even with a workspace, no model credential exists, so a real conversation cannot complete. T5 therefore uses "no page reload + unchanged browser storage + working shell" as the session-preservation proxy. A real session-level acceptance needs a provisioned workspace and credentials, and is **not covered** here.
2. **Only the HMR path is browser-tested.** The sandbox web profile has HMR, so toggles report `applied`. The `restart-required` branch is covered by the offline no-hmr test; a no-HMR browser profile is not built.
3. **Audit retention is an operator policy.** The plugin starts one file per UTC day but does not prune older files. There is no compression, off-host shipping, fsync, or tamper-evident chain; a failed append is swallowed. Backups and retention must come from the deployment (spec §11.5). The sandbox volume is disposable.
4. **Token rotation is a restart, not a hot swap.** The token is read from the environment per request, but changing the environment requires recreate. There is no dual-token grace period, so rotation is a short downtime action. In the sandbox the token is a Compose environment value; production should source it from a secret store, not a committed file.
5. **No TLS, Caddy, or public ingress in T1-T5.** The sandbox publishes a loopback port only. Login, Caddy, and the production network path are outside this acceptance; the runbook lists them as production preconditions.
6. **The sandbox is not the production image.** DSH is pinned to 0.2.2-rc.5; the sandbox image differs from spec §5.2 in build context, seed fingerprint input, bulk npm script approval, and the upgrade fixture layer. Production build steps, `BUILD_REVISION`, `versions.lock`, and the plaintext guard are not executed here.
7. **Only Docker Desktop on Windows was exercised.** The production target is a Linux host with Docker Engine. Container networking, volume ownership, and Caddy behavior on the production host are not validated by this run.
8. **No load, multi-user, or adversarial security testing.** The API assumes a single owner and a trusted intranet; `readOnlyReason` rows are respected but not attacked.
9. **The T2-T4 contract is mostly source-level.** The offline tests drive the plugin with stub plugin managers; the smoke and lifecycle runs are the system-level evidence. There is no fault injection for a mid-toggle host crash, and no test for a partially written profile.
10. **`verify` leaves resources behind on failure by design.** This aids diagnosis but means a failed run is not automatically cleaned up; the operator runs `down`.
11. **Terminal, subprocess, PTY, and upload surfaces are not smoke-tested.** The T1-T5 sandbox exercises plugin rows, the admin API, the client shell, and seed refresh; it does not drive a terminal session or a subprocess/PTY. Those surfaces were outside the T2-T5 acceptance and are not claimed here; the README deviation points at this item.

## 8. Evidence index

- `deploy/sandbox/artifacts/sandbox-plugins.png`, `sandbox-ui.png`: successful screenshots written by smoke (ignored by git).
- `deploy/sandbox/sandbox.log`: logs collected by the `verify` run (ignored by git).
- `.cache/t6-verify3.log`: raw transcript of the green `verify` run summarized here. It is an untracked local file (not committed, not covered by the root `.gitignore`); the committed proof is `lifecycle` phase 5 plus the offline contract tests. The file is UTF-16 because PowerShell redirected it; read it with that encoding. The rotation check is part of `lifecycle`, not a separate local script.
- `plugins/dsh-plugin-admin/test/api.test.mjs`: T2/T3 contract and failure matrix.
- `deploy/sandbox/test/*.test.mjs`: sandbox wiring, fixtures, entrypoint/seed contract, CLI.
- `deploy/sandbox/smoke/smoke.mjs`: browser evidence for T2-T5 (assertions summarized in `deploy/sandbox/README.md`).
- `deploy/sandbox/lifecycle.mjs`: T4 phases.
