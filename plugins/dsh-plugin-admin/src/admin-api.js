/** Plugin admin API: token policy and the exact Fetch route handlers. */

import { createHash, timingSafeEqual } from 'node:crypto'

import { actorFingerprint, toggleRecord } from './audit.js'

export const ADMIN_PATH = '/api/admin/plugins'
export const TOGGLE_PATH = `${ADMIN_PATH}/toggle`
const ADMIN_TOKEN_ENV = 'DSH_PLUGIN_ADMIN_TOKEN'
const MIN_TOKEN_LENGTH = 32

/** JSON response with the headers this API always sets. */
function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

function failure(status, code, message) {
  return json(status, { ok: false, error: { code, message } })
}

function unknownEntryFailure(entryId) {
  return failure(404, 'unknown-entry', `no plugin row is registered for entryId "${entryId}"`)
}

/** A read-only row keeps the native reason: management-required or unaddressable. */
function readOnlyFailure(entryId, reason) {
  return failure(409, reason, `plugin row "${entryId}" is read-only (${reason})`)
}

/** Read the configured token, or undefined when it is absent or too short. */
function readAdminToken(env) {
  const value = env[ADMIN_TOKEN_ENV]
  if (typeof value !== 'string') return undefined
  const token = value.trim()
  return token.length >= MIN_TOKEN_LENGTH ? token : undefined
}

/** Compare a supplied token without leaking length or content through timing. */
function tokenMatches(expected, supplied) {
  if (typeof supplied !== 'string') return false
  const digest = (value) => createHash('sha256').update(value, 'utf8').digest()
  return timingSafeEqual(digest(expected), digest(supplied))
}

/** Resolve entryId to a bundle name; an id declared by two bundles stays unknown. */
function bundleOwners(bundles) {
  const declared = new Map()
  for (const bundle of bundles ?? []) {
    const name = bundle?.name
    if (typeof name !== 'string' || name === '') continue
    for (const row of bundle.rows ?? []) {
      const entryId = row?.entryId
      if (typeof entryId !== 'string' || entryId === '') continue
      const names = declared.get(entryId) ?? new Set()
      names.add(name)
      declared.set(entryId, names)
    }
  }

  const owners = new Map()
  for (const [entryId, names] of declared) {
    if (names.size === 1) owners.set(entryId, [...names][0])
  }
  return owners
}

function displayName(meta, moduleName) {
  const title = meta?.title
  if (typeof title === 'string' && title.trim() !== '') return title
  if (title !== null && typeof title === 'object') {
    const english = title.en
    if (typeof english === 'string' && english.trim() !== '') return english
  }
  return moduleName
}

function compareRows(left, right) {
  if (left.entryId !== right.entryId) return left.entryId < right.entryId ? -1 : 1
  if (left.moduleName !== right.moduleName) return left.moduleName < right.moduleName ? -1 : 1
  return 0
}

/** Project PluginManager rows onto the public protocol without inventing values. */
function projectPlugins(entries, bundles) {
  const owners = bundleOwners(bundles)
  const rows = []
  for (const entry of entries ?? []) {
    const entryId = typeof entry?.entryId === 'string' ? entry.entryId : undefined
    if (entryId === undefined) continue
    const moduleName =
      typeof entry.moduleName === 'string' && entry.moduleName !== ''
        ? entry.moduleName
        : entryId
    rows.push({
      entryId,
      patchId: typeof entry.patchId === 'string' ? entry.patchId : null,
      bundle: owners.get(entryId) ?? '',
      moduleName,
      name: displayName(entry.meta, moduleName),
      enabled: entry.enabled === true,
      readOnlyReason: typeof entry.readOnlyReason === 'string' ? entry.readOnlyReason : null,
    })
  }
  rows.sort(compareRows)
  return rows
}

/** Parse the optional bundle/enabled/q filters. Unknown parameters are ignored. */
function parseFilters(searchParams) {
  for (const key of ['bundle', 'enabled', 'q']) {
    if (searchParams.getAll(key).length > 1) {
      return { ok: false, message: `${key} may appear at most once` }
    }
  }

  const rawBundle = searchParams.get('bundle')
  // "Exact" is exact: no trimming, and an absent value is the only empty form.
  const bundle = rawBundle === null ? undefined : rawBundle
  if (bundle === '') return { ok: false, message: 'bundle must not be empty' }

  const rawEnabled = searchParams.get('enabled')
  let enabled
  if (rawEnabled !== null) {
    if (rawEnabled !== 'true' && rawEnabled !== 'false') {
      return { ok: false, message: 'enabled must be true or false' }
    }
    enabled = rawEnabled === 'true'
  }

  const q = searchParams.get('q')?.trim().toLowerCase() ?? ''

  return {
    ok: true,
    filters: {
      ...(bundle === undefined ? {} : { bundle }),
      ...(enabled === undefined ? {} : { enabled }),
      ...(q === '' ? {} : { q }),
    },
  }
}

/** Apply the protocol filters to already-projected rows. */
function filterPlugins(rows, { bundle, enabled, q } = {}) {
  return rows.filter(
    (row) =>
      (bundle === undefined || row.bundle === bundle) &&
      (enabled === undefined || row.enabled === enabled) &&
      (q === undefined ||
        row.name.toLowerCase().includes(q) ||
        row.moduleName.toLowerCase().includes(q)),
  )
}

/** Enforce the token policy; returns the token only when the request may proceed. */
function authorize(request, env) {
  const token = readAdminToken(env)
  if (token === undefined) {
    return {
      ok: false,
      response: failure(
        503,
        'admin-token-unconfigured',
        `set ${ADMIN_TOKEN_ENV} to at least ${MIN_TOKEN_LENGTH} characters to enable the admin API`,
      ),
    }
  }

  const supplied = request.headers.get('x-admin-token')?.trim()
  if (!tokenMatches(token, supplied)) {
    return {
      ok: false,
      response: failure(401, 'admin-token-invalid', 'a valid X-Admin-Token header is required'),
    }
  }

  return { ok: true, token }
}

/** Parse the toggle body; unknown extra fields are ignored for forward compatibility. */
function parseToggleBody(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, message: 'the request body must be a JSON object' }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'the request body must be a JSON object' }
  }

  const { entryId, enabled } = value
  if (typeof entryId !== 'string' || entryId.trim() === '') {
    return { ok: false, message: 'entryId must be a non-empty string' }
  }
  if (typeof enabled !== 'boolean') {
    return { ok: false, message: 'enabled must be a boolean' }
  }

  return { ok: true, entryId, enabled }
}

/** Append one audit record; a failed write must not change the HTTP outcome. */
async function auditToggle(audit, record) {
  try {
    await audit.append(record)
  } catch (error) {
    console.error(
      'plugin-admin: audit write failed:',
      error instanceof Error ? error.message : String(error),
    )
  }
}

export function createAdminFetchHandler({ pluginManager, env, audit }) {
  async function fetchPluginAdminList(request) {
    const auth = authorize(request, env)
    if (!auth.ok) return auth.response

    const parsed = parseFilters(new URL(request.url).searchParams)
    if (!parsed.ok) return failure(400, 'invalid-query', parsed.message)

    try {
      const [entries, bundles] = await Promise.all([
        pluginManager.listPlugins(),
        pluginManager.listBundles(),
      ])
      const plugins = filterPlugins(projectPlugins(entries, bundles), parsed.filters)
      return json(200, { ok: true, protocol: 1, plugins })
    } catch {
      return failure(500, 'admin-api-failure', 'the plugin inventory could not be read')
    }
  }

  async function fetchPluginAdminToggle(request) {
    const auth = authorize(request, env)
    if (!auth.ok) return auth.response

    let text
    try {
      text = await request.text()
    } catch {
      text = ''
    }
    const parsed = parseToggleBody(text)
    if (!parsed.ok) return failure(400, 'invalid-body', parsed.message)

    let rows
    try {
      rows = await pluginManager.listPlugins()
    } catch {
      return failure(500, 'admin-api-failure', 'the plugin inventory could not be read')
    }

    const row = (rows ?? []).find((candidate) => candidate?.entryId === parsed.entryId)
    if (row === undefined) return unknownEntryFailure(parsed.entryId)
    if (typeof row.readOnlyReason === 'string') {
      return readOnlyFailure(parsed.entryId, row.readOnlyReason)
    }

    let result
    try {
      result = await pluginManager.setPluginEnabled(parsed.entryId, parsed.enabled)
    } catch {
      return failure(500, 'admin-toggle-failure', 'the plugin row could not be updated')
    }

    // setPluginEnabled resolves failures instead of throwing; re-map only the two
    // cases that have an HTTP status of their own, and pass everything else through.
    const nativeCode = result?.error?.code
    if (nativeCode === 'unknown-plugin') return unknownEntryFailure(parsed.entryId)
    if (nativeCode === 'management-required' || nativeCode === 'unaddressable') {
      return readOnlyFailure(parsed.entryId, nativeCode)
    }

    const outcome = {
      entryId: parsed.entryId,
      from: row.enabled === true,
      to: parsed.enabled,
      changed: result?.changed === true,
      application: result?.application,
      restartReason:
        typeof result?.restartReason === 'string' ? result.restartReason : undefined,
    }

    await auditToggle(
      audit,
      toggleRecord({ ...outcome, route: TOGGLE_PATH, actor: actorFingerprint(auth.token) }),
    )

    return json(200, {
      ok: true,
      entryId: outcome.entryId,
      enabled: outcome.to,
      changed: outcome.changed,
      application: outcome.application,
      ...(outcome.restartReason === undefined ? {} : { restartReason: outcome.restartReason }),
      ...(result?.error === undefined ? {} : { error: result.error }),
    })
  }

  return { list: fetchPluginAdminList, toggle: fetchPluginAdminToggle }
}
