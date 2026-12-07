// #36 measurement: ramp N fresh instances in parallel under cgroup limits,
// sample docker stats through ramp + idle, write JSON + Markdown report.
// Usage: node measure.mjs [--count 10] [--prefix u] [--memory 1g] [--cpus 1] [--idle 60]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { docker } from './lib/docker.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const PROVISIONER = process.env.PROVISIONER_URL || 'http://127.0.0.1:38099'
const TOKEN = fs.readFileSync(path.join(ROOT, 'runtime', 'provisioner.token'), 'utf8').trim()

const argv = process.argv.slice(2)
const flag = (name, dflt) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}
const COUNT = Number(flag('count', '10'))
const PREFIX = flag('prefix', 'u')
const MEMORY = flag('memory', '1g')
const CPUS = flag('cpus', '1')
const IDLE_S = Number(flag('idle', '60'))
const users = Array.from({ length: COUNT }, (_, i) => PREFIX + String(i + 1).padStart(2, '0'))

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function parseMem(s) {
  const m = /^([\d.]+)\s*(B|KiB|MiB|GiB)/.exec(String(s || '').split('/')[0].trim())
  if (!m) return null
  const n = Number(m[1])
  return { B: n / 1048576, KiB: n / 1024, MiB: n, GiB: n * 1024 }[m[2]]
}

const info = await docker(['info', '--format', '{{.NCPU}} {{.MemTotal}}'])
const [ncpu, memTotal] = info.trim().split(/\s+/)
console.log(`docker VM: CPUs=${ncpu} Mem=${(Number(memTotal) / 1073741824).toFixed(2)}GiB`)
console.log(`ramp ${COUNT} instances (${users[0]}..${users[COUNT - 1]}) memory=${MEMORY} cpus=${CPUS} idle=${IDLE_S}s`)

// Fresh volumes: purge any previous measurement instances (prototype-only).
for (const u of users) {
  try { await api(`/instances/${u}/purge`, {}) } catch {}
}

const t0 = Date.now()
const samples = []
let sampling = true
async function sampler() {
  while (sampling) {
    const t = Date.now() - t0
    try {
      const out = await docker(['stats', '--no-stream', '--format', '{{json .}}'])
      const rows = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        .filter((r) => r.Name.startsWith('dsh-life-'))
        .map((r) => ({ name: r.Name, memMiB: parseMem(r.MemUsage), cpu: r.CPUPerc }))
      samples.push({ t, rows })
    } catch (e) {
      samples.push({ t, error: String(e.message || e) })
    }
    await sleep(2000)
  }
}
const samplerDone = sampler()

// Parallel ramp: provisioner serializes only port/state sections.
const results = await Promise.all(users.map(async (u) => {
  try {
    const inst = await api('/instances', { user: u, memory: MEMORY, cpus: CPUS })
    return { user: u, ok: true, port: inst.port, bootMs: inst.bootMs, provisionMs: inst.provisionMs }
  } catch (e) {
    return { user: u, ok: false, error: String(e.message || e) }
  }
}))
const rampMs = Date.now() - t0
console.log(`ramp wall time: ${(rampMs / 1000).toFixed(1)}s; ok=${results.filter((r) => r.ok).length}/${COUNT}`)

await sleep(IDLE_S * 1000)
sampling = false
await samplerDone

// Idle = samples after ramp + 10s settle; per-instance mean of last 10 samples.
const idleSamples = samples.filter((s) => s.rows && s.t > rampMs + 10000)
const tail = idleSamples.slice(-10)
const perInstance = results.filter((r) => r.ok).map((r) => {
  const name = 'dsh-life-' + r.user
  const vals = tail.map((s) => s.rows.find((x) => x.name === name)?.memMiB).filter((v) => v != null)
  const idleMiB = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null
  return { ...r, idleMiB: idleMiB != null ? Math.round(idleMiB * 10) / 10 : null }
})
const totals = samples.filter((s) => s.rows).map((s) => ({ t: s.t, totalMiB: s.rows.reduce((a, x) => a + (x.memMiB || 0), 0) }))
const peak = totals.reduce((a, b) => (b.totalMiB > a.totalMiB ? b : a), { t: 0, totalMiB: 0 })
const idleTotal = perInstance.reduce((a, x) => a + (x.idleMiB || 0), 0)
const boots = perInstance.map((x) => x.bootMs).filter((v) => v != null)
const summary = {
  count: COUNT, ok: perInstance.length, memory: MEMORY, cpus: CPUS, idleS: IDLE_S,
  vm: { ncpu: Number(ncpu), memGiB: Math.round(Number(memTotal) / 1073741824 * 100) / 100 },
  rampWallMs: rampMs,
  bootMs: boots.length ? { min: Math.min(...boots), max: Math.max(...boots), avg: Math.round(boots.reduce((a, b) => a + b, 0) / boots.length) } : null,
  idleTotalMiB: Math.round(idleTotal), idleAvgMiB: perInstance.length ? Math.round(idleTotal / perInstance.length) : null,
  peakTotalMiB: Math.round(peak.totalMiB), peakAtMs: peak.t,
}
const ts = new Date().toISOString().replace(/[:.]/g, '-')
const dir = path.join(ROOT, 'runtime', 'measurements')
fs.mkdirSync(dir, { recursive: true })
const report = { ts: new Date().toISOString(), params: { COUNT, PREFIX, MEMORY, CPUS, IDLE_S }, summary, instances: perInstance, failures: results.filter((r) => !r.ok), samples }
fs.writeFileSync(path.join(dir, `measure-${ts}.json`), JSON.stringify(report, null, 2))
const md = [
  `# #36 ramp measurement ${new Date().toISOString()}`,
  `- VM: ${summary.vm.ncpu} vCPU / ${summary.vm.memGiB} GiB; limits per instance: memory=${MEMORY} cpus=${CPUS}`,
  `- ramp: ${summary.ok}/${COUNT} healthy, wall ${(rampMs / 1000).toFixed(1)}s`,
  `- boot (start→healthy): min ${summary.bootMs?.min}ms / avg ${summary.bootMs?.avg}ms / max ${summary.bootMs?.max}ms`,
  `- idle total: ${summary.idleTotalMiB} MiB (avg ${summary.idleAvgMiB} MiB/instance); peak total: ${summary.peakTotalMiB} MiB @ ${(peak.t / 1000).toFixed(1)}s`,
  '',
  `| user | port | boot ms | provision ms | idle MiB |`,
  `|---|---|---|---|---|`,
  ...perInstance.map((x) => `| ${x.user} | ${x.port} | ${x.bootMs} | ${x.provisionMs} | ${x.idleMiB} |`),
  ...results.filter((r) => !r.ok).map((x) => `| ${x.user} | FAILED | | | ${x.error} |`),
].join('\n')
fs.writeFileSync(path.join(dir, `measure-${ts}.md`), md + '\n')
console.log(md)
console.log(`report: runtime/measurements/measure-${ts}.json`)
