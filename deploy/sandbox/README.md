# Local multi-plugin sandbox (T1-T3)

This directory is the repeatable local Docker sandbox for the **plugin
management API** work (issue #15). T1 built the acceptance base: a fixed DSH
image with one profile and three independent leaf plugin rows. T2 added the
read surface: `@local/dsh-plugin-admin`, a host-only plugin that serves
`GET /api/admin/plugins` behind the DSH owner login and an independent admin
token. T3 (issue #18) adds single-row enable/disable through
`POST /api/admin/plugins/toggle` and an append-only JSONL audit trail. The
native **Plugins** page remains the manual control surface.

## What is in the box

| Fixture | Leaf row id | Halves | What it proves |
| --- | --- | --- | --- |
| `@local/sandbox-ui` | `sandbox-ui` | host + visible web client | A row can contribute a client panel and a sidebar entry. |
| `@local/sandbox-host` | `sandbox-host` | host only | A pure host row loads without a client bundle. |
| `@local/sandbox-worker` | `sandbox-worker` | host only, effect logs | A row can be switched off and on independently; its effect is disposed. |

Every fixture is its own package and its own profile bundle, with exactly one
patch row. That keeps row-level enable/disable equivalent to package-level
enable/disable for this sandbox, so the native page can exercise one row at a
time.

The image also installs `@local/dsh-plugin-admin` from the repository's
`plugins/` directory (the production home for first-party plugins, see
`docs/specs/v1-intranet-server.md` §5.2). Its patch row is `plugin-admin`.
Because the sandbox build context is now the repository root, the Dockerfile
copies both `deploy/sandbox/fixtures` and `plugins/dsh-plugin-admin` into
`/opt/plugins`.

The image fixes:

- `@deepseek-ai/dsh@0.2.2-rc.5`
- pnpm `11.28.5` (profile tooling)
- `node:24-bookworm-slim` by default (`NODE_IMAGE` can override the base);
  the digest used for the local run is recorded below. The tag itself floats.

## Admin API (T3)

The plugin reads its token from `DSH_PLUGIN_ADMIN_TOKEN`. The token must be at
least 32 characters. Compose passes the host variable through to both DSH and
the smoke container:

```bash
# 48 hex characters, comfortably above the 32-character minimum
export DSH_PLUGIN_ADMIN_TOKEN="$(openssl rand -hex 24)"
node deploy/sandbox/sandbox.mjs up
```

With no token (the default `up` path) DSH still starts normally and both
endpoints answer **503** with `error.code = "admin-token-unconfigured"`. A
later `up`/`smoke` with the variable set recreates the container with it.

Both routes require the normal DSH owner session (the login URL cookie) **and**
`X-Admin-Token`:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/plugins` | List rows with `entryId`, `patchId`, `bundle`, `moduleName`, `name`, `enabled`, `readOnlyReason`. |
| `POST` | `/api/admin/plugins/toggle` | Enable or disable one row: `{"entryId":"include:sandbox-ui","enabled":false}`. |

Status codes:

| Condition | Status | `error.code` |
| --- | --- | --- |
| No/expired owner session | 401 | carrier error (no admin body) |
| Owner session, no or wrong `X-Admin-Token` | 401 | `admin-token-invalid` |
| Token missing or shorter than 32 characters | 503 | `admin-token-unconfigured` |
| Unknown query parameter | — | ignored |
| Repeated or non-boolean filter, or an empty `bundle` | 400 | `invalid-query` |
| Toggle body not a JSON object, or missing/ill-typed `entryId` or `enabled` | 400 | `invalid-body` |
| Toggle `entryId` is not listed (or the native result says `unknown-plugin`) | 404 | `unknown-entry` |
| Row is read-only (or the native result says so) | 409 | the native reason: `management-required` or `unaddressable` |
| List success | 200 | — |
| Accepted toggle, including an idempotent repeat and a native failed result | 200 | — |

The success body is `{ ok: true, protocol: 1, plugins: [...] }`; every row has
exactly `entryId`, `patchId`, `bundle`, `moduleName`, `name`, `enabled`, and
`readOnlyReason`. Rows are sorted by `entryId`. `entryId` is the toggle key
accepted by `ctx.pluginManager.setPluginEnabled`; `patchId` is the profile
patch row, and `bundle` is `""` when no single bundle declares the row (core,
manual, or ambiguous rows).
`readOnlyReason` is `management-required` (protected) or `unaddressable`, and
`null` for a normally addressable row. The display `name` prefers the package
locale title and falls back to `moduleName`.

Optional filters combine with AND:

- `bundle=<package name>` — exact, case-sensitive and untrimmed; an empty value
  is a 400.
- `enabled=true|false` — any other value is a 400.
- `q=<text>` — case-insensitive substring of `name` or `moduleName`; an empty
  `q` is ignored.

### Single-row toggle

`POST /api/admin/plugins/toggle` calls
`pluginManager.setPluginEnabled(entryId, enabled)` for exactly one row. A
successful response is `{ ok: true, entryId, enabled, changed, application }`,
plus `restartReason` when `application` is `restart-required`, plus the native
`error` when the native result failed (still HTTP 200, pass-through). Sibling
rows keep their own state even when they share a bundle; the endpoint never
calls `setBundleEnabled`, `installBundle`, or `removeBundle`, and it cannot
install or delete packages. An identical repeat returns `changed: false`.

Status codes, error bodies, and idempotency are documented once in
`plugins/dsh-plugin-admin/README.md`; this file only records what the sandbox
adds.

### Audit trail

Every accepted toggle appends one JSONL line to
`plugin-admin-audit.jsonl` in `$DSH_HOME` (override with
`DSH_PLUGIN_ADMIN_AUDIT_LOG`). In the sandbox that is
`/data/dsh-home/plugin-admin-audit.jsonl`, readable from the smoke container's
read-only `/dsh-home` mount. The record schema and token-handling rules live in
the plugin README; the sandbox adds only this path.

The token is never returned and never written to DSH logs or the audit/error
paths. `deploy/sandbox/smoke` exercises the unauthenticated 401, missing/wrong
token 401, success 200 with all three fixture rows and their exact fields,
deterministic ordering, every filter, the 400 case, the full toggle matrix
(disable the middle row, idempotent repeat, re-enable, 400/404/401 rejections,
sibling isolation), and the audit records those accepted toggles produce. It
also asserts the token string does not appear in any response, the audit file,
or the DSH log.

## Prerequisites


- Docker Desktop or Docker Engine with **Compose v2.20+**, Linux containers,
  x86_64. Docker Desktop 28.3.3 was used for the local run.
- Node.js **20+** on the host for `sandbox.mjs`. The repository does not ship
  a host Node installation; use any installed Node, or the bundled runtime in
  this environment.
- About 4 GB of free disk space for the DSH image, the Chromium smoke image,
  and the named volume.
- Network access for the first build: the base image, the npm registry, and
  Debian packages for Chromium. If Docker Hub is blocked, override the base
  image with a mirror (see below).

### Restricted network

Docker Hub is not reachable from every network. Pull the same Node image from
a mirror and pass it as `NODE_IMAGE`:

```bash
docker pull docker.m.daocloud.io/library/node:24-bookworm-slim
docker tag docker.m.daocloud.io/library/node:24-bookworm-slim node:24-bookworm-slim
NODE_IMAGE=node:24-bookworm-slim node deploy/sandbox/sandbox.mjs up
```

PowerShell:

```powershell
$env:NODE_IMAGE = 'docker.m.daocloud.io/library/node:24-bookworm-slim'
node deploy/sandbox/sandbox.mjs up
```

The tag/digest used locally was
`sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530`.

## Commands

From the repository root:

```bash
# Build, start, wait for health, print a ready-to-open login URL
node deploy/sandbox/sandbox.mjs up

# Run the Chromium smoke test (builds the smoke image on first use)
node deploy/sandbox/sandbox.mjs smoke

# With DSH_PLUGIN_ADMIN_TOKEN exported, smoke also checks the 200 path;
# without it, smoke checks that the admin API answers 503 and DSH still starts.

# Full clean-room check: destroy, build/start, smoke, collect logs, destroy
# On failure it stops at the failing step and leaves the resources in place,
# with the failure screenshot and logs, so the failure can be diagnosed.
node deploy/sandbox/sandbox.mjs verify

# Inspect
node deploy/sandbox/sandbox.mjs logs
node deploy/sandbox/sandbox.mjs logs --follow
node deploy/sandbox/sandbox.mjs status
node deploy/sandbox/sandbox.mjs collect

# Destroy containers, network, and the test volume
node deploy/sandbox/sandbox.mjs down
```

The raw Compose equivalents are:

```bash
docker compose -f deploy/sandbox/compose.yml up -d --build --wait
docker compose -f deploy/sandbox/compose.yml logs --no-color dsh
docker compose -f deploy/sandbox/compose.yml build smoke
docker compose -f deploy/sandbox/compose.yml run --rm --no-deps smoke
docker compose -f deploy/sandbox/compose.yml down -v --remove-orphans
```

`up` prints a URL like
`http://127.0.0.1:38080/?token=...`. Open it in a browser. The token is a
login credential: it sets an HttpOnly `dsh-auth-*` cookie for 30 days. Do not
share the URL or commit logs containing it.

The first human visit shows the preview/workspace screen. Click **继续**
(Continue), then close the **开始使用** (Get started) dialog. The sidebar
**插件** (Plugins) page then shows the three installed packages.

## What the smoke test asserts

The smoke container shares DSH's network namespace, reads the login URL from
the shared `dsh.log`, and drives Chromium with `puppeteer-core`:

1. DSH answered with a token URL and the web app reached the workspace screen.
2. The native **Plugins** page lists the four installed packages
   (`@local/sandbox-ui`, `@local/sandbox-host`, `@local/sandbox-worker`, and
   `@local/dsh-plugin-admin`), each with status `running`.
3. Opening each package detail page shows exactly one leaf row, enabled, with
   its switch checked. Every row is then switched off and back on, and each
   transition is checked (`data-state="off"`, `aria-checked="false"`, then
   enabled again). This exercises the UI and host rows independently too.
4. Turning the worker row off also writes `[sandbox-worker] inactive` to the
   DSH log, leaves the UI and host packages running, and the off state persists
   after navigating back and into the page again. Turning it back on restores
   the row and logs another `[sandbox-worker] active`.
5. The client fixture's **Sandbox** sidebar entry opens a panel containing
   `data-sandbox-ui="ready"`, proving the visible client half loaded.
6. The admin API is called from the logged-in page (so the owner cookie is
   attached): unauthenticated 401; unconfigured 503 (when no token is passed);
   missing and wrong token 401; 200 with `protocol: 1`, the three fixture rows,
   exact field sets, `entryId` ordering, bundle/enabled/q filters, and the
   malformed-query 400. No response echoes the token.
7. Single-row toggle through the API: the middle of the three fixture rows is
   disabled (`200`, `changed: true`, `application: "applied"` because the web
   profile has HMR), the other two rows stay enabled, an identical repeat
   returns `changed: false`, and re-enabling restores all three. Rejections
   (missing `enabled`, unknown `entryId`, wrong and missing token) are checked.
   The smoke then reads `/dsh-home/plugin-admin-audit.jsonl` and asserts one
   complete, ordered record per accepted toggle (including
   `restartReason: null`), with no token anywhere in the file or the DSH log.

Failures print the current DOM snapshot (cards, rows, dialogs) and the browser
console, and write `sandbox-failure.png`. Successful runs write
`sandbox-plugins.png` and `sandbox-ui.png`; `collect` also writes
`deploy/sandbox/sandbox.log`. All artifacts go through the smoke container's
bind mount.

## Isolation and lifecycle

All resources are explicitly named and project-scoped:

| Resource | Name |
| --- | --- |
| Compose project | `dsh-sandbox` |
| Container | `dsh-sandbox-dsh` |
| Network | `dsh-sandbox-net` |
| Volume | `dsh-sandbox-dsh-home` |
| Host port | `127.0.0.1:${SANDBOX_PORT:-38080}` |
| Image | `dsh-sandbox:0.2.2-rc.5` |
| Smoke image | `dsh-sandbox-smoke:0.2.2-rc.5` |

The DSH container is read-only apart from `/tmp` and the named volume. It
drops all capabilities except the five needed to initialize the volume and
drop privileges (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID`),
and runs DSH as uid/gid 1000. Only a loopback host port is published; there is
no Caddy, TLS, or public ingress in T1-T3.

The entrypoint seeds `/data/dsh-home` from the image profile once. On a later
image with a different seed fingerprint, it backs up the old profile, copies
the new seed, restores the old `cordis.patch.yml`, and keeps the three newest
backups. This is the sandbox-sized version of the seed lifecycle; the full
production behavior is T4 (#19).

`down` runs `docker compose down -v --remove-orphans`. It removes only this
project's container, network, and named volume. It never runs `docker system
prune`, image prune, or volume prune. `verify` intentionally does not call
`down` after a failure: the container, network, and volume stay in place for
diagnosis, and the operator runs `down` when finished.

## Native page details used by the test

- Package cards: `[data-plugin-package="<package name>"]` with
  `data-plugin-status="running|disabled|not-running|problem"`.
- Package detail rows: `[data-plugin-rows] [data-plugin-row="include:<row id>"]`.
  A disabled row has `data-state="off"`; its switch has
  `aria-checked="false"`.
- The detail breadcrumb is a button whose `aria-label` starts with
  `返回插件` (or `Back to plugins`); the sidebar **Plugins** button does not
  return to the list.

## Deviations from the production spec (§5)

This is a local T1-T3 sandbox, not the production deployment. The differences
are deliberate and documented here so they are not mistaken for the final
image contract:

- The build context is the repository root so that
  `plugins/dsh-plugin-admin` can be copied next to the fixtures. The
  production image in §5.2 also installs `plugins/` packages at build time.
- The seed fingerprint hashes the installed profile **and** `/opt/plugins`;
  it does not take a `BUILD_REVISION` argument. Rebuilding the image with new
  fixture bytes changes the fingerprint and refreshes the volume.
- `npm install -g --allow-scripts=...` bulk-approves the four native helper
  packages. The smoke starts DSH and exercises plugin rows, but does not yet
  smoke-test terminal/subprocess/PTY behavior; that is T6 work.
- The base image is a moving tag by default; the digest used for the local run
  is recorded above. A production build should pin it in a versions lock.

## Known limitations

- **DSH is pinned to 0.2.2-rc.5.** This is deliberate for reproducibility.
- **The admin API is row-level only.** List and single-row toggle exist;
  bundle-level operations, install/remove, and runtime install stay out of scope
  for v1. Seed lifecycle (T4, #19), client HMR sync (T5, #20), the production
  Dockerfile, and Caddy/TLS are later tickets. The sandbox still exposes only a
  loopback port.
- **Toggles are audited, reads are not.** Only accepted toggles append to the
  JSONL audit file; list calls and rejected requests are not recorded.
- **The audit log is a host file, not the DSH log.** It lives in `$DSH_HOME`
  (or `DSH_PLUGIN_ADMIN_AUDIT_LOG`) and survives container restarts on the
  named volume; the smoke reads it through the read-only mount.
- **Onboarding is manual for humans.** The smoke dismisses the preview and
  get-started dialogs; a human must do the same on first visit.
- **The seed refresh is sandbox-sized.** It keeps the patch layer and three
  backups, but it does not attempt the full production seed contract.
- **pnpm/corepack remain in the runtime image.** The sandbox favors a simple, working
  image over the production runtime-install constraint. The production image
  is specified in `docs/specs/v1-intranet-server.md` §5.
- **Chromium smoke image is large** and the first build downloads Debian
  packages. It is not part of the production deployment.
- **No GPU and no sound** are expected; the smoke uses headless Chromium with
  `--no-sandbox` inside a disposable container.
- **Port 38080 may be busy.** Set `SANDBOX_PORT` to another loopback port;
  update the printed URL accordingly (the CLI does this automatically).
- **The token URL is sensitive.** Logs and `collect` output contain it.

## Acceptance checklist

| T1-T3 acceptance criterion | Where satisfied |
| --- | --- |
| One command builds and starts from a clean state | `sandbox.mjs up` / `verify` |
| One command destroys containers, network, and test volume | `sandbox.mjs down` |
| Independent resource names; no production or unknown containers touched | explicit project/container/network/volume names; `down` is project-scoped |
| Profile has at least 3 leaf rows: >=1 visible client UI, >=1 host-only | three fixture packages, one row each; UI client panel + two host-only |
| Native plugin page shows the rows and enabled state | smoke steps 2-3 |
| Admin plugin installs as a normal bundle and starts with DSH | smoke step 2; `plugins/dsh-plugin-admin` |
| Unauthenticated, missing-token and bad-token requests are rejected | smoke step 6 (carrier 401); offline `test/api.test.mjs` (missing/wrong `X-Admin-Token`) |
| Missing/short token returns 503 without failing startup | smoke step 6 without `DSH_PLUGIN_ADMIN_TOKEN`; offline tests |
| Authorized list returns protocol 1, exact fields, stable order, filters | smoke step 6; offline tests |
| Response and logs never contain the token | smoke step 6 |
| Single-row toggle changes only the named row; siblings keep their state | smoke step 7; offline tests |
| Identical toggle repeat is idempotent (`changed: false`) | smoke step 7; offline tests |
| Toggle 400/404/409/401/503 coverage; token never logged | smoke step 7 (400/404/401); smoke step 6 without a token (503); offline tests (409) |
| One audit record per accepted toggle, fields complete, token never written | smoke step 7; offline tests |
| No bundle-level calls; the API cannot install or delete | offline tests (spies); the plugin registers only GET list + POST toggle |
| Smoke is repeatable and gives useful failure diagnostics | `verify`; DOM snapshot, console, screenshots |
| Docs cover prerequisites, start/stop commands, known limits | this README |
