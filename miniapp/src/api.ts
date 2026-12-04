type Rules = { min_cents: number; benefit_minutes: number; daily_limit: number; receipt_max_hours: number }
export type Receipt = {
  id: string; status: 'pending' | 'issued' | 'rejected'; reason: string; plate: string;
  merchant: string | null; cents: number | null; submitted: number; minutes: number | null;
  expires_at: number | null; voucher_state: 'available' | 'reserved' | 'expired' | 'used' | 'void' | null
}

const base = (import.meta.env.VITE_API_URL || 'http://127.0.0.1:8787').replace(/\/$/, '')
export const demo = import.meta.env.VITE_DEMO === 'true'
const storageKey = 'parking.session.' + base
let loginInProgress: Promise<string> | undefined

class ApiError extends Error {
  status: number
  constructor(status: number, data: unknown) {
    super(typeof data === 'object' && data && 'error' in data ? String(data.error) : '请求失败，请稍后重试')
    this.status = status
  }
}

function request<T>(path: string, options: { token?: string; data?: object } = {}) {
  return new Promise<T>((resolve, reject) => uni.request({
    url: base + path, method: options.data ? 'POST' : 'GET', data: options.data,
    header: { 'content-type': 'application/json', ...options.token && { Authorization: 'Bearer ' + options.token } },
    success: res => res.statusCode < 300 ? resolve(res.data as T) : reject(new ApiError(res.statusCode, res.data)),
    fail: () => reject(new Error('连不上服务，请检查网络后重试'))
  }))
}
async function token() {
  const saved = uni.getStorageSync(storageKey)
  if (typeof saved === 'string' && saved) return saved
  loginInProgress ??= (async () => {
    const code = demo ? 'demo' : await new Promise<string>((resolve, reject) => uni.login({
      provider: 'weixin',
      success: result => result.code ? resolve(result.code) : reject(new Error('未获得登录凭证')),
      fail: () => reject(new Error('微信登录失败，请重试'))
    }))
    const result = await request<{ token: string }>('/api/login', { data: { code } })
    uni.setStorageSync(storageKey, result.token)
    return result.token
  })().finally(() => { loginInProgress = undefined })
  return loginInProgress
}
async function authenticated<T>(action: (session: string) => Promise<T>) {
  const session = await token()
  try {
    return await action(session)
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error
    if (uni.getStorageSync(storageKey) === session) uni.removeStorageSync(storageKey)
    return action(await token())
  }
}

export const loadRules = () => request<Rules>('/api/rules')
export const loadHistory = () => authenticated(session => request<{ receipts: Receipt[] }>('/api/me/receipts', { token: session }))
export const loadSample = () => authenticated(session => new Promise<string>((resolve, reject) => uni.downloadFile({
  url: base + '/api/me/sample.png',
  header: { Authorization: 'Bearer ' + session },
  success: result => result.statusCode === 200 ? resolve(result.tempFilePath) : reject(new ApiError(result.statusCode, null)),
  fail: () => reject(new Error('无法下载示例小票，请检查网络'))
})))
export const submitReceipt = (photo: string, plate: string) => authenticated(session => new Promise<Receipt>((resolve, reject) => uni.uploadFile({
  url: base + '/api/me/receipts', filePath: photo, name: 'photo', formData: { plate },
  header: { Authorization: 'Bearer ' + session },
  success: result => {
    let data: unknown
    try { data = JSON.parse(result.data) } catch { /* e.g. reverse proxy error */ }
    if (result.statusCode >= 200 && result.statusCode < 300 && data) resolve(data as Receipt)
    else reject(new ApiError(result.statusCode, data))
  },
  fail: () => reject(new Error('照片上传失败，请检查网络后重试'))
})))
