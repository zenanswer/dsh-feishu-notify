#!/usr/bin/env node
/**
 * 诊断：现在会不会发飞书？为什么？
 *
 *   node scripts/why.mjs                # 用默认阈值 300 秒
 *   node scripts/why.mjs --idle 60      # 换个阈值看结果
 *
 * 输出与 oc-feishu-notify 的日志行同构：
 *   present=<bool> idleSec=<n|-> mux=<json> remote=<bool>
 * present=true 表示「你能看到」→ 不发。
 */
import { collectSignals, decidePresent } from '../detect.js'

const argv = process.argv.slice(2)
const i = argv.indexOf('--idle')
const presentIdleSec = i >= 0 ? Number(argv[i + 1]) : 300

const s = await collectSignals()
const present = decidePresent(s, { presentIdleSec })

console.log('信号')
console.log('  mux        ', s.muxes.length ? s.muxes.map((m) => `${m.kind} attached=${m.attached}`).join(' + ') : '(不在复用器里)')
console.log('  idleSec    ', s.idleSec ?? '-')
console.log('  本机座席    ', s.localSeat)
console.log('  pane 聚焦   ', s.pane ? `${s.pane.paneId} focused=${s.pane.focused}` : '(不在 herdr)')
console.log('判定')
console.log(`  presentIdleSec=${presentIdleSec}`)
console.log(`  present=${present}  →  ${present ? '看得到，不发' : '看不到，会发'}`)
process.exit(0)