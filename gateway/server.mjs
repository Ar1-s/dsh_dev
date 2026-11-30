import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOST = '127.0.0.1'
const PORT = Number(process.env.PROTO_PORT ?? 38090)
const TOKEN_DIR = path.join(ROOT, 'runtime', 'tokens')
const COOKIE = 'proto_sid'
const SESSION_TTL_MS = 8 * 60 * 60 * 1000
const MAX_BODY = 8 * 1024

// Prototype-only users. Production replaces this with the Postgres user store.
const USERS = {
  alice: { password: 'alice-password', display: 'Alice', role: '管理员', port: 38091 },
  bob: { password: 'bob-password', display: 'Bob', role: '普通用户', port: 38092 },
}

const sessions = new Map()

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]))

function layout(title, body) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f3f4f6; color: #111827; font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; }
  .card { width: min(92vw, 420px); background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 24px; box-shadow: 0 8px 24px rgb(0 0 0 / 0.06); }
  h1 { margin: 0 0 12px; font-size: 22px; }
  label { display: block; margin: 12px 0; font-size: 14px; }
  input { width: 100%; box-sizing: border-box; margin-top: 4px; padding: 9px 10px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; }
  button, .button { display: inline-block; margin-top: 8px; padding: 10px 14px; border: 0; border-radius: 8px; background: #111827; color: #fff; font: inherit; text-decoration: none; cursor: pointer; }
  code { background: #f3f4f6; padding: 2px 5px; border-radius: 4px; }
  .muted { color: #6b7280; }
  .small { font-size: 13px; }
  .error { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 8px 10px; }
</style>
</head>
<body>${body}</body>
</html>`
}

function loginPage(error = '') {
  return layout('登录', `<main class="card">
  <h1>DSH 多用户原型</h1>
  <p class="muted">平台登录 → 每用户端口 → DSH 自己的会话 cookie</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
  <form method="post" action="/login">
    <label>用户名<input name="username" autocomplete="username" required></label>
    <label>密码<input name="password" type="password" autocomplete="current-password" required></label>
    <button type="submit">登录</button>
  </form>
  <p class="muted small">alice / alice-password · bob / bob-password</p>
</main>`)
}

function homePage(session) {
  const user = USERS[session.username]
  return layout('已登录', `<main class="card">
  <h1>${escapeHtml(user.display)}</h1>
  <p>角色：<strong>${escapeHtml(user.role)}</strong>；DSH 端口：<code>${user.port}</code></p>
  <p class="muted">平台会话只负责登录与跳转；DSH 的 <code>dsh-auth-*</code> cookie 由浏览器直接持有。</p>
  <p><a class="button" href="/launch">打开我的 DSH</a></p>
  <p class="small"><a href="/logout">退出平台</a></p>
</main>`)
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'cache-control': 'no-store', ...headers })
  res.end(body)
}

function sendHtml(res, status, body, headers = {}) {
  send(res, status, body, { 'content-type': 'text/html; charset=utf-8', ...headers })
}

function redirect(res, location, headers = {}) {
  send(res, 302, '', { location, ...headers })
}

function parseCookies(req) {
  const out = {}
  for (const part of (req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    out[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim())
  }
  return out
}

function getSession(req) {
  const sid = parseCookies(req)[COOKIE]
  if (!sid) return null
  const session = sessions.get(sid)
  if (!session) return null
  if (session.expiresAt <= Date.now()) {
    sessions.delete(sid)
    return null
  }
  return { sid, ...session }
}

function safeEqual(a, b) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && crypto.timingSafeEqual(left, right)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function handleLogin(req, res) {
  const params = new URLSearchParams(await readBody(req))
  const username = (params.get('username') || '').trim().toLowerCase()
  const password = params.get('password') || ''
  const user = USERS[username]

  if (!user || !safeEqual(password, user.password)) {
    return sendHtml(res, 401, loginPage('用户名或密码不正确'))
  }

  const sid = crypto.randomBytes(32).toString('base64url')
  sessions.set(sid, { username, expiresAt: Date.now() + SESSION_TTL_MS })
  return redirect(res, '/', {
    'set-cookie': `${COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
  })
}

function handleLaunch(req, res) {
  const session = getSession(req)
  if (!session) return redirect(res, '/')

  const tokenPath = path.join(TOKEN_DIR, `${session.username}.token`)
  let token = ''
  try {
    token = fs.readFileSync(tokenPath, 'utf8').trim()
  } catch {
    token = ''
  }

  if (!token) {
    return sendHtml(res, 503, layout('未就绪', `<main class="card">
  <h1>DSH 尚未就绪</h1>
  <p>缺少 <code>runtime/tokens/${escapeHtml(session.username)}.token</code>。</p>
  <p>请先运行 <code>./start.ps1</code>，它会在 DSH 启动后写入这个 token。</p>
</main>`))
  }

  const user = USERS[session.username]
  const location = `http://127.0.0.1:${user.port}/?token=${encodeURIComponent(token)}`
  return redirect(res, location)
}

function handleLogout(req, res) {
  const session = getSession(req)
  if (session) sessions.delete(session.sid)
  send(res, 302, '', {
    location: '/',
    'set-cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  })
}

function handleHealth(req, res) {
  const tokens = {}
  for (const name of Object.keys(USERS)) {
    tokens[name] = fs.existsSync(path.join(TOKEN_DIR, `${name}.token`))
  }
  send(res, 200, JSON.stringify({
    ok: true,
    service: 'dsh-multiuser-proto',
    users: Object.keys(USERS),
    tokens,
  }), { 'content-type': 'application/json; charset=utf-8' })
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`)

  if (req.method === 'GET' && url.pathname === '/') {
    const session = getSession(req)
    return session ? sendHtml(res, 200, homePage(session)) : sendHtml(res, 200, loginPage())
  }
  if (req.method === 'POST' && url.pathname === '/login') return handleLogin(req, res)
  if (req.method === 'GET' && url.pathname === '/launch') return handleLaunch(req, res)
  if (req.method === 'GET' && url.pathname === '/logout') return handleLogout(req, res)
  if (req.method === 'GET' && url.pathname === '/health') return handleHealth(req, res)
  if (req.method === 'GET' && url.pathname === '/favicon.ico') {
    res.writeHead(204)
    return res.end()
  }
  return send(res, 404, 'not found', { 'content-type': 'text/plain; charset=utf-8' })
}

fs.mkdirSync(TOKEN_DIR, { recursive: true })

const server = http.createServer((req, res) => {
  Promise.resolve(route(req, res)).catch((error) => {
    console.error(error)
    if (!res.headersSent) send(res, 500, 'internal error', { 'content-type': 'text/plain; charset=utf-8' })
  })
})

server.listen(PORT, HOST, () => {
  console.log(`gateway: http://${HOST}:${PORT}/`)
  console.log(`users: ${Object.keys(USERS).join(', ')}`)
})
