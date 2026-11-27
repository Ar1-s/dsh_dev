import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { createAuditLog, resolveAuditFile } from '../src/audit.js'

const TOKEN = 't'.repeat(48)

const PLUGINS = [
  {
    entryId: 'sandbox-worker',
    moduleName: '@local/sandbox-worker',
    enabled: true,
    fiberPhase: 'active',
    patchId: 'sandbox-worker',
  },
  {
    entryId: 'sandbox-ui',
    moduleName: '@local/sandbox-ui',
    meta: { title: { en: 'Sandbox UI', zh: '沙箱界面' } },
    enabled: true,
    fiberPhase: 'active',
    patchId: 'sandbox-ui',
  },
  {
    entryId: 'sandbox-host',
    moduleName: '@local/sandbox-host',
    meta: { title: '@local/sandbox-host' },
    enabled: false,
    fiberPhase: 'failed',
    readOnlyReason: 'unaddressable',
  },
]

const BUNDLES = [
  {
    name: '@local/sandbox-ui',
    rows: [{ rowId: 'sandbox-ui', moduleName: '@local/sandbox-ui', entryId: 'sandbox-ui' }],
  },
  {
    name: '@local/sandbox-worker',
    rows: [{ rowId: 'sandbox-worker', moduleName: '@local/sandbox-worker', entryId: 'sandbox-worker' }],
  },
  {
    name: '@local/sandbox-host',
    rows: [{ rowId: 'sandbox-host', moduleName: '@local/sandbox-host', entryId: 'sandbox-host' }],
  },
]

const LISTED = [
  {
    entryId: 'sandbox-host',
    patchId: null,
    bundle: '@local/sandbox-host',
    moduleName: '@local/sandbox-host',
    name: '@local/sandbox-host',
    enabled: false,
    readOnlyReason: 'unaddressable',
  },
  {
    entryId: 'sandbox-ui',
    patchId: 'sandbox-ui',
    bundle: '@local/sandbox-ui',
    moduleName: '@local/sandbox-ui',
    name: 'Sandbox UI',
    enabled: true,
    readOnlyReason: null,
  },
  {
    entryId: 'sandbox-worker',
    patchId: 'sandbox-worker',
    bundle: '@local/sandbox-worker',
    moduleName: '@local/sandbox-worker',
    name: '@local/sandbox-worker',
    enabled: true,
    readOnlyReason: null,
  },
]

// The public contract in ../README.md. Kept literal so a field rename or drop
// fails here even if the projection and the expectation drift together.
const FIELDS = [
  'bundle',
  'enabled',
  'entryId',
  'moduleName',
  'name',
  'patchId',
  'readOnlyReason',
]

function boot({ plugins = PLUGINS, bundles = BUNDLES, listPlugins, toggle, manager } = {}) {
  const routes = []
  const ctx = {
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return async () => {}
        },
      },
    },
    pluginManager:
      manager ??
      {
        listPlugins: listPlugins ?? (async () => plugins),
        listBundles: async () => bundles,
        ...(toggle === undefined ? {} : { setPluginEnabled: toggle }),
      },
    effect(factory) {
      return factory()
    },
  }

  apply(ctx)
  assert.equal(routes.length, 2, 'the plugin must register the list and toggle Fetch routes')
  const [listRoute, toggleRoute] = routes
  const callList = (path, init) =>
    listRoute.fetch(new Request(`http://127.0.0.1:3080${path}`, init))
  const callToggle = (init) =>
    toggleRoute.fetch(new Request('http://127.0.0.1:3080/api/admin/plugins/toggle', init))

  return { listRoute, toggleRoute, call: callList, callList, callToggle }
}

function toggleInit(body, token = TOKEN) {
  return {
    method: 'POST',
    headers: { 'X-Admin-Token': token, 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }
}

function toggleRequest(token = TOKEN) {
  return toggleInit({ entryId: 'sandbox-ui', enabled: false }, token)
}

async function postToggle(body, token = TOKEN) {
  const { callToggle } = boot()
  const response = await callToggle(toggleInit(body, token))
  return { response, body: await response.json() }
}

async function listToken(token = TOKEN, path = '/api/admin/plugins') {
  const { call } = boot()
  const response = await call(path, { headers: { 'X-Admin-Token': token } })
  return { response, body: await response.json() }
}

let auditDir

beforeEach(async () => {
  // The suite must not inherit a token exported by the caller: the sandbox
  // verify command passes its environment to this process as well as to smoke.
  delete process.env.DSH_PLUGIN_ADMIN_TOKEN
  auditDir = await mkdtemp(join(tmpdir(), 'plugin-admin-audit-'))
  process.env.DSH_PLUGIN_ADMIN_AUDIT_LOG = join(auditDir, 'audit.jsonl')
})

afterEach(async () => {
  delete process.env.DSH_PLUGIN_ADMIN_TOKEN
  delete process.env.DSH_PLUGIN_ADMIN_AUDIT_LOG
  delete process.env.DSH_HOME
  if (auditDir !== undefined) await rm(auditDir, { recursive: true, force: true })
  auditDir = undefined
})

test('reports 503 without failing startup when the admin token is not configured', async () => {
  const { call } = boot()
  const response = await call('/api/admin/plugins', {
    headers: { 'X-Admin-Token': TOKEN },
  })

  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'admin-token-unconfigured')
})

test('reports 503 when the configured admin token is shorter than 32 characters', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = 't'.repeat(31)
  const { call } = boot()
  const response = await call('/api/admin/plugins', {
    headers: { 'X-Admin-Token': 't'.repeat(31) },
  })

  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'admin-token-unconfigured')
})

test('rejects a request without the admin token header with 401', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { call } = boot()
  const response = await call('/api/admin/plugins')

  assert.equal(response.status, 401)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'admin-token-invalid')
})

test('rejects a wrong admin token with 401', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { call } = boot()
  const response = await call('/api/admin/plugins', {
    headers: { 'X-Admin-Token': 'w'.repeat(48) },
  })

  assert.equal(response.status, 401)
  const body = await response.json()
  assert.equal(body.error.code, 'admin-token-invalid')
})

test('accepts a token at the 32 character minimum', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = 'm'.repeat(32)
  const { call } = boot()
  const response = await call('/api/admin/plugins', {
    headers: { 'X-Admin-Token': 'm'.repeat(32) },
  })

  assert.equal(response.status, 200)
})

test('lists protocol 1 rows with the complete field set in entryId order', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { response, body } = await listToken()

  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^application\/json/)
  assert.deepEqual(body, { ok: true, protocol: 1, plugins: LISTED })
  for (const row of body.plugins) {
    assert.deepEqual(Object.keys(row).sort(), FIELDS)
    assert.equal(typeof row.bundle, 'string')
  }
  assert.ok(!JSON.stringify(body).includes(TOKEN), 'the response must not echo the token')
})

test('keeps the ordering deterministic across requests', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const first = (await listToken()).body.plugins.map((row) => row.entryId)
  const second = (await listToken()).body.plugins.map((row) => row.entryId)

  assert.deepEqual(first, ['sandbox-host', 'sandbox-ui', 'sandbox-worker'])
  assert.deepEqual(second, first)
})

test('filters by an exact bundle name', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { body } = await listToken(TOKEN, '/api/admin/plugins?bundle=%40local%2Fsandbox-ui')

  assert.deepEqual(body.plugins.map((row) => row.entryId), ['sandbox-ui'])
})

test('treats bundle matching as case-sensitive, untrimmed, and never partial', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const upper = await listToken(TOKEN, '/api/admin/plugins?bundle=%40local%2FSANDBOX-UI')
  const partial = await listToken(TOKEN, '/api/admin/plugins?bundle=sandbox-ui')
  const padded = await listToken(TOKEN, '/api/admin/plugins?bundle=%20%40local%2Fsandbox-ui')

  assert.deepEqual(upper.body.plugins, [])
  assert.deepEqual(partial.body.plugins, [])
  assert.deepEqual(padded.body.plugins, [])
})

test('filters by enabled state', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const enabled = await listToken(TOKEN, '/api/admin/plugins?enabled=true')
  const disabled = await listToken(TOKEN, '/api/admin/plugins?enabled=false')

  assert.deepEqual(enabled.body.plugins.map((row) => row.entryId), ['sandbox-ui', 'sandbox-worker'])
  assert.deepEqual(disabled.body.plugins.map((row) => row.entryId), ['sandbox-host'])
})

test('searches q across display name and module name case-insensitively', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const byName = await listToken(TOKEN, '/api/admin/plugins?q=SANDBOX%20UI')
  const byModule = await listToken(TOKEN, '/api/admin/plugins?q=%40LOCAL%2FSANDBOX-WORKER')

  assert.deepEqual(byName.body.plugins.map((row) => row.entryId), ['sandbox-ui'])
  assert.deepEqual(byModule.body.plugins.map((row) => row.entryId), ['sandbox-worker'])
})

test('treats an empty q as no filter and ignores unknown parameters', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const empty = await listToken(TOKEN, '/api/admin/plugins?q=')
  const unknown = await listToken(TOKEN, '/api/admin/plugins?future=value')

  assert.deepEqual(empty.body.plugins.map((row) => row.entryId), [
    'sandbox-host',
    'sandbox-ui',
    'sandbox-worker',
  ])
  assert.deepEqual(unknown.body.plugins, empty.body.plugins)
})

test('combines filters with AND', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const none = await listToken(
    TOKEN,
    '/api/admin/plugins?bundle=%40local%2Fsandbox-host&enabled=true',
  )

  assert.deepEqual(none.body.plugins, [])
})

test('rejects value-less, repeated, or non-boolean filter parameters with 400', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  for (const query of [
    '?bundle=',
    '?enabled=true&enabled=false',
    '?q=sandbox&q=ui',
    '?enabled=yes',
  ]) {
    const { response, body } = await listToken(TOKEN, `/api/admin/plugins${query}`)
    assert.equal(response.status, 400, query)
    assert.equal(body.ok, false, query)
    assert.equal(body.error.code, 'invalid-query', query)
  }
})

test('registers a buffered GET list route and a buffered POST toggle route under /api', () => {
  const { listRoute, toggleRoute } = boot()

  assert.equal(listRoute.path, '/api/admin/plugins')
  assert.deepEqual(listRoute.methods, ['GET'])
  assert.equal(listRoute.requestBody, 'buffered')

  assert.equal(toggleRoute.path, '/api/admin/plugins/toggle')
  assert.deepEqual(toggleRoute.methods, ['POST'])
  assert.equal(toggleRoute.requestBody, 'buffered')
})

test('turns an unreadable inventory into a generic 500 without leaking the cause', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { call } = boot({
    listPlugins: async () => {
      throw new Error('inventory exploded at /secret/internal/path')
    },
  })
  const response = await call('/api/admin/plugins', {
    headers: { 'X-Admin-Token': TOKEN },
  })

  assert.equal(response.status, 500)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'admin-api-failure')
  assert.ok(!JSON.stringify(body).includes('/secret/internal/path'))
})

test('leaves a bundle unknown when two bundles declare the same entryId', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const bundles = [
    ...BUNDLES,
    { name: 'another-bundle', rows: [{ rowId: 'sandbox-ui', entryId: 'sandbox-ui' }] },
  ]
  const { call } = boot({ bundles })
  const response = await call('/api/admin/plugins', {
    headers: { 'X-Admin-Token': TOKEN },
  })
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.equal(body.plugins.find((row) => row.entryId === 'sandbox-ui').bundle, '')
})

test('reports an empty bundle string when no bundle declares the row', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { call } = boot({ bundles: [] })
  const response = await call('/api/admin/plugins', {
    headers: { 'X-Admin-Token': TOKEN },
  })
  const body = await response.json()

  assert.equal(response.status, 200)
  for (const row of body.plugins) {
    assert.equal(typeof row.bundle, 'string')
    assert.equal(row.bundle, '')
  }
})

test('never writes the admin token to logs or error bodies', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { call } = boot()
  const logged = []
  const originals = new Map()
  for (const method of ['log', 'error', 'warn', 'info', 'debug']) {
    originals.set(method, console[method])
    console[method] = (...args) => logged.push(args.map(String).join(' '))
  }

  try {
    const ok = await call('/api/admin/plugins', { headers: { 'X-Admin-Token': TOKEN } })
    const rejected = await call('/api/admin/plugins', {
      headers: { 'X-Admin-Token': 'wrong-token' },
    })
    await ok.json()
    const rejectedBody = await rejected.json()

    assert.equal(ok.status, 200)
    assert.equal(rejected.status, 401)
    assert.ok(!JSON.stringify(rejectedBody).includes(TOKEN))
    assert.ok(!logged.join('\n').includes(TOKEN))
  } finally {
    for (const [method, original] of originals) console[method] = original
  }
})

test('reports 503 on toggle when the admin token is not configured', async () => {
  const { callToggle } = boot()
  const response = await callToggle(toggleRequest(TOKEN))
  const body = await response.json()

  assert.equal(response.status, 503)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'admin-token-unconfigured')
})

test('rejects toggle requests without a valid admin token with 401', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  for (const headers of [
    {},
    { 'X-Admin-Token': 'w'.repeat(48) },
  ]) {
    const { callToggle } = boot()
    const response = await callToggle({
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: 'sandbox-ui', enabled: false }),
    })
    const body = await response.json()

    assert.equal(response.status, 401)
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'admin-token-invalid')
  }
})

test('rejects a malformed toggle body with 400 invalid-body', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const bodies = [
    'not json',
    'null',
    '[]',
    '"sandbox-ui"',
    '{}',
    JSON.stringify({ enabled: false }),
    JSON.stringify({ entryId: '', enabled: false }),
    JSON.stringify({ entryId: 7, enabled: false }),
    JSON.stringify({ entryId: 'sandbox-ui' }),
    JSON.stringify({ entryId: 'sandbox-ui', enabled: 'false' }),
    JSON.stringify({ entryId: 'sandbox-ui', enabled: 0 }),
    JSON.stringify({ entryId: 'sandbox-ui', enabled: null }),
  ]
  for (const body of bodies) {
    const result = await postToggle(body)
    assert.equal(result.response.status, 400, body)
    assert.equal(result.body.ok, false, body)
    assert.equal(result.body.error.code, 'invalid-body', body)
  }
})

function statefulManager({ plugins = structuredClone(PLUGINS) } = {}) {
  const calls = {
    setPluginEnabled: [],
    setBundleEnabled: [],
    installBundle: [],
    removeBundle: [],
  }
  const manager = {
    async listPlugins() {
      return plugins.map((row) => ({ ...row }))
    },
    async listBundles() {
      return BUNDLES
    },
    async setPluginEnabled(entryId, enabled) {
      calls.setPluginEnabled.push({ entryId, enabled })
      const row = plugins.find((candidate) => candidate.entryId === entryId)
      if (row === undefined) throw new Error('unknown-plugin')
      if (row.readOnlyReason !== undefined) throw new Error(row.readOnlyReason)
      const changed = row.enabled !== enabled
      row.enabled = enabled
      return {
        changed,
        application: 'restart-required',
        restartReason: 'no-hmr',
        stage: 'enable',
        target: entryId,
        enabled,
      }
    },
    async setBundleEnabled(...args) {
      calls.setBundleEnabled.push(args)
    },
    async installBundle(...args) {
      calls.installBundle.push(args)
    },
    async removeBundle(...args) {
      calls.removeBundle.push(args)
    },
  }
  return { manager, plugins, calls }
}

test('reports 404 for an unknown entryId and never calls setPluginEnabled', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { manager, calls } = statefulManager()
  const { callToggle } = boot({ manager })
  const response = await callToggle(toggleInit({ entryId: 'missing-row', enabled: false }))
  const body = await response.json()

  assert.equal(response.status, 404)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'unknown-entry')
  assert.deepEqual(calls.setPluginEnabled, [])
})

test('reports 409 for a read-only row with the native reason and never calls setPluginEnabled', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { manager, calls } = statefulManager()
  const { callToggle } = boot({ manager })
  const response = await callToggle(toggleInit({ entryId: 'sandbox-host', enabled: true }))
  const body = await response.json()

  assert.equal(response.status, 409)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'unaddressable')
  assert.match(body.error.message, /read-only|read only/i)
  assert.deepEqual(calls.setPluginEnabled, [])
})

test('turns an unreadable inventory during toggle into a generic 500', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { callToggle } = boot({
    listPlugins: async () => {
      throw new Error('inventory exploded at /secret/internal/path')
    },
  })
  const response = await callToggle(toggleRequest(TOKEN))
  const body = await response.json()

  assert.equal(response.status, 500)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'admin-api-failure')
  assert.ok(!JSON.stringify(body).includes('/secret/internal/path'))
})

test('toggles only the named row and reports the native result pass-through', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { manager, calls } = statefulManager()
  const { callToggle, callList } = boot({ manager })

  const response = await callToggle(toggleRequest(TOKEN))
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.deepEqual(body, {
    ok: true,
    entryId: 'sandbox-ui',
    enabled: false,
    changed: true,
    application: 'restart-required',
    restartReason: 'no-hmr',
  })
  assert.match(response.headers.get('content-type'), /^application\/json/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(calls.setPluginEnabled, [{ entryId: 'sandbox-ui', enabled: false }])

  const listed = await (
    await callList('/api/admin/plugins', { headers: { 'X-Admin-Token': TOKEN } })
  ).json()
  const byId = Object.fromEntries(listed.plugins.map((row) => [row.entryId, row.enabled]))
  assert.deepEqual(byId, {
    'sandbox-host': false,
    'sandbox-ui': false,
    'sandbox-worker': true,
  })
})

test('repeats an identical toggle idempotently', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { manager, calls } = statefulManager()
  const { callToggle } = boot({ manager })
  const request = toggleRequest(TOKEN)

  const first = await (await callToggle(request)).json()
  const second = await (await callToggle(request)).json()

  assert.equal(first.changed, true)
  assert.equal(second.changed, false)
  assert.equal(second.application, 'restart-required')
  assert.equal(second.enabled, false)
  assert.deepEqual(calls.setPluginEnabled, [
    { entryId: 'sandbox-ui', enabled: false },
    { entryId: 'sandbox-ui', enabled: false },
  ])
})

test('toggles a row back on and leaves every sibling state alone', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { manager } = statefulManager()
  const { callToggle, callList } = boot({ manager })
  const toggle = (enabled) => callToggle(toggleInit({ entryId: 'sandbox-ui', enabled }))

  assert.equal((await (await toggle(false)).json()).changed, true)
  assert.equal((await (await toggle(true)).json()).changed, true)

  const listed = await (
    await callList('/api/admin/plugins', { headers: { 'X-Admin-Token': TOKEN } })
  ).json()
  const byId = Object.fromEntries(listed.plugins.map((row) => [row.entryId, row.enabled]))
  assert.deepEqual(byId, {
    'sandbox-host': false,
    'sandbox-ui': true,
    'sandbox-worker': true,
  })
})

test('never calls the bundle-level plugin manager operations', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { manager, calls } = statefulManager()
  const { callToggle } = boot({ manager })

  for (const request of [
    { entryId: 'sandbox-ui', enabled: false },
    { entryId: 'sandbox-ui', enabled: true },
    { entryId: 'sandbox-host', enabled: true },
    { entryId: 'missing-row', enabled: false },
  ]) {
    await callToggle(toggleInit(request))
  }

  assert.deepEqual(calls.setBundleEnabled, [])
  assert.deepEqual(calls.installBundle, [])
  assert.deepEqual(calls.removeBundle, [])
})

test('checks the token before reading the toggle body', async () => {
  const { callToggle } = boot()
  const response = await callToggle({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'not json',
  })
  const body = await response.json()

  assert.equal(response.status, 503)
  assert.equal(body.error.code, 'admin-token-unconfigured')
})

test('passes a native failed result through with its error and a 200', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const nativeError = { code: 'operation-error', diagnostic: 'boom at /secret/internal/path' }
  const { callToggle } = boot({
    toggle: async () => ({
      changed: false,
      application: 'failed',
      stage: 'enable',
      target: 'sandbox-ui',
      enabled: false,
      error: nativeError,
    }),
  })
  const response = await callToggle(toggleRequest(TOKEN))
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.deepEqual(body, {
    ok: true,
    entryId: 'sandbox-ui',
    enabled: false,
    changed: false,
    application: 'failed',
    error: nativeError,
  })
})

test('maps a failed unknown-plugin result to 404', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { callToggle } = boot({
    toggle: async () => ({
      changed: false,
      application: 'failed',
      stage: 'enable',
      target: 'sandbox-ui',
      error: { code: 'unknown-plugin' },
    }),
  })
  const response = await callToggle(toggleRequest(TOKEN))
  const body = await response.json()

  assert.equal(response.status, 404)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'unknown-entry')
})

test('maps a failed read-only result to 409 with the native reason', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  for (const code of ['management-required', 'unaddressable']) {
    const { callToggle } = boot({
      toggle: async () => ({
        changed: false,
        application: 'failed',
        stage: 'enable',
        target: 'sandbox-ui',
        error: { code },
      }),
    })
    const response = await callToggle(toggleRequest(TOKEN))
    const body = await response.json()

    assert.equal(response.status, 409, code)
    assert.equal(body.ok, false, code)
    assert.equal(body.error.code, code)
  }
})

test('turns a thrown setPluginEnabled into a generic 500 without leaking the cause', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { callToggle } = boot({
    toggle: async () => {
      throw new Error('apply exploded at /secret/internal/path')
    },
  })
  const response = await callToggle(toggleRequest(TOKEN))
  const body = await response.json()

  assert.equal(response.status, 500)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'admin-toggle-failure')
  assert.ok(!JSON.stringify(body).includes('/secret/internal/path'))
})

function auditLines(text) {
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))
}

test('appends one complete audit record for an accepted toggle without the token', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { manager } = statefulManager()
  const { callToggle } = boot({ manager })

  const response = await callToggle(toggleRequest(TOKEN))
  assert.equal(response.status, 200)

  const raw = await readFile(process.env.DSH_PLUGIN_ADMIN_AUDIT_LOG, 'utf8')
  const records = auditLines(raw)
  assert.equal(records.length, 1)
  const [record] = records
  assert.match(record.time, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(record.event, 'toggle')
  assert.equal(record.route, '/api/admin/plugins/toggle')
  assert.equal(record.entryId, 'sandbox-ui')
  assert.equal(record.from, true)
  assert.equal(record.to, false)
  assert.equal(record.changed, true)
  assert.equal(record.application, 'restart-required')
  assert.equal(record.restartReason, 'no-hmr')
  assert.equal(record.result, 'accepted')
  assert.match(record.actor, /^[0-9a-f]{16}$/)
  assert.ok(!raw.includes(TOKEN), 'the audit log must never contain the token')
  assert.ok(raw.endsWith('\n'))
})

test('audits an idempotent repeat as a second accepted record', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { manager } = statefulManager()
  const { callToggle } = boot({ manager })

  await (await callToggle(toggleRequest(TOKEN))).json()
  const second = await (await callToggle(toggleRequest(TOKEN))).json()
  assert.equal(second.changed, false)

  const records = auditLines(await readFile(process.env.DSH_PLUGIN_ADMIN_AUDIT_LOG, 'utf8'))
  assert.equal(records.length, 2)
  assert.deepEqual(
    records.map((record) => record.changed),
    [true, false],
  )
})

test('audits a native failed result as failed', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { callToggle } = boot({
    toggle: async () => ({
      changed: false,
      application: 'failed',
      stage: 'enable',
      target: 'sandbox-ui',
      error: { code: 'operation-error' },
    }),
  })

  const response = await callToggle(toggleRequest(TOKEN))
  assert.equal(response.status, 200)

  const [record] = auditLines(await readFile(process.env.DSH_PLUGIN_ADMIN_AUDIT_LOG, 'utf8'))
  assert.equal(record.result, 'failed')
  assert.equal(record.application, 'failed')
  assert.equal(record.restartReason, null, 'every record keeps the field, null when not restart-required')
})

test('does not audit rejected requests', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const { manager } = statefulManager()
  const { callToggle } = boot({ manager })

  const rejected = [
    { token: 'wrong', body: { entryId: 'sandbox-ui', enabled: false } },
    { token: TOKEN, body: { entryId: 'missing-row', enabled: false } },
    { token: TOKEN, body: { entryId: 'sandbox-host', enabled: true } },
    { token: TOKEN, body: { entryId: '', enabled: false } },
  ]
  for (const request of rejected) {
    await callToggle(toggleInit(request.body, request.token))
  }

  await assert.rejects(readFile(process.env.DSH_PLUGIN_ADMIN_AUDIT_LOG, 'utf8'))
})

test('defaults the audit log to a daily file under DSH_HOME/logs', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  process.env.DSH_HOME = auditDir
  delete process.env.DSH_PLUGIN_ADMIN_AUDIT_LOG
  const { manager } = statefulManager()
  const { callToggle } = boot({ manager })

  await callToggle(toggleRequest(TOKEN))

  const files = await readdir(join(auditDir, 'logs'))
  assert.equal(files.length, 1)
  assert.match(files[0], /^plugin-admin-audit-\d{4}-\d{2}-\d{2}\.jsonl$/)
  const records = auditLines(await readFile(join(auditDir, 'logs', files[0]), 'utf8'))
  assert.equal(records.length, 1)
})

test('rolls the default audit file at the UTC day boundary', async () => {
  const home = join(auditDir, 'rotating')
  let clock = new Date('2026-11-27T23:59:59.000Z')
  const audit = createAuditLog({
    file: (at) => resolveAuditFile({ DSH_HOME: home }, at),
    now: () => clock,
  })

  await audit.append({ event: 'toggle', entryId: 'before-midnight' })
  clock = new Date('2026-11-28T00:00:01.000Z')
  await audit.append({ event: 'toggle', entryId: 'after-midnight' })

  const first = auditLines(
    await readFile(join(home, 'logs', 'plugin-admin-audit-2026-11-27.jsonl'), 'utf8'),
  )
  const second = auditLines(
    await readFile(join(home, 'logs', 'plugin-admin-audit-2026-11-28.jsonl'), 'utf8'),
  )
  assert.deepEqual(first.map((record) => record.entryId), ['before-midnight'])
  assert.deepEqual(second.map((record) => record.entryId), ['after-midnight'])
})

test('keeps serving the native result when the audit log cannot be written', async () => {
  process.env.DSH_PLUGIN_ADMIN_TOKEN = TOKEN
  const blocker = join(auditDir, 'not-a-directory')
  await import('node:fs/promises').then((fs) => fs.writeFile(blocker, 'x'))
  process.env.DSH_PLUGIN_ADMIN_AUDIT_LOG = join(blocker, 'audit.jsonl')

  const { manager, calls } = statefulManager()
  const { callToggle } = boot({ manager })
  const logged = []
  const original = console.error
  console.error = (...args) => logged.push(args.map(String).join(' '))

  try {
    const response = await callToggle(toggleRequest(TOKEN))
    const body = await response.json()

    assert.equal(response.status, 200)
    assert.equal(body.changed, true)
    assert.deepEqual(calls.setPluginEnabled, [{ entryId: 'sandbox-ui', enabled: false }])
    assert.ok(!logged.join('\n').includes(TOKEN))
  } finally {
    console.error = original
  }
})
