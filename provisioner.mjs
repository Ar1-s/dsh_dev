// #36 prototype provisioner: the ONLY holder of browser-session secrets.
// Control plane = docker CLI + Caddy admin API (via docker exec into the edge).
// State lives in runtime/state.json (stands in for Postgres instances table);
// exchanges are accounted in runtime/exchange-ledger.jsonl (one-time tickets).
// No launch token is ever scraped from docker logs; no token ever enters a URL.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { docker, waitHealthy } from './lib/docker.mjs'
import { loadState, saveState, allocatePort, appendLedger } from './lib/store.mjs'
import { newSecret, credentialsYaml, signCookie } from './lib/creds.mjs'
import * as caddy from './lib/caddy.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const RUNTIME = path.join(ROOT, 'runtime')
const STATE_FILE = path.join(RUNTIME, 'state.json')
const LEDGER_FILE = path.join(RUNTIME, 'exchange-ledger.jsonl')
const TOKEN_FILE = path.join(RUNTIME, 'provisioner.token')
const IMAGE = process.env.DSH_IMAGE || 'dsh-sandbox:0.2.2-rc.5'
const NETWORK = 'dsh-life-net'
const PORT = Number(process.env.PROVISIONER_PORT || 38099)

fs.mkdirSync(RUNTIME, { recursive: true })
if (!fs.existsSync(TOKEN_FILE)) {
  fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('base64url') + '\n', { mode: 0o600 })
}
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim()

let state = loadState(STATE_FILE)
const tickets = new Map() // one-time exchange tickets, in memory (prototype)

// Serialize state-mutating sections; slow docker work runs OUTSIDE the mutex
// so measure.mjs can ramp N instances in parallel.
let queue = Promise.resolve()
function serialize(fn) {
  const run = queue.then(fn, fn)
  queue = run.then(() => {}, () => {})
  return run
}

const cname = (u) => `dsh-life-${u}`
const vname = (u) => `dsh-life-${u}-home`
const redact = (inst) => { const { secret, ...rest } = inst; return rest }
function mustGet(user) {
  const i = state.instances[user]
  if (!i) { const e = new Error(`no instance ${user}`); e.status = 404; throw e }
  return i
}

async function ensureNetwork() {
  try { await docker(['network', 'create', NETWORK]) }
  catch (e) { if (!/already exists/.test(String(e.message || e))) throw e }
}

// Pre-write the browser-session credential BEFORE first boot, so DSH reuses
// the secret instead of minting one behind a launch token we would have to
// scrape from logs. 0600, owned by the runtime uid 1000.
async function prewriteCredentials(user, secret) {
  const yaml = credentialsYaml(secret)
  const script = `set -e; umask 077; printf '%s' '${yaml}' > /data/dsh-home/.credentials.yaml; chmod 600 /data/dsh-home/.credentials.yaml; chown 1000:1000 /data/dsh-home/.credentials.yaml`
  await docker(['run', '--rm', '--network', 'none', '--entrypoint', 'bash',
    '-v', `${vname(user)}:/data/dsh-home`, IMAGE, '-c', script])
}

// Same hardening as the #30 compose anchor. NOTE: no -p anywhere — the DSH
// port is never published; only the edge reaches it over dsh-life-net.
function createArgs(user, inst) {
  return ['create',
    '--name', inst.container, '--hostname', user, '--network', NETWORK,
    '--read-only', '--tmpfs', '/tmp:rw,exec,mode=1777',
    '--cap-drop', 'ALL',
    '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER',
    '--cap-add', 'SETGID', '--cap-add', 'SETUID',
    '--security-opt', 'no-new-privileges:true', '--restart', 'no',
    '-e', 'DSH_HOME=/data/dsh-home', '-e', 'HOME=/data/dsh-home', '-e', 'TMPDIR=/tmp',
    '-e', 'DSH_TRUSTED_HOST=127.0.0.1,localhost',
    '-v', `${inst.volume}:/data/dsh-home`,
    '--memory', inst.memory, '--cpus', inst.cpus,
    '--health-cmd', 'node /usr/local/bin/dsh-sandbox-health.mjs',
    '--health-interval', '3s', '--health-timeout', '3s',
    '--health-retries', '60', '--health-start-period', '5s',
    IMAGE]
}

async function createInstance(user, { role = 'user', memory = '1g', cpus = '1' } = {}) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(user)) throw new Error('invalid user name')
  const t0 = Date.now()
  // Phase 1 (serialized): reserve port + secret. Destroyed instances keep
  // their port and secret for life — rebuild returns to the same authority.
  const inst = await serialize(() => {
    const existing = state.instances[user]
    if (existing && existing.state !== 'destroyed') {
      throw new Error(`instance ${user} already exists (${existing.state}); use rebuild`)
    }
    const i = {
      user, role,
      port: existing ? existing.port : allocatePort(state),
      secret: existing ? existing.secret : newSecret(),
      volume: vname(user), container: cname(user),
      memory, cpus, state: 'creating',
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    }
    state.instances[user] = i
    saveState(STATE_FILE, state)
    return i
  })
  // Phase 2 (parallel): docker work.
  await ensureNetwork()
  await docker(['volume', 'create', inst.volume])
  await prewriteCredentials(user, inst.secret)
  try { await docker(['rm', '-f', inst.container]) } catch {}
  await docker(createArgs(user, inst))
  const tStart = Date.now()
  await docker(['start', inst.container])
  await waitHealthy(inst.container)
  // Phase 3 (serialized): mark running, persist, sync the FULL edge config
  // from current state (last sync wins and always reflects every instance).
  await serialize(async () => {
    inst.state = 'running'
    inst.bootMs = Date.now() - tStart
    inst.provisionMs = Date.now() - t0
    saveState(STATE_FILE, state)
    await caddy.sync(state)
  })
  console.log(`created ${user} port=${inst.port} boot=${inst.bootMs}ms provision=${inst.provisionMs}ms`)
  return redact(inst)
}

async function stopInstance(user) {
  const inst = mustGet(user)
  await docker(['stop', inst.container])
  await serialize(() => {
    inst.state = 'stopped'
    saveState(STATE_FILE, state)
  })
  return redact(inst)
}

async function startInstance(user) {
  const inst = mustGet(user)
  if (inst.state === 'destroyed') throw new Error('destroyed; use rebuild')
  const tStart = Date.now()
  await docker(['start', inst.container])
  await waitHealthy(inst.container)
  await serialize(async () => {
    inst.state = 'running'
    inst.bootMs = Date.now() - tStart
    saveState(STATE_FILE, state)
    await caddy.sync(state)
  })
  return redact(inst)
}

async function destroyInstance(user) {
  const inst = mustGet(user)
  try { await docker(['rm', '-f', inst.container]) } catch {}
  await serialize(async () => {
    inst.state = 'destroyed'
    inst.destroyedAt = new Date().toISOString()
    saveState(STATE_FILE, state)
    await caddy.sync(state)
  })
  // Port, secret and volume are RETAINED (full tombstone/purge flow is #27).
  return redact(inst)
}

async function rebuildInstance(user) {
  const inst = mustGet(user)
  const port = inst.port
  try { await docker(['rm', '-f', inst.container]) } catch {}
  await docker(['volume', 'create', inst.volume]) // idempotent
  await prewriteCredentials(user, inst.secret)   // SAME secret → old cookies stay valid
  await docker(createArgs(user, inst))
  const tStart = Date.now()
  await docker(['start', inst.container])
  await waitHealthy(inst.container)
  await serialize(async () => {
    inst.state = 'running'
    inst.bootMs = Date.now() - tStart
    saveState(STATE_FILE, state)
    await caddy.sync(state)
  })
  if (inst.port !== port) throw new Error('BUG: port changed during rebuild')
  console.log(`rebuilt ${user} port=${inst.port} boot=${inst.bootMs}ms`)
  return redact(inst)
}

async function killInstance(user) {
  const inst = mustGet(user)
  await docker(['kill', inst.container])
  await serialize(() => {
    inst.state = 'killed'
    saveState(STATE_FILE, state)
  })
  return redact(inst)
}

// Prototype-only: destroy + remove volume + forget the row (releases the
// port). Used by measure.mjs for fresh-volume first-boot runs. Production
// purge is the 30-day tombstone flow in #27, NOT this.
async function purgeInstance(user) {
  const inst = state.instances[user]
  if (!inst) { const e = new Error(`no instance ${user}`); e.status = 404; throw e }
  try { await docker(['rm', '-f', inst.container]) } catch {}
  try { await docker(['volume', 'rm', inst.volume]) } catch {}
  await serialize(async () => {
    delete state.instances[user]
    saveState(STATE_FILE, state)
    await caddy.sync(state)
  })
  return { user, purged: true }
}

function issueTicket(user) {
  const inst = state.instances[user]
  if (!inst || inst.state !== 'running') throw new Error(`instance ${user} not running`)
  const id = crypto.randomBytes(16).toString('base64url')
  tickets.set(id, { user, used: false, issuedAt: Date.now() })
  return { ticket: id }
}

function exchangeTicket(id) {
  const t = tickets.get(id)
  if (!t) { const e = new Error('unknown ticket'); e.status = 404; throw e }
  if (t.used) { const e = new Error('ticket already exchanged'); e.status = 409; throw e }
  const inst = state.instances[t.user]
  if (!inst || inst.state !== 'running') { const e = new Error('instance not running'); e.status = 409; throw e }
  t.used = true
  t.exchangedAt = Date.now()
  const authority = `127.0.0.1:${inst.port}`
  const cookie = signCookie(inst.secret, authority)
  appendLedger(LEDGER_FILE, {
    ts: new Date().toISOString(),
    exchangeId: crypto.randomBytes(8).toString('hex'),
    user: t.user, ticketId: id, authority,
    cookieName: cookie.name, issuedAt: cookie.issuedAt, expiresAt: cookie.expiresAt,
  })
  // location carries NO query token; the cookie rides Set-Cookie only.
  return { location: `http://${authority}/`, setCookie: cookie.setCookie, cookieName: cookie.name, user: t.user }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (url.pathname === '/health') return send(200, { ok: true })
  if (req.headers['x-provisioner-token'] !== TOKEN) return send(401, { error: 'bad token' })
  let body = {}
  if (req.method === 'POST') {
    const chunks = []
    for await (const c of req) chunks.push(c)
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
    catch { return send(400, { error: 'bad json' }) }
  }
  try {
    const p = url.pathname
    if (req.method === 'GET' && p === '/instances') {
      return send(200, { instances: Object.fromEntries(Object.entries(state.instances).map(([k, v]) => [k, redact(v)])) })
    }
    if (req.method === 'GET' && p === '/consistency') return send(200, await caddy.consistency(state))
    if (req.method === 'GET' && p === '/caddy-config') return send(200, await caddy.getConfig())
    if (req.method === 'POST' && p === '/replay') { await caddy.replay(state); return send(200, { ok: true }) }
    if (req.method === 'POST' && p === '/tickets') return send(200, issueTicket(body.user))
    if (req.method === 'POST' && p === '/exchange') return send(200, exchangeTicket(body.ticket))
    if (req.method === 'POST' && p === '/instances') return send(200, await createInstance(body.user, body))
    const m = p.match(/^\/instances\/([a-z0-9-]+)\/(start|stop|destroy|rebuild|kill|purge)$/)
    if (req.method === 'POST' && m) {
      const fn = { start: startInstance, stop: stopInstance, destroy: destroyInstance, rebuild: rebuildInstance, kill: killInstance, purge: purgeInstance }[m[2]]
      return send(200, await fn(m[1]))
    }
    return send(404, { error: 'not found' })
  } catch (e) {
    console.error(`[provisioner] ${req.method} ${url.pathname} failed:`, e)
    return send(e.status || 500, { error: String(e.message || e) })
  }
})
server.listen(PORT, '127.0.0.1', () => console.log(`provisioner listening on 127.0.0.1:${PORT}`))
