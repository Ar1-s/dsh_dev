/** Read-only plugin admin API: token policy and the exact Fetch route handler. */

import { createHash, timingSafeEqual } from 'node:crypto'

export const ADMIN_PATH = '/api/admin/plugins'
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

export function createAdminFetchHandler({ pluginManager, env }) {
  return async function fetchPluginAdmin(request) {
    const token = readAdminToken(env)
    if (token === undefined) {
      return failure(
        503,
        'admin-token-unconfigured',
        `set ${ADMIN_TOKEN_ENV} to at least ${MIN_TOKEN_LENGTH} characters to enable the admin API`,
      )
    }

    const supplied = request.headers.get('x-admin-token')?.trim()
    if (!tokenMatches(token, supplied)) {
      return failure(401, 'admin-token-invalid', 'a valid X-Admin-Token header is required')
    }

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
}
