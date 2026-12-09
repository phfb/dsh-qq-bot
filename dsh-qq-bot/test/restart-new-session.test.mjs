/**
 * 「定时重启后自动换新一局」的标记模块测试（2026-12-09 加）。
 *
 * 这个模块在**插件启动路径**上调用，所以测法跟 session-history 一样：
 * 不测「功能多花哨」，只钉住四件事 ——
 *   1. 没有文件 / 读了坏数据 / 时钟被调过：一律给个明确状态，绝不抛
 *   2. 旧标记必须判过期（关机被取消、他隔了一天才开机，不能换掉正在聊的那一局）
 *   3. 有效窗口内必须认出来
 *   4. 删标记幂等（启动时「消费一次」，第二次调用不该出错）
 *
 * 另外顺手钉住两个跨文件约定：hostguard 写入的字段名（at / time / by）
 * 和会话履历里 `restart` 的显示文案。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MARKER_FILE,
  MARKER_MAX_AGE_MS,
  clearRestartMarker,
  inspectRestartMarker,
  restartMarkerPath,
  writeRestartMarker,
} from '../lib/restart-new-session.mjs'
import { parseConfig } from '../lib/config.js'
import { describeReason } from '../lib/session-history.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'qqbot-restart-marker-'))

/* ───────────────────── 路径 ───────────────────── */

test('restartMarkerPath：拼在数据目录下，文件名和 hostguard 约定一致', () => {
  assert.equal(restartMarkerPath('C:\\data'), join('C:\\data', MARKER_FILE))
  assert.equal(MARKER_FILE, 'restart-new-session.json')
})

/* ───────────────────── 读取状态 ───────────────────── */

test('inspect：文件不在 → missing', () => {
  const dir = tmp()
  try {
    assert.deepEqual(inspectRestartMarker(join(dir, MARKER_FILE)), { status: 'missing' })
    assert.deepEqual(inspectRestartMarker(''), { status: 'missing' })
    assert.deepEqual(inspectRestartMarker(null), { status: 'missing' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspect：坏 JSON / 缺 at / at 不是数字 → invalid', () => {
  const dir = tmp()
  const file = join(dir, MARKER_FILE)
  try {
    for (const junk of ['不是 json', 'null', '[]', '{}', '{"at":"x"}', '{"at":0}', '{"at":-5}']) {
      writeFileSync(file, junk, 'utf8')
      assert.equal(inspectRestartMarker(file).status, 'invalid', `坏数据被认了：${junk}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspect：带 BOM 的 JSON 也能读（PowerShell 写文件的常见坑）', () => {
  const dir = tmp()
  const file = join(dir, MARKER_FILE)
  const now = Date.now()
  try {
    writeFileSync(file, `\ufeff${JSON.stringify({ at: now - 1000, time: '04:00' })}`, 'utf8')
    const seen = inspectRestartMarker(file, now)
    assert.equal(seen.status, 'valid')
    assert.equal(seen.marker.time, '04:00')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspect：窗口内 → valid，字段原样带出来', () => {
  const dir = tmp()
  const file = join(dir, MARKER_FILE)
  const now = Date.UTC(2026, 11, 9, 3, 30)
  try {
    writeFileSync(file, JSON.stringify({ at: now - 5 * 60_000, time: '04:00', by: 'hostguard' }), 'utf8')
    const seen = inspectRestartMarker(file, now)
    assert.equal(seen.status, 'valid')
    assert.equal(seen.marker.time, '04:00')
    assert.equal(seen.marker.by, 'hostguard')
    assert.equal(seen.marker.ageMs, 5 * 60_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspect：超过 2 小时 → expired（带 marker 方便日志里写清楚）', () => {
  const dir = tmp()
  const file = join(dir, MARKER_FILE)
  const now = Date.now()
  try {
    writeFileSync(file, JSON.stringify({ at: now - MARKER_MAX_AGE_MS - 1, time: '04:00' }), 'utf8')
    const seen = inspectRestartMarker(file, now)
    assert.equal(seen.status, 'expired')
    assert.equal(seen.marker.time, '04:00')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspect：刚好卡在窗口上不算过期（边界是 <=）', () => {
  const dir = tmp()
  const file = join(dir, MARKER_FILE)
  const now = Date.now()
  try {
    writeFileSync(file, JSON.stringify({ at: now - MARKER_MAX_AGE_MS, time: '04:00' }), 'utf8')
    assert.equal(inspectRestartMarker(file, now).status, 'valid')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspect：时间戳比现在晚（时钟被调过）→ invalid，不认', () => {
  const dir = tmp()
  const file = join(dir, MARKER_FILE)
  const now = Date.now()
  try {
    writeFileSync(file, JSON.stringify({ at: now + 60_000, time: '04:00' }), 'utf8')
    assert.equal(inspectRestartMarker(file, now).status, 'invalid')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inspect：自定义窗口也认', () => {
  const dir = tmp()
  const file = join(dir, MARKER_FILE)
  const now = Date.now()
  try {
    writeFileSync(file, JSON.stringify({ at: now - 10 * 60_000, time: '04:00' }), 'utf8')
    assert.equal(inspectRestartMarker(file, now, 5 * 60_000).status, 'expired')
    assert.equal(inspectRestartMarker(file, now, 15 * 60_000).status, 'valid')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ───────────────────── 写 / 删 ───────────────────── */

test('write → inspect 往返：字段写进去、读出来一致', () => {
  const dir = tmp()
  const file = join(dir, MARKER_FILE)
  const now = Date.now()
  try {
    assert.equal(writeRestartMarker(file, { at: now - 1000, time: '16:00', by: 'test' }), true)
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(raw.at, now - 1000)
    assert.equal(raw.time, '16:00')
    assert.equal(raw.by, 'test')
    const seen = inspectRestartMarker(file, now)
    assert.equal(seen.status, 'valid')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('clear：删掉之后是 missing；本来不在也算成功（幂等）', () => {
  const dir = tmp()
  const file = join(dir, MARKER_FILE)
  try {
    writeRestartMarker(file, { time: '04:00' })
    assert.equal(existsSync(file), true)
    assert.equal(clearRestartMarker(file), true)
    assert.equal(existsSync(file), false)
    assert.equal(inspectRestartMarker(file).status, 'missing')
    // 第二次删不再报错
    assert.equal(clearRestartMarker(file), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ───────────────────── 跨文件约定 ───────────────────── */

test('配置：hostGuardNewSessionAfterRestart 默认关、只认真正的 true', () => {
  assert.equal(parseConfig({}).config.hostGuardNewSessionAfterRestart, false)
  assert.equal(parseConfig({ hostGuardNewSessionAfterRestart: true }).config.hostGuardNewSessionAfterRestart, true)
  // 面板发回来的是字符串 "true" 的情况不该让它变开 —— 这是「清空你正在聊的那一局」，宁可关着
  assert.equal(parseConfig({ hostGuardNewSessionAfterRestart: 'true' }).config.hostGuardNewSessionAfterRestart, false)
  assert.equal(parseConfig({ hostGuardNewSessionAfterRestart: 1 }).config.hostGuardNewSessionAfterRestart, false)
})

test('会话履历：restart 的显示文案在', () => {
  assert.equal(describeReason('restart'), '定时重启换局')
})
