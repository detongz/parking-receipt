import sdk from 'tencentcloud-sdk-nodejs-ocr'
import sharp from 'sharp'
import { randomBytes } from 'node:crypto'
import { digest } from './receipt.ts'
import { Problem } from './parking.ts'

export function tencentOcr(secretId: string, secretKey: string) {
  const client = new sdk.ocr.v20181119.Client({
    credential: { secretId, secretKey },
    region: '',
    profile: { httpProfile: { endpoint: 'ocr.tencentcloudapi.com', reqTimeout: 12 } }
  })
  return async (image: Buffer) => {
    try {
      const result = await client.GeneralBasicOCR({ ImageBase64: image.toString('base64') })
      return (result.TextDetections ?? []).filter(item => (item.Confidence ?? 0) >= 75)
        .map(item => item.DetectedText ?? '').slice(0, 150)
    } catch {
      throw new Problem(502, '文字识别暂时不可用，请稍后重试')
    }
  }
}

export function wechatLogin(appid: string, secret: string) {
  return async (code: string) => {
    const url = new URL('https://api.weixin.qq.com/sns/jscode2session')
    url.search = new URLSearchParams({ appid, secret, js_code: code, grant_type: 'authorization_code' }).toString()
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8_000) })
      if (!response.ok) throw new Error('WeChat request failed')
      const result = await response.json() as { openid?: string; errcode?: number }
      if (!result.openid || result.errcode) throw new Problem(401, '微信登录凭证已失效，请重新登录')
      return result.openid
    } catch (error) {
      if (error instanceof Problem) throw error
      throw new Problem(502, '微信登录暂时不可用，请稍后重试')
    }
  }
}

export async function demoImage(now: number) {
  const at = Math.floor(now / 1_000) * 1_000
  const time = new Date(at + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')
  const order = 'DEMO-' + randomBytes(6).toString('hex').toUpperCase()
  const image = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="720" height="460">
    <rect width="720" height="460" fill="#e6ece7"/><rect x="52" y="28" width="616" height="401" rx="10" fill="#fff"/>
    <g fill="#213b30" font-family="sans-serif"><text x="95" y="104" font-size="38">BLOCK COFFEE</text>
    <text x="95" y="148" font-size="21">PARKING DEMO RECEIPT</text>
    <path d="M95 177H620" stroke="#597568" stroke-dasharray="5 5"/>
    <text x="95" y="236" font-size="24">ORDER  ${order}</text>
    <text x="95" y="286" font-size="24">TIME  ${time}</text>
    <text x="95" y="352" font-size="37">PAID  CNY 36.00</text></g></svg>`)).png().toBuffer()
  return { image, hash: digest(image), at, order, lines: ['街角咖啡', '订单号：' + order, '交易时间：' + time, '实付金额：¥36.00'] }
}
