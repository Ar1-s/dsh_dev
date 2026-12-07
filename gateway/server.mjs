// #36 prototype gateway: platform login + one-time exchange handoff.
// Holds NO DSH secrets and NO launch tokens. /launch asks the provisioner to
// exchange a one-time ticket for a signed browser-session cookie, then 302s
// to the user's authority with Set-Cookie. Nothing secret ever enters a URL.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOST = '127.0.0.1'
const PORT = Number(process.env.PROTO_PORT ?? 38090)
const PROVISIONER = process.env.PROVISIONER_URL || 'http://127.0.0.1:38099'
const PROVISIONER_TOKEN = fs.readFileSync(path.join(ROOT, 'runtime', 'provisioner.token'), 'utf8').trim()
const COOKIE = 'proto_sid'
const SESSION_TTL_MS = 8 * 60 * 60 * 1000
const MAX_BODY = 8 * 1024

// Prototype-only users. Production replaces this with the Postgres user store.
const USERS = {
  alice: { password: 'alice-password', display: 'Alice', role: '管理员' },
  bob: { password: 'bob-password', display: 'Bob', role: '普通用户' },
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
  <h1>DSH 每用户运行时原型</h1>
  <p class="muted">平台登录 → 一次性 exchange → 每用户端口 + 会话 cookie</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
  <form method="post" action="/login">
    <label>用户名<input name="user" autocomplete="username" required></label>
    <label>密码<input name="password" type="password" autocomplete="current-password" required></label>
    <button type="submit">登录</button>
  </form>
  <p class="muted small">原型账号：<code>alice / alice-password</code>（管理员）、<code>bob / bob-password</code>（普通用户）</p>
</main>`)
}

async function homePage(user) {
  const u = USERS[user]
  let port = '?'
  let state = 'unknown'
  try {
    const { instances } = await prov('/instances')
    port = instances[user]?.port ?? '?'
    state = instances[user]?.state ?? 'missing'
  } catch {}
  return layout('主页', `<main class="card">
  <h1>你好，${escapeHtml(u.display)}</h1>
  <p>角色：<code>${escapeHtml(u.role)}</code> · 实例状态：<code>${escapeHtml(state)}</code> · 端口：<code>${port}</code></p>
  <a class="button" href="/launch">进入我的 DSH</a>
  <p class="muted small">launch 会向 provisioner 换一张一次性票，签出会话 cookie 后 302 到你的端口；URL 里没有任何 token。</p>
  <form method="post" action="/logout"><button type="submit">退出登录</button></form>
</main>`)
}

async function prov(pathname, body) {
  const res = await fetch(PROVISIONER + pathname, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-provisioner-token': PROVISIONER_TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || `provisioner ${res.status}`), { status: res.status })
  return data
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}

function sessionUser(req) {
  const sid = parseCookies(req.headers.cookie)[COOKIE]
  const s = sid && sessions.get(sid)
  if (!s || s.expires < Date.now()) return null
  return s.user
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`)
  const html = (code, body) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' }); res.end(body) }
  try {
    if (url.pathname === '/health') {
      let provisioner = 'down'
      try { await prov('/health'); provisioner = 'up' } catch {}
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true, provisioner }))
    }
    if (url.pathname === '/' && req.method === 'GET') {
      const user = sessionUser(req)
      return html(200, user ? await homePage(user) : loginPage())
    }
    if (url.pathname === '/login' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req))
      const user = form.get('user')
      const u = USERS[user]
      if (!u || form.get('password') !== u.password) return html(401, loginPage('用户名或密码错误'))
      const sid = crypto.randomBytes(24).toString('base64url')
      sessions.set(sid, { user, expires: Date.now() + SESSION_TTL_MS })
      res.writeHead(302, {
        location: '/',
        'set-cookie': `${COOKIE}=${sid}; Max-Age=${SESSION_TTL_MS / 1000}; Path=/; HttpOnly; SameSite=Strict`,
      })
      return res.end()
    }
    if (url.pathname === '/launch' && req.method === 'GET') {
      const user = sessionUser(req)
      if (!user) { res.writeHead(302, { location: '/' }); return res.end() }
      // One-time ticket → signed cookie. The gateway never sees the secret;
      // it only forwards the Set-Cookie the provisioner produced.
      const { ticket } = await prov('/tickets', { user })
      const ex = await prov('/exchange', { ticket })
      res.writeHead(302, {
        location: ex.location,
        'set-cookie': [
          ex.setCookie,
          `${COOKIE}=${parseCookies(req.headers.cookie)[COOKIE]}; Max-Age=${SESSION_TTL_MS / 1000}; Path=/; HttpOnly; SameSite=Strict`,
        ],
      })
      return res.end()
    }
    if (url.pathname === '/logout' && req.method === 'POST') {
      const sid = parseCookies(req.headers.cookie)[COOKIE]
      if (sid) sessions.delete(sid)
      res.writeHead(302, { location: '/', 'set-cookie': `${COOKIE}=; Max-Age=0; Path=/` })
      return res.end()
    }
    return html(404, layout('404', '<main class="card"><h1>404</h1></main>'))
  } catch (e) {
    // Never log request bodies, tickets or cookies.
    return html(503, layout('服务不可用', `<main class="card"><h1>暂时无法进入</h1><p class="error">${escapeHtml(e.message)}</p><p class="muted small">请确认 provisioner 与实例都在运行。</p><a class="button" href="/">返回</a></main>`))
  }
})
server.listen(PORT, HOST, () => console.log(`gateway listening on http://${HOST}:${PORT}`))
