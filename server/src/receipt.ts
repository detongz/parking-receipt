import { createHash } from 'node:crypto'
import sharp from 'sharp'

export type Merchant = { id: string; name: string; aliases: string[] }
export type ReceiptFacts = { merchantId: string | null; orderNo: string | null; cents: number | null; purchasedAt: number | null }

const normalize = (text: string) => text.normalize('NFKC').trim()
export const merchantKey = (value: string) => normalize(value).replace(/\s+/g, '').toUpperCase()
export const plateKey = (value: string) => normalize(value).toUpperCase()
export const validPlate = /^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-HJ-NP-Z][A-HJ-NP-Z0-9]{5,6}$/
export const orderKey = (value: string) => normalize(value).toUpperCase()
export const validOrder = /^[A-Z0-9][A-Z0-9-]{3,63}$/

export function localTimestamp(text: string): number | null {
  const match = normalize(text).match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?/)
  if (!match) return null
  const parts = match.slice(1, 7).map(value => Number(value ?? 0))
  const [year, month, day, hour, minute, second] = parts
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  if ([date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
    .some((value, index) => value !== parts[index])) return null
  return date.getTime() - 8 * 3_600_000
}

function unique<T>(values: T[]): T | null {
  const distinct = [...new Set(values)]
  return distinct.length === 1 ? distinct[0] : null
}

export function extractReceipt(lines: string[], merchants: Merchant[]): ReceiptFacts {
  const cleaned = lines.map(normalize).filter(Boolean)
  const header = cleaned.slice(0, 6).map(line => merchantKey(line.replace(/^(?:门店|商户|商家)\s*:\s*/, '')))
  const merchantId = unique(merchants.filter(item =>
    [item.name, ...item.aliases].some(alias => header.includes(merchantKey(alias)))
  ).map(item => item.id))
  const orders: string[] = []
  const amounts: number[] = []
  const times: number[] = []
  for (const [index, line] of cleaned.entries()) {
    const next = cleaned[index + 1] ?? ''
    const order = line.match(/^(?:订单(?:编号|号)|交易单号|流水号|小票号)\s*:?\s*(.*)$/)
    if (order) {
      const value = orderKey(order[1] || next)
      if (validOrder.test(value)) orders.push(value)
    }
    const amount = line.match(/^(?:实收(?:金额)?|实付(?:金额)?|实际支付|支付金额)\s*:?\s*(.*)$/)
    if (amount) {
      const number = (amount[1] || next).match(/^(?:¥\s*)?(\d{1,6})(?:\.(\d{1,2}))?\s*(?:元)?$/)
      if (number) amounts.push(Number(number[1]) * 100 + Number((number[2] ?? '').padEnd(2, '0')))
    }
    const time = localTimestamp(line)
    if (time !== null) times.push(time)
  }
  return { merchantId, orderNo: unique(orders), cents: unique(amounts), purchasedAt: unique(times) }
}

export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

export async function prepareImage(file: Buffer) {
  const source = sharp(file, { limitInputPixels: 20_000_000, failOn: 'warning' })
  const { format } = await source.metadata()
  if (format !== 'jpeg' && format !== 'png') throw new Error('unsupported image')
  const preview = await source.rotate().resize({ width: 1800, height: 2400, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' }).jpeg({ quality: 88 }).toBuffer()
  const pixels = await sharp(preview).resize(9, 8, { fit: 'fill' }).greyscale().raw().toBuffer()
  let bits = 0n
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) bits = (bits << 1n) | BigInt(pixels[y * 9 + x] > pixels[y * 9 + x + 1])
  }
  return { exact: digest(file), fingerprint: bits.toString(16).padStart(16, '0'), preview }
}

export function distance(a: string, b: string) {
  let bits = BigInt(`0x${a}`) ^ BigInt(`0x${b}`)
  let count = 0
  while (bits) { bits &= bits - 1n; count++ }
  return count
}
