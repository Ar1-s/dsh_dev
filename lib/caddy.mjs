// Caddy admin API client + the single per-user server template.
// The admin API binds to 127.0.0.1:2019 INSIDE the edge container only:
// neither user containers nor the host network can reach it. The control
// plane talks to it through `docker exec dsh-life-edge curl ...` (the
// caddy:2.10-alpine image ships curl). Every mutation is a full-config
// POST /load rendered from state, which is also what replay does.
import { docker } from './docker.mjs'

const EDGE = 'dsh-life-edge'
const ADMIN = 'http://127.0.0.1:2019'

// ONE template for every user, admins included (#26 D2: no exemption, no fork).
export function renderUserServer(user, port, dial) {
  return {
    listen: [`:${port}`],
    logs: {},
    routes: [
      {
        handle: [
          {
            handler: 'subroute',
            routes: [
              {
                match: [{ path: ['/api/pluginManager', '/api/pluginManager/*', '/api/admin/plugins', '/api/admin/plugins/*', '/plugins/events', '/plugins/events/*'] }],
                handle: [{ handler: 'static_response', status_code: 403, body: 'plugin management is platform-admin only; use the platform /admin page' }],
              },
              {
                match: [{ path: ['/manifest.webmanifest'] }],
                handle: [
                  { handler: 'headers', response: { set: { 'Content-Type': ['application/manifest+json'] } } },
                  { handler: 'file_server', root: '/srv' },
                ],
              },
              { match: [{ path: ['/icons/*'] }], handle: [{ handler: 'file_server', root: '/srv' }] },
              { handle: [{ handler: 'reverse_proxy', upstreams: [{ dial }] }] },
            ],
          },
        ],
      },
    ],
  }
}

export function expectedServers(state) {
  const servers = {}
  for (const inst of Object.values(state.instances)) {
    if (inst.state === 'destroyed') continue
    servers[`u_${inst.user}`] = renderUserServer(inst.user, inst.port, `${inst.container}:3080`)
  }
  return servers
}

export function baseConfig(servers) {
  return {
    admin: { listen: '127.0.0.1:2019' },
    logging: { logs: { default: { writer: { output: 'stdout' }, level: 'INFO' } } },
    apps: { http: { servers } },
  }
}

async function adminFetch(pathname, { method = 'GET', body } = {}) {
  const args = ['exec', EDGE, 'curl', '-sS', '--fail-with-body']
  if (method === 'POST') {
    args.push('-X', 'POST', '-H', 'Content-Type: application/json', '--data-binary', JSON.stringify(body))
  }
  args.push(ADMIN + pathname)
  try {
    return await docker(args)
  } catch (e) {
    throw new Error(`caddy admin ${method} ${pathname} failed: ${e.stdout || e.message}`)
  }
}

export async function getConfig() {
  return JSON.parse(await adminFetch('/config/'))
}

export async function loadConfig(cfg) {
  await adminFetch('/load', { method: 'POST', body: cfg })
}

export async function sync(state) {
  await loadConfig(baseConfig(expectedServers(state)))
}

export const replay = sync

// Canonicalize for comparison: Caddy re-marshals config through its structs,
// so key order and numeric-string coercion (status_code) can differ.
function canon(v) {
  if (Array.isArray(v)) return v.map(canon)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) {
      out[k] = k === 'status_code' ? Number(v[k]) : canon(v[k])
    }
    return out
  }
  return v
}

export async function consistency(state) {
  const expected = expectedServers(state)
  let live
  try {
    live = await getConfig()
  } catch (e) {
    return { ok: false, error: String(e.message || e), missing: Object.keys(expected), extra: [], mismatch: [] }
  }
  const liveServers = live?.apps?.http?.servers ?? {}
  const missing = []
  const extra = []
  const mismatch = []
  for (const name of Object.keys(expected)) {
    if (!(name in liveServers)) {
      missing.push(name)
      continue
    }
    const a = canon(expected[name])
    const b = canon(liveServers[name])
    if (JSON.stringify(a.listen) !== JSON.stringify(b.listen) || JSON.stringify(a.routes) !== JSON.stringify(b.routes)) {
      mismatch.push(name)
    }
  }
  for (const name of Object.keys(liveServers)) {
    if (!(name in expected)) extra.push(name)
  }
  return { ok: !missing.length && !extra.length && !mismatch.length, missing, extra, mismatch }
}
