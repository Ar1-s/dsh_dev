# @local/dsh-plugin-admin

The host half of the plugin management API: a read-only view of the running
DSH plugin inventory, protected by the normal DSH owner login plus an
independent administrator token.

This is the T2 deliverable of the plugin management work (issue #15). It is a
thin adapter over the native `ctx.pluginManager` service; it does not import
DSH internals, change the profile format, or write anything.

## What it serves

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/plugins` | List installed plugin rows with their enable state and management metadata. |

The route is registered as an exact Fetch route under the DSH `/api` carrier,
so it inherits the carrier's owner authentication and Host/Origin checks. A
request must satisfy **both** layers:

1. A valid DSH owner session (the `dsh-auth-*` cookie from the login URL).
2. `X-Admin-Token: <token>` matching `DSH_PLUGIN_ADMIN_TOKEN`.

There is no write endpoint in T2. `POST /api/admin/plugins/toggle` is T3
(#18) and is intentionally absent.

## Configuration

| Environment variable | Meaning |
| --- | --- |
| `DSH_PLUGIN_ADMIN_TOKEN` | Administrator token. At least 32 characters after trimming. |

The token is read at request time, so a restart is not needed for a test to
observe configuration changes. If the variable is missing, empty, not a
string, or shorter than 32 characters, DSH still starts normally and the
endpoint answers `503 admin-token-unconfigured`. No check runs at plugin load
time, so a misconfigured token cannot break startup.

Tokens are compared as SHA-256 digests with `crypto.timingSafeEqual`. The token
value is never written to a response, an error body, or a log line; the
generic 500 path does not include the internal error text.

```bash
# Example (sandbox only): 48 hex characters, above the 32-character minimum
export DSH_PLUGIN_ADMIN_TOKEN="$(openssl rand -hex 24)"
```

Generate a production token with `openssl rand -hex 32` or an equivalent
32-byte random source.

## Response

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

## Filters

All filters are optional and combine with AND. Unknown parameters are
ignored.

| Query | Semantics |
| --- | --- |
| `bundle=<name>` | Exact, case-sensitive bundle package name; the value is not trimmed. An empty value is a 400, while a whitespace value simply matches nothing. |
| `enabled=true\|false` | Case-dependent boolean literal; anything else is a 400. Repeated values are a 400. |
| `q=<text>` | Case-insensitive substring of `name` or `moduleName`, after trimming. Empty `q` means no filter. Repeated values are a 400. |

## Status codes

| Condition | Status | Body |
| --- | --- | --- |
| No or invalid owner session | 401 | Carrier response (no admin body). |
| Owner session, no or wrong `X-Admin-Token` | 401 | `{ok:false, error:{code:"admin-token-invalid"}}` |
| Token missing or shorter than 32 characters | 503 | `{ok:false, error:{code:"admin-token-unconfigured"}}` |
| Repeated/non-boolean filter, or an empty `bundle` | 400 | `{ok:false, error:{code:"invalid-query"}}` |
| Success | 200 | `{ok:true, protocol:1, plugins:[...]}` |
| Inventory or dependency failure | 500 | `{ok:false, error:{code:"admin-api-failure"}}` (generic) |

Error bodies use `{ ok: false, error: { code, message } }`. They never include
the token or an internal stack/error string.

## Audit

T2 authenticates reads but does not audit them. The append-only audit trail for
accepted toggles lands with T3 (#18); rejected authentication is left to DSH's
normal log path, which never sees the supplied token. No read response or token
is written to disk by this plugin.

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
it captures the registered Fetch route and calls it as DSH would, so it covers
the exact handler shape without booting DSH:

```bash
node --test test/api.test.mjs
```

Covered: 503 for absent/31-character tokens, 401 for absent/wrong tokens, the
32-character minimum, the exact success body and field set, deterministic
ordering, bundle/enabled/q filters and their 400 cases, ambiguous bundle
ownership, generic 500 handling, single buffered GET route registration, and
the guarantee that the token never appears in a response or a console log.

The live path is exercised by `deploy/sandbox/smoke`, which logs in through the
browser cookie, runs the same status-code and filter matrix against a real DSH
process, and checks the DSH log for token leakage.

## Design notes

- The plugin is host-only; it has no client half and adds no UI.
- It injects only `connection` and `pluginManager`, registers one route inside
  `ctx.effect`, and disposes on unload.
- It uses `pluginManager.listPlugins()` / `listBundles()` as the public seam
  and never touches the profile, pnpm, or loader internals.
- The admin token is independent from the DSH owner credential by design: a
  stolen browser session alone cannot call the management API.
- T2 is deliberately read-only. The toggle and client synchronization are
  separate tickets so the listing contract can be reviewed and tested first.
