# @local/dsh-plugin-admin

The host half of the plugin management API: the running DSH plugin inventory plus
single-row enable/disable, protected by the normal DSH owner login and an
independent administrator token.

This is the T3 deliverable of the plugin management work (issues #15 and #18). It
is a thin adapter over the native `ctx.pluginManager` service: it does not import
DSH internals, change the profile format, install or remove packages, or call
bundle-level operations.

## What it serves

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/plugins` | List installed plugin rows with their enable state and management metadata. |
| `POST` | `/api/admin/plugins/toggle` | Enable or disable exactly one row, keyed by `entryId`. |

Both routes are registered as exact Fetch routes under the DSH `/api` carrier, so
they inherit the carrier's owner authentication and Host/Origin checks. A request
must satisfy **both** layers:

1. A valid DSH owner session (the `dsh-auth-*` cookie from the login URL).
2. `X-Admin-Token: <token>` matching `DSH_PLUGIN_ADMIN_TOKEN`.

## Configuration

| Environment variable | Meaning |
| --- | --- |
| `DSH_PLUGIN_ADMIN_TOKEN` | Administrator token. At least 32 characters after trimming. |
| `DSH_PLUGIN_ADMIN_AUDIT_LOG` | Optional absolute path for the JSONL audit file. Defaults to `$DSH_HOME/logs/plugin-admin-audit-<UTC date>.jsonl` (or `$HOME/logs/...` when `DSH_HOME` is unset); one file per UTC day. |

The token is read at request time, so a restart is not needed for a test to
observe configuration changes. If the variable is missing, empty, not a string,
or shorter than 32 characters, DSH still starts normally and both endpoints
answer `503 admin-token-unconfigured`. No check runs at plugin load time, so a
misconfigured token cannot break startup.

Tokens are compared as SHA-256 digests with `crypto.timingSafeEqual`. The token
value is never written to a response, an error body, or a log line; the generic
500 paths do not include the internal error text.

```bash
# Example (sandbox only): 48 hex characters, above the 32-character minimum
export DSH_PLUGIN_ADMIN_TOKEN="$(openssl rand -hex 24)"
```

Generate a production token with `openssl rand -hex 32` or an equivalent 32-byte
random source.

## List response

Successful responses use `content-type: application/json; charset=utf-8`,
`cache-control: no-store`, and `x-content-type-options: nosniff`:

```json
{
  "ok": true,
  "protocol": 1,
  "plugins": [
    {
      "entryId": "include:sandbox-ui",
      "patchId": "sandbox-ui",
      "bundle": "@local/sandbox-ui",
      "moduleName": "@local/sandbox-ui",
      "name": "Sandbox UI",
      "enabled": true,
      "readOnlyReason": null
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `entryId` | Loader entry id. This is the key accepted by `setPluginEnabled`, not the display name and not necessarily the profile patch id. |
| `patchId` | The profile patch row id, or `null` when no single row can be addressed. |
| `bundle` | The bundle package name that declares the row, or `""` when no single bundle owns it (core, manual, or ambiguous rows). |
| `moduleName` | The package/module name of the row. |
| `name` | Localized display title when the package provides one, otherwise `moduleName`. |
| `enabled` | Whether the loader currently runs the row. |
| `readOnlyReason` | `null` when the row is addressable; `management-required` for protected plugins; `unaddressable` when the manager cannot find exactly one matching patch row. |

`plugins` is always sorted by `entryId` (code-unit order) and then
`moduleName`, so repeated calls are deterministic. Rows are discovered from
`ctx.pluginManager.listPlugins()` on every request; the endpoint does not
hard-code plugin names, row counts, or a bundle layout. Bundle ownership comes
from `listBundles()` rows mapped by `entryId`; an id declared by more than one
bundle (or by none) is reported as `""` rather than guessing.

The response is not paginated in v1. `protocol: 1` is the contract version;
future additions must remain backward compatible.

## Toggle

```http
POST /api/admin/plugins/toggle
Content-Type: application/json
X-Admin-Token: <token>

{"entryId":"include:sandbox-ui","enabled":false}
```

The body is a small buffered JSON object. `entryId` must be a non-empty string
and `enabled` must be a JSON boolean; unknown extra fields are ignored. The
endpoint finds the row with a fresh `listPlugins()` on every request, so it works
for any profile layout with three or more toggleable rows.

Success is `200`:

```json
{
  "ok": true,
  "entryId": "include:sandbox-ui",
  "enabled": false,
  "changed": true,
  "application": "applied"
}
```

| Field | Meaning |
| --- | --- |
| `ok` | Always `true` on a 200. |
| `entryId` | Echo of the requested key. |
| `enabled` | The requested target state, not a re-read of the loader. |
| `changed` | Native `ChangeResult.changed`: `false` when the row was already in the requested state (an identical repeat). |
| `application` | Native `ChangeResult.application`: `applied`, `restart-required`, `overridden`, or `failed` (passed through with `error`). |
| `restartReason` | Present only when `application` is `restart-required`: `no-hmr`, `package-moved`, `host-module`, `unmanaged-plugin`, or `module-comparison`. |
| `error` | Present only when the native result failed: `{code, diagnostic?}`, passed through unchanged. |

Semantics:

- **Single row only.** The endpoint calls
  `pluginManager.setPluginEnabled(entryId, enabled)` and nothing else. Sibling
  rows in the same bundle keep their own state; a bundle with three toggleable
  rows can have one row disabled while the other two stay enabled.
- **Global effect on the affected plugin only.** A toggle is a profile-wide
  change: the affected plugin's UI unmounts for every client and its in-page
  component state is lost, while sessions and the other plugins keep running.
  Prefer a maintenance window when a session is actively using that plugin.
- **No bundle-level or install operations.** It never calls
  `setBundleEnabled`, `installBundle`, or `removeBundle`, and it cannot install,
  remove, or runtime-install a package.
- **Idempotent repeats.** A second identical request returns `200` with
  `changed: false`; no state is rewritten.
- **Native failure pass-through.** `setPluginEnabled` resolves most failures in
  `ChangeResult` instead of throwing, so a failed change is still a `200` with
  `application: "failed"` and the native `error` unchanged. Only the two cases
  with a distinct HTTP meaning are remapped: an unknown entry id (404) and a
  read-only row (409). A thrown native call is a generic `500`; internal error
  text is never exposed.
- **Read-only rows are refused before calling the native service.** The row's
  `readOnlyReason` (`management-required` or `unaddressable`) is returned as the
  409 `error.code`.

## Status codes

| Condition | Status | Body |
| --- | --- | --- |
| No or invalid owner session | 401 | Carrier response (no admin body). |
| Owner session, no or wrong `X-Admin-Token` | 401 | `{ok:false, error:{code:"admin-token-invalid"}}` |
| Token missing or shorter than 32 characters | 503 | `{ok:false, error:{code:"admin-token-unconfigured"}}` |
| Toggle body not a JSON object, or a missing/ill-typed `entryId` or `enabled` | 400 | `{ok:false, error:{code:"invalid-body"}}` |
| Repeated/non-boolean list filter, or an empty `bundle` | 400 | `{ok:false, error:{code:"invalid-query"}}` |
| Toggle `entryId` is not listed, or the native result says `unknown-plugin` | 404 | `{ok:false, error:{code:"unknown-entry"}}` |
| Row is read-only, or the native result says `management-required`/`unaddressable` | 409 | `{ok:false, error:{code:"<native reason>"}}` |
| Success (list, or an accepted toggle including an idempotent repeat and a native failed result) | 200 | List: `{ok:true, protocol:1, plugins:[...]}`; toggle: the body above. |
| Inventory failure while listing or toggling | 500 | `{ok:false, error:{code:"admin-api-failure"}}` (generic) |
| Native `setPluginEnabled` threw | 500 | `{ok:false, error:{code:"admin-toggle-failure"}}` (generic) |

Error bodies use `{ ok: false, error: { code, message } }`. They never include
the token or an internal stack/error string.

## Audit

Every accepted toggle (HTTP 200, including an idempotent repeat and a native
failed result) appends exactly one JSON object line to the audit file described
under Configuration:

```json
{"time":"2026-11-27T08:00:00.000Z","event":"toggle","route":"/api/admin/plugins/toggle","entryId":"include:sandbox-ui","from":true,"to":false,"changed":true,"application":"applied","restartReason":null,"result":"accepted","actor":"4f2a9c0b1d3e5f67"}
```

| Field | Meaning |
| --- | --- |
| `time` | ISO 8601 timestamp taken when the record is written. |
| `event` | Always `toggle`. |
| `route` | `/api/admin/plugins/toggle`. |
| `entryId` | The row that was targeted. |
| `from` | The row's `enabled` state read before the native call. |
| `to` | The requested target state. |
| `changed` | Native `ChangeResult.changed`. |
| `application` | Native `ChangeResult.application`. |
| `restartReason` | Always present: the native reason when `application` is `restart-required`, otherwise `null`. |
| `result` | `accepted` for `applied`/`restart-required`/`overridden`, `failed` for native `failed`/`cancelled`. |
| `actor` | First 16 hex characters of `sha256(admin token)`; raw tokens are never stored. |

The log is append-only JSONL (one object per line, UTF-8). The directory is
created on first write with mode `0700`, and the file with mode `0600`. Writes
are serialized inside the plugin, so concurrent toggles cannot interleave
lines.

Rejected requests (400/401/404/409/500/503) are not audited: unauthenticated
scans cannot amplify the log, and no state changed. The audit write is
best-effort after the native change: if it fails, the plugin logs the failure
(without the token) and still returns the native result. The change is not
rolled back, so an audit outage never blocks plugin management.

## Install

The package is a normal DSH bundle with one patch row (`plugin-admin`). It is
installed when the profile image is built; runtime install/remove is out of
scope for v1, so this is a build author's step, not an operator command:

```bash
dsh plugin --profile web add file:/path/to/plugins/dsh-plugin-admin --save-exact
```

The sandbox image does this in `deploy/sandbox/Dockerfile`; see
`deploy/sandbox/README.md`.

## Tests

The offline suite uses Node's built-in test runner and a fake Cordis context;
it captures the registered Fetch routes and calls them as DSH would, so it
covers the exact handler shape without booting DSH:

```bash
node --test test/api.test.mjs
```

Covered: route registration (buffered GET list and buffered POST toggle), 503 for
absent/31-character tokens, 401 for absent/wrong tokens, the 32-character
minimum, the exact list body and field set, deterministic ordering,
bundle/enabled/q filters and their 400 cases, ambiguous bundle ownership, the
full toggle matrix (malformed bodies, unknown ids, read-only rows, native
failure pass-through, idempotent repeats, sibling isolation, and the guarantee
that bundle-level/install operations are never called), the audit record shape
and ordering, the default daily audit path under `$DSH_HOME/logs`, and the guarantee that
the token never appears in a response, the audit file, or a console log.

The live path is exercised by `deploy/sandbox/smoke`, which logs in through the
browser cookie, runs the same status-code matrix against a real DSH process,
toggles the middle of three fixture rows, and checks the real audit file and the
DSH log for token leakage.

## Design notes

- The plugin is host-only; it has no client half and adds no UI. Client
  synchronization is a separate ticket (T5, #20).
- It injects only `connection` and `pluginManager`, registers two exact Fetch
  routes inside `ctx.effect`, and disposes on unload.
- It uses `pluginManager.listPlugins()` / `listBundles()` /
  `setPluginEnabled()` as the public seam and never touches the profile, pnpm,
  or loader internals.
- The admin token is independent from the DSH owner credential by design: a
  stolen browser session alone cannot call the management API.
- Row-level only in T3; install/remove and bundle-level operations need new
  endpoints and are intentionally absent. The list/toggle contract only grows
  by adding fields or new endpoints, never by changing these semantics.
