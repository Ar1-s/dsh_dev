# Local multi-plugin sandbox (T1-T5)

This directory is the repeatable local Docker sandbox for the **plugin
management API** work (issue #15). T1 built the acceptance base: a fixed DSH
image with one profile and three independent leaf plugin rows. T2 added the
read surface: `@local/dsh-plugin-admin`, a host-only plugin that serves
`GET /api/admin/plugins` behind the DSH owner login and an independent admin
token. T3 (issue #18) adds single-row enable/disable through
`POST /api/admin/plugins/toggle` and an append-only JSONL audit trail. T4
(issue #19) fixes the seed lifecycle: the entrypoint keeps the profile patch
layer across container restarts and image upgrades, discovers newly installed
bundles from the profile instead of a hardcoded list, and leaves a stale patch
entry harmless. T5 (issue #20) adds the browser-level client-sync test: a row is
disabled through the API, its visible client UI disappears without a page
reload, re-enabling it brings the UI back, and the native page and the API
agree on the same row. The native **Plugins** page remains the manual control
surface.

## What is in the box

| Fixture | Leaf row id | Halves | What it proves |
| --- | --- | --- | --- |
| `@local/sandbox-ui` | `sandbox-ui` | host + visible web client | A row can contribute a client panel and a sidebar entry. |
| `@local/sandbox-host` | `sandbox-host` | host only | A pure host row loads without a client bundle. |
| `@local/sandbox-worker` | `sandbox-worker` | host only, effect logs | A row can be switched off and on independently; its effect is disposed. |
| `@local/sandbox-extra` | `sandbox-extra` | host only | A bundle added by a later image appears automatically after the seed refresh; state of the existing rows survives. Installed only by the upgrade test image, never by the base image. |

Every fixture is its own package and its own profile bundle, with exactly one
patch row. That keeps row-level enable/disable equivalent to package-level
enable/disable for this sandbox, so the native page can exercise one row at a
time.

The image also installs `@local/dsh-plugin-admin` from the repository's
`plugins/` directory (the production home for first-party plugins, see
`docs/specs/v1-intranet-server.md` §5.2). Its patch row is `plugin-admin`.
Because the sandbox build context is now the repository root, the Dockerfile
copies `plugins/dsh-plugin-admin` and the three base fixtures into
`/opt/plugins`. `deploy/sandbox/Dockerfile.upgrade` builds a second image
from the base one and adds `sandbox-extra`; only the lifecycle test uses it.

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
`$DSH_HOME/logs/plugin-admin-audit-<UTC date>.jsonl` (override the exact file
with `DSH_PLUGIN_ADMIN_AUDIT_LOG`). In the sandbox that is
`/data/dsh-home/logs/plugin-admin-audit-YYYY-MM-DD.jsonl`, readable from the
smoke container's read-only `/dsh-home` mount. The record schema,
token-handling rules, and the UTC-day file rotation live in the plugin README;
the sandbox adds only this path.

The token is never returned and never written to DSH logs or the audit/error
paths. `deploy/sandbox/smoke` exercises the unauthenticated 401, missing/wrong
token 401, success 200 with all three fixture rows and their exact fields,
deterministic ordering, every filter, the 400 case, the full toggle matrix
(disable the middle row, idempotent repeat, re-enable, 400/404/401 rejections,
sibling isolation), and the audit records those accepted toggles produce. It
also asserts the token string does not appear in any response, the audit file,
or the DSH log.

### Operator CLI

The admin API is not a browser page: it needs the DSH owner session cookie
**and** the `X-Admin-Token` header. For manual work, use the native **插件**
(Plugins) page. For a terminal, use the helper:

```bash
# list only the UI fixture, or omit --bundle to see every row
node deploy/sandbox/admin.mjs list --bundle '@local/sandbox-ui'

# toggle one row on or off
node deploy/sandbox/admin.mjs toggle include:sandbox-host off
node deploy/sandbox/admin.mjs toggle include:sandbox-host on

# machine-readable output
node deploy/sandbox/admin.mjs list --json
```

The helper logs in with `.cache/sandbox-login-url.txt` (or
`DSH_SANDBOX_LOGIN_URL`) and reads the admin token from
`DSH_PLUGIN_ADMIN_TOKEN`, `.cache/sandbox-admin-token.txt`, or
`deploy/sandbox/.env`, in that order. It never prints the token or cookie.
A 401 with no admin error means the login URL is stale (for example after a
container recreate); run `node deploy/sandbox/sandbox.mjs url` and update the
saved login URL. A 401 with `admin-token-invalid` means the token file or
`DSH_PLUGIN_ADMIN_TOKEN` does not match the running container.

## Seed lifecycle (T4)

The image seed lives at `/opt/dsh-seed`; the named volume starts as a copy of
it under `$DSH_HOME` (`/data/dsh-home`). On every start the entrypoint:

1. If `profiles/web` does not exist yet, copies the seed and records the seed
   fingerprint in `$DSH_HOME/.seed-id`.
2. If the fingerprint of the image seed differs (new image), moves the existing
   profile to `profiles/web.bak-<timestamp>`, copies the new seed, restores the
   previous `profiles/web/cordis.patch.yml` into it, and keeps the three newest
   backups. `cordis.patch.yml` is the only profile file carried across.
3. Fixes ownership to uid/gid 1000 and runs `dsh --profile web --dump-config`
   as uid 1000.
4. Derives the expected rows from the profile itself:
   `/usr/local/bin/dsh-sandbox-expected-plugins.mjs` reads
   `profiles/web/package.json`, takes every dependency whose spec starts with
   `file:` or `link:` whose installed package declares `dsh.bundle.patch`,
   and prints one package name per line. The entrypoint fails unless every such
   bundle appears in the dumped config and at least one exists.
5. Starts DSH. A patch entry naming a row that no longer exists produces
   `entry "<id>" not found` on stderr; that warning is tagged
   `[dsh-sandbox] dump:` and does not block startup or the plugin list.

Because rows come from the profile seed rather than a list in the entrypoint,
a later image that installs another bundle (`Dockerfile.upgrade` adds
`@local/sandbox-extra`) gets its row automatically after the seed refresh,
while the toggles already written to `cordis.patch.yml` are still applied by
row id. The seed fingerprint recipe is shared: `seed-id.sh` is copied into the
image as `dsh-sandbox-seed-id`, called by both Dockerfiles.

`node deploy/sandbox/sandbox.mjs lifecycle` drives the four T4 acceptance
criteria plus the T6 token-rotation check end to end, without a browser:

| Phase | What it does |
| --- | --- |
| Clean start | destroys the volume, builds and starts the base image, asserts the seed is copied unchanged and the three base rows are enabled |
| Restart | disables `sandbox-host`, checks the patch file (owner 1000:1000), restarts the container, and asserts the row is still disabled and the patch bytes are unchanged |
| Seed refresh | builds the upgrade image, asserts its fingerprint differs, recreates the container on it, asserts a backup was added (at most three), the patch bytes and disabled row survived, and `sandbox-extra` appeared enabled; toggles it off and on |
| Stale patch | appends `{ id: removed-row, disabled: true }` to the live patch file, restarts, asserts the `not found` warning, a working list/toggle, and that no removed row is listed |
| Token rotation | writes audit records under token A, recreates with token B, asserts A is 401 and B is 200, the old records are still present unchanged, new actors fingerprint B, then recreates with an empty token and asserts the admin API is 503 while login still works |

The check uses only `GET /api/admin/plugins` and
`POST /api/admin/plugins/toggle`; the fourth bundle is installed at image build
time, so no bundle or install endpoint is involved.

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

# T4 seed lifecycle plus T6 token rotation: clean start, restart, seed refresh
# on an upgraded image, stale patch entry, then token A -> B -> empty. Destroys
# the volume and starts from the base image.
node deploy/sandbox/sandbox.mjs lifecycle

# Full clean-room check: run the offline suites, destroy, build/start, smoke,
# collect logs, run the lifecycle check, destroy. On failure it stops at the
# failing step and leaves the resources in place, with the failure screenshot
# and logs, so the failure can be diagnosed.
node deploy/sandbox/sandbox.mjs verify

# Inspect
node deploy/sandbox/sandbox.mjs logs
node deploy/sandbox/sandbox.mjs logs --follow
node deploy/sandbox/sandbox.mjs status
node deploy/sandbox/sandbox.mjs collect

# Destroy containers, network, and the test volume
node deploy/sandbox/sandbox.mjs down

# Optional LAN/VPN HTTPS entry for phones (same Wi-Fi or VPN into the LAN).
# Builds/recreates DSH with the HTTPS public URL and trusted host, starts Caddy,
# and prints https://<LAN-IP>:8443/?token=... plus the root CA path.
node deploy/sandbox/sandbox.mjs mobile
node deploy/sandbox/sandbox.mjs mobile-url
node deploy/sandbox/sandbox.mjs mobile-cert
node deploy/sandbox/sandbox.mjs mobile-status
node deploy/sandbox/sandbox.mjs mobile-logs
node deploy/sandbox/sandbox.mjs mobile-down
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
**插件** (Plugins) page then shows the four installed packages.

The login token and session belong to one DSH process. `up`, `smoke`, and
`lifecycle` recreate or restart the container, so a tab that was already open
can keep retrying and show the core client's **重新连接中**
(`connection.connecting`) indicator. That indicator is not the admin plugin;
refresh the tab and open the new login URL. If it appears without a container
restart, capture the browser console `[connection]` lines before retrying.

## Mobile / PWA entry (LAN or VPN)

The base sandbox deliberately publishes only `127.0.0.1:38080` and speaks
plain HTTP. For a phone on the same Wi-Fi, or on a VPN that can reach the LAN,
an **optional** second Compose project adds a Caddy HTTPS entry. It does not
expose the DSH port directly, does not publish port 80/443, and must not be
exposed to the public internet.

```bash
# Auto-detects a LAN IPv4, preferring 10.x, then 192.168.x.
node deploy/sandbox/sandbox.mjs mobile

# Or choose the address explicitly:
DSH_LAN_IP=10.10.36.165 DSH_HOST=10.10.36.165 node deploy/sandbox/sandbox.mjs mobile

# With an internal DNS name instead of an IP:
DSH_LAN_IP=10.10.36.165 DSH_HOST=dsh.lan node deploy/sandbox/sandbox.mjs mobile
```

`mobile` rebuilds/recreates DSH with `DSH_PUBLIC_URL=https://<host>:8443`
and `DSH_TRUSTED_HOST=<host>`, then starts `dsh-sandbox-caddy` on
`<DSH_LAN_IP>:8443`. The base loopback entry remains available. Caddy
terminates TLS with its internal CA, serves `/login/`, `/install/`,
`/manifest.webmanifest`, `/sw.js`, and `/icons/*` directly, and
reverse-proxies everything else to `dsh:3080` while keeping the browser
`Host` header. It also adds `Secure` to DSH's `Set-Cookie` response.

### Install the CA on the phone

Caddy's internal root CA is exported to
`.cache/sandbox-root-ca.crt` (run `mobile-cert` to refresh it):

- **iPhone/iPad:** open the file, install the profile in Settings, then go to
  Settings → General → About → Certificate Trust Settings and enable full
  trust for the DSH root CA.
- **Android:** Settings → Security → Encryption & credentials → Install a
  certificate → CA certificate. The menu name varies by vendor.
- **Do not** bypass certificate errors, disable TLS verification, or install
  the root CA on devices that do not need this sandbox.

The certificate is valid for `DSH_HOST`. With an IP host, Caddy uses
`default_sni` so TLS works without DNS. With a DNS name, the phone must
resolve that name to `DSH_LAN_IP` (internal DNS, hosts file, or VPN DNS).
Do not mix an IP and a DNS name in one certificate.

### Install the app

1. Open `https://<DSH_HOST>:8443/?token=...` from the `mobile` output, or
   open the login page at `https://<DSH_HOST>:8443/login/`.
2. Sign in once in that browser. The token is exchanged for an HttpOnly
   `dsh-auth-*` cookie (30 days by default); the token is never stored in the
   page.
3. Open `https://<DSH_HOST>:8443/install/` for the install steps:
   - **iPhone/iPad:** Safari → Share → Add to Home Screen.
   - **Android:** Chrome → menu → Install app / Add to Home screen.
   - WeChat and other in-app browsers cannot install a PWA; open the link in
     the system browser instead.
4. The home-screen app opens in its own window at `/login/`. iOS keeps a
   separate cookie jar for the installed web app, so sign in once **inside the
   installed app**; being signed in in Safari is not enough.

The login page, manifest, service worker, and icons are public so a fresh
home-screen launch can render and ask for a token. The service worker caches
only those public assets; it never intercepts `/`, `/api/*`, token-bearing
URLs, or WebSocket traffic.

### Boundary and operations

- This is a **single-user** DSH instance. Sharing the token or login URL gives
  another person the same identity and session. It is not multi-user support.
- Caddy binds exactly one LAN/VPN address. Never set `DSH_LAN_IP=0.0.0.0`;
  the CLI rejects loopback, link-local, and wildcard addresses.
- The ingress is opt-in. `node deploy/sandbox/sandbox.mjs down` stops Caddy
  before removing the base project (otherwise the shared network is in use).
  `mobile-down` stops only Caddy and keeps the CA volume.
- DSH still runs as the same unprivileged uid and its listener is not published
  to the host. Caddy is read-only except for its `/data` and `/config`
  volumes.
- After `up`, `smoke`, `lifecycle`, or a rebuild, the token/session may be
  stale. Run `mobile` again (or `mobile-url`) and open the new URL; an old
  phone tab can otherwise sit on `重新连接中` (`connection.connecting`).
- `mobile-logs --follow` shows Caddy logs. Access logging is intentionally
  disabled so tokens do not land in logs.

### Acceptance checks

Run these from a phone or another LAN/VPN device after installing the CA:

1. `https://<host>:8443/` with no cookie redirects to `/login/` (302), and
   the login page loads without a certificate warning.
2. A valid token exchange returns 303 and a `Set-Cookie` containing
   `HttpOnly`, `SameSite=Strict`, and **`Secure`**; `/` then returns 200.
3. `/manifest.webmanifest`, `/sw.js`, and the 192/512 icons return 200 with
   the expected content types; the browser offers Install / Add to Home
   Screen.
4. The installed app opens standalone, shows the login page, accepts the token,
   and reaches the workspace. The native **Plugins** page still works.
5. `https://<host>:8443/api/` is still gated by the DSH owner session; the
   admin API still requires `X-Admin-Token` as documented above.

The offline suite includes static checks for the manifest, service worker
scope, Caddyfile, and mobile compose isolation. The Docker-level smoke and
lifecycle suites still cover the base HTTP sandbox.

## Adding a plugin at build time

The sandbox follows the production rule: plugins are installed into the
**image seed**, never at runtime. The running container's root filesystem is
read-only, and the v1 admin API is row-level only, so there is no install/remove
endpoint and no supported `docker cp` + `dsh plugin add` path.

1. Put the package in the repository, for example `plugins/my-plugin`, or use
   an npm package reference. It must declare `dsh.bundle.patch` (and
   `dsh.client` if it has a browser half), just like the existing
   `plugins/dsh-plugin-admin`.
2. Add it to [Dockerfile](Dockerfile) after the other plugin installs:

   ```dockerfile
   COPY plugins/my-plugin /opt/plugins/my-plugin
   RUN dsh plugin --profile web add file:/opt/plugins/my-plugin --save-exact
   ```

   For a registry package, use the package spec directly:

   ```dockerfile
   RUN dsh plugin --profile web add @scope/my-plugin@1.2.3 --save-exact
   ```

   `plugins/dsh-plugin-admin` at [Dockerfile](Dockerfile) lines 40-42 is the
   working example; [Dockerfile.upgrade](Dockerfile.upgrade) is the example for
   an image that adds a bundle later.
3. Rebuild and recreate:

   ```bash
   node deploy/sandbox/sandbox.mjs up
   ```

   `up` rebuilds the image and runs `compose up -d --build --wait`. If the
   seed fingerprint changed, the entrypoint backs up the old profile, copies
   the new seed, restores `cordis.patch.yml`, and starts DSH. The new package
   appears in the native plugin page and in the admin list.

To start over with no saved toggles, run `node deploy/sandbox/sandbox.mjs down`
first; that removes the named volume. Do not use it if you want to verify that
existing toggles survive the image upgrade. Do not run Docker system/image/
volume prune.

A host-only plugin needs no client bundle. A client plugin needs a
`dsh.client` entry and a client bundle that exports a Cordis plugin; enabling
the row makes the client HMR load it, disabling it unmounts it without reloading
the page.

## What the smoke test asserts

The smoke container shares DSH's network namespace, reads the login URL from
the shared `dsh.log`, and drives Chromium with `playwright-core`:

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
   The smoke then reads the latest `/dsh-home/logs/plugin-admin-audit-*.jsonl` and asserts one
   complete, ordered record per accepted toggle (including
   `restartReason: null`), with no token anywhere in the file or the DSH log.
8. Client sync (T5): once the **Sandbox** panel is open, the API disables the
   `@local/sandbox-ui` row. The test asserts the response says
   `application: "applied"` (the web profile has HMR), the panel and its sidebar
   entry disappear without a navigation (same `performance.timeOrigin` and
   document marker), the remaining cards stay running, and the browser-side
   workspace storage is unchanged. Re-enabling the row restores the panel and
   the sidebar entry in the same document. If the host instead answers
   `application: "restart-required"`,
   the test asserts a known `restartReason` and that the panel did **not**
   disappear; it never claims a hot update.
9. Native page / API consistency (T5): the native package detail page toggles
   the same row off and back on, and after each transition an API list call from
   the page observes `enabled` false and then true. The settings page may paint
   a cached row snapshot first; the test waits for the row to settle to its real
   state before asserting.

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
| Image | `dsh-sandbox:${SANDBOX_IMAGE_TAG:-0.2.2-rc.5}` (lifecycle upgrade image: `...-upgrade`) |
| Smoke image | `dsh-sandbox-smoke:0.2.2-rc.5` |

The DSH container is read-only apart from `/tmp` and the named volume. It
drops all capabilities except the five needed to initialize the volume and
drop privileges (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID`),
and runs DSH as uid/gid 1000. Only a loopback host port is published; there is
no Caddy, TLS, or public ingress in T1-T5.

The entrypoint seeds `/data/dsh-home` from the image profile once. On a later
image with a different seed fingerprint, it backs up the old profile, copies
the new seed, restores the old `cordis.patch.yml`, and keeps the three newest
backups. Rows are derived from the seeded profile (every `file:`/`link:`
bundle that declares a patch), so a bundle added to a later image appears
without an entrypoint change, and a stale patch entry only warns. T4 (#19)
covers this contract; the upgrade image and lifecycle command above are the
test harness for it.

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

This is a local T1-T5 sandbox, not the production deployment. The differences
are deliberate and documented here so they are not mistaken for the final
image contract:

- The build context is the repository root so that
  `plugins/dsh-plugin-admin` can be copied next to the fixtures. The
  production image in §5.2 also installs `plugins/` packages at build time.
- The seed fingerprint hashes the installed profile **and** `/opt/plugins`;
  it does not take a `BUILD_REVISION` argument. Rebuilding the image with new
  fixture bytes changes the fingerprint and refreshes the volume.
- `npm install -g --allow-scripts=...` bulk-approves the four native helper
  packages. The smoke starts DSH and exercises plugin rows, but does not
  smoke-test terminal/subprocess/PTY behavior; that gap is recorded in
  `docs/acceptance/plugin-admin-t6.md` §7.
- The base image is a moving tag by default; the digest used for the local run
  is recorded above. A production build should pin it in a versions lock.
- `Dockerfile.upgrade` and the `sandbox-extra` fixture exist only to test the
  seed refresh. The production image gets new bundles from its own build; it
  does not add a test layer.
- The lifecycle check writes a stale patch entry and toggles rows through the
  admin API. That is a test harness exercising the contract, not a deployment
  path; the entrypoint never edits the patch file.
- `SANDBOX_IMAGE_TAG` selects the compose image tag so the base and upgrade
  images share one Compose file. The default tag is unchanged.

## Known limitations

- **DSH is pinned to 0.2.2-rc.5.** This is deliberate for reproducibility.
- **The admin API is row-level only.** List and single-row toggle exist;
  bundle-level operations, install/remove, and runtime install stay out of scope
  for v1. The production Dockerfile and Caddy/TLS are later tickets. The sandbox
  still exposes only a loopback port.
- **Toggles are audited, reads are not.** Only accepted toggles append to the
  JSONL audit file; list calls and rejected requests are not recorded.
- **The audit log is a host file, not the DSH log.** It lives in
  `$DSH_HOME/logs` (or `DSH_PLUGIN_ADMIN_AUDIT_LOG`), one file per UTC day,
  and survives container restarts on the named volume; the smoke reads the
  matching daily files through the read-only mount. Pruning old daily files is
  an operator policy.
- **Onboarding is manual for humans.** The smoke dismisses the preview and
  get-started dialogs; a human must do the same on first visit.
- **The seed refresh is image-sized, not production-sized.** It keeps the patch
  layer, three backups, and derives the expected rows from the seeded profile,
  but it does not take a `BUILD_REVISION` argument or prune runtime
  dependencies; those remain §5.3 production details.
- **pnpm/corepack remain in the runtime image.** The sandbox favors a simple, working
  image over the production runtime-install constraint. The production image
  is specified in `docs/specs/v1-intranet-server.md` §5.
- **Chromium smoke image is large** and the first build downloads Debian
  packages. It is not part of the production deployment.
- **No GPU and no sound** are expected; the smoke uses headless Chromium with
  `--no-sandbox` inside a disposable container.
- **Port 38080 may be busy.** Set `SANDBOX_PORT` to another loopback port;
  update the printed URL accordingly (the CLI does this automatically).
- **T5 does not open a chat session.** The sandbox profile has no workspace and
  no model credentials ("选择工作区" blocks session creation), so "session
  survives" is represented by no page reload, unchanged browser storage, and a
  working shell. A session-level check needs a provisioned workspace and model
  credentials; it is not covered by this sandbox (see
  `docs/acceptance/plugin-admin-t6.md` §7).
- **The sandbox profile has HMR, so the T5 browser path takes `applied`.** The
  `restart-required` branch is untriggered here; the offline
  `plugins/dsh-plugin-admin/test/api.test.mjs` exercises `no-hmr`, and the
  smoke branch asserts a known `restartReason` and that the client UI stays
  mounted if a host ever reports it. A no-HMR browser profile is not built.
- **The token URL is sensitive.** Logs and `collect` output contain it.

## Acceptance checklist

| T1-T5 acceptance criterion | Where satisfied |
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
| T4: toggle state survives a container restart | `lifecycle` restart phase |
| T4: state survives a seed fingerprint change; the old patch is restored rather than overwritten | `lifecycle` seed-refresh phase; entrypoint seed block |
| T4: a bundle added to a later image appears as a row and can be toggled with no API change | `lifecycle` seed-refresh phase (`sandbox-extra`); rows derived from the profile |
| T4: a stale patch entry does not block startup or the row list | `lifecycle` stale-patch phase |
| T4 checks cover all four criteria and never call bundle or install APIs | `deploy/sandbox/lifecycle.mjs`; `test/lifecycle.test.mjs` |
| T5: a browser-level test disables and enables a visible client UI row through the API in the local sandbox | smoke step 8 (real Chromium against the local compose stack) |
| T5: with HMR the row's UI disappears and returns without a full page refresh; sibling UI survives | smoke step 8 (`application: "applied"`, unchanged `performance.timeOrigin` and document marker, other cards stay running, workspace storage unchanged) |
| T5: a `restart-required` result is asserted instead of pretending a hot update | smoke step 8 (branch on `application` and validate `restartReason`); offline `test/api.test.mjs` exercises `no-hmr` |
| T5: the native plugin page and the API agree on the same row | smoke step 9 (when `DSH_PLUGIN_ADMIN_TOKEN` is configured) |
| T5: no production host is accessed | only the local compose project, loopback port, and test volume are used |
| Docs cover prerequisites, start/stop commands, known limits | this README |
| T6: rotation rejects the old token, keeps the audit trail, and an empty token returns 503 without stopping DSH | `lifecycle` token-rotation phase |
| T6 acceptance evidence for T2-T5, token, and audit | `docs/acceptance/plugin-admin-t6.md` |
| Production integration, verification, and rollback steps | `docs/runbooks/plugin-admin-production.md` |