import { ADMIN_PATH, createAdminFetchHandler } from './src/admin-api.js'

export const name = '@local/dsh-plugin-admin'
export const inject = ['connection', 'pluginManager']

export function apply(ctx) {
  const handler = createAdminFetchHandler({
    pluginManager: ctx.pluginManager,
    env: process.env,
  })

  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: ADMIN_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => handler(request),
      }),
    'plugin-admin: read-only admin route',
  )
}
