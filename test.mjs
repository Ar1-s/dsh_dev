import http from 'node:http'
import crypto from 'node:crypto'

const PLATFORM = 'http://127.0.0.1:38090'
const PORTS = { alice: 38091, bob: 38092 }
const failures = []
const notes = []

function record(name, ok, detail = '') {
  if (!ok) failures.push({ name, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

function setCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie()
  const one = res.headers.get('set-cookie')
  return one ? [one] : []
}

function cookieHeader(res) {
  return setCookies(res)
    .map((value) => value.split(';')[0])
    .filter((value) => value.includes('='))
    .join('; ')
}

async function login(username, password) {
  const res = await fetch(`${PLATFORM}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password }),
    redirect: 'manual',
  })
  return { status: res.status, cookie: cookieHeader(res) }
}

async function launch(cookie) {
  const res = await fetch(`${PLATFORM}/launch`, {
    headers: { cookie },
    redirect: 'manual',
  })
  return { status: res.status, location: res.headers.get('location') }
}

async function exchange(location) {
  const res = await fetch(location, { redirect: 'manual' })
  const dshCookie = setCookies(res)
    .map((value) => value.split(';')[0])
    .find((value) => value.startsWith('dsh-auth-')) ?? ''
  return {
    status: res.status,
    location: res.headers.get('location'),
    cookie: dshCookie,
    type: res.headers.get('content-type') ?? '',
  }
}

async function getRoot(port, cookie) {
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    headers: cookie ? { cookie } : {},
    redirect: 'manual',
  })
  return {
    status: res.status,
    type: res.headers.get('content-type') ?? '',
    text: await res.text(),
  }
}

function websocketUpgrade(port, cookie) {
  return new Promise((resolve) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/remote.mux',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        Origin: `http://127.0.0.1:${port}`,
        ...(cookie ? { Cookie: cookie } : {}),
      },
    })
    const timer = setTimeout(() => {
      request.destroy()
      resolve({ status: 0, detail: 'timeout' })
    }, 8000)
    request.on('upgrade', (res, socket) => {
      clearTimeout(timer)
      socket.destroy()
      resolve({ status: res.statusCode, detail: 'upgrade' })
    })
    request.on('response', (res) => {
      clearTimeout(timer)
      res.resume()
      resolve({ status: res.statusCode, detail: 'no-upgrade' })
    })
    request.on('error', (error) => {
      clearTimeout(timer)
      resolve({ status: 0, detail: error.message })
    })
    request.end()
  })
}

async function manifest(port) {
  const res = await fetch(`http://127.0.0.1:${port}/manifest.webmanifest`, { redirect: 'manual' })
  const body = await res.text()
  return { status: res.status, type: res.headers.get('content-type') ?? '', body: body.slice(0, 80) }
}

async function waitForPlatform() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${PLATFORM}/health`, { redirect: 'manual' })
      if (res.status === 200) return true
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

if (!(await waitForPlatform())) {
  console.error('platform is not reachable at ' + PLATFORM)
  process.exit(2)
}

const aliceLogin = await login('alice', 'alice-password')
record('alice platform login', aliceLogin.status === 302 && aliceLogin.cookie.includes('proto_sid='),
  `status=${aliceLogin.status}`)

const aliceLaunch = aliceLogin.cookie
  ? await launch(aliceLogin.cookie)
  : { status: 0, location: null }
record('alice launch redirects to port 38091',
  aliceLaunch.status === 302 && (aliceLaunch.location ?? '').startsWith('http://127.0.0.1:38091/?token='),
  `status=${aliceLaunch.status} location=${aliceLaunch.location ?? 'none'}`)

const aliceExchange = aliceLaunch.location
  ? await exchange(aliceLaunch.location)
  : { status: 0, cookie: '', location: null, type: '' }
record('alice token exchange issues dsh-auth cookie',
  aliceExchange.cookie.startsWith('dsh-auth-'),
  `status=${aliceExchange.status} cookie=${aliceExchange.cookie ? 'present' : 'missing'} type=${aliceExchange.type}`)

const aliceRoot = await getRoot(PORTS.alice, aliceExchange.cookie)
record('alice root is 200', aliceRoot.status === 200, `status=${aliceRoot.status}`)
record('alice index links a manifest',
  /<link[^>]*rel=["']manifest["']/i.test(aliceRoot.text), '')

const assetPath = (aliceRoot.text.match(/src="\.\/(assets\/[^"]+)"/) ?? [])[1]
if (assetPath) {
  const asset = await fetch(`http://127.0.0.1:${PORTS.alice}/${assetPath}`, { redirect: 'manual' })
  record('alice static asset is 200', asset.status === 200, `path=${assetPath} status=${asset.status}`)
} else {
  record('alice static asset path found', false, 'no assets/ script in index')
}

const bobLogin = await login('bob', 'bob-password')
record('bob platform login', bobLogin.status === 302 && bobLogin.cookie.includes('proto_sid='),
  `status=${bobLogin.status}`)

const bobLaunch = bobLogin.cookie
  ? await launch(bobLogin.cookie)
  : { status: 0, location: null }
record('bob launch redirects to port 38092',
  bobLaunch.status === 302 && (bobLaunch.location ?? '').startsWith('http://127.0.0.1:38092/?token='),
  `status=${bobLaunch.status} location=${bobLaunch.location ?? 'none'}`)

const bobExchange = bobLaunch.location
  ? await exchange(bobLaunch.location)
  : { status: 0, cookie: '', location: null, type: '' }
record('bob token exchange issues dsh-auth cookie',
  bobExchange.cookie.startsWith('dsh-auth-'),
  `status=${bobExchange.status} cookie=${bobExchange.cookie ? 'present' : 'missing'} type=${bobExchange.type}`)

const bobRoot = await getRoot(PORTS.bob, bobExchange.cookie)
record('bob root is 200', bobRoot.status === 200, `status=${bobRoot.status}`)

const aliceOnBob = await getRoot(PORTS.bob, aliceExchange.cookie)
record('alice cookie is rejected on bob authority', aliceOnBob.status === 401,
  `status=${aliceOnBob.status}`)

const bobOnAlice = await getRoot(PORTS.alice, bobExchange.cookie)
record('bob cookie is rejected on alice authority', bobOnAlice.status === 401,
  `status=${bobOnAlice.status}`)

const aliceWs = await websocketUpgrade(PORTS.alice, aliceExchange.cookie)
record('alice websocket upgrade is 101', aliceWs.status === 101, `${aliceWs.detail} status=${aliceWs.status}`)

const bobWs = await websocketUpgrade(PORTS.bob, bobExchange.cookie)
record('bob websocket upgrade is 101', bobWs.status === 101, `${bobWs.detail} status=${bobWs.status}`)

const aliceManifest = await manifest(PORTS.alice)
record('alice manifest is served with manifest content type',
  aliceManifest.status === 200 && aliceManifest.type.includes('application/manifest+json'),
  `status=${aliceManifest.status} type=${aliceManifest.type}`)

if (aliceLaunch.location) {
  const reuse = await exchange(aliceLaunch.location)
  notes.push({
    tokenReuse: {
      status: reuse.status,
      issuedCookie: reuse.cookie.startsWith('dsh-auth-'),
      meaning: reuse.cookie.startsWith('dsh-auth-')
        ? 'token is reusable during this DSH lifetime'
        : 'token appears one-time or already consumed',
    },
  })
}

console.log('\nRESULT')
console.log(JSON.stringify({ ok: failures.length === 0, failures, notes }, null, 2))
process.exit(failures.length === 0 ? 0 : 1)
