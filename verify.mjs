// #36 verification suite: assertions A-J for the five risk items plus
// lifecycle acceptance (scripted create/destroy, failed-instance rebuild).
// Run AFTER start.ps1 (and optionally measure.mjs for the 10-instance deny
// consistency sweep). Writes runtime/verify-report.md; exit 1 on any FAIL.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { docker, inspect, containerState } from './lib/docker.mjs'
import { renderUserServer } from './lib/caddy.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const RUNTIME = path.join(ROOT, 'runtime')
const PROVISIONER = process.env.PROVISIONER_URL || 'http://127.0.0.1:38099'
const GATEWAY = process.env.GATEWAY_URL || 'http://127.0.0.1:38090'
const TOKEN = fs.readFileSync(path.join(RUNTIME, 'provisioner.token'), 'utf8').trim()
const IMAGE = process.env.DSH_IMAGE || 'dsh-sandbox:0.2.2-rc.5'
const state = JSON.parse(fs.readFileSync(path.join(RUNTIME, 'state.json'), 'utf8'))
const cname = (u) => `dsh-life-${u}`
const vname = (u) => `dsh-life-${u}-home`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
const findings = []
function record(id, name, ok, detail = '') {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  — ' + detail : ''}`)
}
function finding(text) { findings.push(text); console.log('FINDING  ' + text) }

async function api(pathname, body) {
  const res = await fetch(PROVISIONER + pathname, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-provisioner-token': TOKEN },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || String(res.status)), { status: res.status })
  return data
}
async function getCookie(user) {
  const { ticket } = await api('/tickets', { user })
  const ex = await api('/exchange', { ticket })
  return { ticket, ex, cookie: ex.setCookie.split(';')[0] }
}
async function req(port, pathname, { cookie, method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method, redirect: 'manual',
    headers: { ...(cookie ? { cookie } : {}), ...headers }, body,
  })
  return { status: res.status, text: await res.text().catch(() => '') }
}
function wsUpgrade(port, cookie) {
  return new Promise((resolve) => {
    const r = http.request({
      host: '127.0.0.1', port, path: '/api/remote.mux',
      headers: {
        connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-key': crypto.randomBytes(16).toString('base64'),
        'sec-websocket-version': '13',
        origin: `http://127.0.0.1:${port}`,
        ...(cookie ? { cookie } : {}),
      },
    })
    r.on('upgrade', (res) => { resolve(res.statusCode); r.destroy() })
    r.on('response', (res) => { resolve(res.statusCode); r.destroy() })
    r.on('error', () => resolve(0))
    r.end()
  })
}
const exec = (container, cmd, user) =>
  docker(['exec', ...(user ? ['--user', user] : []), container, 'bash', '-c', cmd])
function canon(v) {
  if (Array.isArray(v)) return v.map(canon)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) out[k] = k === 'status_code' ? Number(v[k]) : canon(v[k])
    return out
  }
  return v
}
const ledgerCount = () => {
  try { return fs.readFileSync(path.join(RUNTIME, 'exchange-ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length }
  catch { return 0 }
}
const readFileIf = (p) => { try { return fs.readFileSync(p, 'utf8') } catch { return '' } }

// ---- A: credential pre-write, 0600, uid 1000, secret reused, no log scraping
for (const u of ['alice', 'bob']) {
  const st = (await exec(cname(u), 'stat -c "%a %u %g" /data/dsh-home/.credentials.yaml')).trim()
  const fileSecret = /secret: (\S+)/.exec(await exec(cname(u), 'cat /data/dsh-home/.credentials.yaml'))?.[1]
  record('A', `${u}: credentials 0600/1000/1000, DSH reused pre-written secret`,
    st === '600 1000 1000' && fileSecret === state.instances[u].secret, `stat=${st}`)
}
record('A', 'no launch-token scraping chain (runtime/tokens absent)', !fs.existsSync(path.join(RUNTIME, 'tokens')))

// ---- B: gateway handoff without URL token; one-time exchange; log hygiene
const login = await fetch(GATEWAY + '/login', {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: 'user=alice&password=alice-password',
})
const sid = (login.headers.get('set-cookie') || '').split(';')[0]
const launch = await fetch(GATEWAY + '/launch', { redirect: 'manual', headers: { cookie: sid } })
const loc = launch.headers.get('location') || ''
const setCookies = launch.headers.getSetCookie ? launch.headers.getSetCookie() : [launch.headers.get('set-cookie') || '']
const dshSetCookie = setCookies.find((c) => c.startsWith('dsh-auth-')) || ''
const aliceCookie = dshSetCookie.split(';')[0]
record('B', 'gateway 302: no query token, dsh-auth cookie via Set-Cookie',
  launch.status === 302 && !loc.includes('?') && !!dshSetCookie, `location=${loc}`)

const ledgerBefore = ledgerCount()
const { ticket, cookie: freshCookie } = await getCookie('alice')
let reuseStatus = 0
try { await api('/exchange', { ticket }) } catch (e) { reuseStatus = e.status || 0 }
record('B', 'one-time ticket: second exchange rejected 409', reuseStatus === 409, `status=${reuseStatus}`)
record('B', 'exchange accounted in ledger (+1 row)', ledgerCount() === ledgerBefore + 1)

const logs = [
  await docker(['logs', '--tail', '3000', 'dsh-life-edge']),
  readFileIf(path.join(RUNTIME, 'gateway.log')), readFileIf(path.join(RUNTIME, 'gateway.err.log')),
  readFileIf(path.join(RUNTIME, 'provisioner.log')), readFileIf(path.join(RUNTIME, 'provisioner.err.log')),
].join('\n')
const secretsInPlay = [ticket, state.instances.alice.secret,
  freshCookie.split('=').slice(1).join('='), aliceCookie.split('=').slice(1).join('=')]
const leaked = secretsInPlay.filter((s) => s && logs.includes(s))
record('B', 'no ticket/secret/cookie value in edge, gateway or provisioner logs', leaked.length === 0)

// ---- C: cross-user cookie rejected (authority-bound cookie name + HMAC)
const bob = await getCookie('bob')
const c1 = await req(state.instances.bob.port, '/', { cookie: aliceCookie })
const c2 = await req(state.instances.alice.port, '/', { cookie: bob.cookie })
record('C', 'cross-user cookie rejected 401 both directions', c1.status === 401 && c2.status === 401,
  `alice→bob=${c1.status} bob→alice=${c2.status}`)

// ---- D: deny consistency on EVERY running port, admins included (#26 D2)
const { instances } = await api('/instances')
const running = Object.values(instances).filter((i) => i.state === 'running')
const denyDetail = []
let denyOk = true
for (const inst of running) {
  const { cookie } = await getCookie(inst.user)
  const a = await req(inst.port, '/api/pluginManager/listPlugins', { cookie, method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  const b = await req(inst.port, '/api/admin/plugins', { cookie })
  const c = await req(inst.port, '/plugins/events', { cookie })
  if (!(a.status === 403 && b.status === 403 && c.status === 403)) denyOk = false
  denyDetail.push(`${inst.user}:${a.status}/${b.status}/${c.status}`)
}
record('D', `deny 403 on all ${running.length} running ports (no admin exemption)`, denyOk, denyDetail.join(' '))

const cfg = await api('/caddy-config')
const servers = Object.values(cfg.apps?.http?.servers ?? {})
const expectedDeny = JSON.stringify(canon(renderUserServer('x', 0, 'x:3080').routes[0].handle[0].routes[0]))
const denyRoutes = servers.map((s) => JSON.stringify(canon(s.routes[0].handle[0].routes[0])))
record('D', 'deny route template identical across all edge servers',
  denyRoutes.length > 0 && denyRoutes.every((d) => d === expectedDeny), `${denyRoutes.length} servers`)
const cons = await api('/consistency')
record('D', 'edge live config consistent with provisioner state', cons.ok === true, JSON.stringify(cons))
const rootA = await req(state.instances.alice.port, '/', { cookie: aliceCookie })
const wsA = await wsUpgrade(state.instances.alice.port, aliceCookie)
record('D', 'alice: / 200 and WebSocket 101 with forged-by-provisioner cookie', rootA.status === 200 && wsA === 101,
  `root=${rootA.status} ws=${wsA}`)

// ---- E: DSH ports never published
let pubOk = true
const published = []
for (const inst of Object.values(instances)) {
  if (inst.state === 'destroyed') continue
  const i = await inspect(inst.container)
  const pb = i.HostConfig?.PortBindings
  // EXPOSE 3080 in the image shows up as {"3080/tcp": null} — null = NOT published.
  const ports = Object.entries(i.NetworkSettings?.Ports ?? {}).filter(([, v]) => v != null)
  if ((pb && Object.keys(pb).length) || ports.length) { pubOk = false; published.push(inst.user) }
}
record('E', 'no DSH port published on any user container', pubOk, published.join(','))

// ---- F: mount topology is the isolation boundary
let mountOk = true
for (const u of ['alice', 'bob']) {
  const i = await inspect(cname(u))
  const vols = (i.Mounts || []).filter((m) => m.Type === 'volume')
  if (!(vols.length === 1 && vols[0].Name === vname(u) && vols[0].Destination === '/data/dsh-home')) mountOk = false
}
const edge = await inspect('dsh-life-edge')
if ((edge.Mounts || []).some((m) => m.Destination === '/data/dsh-home')) mountOk = false
const lsData = (await exec('dsh-life-alice', 'ls /data', '1000:1000')).trim()
record('F', 'mount audit: one own volume per user, edge holds no DSH_HOME', mountOk && lsData === 'dsh-home', `alice /data = ${lsData}`)
const probe = (await docker(['run', '--rm', '--name', 'dsh-life-isolation-probe', '--network', 'none',
  '--user', '1000:1000', '--entrypoint', 'bash',
  '-v', `${vname('alice')}:/a:ro`, '-v', `${vname('bob')}:/b:ro`, IMAGE,
  '-c', 'cat /b/.credentials.yaml >/dev/null 2>&1 && echo READ_OK || echo READ_DENIED'])).trim()
finding(`misconfigured shared-mount probe (uid 1000 reading bob's 0600 credentials): ${probe}. The image runs EVERY DSH as uid 1000, so uid/gid alone is not isolation — the mount topology is. Production CI must assert per-user mounts; diversifying uids is a #27 hardening option.`)

// ---- G: lifetime-stable port allocator (alice+bob stopped to keep footprint small)
await api('/instances/bob/stop', {})
await api('/instances/alice/stop', {})
const t1 = await api('/instances', { user: 't1', memory: '1g', cpus: '1' })
const P = t1.port
await api('/instances/t1/destroy', {})
const t2 = await api('/instances', { user: 't2', memory: '1g', cpus: '1' })
record('G', 'destroyed instance keeps its port reserved', t2.port !== P, `t1=${P} t2=${t2.port}`)
const t1r = await api('/instances/t1/rebuild', {})
record('G', 'rebuild returns to the SAME port (authority stable)', t1r.port === P && t1r.state === 'running', `port=${t1r.port}`)
await api('/instances/t1/purge', {})
await api('/instances/t2/purge', {})
await api('/instances/bob/start', {})
await api('/instances/alice/start', {})

// ---- H: edge restart loses dynamic routes; replay restores them
await docker(['restart', 'dsh-life-edge'])
let consH = null
for (let i = 0; i < 30; i++) {
  try { consH = await api('/consistency'); break } catch { await sleep(1000) }
}
record('H', 'edge restart drops dynamic routes (consistency fails)', !!consH && consH.ok === false && (consH.missing || []).length > 0,
  JSON.stringify(consH))
await api('/replay', {})
const consH2 = await api('/consistency')
const rootH = await req(state.instances.alice.port, '/', { cookie: aliceCookie })
record('H', 'replay restores config; existing cookie still works', consH2.ok === true && rootH.status === 200,
  `consistency=${consH2.ok} root=${rootH.status}`)

// ---- I: stop/start retains data and login
const marker = 'retained-' + Date.now()
await exec('dsh-life-alice', `echo ${marker} > /data/dsh-home/retention-marker.txt`, '1000:1000')
await api('/instances/alice/stop', {})
await api('/instances/alice/start', {})
const back = (await exec('dsh-life-alice', 'cat /data/dsh-home/retention-marker.txt', '1000:1000')).trim()
const rootI = await req(state.instances.alice.port, '/', { cookie: aliceCookie })
record('I', 'stop/start retains DSH_HOME data; cookie survives', back === marker && rootI.status === 200)

// ---- J: killed instance rebuilds with data, port and cookie intact
const markerB = 'bob-' + Date.now()
await exec('dsh-life-bob', `echo ${markerB} > /data/dsh-home/retention-marker.txt`, '1000:1000')
await api('/instances/bob/kill', {})
for (let i = 0; i < 20; i++) {
  if ((await containerState('dsh-life-bob')) === 'exited') break
  await sleep(500)
}
const bobR = await api('/instances/bob/rebuild', {})
const backB = (await exec('dsh-life-bob', 'cat /data/dsh-home/retention-marker.txt', '1000:1000')).trim()
const rootJ = await req(state.instances.bob.port, '/', { cookie: bob.cookie })
record('J', 'fault rebuild: same port, data retained, old cookie valid',
  bobR.port === state.instances.bob.port && backB === markerB && rootJ.status === 200,
  `port=${bobR.port} root=${rootJ.status}`)

// ---- report
const fails = results.filter((r) => !r.ok)
const md = [
  `# #36 verify report — ${new Date().toISOString()}`,
  ``,
  ...results.map((r) => `- ${r.ok ? 'PASS' : 'FAIL'} [${r.id}] ${r.name}${r.detail ? ' — ' + r.detail : ''}`),
  ``,
  `## Findings`,
  ...findings.map((f) => `- ${f}`),
  ``,
  `**${results.length - fails.length}/${results.length} PASS**`,
].join('\n')
fs.writeFileSync(path.join(RUNTIME, 'verify-report.md'), md + '\n')
console.log(`\n${results.length - fails.length}/${results.length} PASS — runtime/verify-report.md`)
process.exit(fails.length ? 1 : 0)
