/**
 * dsh-feishu-notify
 *
 * 回合结束 / 出错 / 等授权 / 等回答时，往飞书发一张卡片。
 *
 * 凭据来源优先级：行 config > 环境变量 > ~/.dsh/feishu-notify.json
 *   环境变量：FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_NOTIFY_MOBILE
 *   文件：    { "appId": "...", "appSecret": "...", "mobile": "+86..." }
 *
 * 设计约束：事件处理里绝不抛错、绝不阻塞；推送失败只写日志。
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { canUserSee } from './detect.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_CONFIG = {
  triggers: { done: true, error: true, permission: true, question: true },
  // 'detached' = 只在「用户看不到这个会话」时发；'always' = 每轮都发
  notifyWhen: 'detached',
  // 原件默认 300 秒：键鼠空闲超过这么久就算人离开电脑
  presentIdleSec: 300,
  throttleSeconds: 3,
  skipSubagents: true,
  selftest: false,
  apiBase: '',
  appId: '',
  appSecret: '',
  mobile: '',
  openId: '',
}

const KIND = {
  done: { title: '✅ DSH 任务完成', template: 'green' },
  error: { title: '❌ DSH 会话出错', template: 'red' },
  permission: { title: '🔐 DSH 权限请求', template: 'orange' },
  question: { title: '❓ DSH 等待回答', template: 'blue' },
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const fmtDuration = (ms) => {
  const sec = Math.round(ms / 1000)
  if (!Number.isFinite(sec) || sec < 0) return '-'
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分 ${sec % 60} 秒`
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`
}

const short = (id) => (typeof id === 'string' ? `#${id.slice(0, 8)}` : '#?')

/** 从 ~/.dsh/feishu-notify.json 读凭据；读不到就返回空对象。 */
function readCredentialFile() {
  try {
    const p = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'feishu-notify.json')
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return {}
  }
}

/** 飞书 API 客户端：token 与 open_id 都缓存。 */
function createFeishu(cfg) {
  const base = cfg.apiBase || process.env.FEISHU_API_BASE || 'https://open.feishu.cn'
  let token = null // { value, exp }
  let openId = null

  async function req(path, { method = 'POST', body, auth = false } = {}) {
    if (typeof fetch !== 'function') throw new Error('global fetch 不可用')
    const headers = { 'Content-Type': 'application/json' }
    if (auth) headers.Authorization = `Bearer ${await getToken()}`
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return await res.json().catch(() => ({}))
  }

  async function getToken() {
    if (token && Date.now() < token.exp) return token.value
    const data = await req('/open-apis/auth/v3/tenant_access_token/internal', {
      body: { app_id: cfg.appId, app_secret: cfg.appSecret },
    })
    if (data.code !== 0 || !data.tenant_access_token) {
      throw new Error(`取 token 失败: ${data.code} ${data.msg}`)
    }
    token = {
      value: data.tenant_access_token,
      exp: Date.now() + (data.expire ?? 7200) * 1000 - 5 * 60 * 1000,
    }
    return token.value
  }

  async function getOpenId() {
    if (openId) return openId
    if (cfg.openId) return (openId = cfg.openId)
    if (!cfg.mobile) throw new Error('没有配置接收人（mobile / openId）')
    const data = await req('/open-apis/contact/v3/users/batch_get_id?user_id_type=open_id', {
      body: { mobiles: [cfg.mobile] },
      auth: true,
    })
    const user = data?.data?.user_list?.find((u) => u.user_id)
    if (data.code !== 0 || !user) throw new Error(`手机号换 open_id 失败: ${data.code} ${data.msg}`)
    return (openId = String(user.user_id))
  }

  return {
    async sendCard(kind, lines, footer) {
      const id = await getOpenId()
      const card = {
        config: { wide_screen_mode: true },
        header: {
          template: KIND[kind].template,
          title: { tag: 'plain_text', content: KIND[kind].title },
        },
        elements: [
          { tag: 'div', text: { tag: 'lark_md', content: lines.filter(Boolean).join('\n') } },
          { tag: 'note', elements: [{ tag: 'plain_text', content: footer }] },
        ],
      }
      const data = await req('/open-apis/im/v1/messages?receive_id_type=open_id', {
        body: { receive_id: id, msg_type: 'interactive', content: JSON.stringify(card) },
        auth: true,
      })
      if (data.code !== 0) throw new Error(`发消息失败: ${data.code} ${data.msg}`)
      return data
    },
  }
}

export function apply(ctx, config) {
  const file = readCredentialFile()
  const cfg = {
    ...DEFAULT_CONFIG,
    ...config,
    triggers: { ...DEFAULT_CONFIG.triggers, ...(config?.triggers ?? {}) },
    apiBase: config?.apiBase || file.apiBase || '',
    appId: config?.appId || process.env.FEISHU_APP_ID || file.appId || '',
    appSecret: config?.appSecret || process.env.FEISHU_APP_SECRET || file.appSecret || '',
    mobile: config?.mobile || process.env.FEISHU_NOTIFY_MOBILE || file.mobile || '',
    openId: config?.openId || process.env.FEISHU_NOTIFY_OPEN_ID || file.openId || '',
  }

  const log = (msg, err) => {
    try {
      const detail = err instanceof Error ? err.message : err
      ctx.logger?.warn?.(`[feishu-notify] ${msg}${detail ? `: ${detail}` : ''}`)
    } catch {
      /* 日志也不能炸 */
    }
  }

  if (!cfg.appId || !cfg.appSecret) {
    log('缺少凭据（config / 环境变量 / ~/.dsh/feishu-notify.json 都没有），通知已禁用')
    return
  }

  const feishu = createFeishu(cfg)
  const meta = new Map() // sessionId -> { title, cwd, origin, depth }
  const turns = new Map() // sessionId -> { startedAt, text, lastSentAt }

  const turnOf = (id) => {
    let t = turns.get(id)
    if (!t) turns.set(id, (t = { startedAt: 0, text: '', lastSentAt: 0 }))
    return t
  }

  const LOG_FILE = join(homedir(), '.dsh', 'feishu-notify.log')
  const trace = (line) => {
    try {
      appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`)
    } catch {
      /* 忽略 */
    }
  }

  const push = (kind, id, lines) => {
    if (!cfg.triggers[kind]) return
    const t = turnOf(id)
    const now = Date.now()
    if (now - t.lastSentAt < (cfg.throttleSeconds ?? 3) * 1000) return
    t.lastSentAt = now
    const m = meta.get(id)
    const head = m?.title ? `**会话** ${esc(m.title)}` : `**会话** ${short(id)}`
    const footer = `DeepSeek Harness · ${new Date(now).toLocaleString('zh-CN')}`
    const body = [head, m?.cwd ? `**目录** ${esc(m.cwd)}` : '', ...lines]
    // fire and forget：绝不能把网络延迟带进事件链
    const deliver = async () => {
      if (cfg.notifyWhen === 'detached') {
        const { present, signals, error } = await canUserSee({ presentIdleSec: cfg.presentIdleSec })
        const mux = signals?.muxes?.length
          ? signals.muxes.map((m) => `${m.kind}:${m.attached ? 'on' : 'off'}`).join('+')
          : '-'
        const pane = signals?.pane ? (signals.pane.focused ? 'focused' : 'away') : '-'
        trace(
          `decide present=${present} kind=${kind} session=${id} ` +
            `pane=${pane} idle=${signals?.idleSec ?? '-'} mux=${mux} remote=${signals?.sessionRemote}` +
            `${error ? ` err=${error}` : ''}`,
        )
        if (present) return
      }
      trace(`send kind=${kind} session=${id}`)
      await feishu.sendCard(kind, body, footer)
      trace(`ok kind=${kind} session=${id}`)
    }
    Promise.resolve()
      .then(deliver)
      .catch((err) => {
        trace(`fail kind=${kind} session=${id} ${err?.message ?? err}`)
        log(`推送 ${kind} 失败`, err)
      })
  }

  // 自检：激活时发一张卡片，并把结果写到文件，便于外部确认
  if (cfg.selftest) {
    Promise.resolve()
      .then(() =>
        feishu.sendCard('done', ['**来源** 插件自检（selftest）', `**时间** ${new Date().toLocaleString('zh-CN')}`], 'dsh-feishu-notify selftest'),
      )
      .then(() => {
        writeFileSync(
          join(homedir(), '.dsh', 'feishu-notify-selftest.json'),
          JSON.stringify({ ok: true, at: new Date().toISOString() }, null, 2),
        )
      })
      .catch((err) => {
        log('自检失败', err)
        try {
          writeFileSync(
            join(homedir(), '.dsh', 'feishu-notify-selftest.json'),
            JSON.stringify({ ok: false, at: new Date().toISOString(), error: String(err?.message ?? err) }, null, 2),
          )
        } catch {
          /* 忽略 */
        }
      })
  }

  // 缓存会话元信息（标题、目录、是否子代理）
  ctx.on('session/event', (session, event) => {
    try {
      if (!session?.id) return
      const m = meta.get(session.id) ?? {}
      const title = typeof session.title === 'string' ? session.title : event?.title
      if (typeof title === 'string' && title) m.title = title
      const cwd = session.header?.cwd ?? session.cwd
      if (typeof cwd === 'string' && cwd) m.cwd = cwd
      if (session.header?.origin) m.origin = session.header.origin
      if (typeof session.header?.delegationDepth === 'number') m.depth = session.header.delegationDepth
      meta.set(session.id, m)
    } catch {
      /* 忽略 */
    }
  })

  // 攒最后一段助手文本，作为卡片预览
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    try {
      const id = agent?.id
      if (!id || !frame || frame.type !== 'chunk') return
      const chunk = frame.chunk ?? {}
      const text =
        typeof chunk.text === 'string'
          ? chunk.text
          : typeof chunk.delta === 'string'
            ? chunk.delta
            : typeof chunk.textDelta === 'string'
              ? chunk.textDelta
              : ''
      if (text) turnOf(id).text = (turnOf(id).text + text).slice(-4000)
    } catch {
      /* 忽略 */
    }
  })

  ctx.on('agent/status', ({ agent, status }) => {
    try {
      const id = agent?.id
      if (!id) return
      const t = turnOf(id)
      if (status === 'running') {
        t.startedAt = Date.now()
        t.text = ''
        return
      }
      if (status !== 'idle') return
      const elapsed = t.startedAt ? Date.now() - t.startedAt : 0
      t.startedAt = 0
      const m = meta.get(id)
      if (cfg.skipSubagents && (m?.origin === 'subagent' || (m?.depth ?? 0) > 0)) return
      const preview = t.text.trim().split('\n').slice(0, 3).join('\n').slice(0, 400)
      push('done', id, [
        elapsed ? `**用时** ${fmtDuration(elapsed)}` : '',
        preview ? `**回复**\n${esc(preview)}` : '',
      ])
    } catch {
      /* 忽略 */
    }
  })

  ctx.on('agent/error', ({ agent, error }) => {
    try {
      const id = agent?.id
      if (!id) return
      const msg = error instanceof Error ? error.message : String(error ?? '未知错误')
      push('error', id, [`**错误** ${esc(msg).slice(0, 400)}`])
    } catch {
      /* 忽略 */
    }
  })

  // waterfall 事件：先推提醒，再把链路原样交给下一个 listener
  ctx.on('approval/request', (req, next) => {
    try {
      const id = req?.agent?.id ?? req?.session?.id
      if (id) {
        push('permission', id, [
          req?.toolName ? `**工具** ${esc(req.toolName)}` : '',
          req?.reason ? `**理由** ${esc(String(req.reason)).slice(0, 300)}` : '',
        ])
      }
    } catch {
      /* 忽略 */
    }
    return next()
  })

  ctx.on('user-questions/request', (request, next) => {
    try {
      const id = request?.agent?.id ?? request?.session?.id
      const first = request?.questions?.[0]
      if (id) {
        push('question', id, [
          first?.header ? `**问题** ${esc(first.header)}` : '',
          first?.question ? esc(String(first.question)).slice(0, 300) : '',
        ])
      }
    } catch {
      /* 忽略 */
    }
    return next()
  })
}