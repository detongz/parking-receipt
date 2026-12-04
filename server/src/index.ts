import { serve } from '@hono/node-server'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { makeApp } from './app.ts'
import { openDatabase } from './database.ts'
import { Problem } from './parking.ts'
import { tencentOcr, wechatLogin } from './providers.ts'

const demo = process.env.DEMO_MODE === 'true'
function required(name: string, demoDefault?: string) {
  const value = process.env[name] || (demo ? demoDefault : undefined)
  if (!value) throw new Error('Missing environment variable ' + name)
  return value
}
const adminToken = required('ADMIN_TOKEN', 'local-demo-admin')
const gatewayToken = required('GATEWAY_TOKEN', 'local-demo-gateway')
const posToken = process.env.POS_TOKEN
const tokens = [adminToken, gatewayToken, ...(posToken ? [posToken] : [])]
if (!demo && (tokens.some(value => value.length < 32) || new Set(tokens).size !== tokens.length)) {
  throw new Error('Use distinct secrets with at least 32 characters for ADMIN_TOKEN, GATEWAY_TOKEN and optional POS_TOKEN')
}
const path = resolve(process.env.DB_PATH || (demo ? '../data/demo.sqlite' : '../data/parking.sqlite'))
mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
const { app, purge } = makeApp({
  db: openDatabase(path), demo, adminToken, gatewayToken, posToken,
  login: demo ? async () => { throw new Problem(401, '此环境仅支持演示登录') }
    : wechatLogin(required('WECHAT_APP_ID'), required('WECHAT_APP_SECRET')),
  ocr: demo ? async () => { throw new Problem(400, '演示环境请使用示例小票') }
    : tencentOcr(required('TENCENT_SECRET_ID'), required('TENCENT_SECRET_KEY'))
})
purge()
setInterval(purge, 15 * 60_000).unref()
const host = demo ? '127.0.0.1' : process.env.HOST || '127.0.0.1'
const port = Number(process.env.PORT || 8787)
serve({ fetch: app.fetch, hostname: host, port }, info => console.log('Parking receipt API at http://' + host + ':' + info.port))
