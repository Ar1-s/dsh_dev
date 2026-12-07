// Prototype state: runtime/state.json + append-only exchange ledger.
// Production truth lives in Postgres (instances / exchange_ledger); this file
// stands in for it so the prototype has zero database dependencies.
import fs from 'node:fs'
import path from 'node:path'

export function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { portMin: 38101, portMax: 38199, instances: {} }
  }
}

export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
  fs.renameSync(tmp, file)
}

// Lifetime-stable ports: destroyed instances keep their port reserved, so a
// rebuild returns to the same authority and old cookies stay valid.
export function allocatePort(state) {
  const used = new Set(Object.values(state.instances).map((i) => i.port))
  for (let p = state.portMin; p <= state.portMax; p++) {
    if (!used.has(p)) return p
  }
  throw new Error(`no free port in ${state.portMin}-${state.portMax}`)
}

export function appendLedger(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(row) + '\n')
}
