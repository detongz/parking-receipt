import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './database.ts'
import { distance, type Merchant, type ReceiptFacts } from './receipt.ts'

const HOUR = 3_600_000
const DAY = HOUR * 24
const offset = HOUR * 8
const localDay = (time: number) => new Date(time + offset).toISOString().slice(0, 10)
const nextMidnight = (time: number) => (Math.floor((time + offset) / DAY) + 1) * DAY - offset

export class Problem extends Error {
  status: 400 | 401 | 404 | 409 | 413 | 429 | 502
  constructor(status: Problem['status'], message: string) { super(message); this.status = status }
}

export type Rules = { min_cents: number; benefit_minutes: number; daily_limit: number; receipt_max_hours: number }
type Receipt = { id: string; user_id: string; plate: string; status: string }
type PosOrder = { merchant_id: string; order_no: string; cents: number; purchased_at: number; state: 'paid' | 'void' }
type Exit = { event_id: string; plate: string; voucher_id: string | null; state: string; minutes: number | null }

export function parking(db: DatabaseSync, clock = Date.now) {
  const rules = () => db.prepare('SELECT min_cents, benefit_minutes, daily_limit, receipt_max_hours FROM settings WHERE id = 1').get() as Rules
  const audit = (action: string, entity: string, detail: unknown) => db.prepare(
    'INSERT INTO audit(action, entity, detail, at) VALUES (?, ?, ?, ?)').run(action, entity, JSON.stringify(detail), clock())

  function saveRules(value: Rules) {
    return transaction(db, () => {
      db.prepare('UPDATE settings SET min_cents=?, benefit_minutes=?, daily_limit=?, receipt_max_hours=? WHERE id=1')
        .run(value.min_cents, value.benefit_minutes, value.daily_limit, value.receipt_max_hours)
      audit('rules.update', '1', value)
      return rules()
    })
  }
  function merchants() {
    return db.prepare('SELECT * FROM merchants ORDER BY name').all().map(row => ({
      id: String(row.id), name: String(row.name), aliases: JSON.parse(String(row.aliases)) as string[]
    }))
  }
  function saveMerchant(value: Merchant) {
    return transaction(db, () => {
      db.prepare('INSERT INTO merchants VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, aliases=excluded.aliases')
        .run(value.id, value.name, JSON.stringify(value.aliases))
      audit('merchant.upsert', value.id, value)
    })
  }
  function saveOrder(value: PosOrder) {
    return transaction(db, () => {
      if (!db.prepare('SELECT 1 FROM merchants WHERE id=?').get(value.merchant_id)) throw new Problem(400, '商户不存在')
      db.prepare(`INSERT INTO pos_orders VALUES (?,?,?,?,?) ON CONFLICT(merchant_id, order_no)
        DO UPDATE SET cents=excluded.cents, purchased_at=excluded.purchased_at, state=excluded.state`)
        .run(value.merchant_id, value.order_no, value.cents, value.purchased_at, value.state)
      audit('pos.upsert', value.merchant_id, value)
    })
  }
  function getReceipt(id: string, user: string) {
    return db.prepare(`SELECT r.id, r.plate, r.status, r.reason, r.cents, r.submitted, m.name AS merchant,
      v.id AS voucher_id, v.minutes, v.expires_at, e.state AS exit_state,
      CASE WHEN e.state='used' THEN 'used' WHEN e.state='reserved' THEN 'reserved'
        WHEN p.state='void' THEN 'void' WHEN v.expires_at <= ? THEN 'expired'
        WHEN v.id IS NOT NULL THEN 'available' END AS voucher_state
      FROM receipts r LEFT JOIN merchants m ON r.merchant_id=m.id
      LEFT JOIN vouchers v ON v.receipt_id=r.id LEFT JOIN exits e ON e.voucher_id=v.id AND e.state IN ('used','reserved')
      LEFT JOIN pos_orders p ON p.merchant_id=v.merchant_id AND p.order_no=v.order_no
      WHERE r.id=? AND r.user_id=?`).get(clock(), id, user)
  }
  function history(user: string) {
    return db.prepare('SELECT id FROM receipts WHERE user_id=? ORDER BY submitted DESC LIMIT 25')
      .all(user).map(row => getReceipt(String(row.id), user))
  }
  function checkReuse(exact: string, user: string) {
    const receipt = db.prepare('SELECT id, user_id FROM receipts WHERE exact=?').get(exact)
    if (!receipt) return undefined
    if (receipt.user_id !== user) throw new Problem(409, '这张小票照片已提交')
    return getReceipt(String(receipt.id), user)
  }
  function issue(receipt: Receipt, facts: ReceiptFacts) {
    const { merchantId, orderNo, cents, purchasedAt } = facts
    if (merchantId === null || orderNo === null || cents === null || purchasedAt === null) {
      throw new Problem(400, '请确认商户、订单号、实付金额和消费时间')
    }
    const now = clock()
    const rule = rules()
    if (cents < rule.min_cents) throw new Problem(409, '实付金额未达到领券门槛')
    if (purchasedAt < now - rule.receipt_max_hours * HOUR || purchasedAt > now + 5 * 60_000) {
      throw new Problem(409, '消费时间超出可领券范围')
    }
    if (db.prepare('SELECT 1 FROM vouchers WHERE merchant_id=? AND order_no=?').get(merchantId, orderNo)) {
      throw new Problem(409, '该商户订单已领过停车券')
    }
    const day = localDay(now)
    const count = db.prepare('SELECT count(*) AS n FROM vouchers WHERE plate=? AND issued_day=?').get(receipt.plate, day)
    if (Number(count?.n) >= rule.daily_limit) throw new Problem(409, '该车牌已达到今日领券上限')
    db.prepare('INSERT INTO vouchers VALUES (?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(), receipt.id, merchantId, orderNo, receipt.plate, day, now, nextMidnight(now), rule.benefit_minutes)
    db.prepare(`UPDATE receipts SET merchant_id=?, order_no=?, cents=?, purchased_at=?, status='issued', reason='停车券已发放',
      preview=NULL, ocr=NULL WHERE id=?`).run(merchantId, orderNo, cents, purchasedAt, receipt.id)
  }
  function verifiedOrder(facts: ReceiptFacts) {
    if (!facts.merchantId || !facts.orderNo) return undefined
    return db.prepare('SELECT * FROM pos_orders WHERE merchant_id=? AND order_no=?').get(facts.merchantId, facts.orderNo) as PosOrder | undefined
  }
  function matchesOrder(order: PosOrder, facts: ReceiptFacts) {
    return order.state === 'paid' && order.cents === facts.cents && facts.purchasedAt !== null &&
      Math.abs(order.purchased_at - facts.purchasedAt) <= 5 * 60_000
  }
  function submit(user: string, plate: string, image: { exact: string; fingerprint: string; preview: Buffer }, lines: string[], facts: ReceiptFacts) {
    return transaction(db, () => {
      const duplicate = checkReuse(image.exact, user)
      if (duplicate) {
        if (duplicate.plate !== plate) throw new Problem(409, '这张小票已绑定其他车牌')
        return duplicate
      }
      const now = clock()
      const id = randomUUID()
      const receipt = { id, user_id: user, plate, status: 'pending' }
      const order = verifiedOrder(facts)
      const candidates = db.prepare(`SELECT fingerprint, order_no, status FROM receipts WHERE submitted>=?
        AND merchant_id IS ? AND cents IS ? AND status IN ('pending','issued')`)
        .all(now - 2 * DAY, facts.merchantId, facts.cents)
      const verified = Boolean(order && matchesOrder(order, facts))
      const similar = candidates.some(row => {
        if (verified && row.status === 'issued' && row.order_no !== facts.orderNo && row.order_no !== null) return false
        return distance(String(row.fingerprint), image.fingerprint) <= 5
      })
      let reason = '等待人工核验'
      if (similar) reason = '照片与已提交小票相似，需人工核验'
      else if (order && !matchesOrder(order, facts)) reason = '小票与商户订单记录不一致，需人工核验'
      else if (Object.values(facts).some(value => value === null)) reason = '小票部分字段未识别，需人工核验'
      db.prepare(`INSERT INTO receipts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)`).run(
        id, user, plate, image.exact, image.fingerprint, image.preview, JSON.stringify(lines), facts.merchantId,
        facts.orderNo, facts.cents, facts.purchasedAt, now, reason
      )
      if (verified && !similar) {
        try {
          issue(receipt, facts)
          audit('receipt.auto_issue', id, { merchant: facts.merchantId })
        } catch (error) {
          if (!(error instanceof Problem)) throw error
          db.prepare(`UPDATE receipts SET status='rejected', reason=?, preview=NULL, ocr=NULL WHERE id=?`).run(error.message, id)
        }
      }
      return getReceipt(id, user)!
    })
  }
  function review(id: string, decision: { approve: boolean; note: string; facts?: ReceiptFacts }) {
    return transaction(db, () => {
      const receipt = db.prepare('SELECT id, user_id, plate, status FROM receipts WHERE id=?').get(id) as Receipt | undefined
      if (!receipt) throw new Problem(404, '小票记录不存在')
      if (receipt.status !== 'pending') throw new Problem(409, '此小票已经处理')
      if (decision.approve) {
        const facts = decision.facts!
        if (!db.prepare('SELECT 1 FROM merchants WHERE id=?').get(facts.merchantId)) throw new Problem(400, '商户不存在')
        const order = verifiedOrder(facts)
        if (order && !matchesOrder(order, facts)) throw new Problem(409, '与商户订单不一致，请先核实订单')
        issue(receipt, facts)
      } else {
        db.prepare(`UPDATE receipts SET status='rejected', reason=?, preview=NULL, ocr=NULL WHERE id=?`)
          .run(decision.note, id)
      }
      audit(decision.approve ? 'receipt.approve' : 'receipt.reject', id, { note: decision.note, onFile: decision.approve ? Boolean(verifiedOrder(decision.facts!)) : undefined })
      return getReceipt(id, receipt.user_id)
    })
  }

  const exit = (id: string) => db.prepare(`SELECT e.event_id, e.plate, e.voucher_id, e.state, v.minutes
    FROM exits e LEFT JOIN vouchers v ON v.id=e.voucher_id WHERE e.event_id=?`).get(id) as Exit | undefined
  function reserve(event: string, plate: string) {
    return transaction(db, () => {
      const existing = exit(event)
      if (existing) {
        if (existing.plate !== plate) throw new Problem(409, '出场流水号已用于其他车牌')
        return existing
      }
      const now = clock()
      const voucher = db.prepare(`SELECT v.id FROM vouchers v WHERE v.plate=? AND v.expires_at>?
        AND NOT EXISTS (SELECT 1 FROM exits e WHERE e.voucher_id=v.id AND e.state IN ('reserved','used'))
        AND NOT EXISTS (SELECT 1 FROM pos_orders p WHERE p.merchant_id=v.merchant_id AND p.order_no=v.order_no AND p.state='void')
        ORDER BY v.issued_at, v.id LIMIT 1`).get(plate, now)
      db.prepare('INSERT INTO exits VALUES(?,?,?,?,?)').run(event, plate, voucher?.id ?? null, voucher ? 'reserved' : 'empty', now)
      return exit(event)!
    })
  }
  function complete(event: string, outcome: 'used' | 'released') {
    return transaction(db, () => {
      const existing = exit(event)
      if (!existing) throw new Problem(404, '出场流水号不存在')
      if (existing.state === outcome) return existing
      if (existing.state !== 'reserved') throw new Problem(409, '出场流水已结束')
      db.prepare('UPDATE exits SET state=?, updated_at=? WHERE event_id=?').run(outcome, clock(), event)
      audit(`exit.${outcome}`, event, { voucher: existing.voucher_id })
      return exit(event)!
    })
  }
  function purge() {
    const now = clock()
    transaction(db, () => {
      db.prepare(`UPDATE receipts SET status='rejected', reason='审核超时，请联系客服', preview=NULL, ocr=NULL
        WHERE status='pending' AND submitted<?`).run(now - 2 * DAY)
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(now)
      db.prepare('DELETE FROM rate_limits WHERE expires<=?').run(now)
    })
  }

  return { rules, saveRules, merchants, saveMerchant, saveOrder, history, checkReuse, submit, review, reserve, complete, purge }
}
