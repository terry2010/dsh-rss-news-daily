/**
 * 清理 dsh 孤儿 host 进程。
 *
 * dsh 重启/重载时旧 GUI 主进程退出，但其 dsh-desktop-host 子进程常不退出，
 * 被 launchd 收养（PPID=1）继续带着全套插件跑——RSS 持续增长直至 V8 OOM
 * 崩溃（2026-12 多份 .ips 实锤，孤儿 2h 内涨到 ~2GB）。
 * 正常 host 的 PPID 是存活 GUI 主进程的 pid；PPID=1 即孤儿，可安全杀掉
 * （持久状态都在磁盘，内存里的插件状态本就随实例销毁）。
 *
 * 用法: node scripts/sweep-orphan-hosts.mjs
 *       （dsh 重启后再跑一次，清掉本次重启新产生的孤儿）
 */
import { execFileSync } from 'node:child_process'

const PATTERN = 'dsh-desktop-host/lib/index.js'

function pidsMatching(pattern) {
  try {
    return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' })
      .split('\n').map(s => s.trim()).filter(Boolean)
  } catch { return [] } // pgrep 无匹配时 exit 1
}

function ppidOf(pid) {
  try {
    return execFileSync('ps', ['-o', 'ppid=', '-p', pid], { encoding: 'utf8' }).trim()
  } catch { return '' }
}

const orphans = []
for (const pid of pidsMatching(PATTERN)) {
  if (ppidOf(pid) === '1') orphans.push(pid)
}

if (!orphans.length) {
  console.log('没有孤儿 dsh host 进程')
  process.exit(0)
}

for (const pid of orphans) {
  console.log(`孤儿 host pid=${pid}，发送 SIGTERM`)
  try { process.kill(Number(pid), 'SIGTERM') } catch { /* 已退出 */ }
}
await new Promise(r => setTimeout(r, 2000))
for (const pid of orphans) {
  try { process.kill(Number(pid), 0) } catch { continue } // 已退出
  console.log(`pid=${pid} 未响应 SIGTERM，发送 SIGKILL`)
  try { process.kill(Number(pid), 'SIGKILL') } catch { /* 竞态退出 */ }
}
console.log(`清理完成：${orphans.length} 个孤儿 host`)
