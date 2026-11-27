import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SANDBOX = resolve(HERE, '..')
const REPO = resolve(SANDBOX, '..', '..')
const PLUGIN_DIR = join(REPO, 'plugins', 'dsh-plugin-admin')

test('the admin plugin is an installable DSH bundle', async () => {
  const pkg = JSON.parse(await readFile(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/dsh-plugin-admin')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'index.js')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./cordis.patch.yml'], './cordis.patch.yml')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')

  const patch = await readFile(join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id:\s*plugin-admin\b/)
  assert.match(patch, /name:\s*['"]?@local\/dsh-plugin-admin['"]?/)

  const index = await readFile(join(PLUGIN_DIR, 'index.js'), 'utf8')
  assert.match(index, /export (async )?function apply\b/)
  assert.match(index, /inject\s*=\s*\[[^\]]*'connection'[^\]]*'pluginManager'/)
})

test('the sandbox image installs the admin plugin from the repo plugins directory', async () => {
  const dockerfile = await readFile(join(SANDBOX, 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /COPY plugins\/dsh-plugin-admin \/opt\/plugins\/dsh-plugin-admin/)
  assert.match(
    dockerfile,
    /dsh plugin --profile web add file:\/opt\/plugins\/dsh-plugin-admin --save-exact/,
  )
})

test('the sandbox build context is the repo root so plugins/ is available', async () => {
  const compose = await readFile(join(SANDBOX, 'compose.yml'), 'utf8')
  assert.match(compose, /context: \.\.\/\.\./)
  assert.match(compose, /dockerfile: deploy\/sandbox\/Dockerfile/)
})

test('the admin plugin exposes a buffered POST toggle route', async () => {
  const index = await readFile(join(PLUGIN_DIR, 'index.js'), 'utf8')
  assert.equal(index.split('ctx.connection.fetch.register').length - 1, 2, 'the plugin registers two routes')
  assert.ok(index.includes('TOGGLE_PATH'), 'the toggle route is registered under TOGGLE_PATH')
  assert.match(index, /methods: \['POST'\]/)
  assert.match(index, /requestBody: 'buffered'/)
  assert.ok(index.includes("from './src/audit.js'"), 'the plugin wires the audit log')

  const api = await readFile(join(PLUGIN_DIR, 'src', 'admin-api.js'), 'utf8')
  assert.ok(api.includes("/toggle"), 'the toggle path is derived from the admin path')
  assert.ok(api.includes('setPluginEnabled'), 'toggles go through the native row operation')
  assert.ok(
    !/setBundleEnabled|installBundle|removeBundle/.test(api),
    'the admin API must never call bundle-level or install operations',
  )

  const audit = await readFile(join(PLUGIN_DIR, 'src', 'audit.js'), 'utf8')
  assert.ok(audit.includes("DEFAULT_PREFIX = 'plugin-admin-audit'"), 'the audit log has a default file prefix')
  assert.ok(audit.includes("DEFAULT_DIR = 'logs'"), 'the default audit directory is DSH_HOME/logs')
  assert.ok(audit.includes('DSH_PLUGIN_ADMIN_AUDIT_LOG'), 'the audit log path is configurable')
})

test('compose forwards the admin token to DSH and to the smoke', async () => {
  const compose = await readFile(join(SANDBOX, 'compose.yml'), 'utf8')
  const occurrences = compose.match(/DSH_PLUGIN_ADMIN_TOKEN: \$\{DSH_PLUGIN_ADMIN_TOKEN:-\}/g) ?? []
  assert.equal(occurrences.length, 2)
})
