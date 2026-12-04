import { test } from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { makeApp } from '../src/app.ts'
import { openDatabase } from '../src/database.ts'
import { extractReceipt, localTimestamp } from '../src/receipt.ts'

const purchased = '2026-12-04 12:04:08'
const now = Date.parse('2026-12-04T12:06:00+08:00')
const merchants = [{ id: 'coffee', name: '街角咖啡', aliases: ['街角咖啡 A 店'] }]

test('extracts time, merchant aliases, actual payments and order IDs conservatively', () => {
  const base = ['街角咖啡 A 店', '小计：45.00', '订单号：', 'ＡＢ－１２３', purchased, '实付金额：¥36.5']
  assert.deepEqual(extractReceipt(base, merchants),
    { merchantId: 'coffee', orderNo: 'AB-123', purchasedAt: now - 112_000, cents: 3650 })
  assert.equal(extractReceipt([...base, '实收：35.00'], merchants).cents, null)
  assert.equal(extractReceipt(['优惠前合计：88'], merchants).cents, null)
  assert.equal(localTimestamp('2026-02-30 09:00:00'), null)
})

function fixture() {
  const db = openDatabase(':memory:')
  const mode = { order: 'SALE-001', cents: 3600 }
  const app = makeApp({
    db, adminToken: 'test-admin', gatewayToken: 'test-gateway', posToken: 'test-pos', demo: false, clock: () => now,
    login: async code => code, ocr: async () => ['街角咖啡', '订单号：' + mode.order, purchased, '实付：' + (mode.cents / 100).toFixed(2)]
  }).app
  async function call(url: string, token = '', method = 'GET', payload?: object | FormData) {
    const headers = new Headers()
    if (token) headers.set('Authorization', 'Bearer ' + token)
    if (payload && !(payload instanceof FormData)) headers.set('Content-Type', 'application/json')
    const response = await app.request(url, { method, headers, body: payload instanceof FormData ? payload : payload ? JSON.stringify(payload) : undefined })
    return { response, body: await response.json() }
  }
  const login = async (code: string) => (await call('/api/login', '', 'POST', { code })).body.token as string
  const seedMerchant = () => call('/api/admin/merchants/coffee', 'test-admin', 'PUT', { name: '街角咖啡', aliases: [] })
  const seedOrder = (state = 'paid') => call('/api/pos/orders', 'test-pos', 'PUT', {
    merchant_id: 'coffee', order_no: mode.order, cents: 3600, purchased_at: now - 112_000, state
  })
  async function upload(user: string, shade: string, plate = '桂A12345') {
    const photo = await sharp({ create: { width: 100, height: 60, channels: 3, background: shade } }).png().toBuffer()
    const form = new FormData()
    form.set('plate', plate)
    form.set('photo', new File([new Uint8Array(photo)], 'receipt.png', { type: 'image/png' }))
    return call('/api/me/receipts', user, 'POST', form)
  }
  const reserve = (eventId: string, plate = '桂A12345') => call('/api/gateway/reserve', 'test-gateway', 'POST', { eventId, plate })
  const complete = (eventId: string, outcome: string) => call('/api/gateway/complete', 'test-gateway', 'POST', { eventId, outcome })
  return { app, call, login, seedMerchant, seedOrder, upload, reserve, complete, mode, db }
}

test('auth, upload retry, cross-user duplicates, daily plate cap, idempotent exit reservation and completion', async () => {
  const f = fixture()
  assert.equal((await f.call('/api/me/receipts')).response.status, 401)
  assert.equal((await f.seedMerchant()).response.status, 200)
  assert.equal((await f.seedOrder()).response.status, 200)
  const user = await f.login('user-1')
  const other = await f.login('user-2')
  const first = await f.upload(user, '#ffffff')
  assert.equal(first.body.status, 'issued')
  assert.equal(first.body.minutes, 120)
  assert.equal(first.body.expires_at, Date.parse('2026-12-05T00:00:00+08:00'))
  assert.equal((await f.upload(user, '#ffffff')).body.id, first.body.id)
  assert.equal((await f.upload(user, '#ffffff', '桂A22222')).response.status, 409)
  assert.equal((await f.upload(other, '#ffffff')).response.status, 409)
  assert.deepEqual((await f.call('/api/me/receipts', other)).body.receipts, [])

  const reservations = await Promise.all([f.reserve('exit-1'), f.reserve('exit-2')])
  const reserved = reservations.find(result => result.body.state === 'reserved')!
  const empty = reservations.find(result => result.body.state === 'empty')!
  const event = reserved.body.event_id
  assert.equal(empty.body.voucher_id, null)
  assert.deepEqual((await f.reserve(event)).body, reserved.body)
  assert.equal((await f.reserve(event, '桂A23456')).response.status, 409)
  assert.equal((await f.complete(event, 'used')).body.state, 'used')
  assert.equal((await f.complete(event, 'used')).body.state, 'used')
  assert.equal((await f.complete(event, 'released')).response.status, 409)

  f.mode.order = 'SALE-002'
  await f.seedOrder()
  assert.equal((await f.upload(other, '#dddddd')).body.status, 'issued')
  f.mode.order = 'SALE-003'
  await f.seedOrder()
  const capped = await f.upload(user, '#999999')
  assert.equal(capped.body.status, 'rejected')
  assert.match(capped.body.reason, /上限/)
})

test('POS mismatch routes to review and reviewed or repeated orders cannot produce two coupons', async () => {
  const f = fixture()
  await f.seedMerchant()
  await f.seedOrder()
  const user = await f.login('user')
  f.mode.cents = 9900
  const pending = await f.upload(user, '#ffffff')
  assert.equal(pending.body.status, 'pending')
  const path = '/api/admin/receipts/' + pending.body.id
  const photo = await f.app.request(path + '/photo', { headers: { Authorization: 'Bearer test-admin' } })
  assert.equal(photo.headers.get('content-type'), 'image/jpeg')
  const facts = { merchantId: 'coffee', orderNo: f.mode.order, cents: 9900, purchasedAt: now - 112_000 }
  const decide = (cents: number) => f.call(path + '/review', 'test-admin', 'POST', { approve: true, note: '已对照商户原始订单', facts: { ...facts, cents } })
  assert.equal((await decide(9900)).response.status, 409)
  assert.equal((await decide(3600)).body.status, 'issued')
  assert.equal((await decide(3600)).response.status, 409)
  const after = await f.app.request(path + '/photo', { headers: { Authorization: 'Bearer test-admin' } })
  assert.equal(after.status, 404)
  f.mode.cents = 3600
  const repeated = await f.upload(user, '#eeeeee')
  assert.notEqual(repeated.body.status, 'issued')
  assert.equal(Number(f.db.prepare('SELECT count(*) AS n FROM vouchers').get()?.n), 1)
  await f.seedOrder('void')
  const history = await f.call('/api/me/receipts', user)
  assert.equal(history.body.receipts.find((item: { id: string }) => item.id === pending.body.id).voucher_state, 'void')
  assert.equal((await f.reserve('voided-exit')).body.state, 'empty')
})

test('demo generates a previewable example and passes it through the real multipart flow', async () => {
  const { app } = makeApp({ db: openDatabase(':memory:'), demo: true, clock: () => now,
    adminToken: 'test-admin', gatewayToken: 'test-gateway',
    login: async () => { throw new Error('unused') }, ocr: async () => { throw new Error('unused') }
  })
  const login = await app.request('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"code":"demo"}' })
  const { token } = await login.json()
  const headers = { Authorization: 'Bearer ' + token }
  const sample = await app.request('/api/me/sample.png', { headers })
  assert.equal(sample.status, 200)
  const form = new FormData()
  form.set('plate', '桂A12345')
  form.set('photo', new File([await sample.arrayBuffer()], 'example.png'))
  const receipt = await app.request('/api/me/receipts', { method: 'POST', headers, body: form })
  assert.equal(receipt.status, 201)
  assert.equal((await receipt.json()).status, 'issued')
})

test('an unsuccessful gate release can be retried with a new event without double spending', async () => {
  const f = fixture()
  await f.seedMerchant()
  await f.seedOrder()
  const user = await f.login('owner')
  await f.upload(user, '#eeeeee')
  const held = await f.reserve('first-attempt')
  assert.equal(held.body.state, 'reserved')
  assert.equal((await f.complete('first-attempt', 'released')).body.state, 'released')
  assert.equal((await f.reserve('first-attempt')).body.state, 'released')
  const next = await f.reserve('next-attempt')
  assert.equal(next.body.voucher_id, held.body.voucher_id)
  assert.equal(next.body.state, 'reserved')
})
