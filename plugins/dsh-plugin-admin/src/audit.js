/** Append-only JSONL audit trail for accepted plugin admin operations. */

import { createHash } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const AUDIT_LOG_ENV = 'DSH_PLUGIN_ADMIN_AUDIT_LOG'
const DEFAULT_FILE = 'plugin-admin-audit.jsonl'

/** Resolve the audit log path: an explicit override wins, then DSH_HOME, then HOME. */
export function resolveAuditFile(env) {
  const explicit = env[AUDIT_LOG_ENV]
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()

  const home = env.DSH_HOME
  if (typeof home === 'string' && home.trim() !== '') return join(home.trim(), DEFAULT_FILE)

  return join(homedir(), DEFAULT_FILE)
}

/** Identify an authenticated actor without retaining the token itself. */
export function actorFingerprint(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 16)
}

/** Shape one toggle outcome into its audit record. */
export function toggleRecord({
  route,
  entryId,
  from,
  to,
  changed,
  application,
  restartReason,
  actor,
}) {
  return {
    event: 'toggle',
    route,
    entryId,
    from,
    to,
    changed,
    application,
    restartReason: restartReason ?? null,
    result: application === 'failed' || application === 'cancelled' ? 'failed' : 'accepted',
    actor,
  }
}

/**
 * Serialized best-effort append. Writes are chained so records keep request
 * order, and a failed write never poisons the writes that follow it.
 */
export function createAuditLog({ file }) {
  let chain = Promise.resolve()
  let directoryReady = false

  return {
    append(record) {
      const entry = { time: new Date().toISOString(), ...record }
      const line = `${JSON.stringify(entry)}\n`
      const write = chain.then(async () => {
        if (!directoryReady) {
          await mkdir(dirname(file), { recursive: true, mode: 0o700 })
          directoryReady = true
        }
        await appendFile(file, line, { encoding: 'utf8', mode: 0o600 })
      })
      chain = write.catch(() => {})
      return write
    },
  }
}
