#!/usr/bin/env node
// Small operator CLI for the sandbox admin API.
//
// The API is intentionally not a browser page: it needs the DSH owner session
// cookie plus the X-Admin-Token header. This helper logs in with the saved
// login URL, keeps the cookie in memory, and makes list/toggle calls.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const BASE = (process.env.DSH_SANDBOX_BASE_URL ?? 'http://127.0.0.1:38080').replace(/\/$/, '')
const LOGIN_FILE = resolve(REPO, '.cache', 'sandbox-login-url.txt')
const TOKEN_FILE = resolve(REPO, '.cache', 'sandbox-admin-token.txt')
const ENV_FILE = resolve(HERE, '.env')

function readText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').trim() : undefined
}

function envFileValue(name) {
  const text = readText(ENV_FILE)
  if (!text) return undefined
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (match && match[1] === name) return match[2].replace(/^['"]|['"]$/g, '')
  }
  return undefined
}

function configuration() {
  const loginUrl = process.env.DSH_SANDBOX_LOGIN_URL?.trim() || readText(LOGIN_FILE)
  const token = process.env.DSH_PLUGIN_ADMIN_TOKEN?.trim() || readText(TOKEN_FILE) || envFileValue('DSH_PLUGIN_ADMIN_TOKEN')
  if (!loginUrl) {
    fail('no login URL: save one with "node deploy/sandbox/sandbox.mjs url" into .cache/sandbox-login-url.txt or set DSH_SANDBOX_LOGIN_URL')
  }
  if (!token) {
    fail('no admin token: set DSH_PLUGIN_ADMIN_TOKEN or save the compose token into .cache/sandbox-admin-token.txt')
  }
  return { loginUrl, token }
}

function fail(message) {
  console.error(`admin: ${message}`)
  process.exit(1)
}

function setCookies(response) {
  if (typeof response.headers.getSetCookie === 'function') return response.headers.getSetCookie()
  const raw = response.headers.get('set-cookie')
  return raw ? [raw] : []
}

async function login(loginUrl) {
  const jar = new Map()
  let url = loginUrl
  for (let hop = 0; hop < 8; hop += 1) {
    const headers = {}
    if (jar.size > 0) headers.cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
    const response = await fetch(url, { redirect: 'manual', headers })
    for (const raw of setCookies(response)) {
      const pair = raw.split(';', 1)[0]
      const separator = pair.indexOf('=')
      if (separator > 0) jar.set(pair.slice(0, separator).trim(), pair.slice(separator + 1))
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) fail(`login redirect ${response.status} had no Location`)
      url = new URL(location, url).href
      continue
    }
    if (response.status !== 200) {
      fail(`login failed with HTTP ${response.status}; get a fresh URL with "node deploy/sandbox/sandbox.mjs url"`)
    }
    if (jar.size === 0) fail('login succeeded but no session cookie was set')
    return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
  }
  fail('login exceeded the redirect limit')
}

async function api(path, options = {}) {
  const { loginUrl, token } = configuration()
  const cookie = await login(loginUrl)
  const headers = {
    accept: 'application/json',
    cookie,
    'x-admin-token': token,
  }
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (options.method === 'POST') headers.origin = BASE
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  let payload
  try {
    payload = text.length > 0 ? JSON.parse(text) : undefined
  } catch {
    payload = text
  }
  if (!response.ok) {
    const code = payload?.error?.code
    let hint = ''
    if (response.status === 401 && code === 'admin-token-invalid') hint = '; check the X-Admin-Token value'
    if (response.status === 401 && code === undefined) hint = '; the owner login URL is stale, get a fresh one with "node deploy/sandbox/sandbox.mjs url"'
    if (response.status === 503) hint = '; the container has no DSH_PLUGIN_ADMIN_TOKEN, recreate it with the token set'
    fail(`HTTP ${response.status}${code ? ` ${code}` : ''}${hint}: ${text}`)
  }
  return payload
}

function parseListArgs(args) {
  const filters = new URLSearchParams()
  let json = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--bundle' || arg === '--enabled' || arg === '--q') {
      const value = args[index + 1]
      if (value === undefined) fail(`${arg} needs a value`)
      filters.set(arg.slice(2), value)
      index += 1
      continue
    }
    fail(`unknown list option: ${arg}`)
  }
  return { filters, json }
}

async function list(args) {
  const { filters, json } = parseListArgs(args)
  const query = filters.size > 0 ? `?${filters.toString()}` : ''
  const payload = await api(`/api/admin/plugins${query}`)
  if (json) {
    console.log(JSON.stringify(payload, null, 2))
    return
  }
  console.log(`protocol ${payload.protocol}; ${payload.plugins.length} row(s)`)
  for (const plugin of payload.plugins) {
    const state = plugin.enabled ? 'on ' : 'off'
    const readOnly = plugin.readOnlyReason ? `  [read-only: ${plugin.readOnlyReason}]` : ''
    console.log(`${state}  ${plugin.entryId}  ${plugin.bundle || '-'}  ${plugin.name}${readOnly}`)
  }
}

async function toggle(args) {
  if (args.length !== 2) fail('usage: admin.mjs toggle <entryId> <on|off>')
  const [entryId, state] = args
  if (!['on', 'off', 'true', 'false', 'enable', 'disable'].includes(state)) {
    fail('the second toggle argument must be on or off')
  }
  const enabled = state === 'on' || state === 'true' || state === 'enable'
  const payload = await api('/api/admin/plugins/toggle', { method: 'POST', body: { entryId, enabled } })
  console.log(JSON.stringify(payload, null, 2))
}

function usage() {
  console.log(`Usage: node deploy/sandbox/admin.mjs <command>

Commands:
  list [--bundle <name>] [--enabled true|false] [--q <text>] [--json]
  toggle <entryId> <on|off>

Environment:
  DSH_PLUGIN_ADMIN_TOKEN   admin token (otherwise .cache/sandbox-admin-token.txt or deploy/sandbox/.env)
  DSH_SANDBOX_LOGIN_URL    owner login URL (otherwise .cache/sandbox-login-url.txt)
  DSH_SANDBOX_BASE_URL     DSH base URL (default http://127.0.0.1:38080)

Examples:
  node deploy/sandbox/admin.mjs list --bundle '@local/sandbox-ui'
  node deploy/sandbox/admin.mjs toggle include:sandbox-host off
  node deploy/sandbox/admin.mjs toggle include:sandbox-host on
`)
}

const [command, ...args] = process.argv.slice(2)
try {
  if (command === 'list') await list(args)
  else if (command === 'toggle') await toggle(args)
  else if (command === 'help' || command === '--help' || command === '-h' || command === undefined) usage()
  else fail(`unknown command: ${command}`)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
