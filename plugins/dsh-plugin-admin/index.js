import { ADMIN_PATH, TOGGLE_PATH, createAdminFetchHandler } from './src/admin-api.js'
import { createAuditLog, resolveAuditFile } from './src/audit.js'

export const name = '@local/dsh-plugin-admin'
export const inject = ['connection', 'pluginManager']

export function apply(ctx) {
  const handler = createAdminFetchHandler({
    pluginManager: ctx.pluginManager,
    env: process.env,
    audit: createAuditLog({ file: (at) => resolveAuditFile(process.env, at) }),
  })

  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: ADMIN_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => handler.list(request),
      }),
    'plugin-admin: plugin list route',
  )

  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: TOGGLE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => handler.toggle(request),
      }),
    'plugin-admin: single-row toggle route',
  )
}
