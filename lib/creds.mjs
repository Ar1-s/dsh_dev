// Browser-session credential pre-write + offline cookie signing.
// Recipe verified against DSH 0.2.2-rc.5 browser-auth.ts (research note
// research/dsh-rc5-seams.md @f6a8a8d, section 2).
import crypto from 'node:crypto'

export const newSecret = () => crypto.randomBytes(32).toString('base64url')

export function credentialsYaml(secret) {
  return [
    'version: 1',
    'records:',
    '  client-connection/browser-session:',
    '    kind: grant',
    '    payload:',
    '      version: 1',
    `      secret: ${secret}`,
    '',
  ].join('\n')
}

export function signCookie(secretB64, authority, ttlMs = 30 * 24 * 3600 * 1000) {
  const secret = Buffer.from(secretB64, 'base64url')
  const issuedAt = Date.now()
  const expiresAt = issuedAt + ttlMs
  const body = Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt })).toString('base64url')
  const name = 'dsh-auth-' + crypto.createHash('sha256').update(authority).digest('base64url')
  const value = 'v1.' + body + '.' + crypto.createHmac('sha256', secret).update(body).digest('base64url')
  const setCookie = `${name}=${value}; Max-Age=${Math.floor(ttlMs / 1000)}; Path=/; HttpOnly; SameSite=Strict`
  return { name, value, setCookie, issuedAt, expiresAt }
}
