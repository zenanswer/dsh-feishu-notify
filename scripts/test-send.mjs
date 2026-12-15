#!/usr/bin/env node
/**
 * 凭据自检：token → open_id → 发一条文本消息。
 * 只验证飞书侧，不加载 DSH。用法：
 *   set -a; eval "$(grep -E '^export FEISHU_(APP_ID|APP_SECRET|NOTIFY_MOBILE)=' ~/.bashrc)"; set +a
 *   node scripts/test-send.mjs
 */
const base = process.env.FEISHU_API_BASE || 'https://open.feishu.cn'
const appId = process.env.FEISHU_APP_ID
const appSecret = process.env.FEISHU_APP_SECRET
const mobile = process.env.FEISHU_NOTIFY_MOBILE

const mask = (s) => (s ? `${s.slice(0, 4)}…(${s.length})` : '(空)')
console.log('appId   ', mask(appId))
console.log('secret  ', mask(appSecret))
console.log('mobile  ', mask(mobile))

if (!appId || !appSecret || !mobile) {
  console.error('缺少 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_NOTIFY_MOBILE')
  process.exit(2)
}

const post = async (path, body, token) => {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, data: await res.json().catch(() => ({})) }
}

const t = await post('/open-apis/auth/v3/tenant_access_token/internal', {
  app_id: appId,
  app_secret: appSecret,
})
console.log('token   ', t.data.code === 0 ? `ok (expires ${t.data.expire}s)` : t.data)
if (t.data.code !== 0) process.exit(1)

const u = await post(
  '/open-apis/contact/v3/users/batch_get_id?user_id_type=open_id',
  { mobiles: [mobile] },
  t.data.tenant_access_token,
)
const user = u.data?.data?.user_list?.find((x) => x.user_id)
console.log('open_id ', user ? 'resolved' : u.data)
if (!user) process.exit(1)

const now = new Date().toLocaleString('zh-CN')
const m = await post(
  '/open-apis/im/v1/messages?receive_id_type=open_id',
  {
    receive_id: String(user.user_id),
    msg_type: 'text',
    content: JSON.stringify({ text: `dsh-feishu-notify 自检通过 ✅  ${now}` }),
  },
  t.data.tenant_access_token,
)
console.log('send    ', m.data.code === 0 ? `ok (message_id ${m.data.data?.message_id})` : m.data)
process.exit(m.data.code === 0 ? 0 : 1)