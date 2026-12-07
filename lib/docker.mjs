// Thin docker CLI wrapper for the #36 prototype control plane.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const pexec = promisify(execFile)

export async function docker(args, { timeout = 240000 } = {}) {
  const { stdout } = await pexec('docker', args, { timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  return stdout
}

export async function dockerJson(args) {
  return JSON.parse(await docker(args))
}

export async function inspect(name) {
  const arr = await dockerJson(['inspect', name])
  return arr[0]
}

export async function containerState(name) {
  try {
    const i = await inspect(name)
    return i.State?.Health?.Status ?? i.State?.Status ?? 'unknown'
  } catch {
    return 'missing'
  }
}

export async function waitHealthy(name, timeoutMs = 240000) {
  const t0 = Date.now()
  let last = 'missing'
  while (Date.now() - t0 < timeoutMs) {
    last = await containerState(name)
    if (last === 'healthy') return { ok: true, ms: Date.now() - t0 }
    if (last === 'exited' || last === 'dead' || last === 'missing') {
      throw new Error(`container ${name} went ${last} while waiting for healthy`)
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`container ${name} not healthy after ${timeoutMs}ms (last=${last})`)
}
