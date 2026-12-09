/**
 * 「固定模型 / 思考程度」的纯逻辑测试（2026-12-09 加）。
 *
 * 这个功能的价值全在「别被改走」上，所以测的重点是**判断对不对**：
 *   · 配置里写错一条，不能把别的条目也带崩
 *   · 目录里查不到模型时，要按原样试（fallback），不能偷偷换成别的
 *   · 「一致」的判定要严：模型对但档位被改回去了，也得算不一致
 *   · 档位留空 = 跟随默认，这时候不该因为档位不同反复改
 *
 * 另外顺手钉住配置解析：面板发回来的值可能是字符串、数组、大小写混着。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  catalogHas,
  collectEfforts,
  joinModelRef,
  normalizeEffort,
  normalizeModelRefs,
  pickTarget,
  sameSelection,
  splitModelRef,
} from '../lib/bot-model.mjs'
import { DEFAULTS, parseConfig } from '../lib/config.js'

const CATALOG = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    models: [
      { id: 'deepseek-v4-pro', name: 'v4 pro', efforts: ['low', 'medium', 'high'] },
      { id: 'deepseek-flash', name: 'flash', efforts: ['low', 'high'] },
    ],
  },
  {
    id: 'bit',
    name: 'BIT',
    models: [{ id: 'claude-x', name: 'claude x', efforts: [] }],
  },
]

/* ───────────────────── 解析 ───────────────────── */

test('splitModelRef：认 provider/model、带空格的、对象的', () => {
  assert.deepEqual(splitModelRef('deepseek/deepseek-v4-pro'), { provider: 'deepseek', model: 'deepseek-v4-pro' })
  assert.deepEqual(splitModelRef('  deepseek / v4  '), { provider: 'deepseek', model: 'v4' })
  assert.deepEqual(splitModelRef({ provider: 'a', model: 'b' }), { provider: 'a', model: 'b' })
  // 模型 id 自己带斜杠的时候只切第一个
  assert.deepEqual(splitModelRef('a/b/c'), { provider: 'a', model: 'b/c' })
})

test('splitModelRef：坏值一律 null，不抛', () => {
  for (const junk of ['', '   ', 'nope', '/model', 'provider/', null, undefined, 42, [], {}]) {
    assert.equal(splitModelRef(junk), null, `被认了：${JSON.stringify(junk)}`)
  }
})

test('joinModelRef：缺一半就给空串', () => {
  assert.equal(joinModelRef('a', 'b'), 'a/b')
  assert.equal(joinModelRef('a', ''), '')
  assert.equal(joinModelRef('', 'b'), '')
})

test('normalizeModelRefs：字符串按逗号切、数组照收、坏条目丢掉、去重', () => {
  assert.deepEqual(normalizeModelRefs('a/x, b/y'), ['a/x', 'b/y'])
  assert.deepEqual(normalizeModelRefs('a/x b/y；a/x'), ['a/x', 'b/y'])
  assert.deepEqual(normalizeModelRefs(['a/x', 'bad', { provider: 'c', model: 'z' }]), ['a/x', 'c/z'])
  assert.deepEqual(normalizeModelRefs(undefined), [])
  assert.deepEqual(normalizeModelRefs(42), [])
})

test('normalizeEffort：小写化、怪字符丢掉', () => {
  assert.equal(normalizeEffort('HIGH'), 'high')
  assert.equal(normalizeEffort(' medium '), 'medium')
  assert.equal(normalizeEffort(''), '')
  assert.equal(normalizeEffort('!!!'), '')
  assert.equal(normalizeEffort('h'), '')
  assert.equal(normalizeEffort('xhigh'), 'xhigh')
})

/* ───────────────────── 目录 ───────────────────── */

test('catalogHas：按 provider + model 精确匹配；空目录一律 false', () => {
  assert.equal(catalogHas(CATALOG, 'deepseek', 'deepseek-v4-pro'), true)
  assert.equal(catalogHas(CATALOG, 'deepseek', 'nope'), false)
  assert.equal(catalogHas(CATALOG, 'nope', 'deepseek-v4-pro'), false)
  assert.equal(catalogHas([], 'deepseek', 'deepseek-v4-pro'), false)
  assert.equal(catalogHas(null, 'deepseek', 'deepseek-v4-pro'), false)
})

test('collectEfforts：只认目录里声明过的档位，不预置任何写死的', () => {
  const efforts = collectEfforts(CATALOG)
  assert.deepEqual(efforts, ['low', 'medium', 'high'])
  // bit 那种 off / max 也要照收
  const bit = collectEfforts([{ id: 'bit', models: [{ id: 'm', efforts: ['off', 'low', 'high', 'max'] }] }])
  assert.deepEqual(bit, ['off', 'low', 'high', 'max'])
  // 目录读不到就是空的 —— 面板会退成「跟随默认 + 手填」
  assert.deepEqual(collectEfforts([]), [])
  assert.deepEqual(collectEfforts(null), [])
})

/* ───────────────────── 挑目标 ───────────────────── */

test('pickTarget：配置里第一个在目录里的赢', () => {
  const t = pickTarget({
    modelRefs: ['deepseek/nope', 'deepseek/deepseek-flash'],
    effort: 'medium',
    catalog: CATALOG,
  })
  assert.deepEqual(t, { provider: 'deepseek', model: 'deepseek-flash', effort: 'medium', fallback: false })
})

test('pickTarget：一个都不在目录里 → 用第一个原样试，并标 fallback', () => {
  const t = pickTarget({ modelRefs: ['bit/offline', 'bit/also-offline'], effort: '', catalog: CATALOG })
  assert.deepEqual(t, { provider: 'bit', model: 'offline', effort: '', fallback: true })
})

test('pickTarget：没配模型 → 跟随 DSH 默认', () => {
  const t = pickTarget({
    modelRefs: [],
    effort: 'high',
    catalog: CATALOG,
    defaultSelection: { provider: 'deepseek', model: 'deepseek-v4-pro' },
  })
  assert.deepEqual(t, { provider: 'deepseek', model: 'deepseek-v4-pro', effort: 'high', fallback: false })
})

test('pickTarget：没配模型、默认也拿不到 → null（什么都别改）', () => {
  assert.equal(pickTarget({ modelRefs: [], effort: 'high', catalog: CATALOG, defaultSelection: null }), null)
  assert.equal(pickTarget({ modelRefs: [], effort: 'high', catalog: CATALOG, defaultSelection: { provider: '', model: '' } }), null)
})

test('pickTarget：档位留空时继承宿主默认档位（不写死）', () => {
  const t = pickTarget({
    modelRefs: ['deepseek/deepseek-flash'],
    effort: '',
    catalog: CATALOG,
    defaultSelection: { provider: 'bit', model: 'x', reasoningEffort: 'max' },
  })
  assert.equal(t.effort, 'max')

  // 宿主默认也没档位 → 留空，调用方就不比档位
  const t2 = pickTarget({
    modelRefs: ['deepseek/deepseek-flash'],
    effort: '',
    catalog: CATALOG,
    defaultSelection: { provider: 'bit', model: 'x' },
  })
  assert.equal(t2.effort, '')

  // 配置里写了就压过宿主默认
  const t3 = pickTarget({
    modelRefs: ['deepseek/deepseek-flash'],
    effort: 'low',
    catalog: CATALOG,
    defaultSelection: { provider: 'bit', model: 'x', reasoningEffort: 'max' },
  })
  assert.equal(t3.effort, 'low')
})

/* ───────────────────── 一致性 ───────────────────── */

test('sameSelection：模型不一致就是不一致', () => {
  const target = { provider: 'a', model: 'x', effort: 'high' }
  assert.equal(sameSelection({ provider: 'a', model: 'y', effort: 'high' }, target), false)
  assert.equal(sameSelection({ provider: 'b', model: 'x', effort: 'high' }, target), false)
  assert.equal(sameSelection(null, target), false)
})

test('sameSelection：档位配了就必须一致（被改回去要能抓到）', () => {
  const target = { provider: 'a', model: 'x', effort: 'high' }
  assert.equal(sameSelection({ provider: 'a', model: 'x', effort: 'high' }, target), true)
  assert.equal(sameSelection({ provider: 'a', model: 'x', effort: 'low' }, target), false)
  assert.equal(sameSelection({ provider: 'a', model: 'x', effort: '' }, target), false)
})

test('sameSelection：档位留空 = 跟随默认，不比档位', () => {
  const target = { provider: 'a', model: 'x', effort: '' }
  assert.equal(sameSelection({ provider: 'a', model: 'x', effort: 'low' }, target), true)
  assert.equal(sameSelection({ provider: 'a', model: 'x', effort: '' }, target), true)
})

test('sameSelection：目标是 null 时永远算一致（没有目标就别动）', () => {
  assert.equal(sameSelection({ provider: 'a', model: 'x', effort: 'high' }, null), true)
  assert.equal(sameSelection(null, null), true)
})

/* ───────────────────── 配置解析 ───────────────────── */

test('配置：默认值（档位默认留空 = 跟随宿主，不写死）', () => {
  assert.equal(DEFAULTS.botModel, '')
  assert.deepEqual(DEFAULTS.botModelFallbacks, [])
  assert.equal(DEFAULTS.botReasoningEffort, '')
  assert.equal(DEFAULTS.botModelLock, true)
})

test('配置：面板发回来的一坨能穿过 parseConfig', () => {
  const a = parseConfig({ botModel: 'deepseek/deepseek-v4-pro', botReasoningEffort: 'LOW' }).config
  assert.equal(a.botModel, 'deepseek/deepseek-v4-pro')
  assert.equal(a.botReasoningEffort, 'low')

  const b = parseConfig({
    botModel: ' deepseek / flash ',
    botModelFallbacks: ['bit/claude-x', 'garbage', 'deepseek/nope'],
    botModelLock: false,
  }).config
  assert.equal(b.botModel, 'deepseek/flash')
  assert.deepEqual(b.botModelFallbacks, ['bit/claude-x', 'deepseek/nope'])
  assert.equal(b.botModelLock, false)

  // 只认真正的 false：字符串 'false' 不能把锁定关掉
  assert.equal(parseConfig({ botModelLock: 'false' }).config.botModelLock, true)
})

test('配置：备用列表全是坏值时记一条 problem，但不影响启动', () => {
  const out = parseConfig({ botModelFallbacks: '这不是模型, 也不是' })
  assert.deepEqual(out.config.botModelFallbacks, [])
  assert.ok(out.problems.some((p) => p.includes('备用模型')), `没有 problem：${JSON.stringify(out.problems)}`)
})
