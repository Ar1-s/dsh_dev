#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import https from 'node:https'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const COMPOSE_FILE = resolve(HERE, 'compose.yml')
const MOBILE_COMPOSE_FILE = resolve(HERE, 'compose.mobile.yml')
const REPO = resolve(HERE, '..', '..')
const PORT = process.env.SANDBOX_PORT ?? '38080'
const MOBILE_PORT = '8443'
const ROOT_CA = resolve(REPO, '.cache', 'sandbox-root-ca.crt')

function fail(message) {
  console.error(`sandbox: ${message}`)
  process.exit(1)
}

function docker(args, options = {}) {
  const result = spawnSync('docker', args, {
    cwd: HERE,
    encoding: 'utf8',
    env: options.env ?? process.env,
    stdio: options.capture ? 'pipe' : 'inherit',
  })
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      fail('the docker CLI was not found; install Docker Desktop or Docker Engine with Compose v2')
    }
    fail(result.error.message)
  }
  if (result.status !== 0) {
    if (options.allowFailure) return ''
    if (options.capture) {
      process.stderr.write(result.stdout ?? '')
      process.stderr.write(result.stderr ?? '')
    }
    process.exit(result.status ?? 1)
  }
  return (result.stdout ?? '').trim()
}

function compose(args, options = {}) {
  return docker(['compose', '-f', COMPOSE_FILE, ...args], options)
}

function mobileCompose(args, options = {}) {
  return docker(['compose', '-f', MOBILE_COMPOSE_FILE, ...args], options)
}

// Compose still interpolates required variables while tearing the project
// down. Use harmless placeholders for management commands that must work
// without the user re-exporting DSH_HOST/DSH_LAN_IP.
function mobileManagementEnv() {
  return {
    ...process.env,
    DSH_HOST: process.env.DSH_HOST || '127.0.0.1',
    DSH_LAN_IP: process.env.DSH_LAN_IP || '127.0.0.1',
  }
}

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

function loginTokenFromLogs(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  let logs = ''
  while (Date.now() < deadline) {
    logs = stripAnsi(compose(['logs', '--no-color', 'dsh'], { capture: true }))
    const matches = [...logs.matchAll(/[?&]token=([^\s&]+)/g)]
    if (matches.length > 0) return matches.at(-1)[1]
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
  }
  fail(`no DSH login URL in docker compose logs within ${timeoutMs}ms; run "node deploy/sandbox/sandbox.mjs logs"`)
}

function loginUrlFromLogs(timeoutMs = 30000) {
  return `http://127.0.0.1:${PORT}/?token=${loginTokenFromLogs(timeoutMs)}`
}

function printUrl(url) {
  console.log('')
  console.log(`DSH sandbox is ready: ${url}`)
  console.log('')
}

function isIPv4(value) {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)
}

function isDockerRange(ip) {
  const [, second] = ip.split('.').map(Number)
  return ip.startsWith('172.') && second >= 16 && second <= 31
}

function detectLanIp() {
  const override = process.env.DSH_LAN_IP?.trim()
  if (override) return override

  const candidates = []
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      const family = address.family
      if (family !== 'IPv4' && family !== 4) continue
      if (address.internal) continue
      if (!isIPv4(address.address)) continue
      if (address.address.startsWith('127.') || address.address.startsWith('169.254.')) continue
      if (isDockerRange(address.address)) continue
      candidates.push(address.address)
    }
  }

  const rank = (ip) => (ip.startsWith('10.') ? 0 : ip.startsWith('192.168.') ? 1 : 2)
  candidates.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  if (candidates.length === 0) {
    fail('could not detect a LAN IPv4 address; set DSH_LAN_IP and DSH_HOST explicitly')
  }
  return candidates[0]
}

function mobileSettings() {
  const host = (process.env.DSH_HOST || process.env.DSH_LAN_IP || detectLanIp()).trim()
  if (!/^[A-Za-z0-9.-]+$/.test(host)) {
    fail('DSH_HOST must be an IPv4 address or an internal DNS name')
  }
  if (host === 'localhost' || host === '0.0.0.0') {
    fail('DSH_HOST must be a LAN/VPN address, not a loopback or wildcard address')
  }

  const lanIp = (process.env.DSH_LAN_IP || (isIPv4(host) ? host : detectLanIp())).trim()
  if (!isIPv4(lanIp)) fail('DSH_LAN_IP must be an IPv4 address')
  if (lanIp === '0.0.0.0' || lanIp.startsWith('127.') || lanIp.startsWith('169.254.')) {
    fail('DSH_LAN_IP must be a LAN/VPN address, not a loopback, link-local, or wildcard address')
  }
  if (isIPv4(host) && host !== lanIp) {
    fail('when DSH_HOST is an IPv4 address it must equal DSH_LAN_IP')
  }

  return {
    host,
    lanIp,
    env: {
      ...process.env,
      DSH_HOST: host,
      DSH_LAN_IP: lanIp,
      DSH_TRUSTED_HOST: host,
      DSH_PUBLIC_URL: `https://${host}:${MOBILE_PORT}`,
    },
  }
}

function waitForMobile(host, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const attempt = () => {
      const options = {
        hostname: host,
        port: Number(MOBILE_PORT),
        path: '/manifest.webmanifest',
        rejectUnauthorized: false,
        timeout: 3000,
      }
      // RFC 6066 forbids an IP literal in SNI. Caddy's default_sni covers
      // that case; add SNI only for a DNS name.
      if (!isIPv4(host)) options.servername = host
      const request = https.get(options, (response) => {
        response.resume()
        if (response.statusCode === 200) return resolve()
        retry()
      })
      request.on('error', retry)
      request.on('timeout', () => {
        request.destroy()
        retry()
      })
    }
    const retry = () => {
      if (Date.now() >= deadline) {
        reject(new Error(`the HTTPS ingress at https://${host}:${MOBILE_PORT} did not answer within ${timeoutMs}ms; run "node deploy/sandbox/sandbox.mjs mobile-logs"`))
        return
      }
      setTimeout(attempt, 500)
    }
    attempt()
  }).catch((error) => fail(error.message))
}

function exportRootCa() {
  mkdirSync(dirname(ROOT_CA), { recursive: true })
  docker(['cp', 'dsh-sandbox-caddy:/data/caddy/pki/authorities/local/root.crt', ROOT_CA])
  return ROOT_CA
}

function runOfflineTests() {
  const suites = [
    resolve(HERE, 'test'),
    resolve(REPO, 'plugins', 'dsh-plugin-admin', 'test'),
  ]
  const files = suites.flatMap((suite) =>
    readdirSync(suite)
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => resolve(suite, name)),
  )
  if (files.length === 0) fail('no offline test files were found')
  console.log(`running ${files.length} offline test files`)
  const result = spawnSync(process.execPath, ['--test', ...files], {
    cwd: REPO,
    encoding: 'utf8',
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error) fail(result.error.message)
  if (result.status !== 0) fail(`offline test suite failed with exit code ${result.status ?? 'unknown'}`)
}

function up() {
  compose(['up', '-d', '--build', '--wait'])
  printUrl(loginUrlFromLogs())
}

function smoke() {
  compose(['up', '-d', '--build', '--wait'])
  compose(['build', 'smoke'])
  compose(['run', '--rm', '--no-deps', 'smoke'])
}

function down() {
  // Stop the optional ingress first: its Caddy container joins the base
  // network, so removing the base project while it runs would fail.
  mobileCompose(['down', '--remove-orphans'], {
    capture: true,
    allowFailure: true,
    env: mobileManagementEnv(),
  })
  compose(['down', '-v', '--remove-orphans'])
}

async function mobile() {
  const { host, lanIp, env } = mobileSettings()
  console.log(`preparing the base sandbox for https://${host}:${MOBILE_PORT} (bind ${lanIp})`)
  compose(['up', '-d', '--build', '--wait'], { env })
  const token = loginTokenFromLogs()
  mobileCompose(['up', '-d', '--wait'], { env })
  await waitForMobile(host)
  const ca = exportRootCa()
  const base = `https://${host}:${MOBILE_PORT}`
  console.log('')
  console.log(`DSH mobile/PWA is ready: ${base}/?token=${token}`)
  console.log(`  login page:   ${base}/login/`)
  console.log(`  install page: ${base}/install/`)
  console.log(`  root CA:      ${ca}`)
  console.log('')
  console.log('Install and trust the root CA on each phone, then open the login page in Safari or Chrome.')
}

function mobileUrl() {
  const { host } = mobileSettings()
  printUrl(`https://${host}:${MOBILE_PORT}/?token=${loginTokenFromLogs(5000)}`)
}

function mobileCert() {
  const ca = exportRootCa()
  console.log(`wrote ${ca}`)
}

function mobileStatus() {
  mobileCompose(['ps'], { env: mobileManagementEnv() })
}

function mobileLogs(follow = false) {
  const args = ['logs', '--no-color', '--tail', '200']
  if (follow) args.push('--follow')
  args.push('caddy')
  mobileCompose(args, { env: mobileManagementEnv() })
}

function mobileDown() {
  mobileCompose(['down', '--remove-orphans'], { env: mobileManagementEnv() })
}

function lifecycle() {
  const result = spawnSync(process.execPath, [resolve(HERE, 'lifecycle.mjs')], {
    cwd: HERE,
    encoding: 'utf8',
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error) fail(result.error.message)
  if (result.status !== 0) fail(`seed lifecycle check failed with exit code ${result.status ?? 'unknown'}`)
}

function logs(follow = false) {
  const args = ['logs', '--no-color', '--tail', '200']
  if (follow) args.push('--follow')
  args.push('dsh')
  compose(args)
}

function status() {
  compose(['ps'])
}

function collect() {
  const output = compose(['logs', '--no-color'], { capture: true })
  const path = resolve(HERE, 'sandbox.log')
  writeFileSync(path, `${output}\n`)
  console.log(`wrote ${path}`)
}

function usage() {
  console.log(`Usage: node deploy/sandbox/sandbox.mjs <command>

Commands:
  up            Build the image, start the isolated sandbox, wait for health, and print the login URL
  smoke         Start the sandbox and run the Chromium smoke test
  lifecycle     Run the T4 seed lifecycle plus the T6 token-rotation check
  verify        Run the offline suites, destroy, start clean, run smoke, collect, run lifecycle, destroy
  down          Remove the sandbox containers, network, and test volume
  logs          Print the last 200 DSH log lines (--follow to stream)
  status        Show the sandbox compose status
  url           Print the host login URL from the current logs
  collect       Write all compose logs to deploy/sandbox/sandbox.log

  mobile        Build/start the base sandbox plus the LAN/VPN HTTPS PWA ingress
  mobile-url    Print the current HTTPS login URL
  mobile-cert   Export the Caddy internal root CA to .cache/sandbox-root-ca.crt
  mobile-status Show the mobile ingress compose status
  mobile-logs   Print the last 200 Caddy log lines (--follow to stream)
  mobile-down   Stop the HTTPS ingress (keeps the Caddy CA volume)

Environment:
  SANDBOX_PORT       Loopback host port (default 38080)
  NODE_IMAGE         Base image override for restricted networks
  SANDBOX_IMAGE_TAG  Base image tag (default 0.2.2-rc.5); lifecycle adds -upgrade
  DSH_LAN_IP         LAN/VPN IPv4 address to bind Caddy (default: auto-detect, prefers 10.x)
  DSH_HOST           Certificate/DNS name for the PWA (default: DSH_LAN_IP; use dsh.lan with internal DNS)
`)
}

const [command = 'help', ...rest] = process.argv.slice(2)

switch (command) {
  case 'up':
    up()
    break
  case 'smoke':
    smoke()
    break
  case 'lifecycle':
    lifecycle()
    break
  case 'verify':
    runOfflineTests()
    down()
    up()
    smoke()
    collect()
    down()
    lifecycle()
    console.log('sandbox verify passed; logs collected and all sandbox resources were removed')
    break
  case 'down':
    down()
    break
  case 'logs':
    logs(rest.includes('--follow') || rest.includes('-f'))
    break
  case 'status':
    status()
    break
  case 'url':
    printUrl(loginUrlFromLogs(5000))
    break
  case 'collect':
    collect()
    break
  case 'mobile':
    await mobile()
    break
  case 'mobile-url':
    mobileUrl()
    break
  case 'mobile-cert':
    mobileCert()
    break
  case 'mobile-status':
    mobileStatus()
    break
  case 'mobile-logs':
    mobileLogs(rest.includes('--follow') || rest.includes('-f'))
    break
  case 'mobile-down':
    mobileDown()
    break
  case 'help':
  case '--help':
  case '-h':
    usage()
    break
  default:
    usage()
    fail(`unknown command: ${command}`)
}