/** Append-only JSONL audit trail for accepted plugin admin operations. */

import { createHash } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const AUDIT_LOG_ENV = 'DSH_PLUGIN_ADMIN_AUDIT_LOG'
const DEFAULT_DIR = 'logs'
const DEFAULT_PREFIX = 'plugin-admin-audit'

/**
 * Resolve the audit log path: an explicit override wins; otherwise the default
 * is a per-UTC-day file under DSH_HOME/logs (or HOME/logs when DSH_HOME is
 * unset), as required by the v1 spec.
 */
export function resolveAuditFile(env, date = new Date()) {
  const explicit = env[AUDIT_LOG_ENV]
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()

  const home = env.DSH_HOME
  const directory = join(
    typeof home === 'string' && home.trim() !== '' ? home.trim() : homedir(),
    DEFAULT_DIR,
  )
  return join(directory, `${DEFAULT_PREFIX}-${date.toISOString().slice(0, 10)}.jsonl`)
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
 *
 * `file` may be a path or a function of the append time. The function form is
 * what makes the default per-day file roll over without a restart.
 */
export function createAuditLog({ file, now = () => new Date() }) {
  let chain = Promise.resolve()
  const preparedDirectories = new Set()
  const fileFor = typeof file === 'function' ? file : () => file

  return {
    append(record) {
      const at = now()
      const entry = { time: at.toISOString(), ...record }
      const line = `${JSON.stringify(entry)}\n`
      const write = chain.then(async () => {
        const target = fileFor(at)
        const directory = dirname(target)
        if (!preparedDirectories.has(directory)) {
          await mkdir(directory, { recursive: true, mode: 0o700 })
          preparedDirectories.add(directory)
        }
        await appendFile(target, line, { encoding: 'utf8', mode: 0o600 })
      })
      chain = write.catch(() => {})
      return write
    },
  }
}
