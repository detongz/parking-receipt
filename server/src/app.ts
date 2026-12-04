import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getConnInfo } from '@hono/node-server/conninfo'
import { z } from 'zod'
import { parking, Problem } from './parking.ts'
import { digest, extractReceipt, orderKey, plateKey, prepareImage, validOrder, validPlate } from './receipt.ts'
import { demoImage } from './providers.ts'

type Env = { Variables: { user: string } }
type Options = {
  db: DatabaseSync
  adminToken: string
  gatewayToken: string
  posToken?: string
  demo: boolean
  login: (code: string) => Promise<string>
  ocr: (image: Buffer) => Promise<string[]>
  clock?: () => number
}
const HOUR = 3_600_000
const MAX_FILE = 5 * 1024 * 1024
const order = z.string().transform(orderKey).pipe(z.string().regex(validOrder))
const plate = z.string().transform(plateKey).pipe(z.string().regex(validPlate, '请输入有效的中国大陆车牌'))
const id = z.string().trim().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const event = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/)
const money = z.number().int().min(0).max(99_999_999)
const time = z.number().int().min(946684800000).max(4102444800000)
const posOrder = z.object({ merchant_id: id, order_no: order, cents: money, purchased_at: time, state: z.enum(['paid', 'void']) })
const facts = z.object({ merchantId: id, orderNo: order, cents: money, purchasedAt: time })
const review = z.discriminatedUnion('approve', [
  z.object({ approve: z.literal(true), note: z.string().trim().min(4).max(160), facts }),
  z.object({ approve: z.literal(false), note: z.string().trim().min(4).max(160) })
])

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input)
  if (!result.success) throw new Problem(400, result.error.issues[0]?.message ?? '请求格式有误')
  return result.data
}
async function json<T>(context: Context, schema: z.ZodType<T>) {
  if (!context.req.header('content-type')?.startsWith('application/json')) throw new Problem(400, '请使用 JSON 请求')
  const data: unknown = await context.req.json().catch(() => { throw new Problem(400, 'JSON 请求格式有误') })
  return parse(schema, data)
}
function authorize(context: Context, token: string) {
  const provided = context.req.header('authorization') ?? ''
  if (!timingSafeEqual(Buffer.from(digest(provided)), Buffer.from(digest('Bearer ' + token)))) throw new Problem(401, '身份验证失败')
}

export function makeApp(options: Options) {
  const { db } = options
  const clock = options.clock ?? Date.now
  const service = parking(db, clock)
  const app = new Hono<Env>()
  const samples = new Map<string, { user: string; lines: string[]; expires: number }>()
  if (options.demo) service.saveMerchant({ id: 'demo-coffee', name: '街角咖啡', aliases: [] })
  const small = bodyLimit({ maxSize: 16_384, onError: c => c.json({ error: '请求体太大' }, 413) })

  function rate(key: string, limit: number, period: number) {
    const now = clock()
    const row = db.prepare(`INSERT INTO rate_limits VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET
      hits=CASE WHEN expires<=? THEN 1 ELSE hits+1 END,
      expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING hits`).get(key, now + period, now, now)
    if (Number(row?.hits) > limit) throw new Problem(429, '操作过于频繁，请稍后再试')
  }

  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    await next()
  })
  app.onError((error, c) => {
    if (error instanceof Problem) return c.json({ error: error.message }, error.status)
    console.error('Unexpected request error', error.name)
    return c.json({ error: '服务暂时不可用' }, 500)
  })
  app.get('/health', c => c.json({ status: 'ok' }))
  app.get('/api/rules', c => c.json(service.rules()))
  app.post('/api/login', small, async c => {
    let address = 'local'
    try { address = getConnInfo(c).remote.address ?? 'local' } catch { /* app.request in tests */ }
    rate('login:' + address, 200, 10 * 60_000)
    const { code } = await json(c, z.object({ code: z.string().min(1).max(160) }))
    const openid = options.demo && code === 'demo' ? 'demo:' + randomUUID() : await options.login(code)
    const user = db.prepare(`INSERT INTO users(id,wechat_id) VALUES(?,?) ON CONFLICT(wechat_id)
      DO UPDATE SET wechat_id=excluded.wechat_id RETURNING id`).get(randomUUID(), openid)
    const token = randomBytes(32).toString('hex')
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(digest(token), user!.id, clock() + 7 * 24 * HOUR)
    return c.json({ token })
  })
  app.use('/api/me/*', async (c, next) => {
    const match = c.req.header('authorization')?.match(/^Bearer ([a-f0-9]{64})$/)
    const row = match && db.prepare('SELECT user_id FROM sessions WHERE token=? AND expires>?').get(digest(match[1]), clock())
    if (!row) throw new Problem(401, '请重新登录')
    c.set('user', String(row.user_id))
    await next()
  })
  app.get('/api/me/receipts', c => c.json({ receipts: service.history(c.var.user) }))
  if (options.demo) app.get('/api/me/sample.png', async c => {
    rate('sample:' + c.var.user, 10, HOUR)
    const sample = await demoImage(clock())
    service.saveOrder({ merchant_id: 'demo-coffee', order_no: sample.order, cents: 3600, purchased_at: sample.at, state: 'paid' })
    samples.set(sample.hash, { user: c.var.user, lines: sample.lines, expires: clock() + 15 * 60_000 })
    return c.body(new Uint8Array(sample.image), 200, { 'Content-Type': 'image/png' })
  })
  app.post('/api/me/receipts', bodyLimit({
    maxSize: MAX_FILE + 32_768, onError: c => c.json({ error: '图片不能超过 5 MB' }, 413)
  }), async c => {
    const form = await c.req.raw.formData().catch(() => { throw new Problem(400, '请提交照片和车牌') })
    const number = parse(plate, form.get('plate'))
    const file = form.get('photo')
    if (!(file instanceof File) || !file.size) throw new Problem(400, '请选择小票照片')
    if (file.size > MAX_FILE) throw new Problem(413, '图片不能超过 5 MB')
    const bytes = Buffer.from(await file.arrayBuffer())
    const exact = digest(bytes)
    const previous = service.checkReuse(exact, c.var.user)
    if (previous) {
      if (previous.plate !== number) throw new Problem(409, '这张小票已绑定其他车牌')
      return c.json(previous)
    }
    rate('upload:' + c.var.user, 12, HOUR)
    const image = await prepareImage(bytes).catch(() => { throw new Problem(400, '请上传可读取的 JPG 或 PNG 小票照片') })
    const sample = samples.get(exact)
    const lines = sample && sample.user === c.var.user && sample.expires > clock()
      ? sample.lines : await options.ocr(image.preview)
    if (lines.length === 0) throw new Problem(400, '没能读到文字，请拍清晰的完整小票再试')
    return c.json(service.submit(c.var.user, number, { ...image, exact }, lines, extractReceipt(lines, service.merchants())), 201)
  })

  app.get('/admin', c => {
    c.header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    return c.html(readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8'))
  })
  for (const [file, mime] of [['admin.js', 'text/javascript'], ['admin.css', 'text/css']]) {
    app.get('/' + file, c => c.body(readFileSync(new URL('../public/' + file, import.meta.url), 'utf8'), 200, { 'Content-Type': mime }))
  }
  app.use('/api/admin/*', async (c, next) => { authorize(c, options.adminToken); await next() })
  app.use('/api/admin/*', small)
  app.get('/api/admin/queue', c => c.json({ receipts: db.prepare(`SELECT id,plate,merchant_id,order_no,cents,purchased_at,submitted,reason,ocr
    FROM receipts WHERE status='pending' ORDER BY submitted LIMIT 100`).all(), merchants: service.merchants(), rules: service.rules() }))
  app.get('/api/admin/receipts/:id/photo', c => {
    const row = db.prepare(`SELECT preview FROM receipts WHERE id=? AND status='pending'`).get(c.req.param('id'))
    if (!(row?.preview instanceof Uint8Array)) throw new Problem(404, '审核照片不可用')
    return c.body(new Uint8Array(row.preview), 200, { 'Content-Type': 'image/jpeg' })
  })
  app.post('/api/admin/receipts/:id/review', async c => c.json(service.review(c.req.param('id'), await json(c, review))))
  app.put('/api/admin/rules', async c => c.json(service.saveRules(await json(c, z.object({
    min_cents: money.min(1), benefit_minutes: z.number().int().min(1).max(720),
    daily_limit: z.number().int().min(1).max(20), receipt_max_hours: z.number().int().min(1).max(48)
  })))))
  app.put('/api/admin/merchants/:id', async c => {
    const merchant = await json(c, z.object({ name: z.string().trim().min(1).max(100), aliases: z.array(z.string().trim().min(1).max(100)).max(30) }))
    service.saveMerchant({ ...merchant, id: parse(id, c.req.param('id')) })
    return c.json({ ok: true })
  })
  const saveOrder = async (c: Context) => {
    service.saveOrder(await json(c, posOrder))
    return c.json({ ok: true })
  }
  app.put('/api/admin/pos-orders', saveOrder)
  if (options.posToken) {
    const posToken = options.posToken
    app.use('/api/pos/*', async (c, next) => { authorize(c, posToken); await next() })
    app.put('/api/pos/orders', small, saveOrder)
  }
  app.use('/api/gateway/*', async (c, next) => { authorize(c, options.gatewayToken); await next() })
  app.use('/api/gateway/*', small)
  app.post('/api/gateway/reserve', async c => {
    const input = await json(c, z.object({ eventId: event, plate }))
    return c.json(service.reserve(input.eventId, input.plate))
  })
  app.post('/api/gateway/complete', async c => {
    const input = await json(c, z.object({ eventId: event, outcome: z.enum(['used', 'released']) }))
    return c.json(service.complete(input.eventId, input.outcome))
  })
  function purge() {
    for (const [hash, sample] of samples) if (sample.expires <= clock()) samples.delete(hash)
    service.purge()
  }
  return { app, purge }
}
