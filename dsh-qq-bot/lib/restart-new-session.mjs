/**
 * 「定时重启后自动换新一局」的启动标记。
 *
 * 分工（两个进程，中间隔着一次整机重启）：
 *   hostguard.ps1 到点下 shutdown /r **之前** 写 `<dataDir>/restart-new-session.json`；
 *   dsh-qq-bot 这次启动读到它 → 等于你在面板上点了「清空会话（换新一局）」：
 *   旧局记一笔会话履历、映射清空，他下一条消息进全新的一局。
 *
 * 为什么用文件：hostguard 和插件是两个进程，中间还隔着一次重启，
 * 内存、命令行、环境变量都传不过去，只有磁盘上的一个文件能活下来。
 *
 * 为什么要有时间窗口：关机被取消、他手动关机好几天之后才开、或者这只是
 * 一次异常重启 —— 标记会一直躺在盘上。超过窗口就当它过期，
 * 不能因为一个旧文件把他正在聊的那一局换掉。
 *
 * 三条纪律（和 session-history.mjs 一个路数）：
 *  1. **永不抛。** 启动路径上调用，读不了 / 写不进都只返回状态。
 *  2. **不依赖任何插件内部状态。** 只认路径和时间戳，好测。
 *  3. **写是覆盖写。** 同一个时间点重复写不会留下半截文件。
 */

import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 标记文件名。hostguard.ps1 里是同一个字符串，改一处就得改两处。 */
export const MARKER_FILE = 'restart-new-session.json'

/** 默认有效期：2 小时。整机重启 + 登录 + DSH 起来，最慢也就几分钟。 */
export const MARKER_MAX_AGE_MS = 2 * 60 * 60 * 1000

/**
 * @typedef {{at:number, ageMs:number, time:string, by:string}} RestartMarker
 * @typedef {{status:'missing'|'unreadable'|'invalid'|'expired'|'valid', marker?:RestartMarker}} MarkerState
 */

/** 标记文件的完整路径。 */
export function restartMarkerPath(dataDir) {
  return join(String(dataDir ?? ''), MARKER_FILE)
}

/**
 * 看一眼标记现在是什么状态。
 *
 * 返回的 status：
 *   missing      没有文件（绝大多数启动都是这个）
 *   unreadable   有文件但读不出来
 *   invalid      读到了，但不是我们认得的 JSON
 *   expired      格式对，但太旧了
 *   valid        可以用
 *
 * @param {string} file
 * @param {number} [now]
 * @param {number} [maxAgeMs]
 * @returns {MarkerState}
 */
export function inspectRestartMarker(file, now = Date.now(), maxAgeMs = MARKER_MAX_AGE_MS) {
  if (typeof file !== 'string' || file === '') return { status: 'missing' }
  if (!existsSync(file)) return { status: 'missing' }

  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { status: 'unreadable' }
  }

  let raw
  try {
    // 别的程序（PowerShell）写的 JSON 可能带 BOM
    const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    raw = JSON.parse(body)
  } catch {
    return { status: 'invalid' }
  }
  if (raw === null || typeof raw !== 'object') return { status: 'invalid' }

  const at = Number(raw.at)
  if (!Number.isFinite(at) || at <= 0) return { status: 'invalid' }

  const marker = {
    at,
    ageMs: now - at,
    time: typeof raw.time === 'string' ? raw.time : '',
    by: typeof raw.by === 'string' ? raw.by : '',
  }
  // 时间戳比现在还晚（时钟被调过）不认，当无效
  if (marker.ageMs < 0) return { status: 'invalid' }
  if (marker.ageMs > maxAgeMs) return { status: 'expired', marker }
  return { status: 'valid', marker }
}

/**
 * 写标记。hostguard 用的是 PowerShell 那份实现，这里主要给测试和手动补标记用。
 * 返回写成功没有。
 *
 * @param {string} file
 * @param {{at?:number, time?:string, by?:string}} [entry]
 * @returns {boolean}
 */
export function writeRestartMarker(file, entry = {}) {
  if (typeof file !== 'string' || file === '') return false
  const body = {
    at: Number.isFinite(entry.at) ? entry.at : Date.now(),
    time: typeof entry.time === 'string' ? entry.time : '',
    by: typeof entry.by === 'string' ? entry.by : 'plugin',
  }
  try {
    writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 删标记。文件本来不在也算成功（幂等）—— 启动时「消费一次」就靠它。
 * @param {string} file
 * @returns {boolean}
 */
export function clearRestartMarker(file) {
  if (typeof file !== 'string' || file === '') return false
  try {
    if (!existsSync(file)) return true
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}
