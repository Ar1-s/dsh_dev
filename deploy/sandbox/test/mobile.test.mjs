import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SANDBOX = resolve(HERE, '..')
const MOBILE = join(SANDBOX, 'mobile')

async function read(path) {
  return readFile(path, 'utf8')
}

test('the PWA manifest is installable and starts at the login page', async () => {
  const manifest = JSON.parse(await read(join(MOBILE, 'manifest.webmanifest')))

  assert.equal(manifest.start_url, '/login/')
  assert.equal(manifest.scope, '/')
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.id, '/login/')
  assert.ok(manifest.name)
  assert.ok(manifest.short_name)
  assert.equal(manifest.theme_color, '#0f1115')
  assert.equal(manifest.background_color, '#0f1115')

  const sizes = new Set(manifest.icons.map((icon) => icon.sizes))
  assert.ok(sizes.has('192x192'))
  assert.ok(sizes.has('512x512'))
  assert.ok(manifest.icons.some((icon) => icon.purpose === 'maskable'))
})

test('the service worker caches only public install assets', async () => {
  const sw = await read(join(MOBILE, 'sw.js'))

  assert.match(sw, /const CACHE_NAME = 'dsh-pwa-static-v1'/)
  assert.match(sw, /url\.pathname === '\/'/)
  assert.match(sw, /url\.pathname\.startsWith\('\/api\/'\)/)
  assert.match(sw, /url\.searchParams\.has\('token'\)/)
  assert.doesNotMatch(sw, /STATIC_ASSETS[\s\S]*?\/\?/)
})

test('Caddy terminates TLS, keeps the Host, and marks cookies Secure', async () => {
  const caddy = await read(join(MOBILE, 'Caddyfile'))

  assert.match(caddy, /default_sni \{\$DSH_HOST\}/)
  assert.match(caddy, /tls internal/)
  assert.match(caddy, /reverse_proxy dsh:3080/)
  assert.match(caddy, /header >Set-Cookie "\(\.[^"]*\)" "\$1; Secure;"/)
  assert.doesNotMatch(caddy, /header_up Host/)
  assert.match(caddy, /redir @needsLogin \/login\/ 302/)
})

test('the mobile compose project binds one LAN address and stays isolated', async () => {
  const compose = await read(join(SANDBOX, 'compose.mobile.yml'))

  assert.match(compose, /^name: dsh-sandbox-mobile$/m)
  assert.match(compose, /container_name: dsh-sandbox-caddy/)
  assert.match(compose, /\$\{DSH_LAN_IP:\?DSH_LAN_IP is required\}:8443:8443/)
  assert.doesNotMatch(compose, /0\.0\.0\.0:/)
  assert.match(compose, /external: true/)
  assert.match(compose, /name: dsh-sandbox-net/)
  assert.match(compose, /read_only: true/)
  assert.match(compose, /no-new-privileges:true/)
})

test('the login page never persists the token in browser storage', async () => {
  const login = await read(join(MOBILE, 'login', 'index.html'))

  assert.match(login, /type="password"/)
  assert.doesNotMatch(login, /localStorage|sessionStorage/)
  assert.match(login, /credentials: 'same-origin'/)
  assert.match(login, /redirect: 'manual'/)
  assert.match(login, /sessionIsValid/)
  assert.match(login, /location\.replace\('\/'\)/)
})