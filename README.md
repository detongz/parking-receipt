# 消费换停车

适合商业街区与商场联动的微信小程序。顾客上传消费小票、填写出场车牌，符合规则后领取停车券。物业系统结算时可按车牌申请扣减，运营人员在网页后台处理异常小票和调整规则。

默认实付满 **30 元**减免 **120 分钟**，同一车牌每日最多 **2 张**，停车券发放当日有效。金额、减免时长、领券次数、小票时限都可在后台修改。日期按北京时间计算，规则调整适用于后续发券。

## 本机体验

需要 Node.js 22.18 或以上的 22.x 版本和微信开发者工具。

```sh
npm ci
cp .env.example .env
cp miniapp/.env.example miniapp/.env
npm start
```

另开终端运行 `npm run build:mp-weixin`，用微信开发者工具导入 `miniapp/dist/build/mp-weixin`。本机演示时可在工具的「详情 → 本地设置」临时关闭合法域名校验。在小程序点击「使用演示小票」，提交预填车牌，进入「我的记录」查看结果。示例使用本地生成的虚构小票和配套订单，可在没有微信密钥、OCR 密钥和物业系统时演练流程。

打开后台 `http://127.0.0.1:8787/admin`，默认令牌为 `local-demo-admin`。提交成功后，可以执行下方命令模拟道闸，回到小程序刷新记录。用新出场流水号开始另一笔模拟交易。

```sh
curl -sS http://127.0.0.1:8787/api/gateway/reserve \
  -H 'Authorization: Bearer local-demo-gateway' -H 'Content-Type: application/json' \
  -d '{"eventId":"A-EXIT-001","plate":"桂A12345"}'
curl -sS http://127.0.0.1:8787/api/gateway/complete \
  -H 'Authorization: Bearer local-demo-gateway' -H 'Content-Type: application/json' \
  -d '{"eventId":"A-EXIT-001","outcome":"used"}'
```

使用 `npm run check` 检查 TypeScript，使用 `npm test` 运行 API 和业务测试。

## 小票如何处理

1. 小程序上传 JPG 或 PNG，服务端限制文件大小和解码像素，校正方向、移除元数据后调用腾讯云通用印刷体 OCR。
2. 解析器从识别行提取门店、**实付**金额、消费时间和订单号。运营只需维护参与商户的名称和小票别名，多个商户可以共用字段解析规则。模糊或冲突的字段交给人工，合计、原价和优惠金额不会用来发券。
3. 自动发券需要匹配商户订单的实付金额和消费时间，允许两端时间有 5 分钟的误差。没有可信订单、字段不齐、金额冲突或相似照片都会进入审核。运营可以凭商家原单复核并填写处理说明。
4. 原图哈希用于识别相同上传，图片指纹辅助识别重新压缩或轻度改动的照片。商户 ID 与订单号唯一、按车牌计数和发券共用一个数据库事务。同一次上传重试可找回结果。图片指纹只能用于筛查，图像真伪仍需要结合可信订单或人工核验。
5. 待审图像和识别文本在处理后清理，超过 48 小时未处理会自动关闭申请。处理结果、图片指纹、已领券订单和出场流水用于后续去重及对账。

## 上线与对接

- **微信**　将 `DEMO_MODE` 设为 `false`，配置 `WECHAT_APP_ID` 和 `WECHAT_APP_SECRET`。把小程序 AppID 写入 `miniapp/src/manifest.json` 的 `mp-weixin.appid`，将 VITE_API_URL 设置为后端 HTTPS 地址、VITE_DEMO 设置为 false，重新构建。微信公众平台的 request 和 uploadFile 合法域名应配置为该后端，服务运营方还需完成小程序隐私指引和发布流程。登录由 `uni.login` 获取 code，服务端兑换身份并签发会话。密钥仅置于服务端。
- **OCR**　配置 `TENCENT_SECRET_ID` 和 `TENCENT_SECRET_KEY`，开通 GeneralBasicOCR。用真实商户小票校准解析效果，试运行时记录误判和人工复核比例。[腾讯云接口说明](https://cloud.tencent.com/document/api/866/33526)
- **存储**　Node 服务可放在支持持久磁盘的 Linux 主机或容器中。将 SQLite 路径配置到持久卷，用 HTTPS 反向代理对外，给后台和物业路径做来源限制。为管理端、物业端和可选 POS 接入端分别设置不少于 32 字符的令牌；后台宜放在运营内网或外层身份认证后。演示服务仅监听回环地址。备份使用 SQLite 的一致性备份机制，运营方按业务需要配置备份和数据留存。
- **POS**　运营台可录入真实订单。批量自动接入可由 POS 逐条调用 `PUT /api/pos/orders`，使用独立的 `POS_TOKEN`（配置后启用）。JSON 包含 `merchant_id`、`order_no`、整数分 `cents`、Unix 毫秒 `purchased_at` 和 `state`（`paid` / `void`）。商户需先建档。同一商户与订单号可重复写入；接入方须按订单状态发生顺序同步。已同步为作废的订单不会再取得新扣减预留。历史已核销订单由物业对账。
- **物业**　适配器在计算出场金额前调用 `POST /api/gateway/reserve`，传全局唯一 `eventId` 和 `plate`。返回 `reserved` 时，使用 `voucher_id` 和 `minutes` 扣减，物业侧也需按 `eventId` 幂等；`empty` 表示无可用券。确认扣减已落账后用原流水调用 `POST /api/gateway/complete`，结果传 `used`。确定没有扣减时传 `released`，再尝试需用新流水。结果不明时保留预留并对账，防止一张券在两个出场流程里被扣减。接口使用 `GATEWAY_TOKEN`，当前提供协议和模拟，须用实际物业接口写适配并联测。

## 目录和扩展

`miniapp/` 是 uni-app、Vue 3 和 TypeScript 的微信端。 `server/` 用 Node.js、Hono 和 SQLite，按图片与 OCR、业务事务、HTTP 路由、外部服务拆分。当前按单场地和单服务部署设计，没有依赖队列或单独的数据库服务。实际发布前应按交易峰值测量 OCR 配额、图片上传速率、代理限流和数据库负载。

用户、商户和券使用稳定 ID。集章、扫码活动和积分可以通过独立活动及事件表接入，用活动 ID 加来源键去重。活动推送还需接入小程序订阅消息和用户授权。

MIT License。
