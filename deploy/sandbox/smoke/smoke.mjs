import assert from 'node:assert/strict'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'

const LOG_PATH = process.env.DSH_LOG ?? '/dsh-home/dsh.log'
// DSH_HOME is the mounted test volume; the plugin writes one audit file per
// UTC day under DSH_HOME/logs. An explicit path is still accepted for probes.
const AUDIT_DIR = process.env.DSH_AUDIT_DIR ?? '/dsh-home/logs'
const AUDIT_PATH = process.env.DSH_AUDIT_LOG
const LOGIN_TIMEOUT_MS = Number(process.env.DSH_LOGIN_TIMEOUT_MS ?? 90000)
const ARTIFACTS_DIR = process.env.DSH_SMOKE_ARTIFACTS ?? '/artifacts'
const PACKAGES = ['@local/sandbox-ui', '@local/sandbox-host', '@local/sandbox-worker']
// DSH assigns loader entry ids as `include:<patch row id>`; setPluginEnabled
// keys on the entry id while the profile patch row keeps the bare id.
const rowIdFor = (name) => name.split('/').at(-1)
const entryIdFor = (name) => `include:${rowIdFor(name)}`
const ADMIN_TOKEN = (process.env.DSH_PLUGIN_ADMIN_TOKEN ?? '').trim()
const ADMIN_CONFIGURED = ADMIN_TOKEN.length >= 32
// setPluginEnabled's public ChangeResult enum; a restart-required toggle must
// name one of these instead of implying that the client was updated in place.
const RESTART_REASONS = ['no-hmr', 'package-moved', 'host-module', 'unmanaged-plugin', 'module-comparison']

function log(...args) {
  console.log('[smoke]', ...args)
}

async function readLog() {
  try {
    return (await readFile(LOG_PATH, 'utf8')).replace(/\x1b\[[0-9;]*m/g, '')
  } catch {
    return ''
  }
}

async function readAudit() {
  if (AUDIT_PATH) {
    return readFile(AUDIT_PATH, 'utf8').catch(() => '')
  }
  const names = await readdir(AUDIT_DIR).catch(() => [])
  const files = names
    .filter((name) => /^plugin-admin-audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .sort()
  if (files.length === 0) return ''
  const contents = await Promise.all(
    files.map((name) => readFile(join(AUDIT_DIR, name), 'utf8').catch(() => '')),
  )
  return contents.join('')
}

async function waitForLoginUrl() {
  const deadline = Date.now() + LOGIN_TIMEOUT_MS
  let lastLog = ''
  while (Date.now() < deadline) {
    lastLog = await readLog()
    const matches = [...lastLog.matchAll(/dsh web:\s+(https?:\/\/\S+?\?token=\S+)/g)]
    if (matches.length > 0) return matches.at(-1)[1]
    await sleep(250)
  }
  throw new Error(
    `no DSH login URL in ${LOG_PATH} within ${LOGIN_TIMEOUT_MS}ms. Last log tail:\n${lastLog.slice(-2000)}`,
  )
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1
}

async function waitForLogOccurrences(needle, minimum, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  let text = ''
  while (Date.now() < deadline) {
    text = await readLog()
    if (countOccurrences(text, needle) >= minimum) return
    await sleep(100)
  }
  throw new Error(
    `expected "${needle}" at least ${minimum} times in ${LOG_PATH}; log tail:\n${text.slice(-2000)}`,
  )
}

function clickFirst(page, labels) {
  return page.evaluate((labels) => {
    const elements = [...document.querySelectorAll('button, [role="button"], [role="menuitem"]')]
    for (const element of elements) {
      const aria = (element.getAttribute('aria-label') || '').trim()
      const text = (element.innerText || '').trim()
      if (labels.includes(aria) || labels.includes(text)) {
        element.click()
        return { clicked: true, aria, text }
      }
    }
    return { clicked: false }
  }, labels)
}

async function closeOnboarding(page) {
  return page.evaluate(() => {
    const labels = ['关闭', 'Close']
    const dialogs = [...document.querySelectorAll('[aria-modal="true"], [role="dialog"]')]
    for (const dialog of dialogs) {
      const button = [...dialog.querySelectorAll('button')].find((candidate) => {
        const aria = (candidate.getAttribute('aria-label') || '').trim()
        const text = (candidate.innerText || '').trim()
        return labels.includes(aria) || labels.includes(text)
      })
      if (button) {
        button.click()
        return true
      }
    }
    return false
  })
}

async function waitForOnboarding(page) {
  await page
    .waitForFunction(() => {
      const dialog = document.querySelector('[aria-modal="true"], [role="dialog"]')
      const hasContinue = [...document.querySelectorAll('button')].some((button) =>
        ['继续', 'Continue'].includes((button.innerText || '').trim()),
      )
      return Boolean(dialog || hasContinue)
    }, undefined, { timeout: 5000 })
    .catch(() => {})
}

async function dismissIntro(page) {
  await waitForOnboarding(page)
  for (let index = 0; index < 4; index += 1) {
    const clicked = await clickFirst(page, ['继续', 'Continue'])
    if (!clicked.clicked) break
    await sleep(800)
  }
  for (let index = 0; index < 4; index += 1) {
    if (!(await closeOnboarding(page))) break
    await sleep(400)
  }
}

async function openPlugins(page) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    await closeOnboarding(page)
    const clicked = await clickFirst(page, ['插件', 'Plugins'])
    if (clicked.clicked) {
      try {
        await page.waitForFunction(
          () => document.querySelectorAll('[data-plugin-package]').length > 0,
          undefined,
          { timeout: 3000 },
        )
        return
      } catch {
        // The click may have hit a closed menu or the page is still rendering.
      }
    }
    await sleep(500)
  }
  throw new Error('could not open the native plugin page')
}

async function waitForCards(page) {
  await page.waitForFunction(
    (names) => {
      const cards = [...document.querySelectorAll('[data-plugin-package]')]
      return names.every((name) =>
        cards.some((card) => card.getAttribute('data-plugin-package') === name),
      )
    },
    PACKAGES,
    { timeout: 30000 },
  )
}

function cardStatuses(page) {
  return page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll('[data-plugin-package]')].map((card) => [
        card.getAttribute('data-plugin-package'),
        card.getAttribute('data-plugin-status'),
      ]),
    ),
  )
}

async function ensureRunning(page, name) {
  const status = await cardStatuses(page).then((statuses) => statuses[name] ?? null)
  if (status === 'running') return

  const clicked = await page.evaluate((name) => {
    const card = [...document.querySelectorAll('[data-plugin-package]')].find(
      (candidate) => candidate.getAttribute('data-plugin-package') === name,
    )
    const toggle = card?.querySelector('button[role="switch"]')
    if (!toggle) return false
    if (toggle.getAttribute('aria-checked') !== 'true') toggle.click()
    return true
  }, name)

  if (clicked) {
    await page.waitForFunction(
      (name) => {
        const card = [...document.querySelectorAll('[data-plugin-package]')].find(
          (candidate) => candidate.getAttribute('data-plugin-package') === name,
        )
        return card?.getAttribute('data-plugin-status') === 'running'
      },
      name,
      { timeout: 30000 },
    )
    return
  }

  assert.fail(`${name} is ${status} and has no package switch`)
}

async function openPackage(page, name) {
  await waitForCards(page)
  const opened = await page.evaluate((name) => {
    const card = [...document.querySelectorAll('[data-plugin-package]')].find(
      (candidate) => candidate.getAttribute('data-plugin-package') === name,
    )
    const openButton = card?.querySelector('button')
    if (!openButton) return false
    openButton.click()
    return true
  }, name)
  assert.ok(opened, `could not open the detail page for ${name}`)
  await page.waitForFunction(() => document.querySelector('[data-plugin-rows]'), undefined, {
    timeout: 15000,
  })
  await sleep(300)
}

function readRows(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-plugin-rows] [data-plugin-row]')].map((row) => {
      const toggle = row.querySelector('button[role="switch"]')
      return {
        id: row.getAttribute('data-plugin-row'),
        state: row.getAttribute('data-state'),
        checked: toggle?.getAttribute('aria-checked') ?? null,
        text: (row.innerText || '').trim(),
      }
    }),
  )
}

async function backToList(page) {
  const clicked = await page.evaluate(() => {
    const prefixes = ['返回插件', 'Back to plugins', 'Back to Plugins', 'Back to plugin']
    const button = [...document.querySelectorAll('button')].find((candidate) =>
      prefixes.some((prefix) =>
        (candidate.getAttribute('aria-label') || '').startsWith(prefix),
      ),
    )
    if (!button) return false
    button.click()
    return true
  })
  assert.ok(clicked, 'plugin list breadcrumb not found')
  await page.waitForFunction(
    () => document.querySelectorAll('[data-plugin-package]').length > 0,
    undefined,
    { timeout: 15000 },
  )
  await sleep(300)
}

async function assertOneEnabledRow(page, name, rowId) {
  const rows = await readRows(page)
  assert.equal(
    rows.length,
    1,
    `${name} should expose exactly one leaf row, got ${JSON.stringify(rows)}`,
  )
  const [row] = rows
  assert.ok(
    row.id === rowId || row.id?.endsWith(`:${rowId}`),
    `row id ${row.id} should refer to ${rowId}`,
  )
  assert.notEqual(row.state, 'off', `${name} row should be enabled`)
  assert.equal(row.checked, 'true', `${name} row switch should be checked`)
  assert.ok(row.text.includes(name), `${name} row should name its package`)
  return row
}

async function clickRowSwitch(page) {
  const clicked = await page.evaluate(() => {
    const toggle = document.querySelector(
      '[data-plugin-rows] [data-plugin-row] button[role="switch"]',
    )
    if (!toggle) return false
    toggle.click()
    return true
  })
  assert.ok(clicked, 'row switch not found')
}

async function waitForRowState(page, rowId, state) {
  await page.waitForFunction(
    ({ rowId, state }) => {
      const row = [...document.querySelectorAll('[data-plugin-row]')].find((candidate) => {
        const id = candidate.getAttribute('data-plugin-row') || ''
        return id === rowId || id.endsWith(`:${rowId}`)
      })
      if (!row) return false
      if (state === 'on') return row.getAttribute('data-state') !== 'off'
      return row.getAttribute('data-state') === state
    },
    { rowId, state },
    { timeout: 15000 },
  )
  await sleep(300)
}

async function assertWorkerToggle(page) {
  const logBefore = await readLog()
  const activeBefore = countOccurrences(logBefore, '[sandbox-worker] active')
  const inactiveBefore = countOccurrences(logBefore, '[sandbox-worker] inactive')

  await openPackage(page, '@local/sandbox-worker')
  let rows = await readRows(page)
  assert.equal(rows[0]?.checked, 'true', 'worker row should start enabled')

  await clickRowSwitch(page)
  await waitForRowState(page, 'sandbox-worker', 'off')
  await waitForLogOccurrences('[sandbox-worker] inactive', inactiveBefore + 1)
  rows = await readRows(page)
  assert.equal(rows[0]?.state, 'off', 'worker row should be off')
  assert.equal(rows[0]?.checked, 'false', 'worker row switch should be unchecked')
  await backToList(page)

  const offStatuses = await cardStatuses(page)
  assert.equal(offStatuses['@local/sandbox-ui'], 'running', 'the UI package must stay running')
  assert.equal(offStatuses['@local/sandbox-host'], 'running', 'the host package must stay running')
  log('worker off; card statuses', JSON.stringify(offStatuses))

  await openPackage(page, '@local/sandbox-worker')
  rows = await readRows(page)
  assert.equal(rows[0]?.state, 'off', 'worker row should stay off after navigating away')
  await clickRowSwitch(page)
  await waitForRowState(page, 'sandbox-worker', 'on')
  await waitForLogOccurrences('[sandbox-worker] active', activeBefore + 1)
  rows = await readRows(page)
  assert.notEqual(rows[0]?.state, 'off', 'worker row should be back on')
  assert.equal(rows[0]?.checked, 'true', 'worker row switch should be checked again')
  await backToList(page)
  await ensureRunning(page, '@local/sandbox-worker')
  log('worker re-enabled')
}

async function openSandboxPanel(page) {
  let clicked = await clickFirst(page, ['Sandbox'])
  if (!clicked.clicked) {
    await clickFirst(page, ['打开侧边栏', 'Open sidebar'])
    clicked = await clickFirst(page, ['Sandbox'])
  }
  if (!clicked.clicked) {
    const more = await clickFirst(page, ['更多', 'More'])
    assert.ok(more.clicked, 'Sandbox entry and the More button are both missing')
    await sleep(500)
    clicked = await clickFirst(page, ['Sandbox'])
  }
  assert.ok(clicked.clicked, 'Sandbox sidebar entry not found')
  await page.waitForFunction(() => document.querySelector('[data-sandbox-ui="ready"]'), undefined, {
    timeout: 15000,
  })
}

/** Call the admin API from the logged-in page so the browser cookie is attached. */
async function adminFetch(page, options = {}) {
  const token = options.token === undefined ? (ADMIN_CONFIGURED ? ADMIN_TOKEN : 'x'.repeat(32)) : options.token
  const credentials = options.credentials ?? 'include'
  const query = options.query ?? ''
  const method = options.method ?? 'GET'
  const payload = options.body === undefined ? null : JSON.stringify(options.body)
  return page.evaluate(
    async ({ token, credentials, query, method, payload }) => {
      const headers = token === null ? {} : { 'X-Admin-Token': token }
      if (payload !== null) headers['Content-Type'] = 'application/json'
      const response = await fetch(`/api/admin/plugins${query}`, {
        method,
        credentials,
        headers,
        cache: 'no-store',
        ...(payload === null ? {} : { body: payload }),
      })
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      return { status: response.status, body }
    },
    { token, credentials, query, method, payload },
  )
}

// The black-box copy of the public contract in
// plugins/dsh-plugin-admin/README.md. It stays independent from the plugin's
// own tests on purpose: a contract change must be visible in both places.
const ADMIN_FIELDS = [
  'bundle',
  'enabled',
  'entryId',
  'moduleName',
  'name',
  'patchId',
  'readOnlyReason',
]

async function assertAdminApi(page) {
  const probe = ADMIN_CONFIGURED ? ADMIN_TOKEN : 'x'.repeat(32)

  const unauthenticated = await adminFetch(page, { token: probe, credentials: 'omit' })
  assert.equal(
    unauthenticated.status,
    401,
    'an unauthenticated admin request must be rejected by the /api carrier',
  )

  if (!ADMIN_CONFIGURED) {
    const unconfigured = await adminFetch(page, { token: probe })
    assert.equal(unconfigured.status, 503, 'a missing admin token must answer 503')
    assert.equal(unconfigured.body?.error?.code, 'admin-token-unconfigured')
    log('admin API unconfigured: 503 verified; DSH started normally')
    return
  }

  const missing = await adminFetch(page, { token: null })
  assert.equal(missing.status, 401, 'owner auth without X-Admin-Token must be 401')

  const wrong = await adminFetch(page, { token: 'w'.repeat(32) })
  assert.equal(wrong.status, 401, 'a wrong admin token must be 401')
  assert.equal(wrong.body?.error?.code, 'admin-token-invalid')

  const list = await adminFetch(page)
  assert.equal(list.status, 200)
  assert.equal(list.body?.ok, true)
  assert.equal(list.body?.protocol, 1)
  const rows = list.body?.plugins ?? []
  assert.ok(rows.length >= PACKAGES.length, `expected at least ${PACKAGES.length} rows, got ${rows.length}`)
  assert.ok(rows.every((row) => typeof row.bundle === 'string'), 'bundle is always a string')
  const ids = rows.map((row) => row.entryId)
  assert.deepEqual([...ids].sort(), ids, 'plugin rows must be sorted by entryId')
  assert.ok(!JSON.stringify(list.body).includes(ADMIN_TOKEN), 'the list must not echo the token')
  assert.ok(!(await readLog()).includes(ADMIN_TOKEN), 'the DSH log must not contain the token')

  for (const name of PACKAGES) {
    const entryId = entryIdFor(name)
    const row = rows.find((candidate) => candidate.entryId === entryId)
    assert.ok(row, `the admin list must include ${entryId}`)
    assert.deepEqual(Object.keys(row).sort(), ADMIN_FIELDS)
    assert.equal(row.moduleName, name)
    assert.equal(typeof row.name, 'string')
    assert.ok(row.name.length > 0)
    assert.equal(row.bundle, name, `${entryId} must resolve to its own bundle`)
    assert.equal(row.enabled, true, `${entryId} must be enabled when the smoke reaches this point`)
    assert.equal(row.patchId, rowIdFor(name))
    assert.equal(row.readOnlyReason, null)
  }

  const byBundle = await adminFetch(page, {
    query: `?bundle=${encodeURIComponent('@local/sandbox-host')}`,
  })
  assert.deepEqual(byBundle.body?.plugins?.map((row) => row.entryId), [entryIdFor('@local/sandbox-host')])

  const disabled = await adminFetch(page, { query: '?enabled=false' })
  assert.ok(disabled.body?.plugins?.every((row) => row.enabled === false))
  assert.ok(
    !disabled.body?.plugins?.some((row) => PACKAGES.map(entryIdFor).includes(row.entryId)),
    'no fixture row may be reported as disabled here',
  )

  const byModule = await adminFetch(page, { query: '?q=%40LOCAL%2FSANDBOX-WORKER' })
  assert.deepEqual(byModule.body?.plugins?.map((row) => row.entryId), [entryIdFor('@local/sandbox-worker')])

  const combined = await adminFetch(page, {
    query: `?bundle=${encodeURIComponent('@local/sandbox-host')}&enabled=true`,
  })
  assert.deepEqual(combined.body?.plugins?.map((row) => row.entryId), [entryIdFor('@local/sandbox-host')])

  const badQuery = await adminFetch(page, { query: '?enabled=maybe' })
  assert.equal(badQuery.status, 400)
  assert.equal(badQuery.body?.error?.code, 'invalid-query')

  log('admin API verified: 401/400/200, fields, filters, ordering')
}

// T3: single-row toggle through the admin API, isolation between sibling rows,
// and the append-only JSONL audit trail. Runs after assertAdminApi, which
// guarantees that every fixture row is listed and enabled.
async function assertAdminToggle(page) {
  if (!ADMIN_CONFIGURED) {
    log('admin toggle skipped: DSH_PLUGIN_ADMIN_TOKEN is not configured')
    return
  }

  const fixtureRows = async () => {
    const list = await adminFetch(page)
    assert.equal(list.status, 200)
    const byEntry = new Map((list.body?.plugins ?? []).map((row) => [row.entryId, row]))
    return PACKAGES.map(entryIdFor)
      .map((entryId) => byEntry.get(entryId))
      .filter((row) => row !== undefined)
      .sort((left, right) => (left.entryId < right.entryId ? -1 : 1))
  }

  const rows = await fixtureRows()
  assert.equal(rows.length, PACKAGES.length, 'the three fixture rows must be listed')
  const middle = rows[1]
  assert.ok(middle, 'the middle fixture row must be listed')
  const siblings = rows.filter((row) => row.entryId !== middle.entryId)
  assert.equal(siblings.length, 2)
  assert.ok(rows.every((row) => row.enabled === true), 'every fixture row starts enabled')

  const toggle = (enabled) =>
    adminFetch(page, { method: 'POST', query: '/toggle', body: { entryId: middle.entryId, enabled } })

  const off = await toggle(false)
  assert.equal(off.status, 200)
  assert.equal(off.body?.ok, true)
  assert.equal(off.body?.entryId, middle.entryId)
  assert.equal(off.body?.enabled, false)
  assert.equal(off.body?.changed, true)
  // The web profile has HMR, so a leaf row reload applies without a restart. If
  // this ever reports restart-required the re-list below would contradict it.
  assert.equal(off.body?.application, 'applied', `unexpected application: ${off.body?.application}`)
  assert.equal(off.body?.restartReason, undefined)
  assert.ok(!JSON.stringify(off.body).includes(ADMIN_TOKEN), 'the toggle response must not echo the token')

  const afterOff = await fixtureRows()
  const offRow = afterOff.find((row) => row.entryId === middle.entryId)
  assert.equal(offRow?.enabled, false, 'the toggled row must be disabled')
  for (const sibling of siblings) {
    const current = afterOff.find((row) => row.entryId === sibling.entryId)
    assert.equal(current?.enabled, true, `${sibling.entryId} must not change when ${middle.entryId} is disabled`)
  }

  const repeat = await toggle(false)
  assert.equal(repeat.status, 200)
  assert.equal(repeat.body?.changed, false, 'an identical toggle must be idempotent')
  assert.equal(repeat.body?.enabled, false)

  const on = await toggle(true)
  assert.equal(on.status, 200)
  assert.equal(on.body?.changed, true, 're-enabling a disabled row must change state')
  assert.equal(on.body?.enabled, true)

  const restored = await fixtureRows()
  assert.ok(restored.every((row) => row.enabled === true), 'every fixture row must be enabled again')

  const badBody = await adminFetch(page, {
    method: 'POST',
    query: '/toggle',
    body: { entryId: middle.entryId },
  })
  assert.equal(badBody.status, 400, 'a toggle body without enabled must be rejected')
  assert.equal(badBody.body?.error?.code, 'invalid-body')

  const unknown = await adminFetch(page, {
    method: 'POST',
    query: '/toggle',
    body: { entryId: 'include:missing-row', enabled: false },
  })
  assert.equal(unknown.status, 404, 'an unknown entryId must be 404')
  assert.equal(unknown.body?.error?.code, 'unknown-entry')

  const wrongToken = await adminFetch(page, {
    token: 'w'.repeat(32),
    method: 'POST',
    query: '/toggle',
    body: { entryId: middle.entryId, enabled: false },
  })
  assert.equal(wrongToken.status, 401, 'a wrong admin token must be 401 before the body is read')
  assert.equal(wrongToken.body?.error?.code, 'admin-token-invalid')

  const noToken = await adminFetch(page, {
    token: null,
    method: 'POST',
    query: '/toggle',
    body: { entryId: middle.entryId, enabled: false },
  })
  assert.equal(noToken.status, 401, 'a missing X-Admin-Token must be 401')

  const auditRaw = await readAudit()
  assert.ok(auditRaw.length > 0, `expected an audit log under ${AUDIT_PATH ?? AUDIT_DIR}`)
  const records = auditRaw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
  const mine = records.filter((record) => record.entryId === middle.entryId)
  assert.ok(mine.length >= 3, `expected at least 3 audit records for ${middle.entryId}, got ${mine.length}`)
  const accepted = mine.slice(-3)
  assert.deepEqual(
    accepted.map((record) => [record.from, record.to, record.changed]),
    [
      [true, false, true],
      [false, false, false],
      [false, true, true],
    ],
    'the audit trail must record the disabled, repeated, and re-enabled toggles in order',
  )
  for (const record of accepted) {
    assert.equal(record.event, 'toggle')
    assert.equal(record.route, '/api/admin/plugins/toggle')
    assert.equal(record.result, 'accepted')
    assert.match(record.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    assert.match(record.actor, /^[0-9a-f]{16}$/)
    assert.equal(record.application, 'applied')
    assert.equal(record.restartReason, null, 'a record keeps restartReason, null when applied')
  }
  assert.ok(!auditRaw.includes(ADMIN_TOKEN), 'the audit log must never contain the token')
  assert.ok(!(await readLog()).includes(ADMIN_TOKEN), 'the DSH log must not contain the token')

  // Give the client bundle a moment to re-register after the restorative toggle
  // so the Sandbox panel is available for the screenshots below.
  await sleep(1500)
  log('admin toggle verified: middle row off/on, siblings isolated, idempotent repeat, audit recorded')
}

function sandboxEntryVisible(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('button, [role="button"], [role="menuitem"]')].some(
      (candidate) => {
        const aria = (candidate.getAttribute('aria-label') || '').trim()
        const text = (candidate.innerText || '').trim()
        return aria === 'Sandbox' || text === 'Sandbox'
      },
    ),
  )
}

async function waitForSandboxEntry(page, present, timeout = 15000) {
  await page.waitForFunction(
    (want) =>
      [...document.querySelectorAll('button, [role="button"], [role="menuitem"]')].some(
        (candidate) => {
          const aria = (candidate.getAttribute('aria-label') || '').trim()
          const text = (candidate.innerText || '').trim()
          return aria === 'Sandbox' || text === 'Sandbox'
        },
      ) === want,
    present,
    { timeout },
  )
}

async function waitForSandboxPanel(page, present, timeout = 15000) {
  await page.waitForFunction(
    (want) => Boolean(document.querySelector('[data-sandbox-ui="ready"]')) === want,
    present,
    { timeout },
  )
}

// T5 (#20): a row toggled through the admin API must reach the open page
// without a reload. The web profile runs HMR, so an applied toggle unmounts
// the sandbox client half and its sidebar entry in the same document; the rest
// of the shell keeps working. If HMR is ever unavailable the API must answer
// "restart-required" and the test asserts that explicit answer instead of
// pretending an in-place hot update happened.
async function assertClientSync(page) {
  if (!ADMIN_CONFIGURED) {
    log('client sync skipped: DSH_PLUGIN_ADMIN_TOKEN is not configured')
    return
  }
  const entryId = entryIdFor('@local/sandbox-ui')
  await openSandboxPanel(page)
  const snapshotStorage = () =>
    page.evaluate(() =>
      Object.fromEntries(
        Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)]),
      ),
    )
  const before = await page.evaluate(() => {
    window.__clientSyncMarker = 'client-sync-' + Math.random().toString(16).slice(2)
    return {
      timeOrigin: performance.timeOrigin,
      marker: window.__clientSyncMarker,
    }
  })
  before.storage = await snapshotStorage()
  assert.ok(await sandboxEntryVisible(page), 'the Sandbox sidebar entry must exist before the toggle')

  const off = await adminFetch(page, {
    method: 'POST',
    query: '/toggle',
    body: { entryId, enabled: false },
  })
  assert.equal(off.status, 200)
  assert.equal(off.body?.ok, true)
  assert.equal(off.body?.entryId, entryId)
  assert.equal(off.body?.enabled, false)
  assert.equal(off.body?.changed, true)

  if (off.body?.application === 'restart-required') {
    assert.ok(
      RESTART_REASONS.includes(off.body?.restartReason),
      'a restart-required result needs a known restartReason, got ' + String(off.body?.restartReason),
    )
    await sleep(1000)
    assert.ok(
      await page.evaluate(() => Boolean(document.querySelector('[data-sandbox-ui="ready"]'))),
      'a restart-required result must not pretend the running client UI was unmounted',
    )
    log('client sync: API asked for a restart (' + off.body.restartReason + '); no hot update claimed')
    const on = await adminFetch(page, {
      method: 'POST',
      query: '/toggle',
      body: { entryId, enabled: true },
    })
    assert.equal(on.status, 200)
    assert.equal(on.body?.enabled, true)
    assert.equal(on.body?.changed, true, 'the re-enable must persist the row state')
    assert.ok(
      await page.evaluate(() => Boolean(document.querySelector('[data-sandbox-ui="ready"]'))),
      'a pending restart must not unmount the client UI either',
    )
    return
  }

  assert.equal(
    off.body?.application,
    'applied',
    'the HMR-enabled sandbox must apply a row toggle without a restart, got ' + String(off.body?.application),
  )
  await waitForSandboxPanel(page, false)
  await waitForSandboxEntry(page, false)
  const afterOff = await page.evaluate(() => ({
    timeOrigin: performance.timeOrigin,
    marker: window.__clientSyncMarker,
  }))
  assert.equal(afterOff.timeOrigin, before.timeOrigin, 'disabling a row must not reload the page')
  assert.equal(afterOff.marker, before.marker, 'disabling a row must not reload the page')
  assert.deepEqual(
    await snapshotStorage(),
    before.storage,
    'the browser-side workspace state must survive the toggle',
  )

  // The disabled row must only take its own UI down. The native Plugins page
  // still opens from the same document, and the three fixture packages keep
  // running because their bundles were not touched.
  await openPlugins(page)
  await waitForCards(page)
  const statuses = await cardStatuses(page)
  for (const name of PACKAGES) {
    assert.equal(
      statuses[name],
      'running',
      name + ' must keep running when the sandbox-ui row is disabled',
    )
  }
  assert.equal(
    await sandboxEntryVisible(page),
    false,
    'the disabled row may not leave a sidebar entry behind',
  )

  const on = await adminFetch(page, {
    method: 'POST',
    query: '/toggle',
    body: { entryId, enabled: true },
  })
  assert.equal(on.status, 200)
  assert.equal(on.body?.changed, true)
  assert.equal(on.body?.enabled, true)
  await waitForSandboxEntry(page, true)
  const clicked = await clickFirst(page, ['Sandbox'])
  assert.ok(clicked.clicked, 'the restored Sandbox sidebar entry must be clickable')
  await waitForSandboxPanel(page, true)
  const afterOn = await page.evaluate(() => ({
    timeOrigin: performance.timeOrigin,
    marker: window.__clientSyncMarker,
  }))
  assert.equal(afterOn.timeOrigin, before.timeOrigin, 're-enabling a row must not reload the page')
  assert.equal(afterOn.marker, before.marker, 're-enabling a row must not reload the page')
  log('client sync verified: API toggle unmounted and restored the sandbox UI without a reload')
}

// T5 (#20): the native page and the API are two views of one profile state.
// Toggle a row in the UI, then observe the same row through the API. The
// settings page may paint a cached snapshot first, so wait for it to settle.
async function assertNativeApiConsistency(page) {
  if (!ADMIN_CONFIGURED) {
    log('native/API consistency skipped: DSH_PLUGIN_ADMIN_TOKEN is not configured')
    return
  }
  const name = '@local/sandbox-ui'
  const entryId = entryIdFor(name)
  const rowId = rowIdFor(name)
  await openPackage(page, name)
  // The settings page paints the row from its cached snapshot first and then
  // refreshes it from the host; wait for the row to reflect the real state.
  await waitForRowState(page, rowId, 'on')
  await assertOneEnabledRow(page, name, rowId)
  await clickRowSwitch(page)
  await waitForRowState(page, rowId, 'off')
  const offList = await adminFetch(page)
  const offRow = (offList.body?.plugins ?? []).find((row) => row.entryId === entryId)
  assert.equal(offRow?.enabled, false, 'the API must observe the row that the native page just disabled')
  await clickRowSwitch(page)
  await waitForRowState(page, rowId, 'on')
  const onList = await adminFetch(page)
  const onRow = (onList.body?.plugins ?? []).find((row) => row.entryId === entryId)
  assert.equal(onRow?.enabled, true, 'the API must observe the row that the native page just re-enabled')
  await backToList(page)
  log('native page and admin API agree on the same row')
}

async function snapshot(page) {
  try {
    return await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      body: (document.body?.innerText || '').slice(0, 4000),
      cards: [...document.querySelectorAll('[data-plugin-package]')].map((card) => ({
        name: card.getAttribute('data-plugin-package'),
        status: card.getAttribute('data-plugin-status'),
      })),
      rows: [...document.querySelectorAll('[data-plugin-row]')].map((row) => ({
        id: row.getAttribute('data-plugin-row'),
        state: row.getAttribute('data-state'),
        text: (row.innerText || '').slice(0, 200),
      })),
      dialogs: [...document.querySelectorAll('[aria-modal="true"]')].map((dialog) =>
        (dialog.innerText || '').slice(0, 200),
      ),
    }))
  } catch (error) {
    return { error: String(error) }
  }
}

let browser
let page
try {
  const loginUrl = await waitForLoginUrl()
  log('found login URL')

  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium',
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--lang=zh-CN',
    ],
  })
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: 'zh-CN',
  })
  page = await context.newPage()
  page.setDefaultTimeout(15000)
  page.on('console', (message) => {
    if (message.type() === 'error') console.error('[browser:console]', message.text())
  })
  page.on('pageerror', (error) => console.error('[browser:pageerror]', error.message))

  await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await dismissIntro(page)
  await openPlugins(page)
  await sleep(800)
  await closeOnboarding(page)
  await waitForCards(page)
  const initialStatuses = await cardStatuses(page)
  for (const name of PACKAGES) {
    assert.equal(
      initialStatuses[name],
      'running',
      `${name} should be running before the smoke changes anything; got ${initialStatuses[name]}`,
    )
  }
  for (const name of PACKAGES) await ensureRunning(page, name)
  log('cards running', JSON.stringify(await cardStatuses(page)))

  for (const name of PACKAGES) {
    await openPackage(page, name)
    const row = await assertOneEnabledRow(page, name, rowIdFor(name))
    log('row verified', name, row.id, row.state, row.checked)
    if (name !== '@local/sandbox-worker') {
      await clickRowSwitch(page)
      await waitForRowState(page, rowIdFor(name), 'off')
      const offRows = await readRows(page)
      assert.equal(offRows[0]?.state, 'off', `${name} row should turn off`)
      assert.equal(offRows[0]?.checked, 'false', `${name} row switch should turn off`)
      await clickRowSwitch(page)
      await waitForRowState(page, rowIdFor(name), 'on')
      const onRows = await readRows(page)
      assert.notEqual(onRows[0]?.state, 'off', `${name} row should turn back on`)
      assert.equal(onRows[0]?.checked, 'true', `${name} row switch should turn back on`)
      log('row toggled off/on', name)
    }
    await backToList(page)
  }

  await assertWorkerToggle(page)
  await waitForCards(page)
  await closeOnboarding(page)
  await assertAdminApi(page)
  await assertAdminToggle(page)
  await assertClientSync(page)
  await openPlugins(page)
  await assertNativeApiConsistency(page)
  await mkdir(ARTIFACTS_DIR, { recursive: true })
  const pluginsShot = `${ARTIFACTS_DIR}/sandbox-plugins.png`
  await page.screenshot({ path: pluginsShot, fullPage: true })
  log('screenshot:', pluginsShot)

  await openSandboxPanel(page)
  const panelText = await page.evaluate(() => document.body.innerText)
  assert.match(panelText, /Sandbox UI/)
  const uiShot = `${ARTIFACTS_DIR}/sandbox-ui.png`
  await page.screenshot({ path: uiShot, fullPage: true })
  log('screenshot:', uiShot)
  log('PASS')
} catch (error) {
  console.error('[smoke] FAIL:', error.stack || error)
  if (page) {
    console.error('[smoke] snapshot:', JSON.stringify(await snapshot(page), null, 2))
    try {
      await mkdir(ARTIFACTS_DIR, { recursive: true })
      const failureShot = `${ARTIFACTS_DIR}/sandbox-failure.png`
      await page.screenshot({ path: failureShot, fullPage: true })
      console.error('[smoke] failure screenshot:', failureShot)
    } catch (screenshotError) {
      console.error('[smoke] could not write failure screenshot:', screenshotError.message)
    }
  }
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => {})
}