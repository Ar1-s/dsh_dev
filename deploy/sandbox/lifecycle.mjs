#!/usr/bin/env node
/**
 * T4 seed lifecycle check for the local sandbox (docs/specs §5.3, §11.3, §12 A).
 *
 * This exercises the real container lifecycle, not a unit seam:
 *   1. clean start: a fresh volume is initialized from the image seed;
 *   2. restart: a row toggled through the native/admin path stays disabled;
 *   3. seed refresh: a "new image" adds a leaf bundle and changes the seed
 *      fingerprint; the entrypoint replaces the profile, keeps the user patch,
 *      keeps the toggled state, and the new bundle shows up automatically;
 *   4. stale patch: an entry pointing at a removed row warns but does not block
 *      startup, the plugin list, or further toggles;
 *   5. token rotation: a recreate with a new token rejects the old token, keeps
 *      the audit trail, and an empty token closes the admin API without
 *      stopping DSH or login.
 *
 * It only uses the admin API's row endpoints. Bundle and install APIs are not
 * involved: the fourth bundle is installed at image build time, exactly like a
 * production image upgrade.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const COMPOSE_FILE = resolve(HERE, 'compose.yml')
const UPGRADE_DOCKERFILE = resolve(HERE, 'Dockerfile.upgrade')
const PORT = process.env.SANDBOX_PORT ?? '38080'
const ORIGIN = `http://127.0.0.1:${PORT}`
const BASE_TAG = process.env.SANDBOX_IMAGE_TAG ?? '0.2.2-rc.5'
const UPGRADE_TAG = `${BASE_TAG}-upgrade`
const CONTAINER = 'dsh-sandbox-dsh'
const PROFILE = '/data/dsh-home/profiles/web'
const INITIAL_TOKEN = randomBytes(24).toString('hex')
let adminToken = INITIAL_TOKEN

const FIXTURES = ['sandbox-ui', 'sandbox-host', 'sandbox-worker']
const EXTRA = 'sandbox-extra'
const entryIdFor = (name) => `include:${name}`
const bundleFor = (name) => `@local/${name}`

let cookie = ''

function log(message) {
  console.log(`[lifecycle] ${message}`)
}

function step(title) {
  console.log(`\n[lifecycle] === ${title} ===`)
}

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*m/g, '')
}

function docker(args, { capture = false, env = process.env } = {}) {
  const result = spawnSync('docker', args, {
    cwd: HERE,
    encoding: 'utf8',
    env,
    stdio: capture ? 'pipe' : 'inherit',
  })
  if (result.error) {
    throw new Error(`docker ${args.join(' ')} could not run: ${result.error.message}`)
  }
  if (result.status !== 0) {
    const detail = capture ? `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().split('\n').slice(-10).join('\n') : ''
    throw new Error(`docker ${args[0]} exited ${result.status}${detail ? `:\n${detail}` : ''}`)
  }
  return capture ? (result.stdout ?? '').trim() : ''
}

function compose(args, { capture = false, tag = BASE_TAG } = {}) {
  return docker(['compose', '-f', COMPOSE_FILE, ...args], {
    capture,
    env: { ...process.env, DSH_PLUGIN_ADMIN_TOKEN: adminToken, SANDBOX_IMAGE_TAG: tag },
  })
}

function composeLogs() {
  return compose(['logs', '--no-color', 'dsh'], { capture: true })
}

function loginUrls(logText) {
  const pattern = /dsh web:\s+(http:\/\/\S+?\?token=\S+)/g
  return [...stripAnsi(logText).matchAll(pattern)].map((match) => match[1])
}

function loginCount() {
  return loginUrls(composeLogs()).length
}

async function loginUrlFromLogs(timeoutMs, minMatches) {
  const deadline = Date.now() + timeoutMs
  let seen = 0
  while (Date.now() < deadline) {
    const urls = loginUrls(composeLogs())
    seen = urls.length
    if (urls.length >= minMatches) {
      return urls.at(-1).replace(/^http:\/\/[^/]+/, ORIGIN)
    }
    await sleep(500)
  }
  throw new Error(`timed out waiting for login URL (saw ${seen}, need ${minMatches})`)
}

async function fetchWithRetry(url, options, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await fetch(url, options)
    } catch (error) {
      lastError = error
      await sleep(500)
    }
  }
  throw new Error(`could not reach ${url}: ${lastError?.message ?? 'unknown error'}`)
}

async function login({ minLogMatches = 1 } = {}) {
  const url = await loginUrlFromLogs(120000, minLogMatches)
  const response = await fetchWithRetry(url, { redirect: 'manual' })
  assert.ok([200, 302, 303].includes(response.status), `login page returned ${response.status}`)
  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  const cookies = setCookies.map((value) => value.split(';')[0].trim()).filter(Boolean)
  assert.ok(cookies.length > 0, 'login response did not set an auth cookie')
  cookie = cookies.join('; ')
  log(`logged in to ${ORIGIN}`)
}

async function adminRequest(path, { method = 'GET', body } = {}) {
  const url = `${ORIGIN}/api/admin/plugins${path}`
  const options = {
    method,
    headers: {
      cookie,
      'x-admin-token': adminToken,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }
  // GET is safe to retry across the brief port-forward gap that can follow a
  // container recreate; a toggle must be attempted exactly once.
  const response = method === 'GET' ? await fetchWithRetry(url, options) : await fetch(url, options)
  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }
  assert.equal(response.status, 200, `${method} ${path} returned ${response.status}: ${text.slice(0, 300)}`)
  return payload
}

async function rowsFor(name) {
  const query = `?bundle=${encodeURIComponent(bundleFor(name))}`
  const payload = await adminRequest(query)
  return payload.plugins
}

async function rowFor(name) {
  const rows = await rowsFor(name)
  assert.equal(rows.length, 1, `expected exactly one admin row for ${name}, got ${rows.length}`)
  return rows[0]
}

async function toggle(entryId, enabled) {
  const payload = await adminRequest('/toggle', {
    method: 'POST',
    body: { entryId, enabled },
  })
  assert.equal(payload.ok, true, `toggle ${entryId} did not succeed`)
  assert.equal(payload.entryId, entryId)
  assert.equal(payload.enabled, enabled)
  return payload
}

const AUDIT_GLOB = '/data/dsh-home/logs/plugin-admin-audit-*.jsonl'

function readAuditRecords() {
  const output = docker(
    ['exec', CONTAINER, 'sh', '-c', `cat ${AUDIT_GLOB} 2>/dev/null || true`],
    { capture: true },
  )
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

async function adminStatus(path, token) {
  const url = `${ORIGIN}/api/admin/plugins${path}`
  const response = await fetchWithRetry(url, {
    headers: { cookie, 'x-admin-token': token },
  })
  return response.status
}

function readProfileFile(relativePath) {
  return docker(['exec', CONTAINER, 'cat', `${PROFILE}/${relativePath}`], { capture: true })
}

function writeProfileFile(relativePath, content) {
  const encoded = Buffer.from(content, 'utf8').toString('base64')
  docker([
    'exec', CONTAINER, 'sh', '-c',
    `printf '%s' '${encoded}' | base64 -d > ${PROFILE}/${relativePath}` +
      ` && chown 1000:1000 ${PROFILE}/${relativePath} && chmod 600 ${PROFILE}/${relativePath}`,
  ])
}

function readPatch() {
  return readProfileFile('cordis.patch.yml')
}

function fileOwner(path) {
  return docker(['exec', CONTAINER, 'stat', '-c', '%u:%g', path], { capture: true })
}

function auditFileMode() {
  const output = docker(
    ['exec', CONTAINER, 'sh', '-c', 'f=$(ls -1t /data/dsh-home/logs/plugin-admin-audit-*.jsonl | head -1); stat -c "%a %U:%G" "$f"'],
    { capture: true },
  )
  return output
}

function backupDirs() {
  const output = docker(
    ['exec', CONTAINER, 'sh', '-c', 'ls -1d /data/dsh-home/profiles/web.bak-* 2>/dev/null || true'],
    { capture: true },
  )
  return output.split('\n').map((line) => line.trim()).filter(Boolean)
}

function seedIds() {
  return {
    volume: docker(['exec', CONTAINER, 'cat', '/data/dsh-home/.seed-id'], { capture: true }),
    image: docker(['exec', CONTAINER, 'cat', '/opt/dsh-seed/.seed-id'], { capture: true }),
  }
}

async function waitHealthy(timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  let status = ''
  while (Date.now() < deadline) {
    status = docker(['inspect', '--format', '{{.State.Health.Status}}', CONTAINER], { capture: true })
    if (status === 'healthy') return
    if (status === 'unhealthy') throw new Error('container became unhealthy')
    await sleep(500)
  }
  throw new Error(`timed out waiting for a healthy container (last status ${status})`)
}

async function phaseCleanStart() {
  step('phase 1/5: clean start initializes the volume from the image seed')
  compose(['down', '-v', '--remove-orphans'], { capture: true })
  compose(['up', '-d', '--build', '--wait'])
  const ids = seedIds()
  assert.equal(ids.volume, ids.image, 'a fresh volume must carry the image seed fingerprint')
  assert.equal(backupDirs().length, 0, 'a fresh volume must not have profile backups')
  await login()
  for (const name of FIXTURES) {
    const row = await rowFor(name)
    assert.equal(row.enabled, true, `${name} must start enabled`)
  }
  assert.equal((await rowsFor(EXTRA)).length, 0, `${EXTRA} must not exist in the base image`)
  log('three base fixtures are enabled and the extra bundle is absent')
  return ids
}

async function phaseRestart(baseIds) {
  step('phase 2/5: a container restart keeps the toggled state')
  const off = await toggle(entryIdFor('sandbox-host'), false)
  assert.equal(off.changed, true, 'disabling sandbox-host must change its state')
  const patch = readPatch()
  assert.match(patch, /id: sandbox-host/)
  assert.match(patch, /disabled: true/)
  assert.equal(fileOwner(`${PROFILE}/cordis.patch.yml`), '1000:1000')
  assert.equal((await rowFor('sandbox-host')).enabled, false)
  assert.equal((await rowFor('sandbox-ui')).enabled, true)

  const expectedLogins = loginCount() + 1
  docker(['restart', CONTAINER])
  await waitHealthy()
  await login({ minLogMatches: expectedLogins })
  assert.equal(readPatch(), patch, 'restart must not rewrite the patch layer')
  assert.equal((await rowFor('sandbox-host')).enabled, false, 'sandbox-host must stay disabled')
  assert.equal((await rowFor('sandbox-ui')).enabled, true)
  assert.equal(backupDirs().length, 0, 'a restart must not create a profile backup')
  assert.deepEqual(seedIds(), baseIds, 'a restart must not change seed fingerprints')
  log('the disabled row survived the restart unchanged')
  return patch
}

async function phaseSeedRefresh(savedPatch) {
  step('phase 3/5: a seed change preserves state and discovers the new bundle')
  const backupsBefore = backupDirs().length
  const seedBefore = seedIds()

  log('building the upgrade image (adds @local/sandbox-extra to the seed)')
  const build = spawnSync(
    'docker',
    [
      'build',
      '-f', UPGRADE_DOCKERFILE,
      '-t', `dsh-sandbox:${UPGRADE_TAG}`,
      '--build-arg', `BASE_IMAGE=dsh-sandbox:${BASE_TAG}`,
      REPO,
    ],
    { cwd: REPO, encoding: 'utf8' },
  )
  if (build.status !== 0) {
    throw new Error(`upgrade image build failed:\n${(build.stderr ?? '').trim().split('\n').slice(-15).join('\n')}`)
  }
  const imageSeedId = docker(
    ['run', '--rm', '--entrypoint', 'cat', `dsh-sandbox:${UPGRADE_TAG}`, '/opt/dsh-seed/.seed-id'],
    { capture: true },
  )
  assert.notEqual(imageSeedId, seedBefore.volume, 'the upgrade image must carry a new seed fingerprint')

  compose(['up', '-d', '--no-build', '--wait', '--force-recreate'], { tag: UPGRADE_TAG })
  const logs = composeLogs()
  assert.match(logs, /seed changed/, 'entrypoint did not report a seed change')
  assert.match(logs, /preserved the existing cordis\.patch\.yml/, 'entrypoint did not preserve the patch layer')

  const backupsAfter = backupDirs()
  assert.equal(backupsAfter.length, backupsBefore + 1, 'a seed refresh must add exactly one profile backup')
  assert.ok(backupsAfter.length <= 3, `at most three profile backups are kept, got ${backupsAfter.length}`)
  const newestBackup = backupsAfter.sort().at(-1)
  assert.equal(
    docker(['exec', CONTAINER, 'cat', `${newestBackup}/cordis.patch.yml`], { capture: true }),
    savedPatch,
    'the backup must contain the patch that was active before the refresh',
  )
  assert.ok(
    !docker(['exec', CONTAINER, 'cat', `${newestBackup}/package.json`], { capture: true }).includes(EXTRA),
    'the backup must be the pre-upgrade profile, without the new bundle',
  )
  assert.equal(readPatch(), savedPatch, 'the refresh must restore the exact patch layer')
  assert.equal(fileOwner(`${PROFILE}/cordis.patch.yml`), '1000:1000')
  assert.deepEqual(
    seedIds(),
    { volume: imageSeedId, image: imageSeedId },
    'the volume must adopt the new image fingerprint',
  )

  await login()
  assert.equal((await rowFor('sandbox-host')).enabled, false, 'sandbox-host must stay disabled across the refresh')
  assert.equal((await rowFor('sandbox-ui')).enabled, true)
  assert.equal((await rowFor('sandbox-worker')).enabled, true)
  const extra = await rowFor(EXTRA)
  assert.equal(extra.enabled, true, 'the new bundle must appear enabled without touching the admin API')
  assert.equal(extra.bundle, bundleFor(EXTRA))

  const off = await toggle(extra.entryId, false)
  assert.equal(off.changed, true, 'the new bundle row must be toggleable')
  assert.equal((await rowFor(EXTRA)).enabled, false)
  const on = await toggle(extra.entryId, true)
  assert.equal(on.changed, true)
  assert.equal((await rowFor(EXTRA)).enabled, true)
  log('the new bundle appeared automatically and kept the existing row states')
}

async function phaseStalePatch() {
  step('phase 4/5: a stale patch entry does not block startup or the list')
  // Add a real stale row to the existing flow-style patch sequence. The file
  // stays valid YAML; only the referenced row no longer exists.
  const patch = readPatch()
  assert.match(patch, /\]\s*$/, 'expected the patch layer to be a YAML flow sequence')
  writeProfileFile('cordis.patch.yml', patch.replace(/\]\s*$/, ', { id: removed-row, disabled: true } ]\n'))
  assert.equal(fileOwner(`${PROFILE}/cordis.patch.yml`), '1000:1000')
  const expectedLogins = loginCount() + 1
  docker(['restart', CONTAINER])
  await waitHealthy()
  const logs = composeLogs()
  assert.match(logs, /entry "removed-row" not found/, 'the stale patch entry must be reported, not hidden')
  await login({ minLogMatches: expectedLogins })

  const all = await adminRequest('')
  assert.ok(Array.isArray(all.plugins) && all.plugins.length > 0, 'the plugin list must still answer')
  assert.equal((await rowFor('sandbox-host')).enabled, false, 'the known disabled row must survive')
  assert.equal(
    all.plugins.some((row) => row.entryId === entryIdFor('removed-row')),
    false,
    'a removed row must not appear in the list',
  )

  const off = await toggle(entryIdFor('sandbox-ui'), false)
  assert.equal(off.changed, true, 'toggles must keep working with a stale patch entry present')
  const on = await toggle(entryIdFor('sandbox-ui'), true)
  assert.equal(on.changed, true)
  log('the stale entry warned but startup, the list, and toggles all still worked')
}

async function phaseTokenRotation() {
  step('phase 5/5: token rotation fails closed and keeps the audit trail')
  const actorFor = (token) =>
    createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 16)
  const beforeRotation = readAuditRecords()

  await toggle(entryIdFor('sandbox-worker'), false)
  await toggle(entryIdFor('sandbox-worker'), true)
  const withTokenA = readAuditRecords()
  assert.ok(
    withTokenA.length >= beforeRotation.length + 2,
    'both accepted toggles must add an audit record',
  )
  const actorA = withTokenA.at(-1).actor
  assert.equal(actorA, actorFor(INITIAL_TOKEN), 'the audit actor must fingerprint the active token')
  assert.equal(auditFileMode(), '600 node:node', 'the daily audit file must be private to the runtime user')

  const tokenB = randomBytes(24).toString('hex')
  adminToken = tokenB
  compose(['up', '-d', '--no-build', '--force-recreate', '--wait'], { tag: UPGRADE_TAG })
  await waitHealthy()
  await login()

  assert.equal(
    await adminStatus('', INITIAL_TOKEN),
    401,
    'the old token must be rejected after recreate',
  )
  const rows = await adminRequest('')
  assert.equal(rows.protocol, 1, 'the new token must reach the admin API')

  const afterRecreate = readAuditRecords()
  assert.deepEqual(
    afterRecreate.slice(0, withTokenA.length),
    withTokenA,
    'audit records written before the recreate must survive unchanged',
  )

  await toggle(entryIdFor('sandbox-worker'), false)
  await toggle(entryIdFor('sandbox-worker'), true)
  const withTokenB = readAuditRecords()
  const actorB = withTokenB.at(-1).actor
  assert.equal(actorB, actorFor(tokenB), 'new records must fingerprint the new token')
  assert.notEqual(actorB, actorA, 'the audit actor must change when the token rotates')
  assert.ok(withTokenB.length >= withTokenA.length + 2)

  adminToken = ''
  compose(['up', '-d', '--no-build', '--force-recreate', '--wait'], { tag: UPGRADE_TAG })
  await waitHealthy()
  await login()
  assert.equal(
    await adminStatus('', tokenB),
    503,
    'an empty token must close the admin API',
  )
  log('old token 401, new token 200, audit survived, empty token 503 while login stayed up')
}

async function main() {
  log(`base image dsh-sandbox:${BASE_TAG}`)
  const baseIds = await phaseCleanStart()
  const savedPatch = await phaseRestart(baseIds)
  await phaseSeedRefresh(savedPatch)
  await phaseStalePatch()
  await phaseTokenRotation()
  compose(['down', '-v', '--remove-orphans'], { capture: true })
  log('PASS: T4 seed lifecycle and T6 token rotation (restart, seed refresh, new bundle, stale patch, rotation)')
}

main().catch((error) => {
  console.error(`\n[lifecycle] FAIL: ${error.message}`)
  try {
    console.error(compose(['logs', '--no-color', '--tail', '120', 'dsh'], { capture: true }))
  } catch {
    // The container may already be gone; the failure above is the useful part.
  }
  console.error('[lifecycle] resources were kept for diagnosis; remove them with:')
  console.error('  node deploy/sandbox/sandbox.mjs down')
  process.exitCode = 1
})
