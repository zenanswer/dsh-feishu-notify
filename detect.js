/**
 * 探测层：判断「用户现在能不能看到这个会话」。
 *
 * 逐条移植自 opencode 的 oc-feishu-notify/detect.ts，只去掉一处 DSH 没有的信号：
 *   - unread = opencode 自身的「这轮跑完但 TUI 没确认」状态，DSH 没有对应字段，未移植。
 * 保留的：
 *   - muxDetached：终端复用器没有 client 连着（tmux/zellij）→ 一定看不到
 *   - idleSec：本机键鼠空闲秒数（xprintidle → D-Bus ScreenSaver → loginctl IdleHint）
 *   - fail-open：判定失败按「看不到」处理，宁发勿漏
 *
 * 与原件的一处简化：原件靠 `ps -eo` 扫 opencode TUI 进程再读 /proc/<pid>/environ；
 * 本插件就运行在 TUI 进程里，直接读 process.env 即可。
 */

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 执行命令并返回 stdout；出错/超时返回空串。 */
export const run = (file, args, timeout = 3000) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout, maxBuffer: 1 << 22 }, (err, out) =>
      resolve(err ? '' : String(out ?? '')),
    )
  })

/** 经 /bin/sh 执行（仅用于需要管道/glob 的场景）。 */
export const sh = (cmd) => run('/bin/sh', ['-c', cmd])

// ---------------------------------------------------------------------------
// 信号 1：键鼠空闲
// ---------------------------------------------------------------------------

/** 解析 macOS `ioreg` 的 HIDIdleTime（纳秒）→ 秒。 */
export const parseHIDIdleTime = (out) => {
  const m = out.match(/(\d+)/)
  return m ? Number(m[1]) / 1e9 : undefined
}

/** 解析 `xprintidle`（毫秒）→ 秒。 */
export const parseXprintidle = (out) => {
  const t = out.trim()
  return /^\d+$/.test(t) ? Number(t) / 1000 : undefined
}

/** 解析 D-Bus ScreenSaver GetSessionIdleTime（秒）。优先 `uint32 <n>`。 */
export const parseScreensaverIdle = (out) => {
  const m = out.match(/uint32\s+(\d+)/) || out.match(/(\d+)\s*$/)
  return m ? Number(m[1]) : undefined
}

/** 解析 `loginctl ... -p IdleHint`。yes=已空闲 / no=活跃 / undefined=未知。 */
export const parseLoginctlIdleHint = (out) => {
  if (/IdleHint=yes/.test(out)) return true
  if (/IdleHint=no/.test(out)) return false
  return undefined
}

/** loginctl 只给布尔时的粗粒度值（大于任何常见阈值）。 */
export const IDLE_HINT_AWAY_SEC = 1 << 30

/**
 * 本机键鼠空闲秒数。
 * 无法测量（无交互座席 / 无头服务器）→ undefined，调用方据此退回 mux 判定。
 */
export const inputIdleSec = async () => {
  try {
    if (process.platform === 'darwin') {
      const out = await sh(`ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print $NF; exit}'`)
      return parseHIDIdleTime(out)
    }
    if (process.platform === 'linux') {
      if (process.env.DISPLAY) {
        const v = parseXprintidle(await sh('xprintidle 2>/dev/null'))
        if (v !== undefined) return v
      }
      for (const dest of ['org.gnome.ScreenSaver', 'org.freedesktop.ScreenSaver']) {
        const obj = '/' + dest.replace(/\./g, '/')
        const out = await sh(
          `dbus-send --session --print-reply --dest=${dest} ${obj} ${dest}.GetSessionIdleTime 2>/dev/null`,
        )
        const v = parseScreensaverIdle(out)
        if (v !== undefined) return v
      }
      const sid = process.env.XDG_SESSION_ID
      if (sid) {
        const hint = parseLoginctlIdleHint(await sh(`loginctl show-session ${sid} -p IdleHint 2>/dev/null`))
        if (hint === true) return IDLE_HINT_AWAY_SEC
        if (hint === false) return 0
      }
    }
  } catch {
    /* ignore */
  }
  return undefined
}

// ---------------------------------------------------------------------------
// 信号 2：终端复用器是否接着 client
// ---------------------------------------------------------------------------

export const parseWindowActiveClients = (out) => {
  const t = out.trim()
  return /^\d+$/.test(t) ? Number(t) : undefined
}

const uniq = (xs) => [...new Set(xs)]

// --- herdr -----------------------------------------------------------------

/** 确保 `herdr.sock` → `herdr-client.sock`（UI 客户端连的是后者）。 */
export const herdrClientSocket = (socketPath) => {
  const p = String(socketPath || '').trim()
  if (!p) return join(homedir(), '.config', 'herdr', 'herdr-client.sock')
  if (/herdr-client\.sock$/.test(p)) return p
  if (/herdr\.sock$/.test(p)) return p.replace(/herdr\.sock$/, 'herdr-client.sock')
  return p
}

/** 沿父进程链查找 sshd（= 远程登录会话）。 */
export const ancestryHasSshd = async (pid) => {
  let p = pid
  for (let i = 0; i < 15 && p && p !== '0' && p !== '1'; i++) {
    const out = await run('ps', ['-o', 'ppid=,comm=', '-p', p])
    const m = out.trim().match(/^(\d+)\s+(.*)$/)
    if (!m) break
    if (/sshd/i.test(m[2])) return true
    p = m[1]
  }
  return false
}

/** Linux：`ss -x` 判定 attached，`ss -x -p` 取对端 PID。 */
export const ssUnixAttached = (out, marker) =>
  out.split('\n').some((l) => l.includes('ESTAB') && l.includes(marker))

export const ssUnixPids = (out, marker) =>
  uniq(
    out
      .split('\n')
      .filter((l) => l.includes(marker))
      .flatMap((l) => [...l.matchAll(/pid=(\d+)/g)].map((m) => m[1])),
  )

export const probeUnixSocketLinux = async (path) => {
  const ss = await run('ss', ['-x'])
  if (!ssUnixAttached(ss, path)) return { attached: false }
  const pids = ssUnixPids(await run('ss', ['-x', '-p']), path)
  // 解析不出对端 PID ⇒ 原件视为远程（root 拥有的 ssh/forward 端）
  if (pids.length === 0) return { attached: true, remote: true }
  const remote = (await Promise.all(pids.map(ancestryHasSshd))).some(Boolean)
  return { attached: true, remote }
}

/** macOS：netstat -f unix 判定 attached，lsof -U 反查对端 PID。 */
export const parseNetstatUnix = (out) => {
  const rows = []
  for (const line of out.split('\n')) {
    const c = line.trim().split(/\s+/)
    if (c.length < 8) continue
    if (c[1] !== 'stream' && c[1] !== 'dgram') continue
    rows.push({ addr: c[0], type: c[1], conn: c[5], path: c.length >= 9 ? c[8] : '' })
  }
  return rows
}

export const unixSocketPeer = (out, path) => {
  const accepted = parseNetstatUnix(out).find((r) => r.path === path && r.conn !== '0')
  return accepted ? { attached: true, clientPcb: accepted.conn } : { attached: false }
}

export const parseLsofUnixPids = (out) => {
  const map = new Map()
  for (const line of out.split('\n')) {
    const m = line.match(/^\S+\s+(\d+)\s+\S+\s+\S+\s+unix\s+0x([0-9a-fA-F]+)/)
    if (m) map.set(m[2].toLowerCase(), m[1])
  }
  return map
}

export const probeUnixSocketMac = async (path) => {
  const { attached, clientPcb } = unixSocketPeer(await run('netstat', ['-f', 'unix']), path)
  if (!attached) return { attached: false }
  const pid = clientPcb
    ? parseLsofUnixPids(await run('lsof', ['-U'])).get(clientPcb.toLowerCase())
    : undefined
  if (!pid) return { attached: true, remote: true }
  return { attached: true, remote: await ancestryHasSshd(pid) }
}

const probeUnixSocket = (path) =>
  process.platform === 'linux' ? probeUnixSocketLinux(path) : probeUnixSocketMac(path)

/** herdr：探测所有候选 client socket，合并 attached/remote。 */
export const herdrProbe = async (sockets) => {
  const paths = uniq(sockets.map(herdrClientSocket))
  let attached = false
  let remote
  for (const p of paths) {
    const r = await probeUnixSocket(p)
    attached = attached || r.attached
    if (r.remote === true) remote = true
    else if (r.remote === false && remote === undefined) remote = false
  }
  return { attached, remote }
}

/**
 * 当前 pane 是否被聚焦（= 用户正看着这个 pane 吗）。
 * 这是原件里 `unread`（opencode 的 viewed 状态）在 DSH + herdr 下的等价信号：
 *   focused=false 表示用户已经切到别的 pane/tab/窗口，这一屏他看不到。
 * 不在 herdr 里或探测失败 → undefined（不参与判定）。
 */
export const parseHerdrPaneCurrent = (out) => {
  try {
    const j = JSON.parse(out)
    const pane = j?.result?.pane
    if (!pane || typeof pane.focused !== 'boolean') return undefined
    return { paneId: pane.pane_id, focused: pane.focused, tabId: pane.tab_id }
  } catch {
    return undefined
  }
}

export const herdrPaneCurrent = async () => {
  if (!(process.env.HERDR_ENV === '1' || process.env.HERDR_SOCKET_PATH)) return undefined
  const out = await run('herdr', ['pane', 'current'])
  return parseHerdrPaneCurrent(out)
}

// --- tmux / zellij ---------------------------------------------------------

export const tmuxProbe = async () => {
  const pane = process.env.TMUX_PANE || ''
  const socket = (process.env.TMUX || '').split(',')[0]
  const pre = socket ? ['-S', socket] : []
  if (pane) {
    const n = parseWindowActiveClients(
      await run('tmux', [...pre, 'display-message', '-p', '-t', pane, '#{window_active_clients}']),
    )
    const active = (await run('tmux', [...pre, 'display-message', '-p', '-t', pane, '#{pane_active}'])).trim()
    const paneFocused = active === '1' ? true : active === '0' ? false : undefined
    if (n !== undefined) return { kind: 'tmux', attached: n > 0, paneFocused }
  }
  const clients = (await run('tmux', [...pre, 'list-clients', '-F', '#{client_pid}']))
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
  return { kind: 'tmux', attached: clients.length > 0 }
}

export const zellijProbe = async () => {
  const session = process.env.ZELLIJ_SESSION_NAME
  if (!session) return null
  const out = await run('zellij', ['--session', session, 'action', 'list-clients'])
  const rows = out
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^CLIENT_ID\b/.test(l))
  return { kind: 'zellij', attached: rows.length > 0 }
}

/** 当前进程所在的所有复用器（与原件一致：herdr / zellij / tmux 可叠加）。 */
export const probeMuxes = async () => {
  const muxes = []
  let clientRemote
  const mergeRemote = (r) => {
    if (r === true) clientRemote = true
    else if (r === false && clientRemote === undefined) clientRemote = false
  }

  if (process.env.HERDR_ENV === '1' || process.env.HERDR_SOCKET_PATH) {
    const socks = [process.env.HERDR_SOCKET_PATH].filter(Boolean)
    const r = await herdrProbe(socks)
    muxes.push({ kind: 'herdr', attached: r.attached })
    mergeRemote(r.remote)
  }
  if (process.env.ZELLIJ_SESSION_NAME) {
    const r = await zellijProbe()
    if (r) {
      muxes.push(r)
      mergeRemote(r.remote)
    }
  }
  let paneFocused
  if (process.env.TMUX) {
    const r = await tmuxProbe()
    muxes.push({ kind: r.kind, attached: r.attached })
    if (r.paneFocused !== undefined) paneFocused = r.paneFocused
    mergeRemote(r.remote)
  }
  return { muxes, clientRemote, paneFocused }
}

// ---------------------------------------------------------------------------
// 汇总 & 决策
// ---------------------------------------------------------------------------

export const collectSignals = async () => {
  const { muxes, clientRemote, paneFocused } = await probeMuxes()
  const herdrPane = await herdrPaneCurrent()
  const pane = herdrPane ?? (paneFocused === undefined ? undefined : { paneId: 'tmux', focused: paneFocused })
  const idleSec = await inputIdleSec()
  const ssh = !!(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY)
  const localSeat = idleSec !== undefined
  // 与原件一致：SSH 进来、客户端本身在远端、或者根本测不到本机键鼠，都算远程会话
  const sessionRemote = ssh || clientRemote === true || (!localSeat && process.platform !== 'darwin')
  return { muxes, idleSec, localSeat, sessionRemote, ssh, clientRemote, pane }
}

/**
 * true = 用户能看到（不发飞书）。规则与原件一致（去掉 unread）：
 *   任一 mux 没有 client 接着  → 看不到（终端关了/断开）
 *   本地且 idle >= 阈值        → 看不到（人离开电脑）
 *   其余                       → 看得到
 */
export const decidePresent = (s, cfg) => {
  // 对应原件的 `if (s.unread) return false`：页面没被聚焦，人在键盘前也看不到这一屏
  if (s.pane && s.pane.focused === false) return false
  const muxOk = !s.muxes.some((m) => !m.attached)
  if (!muxOk) return false
  const local = s.localSeat && !s.sessionRemote
  if (local && s.idleSec !== undefined && s.idleSec >= cfg.presentIdleSec) return false
  return true
}

/** 一站式：判定失败按「看不到」（fail-open，宁发勿漏）。 */
export const canUserSee = async (cfg) => {
  try {
    const signals = await collectSignals()
    return { present: decidePresent(signals, cfg), signals }
  } catch (err) {
    return { present: false, signals: null, error: String(err?.message ?? err) }
  }
}

/** 读一次 /proc/self/environ 备用（调试用）。 */
export const selfEnviron = () => {
  try {
    return readFileSync('/proc/self/environ', 'utf8').split('\0').filter(Boolean)
  } catch {
    return []
  }
}