/**
 * 「把 QQ 这一头钉在指定的模型和思考程度上」的纯逻辑（2026-12-09 加）。
 *
 * 为什么要有这个文件：
 *   DSH 的默认模型是**全局**的。重启之后它回到 profile 里的默认值，
 *   而别的插件（dsh-model-override）还会按它自己的目标改所有会话 ——
 *   QQ 这边就被带着走：上一秒还是 v4-pro，下一秒变成别的模型，思考档位也跟着丢。
 *   她要的是「我这一局固定在 X 模型 / Y 思考程度，谁也别动」。
 *
 * 这里只放**不碰宿主**的部分：怎么解析一条 `provider/model`、怎么在目录里挑第一个
 * 能用的、怎么判断「现在这一局已经是我要的那个了吗」。真正去改会话的是 index.js
 * 里的 ensureBotModel（它要调 sessionController）。
 *
 * 三条纪律：
 *  1. 不抛。所有输入都当成可能被手打错。
 *  2. 不做 IO、不认识 ctx —— 好测。
 *  3. 「挑不到」不编造：目录里一个都没有时，宁可返回第一个原始值并标 fallback，
 *     也不悄悄换成别的模型（换了就是偷偷改他的设定）。
 */

/**
 * @typedef {{id:string, name?:string, models:Array<{id:string, name?:string, efforts?:string[]}>}} CatalogProvider
 * @typedef {{provider:string, model:string, effort:string}} Selection
 */

/**
 * 把一条模型引用拆成 provider / model。
 *
 * 认三种写法：
 *   'deepseek/deepseek-v4-pro'   ← 面板下拉存的就是这个
 *   ' deepseek / deepseek-v4-pro '
 *   { provider:'deepseek', model:'deepseek-v4-pro' }
 *
 * 只有一个斜杠之前/之后为空、或者没有斜杠，一律返回 null。
 *
 * @param {unknown} ref
 * @returns {{provider:string, model:string}|null}
 */
export function splitModelRef(ref) {
  if (ref !== null && typeof ref === 'object') {
    const provider = String(/** @type {any} */ (ref).provider ?? '').trim()
    const model = String(/** @type {any} */ (ref).model ?? '').trim()
    return provider !== '' && model !== '' ? { provider, model } : null
  }
  if (typeof ref !== 'string') return null
  const text = ref.trim()
  if (text === '') return null
  const at = text.indexOf('/')
  if (at <= 0 || at === text.length - 1) return null
  const provider = text.slice(0, at).trim()
  const model = text.slice(at + 1).trim()
  return provider !== '' && model !== '' ? { provider, model } : null
}

/** 拼回 `provider/model`（面板存的就是这个形态）。 */
export function joinModelRef(provider, model) {
  const p = String(provider ?? '').trim()
  const m = String(model ?? '').trim()
  return p !== '' && m !== '' ? `${p}/${m}` : ''
}

/**
 * 把配置里那一坨（字符串 / 数组 / 混着对象）规范成 `['p/m', ...]`。
 *
 * 字符串的切法分两步，因为两种手写习惯都有人用：
 *   `a/x, b/y`        ← 逗号分隔（面板存的是数组，手改 config 的人常这么写）
 *   `a/x b/y`         ← 空格分隔
 * 而 `deepseek / flash` 又是**一条**（斜杠两边习惯性打空格），不能被空格切断。
 * 所以先按逗号切，每段再用 splitModelRef 试一次：model 里没空格就整段算一条，
 * 有空格才按空白再切。
 *
 * 认不出的条目直接丢，不抛。
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeModelRefs(value) {
  const raw = Array.isArray(value) ? value : [value]
  const out = []
  for (const item of raw) {
    const pieces = []
    if (typeof item === 'string') {
      for (const chunk of item.split(/[,;，；]+/)) {
        const seg = chunk.trim()
        if (seg === '') continue
        if (/\s/.test(seg)) {
          const direct = splitModelRef(seg)
          if (direct !== null && !/\s/.test(direct.model)) {
            pieces.push(seg)
            continue
          }
          for (const part of seg.split(/\s+/)) if (part !== '') pieces.push(part)
          continue
        }
        pieces.push(seg)
      }
    } else {
      pieces.push(item)
    }
    for (const piece of pieces) {
      const parsed = splitModelRef(piece)
      if (parsed === null) continue
      const ref = joinModelRef(parsed.provider, parsed.model)
      if (ref !== '' && !out.includes(ref)) out.push(ref)
    }
  }
  return out
}

/** 思考程度规范化：小写、去掉怪字符。认不出的返回空串（= 跟随默认）。 */
export function normalizeEffort(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (text === '') return ''
  // adapter 可能自带档位名，所以不写死白名单，只挡明显不是档位的东西
  return /^[a-z][a-z0-9_-]{1,15}$/.test(text) ? text : ''
}

/**
 * 目录里有没有这个 provider/model。
 * 目录是空数组时一律返回 false —— 调用方会因此退回「用原始值」。
 *
 * @param {CatalogProvider[]} catalog
 * @param {string} provider
 * @param {string} model
 */
export function catalogHas(catalog, provider, model) {
  if (!Array.isArray(catalog)) return false
  for (const p of catalog) {
    if (String(p?.id ?? '') !== provider) continue
    const models = Array.isArray(p?.models) ? p.models : []
    return models.some((m) => String(m?.id ?? '') === model)
  }
  return false
}

/**
 * 目录里所有模型声明过的思考档位（去重，按目录里出现的顺序）。
 *
 * **不预置任何档位**：档位名是 provider / 模型自己声明的（bit 那边是
 * off/low/high/max，别的渠道可能是 minimal/medium）—— 写死一份就等于替宿主
 * 做主了。目录读不到时返回空数组，面板会退成「跟随默认 + 手填」。
 *
 * @param {CatalogProvider[]} catalog
 * @returns {string[]}
 */
export function collectEfforts(catalog) {
  const seen = new Set()
  const out = []
  if (!Array.isArray(catalog)) return out
  for (const p of catalog) {
    for (const m of Array.isArray(p?.models) ? p.models : []) {
      for (const e of Array.isArray(m?.efforts) ? m.efforts : []) {
        const id = String(e ?? '').trim().toLowerCase()
        if (id === '' || seen.has(id)) continue
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

/**
 * 算出「这一局应该用什么」。
 *
 * 优先级：
 *   1. 配置里列了模型 → 按顺序取第一个在目录里的
 *   2. 一个都不在目录里（模型下线了 / 目录读不到）→ 用第一个原始值，标 fallback
 *   3. 配置里没列模型 → 用 DSH 当前的默认（defaultSelection）
 *   4. 连默认都拿不到 → null（调用方就什么都别改）
 *
 * 思考档位：配置里留空 = **跟随 DSH 当前的默认档位**（defaultSelection.reasoningEffort），
 * 而不是插件自己写死一个。宿主默认也读不到时才留空 —— 那种情况不比较档位。
 *
 * @param {{modelRefs?: string[], effort?: string, catalog?: CatalogProvider[],
 *          defaultSelection?: {provider?:string, model?:string, reasoningEffort?:string}|null}} input
 * @returns {{provider:string, model:string, effort:string, fallback:boolean}|null}
 */
export function pickTarget({ modelRefs = [], effort = '', catalog = [], defaultSelection = null } = {}) {
  const refs = Array.isArray(modelRefs) ? modelRefs : []
  const wanted = String(effort ?? '').trim()
  const inherited = wanted === '' ? String(defaultSelection?.reasoningEffort ?? '').trim() : wanted

  if (refs.length > 0) {
    for (const ref of refs) {
      const parsed = splitModelRef(ref)
      if (parsed === null) continue
      if (catalogHas(catalog, parsed.provider, parsed.model)) {
        return { provider: parsed.provider, model: parsed.model, effort: inherited, fallback: false }
      }
    }
    const first = splitModelRef(refs[0])
    if (first !== null) {
      return { provider: first.provider, model: first.model, effort: inherited, fallback: true }
    }
  }

  const provider = String(defaultSelection?.provider ?? '').trim()
  const model = String(defaultSelection?.model ?? '').trim()
  if (provider === '' || model === '') return null
  return { provider, model, effort: inherited, fallback: false }
}

/**
 * 现在这一局是不是已经等于目标了。
 *
 * `effort` 为空 = 宿主默认档位也读不到（极少见），这时候不比档位；
 * 只要非空就必须一致 —— 这正是「思考程度被别的插件改回去了」要抓的那种情况。
 *
 * @param {{provider?:string, model?:string, effort?:string}|null} current
 * @param {{provider:string, model:string, effort:string}|null} target
 */
export function sameSelection(current, target) {
  if (target === null) return true
  if (current === null || typeof current !== 'object') return false
  if (String(current.provider ?? '') !== target.provider) return false
  if (String(current.model ?? '') !== target.model) return false
  if (target.effort === '') return true
  return String(current.effort ?? '') === target.effort
}
