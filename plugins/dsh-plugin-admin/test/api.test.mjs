import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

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

function boot({ plugins = PLUGINS, bundles = BUNDLES, listPlugins } = {}) {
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
    pluginManager: {
      listPlugins: listPlugins ?? (async () => plugins),
      listBundles: async () => bundles,
    },
    effect(factory) {
      return factory()
    },
  }

  apply(ctx)
  assert.equal(routes.length, 1, 'the plugin must register exactly one Fetch route')
  const [route] = routes
  const call = (path, init) =>
    route.fetch(new Request(`http://127.0.0.1:3080${path}`, init))

  return { route, call }
}

async function listToken(token = TOKEN, path = '/api/admin/plugins') {
  const { call } = boot()
  const response = await call(path, { headers: { 'X-Admin-Token': token } })
  return { response, body: await response.json() }
}

afterEach(() => {
  delete process.env.DSH_PLUGIN_ADMIN_TOKEN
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

test('registers exactly one buffered GET route under /api', () => {
  const { route } = boot()

  assert.equal(route.path, '/api/admin/plugins')
  assert.deepEqual(route.methods, ['GET'])
  assert.equal(route.requestBody, 'buffered')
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
