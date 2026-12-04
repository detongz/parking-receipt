const $ = selector => document.querySelector(selector)
const notice = $('#notice')
const queue = $('#queue')
let token = ''
let merchants = []
let photoUrls = []

function message(text, error = false) {
  notice.textContent = text
  notice.classList.toggle('error', error)
}
async function request(path, method = 'GET', data) {
  const headers = { Authorization: 'Bearer ' + token }
  if (data) headers['Content-Type'] = 'application/json'
  const response = await fetch('/api/admin/' + path, { method, headers, body: data && JSON.stringify(data) })
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '请求失败')
  return response
}
const cents = value => Math.round(Number(value) * 100)
const local = value => value ? new Date(value + 8 * 3600000).toISOString().slice(0, 16) : ''
const timestamp = value => Date.parse(value + '+08:00')

function fillMerchants(select, current) {
  select.replaceChildren(new Option('选择商户', ''))
  for (const merchant of merchants) select.add(new Option(merchant.name + ' · ' + merchant.id, merchant.id))
  select.value = current || ''
}
function bind(form, action) {
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const submitter = event.submitter
    const fields = Object.fromEntries(new FormData(form))
    if (submitter) submitter.disabled = true
    try { await action(fields, submitter); message(form.id === 'login' ? '已连接' : '已保存') }
    catch (error) { message(error.message, true) }
    finally { if (submitter) submitter.disabled = false }
  })
}
function renderReceipt(item) {
  const card = $('#receipt').content.firstElementChild.cloneNode(true)
  card.querySelector('summary').textContent = [item.plate, item.reason, local(item.submitted).replace('T', ' ')].join(' · ')
  card.querySelector('pre').textContent = JSON.parse(item.ocr || '[]').join('\n')
  const form = card.querySelector('form')
  fillMerchants(form.elements.merchant, item.merchant_id)
  form.elements.order.value = item.order_no ?? ''
  form.elements.amount.value = item.cents === null ? '' : (item.cents / 100).toFixed(2)
  form.elements.time.value = local(item.purchased_at)
  const photo = card.querySelector('.photo-button')
  photo.addEventListener('click', async () => {
    photo.disabled = true
    try {
      const response = await request('receipts/' + item.id + '/photo')
      if (!card.isConnected) return
      const img = card.querySelector('img')
      img.src = URL.createObjectURL(await response.blob())
      photoUrls.push(img.src)
      img.hidden = false
      photo.hidden = true
    } catch (error) { message(error.message, true) }
    finally { photo.disabled = false }
  })
  bind(form, async (fields, submitter) => {
    const approve = submitter?.value === 'approve'
    if (approve && (!fields.merchant || !fields.order || !fields.amount || !fields.time)) throw new Error('确认发券前请填全订单信息')
    if (!confirm(approve ? '确认已人工查验原单并发券？' : '确认驳回这张小票？')) throw new Error('已取消操作')
    const data = { approve, note: fields.note }
    if (approve) data.facts = { merchantId: fields.merchant, orderNo: fields.order, cents: cents(fields.amount), purchasedAt: timestamp(fields.time) }
    await request('receipts/' + item.id + '/review', 'POST', data)
    await refresh()
  })
  return card
}

async function refresh() {
  const data = await (await request('queue')).json()
  merchants = data.merchants
  photoUrls.forEach(url => URL.revokeObjectURL(url))
  photoUrls = []
  queue.replaceChildren(...data.receipts.map(renderReceipt))
  if (!data.receipts.length) queue.textContent = '暂无待审核小票。'
  const fields = $('#rules').elements
  fields.amount.value = (data.rules.min_cents / 100).toFixed(2)
  fields.minutes.value = data.rules.benefit_minutes
  fields.limit.value = data.rules.daily_limit
  fields.hours.value = data.rules.receipt_max_hours
  const list = $('#merchants')
  list.replaceChildren(...merchants.map(merchant => {
    const li = document.createElement('li')
    li.textContent = merchant.name + ' · ' + merchant.id + (merchant.aliases.length ? ' · ' + merchant.aliases.join('、') : '')
    return li
  }))
  if (!merchants.length) list.textContent = '暂无参与商户。'
  fillMerchants($('#order').elements.merchant, $('#order').elements.merchant.value)
}

bind($('#login'), async fields => {
  token = fields.token
  await refresh().catch(error => { token = ''; throw error })
  $('#dashboard').hidden = false
  $('#login').reset()
  $('#login').hidden = true
})
$('#refresh').addEventListener('click', () => refresh().then(() => message('已刷新')).catch(error => message(error.message, true)))
bind($('#rules'), async fields => {
  await request('rules', 'PUT', { min_cents: cents(fields.amount), benefit_minutes: Number(fields.minutes), daily_limit: Number(fields.limit), receipt_max_hours: Number(fields.hours) })
  await refresh()
})
bind($('#merchant'), async fields => {
  await request('merchants/' + encodeURIComponent(fields.id), 'PUT', { name: fields.name, aliases: fields.aliases.split(/[,，]/).map(value => value.trim()).filter(Boolean) })
  $('#merchant').reset()
  await refresh()
})
bind($('#order'), async fields => {
  await request('pos-orders', 'PUT', { merchant_id: fields.merchant, order_no: fields.order, cents: cents(fields.amount), purchased_at: timestamp(fields.time), state: fields.state })
  $('#order').reset()
})
