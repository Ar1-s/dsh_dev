// #36 prototype lifecycle CLI — talks to the provisioner API.
// Usage: node lifecycle.mjs <command> [user] [--memory 1g] [--cpus 1] [--role user]
//   create|start|stop|destroy|rebuild|kill|purge <user>
//   list | consistency | replay
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const PROVISIONER = process.env.PROVISIONER_URL || 'http://127.0.0.1:38099'
const TOKEN = fs.readFileSync(path.join(ROOT, 'runtime', 'provisioner.token'), 'utf8').trim()

const argv = process.argv.slice(2)
const cmd = argv[0]
const user = argv[1] && !argv[1].startsWith('--') ? argv[1] : undefined
const flag = (name, dflt) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}

async function api(pathname, body) {
  const res = await fetch(PROVISIONER + pathname, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-provisioner-token': TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${pathname}: ${data.error || res.status}`)
  return data
}

const single = ['start', 'stop', 'destroy', 'rebuild', 'kill', 'purge']
let out
if (cmd === 'create') {
  if (!user) throw new Error('usage: lifecycle.mjs create <user> [--memory 1g] [--cpus 1] [--role user]')
  out = await api('/instances', { user, memory: flag('memory', '1g'), cpus: flag('cpus', '1'), role: flag('role', 'user') })
} else if (single.includes(cmd)) {
  if (!user) throw new Error(`usage: lifecycle.mjs ${cmd} <user>`)
  out = await api(`/instances/${user}/${cmd}`, {})
} else if (cmd === 'list') {
  out = await api('/instances')
} else if (cmd === 'consistency') {
  out = await api('/consistency')
} else if (cmd === 'replay') {
  out = await api('/replay', {})
} else {
  throw new Error(`unknown command: ${cmd}`)
}
console.log(JSON.stringify(out, null, 2))
