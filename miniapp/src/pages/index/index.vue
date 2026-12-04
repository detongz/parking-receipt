<script setup lang="ts">
import { computed, ref } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { demo, loadHistory, loadRules, loadSample, submitReceipt, type Receipt } from '../../api'

const selected = ref('')
const plate = ref('')
const saving = ref(false)
const loadingSample = ref(false)
const loadingHistory = ref(false)
const notice = ref('')
const rulesError = ref('')
const historyError = ref('')
const rules = ref<Awaited<ReturnType<typeof loadRules>>>()
const receipts = ref<Receipt[]>([])
const tab = ref<'apply' | 'history'>('apply')

const yuan = (value: number) => (value / 100).toFixed(2).replace(/\.00$/, '')
const duration = (value: number) => value % 60 === 0 ? value / 60 + ' 小时' : value + ' 分钟'
const plateNumber = computed(() => plate.value.trim().toUpperCase())
const hasValidPlate = computed(() => /^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-HJ-NP-Z][A-HJ-NP-Z0-9]{5,6}$/.test(plateNumber.value))
const errorText = (error: unknown) => error instanceof Error ? error.message : '请求未完成，请重试'

async function updateRules() {
  rulesError.value = ''
  try { rules.value = await loadRules() } catch (error) { rulesError.value = errorText(error) }
}
async function updateHistory() {
  if (loadingHistory.value) return
  loadingHistory.value = true
  historyError.value = ''
  try { receipts.value = (await loadHistory()).receipts } catch (error) { historyError.value = errorText(error) }
  finally { loadingHistory.value = false }
}
onShow(() => {
  void updateRules()
  if (tab.value === 'history') void updateHistory()
})

function choosePhoto() {
  if (saving.value || loadingSample.value) return
  notice.value = ''
  uni.chooseImage({
    count: 1, sizeType: ['compressed'], sourceType: ['album', 'camera'],
    success: result => {
      const files = Array.isArray(result.tempFiles) ? result.tempFiles : [result.tempFiles]
      if (files.some(file => file.size > 5 * 1024 * 1024)) {
        notice.value = '图片不能超过 5 MB，请重新拍照'
        return
      }
      selected.value = (result.tempFilePaths as string[])[0]
    },
    fail: error => { if (!error.errMsg.includes('cancel')) notice.value = '无法读取照片，请检查相机或相册权限' }
  })
}
async function sample() {
  if (saving.value || loadingSample.value) return
  notice.value = ''
  loadingSample.value = true
  try {
    selected.value = await loadSample()
    if (!plate.value) plate.value = '桂A12345'
  } catch (error) { notice.value = errorText(error) }
  finally { loadingSample.value = false }
}
async function submit() {
  if (!selected.value || !hasValidPlate.value || saving.value || loadingSample.value) return
  saving.value = true
  notice.value = ''
  try {
    const receipt = await submitReceipt(selected.value, plateNumber.value)
    receipts.value = [receipt, ...receipts.value.filter(item => item.id !== receipt.id)]
    selected.value = ''
    tab.value = 'history'
    void updateHistory()
  } catch (error) { notice.value = errorText(error) }
  finally { saving.value = false }
}
function showHistory() {
  tab.value = 'history'
  void updateHistory()
}
function state(item: Receipt) {
  if (item.status === 'pending') return '审核中'
  if (item.status === 'rejected') return '未通过'
  return ({ available: '可用', used: '已核销', expired: '已过期', reserved: '核销中', void: '订单已作废' })[item.voucher_state ?? 'available']
}
function date(value: number) {
  return new Date(value + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ')
}
</script>

<template>
  <view class="page">
    <view class="hero">
      <view class="brand"><text class="mark">P</text><text>街区停车服务</text></view>
      <text class="headline">消费换停车</text>
      <text v-if="rules" class="subtitle">实付满 {{ yuan(rules.min_cents) }} 元，可领 {{ duration(rules.benefit_minutes) }}停车券。</text>
      <text v-else class="subtitle">上传消费小票，申请绑定车牌的停车券。</text>
    </view>

    <view class="tabs">
      <button class="tab" :class="{ active: tab === 'apply' }" @click="tab = 'apply'">申请停车券</button>
      <button class="tab" :class="{ active: tab === 'history' }" @click="showHistory">我的记录</button>
    </view>

    <view v-if="tab === 'apply'" class="panel">
      <view class="step"><text class="count">1</text><text>上传消费小票</text></view>
      <button class="upload" :disabled="saving || loadingSample" @click="choosePhoto">
        <image v-if="selected" class="preview" :src="selected" mode="aspectFit" />
        <view v-else class="upload-icon">＋</view>
        <text>{{ selected ? '更换照片' : '拍照或从相册选择' }}</text>
        <text v-if="!selected" class="hint">请拍全商户、实付金额、时间和订单号</text>
      </button>
      <button v-if="demo" class="text-button" :loading="loadingSample" :disabled="saving" @click="sample">使用演示小票</button>

      <view class="step plate-label"><text class="count">2</text><text>填写出场车牌</text></view>
      <input v-model="plate" class="plate" placeholder="例如 桂A12345" maxlength="8" :disabled="saving" />
      <text v-if="plate && !hasValidPlate" class="error">请输入完整车牌，新能源车牌也支持。</text>
      <text v-if="notice" class="error">{{ notice }}</text>
      <button class="submit" :disabled="!selected || !hasValidPlate || saving || loadingSample" :loading="saving" @click="submit">
        {{ saving ? '正在识别小票' : '提交申请' }}
      </button>
      <view v-if="rulesError" class="foot">{{ rulesError }} <text class="link" @click="updateRules">重载规则</text></view>
      <view v-else-if="rules" class="foot">同一车牌每天最多 {{ rules.daily_limit }} 次，停车券发放当日有效。请提交 {{ rules.receipt_max_hours }} 小时内的小票。</view>
    </view>

    <view v-else class="panel">
      <view class="history-head"><text>最近申请</text><button class="text-button" :disabled="loadingHistory" @click="updateHistory">刷新</button></view>
      <text v-if="historyError" class="error">{{ historyError }}</text>
      <text v-if="!receipts.length && !historyError" class="empty">{{ loadingHistory ? '读取中…' : '提交小票后，可在这里查看审核和停车券状态。' }}</text>
      <view v-for="item in receipts" :key="item.id" class="record">
        <view class="record-title"><text>{{ item.plate }}</text><text class="status" :class="item.status">{{ state(item) }}</text></view>
        <text class="detail">{{ item.merchant || '消费小票' }} · {{ date(item.submitted) }} 提交</text>
        <text v-if="item.voucher_state === 'void'" class="detail">商户订单已作废，此券无法使用。</text>
        <text v-else-if="item.status === 'issued' && item.minutes && item.expires_at" class="detail">减免 {{ duration(item.minutes) }} · {{ date(item.expires_at) }} 截止</text>
        <text v-else class="detail">{{ item.reason }}</text>
      </view>
    </view>
  </view>
</template>

<style scoped>
.page { min-height: 100vh; background: #f3f5ef; padding: 0 28rpx 48rpx; box-sizing: border-box; }
.hero { background: #16382c; color: #fff; margin: 0 -28rpx; padding: 34rpx 40rpx 58rpx; }
.brand { display: flex; align-items: center; gap: 16rpx; color: #d7e7d4; font-size: 25rpx; }
.mark { display: inline-flex; align-items: center; justify-content: center; width: 43rpx; height: 43rpx; border: 2rpx solid #a9c9ad; border-radius: 12rpx; font: bold 30rpx Georgia, serif; }
.headline { font-size: 64rpx; line-height: 1.18; display: block; font-weight: 700; margin: 32rpx 0 15rpx; }
.subtitle { color: #d7e7d4; font-size: 28rpx; }
.tabs { display: flex; gap: 8rpx; margin: -26rpx 0 22rpx; padding: 7rpx; border-radius: 20rpx; background: #e4ebe1; position: relative; }
.tab { flex: 1; font-size: 28rpx; color: #43594d; background: transparent; border-radius: 15rpx; }
.tab.active { color: #183a2d; background: #fff; font-weight: 650; }
.panel { padding: 29rpx; background: #fff; border: 1rpx solid #e2eae0; border-radius: 21rpx; }
.step { display: flex; align-items: center; gap: 15rpx; font-weight: 650; font-size: 31rpx; margin-bottom: 18rpx; }
.count { width: 38rpx; height: 38rpx; background: #e6efe3; border-radius: 11rpx; text-align: center; font-size: 25rpx; line-height: 38rpx; color: #285744; }
.upload { border: 2rpx dashed #b0c3b3; padding: 24rpx 12rpx; background: #f7faf5; color: #214d3a; border-radius: 16rpx; line-height: 1.6; font-size: 28rpx; }
.upload-icon { margin: 0 auto 10rpx; width: 55rpx; line-height: 55rpx; border-radius: 14rpx; background: #e7efe3; font-size: 39rpx; }
.hint { display: block; color: #516456; font-size: 24rpx; }
.preview { width: 100%; height: 200rpx; display: block; }
.plate-label { margin-top: 27rpx; }
.plate { height: 82rpx; border-radius: 13rpx; border: 2rpx solid #dbe4db; padding: 0 20rpx; font-size: 32rpx; }
.submit { margin-top: 25rpx; background: #204d3a; color: #fff; font-size: 29rpx; border-radius: 13rpx; }
.submit[disabled] { background: #e5ebe5; color: #55665a; }
.text-button { color: #265740; padding: 0; margin: 9rpx 0 0; font-size: 25rpx; background: transparent; text-align: left; }
.error { color: #962f22; display: block; margin-top: 13rpx; font-size: 25rpx; }
.foot, .detail, .empty { font-size: 25rpx; color: #516456; line-height: 1.65; }
.foot { margin-top: 18rpx; }
.link { text-decoration: underline; }
.history-head, .record-title { display: flex; align-items: center; justify-content: space-between; font-size: 31rpx; font-weight: 650; }
.history-head .text-button { margin: 0; }
.empty { display: block; padding: 35rpx 0; }
.record { border-top: 1rpx solid #e2eae0; margin-top: 16rpx; padding: 18rpx 0 0; }
.detail { display: block; }
.status { border-radius: 8rpx; padding: 3rpx 12rpx; font-size: 23rpx; background: #e6efe3; color: #24513f; }
.status.pending { background: #fcf0d7; color: #735018; }
.status.rejected { background: #fae6e0; color: #8c3528; }
</style>
