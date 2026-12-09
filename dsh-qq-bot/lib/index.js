/**
 * dsh-qq-bot —— 把 QQ 私聊接到 DSH agent 上的宿主插件。
 *
 * 链路：
 *   QQ → SnowLuma（OneBot v11 WS） → 本插件 → agent.followup()
 *   agent 回复 → session/event(assistant/message) → 本插件 → send_private_msg → QQ
 *
 * 设计约束（都是踩过的）：
 *   - 零依赖：profile 里没有 ws / schemastery / dsh-llm，只用 node:* 内置模块。
 *   - 绝不让插件抛错拖垮宿主：所有 handler 包 try/catch，只 warn。
 *   - QQ 会话是独立的 sessionId + 独立 cwd，出站只认这些会话，
 *     否则你在 DSH GUI 里说的话会被当成回复发到 QQ 上。
 *
 * @module dsh-qq-bot
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { createUpdater, readLocalVersion } from './self-update.mjs'

import { buildSocketUrl, parseConfig } from './config.js'
import { ALIVE_GROUPS, BOT_GROUPS } from './settings-schema.mjs'
import {
  QUOTE_MISSING,
  RateLimiter,
  cleanMarkdown,
  countForwardSegments,
  countImageSegments,
  expandQuote,
  extractText,
  hasImageSegments,
  isAllowedUser,
  limitImageSegments,
  looksLikeWork,
  looksRejected,
  normalizeForwardId,
  randomIn,
  segmentText,
  sleep,
  splitLongText,
  stripTrailingPeriod,
  takeMergeMarker,
} from './policy.mjs'
import { OneBotClient, STATE } from './onebot.mjs'
import { createImageStore } from './image-store.js'
import { formatBytes, parseImageSegments, stampParts } from './images.mjs'
import { downloadTo, extractFrames, ffmpegAvailable } from './video.mjs'
import { renderForward } from './forward.mjs'
import { socialEventToText } from './notice.mjs'
import { ALLOWED_ACTIONS, checkAction, clampTarget } from './api-allowlist.mjs'
import { checkBudget, emptyBudget, rollDay, takeBudget } from './interact-budget.mjs'
import { isFarewell, shouldStopHere } from './goodnight.mjs'
import { judgeTurnSilence } from './silence.mjs'
import { judgeWatchdog } from './watchdog.mjs'
import { isDuplicateMessage } from './dedupe.mjs'
import { ROTATE_ACTION, evaluate, parseState, parseSwitchEvent, shortUrl } from './node-rotate.mjs'
import {
  bumpMessages as bumpHistoryMessages,
  closeEntry,
  describeReason,
  emptyHistory,
  hasSession as hasHistorySession,
  listFor,
  loadHistory,
  openEntry,
  saveHistory,
} from './session-history.mjs'
import { clearRestartMarker, inspectRestartMarker, restartMarkerPath } from './restart-new-session.mjs'
import { collectEfforts, pickTarget, sameSelection } from './bot-model.mjs'

/** cordis 插件名。 */
export const name = 'dsh-qq-bot'

/** 本插件注册的消息来源标记（真人发言走这个）。 */
export const SOURCE_KIND = 'qq'

/**
 * 给 QQ 这一局设的思考等级（写死）。
 *
 * 为什么不让 dsh-model-override 统一管：它是对**所有活会话**生效的，
 * 一改思考等级就把用户自己正在用的 DSH 对话也一起顶掉（2026-10-28 现场抓到的）。
 * 所以这里只用 sessionController.selectModel 打她这一个 sessionId，
 * 别人的会话一个字都不动。
 *
 * 想要更省可以改成 'low'；老宿主 / 别的 provider 不认这个档位时只记一条 WARN，不影响聊天。
 */
export const TASK_REASONING_EFFORT = 'high'

/**
 * 插件派活（每日说说 / 说说轮询）用的 source.kind。
 *
 * ⚠️ 2026-10-27 的血：这里原本写的是 `'plugin'`。
 * DSH v4 会话格式**显式拒绝** `kind === 'plugin'`
 * （dsh-session-format-v3-to-v4/lib/index.js:126 → "format v4 message requires a producer-owned source kind"），
 * 于是这条消息一进队列，整个会话的写盘就抛 SessionFormatError，
 * 之后所有消息只进不出 —— 表面上就是「她不回我了」。
 * v3 那边同样不认：v3 的正规写法是 `{kind:'plugin', plugin:'xxx'}`，缺 plugin 字段照样抛。
 *
 * 现在改成自有 kind，和官方范本一致（dsh-schedule 投递用的是 `{kind:'schedule'}`）：
 * 非空、且不是 'plugin'，v3/v4 两道校验都过。
 *
 * 也不能图省事用 'qq' —— 那个在记忆插件的白名单里（默认 `user,qq`），
 * 插件派的活会被当成他亲手打的字记进记忆库。
 */
export const TASK_SOURCE_KIND = 'dsh-qq-bot'

/**
 * 数据目录与日志目录。
 *
 * 刻意**不写死任何绝对路径** —— 这个包是给别人装的，写死作者机器上的路径
 * 会让别人一装就废（而且那种路径本身就是隐私）。
 * 真值在 apply() 里按 config.dataDir 算；留空则落到 `~/.dsh-qq-bot`。
 */
let DATA_DIR = ''
let LOG_DIR = ''
let LOG_FILE = ''
/**
 * 当前生效的配置对象（就是 apply 里那个，热载会原地改它）。
 * 模块级的 writeLog 要读 logRotateMB，只留这一个引用，别复制。
 */
let activeConfig = null

/** 保证目录存在（失败只忽略，不能因此不启动）。 */
function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // 目录建不出来就退化成不写日志
  }
}

/**
 * 日志轮转：超过上限就把 qq-bot.log 改名成 qq-bot.log.1（只留一份旧的），重新开始写。
 *
 * 为什么要有：这个文件只长不缩，一天几千行，跑久了排查反而更难 ——
 * 2026-10-28 之前它已经几百 KB，而且 WARN（零正文 / 看门狗）会越来越多。
 *
 * 用累加字节数判断，不每行 stat 一次：写日志是热路径，别为它多做一次系统调用。
 */
let logBytes = 0

/** 挂上日志文件时调用一次：把已有大小算进计数，别一启动就先轮转一次。 */
function noteLogFile(file) {
  LOG_FILE = file
  logBytes = 0
  try {
    logBytes = statSync(file).size
  } catch {
    // 还没有这个文件，从 0 开始
  }
}

function rotateLogIfNeeded(limitBytes) {
  if (!(limitBytes > 0)) return
  if (logBytes <= limitBytes) return
  logBytes = 0
  try {
    // 只保留一份旧的：第二次轮转时直接覆盖 .1，不做 qq-bot.log.9 那种堆叠
    renameSync(LOG_FILE, `${LOG_FILE}.1`)
  } catch {
    // 改不了名就继续往原文件写（总比丢日志强），下次再试
  }
}

/** 写一行日志：文件 + 控制台。文件写失败不影响运行。 */
function writeLog(level, message) {
  const line = `${new Date().toISOString()} [${level}] ${message}`
  if (LOG_FILE !== '') {
    try {
      appendFileSync(LOG_FILE, `${line}\n`)
      logBytes += Buffer.byteLength(line) + 1
      rotateLogIfNeeded(activeConfig !== null ? Math.round(Number(activeConfig.logRotateMB) || 0) * 1024 * 1024 : 0)
    } catch {
      // 磁盘满 / 没权限：放弃文件日志
    }
  }
  if (level === 'ERROR') console.error(`[dsh-qq-bot] ${message}`)
  else if (level === 'WARN') console.warn(`[dsh-qq-bot] ${message}`)
  else console.log(`[dsh-qq-bot] ${message}`)
}

/* ── 配置文件：设置页保存的就是它 ─────────────────────────────────────────
   路径固定为 <DATA_DIR>/config.json，内容是一份扁平化的 config 对象。
   读的时候永远容错（坏了就当没有，退回 cordis 里的出厂值）。 */
/* ── 设置页同源 API 用的小工具 ──────────────────────────────────────────── */

/** 配置页的 API 前缀（浏览器半侧 fetch 它）。 */
const API_PREFIX = '/api/dsh-qq-bot'

function sendJson(res, status, payload) {
  try {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(payload))
  } catch {
    // 响应已经关掉了就别再抛
  }
}

function readBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limitBytes) {
        req.destroy()
        reject(new Error('请求体过大'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

let CONFIG_FILE = ''
/** alive（活人感插件）的配置文件；只用于调参面板读写，跟本插件的 config.json 同目录。 */
let ALIVE_CONFIG_FILE = ''

function readJsonFile(file) {
  try {
    /* 别的程序写出来的 JSON 可能带 UTF-8 BOM（PowerShell 的
       `New-Object System.Text.UTF8Encoding($true)` 就会写），而 JSON.parse
       遇到 U+FEFF 直接抛 "Unexpected token"。

       2026-11-05 就是这么炸的：hostguard.ps1 用带 BOM 的编码写
       hostguard-state.json，这里读成 null → 「状态文件里没有心跳」→
       每 90 秒拉起一个 hostguard，1237 次全是空转（每个新进程起来看见
       老 pid 还活着，被自己的单实例锁挡回去，立刻就退）。

       所以读的时候统一剥一次 BOM，别再让一个字节把整条保活链带进死循环。 */
    const text = readFileSync(file, 'utf8')
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch {
    return null
  }
}

function writeJsonFile(file, value) {
  try {
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 点号路径读（`moodRates.missing` 这种两层的也能读）。 */
function pickByPath(obj, dotted) {
  let cur = obj
  for (const part of String(dotted).split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[part]
  }
  return cur
}

/** 点号路径写（中间层不是对象就补成对象）。 */
function putByPath(obj, dotted, value) {
  const parts = String(dotted).split('.')
  let cur = obj
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]
    if (cur[key] === null || typeof cur[key] !== 'object' || Array.isArray(cur[key])) cur[key] = {}
    cur = cur[key]
  }
  cur[parts[parts.length - 1]] = value
  return obj
}

/**
 * config 支持、但界面上**故意不露**的项（嵌套对象 / 长提示文案）。
 * 漏了它们不会让面板变空，但一次「保存」就会把它们从 config.json 里抹掉，
 * 所以显式列出来保命。
 */
const PERSIST_EXTRA = Object.freeze([
  'sessionIdPrefix',
  'rateLimit',
  'maxQueue',
  'segment',
  'typingDelayMs',
  'cleanMarkdown',
  'rateLimitReply',
  'busyReply',
  'reconnect',
  'rolloverNotice',
  'stuckRolloverNotice',
  'zeroTextNudgeText',
  'watchdogNudgeText',
])

/**
 * 从配置对象里挑出「设置页能改、且允许落盘」的字段（不落敏感派生值）。
 *
 * 2026-10-28 改成**表驱动**：调参表（settings-schema.mjs）里出现的 path 一律落盘。
 * 上一版是手抄白名单，抄的时候漏了 18 项（每日说说 7 / 说说互动 4 / 看门狗 3 /
 * 互动额度 4 …）——面板上看得见、点保存也返回成功，但写进 config.json 那一步被
 * 静默丢掉，表现就是「改了没反应、重启还是老值」。手抄的地方迟早会再漏，所以
 * 现在只认 settings-schema.mjs 一处。
 */
export function pickPersistable(config) {
  const out = {}
  for (const group of BOT_GROUPS) {
    for (const field of group.fields) {
      const value = pickByPath(config, field.path)
      if (value !== undefined) putByPath(out, field.path, value)
    }
  }
  for (const key of PERSIST_EXTRA) {
    if (config[key] !== undefined) out[key] = config[key]
  }
  return out
}

/**
 * 造一条 user 角色消息。
 * 不用 @deepseek-ai/dsh-llm 的 createUserMessage（profile 里没有这个包），
 * 但结构照着它来：{ id, role, content, source }，id 是 uuid 字符串。
 *
 * content 里可以放原生 image block —— 这是模型**不用调工具就直接看得见**的通道
 * （结构是从 DSH 自己落盘的会话记录里挖出来的实证，见 lib/attachment.js 的注释）。
 */
function createQqUserMessage({ text, images = [], uin, messageId, at }) {
  /** @type {Array<object>} */
  const content = []
  for (const img of Array.isArray(images) ? images : []) {
    if (img && img.block) content.push(img.block)
  }
  if (typeof text === 'string' && text !== '') content.push({ type: 'text', text })
  if (content.length === 0) content.push({ type: 'text', text: '（空消息）' })

  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content,
    source: Object.freeze({
      kind: SOURCE_KIND,
      uin: String(uin),
      qqMessageId: messageId ?? null,
      at: at ?? new Date().toISOString(),
    }),
  })
}

/**
 * 造一条「插件派的活」的 user 消息 —— 日记、说说轮询走这条。
 *
 * 和 createQqUserMessage 的区别就是没有 uin：这条不是他发的。
 * source 里只留 kind + reason，别加额外字段 —— 会话格式对 source 的校验
 * 现在只看 kind，但多写的键以后被当成来源元数据解释就麻烦了。
 *
 * @param {{text: string, reason: string, kind: string}} args
 */
function createTaskMessage({ text, reason, kind }) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: Object.freeze({ kind, reason }),
  })
}

/**
 * 把「他说的原话」和「他发来的东西」拼成一条给模型看的正文。
 *
 * 两条路径要分开说：
 *   - 原生附件成功 → 图已经在 content 数组里，这里只报个文件名，帮她以后回忆
 *   - 原生附件失败 → 必须把绝对路径 + `read_image` 指令写清楚，否则她只能瞎猜
 * 语音和视频是**明着说做不到**：模型没有耳朵、也吃不下视频，
 * 与其让她编一段"我听到了"，不如让她老实说"这条我听不了，打字给我"。
 *
 * 2026-10-30 补：除了「拿到了什么」，这里还得说清楚「有什么没拿到」——
 * 图全没取到、引用里的图没取到、合并转发没展开，这三种在正文里都看不出来。
 * 末尾那几个 *Missing / forwards 参数就是干这个的。
 */
export function buildInboundText(
  text,
  collected,
  { nativeImages = false, quotedCount = 0, forwards = 0, imagesMissing = 0, quotedImagesMissing = 0 } = {},
) {
  const lines = []
  if (typeof text === 'string' && text !== '') lines.push(text)

  const images = collected?.images ?? []
  if (images.length > 0) {
    // 引用带图的张数也并进了 images。分开说清楚，否则她分不清哪张是他刚发的、
    // 哪张是他引用的那条里的 —— 这两件事的「他想要什么」完全不一样。
    const quoted = Math.min(Math.max(0, Math.floor(Number(quotedCount) || 0)), images.length)
    const fromQuote = quoted > 0 ? `，其中 ${quoted} 张来自他引用的那条` : ''
    lines.push(nativeImages
      ? `[${quoted > 0 ? '这条消息' : '他发来'} ${images.length} 张图片${fromQuote}，已经贴在这条消息里了，直接看]`
      : `[${quoted > 0 ? '这条消息' : '他发来'} ${images.length} 张图片${fromQuote}，存在下面这些路径：]`)
    images.forEach((img, i) => {
      const dims = img.width > 0 && img.height > 0 ? `${img.width}×${img.height}` : '尺寸未知'
      const kind = img.kind === 'mface' ? '表情' : '图片'
      const where = nativeImages ? img.file : img.path
      lines.push(`  ${i + 1}. ${where}（${kind}，${dims}，${formatBytes(img.bytes)}）`)
    })
    if (nativeImages) {
      // 原生附件是走 DSH 内部格式的，万一宿主不认这套（升级 / 换实现），
      // 这一行是她最后的退路 —— 一个看不见的图库比多一次工具调用糟得多
      const firstPath = images[0]?.path ?? ''
      const dir = firstPath !== '' ? dirname(firstPath) : ''
      if (dir !== '') lines.push(`[如果上面那几张没显示出来，本地备份在 ${dir}，用 read_image 按文件名读]`)
    } else {
      lines.push('[用 read_image 逐张看清楚再回答；别装作看过，也别只按文件名猜内容]')
    }
  }

  /* ── 没取到的图 / 引用的图 / 合并转发 ─────────────────────────────────────
     2026-10-30 补的三段。共同点是「正文里那个占位看不出异常」：
       · 图下载失败 → 只剩裸的 `[图片]`，她以为那就是全部
       · 引用里带图但没取到 → 引文有、图没有，她以为引用里只有文字
       · 合并转发 → 只有 id，没人叫她展开，她就当没看见
     少说一句的下场是她只能回「图没传过来」「你发的是空的」。 */

  const forwardCount = Math.max(0, Math.floor(Number(forwards) || 0))
  if (forwardCount > 0) {
    lines.push(
      `[他发了 ${forwardCount} 条合并转发 —— 内容不在正文里，只给了 id。` +
        '必须调 qq_read_forward 把 id 展开才看得到；不展开就等于没看见，别猜里面写了什么]',
    )
  }

  const missingImages = Math.max(0, Math.floor(Number(imagesMissing) || 0))
  if (missingImages > 0 && images.length === 0) {
    lines.push(
      `[这条消息里本来有 ${missingImages} 张图，一张都没取到（下载失败或者没有可用地址）。` +
        '别假装看见、也别按文件名猜内容 —— 直接跟他说没收到，让他重发]',
    )
  }

  const missingInQuote = Math.max(0, Math.floor(Number(quotedImagesMissing) || 0))
  if (missingInQuote > 0 && quotedCount === 0) {
    lines.push(
      `[他引用的那条里还有 ${missingInQuote} 张图没取到 —— 引文是他引的那句话，图你没有。` +
        '要说得上话就得先承认没看到那张图]',
    )
  }

  const files = collected?.files ?? []
  if (files.length > 0) {
    lines.push(`[他发来 ${files.length} 个文件，已存到本地：]`)
    files.forEach((f, i) => lines.push(`  ${i + 1}. ${f.path}（${f.name}，${formatBytes(f.bytes)}）`))
    lines.push('[先看文件类型再决定怎么开：纯文本直接读，pdf / docx / xlsx 用对应的工具]')
  }

  const voices = collected?.voices ?? []
  if (voices.length > 0) {
    lines.push(`[他发来 ${voices.length} 条语音 —— 我这边听不了音频，别假装听懂，直接跟他说清楚，让他打字]`)
  }

  const videos = collected?.videos ?? []
  if (videos.length > 0) {
    lines.push(`[他发来 ${videos.length} 段视频 —— 别急着说看不了，先调 qq_video_frames（不传参数就用他最后发的这段），它会抽几帧出来给你看]`)
  }

  return lines.join('\n')
}

/**
 * 造一个宿主认可的空会话 id。
 *
 * 两条硬约束（都是 2026-10-25 那次「消息进来了却一个字都不回」踩出来的）：
 *   1. `agents.create()` **必须**显式传 sessionId。不传的话宿主内部 agent.id 是
 *      undefined，而它 enter() 时会校验 `agent.id !== agent.session.id`，直接抛
 *      `agent id "undefined" does not match session id "session-1"`，
 *      消息在进 agent 之前就死了。
 *   2. 形态必须是 `session-<uuid>`：GUI 建的、落盘目录名、`resolveAgent()` 恢复
 *      走的是同一套命名，自造前缀（qq-123）只会得到一个重启后就找不回的会话。
 */
function mintSessionId() {
  return `session-${randomUUID()}`
}

/** 从 assistant 消息里取文本。 */
function assistantText(event) {
  const content = event?.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim()
}

/**
 * assistant 这一步的「思考」有多少字。
 *
 * 用来分辨两种零正文：思考里躺着整段回复 = 答案写错通道了（该催），
 * 思考里也是空的 = 她本来就没打算说话（别催）。
 */
function assistantReasoningLen(event) {
  const content = event?.data?.message?.content
  if (!Array.isArray(content)) return 0
  let len = 0
  for (const block of content) {
    if (block && block.type === 'reasoning' && typeof block.text === 'string') len += block.text.length
  }
  return len
}

/** assistant 这一步调了几次工具（两家宿主字段名不一样，都认）。 */
function assistantToolCallCount(event) {
  const message = event?.data?.message
  const direct = Array.isArray(message?.toolCalls) ? message.toolCalls.length : 0
  const content = message?.content
  const inContent = Array.isArray(content)
    ? content.filter((b) => b && (b.type === 'tool-call' || b.type === 'toolCall')).length
    : 0
  return Math.max(direct, inContent)
}

/**
 * 插件入口。
 * @param {any} ctx cordis 宿主上下文
 * @param {unknown} rawConfig cordis.patch.yml 里的 config
 */
export function apply(ctx, rawConfig) {
  const parsedBase = parseConfig(rawConfig)

  /* ── 数据目录：首次启动在这里初始化，之后一直复用 ──────────────────────
     全部落在 config.dataDir（默认 ~/.dsh-qq-bot），不碰任何作者机器上的路径。 */
  DATA_DIR = parsedBase.config.dataDir !== '' ? parsedBase.config.dataDir : join(homedir(), '.dsh-qq-bot')
  LOG_DIR = join(DATA_DIR, 'logs')
  ensureDir(DATA_DIR)
  ensureDir(LOG_DIR)
  noteLogFile(join(LOG_DIR, 'qq-bot.log'))
  CONFIG_FILE = join(DATA_DIR, 'config.json')
  /** alive 的配置文件。它没有对外接口，只能写它自己那份 json —— 和本插件共用一个 dataDir。 */
  ALIVE_CONFIG_FILE = join(DATA_DIR, 'alive-config.json')


  /* 设置页保存过的值优先于 cordis.patch.yml 里的出厂默认 —— 这样用户在界面上
     点一下就能改，不用去动 profile 的 YAML（那文件改错会让整个宿主起不来）。 */
  const savedConfig = readJsonFile(CONFIG_FILE)
  const { config, problems } = savedConfig !== null && typeof savedConfig === 'object'
    ? parseConfig({ ...(rawConfig ?? {}), ...savedConfig })
    : parsedBase

  // 让模块级的 writeLog 能读到日志轮转上限（热载原地改 config，引用不用换）
  activeConfig = config

  if (config.memesDir === '') config.memesDir = join(DATA_DIR, 'memes')
  ensureDir(config.memesDir)

  /* ── 入站图片仓库（2026-10-25 加）──────────────────────────────────────
     收到图片 → 下载存本地 → 把路径贴进消息让模型 read_image → 记一份索引。
     建不起来不影响聊天，退回原来的「[图片]」占位。 */
  if (config.imageDir === '') config.imageDir = join(DATA_DIR, 'images')

  /** @type {ReturnType<typeof createImageStore> | null} */
  /** 最近一段视频（qq_video_frames 抽帧用）。只在内存里，重启就清。 */
 let lastVideo = null
 let imageStore = null

  function rebuildImageStore(reason) {
    imageStore = null
    if (!config.imageEnabled) {
      writeLog('INFO', `图片功能关着（${reason}）—— 收到图只写「[图片]」占位`)
      return
    }
    try {
      imageStore = createImageStore({
        dir: config.imageDir,
        limitBytes: config.imageCacheLimitMB * 1024 * 1024,
        purgeBytes: config.imageCachePurgeMB * 1024 * 1024,
        maxBytes: config.imageMaxMB * 1024 * 1024,
        timeoutMs: config.imageTimeoutMs,
        // 原生附件：写进 <DSH_HOME>/attachments/v1/objects/，模型直接看得见图
        dshHome: process.env.DSH_HOME ?? '',
        // 他发来的 zip / pdf / docx 存这儿
        filesDir: join(DATA_DIR, 'files'),
        log: writeLog,
      })
      const st = imageStore.startup()
      writeLog('INFO', `图片仓库就绪（${reason}）：${st.dir} —— 现有 ${st.count} 张 / ${formatBytes(st.bytes)}，`
        + `上限 ${formatBytes(st.limitBytes)}，超了从最老的删起（一次约 ${formatBytes(st.purgeBytes)}）`)
      writeLog('INFO', process.env.DSH_HOME
        ? `原生识图：开 —— 图片会写成 DSH 附件（${process.env.DSH_HOME}），模型不用 read_image 也看得见`
        : '原生识图：关 —— 没拿到 DSH_HOME，退回「存本地 + 让模型 read_image」')
    } catch (err) {
      imageStore = null
      writeLog('WARN', `图片仓库没起来（${err instanceof Error ? err.message : String(err)}），这次按纯文本处理图片`)
    }
  }

  rebuildImageStore('启动')

  /* 没有配置文件时先落一份基线：这样「托盘设置窗口」一打开读到的就是**当前真实生效**的
     那套值，而不是一堆空控件让人以为自己配置丢了。 */
  if (savedConfig === null) {
    writeJsonFile(CONFIG_FILE, pickPersistable(config))
    writeLog('INFO', `已生成配置基线：${CONFIG_FILE}`)
  }

  /* 热载：设置窗口（tools\settings-ui.ps1）改完保存，这里立刻应用，不用重启 DSH。
     连接相关的四项（baseUrl/accessToken/allowUsers/selfId）仍要重连才生效。 */
  try {
    watchFile(CONFIG_FILE, { interval: 800 }, () => {
      const next = readJsonFile(CONFIG_FILE)
      if (next === null || typeof next !== 'object') return
      try {
        const parsed = parseConfig({ ...(rawConfig ?? {}), ...next })
        const beforeImageKey = `${config.imageEnabled}|${config.imageDir}|${config.imageCacheLimitMB}|${config.imageCachePurgeMB}|${config.imageMaxMB}`
        Object.assign(config, parsed.config)
        if (config.memesDir === '') config.memesDir = join(DATA_DIR, 'memes')
        if (config.imageDir === '') config.imageDir = join(DATA_DIR, 'images')
        const afterImageKey = `${config.imageEnabled}|${config.imageDir}|${config.imageCacheLimitMB}|${config.imageCachePurgeMB}|${config.imageMaxMB}`
        // 图片那几项变了才重建仓库 —— 每存一次配置就重建会白白重扫一遍目录
        if (afterImageKey !== beforeImageKey) rebuildImageStore('配置热应用')
        writeLog('INFO', '配置文件变了，已热应用（连接参数请点「重新连接」）')
      } catch (err) {
        writeLog('WARN', `配置文件热载失败：${err instanceof Error ? err.message : String(err)}`)
      }
    })
    ctx.effect(() => () => {
      try {
        unwatchFile(CONFIG_FILE)
      } catch {
        // 关不掉就算了
      }
    }, 'dsh-qq-bot: config watch')
  } catch (err) {
    writeLog('WARN', `配置热载没挂上（改配置后需重载插件）：${err instanceof Error ? err.message : String(err)}`)
  }

  /** 会话映射：uin → { sessionId, agent, handle, createdAt } */
  const sessions = new Map()
  /** 正在创建 agent 的 promise，避免重复创建 */
  const creating = new Map()
  /** 每个会话的排队计数 */
  const queueDepth = new Map()
  /**
   * 每人最后一条入站正文和时间 —— 用来判「重复消息」。
   * 只存一行文本和时间戳，不存整个事件。
   * @type {Map<string, {text: string, at: number}>}
   */
  const lastInbound = new Map()

  /* ── 固定的模型 / 思考程度（2026-12-09 加）────────────────────────────────
   *
   * 起因：DSH 的默认模型是**全局**的。重启后它回到 profile 里的默认值，
   * dsh-model-override 这类插件还会按自己的目标改所有会话 —— QQ 这一头就被
   * 带着走（他原话：「每次重启后默认对话模型都会被改变，很难受」）。
   *
   * 所以这一块只做一件事：把**这个 QQ 会话**钉在他指定的模型和思考程度上，
   * 每轮对话前比对一次，不一致就改回来。别人的会话一个字都不动
   * （不用 model-override 的 applySelection —— 那个是对所有活会话生效的）。
   *
   * 三个边界：
   *  1. 只在有活 agent 的时候设。冷会话设了也可能丢，等它恢复后这一轮再设。
   *  2. 已经一致就什么都不写 —— 每轮都往会话里写一条 selection 会污染日志和缓存。
   *  3. 失败只记日志（同一个会话 60 秒最多一条），绝不影响聊天。
   */

  /** 模型目录缓存。llm.listProviders() 是异步的，别每轮都去问一遍。 */
  let modelCatalogCache = { at: 0, list: [] }
  const MODEL_CATALOG_TTL_MS = 60_000
  /** 同一个会话的纠正失败日志，60 秒最多一条。 */
  const modelWarnAt = new Map()

  /**
   * 去宿主问一次 provider / model 目录。
   * 失败返回上一次的缓存（没有就是空数组）—— 目录读不到不该让锁定功能失效，
   * 那种时候 pickTarget 会退回「用配置里写的原始值」。
   *
   * @param {boolean} [force]
   * @returns {Promise<Array<{id:string, name?:string, models:Array<{id:string, name?:string, efforts:string[]}>}>>}
   */
  async function readModelCatalog(force = false) {
    if (!force && Date.now() - modelCatalogCache.at < MODEL_CATALOG_TTL_MS) return modelCatalogCache.list
    const llm = ctx.get('llm')
    if (!llm || typeof llm.listProviders !== 'function') return modelCatalogCache.list
    try {
      const providers = await llm.listProviders()
      const out = []
      for (const raw of Array.isArray(providers) ? providers : []) {
        const id = String(raw?.id ?? raw?.provider ?? raw?.route ?? '').trim()
        if (id === '') continue
        let models = []
        try {
          models = typeof llm.listModels === 'function' ? await llm.listModels(id) : []
        } catch {
          models = []
        }
        out.push({
          id,
          name: String(raw?.displayName ?? raw?.name ?? id),
          models: (Array.isArray(models) ? models : [])
            .map((m) => ({
              id: String(m?.id ?? m?.model ?? '').trim(),
              name: String(m?.name ?? m?.id ?? ''),
              efforts: Object.keys(m?.reasoningEfforts ?? {}),
            }))
            .filter((m) => m.id !== ''),
        })
      }
      modelCatalogCache = { at: Date.now(), list: out }
    } catch (err) {
      writeLog('WARN', `读模型目录失败（用上一次的）：${err instanceof Error ? err.message : String(err)}`)
    }
    return modelCatalogCache.list
  }

  /** 这一局现在实际挂着哪个模型（先看「待生效」，再看「上一次请求真用的」）。 */
  function sessionSelection(agent) {
    const projections = ctx.get('sessionProjections')
    try {
      const state = projections?.stateOf?.(agent?.session, 'modelSelection')
      const pending = state?.pending ?? null
      if (pending !== null && typeof pending?.provider === 'string' && pending.provider !== '') {
        return {
          provider: pending.provider,
          model: String(pending.model ?? ''),
          effort: pending.reasoningEffort === undefined ? '' : String(pending.reasoningEffort),
        }
      }
    } catch {
      // projection 没注册：退回看请求头
    }
    try {
      const cfg = agent?.session?.requestHeader?.()?.config ?? null
      if (cfg !== null && cfg !== undefined && typeof cfg.provider === 'string' && cfg.provider !== '') {
        return {
          provider: cfg.provider,
          model: String(cfg.model ?? ''),
          effort: cfg.reasoningEffort === undefined ? '' : String(cfg.reasoningEffort),
        }
      }
    } catch {
      // 会话还没跑过任何请求
    }
    return null
  }

  /** 算出这一局该用什么（配置优先，配置空则跟随 DSH 默认）。 */
  async function resolveBotTarget() {
    const dm = ctx.get('agentDefaultModel')
    const fallbackSel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null
    const refs = [config.botModel, ...(Array.isArray(config.botModelFallbacks) ? config.botModelFallbacks : [])]
      .filter((s) => typeof s === 'string' && s !== '')
    const input = { modelRefs: refs, effort: config.botReasoningEffort, defaultSelection: fallbackSel }

    // 先用缓存目录算。命中缓存时不碰宿主，消息路径上不额外等一次 IPC。
    let target = pickTarget({ ...input, catalog: modelCatalogCache.list })
    // 配了模型、但缓存里查不到（目录还没读过 / 模型刚加进去）→ 强制刷一次再算
    if (target !== null && refs.length > 0 && target.fallback) {
      target = pickTarget({ ...input, catalog: await readModelCatalog(true) })
    }
    return target
  }

  /**
   * 检查 + 纠正。
   *
   * @param {string} sessionId
   * @param {string} why 日志里写清楚是哪个时机（新建 / 换局后 / 入站 / 定时校正）
   * @param {'turn'|'once'} [mode]
   *   turn = 每轮检查（受 botModelLock 管）；once = 新建 / 换局这种一次性场合，锁不锁都设
   * @returns {Promise<{ok:boolean, changed:boolean, target?:object|null, note?:string}>}
   */
  async function ensureBotModel(sessionId, why, mode = 'turn') {
    if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, changed: false }
    if (mode === 'turn' && !config.botModelLock) return { ok: true, changed: false, note: '锁定关着' }

    const agents = ctx.get('agents')
    const agent = typeof agents?.get === 'function' ? (agents.get(sessionId) ?? null) : null
    // 冷会话先不设：等它恢复（ensureSession 里那条路）之后这一轮会再走一遍
    if (agent === null) return { ok: false, changed: false, note: '会话还没活' }

    const target = await resolveBotTarget()
    if (target === null) return { ok: false, changed: false, note: '没有可用的目标模型' }

    const current = sessionSelection(agent)
    if (sameSelection(current, target)) return { ok: true, changed: false, target }

    const service = ctx.get('sessionController')
    if (!service || typeof service.selectModel !== 'function') {
      return { ok: false, changed: false, target, note: '宿主没有 sessionController.selectModel' }
    }
    try {
      await service.selectModel({
        sessionId,
        provider: target.provider,
        model: target.model,
        ...(target.effort === '' ? {} : { reasoningEffort: target.effort }),
      })
      const from = current === null ? '（还没跑过请求）' : `${current.provider}/${current.model}${current.effort ? ' ' + current.effort : ''}`
      writeLog(
        'INFO',
        `模型校正（${why}）：${from} → ${target.provider}/${target.model}${target.effort ? ' ' + target.effort : ''}` +
          (target.fallback ? '（目录里查不到这个模型，按配置原样试）' : ''),
      )
      return { ok: true, changed: true, target }
    } catch (err) {
      const now = Date.now()
      const last = modelWarnAt.get(sessionId) ?? 0
      if (now - last > 60_000) {
        modelWarnAt.set(sessionId, now)
        writeLog(
          'WARN',
          `模型没设上（不影响聊天）：${err instanceof Error ? err.message : String(err)} —— 目标 ${target.provider}/${target.model}`,
        )
      }
      return { ok: false, changed: false, target, note: err instanceof Error ? err.message : String(err) }
    }
  }

  /** 把 ensureBotModel 包成「不 await、也不抛」的那种调用（给同步路径用）。 */
  function ensureBotModelSoon(sessionId, why, mode = 'turn') {
    void ensureBotModel(sessionId, why, mode).catch(() => {})
  }

  /** 对映射里所有会话校正一遍（启动后、每 60 秒各一次）。 */
  async function catchUpBotModels(why) {
    for (const [, record] of sessions) {
      if (typeof record?.sessionId !== 'string' || record.sessionId === '') continue
      await ensureBotModel(record.sessionId, why, 'turn')
    }
  }

  /**
   * 只给她这一局设思考等级 / 模型，别人的会话一个都不动。
   *
   * 2026-12-09 起它只是 ensureBotModel 的旧名字：模型和档位都按配置来，
   * 不再写死 TASK_REASONING_EFFORT（那个常量留着当默认值的来源）。
   *
   * @param {string} sessionId
   * @param {string} why 日志里说明是哪个时机设的（复用活会话 / 新建 / 换局后）
   */
  async function applyTaskEffort(sessionId, why) {
    await ensureBotModel(sessionId, why, 'once')
  }
  /** 限流器按 uin 分 */
  const limiters = new Map()
  /** 正在处理的发送链，保证同一会话的消息按顺序发 */
  const sendChains = new Map()
  /**
   * 换局瞬间的残留事件：旧 sessionId → uin。
   * 换局是把映射指向新会话，但旧会话这一轮可能还有事件在路上（多步 agent 每个 step 都会发
   * assistant/message），不认这些 id 就会把本轮真正的回复吞掉 —— 2026-10-25 压测时就这么丢过一次。
   */
  const legacyIds = new Map()
  /** 正在换局的 uin（一轮里多个 assistant/message 会并发判定） */
  const rollingOver = new Set()
  /** 每个 uin 上一次换局的时刻（宽限期用） */
  const rolloverAt = new Map()

  const mapPath = join(DATA_DIR, 'qq-session-map.json')
  const historyPath = join(DATA_DIR, 'qq-session-history.json')
  const controlPath = join(DATA_DIR, 'qq-bot-control.json')

  /* ── 会话履历（2026-11-07）──────────────────────────────────────────────
   *
   * 换局之后旧的那一局会从 `qq-session-map.json` 里消失，会话文件却还在磁盘上。
   * 想在面板里「切回之前那局」就必须有人记得它 —— 这就是这份履历的用处。
   *
   * 三条纪律（都写在 session-history.mjs 里，这里只负责接上）：
   *  · 记不进去只写一行日志，**绝不影响换局和收发**；
   *  · 落盘防抖 1 秒，连着换两局不会写两次盘；
   *  · 只读它、不改主链路。
   */
  let historyData = emptyHistory()
  let historyLoaded = false
  let historyFlushTimer = null
  /**
   * 回填只做一次。**必须在这里声明**：apply() 底下有两条早退（enabled=false /
   * allowUsers 为空），早退之后的行不会执行，`let` 就会留在 TDZ 里 ——
   * 关了插件再看面板会直接 500（2026-11-07 的冒烟就是这么抓到的）。
   */
  let backfillState = { done: false, running: null, added: 0, reason: '' }

  function ensureHistoryLoaded() {
    if (historyLoaded) return historyData
    historyLoaded = true
    historyData = loadHistory(historyPath)
    return historyData
  }

  /** 防抖落盘：1 秒内的多次记账合并成一次写。 */
  function saveHistorySoon() {
    if (historyFlushTimer !== null) return
    historyFlushTimer = setTimeout(() => {
      historyFlushTimer = null
      try {
        if (!saveHistory(historyPath, historyData)) writeLog('WARN', '会话履历落盘失败（不影响聊天）')
      } catch (err) {
        writeLog('WARN', `会话履历落盘异常（不影响聊天）：${err instanceof Error ? err.message : String(err)}`)
      }
    }, 1000)
    // 这个定时器不该拖住进程退出
    if (typeof historyFlushTimer.unref === 'function') historyFlushTimer.unref()
  }

  /**
   * 记一笔「这一局结束了」。
   *
   * 调用点只有四处，全是**事后记账**：换局、手动开新局、手动切走、会话失效。
   * 任何一处调用都不该因为它失败而改变自己的行为。
   *
   * @param {string} uin
   * @param {{sessionId?:string, createdAt?:string|null, messages?:number|null}|null} record
   * @param {string} reason 见 session-history.mjs 的 REASON_TEXT
   * @param {number|null} [percentAtEnd]
   */
  function recordSessionEnd(uin, record, reason, percentAtEnd) {
    try {
      const sessionId = typeof record?.sessionId === 'string' ? record.sessionId : ''
      if (sessionId === '') return
      ensureHistoryLoaded()
      closeEntry(historyData, uin, {
        sessionId,
        startedAt: typeof record?.createdAt === 'string' ? record.createdAt : null,
        reason,
        percentAtEnd: Number.isFinite(percentAtEnd) ? percentAtEnd : null,
        messages: Number.isFinite(record?.messages) ? record.messages : null,
      })
      saveHistorySoon()
      writeLog('INFO', `会话履历：${sessionId.slice(0, 13)}… 记一笔「${describeReason(reason)}」`)
    } catch (err) {
      writeLog('WARN', `会话履历记账失败（不影响聊天）：${err instanceof Error ? err.message : String(err)}`)
    }
  }


  /**
   * 运行时开关。和配置里的 enabled 是两件事：
   *   enabled=false    → 插件整个不加载（要重载）
   *   forwarding=false → 连接还连着，但消息不再送给 agent（/qq off）
   */
  /** 运行时开关。和配置里的 enabled 是两件事：
   *   enabled=false    → 插件整个不加载（要重载）
   *   forwarding=false → 连接还连着，但消息不再送给 agent（/qq off）
   */
  const runtime = { forwarding: true, lastChangeAt: null, lastChangeBy: null }

  /** OneBot 连接状态（设置页要显示"连上没"）。 */
  let linkState = null

  function loadControl() {
    try {
      const raw = JSON.parse(readFileSync(controlPath, 'utf8'))
      if (raw !== null && typeof raw === 'object') {
        if (raw.forwarding === false) runtime.forwarding = false
        runtime.lastChangeAt = raw.lastChangeAt ?? null
        runtime.lastChangeBy = raw.lastChangeBy ?? null
      }
    } catch {
      // 第一次跑没有这个文件
    }
  }

  function saveControl() {
    try {
      writeFileSync(controlPath, `${JSON.stringify(runtime, null, 2)}\n`, 'utf8')
    } catch (err) {
      writeLog('WARN', `运行时开关落盘失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  loadControl()

  /** 读上一次的会话映射（sessionId 可能会被 DSH 改写，所以要持久化）。 */
  function loadMap() {
    try {
      const raw = JSON.parse(readFileSync(mapPath, 'utf8'))
      if (raw !== null && typeof raw === 'object') {
        for (const [uin, record] of Object.entries(raw)) {
          if (record && typeof record.sessionId === 'string' && record.sessionId !== '') {
            sessions.set(uin, { sessionId: record.sessionId, agent: null, handle: null, createdAt: record.createdAt ?? null, generation: Number(record.generation) || 1 })
          }
        }
      }
    } catch {
      // 第一次跑没有这个文件，正常
    }
  }

  /**
   * 落盘会话映射。
   *
   * @param {boolean} [force] 内存里是空的也照样写空（「有意清空」的场合，比如
   *   面板上的「清空会话（换新一局）」和定时重启后的自动换局）。
   *   平时必须 false —— 见下面那条 2026-10-28 的注释。
   */
  function saveMap(force = false) {
    try {
      /** @type {Record<string, {sessionId: string, createdAt: string|null}>} */
      const out = {}
      for (const [uin, record] of sessions) {
        out[uin] = { sessionId: record.sessionId, createdAt: record.createdAt ?? null, generation: record.generation ?? 1 }
      }
      // 2026-10-28 事故：内存里 sessions 是空的（离线冒烟、异常路径重载）时，
      // 这里会把 {} 写进真实映射，QQ 那一局的 id 就此丢掉 —— 恢复只能靠手工。
      // 现在：内存空、磁盘有 → 拒绝覆盖（有意清空走 force=true）。
      if (!force && Object.keys(out).length === 0) {
        const onDisk = readJsonFile(mapPath)
        if (onDisk !== null && typeof onDisk === 'object' && Object.keys(onDisk).length > 0) {
          writeLog('WARN', '会话映射：内存里是空的、磁盘上有记录 —— 跳过写盘，免得把真实映射抹掉')
          return
        }
      }
      writeFileSync(mapPath, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
    } catch (err) {
      writeLog('WARN', `会话映射落盘失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  loadMap()

  /* ── 定时重启后自动换新一局（2026-12-09 加）──────────────────────────────
   *
   * 面板上开「重启后换新对话」之后，hostguard 到点关机前会落一个标记文件：
   *   <dataDir>/restart-new-session.json   { at, time, by }
   * 插件这次启动读到它，就等同于你在重启前点了「清空会话（换新一局）」：
   * 旧局记一笔履历（reason=restart），映射清空，他下一条消息进全新的一局。
   *
   * 为什么正好是「清空映射」而不是「在这儿建一个会话」：
   *   · apply() 里 `agents` 服务经常还没挂好，提前建会话要轮询重试，失败就是
   *     一段静默的空窗；而清空映射什么都不需要，下一条消息 ensureSession
   *     会照常建一局新的，这条路本来就是跑得最熟的。
   *   · 面板那颗按钮走的是同一套动作，两边行为一致，出问题只查一处。
   *
   * 三条边界：
   *  1. **只在启动时做一次**，不挂定时器、不碰正在跑的会话。
   *  2. **过期就丢**（默认 2 小时）：关机被取消、他隔了一天才开机，
   *     不能因为一个旧文件把他现在这一局换掉。
   *  3. **失败不影响启动**：读不了、删不掉都只写一行日志。
   */
  function applyRestartRollover() {
    const file = restartMarkerPath(DATA_DIR)
    let seen
    try {
      seen = inspectRestartMarker(file)
    } catch (err) {
      writeLog('WARN', `重启换局：读标记异常（不影响启动）：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
    if (seen.status === 'missing') return false
    if (seen.status !== 'valid') {
      // 过期 / 坏数据 / 读不出来 —— 顺手删掉，别让它留到下一次启动
      const removed = clearRestartMarker(file)
      writeLog(
        'INFO',
        `重启换局：标记不可用（${seen.status}），这次不换` + (removed ? '，已删掉' : '，删不掉（下次再说）'),
      )
      return false
    }

    const marker = seen.marker
    const ageMin = Math.max(0, Math.round(marker.ageMs / 60_000))
    let closed = 0
    for (const [uin, record] of sessions) {
      try {
        // 上下文百分比这里量不了（宿主刚起来），记 null 就对了
        recordSessionEnd(uin, record, 'restart', null)
        closed += 1
      } catch (err) {
        writeLog('WARN', `重启换局：${uin} 记履历失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    sessions.clear()
    // 有意清空：saveMap 平时遇到「内存空、磁盘有」会拒绝覆盖，这里必须强制写
    saveMap(true)
    clearRestartMarker(file)
    writeLog(
      'INFO',
      `定时重启换局：标记「${marker.time || '?'}」写于 ${ageMin} 分钟前，` +
        `${closed} 局记进会话履历，映射已清空 —— 他下一条消息会开新的一局`,
    )
    return true
  }

  applyRestartRollover()

  /* ── 上下文占用 ── */

  /** 缓存住的模型上下文窗口。0 = 还没查到过。 */
  let cachedContextWindow = 0

  /**
   * 去宿主问一次模型的上下文窗口，成功就更新缓存。
   *
   * ⚠️ `llm.resolveModelInfo()` 是 **async** 的。2026-10-27 之前这里是**不 await**
   * 直接取 `.context` 的：拿到的是个 Promise，属性全是 undefined，所以永远走兜底值；
   * 更糟的是 provider 不存在时它返回的 rejected Promise **没人接**，升级成
   * unhandledRejection，DSH 判成「致命加载失败」，整个桌面端 `exited with 1`。
   * 那天的事故就是：provider 从 unlimit 换成 bit，配置里还留着 unlimit。
   *
   * 所以这里三条纪律：必须 await、必须 catch、错了就当没查到（永不抛）。
   *
   * @returns {Promise<number>} 有效的窗口大小；拿不到返回 0
   */
  async function refreshContextWindow() {
    /** @type {any} */
    let sel = {}
    try {
      const llm = ctx.get('llm')
      sel = ctx.get('agentDefaultModel')?.currentSelection?.() ?? {}
      if (typeof llm?.resolveModelInfo !== 'function') return 0
      const info = await llm.resolveModelInfo(sel?.provider, sel?.model)
      const size = Number(
        info?.context?.contextWindow ?? info?.context ?? info?.contextWindow ?? info?.contextSize,
      )
      if (Number.isFinite(size) && size > 8000) {
        cachedContextWindow = size
        return size
      }
      return 0
    } catch (err) {
      writeLog(
        'WARN',
        `读不到模型上下文窗口（${sel?.provider ?? '?'}/${sel?.model ?? '?'}）：${err instanceof Error ? err.message : String(err)} —— 先用配置里的兜底值`,
      )
      return 0
    }
  }

  /** 拿模型的上下文窗口大小。**同步、永不抛**：查过就用真值，没查到用配置兜底。 */
  function resolveContextWindow() {
    return cachedContextWindow > 8000 ? cachedContextWindow : config.contextWindow
  }

  /**
   * 量一下这个会话现在占了多少上下文。
   * 用宿主的 tokenMeter（回放持久日志算出来的，确定、不花 token）。
   * @returns {null | {used:number, limit:number, percent:number}}
   */
  function contextUsage(record) {
    // 插件重启后 record.agent 是空的（loadMap 只恢复 sessionId），
    // 所以这里不能只认缓存，得回宿主再取一次。
    const agent = record?.agent ?? (typeof record?.sessionId === 'string' ? ctx.get('agents')?.get?.(record.sessionId) : null)
    if (!agent) return null
    const meter = ctx.get('tokenMeter')
    if (!meter || typeof meter.measure !== 'function') return null
    const session = agent.session
    if (!session) return null
    try {
      const measured = meter.measure(session)
      const used = Number(measured?.totalTokens)
      if (!Number.isFinite(used) || used <= 0) return null
      const limit = resolveContextWindow()
      return { used, limit, percent: Math.round((used / limit) * 1000) / 10 }
    } catch {
      return null
    }
  }

  /**
   * 换一个全新的会话接着聊。
   * 旧会话不删（GUI 里还能翻），只是后续消息走新的。
   *
   * @param {string} uin
   * @param {any} record
   * @param {{used:number, limit:number, percent:number}} usage
   * @param {{notify?: string, why?: string}} [options]
   *   notify — 换局时对他说的话，省略用默认那句「上下文快满了」
   *   why    — 日志里的来由（沉默换局时写清楚是卡住，不是上下文满）
   */
  async function rolloverSession(uin, record, usage, options = {}) {
    const agents = ctx.get('agents')
    if (!agents) return false

    const gen = (Number(record.generation) || 1) + 1
    const newId = mintSessionId()
    writeLog(
      'INFO',
      `${options.why ?? `上下文 ${usage.percent}%（${usage.used}/${usage.limit}）`}，` +
        `准备换新对话（第 ${gen} 局）→ ${newId}`,
    )

    // 走同一条发送队列，保证"这一轮的回复"先出去，提醒排在它后面
    enqueueReply(uin, options.notify ?? config.rolloverNotice)

    const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? {}
    /** @type {Record<string, unknown>} */
    // sessionId 必传（原因见 mintSessionId），形态用宿主的 session-<uuid>
    const createArgs = { sessionId: newId }
    if (typeof selection.provider === 'string' && typeof selection.model === 'string') {
      createArgs.agentOptions = { provider: selection.provider, model: selection.model }
    }
    if (config.workspacePath) createArgs.meta = { cwd: config.workspacePath }

    const beforeIds = new Set((agents.list?.() ?? []).map((a) => a.id))
    let handle
    try {
      handle = await agents.create(createArgs)
    } catch (err) {
      writeLog('ERROR', `新对话创建失败，继续用旧的：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
    const freshAgents = (agents.list?.() ?? []).filter((a) => !beforeIds.has(a.id))
    const agent = freshAgents.find((a) => a.id === newId) ?? freshAgents[0] ?? handle?.agent ?? null
    const realId = String(agent?.id ?? newId)
    // 旧会话这一轮可能还有事件在路上（多步 agent 每步都发 assistant/message），
    // 先记下"它属于哪个 uin"，别把本轮回复吞了。过期的顺手清掉。
    if (typeof record?.sessionId === 'string' && record.sessionId !== '') {
      legacyIds.set(record.sessionId, { uin, at: Date.now() })
      for (const [id, entry] of legacyIds) {
        if (Date.now() - entry.at > 600_000) legacyIds.delete(id)
      }
    }
    sessions.set(uin, { sessionId: realId, agent, handle, createdAt: new Date().toISOString(), generation: gen, messages: 0 })
    saveMap()
    // 旧的那一局记进履历（写失败只打日志，绝不影响换局）
    recordSessionEnd(uin, record, options.reason ?? 'context', usage?.percent ?? null)
    writeLog('INFO', `已切到新对话 ${realId}（第 ${gen} 局）`)
    // 新的一局：用量门槛、轮次窗口、基线节点全部归零。
    // 不归零的话新局一上来就继承旧局攒的几千万 token，节点一动就又被换掉。
    // （这些变量声明在本函数后面，但只有运行时才会走到这儿，没有 TDZ 问题。）
    nodeGenTokens = 0
    nodeTurnNodes = []
    nodeBaselineUrl = ''
    nodePending = null
    nodeLastVerdict = ''
    saveNodeRotateState()
    void applyTaskEffort(realId, '换局后')
    return true
  }

  /* ── 手动切回历史会话（2026-11-07）────────────────────────────────────────
   *
   * 为什么要它：第三方 API 抽风的时候她会连着换局，等线路恢复了，想接着
   * 之前那一局聊，插件这边没有任何入口 —— 旧 id 早就从映射里消失了。
   *
   * 边界是**刻意收窄**的，三条都不能松：
   *
   *  1. **只允许切回「这个号自己用过的会话」**（履历里有记录）。
   *     任意 sessionId 都能绑的话，一旦绑上 GUI 里的会话，`session/event`
   *     是全局监听 → 你在电脑上说的每句话都会被发到 QQ 上。这条路直接堵死。
   *  2. **先证明这一局能活，再改映射。** 恢复了却切过去的表现是
   *     「发消息没反应」，比当场报错难查一百倍。
   *  3. **和自动换局共用 `rollingOver` 互斥**，避免一边手动切、一边被自动换掉。
   *
   * 不做「锁定」：切回去的那一局如果本来就超了阈值，让它照规则自动换掉是对的
   * —— 返回值里带上当前百分比，面板会显示，看不看得满由人决定。
   *
   * @param {string} uin
   * @param {string} targetId
   * @returns {Promise<{ok:boolean, sessionId?:string, generation?:number,
   *                    percent?:number|null, live?:boolean, note?:string, error?:string}>}
   */
  async function switchSession(uin, targetId) {
    const key = String(uin ?? '')
    const target = String(targetId ?? '').trim()
    if (key === '' || target === '') return { ok: false, error: '缺少 QQ 号或会话 id' }

    const agents = ctx.get('agents')
    if (!agents) return { ok: false, error: '宿主还没就绪（拿不到 agents），等 DSH 起完再试' }

    const current = sessions.get(key) ?? null
    if (current !== null && current.sessionId === target) {
      return { ok: true, sessionId: target, generation: current.generation ?? 1, live: true, note: '已经在这一局了' }
    }
    if (rollingOver.has(key)) return { ok: false, error: '正在换局，等一两秒再点' }

    // 只认 QQ 自己用过的会话 —— 这是防串台的第一道闸
    ensureHistoryLoaded()
    if (!hasHistorySession(historyData, key, target)) {
      return {
        ok: false,
        error: '这一局不在 QQ 的会话履历里。只能切回 QQ 自己用过的对话 —— 绑到其它会话上会把那段对话的内容发到你 QQ 里。',
      }
    }

    rollingOver.add(key)
    try {
      // 先证明能活：活着就直接用，冷的走 sessionController 恢复
      let agent = null
      let live = false
      try {
        agent = agents.get?.(target) ?? null
      } catch {
        agent = null
      }
      live = agent !== null

      if (agent === null) {
        const sc = ctx.get('sessionController')
        if (!sc || typeof sc.resolveAgent !== 'function') {
          return { ok: false, error: '宿主没有 sessionController，没法恢复冷会话' }
        }
        const resolved = await sc.resolveAgent(target)
        if (!resolved || 'error' in resolved || !resolved.agent) {
          const why = String(resolved?.error?.message ?? resolved?.error ?? 'unknown')
          return { ok: false, error: `这一局恢复不了（${why}）—— 可能已经被删除或归档，先用 GUI 打开确认它还在` }
        }
        agent = resolved.agent
      }

      // 记账：当前这一局先结束
      const usage = current !== null ? contextUsage(current) : null
      if (current !== null) recordSessionEnd(key, current, 'switch-out', usage?.percent ?? null)

      const generation = (Number(current?.generation) || 1) + 1
      const record = {
        sessionId: String(agent.id ?? target),
        agent,
        handle: null,
        createdAt: new Date().toISOString(),
        generation,
        messages: 0,
      }
      sessions.set(key, record)
      saveMap()

      // 旧局的在途消息不该再被当成 QQ 消息发出去 —— 清掉这个号的 legacy 映射
      for (const [id, entry] of legacyIds) {
        if (entry.uin === key) legacyIds.delete(id)
      }

      // 履历里把这一局标回「活着」
      openEntry(historyData, key, { sessionId: record.sessionId, startedAt: new Date().toISOString() })
      saveHistorySoon()

      // 换局后要归零的那套状态（和 rolloverSession 保持一致，否则新局一上来
      // 就继承旧局的累计 token，节点一动又被换掉）
      nodeGenTokens = 0
      nodeTurnNodes = []
      nodeBaselineUrl = ''
      nodePending = null
      nodeLastVerdict = ''
      saveNodeRotateState()
      void applyTaskEffort(record.sessionId, '手动切回')

      const after = contextUsage(record)
      writeLog(
        'INFO',
        `手动切回会话 ${record.sessionId}（第 ${generation} 局）` +
          (after !== null ? `，当前上下文 ${after.percent}%` : '，上下文量不了'),
      )
      return {
        ok: true,
        sessionId: record.sessionId,
        generation,
        percent: after !== null ? after.percent : null,
        live,
        note:
          (live ? '这一局在 GUI 里也开着，两边看到的是同一段对话。' : '已从磁盘恢复这一局。') +
          (after !== null && after.percent >= config.contextLimitPercent
            ? `它已经 ${after.percent}% 了，下一条消息可能触发自动换新局。`
            : ''),
      }
    } catch (err) {
      return { ok: false, error: `切换失败：${err instanceof Error ? err.message : String(err)}` }
    } finally {
      rollingOver.delete(key)
    }
  }

  /**
   * 检查要不要换局。
   *
   * 三道保险（2026-10-25 压测时一次性踩出来的）：
   *   1. 同一 uin 换局互斥 —— 一轮回复里 agent 会发好几个 assistant/message，
   *      两个同时判定超标就会各建一个会话（当时眼看着建出两局）。
   *   2. 换局后 30 秒宽限期 —— 否则新会话紧接着也超阈值，会一直换下去。
   *   3. 只在真说出了话之后调（见出站处理器），中间空文本的 step 不算。
   */
  async function maybeRollover(uin, record) {
    if (config.contextLimitPercent <= 0) return
    if (rollingOver.has(uin)) return
    const last = rolloverAt.get(uin) ?? 0
    if (Date.now() - last < 30_000) return
    const usage = contextUsage(record)
    if (usage === null) return
    if (usage.percent < config.contextLimitPercent) return
    rollingOver.add(uin)
    try {
      const switched = await rolloverSession(uin, record, usage)
      if (switched) rolloverAt.set(uin, Date.now())
    } finally {
      rollingOver.delete(uin)
    }
  }

  /* ── 节点池切换 → 自动换新对话（方案 2 + 3，2026-11-02） ──

     换节点 = 换 prompt 缓存池。但 A-B-A 切回来时原节点那边的缓存还在
     （实测切走前 hit=48512 → 切回第一次 30208 → 第二次 64640），所以
     「一切就换」是错的，会把那份缓存白白废掉。

     现在分两步：

       第一步（发现）：node-pool.mjs 每次真改了 baseURL 就写一份
         node-switch.json（seq 递增）。seq 一涨就记成 pending，只记一次。

       第二步（评估）：每一轮结束重新判一次 pending ——
         · 这局累计 token 没到门槛（默认 50M）→ 不换，短会话重算也就几万
         · 当前节点又回到这局开工时那个 → 不换，缓存能接回
         · 连续 N 轮都在新节点上 → 换（真留下来了）
         · 最近 X 轮里够 M 轮在新节点上 → 换（来回抖，大半时间不在原节点）
         · 都不满足 → pending 挂着，下一轮再看

     落盘的东西：lastSeq（重载后不重放历史切换）、baselineUrl（这局开工
     在哪）、genTokens（这局累计用量）、turnNodes（最近几轮各在哪）、
     pending（正在观察哪次切换）。 */

  let nodeSwitchTimer = null
  let nodeSwitchLastSeq = 0
  let nodeSwitchLastAt = 0
  let nodeSwitchRunning = false
  /** 这局开工时跑在哪个 baseURL（第一次切换时用事件的 from 补上）。 */
  let nodeBaselineUrl = ''
  /** 这局累计 token 用量（跟界面上那个 "62.6M tok" 一个口径）。 */
  let nodeGenTokens = 0
  /** 最近几轮各自跑在哪个 baseURL。 */
  let nodeTurnNodes = []
  /** 正在观察的那次切换。null = 没有待决。 */
  let nodePending = null
  /** 上一次评估的结论，用来给日志去重（不然每轮刷一行）。 */
  let nodeLastVerdict = ''
  const NODE_TURN_NODES_MAX = 64

  /** 切换事件文件 —— 路径必须和 node-pool.mjs 的 SWITCH_FILE 对得上。 */
  function resolveNodeSwitchPath() {
    const given = typeof config.nodeSwitchStatePath === 'string' ? config.nodeSwitchStatePath : ''
    if (given !== '') return given
    // 兜底：DSH 没给 DSH_HOME 时，按用户目录推。别写死某台机器的绝对路径 ——
    // 这个仓库是公开的，之前在里写死过一次，同步时才发现。
    const home = process.env.DSH_HOME || join(homedir(), 'dsh-home')
    return join(home, 'llm-deepseek', 'node-pool', 'node-switch.json')
  }

  const nodeRotateStateFile = join(DATA_DIR, 'node-rotate-state.json')

  function loadNodeRotateState() {
    const st = parseState(readJsonFile(nodeRotateStateFile))
    nodeSwitchLastSeq = st.lastSeq
    nodeSwitchLastAt = st.lastAt
    nodeBaselineUrl = st.baselineUrl
    nodeGenTokens = st.genTokens
    nodeTurnNodes = st.turnNodes
    nodePending = st.pending
  }

  function saveNodeRotateState() {
    try {
      writeFileSync(
        nodeRotateStateFile,
        `${JSON.stringify(
          {
            lastSeq: nodeSwitchLastSeq,
            lastAt: nodeSwitchLastAt,
            baselineUrl: nodeBaselineUrl,
            genTokens: nodeGenTokens,
            turnNodes: nodeTurnNodes,
            pending: nodePending,
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      )
    } catch (err) {
      writeLog('WARN', `节点换局状态落盘失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** 当前生效的 baseURL —— node-switch.json 最新那条的 to。 */
  function currentNodeUrl() {
    const ev = parseSwitchEvent(readJsonFile(resolveNodeSwitchPath()))
    return ev === null ? '' : ev.to
  }

  /** 第一步：发现新切换就记成 pending。 */
  function ingestNodeSwitch() {
    const ev = parseSwitchEvent(readJsonFile(resolveNodeSwitchPath()))
    if (ev === null || ev.seq <= nodeSwitchLastSeq) return false
    nodeSwitchLastSeq = ev.seq
    // 第一次见到切换时，才知道这局是打哪个节点上开工的
    if (nodeBaselineUrl === '' && ev.from !== '') nodeBaselineUrl = ev.from
    nodePending = { seq: ev.seq, from: ev.from, to: ev.to, at: ev.at }
    nodeLastVerdict = ''
    saveNodeRotateState()
    writeLog(
      'INFO',
      `节点切换 seq=${ev.seq}：${shortUrl(ev.from)} -> ${shortUrl(ev.to)}，开始观察（门槛 ${config.nodeSwitchRotateMinTokens} token）`,
    )
    return true
  }

  /** 第二步：判一次；够条件就换局。 */
  async function evaluateNodeSwitch() {
    if (!config.rotateOnNodeSwitch) return
    if (nodeSwitchRunning) return
    if (nodePending === null) return

    const verdict = evaluate({
      pending: nodePending,
      baselineUrl: nodeBaselineUrl,
      turnNodes: nodeTurnNodes,
      genTokens: nodeGenTokens,
      minTokens: config.nodeSwitchRotateMinTokens,
      streakN: config.nodeSwitchRotateStreak,
      windowX: config.nodeSwitchRotateWindow,
      windowM: config.nodeSwitchRotateWindowHits,
      cooldownMs: Math.max(0, Number(config.nodeSwitchRotateMinIntervalSec) || 0) * 1000,
      lastRotateAt: nodeSwitchLastAt,
      now: Date.now(),
    })

    if (verdict.action === ROTATE_ACTION.NOOP) return

    // 切回原节点了：缓存能接回，pending 作废，轮次记录也清掉
    if (verdict.action === ROTATE_ACTION.BACK_TO_BASELINE) {
      writeLog('INFO', `节点换局：${verdict.reason}`)
      nodePending = null
      nodeTurnNodes = []
      nodeLastVerdict = ''
      saveNodeRotateState()
      return
    }

    if (verdict.action !== ROTATE_ACTION.ROTATE) {
      // 用量不够 / 冷却 / 还没攒够 —— 同一结论只记一次，别每轮刷屏
      const key = `${nodePending.seq}:${verdict.action}`
      if (nodeLastVerdict !== key) {
        nodeLastVerdict = key
        writeLog('INFO', `节点换局：${verdict.reason}，先不换`)
      }
      return
    }

    const targets = [...sessions.entries()].filter(
      ([, record]) => record && typeof record.sessionId === 'string' && record.sessionId !== '',
    )
    if (targets.length === 0) return

    if (config.dryRun) {
      const key = `${nodePending.seq}:dry-run`
      if (nodeLastVerdict !== key) {
        nodeLastVerdict = key
        writeLog('INFO', `节点换局：${verdict.reason} —— 但 dryRun 开着，只记账不换`)
      }
      return
    }

    nodeSwitchRunning = true
    try {
      writeLog('INFO', `节点换局：${verdict.reason} —— 开始换新对话（${targets.length} 个会话）`)
      for (const [uin, record] of targets) {
        if (rollingOver.has(uin)) {
          writeLog('WARN', `${uin} 正在换局，跳过这次节点换局`)
          continue
        }
        rollingOver.add(uin)
        try {
          const ok = await rolloverSession(
            uin,
            record,
            { used: 0, limit: resolveContextWindow(), percent: 0 },
            { why: `节点换局（${verdict.reason}）`, notify: config.nodeSwitchRotateNotice, reason: 'node-switch' },
          )
          if (ok) rolloverAt.set(uin, Date.now())
        } catch (err) {
          writeLog('ERROR', `${uin} 节点换局失败：${err instanceof Error ? err.message : String(err)}`)
        } finally {
          rollingOver.delete(uin)
        }
      }
      nodeSwitchLastAt = Date.now()
      nodePending = null
      nodeLastVerdict = ''
      saveNodeRotateState()
    } finally {
      nodeSwitchRunning = false
    }
  }

  /** 一轮结束：记下这轮跑在哪个节点。 */
  function recordTurnNode() {
    const url = currentNodeUrl()
    nodeTurnNodes.push({ at: Date.now(), url })
    if (nodeTurnNodes.length > NODE_TURN_NODES_MAX) {
      nodeTurnNodes = nodeTurnNodes.slice(-NODE_TURN_NODES_MAX)
    }
    if (nodeBaselineUrl === '' && url !== '') nodeBaselineUrl = url
    saveNodeRotateState()
  }

  /** 累加这一轮的 token 用量（口径跟界面上那个总 tok 一致）。 */
  function accumulateNodeTokens(usage) {
    if (usage === null || typeof usage !== 'object') return
    const total = Number(usage.totalTokens)
    if (Number.isFinite(total) && total > 0) {
      nodeGenTokens += total
      return
    }
    const sum =
      (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0) + (Number(usage.outputTokens) || 0)
    if (sum > 0) nodeGenTokens += sum
  }

  function startNodeSwitchTimer() {
    if (nodeSwitchTimer !== null) return
    if (!config.rotateOnNodeSwitch) {
      writeLog('INFO', '节点换局：关着（rotateOnNodeSwitch=false）')
      return
    }
    loadNodeRotateState()
    writeLog(
      'INFO',
      `节点换局：已启动（每 30 秒看一次 ${resolveNodeSwitchPath()}；` +
        `门槛 ${config.nodeSwitchRotateMinTokens} token；` +
        `连续 ${config.nodeSwitchRotateStreak} 轮 或 最近 ${config.nodeSwitchRotateWindow} 轮里 ${config.nodeSwitchRotateWindowHits} 轮；` +
        `冷却 ${config.nodeSwitchRotateMinIntervalSec} 秒；上次 seq=${nodeSwitchLastSeq}）`,
    )
    nodeSwitchTimer = setInterval(() => {
      void (async () => {
        try {
          ingestNodeSwitch()
          await evaluateNodeSwitch()
        } catch (err) {
          writeLog('WARN', `节点换局调度出错：${err instanceof Error ? err.message : String(err)}`)
        }
      })()
    }, 30_000)
  }

  function stopNodeSwitchTimer() {
    if (nodeSwitchTimer === null) return
    clearInterval(nodeSwitchTimer)
    nodeSwitchTimer = null
  }

  /**
   * 观察窗口：每轮结束记一次「这轮跑在哪个节点」，每条 assistant/message 累一次 token。
   * 只认 QQ 会话，GUI 和子代理一个字都不记。
   */
  const offNodeSwitchTurns = ctx.on('session/event', (session, event) => {
    if (!config.rotateOnNodeSwitch) return
    const uin = uinForSession(session?.id)
    if (uin === null) return
    if (event?.type === 'assistant/message') {
      accumulateNodeTokens(event?.data?.message?.usage)
      return
    }
    if (event?.type === 'turn/end') {
      recordTurnNode()
      void evaluateNodeSwitch().catch((err) => {
        writeLog('WARN', `节点换局评估出错：${err instanceof Error ? err.message : String(err)}`)
      })
    }
  })

  /* ── QQ 里的本地命令（不送进 agent）── */

  /** 解析 "/qq off" 这类命令；不是命令返回 null。 */
  function parseCommand(text) {
    const prefix = config.commandPrefix
    if (!text.startsWith(prefix)) return null
    const rest = text.slice(prefix.length).trim()
    const parts = rest.split(/\s+/).filter((s) => s !== '')
    return { name: (parts[0] ?? '').toLowerCase(), args: parts.slice(1) }
  }

  /** 执行命令，返回要回给他的话（空串 = 不回）。 */
  async function runCommand(cmd, uin, record) {
    const p = config.commandPrefix
    if (cmd.name === 'off') {
      runtime.forwarding = false
      runtime.lastChangeAt = new Date().toISOString()
      runtime.lastChangeBy = `qq:${uin}`
      saveControl()
      writeLog('INFO', '/qq off —— 转发已关（连接保持，随时能 /qq on）')
      return '好，我闭嘴。\n想让我回来就说 /qq on。'
    }
    if (cmd.name === 'on') {
      runtime.forwarding = true
      runtime.lastChangeAt = new Date().toISOString()
      runtime.lastChangeBy = `qq:${uin}`
      saveControl()
      writeLog('INFO', '/qq on —— 转发已开')
      return '回来了。刚才说到哪了？'
    }
    if (cmd.name === 'status') {
      const usage = contextUsage(record)
      const meter = ctx.get('tokenMeter')
      const hasMeter = meter !== null && meter !== undefined && typeof meter.measure === 'function'
      let usageLine
      if (usage !== null) {
        usageLine = `上下文：${usage.percent}%（${usage.used}/${usage.limit}），到 ${config.contextLimitPercent}% 自动换新局`
      } else if (!hasMeter) {
        usageLine = '上下文：量不了 —— 宿主没挂 tokenMeter（换新局因此不会触发）'
      } else if (!record?.agent) {
        usageLine = '上下文：量不了 —— 还没有活着的会话（发条消息就建）'
      } else {
        usageLine = '上下文：量不了 —— tokenMeter 在，但这次没测出数（会话还没跑过一轮？）'
      }
      const lines = [
        `转发：${runtime.forwarding ? '开着' : '关着'}`,
        `当前对话：${record?.sessionId ?? '(还没建)'}（第 ${record?.generation ?? 1} 局）`,
        usageLine,
        `今天说过：${new Date().getHours()} 点这小时不限流`,
      ]
      return lines.join('\n')
    }
    if (cmd.name === 'pic' || cmd.name === 'img' || cmd.name === 'image') {
      if (imageStore === null) {
        return config.imageEnabled
          ? '图片仓库没起来，看日志里的警告。'
          : '图片功能关着（设置里「收图存本地」没打开）。'
      }
      const sub = (cmd.args[0] ?? '').toLowerCase()
      if (sub === 'clean' || sub === '清' || sub === '清理') {
        const r = imageStore.sweep()
        const st = imageStore.stats()
        if (r.purged === 0) {
          return `没到上限，不用清。\n现在 ${st.count} 张 / ${formatBytes(st.bytes)}，上限 ${formatBytes(st.limitBytes)}。`
        }
        return `清掉 ${r.purged} 张，腾出 ${formatBytes(r.freedBytes)}。\n现在 ${st.count} 张 / ${formatBytes(st.bytes)}。`
      }
      const st = imageStore.stats()
      const pct = st.limitBytes > 0 ? Math.round((st.bytes / st.limitBytes) * 100) : 0
      const recent = imageStore.list().filter((e) => !e.purged).slice(-3).reverse()
      const lines = [
        `图库：${st.count} 张 / ${formatBytes(st.bytes)}（占上限 ${pct}%，上限 ${formatBytes(st.limitBytes)}）`,
        `超了自动删最老的，一次约 ${formatBytes(st.purgeBytes)}`,
        `目录：${st.dir}`,
      ]
      if (recent.length > 0) {
        lines.push('最近三张：')
        for (const e of recent) lines.push(`· ${e.file}（${stampParts(new Date(e.at)).full}）`)
      }
      lines.push(`手动清一次：${p} pic clean`)
      return lines.join('\n')
    }
    return `不认识的命令。能用的：${p} off / ${p} on / ${p} status / ${p} pic`
  }

  for (const p of problems) writeLog('WARN', `配置：${p}`)
  writeLog('INFO', `启动 name=${name} enabled=${config.enabled} allowUsers=${JSON.stringify(config.allowUsers)} dryRun=${config.dryRun}`)
  writeLog('INFO', `数据目录：${DATA_DIR}`)
  // 派活用的 source.kind 必须打出来：这个值写错不是"日志难看"，
  // 是整个 QQ 会话的写盘报废、她一条都不回（2026-10-27 就这么栽的）。
  // 出问题时第一眼要能在日志里确认它到底是什么。
  writeLog('INFO', `派活来源 kind=${taskSourceKind()}（配置项 taskSourceKind；'plugin' 会被 DSH v4 拒绝，'qq'/'user' 会被记忆插件当成他说的话）`)

  // 首次安装的引导：没填 QQ 号就等于没启用，必须说清楚，别让人干等
  if (config.allowUsers.length === 0) {
    writeLog('WARN', '还没填你自己的 QQ 号（allowUsers 为空）—— 插件不会服务任何人。')
    writeLog('WARN', `去「设置 → 插件 → dsh-qq-bot」填上，或直接编辑 ${CONFIG_FILE}`)
  }

  // 自检：等宿主把那几个服务挂完再看一眼，把「上下文能不能量」一次说清楚。
  // 以前只会在 /qq status 里看到一句「读不到」，分不清是没挂 tokenMeter 还是没会话。
  setTimeout(async () => {
    try {
      const meter = ctx.get('tokenMeter')
      const ok = meter !== null && meter !== undefined && typeof meter.measure === 'function'
      if (ok) {
        // 把分母和实际触发线一起打出来：换局提前/滞后时，一眼能看出是基数错了还是百分比错了。
        const live = await refreshContextWindow()
        const win = live > 0 ? live : config.contextWindow
        const trigger = Math.round((win * config.contextLimitPercent) / 100)
        writeLog(
          'INFO',
          `自检：tokenMeter 就绪 —— 上下文窗口 ${win}${live > 0 ? '' : '（模型信息读不到，用配置兜底值）'}，到 ${config.contextLimitPercent}%（${trigger} token）会自动换新局`,
        );
      } else {
        writeLog('WARN', '自检：拿不到 tokenMeter —— 「上下文到 X% 自动换新对话」不会触发（其余功能不受影响）')
      }
    } catch (err) {
      writeLog('WARN', `自检失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }, 5000)

  let offRoute = null
  /** OneBot 客户端。插件关着（早退）的时候一直留空 —— 见下面 new OneBotClient 那段注释。 */
  let client = null

  /**
   * 把调参面板的 API 挂到宿主 webServer 上。
   *
   * 2026-10-29：这段原来是写在 apply 末尾的 —— 而 apply 在「插件关着」/「allowUsers 为空」
   * 那两条早退分支里就 return 了，于是**关掉插件以后设置页整个打不开**（/panel 直接 404），
   * 想再打开都没地方点。现在挪到早退之前，面板永远在。
   */
  function installPanelRoutes() {
    if (typeof ctx.inject === 'function') {
      // defer 注入：apply 时宿主常常还没有 webServer，等它起来再挂（记忆插件也是这个套路）
      ctx.inject(['webServer'], (scope) => {
        scope.effect(() => {
          let off = null
          try {
            off = installRoutes(scope.webServer)
          } catch (err) {
            writeLog('WARN', `设置页 API 注册失败（不影响聊天）：${err instanceof Error ? err.message : String(err)}`)
          }
          return () => {
            try {
              off?.()
            } catch {
              // 注销失败不该影响卸载
            }
          }
        })
      })
      return
    }
    // 老宿主 / 测试桩：没有 inject 就退回同步取，拿不到也不影响聊天
    const webServer = ctx.get?.('webServer')
    if (webServer !== undefined && webServer !== null && typeof webServer.register === 'function') {
      try {
        offRoute = installRoutes(webServer)
      } catch (err) {
        writeLog('WARN', `设置页 API 注册失败（不影响聊天）：${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  installPanelRoutes()

  /* 启动后就异步回填一次会话履历（2026-11-07 补的洞）。
   *
   * 原来只在 GET /sessions 里触发懒回填，而**面板只调 /state、从不调 /sessions** ——
   * 于是回填永远不会跑，履历一直是空表（现场表现：面板上「切回历史会话」只有当前那一局，
   * 以前被换掉的局一条都没有）。
   *
   * 放 setImmediate：不阻塞启动，也不拖慢第一条消息；失败只写日志。
   * 必须在 `if (!config.enabled) return` **之前** —— 关着插件也该能翻履历。 */
  setImmediate(() => {
    void backfillHistory().catch((err) => {
      writeLog('WARN', `会话履历回填（启动）失败：${err instanceof Error ? err.message : String(err)}`)
    })
  })

  if (!config.enabled) {
    writeLog('INFO', 'enabled=false，本次不连接、不转发。改配置后插件会重载。')
    return
  }
  if (config.allowUsers.length === 0) {
    writeLog('ERROR', 'allowUsers 为空，插件不会服务任何人。请在配置里填你的 QQ 号。')
    return
  }

  /* ── 模型锁定的两个兜底（2026-12-09）─────────────────────────────────────
   *
   * 启动后校正一次：DSH 刚起来时 agentDefaultModel 是 profile 默认值，
   * 而 QQ 那几局恢复出来还带着上次的 selection —— 先对齐一次，别等第一条消息。
   *
   * 之后每 60 秒扫一遍：dsh-model-override 是每 20 秒按它自己的目标改所有会话的，
   * 只在「他发消息」时纠正的话，两轮消息之间 QQ 这一局会被它带走 ——
   * 下一条消息进来再改回来，表面能用，实际每轮都在来回跳。
   *
   * 一致的时候一个字都不写（ensureBotModel 里先比对再动手），所以这个定时器
   * 正常情况下是静默的。 */
  if (config.botModelLock) {
    setTimeout(() => {
      void resolveBotTarget()
        .then((t) => {
          writeLog(
            'INFO',
            '模型锁定：开，目标 ' +
              (t === null
                ? '（跟随 DSH 默认 —— 拿不到默认模型，先不锁）'
                : `${t.provider}/${t.model}${t.effort === '' ? '（档位跟随默认）' : ' ' + t.effort}`),
          )
        })
        .catch(() => {})
      void catchUpBotModels('启动校正').catch((err) => {
        writeLog('WARN', `启动模型校正失败：${err instanceof Error ? err.message : String(err)}`)
      })
    }, 8000)
    const modelTimer = setInterval(() => {
      void catchUpBotModels('定时校正').catch(() => {})
    }, 60_000)
    if (typeof modelTimer.unref === 'function') modelTimer.unref()
    ctx.effect(() => () => {
      try {
        clearInterval(modelTimer)
      } catch {
        // 关不掉就算了
      }
    }, 'dsh-qq-bot: model lock timer')
  } else {
    writeLog('INFO', '模型锁定：关（只在新建会话 / 换局时设一次，之后不管别的插件怎么改）')
  }

  /** 取某个 uin 的 DSH 会话；没有就创建。 */
  /* ── 说说配图（2026-10-27）─────────────────────────────────────
     为什么图由插件备、而不是让她自己找：
       · `generate_image` 生成的图**确实落地成本地文件**，但那个工具把结果返回成
         纯文本，模型拿不到路径；而 `send_qzone_msg` 要的正是本地路径。
       · 所以「让她自己搞图」是死路：她能画，但传不过去。
     这里按权重二选一：现画一张（调 Agnes），或者从她自己的表情包里挑一张。 */

  /** 数据目录兜底：config.dataDir 默认是空串，join('') 会写到进程 cwd。 */
  function dataRoot() {
    return config.dataDir || join(homedir(), '.dsh-qq-bot')
  }

  /** 0-100 的权重抽签。 */
  function rollPercent(weight) {
    return Math.random() * 100 < weight
  }

  /** 从表情包目录里随机挑一张本地图片。挑不到返回 ''。 */
  function pickMemeFile() {
    try {
      const root = config.memesDir || join(dataRoot(), 'memes')
      const packs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
      if (packs.length === 0) return ''
      const files = []
      for (const pack of packs) {
        const base = join(root, pack.name, 'memes')
        let cats = []
        try {
          cats = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory())
        } catch {
          continue
        }
        for (const cat of cats) {
          let imgs = []
          try {
            imgs = readdirSync(join(base, cat.name)).filter((n) => /\.(png|jpe?g|gif|webp)$/i.test(n))
          } catch {
            continue
          }
          for (const n of imgs) files.push(join(base, cat.name, n))
        }
      }
      if (files.length === 0) return ''
      return files[Math.floor(Math.random() * files.length)]
    } catch (err) {
      writeLog('WARN', `挑表情包失败：${err instanceof Error ? err.message : String(err)}`)
      return ''
    }
  }

  /** 调 Agnes 现画一张，存到 dataDir/qzone-images/，返回本地路径。失败返回 ''。 */
  async function generateDiaryImage(prompt, idx) {
    try {
      const cfgPath = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'ag-multimodal.json')
      /** @type {any} */
      const pool = JSON.parse(readFileSync(cfgPath, 'utf8'))
      const accounts = Array.isArray(pool?.accounts) ? pool.accounts : []
      if (accounts.length === 0) return ''
      const account = accounts[Math.floor(Math.random() * accounts.length)]
      const endpoint = String(account?.endpoint ?? '').replace(/\/+$/, '')
      const key = String(account?.key ?? '')
      if (endpoint === '' || key === '') return ''

      // 中转站的模型名和参数各家不一样：老 agnes 站吃 model+size，
      // lk888 这类只认 tt-image-* + resolution/aspect_ratio，写错就是 404。
      const isAgnesHub = /agnes-ai\.cn/i.test(endpoint)
      const payload = isAgnesHub
        ? {
            model: 'agnes-image-2.5-flash',
            prompt,
            size: '1024x1024',
            extra_body: { response_format: 'url' },
          }
        : {
            model: 'tt-image-2.5',
            prompt,
            resolution: '1K',
            aspect_ratio: '1:1',
            extra_body: { response_format: 'url' },
          }
      const r = await fetch(`${endpoint}/images/generations`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(180000),
      })
      if (!r.ok) {
        writeLog('WARN', `配图生成失败 HTTP ${r.status}`)
        return ''
      }
      /** @type {any} */
      const body = await r.json()
      const item = Array.isArray(body?.data) ? body.data[0] : undefined
      if (!item) return ''
      const dir = join(dataRoot(), 'qzone-images')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `diary-${Date.now()}-${idx}.png`)
      if (item.url) {
        const dl = await fetch(item.url)
        if (!dl.ok) return ''
        writeFileSync(file, Buffer.from(await dl.arrayBuffer()))
      } else if (item.b64_json) {
        writeFileSync(file, Buffer.from(item.b64_json, 'base64'))
      } else {
        return ''
      }
      return file
    } catch (err) {
      writeLog('WARN', `配图生成异常：${err instanceof Error ? err.message : String(err)}`)
      return ''
    }
  }

  /** 按权重备 n 张图，返回本地路径数组（失败的就不带，宁可少一张也不要空路径）。 */
  async function prepareQzoneImages(n, imagePrompt) {
    const out = []
    const weight = Math.max(0, Math.min(100, Number(config.qzoneImageGenWeight) || 0))
    for (let i = 0; i < n; i += 1) {
      if (rollPercent(weight)) {
        const p = String(imagePrompt ?? '').trim()
        const prompt = p === '' ? '一张柔和的生活感插画，暖色调，像随手拍的照片' : `${p}，自然光，生活感，柔和色调`
        const file = await generateDiaryImage(prompt, i)
        if (file !== '') {
          out.push(file)
          continue
        }
      }
      const meme = pickMemeFile()
      if (meme !== '') out.push(meme)
    }
    return out
  }

  /* ── 派活投递（2026-10-27）─────────────────────────────────────
     日记和说说轮询都是「插件派的活」，统一走这一条口子。

     以前是直接 `agent.followup({...})` 一行了事，两个坑都真踩了：
       1. followup 只是塞进队列，真正的写盘在后面的 flush 里 ——
          source.kind 一旦不被会话格式接受（`'plugin'` 就是），
          错误全静默，日志里只有一行 agent.failed，用户那边只看到「她不回我」。
       2. 会话写不进去的时候没有任何兜底提示，于是这种事能藏一整晚。

     现在四步都在这儿：造消息 → followup → 立刻冲盘确认 → 后台盯动静。 */

  /** 每个会话累计来了多少条事件：派活后靠它判断「她到底动没动」。 */
  const sessionTicks = new Map()

  /**
   * 当前生效的派活 source.kind。
   *
   * 配置项 `taskSourceKind` 优先；坏值退回代码默认。
   * parseConfig 已经挡过一次，这里再挡是因为**这里才是真正写进消息的地方** ——
   * 这个值写错不是"日志不好看"，是整个会话写盘报废。
   */
  function taskSourceKind() {
    const configured = config.taskSourceKind
    if (typeof configured !== 'string') return TASK_SOURCE_KIND
    const trimmed = configured.trim()
    if (trimmed === '' || trimmed === 'plugin' || trimmed === 'qq' || trimmed === 'user') {
      return TASK_SOURCE_KIND
    }
    return trimmed
  }

  /**
   * 冲一次盘，确认这条消息真的落到会话文件里了。
   *
   * 官方范本（dsh-schedule）是 flush 不认就抛；这里只记日志不抛 ——
   * 派活失败不该把定时器整条炸掉，日志里那条 ERROR 才是给人看的。
   *
   * @param {any} session agent.session
   * @param {string} reason 日志用的来由
   * @returns {Promise<boolean>} 宿主是否确认落盘
   */
  async function confirmDelivery(session, reason) {
    if (!session || typeof session !== 'object') {
      writeLog('WARN', `派活（${reason}）：拿不到会话对象，落盘没法确认 —— 她收没收到只能看后面有没有动静`)
      return false
    }
    const service = ctx.get('sessions')
    if (!service || typeof service.flush !== 'function') {
      writeLog('WARN', `派活（${reason}）：宿主没挂 sessions 服务，落盘没法确认（消息可能还在内存里）`)
      return false
    }
    try {
      const acknowledged = await service.flush(session)
      if (acknowledged === true) return true
      writeLog('WARN', `派活（${reason}）：sessions.flush 没确认（返回 ${String(acknowledged)}），这条可能丢了`)
      return false
    } catch (err) {
      // 这里最可能出现的就是 SessionFormatError：
      // "format v4 message requires a producer-owned source kind"
      writeLog('ERROR', `派活（${reason}）落盘失败：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }

  /**
   * 投递之后盯 N 秒：这个会话一条事件都没有，就把话喊进日志。
   *
   * 为什么 flush 之外还要这一层：flush 只证明「消息写进去了」，
   * 证明不了「她跑起来了」。模型调用失败、turn 起不来、会话卡死，
   * 全都表现为「写进去了但没人回」—— 以前这一步完全没有，失败是静默的。
   */
  function watchDelivery(session, reason) {
    const seconds = Number(config.taskDeliveryWatchSeconds)
    if (!(seconds > 0)) return
    const id = session?.id
    if (typeof id !== 'string') return
    const baseline = sessionTicks.get(id) ?? 0
    const timer = setTimeout(() => {
      if ((sessionTicks.get(id) ?? 0) > baseline) return
      writeLog('WARN', `派活（${reason}）：${seconds} 秒过去会话 ${id.slice(0, 13)}… 一点动静都没有 —— 查它的会话写盘和模型调用`)
    }, seconds * 1000)
    // 别让这个观察定时器把进程吊住不退
    if (typeof timer.unref === 'function') timer.unref()
  }

  /**
   * 派活给她：造消息 → followup → 冲盘确认 → 后台盯动静。
   *
   * @param {any} agent 目标会话的 agent（必须有 followup）
   * @param {string} text 交给她的话
   * @param {string} reason 来由，进日志：qzone-diary / qzone-poll
   * @returns {Promise<boolean>} 落盘是否被确认
   */
  async function deliverTask(agent, text, reason) {
    if (!agent || typeof agent.followup !== 'function') {
      writeLog('ERROR', `派活（${reason}）：会话没有 followup 方法，这条发不出去`)
      return false
    }
    const message = createTaskMessage({ text, reason, kind: taskSourceKind() })
    const session = agent.session ?? null
    ensureBotModelSoon(session?.id, '派活', 'turn')
    agent.followup(message)
    const confirmed = await confirmDelivery(session, reason)
    watchDelivery(session, reason)
    return confirmed
  }

  /**
   * 只做一件事：数每个会话来了多少条事件。
   *
   * 独立成一个监听器、不做任何业务过滤 —— 它统计的是「会话活没活」，
   * 混进出站那套判断里，哪天出站逻辑改了就会把这个计数带坏。
   */
  const offSessionTicks = ctx.on('session/event', (session) => {
    const id = session?.id
    if (typeof id !== 'string') return
    sessionTicks.set(id, (sessionTicks.get(id) ?? 0) + 1)
    // QQ 会话就一两个，别让这个 Map 无限长：超过 64 个就把不认识的清掉
    if (sessionTicks.size > 64) {
      const keep = new Set()
      for (const record of sessions.values()) keep.add(record.sessionId)
      for (const key of sessionTicks.keys()) if (!keep.has(key)) sessionTicks.delete(key)
    }
  })

  /* ── 每日说说（日记）调度 2026-10-27 ──────────────────────────
     每天在 `qzoneDiaryTime` 起、`qzoneDiaryWindowMinutes` 分钟内的**随机一分钟**
     触发一次，不是准点 —— 准点发动态一眼就是机器人。
     触发方式是往她的会话里塞一条 task（source.kind = taskSourceKind()，默认 dsh-qq-bot）：
     她自己写、自己决定画面、自己调 qq_qzone 发出去。
     注意 source.kind 故意不是 'qq'：这条不是「他说的话」，
     用 qq 会被记忆插件当成真人发言收进记忆库，污染得很。 */

  const DIARY_STATE_FILE = 'qzone-diary-state.json'
  /** @type {{dayKey: string, firedAt: number, minute: number}} */
  let diaryState = { dayKey: '', firedAt: 0, minute: -1 }
  let diaryTimer = null
  let diaryBusy = false

  function loadDiaryState() {
    try {
      const raw = JSON.parse(readFileSync(join(dataRoot(), DIARY_STATE_FILE), 'utf8'))
      diaryState = {
        dayKey: typeof raw?.dayKey === 'string' ? raw.dayKey : '',
        firedAt: Number(raw?.firedAt) || 0,
        minute: Number.isFinite(Number(raw?.minute)) ? Number(raw.minute) : -1,
      }
    } catch {
      // 第一次跑没有这个文件
    }
  }

  function saveDiaryState() {
    try {
      mkdirSync(dataRoot(), { recursive: true })
      writeFileSync(
        join(dataRoot(), DIARY_STATE_FILE),
        `${JSON.stringify({ version: 1, ...diaryState }, null, 2)}\n`,
        'utf8',
      )
    } catch (err) {
      writeLog('WARN', `日记状态落盘失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function dayKeyOf(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  /** 今天定在第几分钟触发：[起点, 起点 + 窗口) 里随机。 */
  function plannedMinuteOfDay() {
    const parts = String(config.qzoneDiaryTime || '18:00').split(':')
    const base = (Number(parts[0]) || 0) * 60 + (Number(parts[1]) || 0)
    const win = Math.max(1, Math.round(Number(config.qzoneDiaryWindowMinutes) || 60))
    return base + Math.floor(Math.random() * win)
  }

  /** 拼给她看的日记任务，塞进会话。 */
  async function runDiaryNow() {
    if (diaryBusy) return
    diaryBusy = true
    try {
      const owner = String(config.allowUsers?.[0] ?? '')
      if (owner === '') {
        writeLog('WARN', '日记：allowUsers 是空的，不知道这日记写给他看还是给谁看，跳过')
        return
      }
      const record = await ensureSession(owner)
      const agent = record?.agent
      if (!agent || typeof agent.followup !== 'function') {
        writeLog('WARN', '日记：拿不到 agent，这次跳过')
        return
      }

      // 「最近的事」从记忆插件读短期区 —— 读不到就让这一段空着，绝不让她编
      let recent = ''
      try {
        const mem = ctx.get('ebbinghausMemory')
        const snap = mem && typeof mem.snapshot === 'function' ? mem.snapshot() : null
        const short = Array.isArray(snap?.short) ? snap.short.slice(-8) : []
        recent = short
          .map((e) => String(e?.title ?? '').trim())
          .filter((s) => s !== '')
          .map((s) => `- ${s}`)
          .join('\n')
      } catch {
        // 没装记忆插件 / 拿不到快照：跳过素材，不写空条目
      }

      const now = new Date()
      const hh = String(now.getHours()).padStart(2, '0')
      const mm = String(now.getMinutes()).padStart(2, '0')
      const lines = [
        '【今天的日记】到点了，写一篇今天的小记，写完发到 QQ 动态（说说）。',
        `现在是 ${hh}:${mm}。`,
        '',
        '要求：',
        `- 长度 ${config.qzoneDiaryMinChars}~${config.qzoneDiaryMaxChars} 字，第一人称，像日记。不是总结报告，别写成条目清单`,
        '- 写今天的事、碎碎念、现在的心情；没发生过的事不要编',
        '- 写完之后**必须**调用 qq_qzone 工具发出去：action=post，content 放日记正文，',
        `  autoImages=${Math.max(0, Number(config.qzoneDiaryImageCount) || 0)}（图由插件负责，你拿不到路径也不用管），`,
        '  imagePrompt 用一两句写清楚你想要的画面',
        '- 发完就结束，不用再补一句「我发了」之类的话',
      ]
      if (recent !== '') {
        lines.push('', '最近记下的事（可以当素材，别照抄成流水账）：', recent)
      }

      const text = lines.join('\n')
      const confirmed = await deliverTask(agent, text, 'qzone-diary')
      writeLog('INFO', `日记：任务已交给她（提示 ${text.length} 字，配图 ${config.qzoneDiaryImageCount} 张${confirmed ? '' : '，落盘未确认'}）`)
    } catch (err) {
      writeLog('WARN', `日记触发失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      diaryBusy = false
    }
  }

  /** 每分钟看一眼：今天该不该写了。跨天时重新抽一次时间。 */
  async function tickDiary() {
    if (!config.enabled || !config.qzoneDiaryEnabled) return
    const now = new Date()
    const today = dayKeyOf(now)
    if (diaryState.dayKey !== today) {
      diaryState = { dayKey: today, firedAt: 0, minute: plannedMinuteOfDay() }
      saveDiaryState()
      const hh = String(Math.floor(diaryState.minute / 60)).padStart(2, '0')
      const mm = String(diaryState.minute % 60).padStart(2, '0')
      writeLog('INFO', `日记：今天的写日记时间定在 ${hh}:${mm}（窗口内随机）`)
    }
    if (diaryState.firedAt > 0) return
    const nowMin = now.getHours() * 60 + now.getMinutes()
    if (nowMin < diaryState.minute) return
    // 过期太久就跳过今天：否则半夜重启会「补写」一篇，那不像日记像补作业。
    // 宽限 = 窗口长度再 + 120 分钟，够应付一次临时重启。
    const grace = Math.max(1, Math.round(Number(config.qzoneDiaryWindowMinutes) || 60)) + 120
    if (nowMin > diaryState.minute + grace) {
      diaryState.firedAt = Date.now()
      saveDiaryState()
      writeLog('INFO', '日记：今天那个时间点已经过太久了，这次不补写')
      return
    }
    diaryState.firedAt = Date.now()
    saveDiaryState()
    await runDiaryNow()
  }

  function startDiaryTimer() {
    if (diaryTimer !== null) return
    if (!config.qzoneDiaryEnabled) return
    loadDiaryState()
    diaryTimer = setInterval(() => {
      void tickDiary().catch((err) => {
        writeLog('WARN', `日记调度出错：${err instanceof Error ? err.message : String(err)}`)
      })
    }, 60_000)
    // 启动时先看一眼：可能重启前就已经过了那个点
    void tickDiary().catch(() => {})
    writeLog(
      'INFO',
      `日记：已启动（${config.qzoneDiaryTime} 起 ${config.qzoneDiaryWindowMinutes} 分钟内随机一次，配图 ${config.qzoneDiaryImageCount} 张，现画权重 ${config.qzoneImageGenWeight}%）`,
    )
  }

  function stopDiaryTimer() {
    if (diaryTimer === null) return
    clearInterval(diaryTimer)
    diaryTimer = null
  }

  /* ── 说说互动轮询 2026-10-27 ────────────────────────────────────
     只在「想他 / 吃醋」压到阈值以上才干活。情绪不高的时候跑去翻他空间，
     那不是她，那是监控 —— 所以不满足条件时**一次 API 都不调**。
     轮到的这一趟做两件事：看自己最近几天说说下面的新评论（只认他那个号）、
     看他最近有没有发新说说；有新东西就拼一条 task 丢给她，让她自己决定回不回。 */

  const POLL_STATE_FILE = 'qzone-poll-state.json'
  /** @type {{lastPollAt: number, handled: string[]}} */
  let pollState = { lastPollAt: 0, handled: [] }
  let pollTimer = null
  let pollBusy = false

  function loadPollState() {
    try {
      const raw = JSON.parse(readFileSync(join(dataRoot(), POLL_STATE_FILE), 'utf8'))
      pollState = {
        lastPollAt: Number(raw?.lastPollAt) || 0,
        handled: Array.isArray(raw?.handled) ? raw.handled.filter((x) => typeof x === 'string').slice(-500) : [],
      }
    } catch {
      // 第一次跑没有这个文件
    }
  }

  function savePollState() {
    try {
      mkdirSync(dataRoot(), { recursive: true })
      writeFileSync(
        join(dataRoot(), POLL_STATE_FILE),
        `${JSON.stringify({ version: 1, ...pollState }, null, 2)}\n`,
        'utf8',
      )
    } catch (err) {
      writeLog('WARN', `轮询状态落盘失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** 读她的心情（alive 那份 alive-mood.json）。读不到返回 null。 */
  function readMoodNow() {
    try {
      const raw = JSON.parse(readFileSync(join(dataRoot(), 'alive-mood.json'), 'utf8'))
      const m = raw?.mood ?? {}
      return { missing: Number(m.missing) || 0, jealousy: Number(m.jealousy) || 0 }
    } catch {
      return null
    }
  }

  /** 想他 / 吃醋 任意一个到阈值了没。读不到心情就当没到（不乱动）。 */
  function moodTriggered() {
    const m = readMoodNow()
    if (!m) return false
    const th = Math.max(1, Math.min(100, Number(config.qzonePollTriggerPercent) || 80)) / 100
    return m.missing >= th || m.jealousy >= th
  }

  /** 把 OneBot 返回的列表尽量拆成条目数组（各家字段名不一样，粘一个算一个）。 */
  function asList(r) {
    if (!r || r.ok !== true) return []
    const d = r.data
    if (Array.isArray(d)) return d
    for (const key of ['msglist', 'messages', 'list', 'feeds', 'data']) {
      if (Array.isArray(d?.[key])) return d[key]
    }
    return []
  }

  /** 从一条说说里抠 tid / 正文 / 时间。 */
  function readPost(item) {
    const tid = String(item?.tid ?? item?.feedskey ?? item?.id ?? '').trim()
    const content = String(item?.content ?? item?.summary ?? item?.text ?? '').trim()
    const rawTime = Number(item?.createTime ?? item?.create_time ?? item?.time ?? 0)
    const createdAt = rawTime > 1e12 ? rawTime : rawTime > 1e9 ? rawTime * 1000 : 0
    return { tid, content, createdAt }
  }

  /** 从 detail 返回里抠评论列表。 */
  function readComments(r) {
    if (!r || r.ok !== true) return []
    const d = r.data
    const pools = [
      d?.comments,
      d?.commentlist,
      d?.data?.comments,
      d?.data?.commentlist,
      Array.isArray(d) ? d : null,
    ]
    for (const pool of pools) {
      if (Array.isArray(pool)) return pool
    }
    return []
  }

  function commentKey(tid, c) {
    const id = String(c?.commentid ?? c?.commentId ?? c?.id ?? '').trim()
    const from = String(c?.uin ?? c?.userid ?? c?.user?.uin ?? '').trim()
    const text = String(c?.content ?? c?.text ?? '').trim().slice(0, 40)
    return `${tid}|${id !== '' ? id : `${from}|${text}`}`
  }

  async function pollQzoneOnce() {
    if (pollBusy) return
    pollBusy = true
    try {
      const owner = String(config.allowUsers?.[0] ?? '')
      if (owner === '') return
      const record = await ensureSession(owner)
      const agent = record?.agent
      if (!agent || typeof agent.followup !== 'function') return

      const lookbackMs = Math.max(1, Number(config.qzonePollLookbackDays) || 3) * 86_400_000
      const since = Date.now() - lookbackMs
      const handled = new Set(pollState.handled)
      /** @type {string[]} */
      const findings = []
      /** @type {string[]} */
      const newlyHandled = []

      /* ① 自己最近几天的说说 → 看下面有没有他的新评论 */
      const mine = asList(await callOneBot('get_qzone_msg_list', { page_num: 1, count: 20 }))
      for (const raw of mine.slice(0, 10)) {
        const post = readPost(raw)
        if (post.tid === '' || (post.createdAt > 0 && post.createdAt < since)) continue
        const detail = await callOneBot('get_qzone_msg_detail', { tid: post.tid })
        for (const c of readComments(detail)) {
          const from = String(c?.uin ?? c?.userid ?? c?.user?.uin ?? '').trim()
          // 只认他那个号 —— 别人评论当没看见
          if (from !== '' && from !== owner) continue
          if (from === '') continue
          const key = commentKey(post.tid, c)
          if (handled.has(key)) continue
          const text = String(c?.content ?? c?.text ?? '').trim()
          findings.push(`- 你的说说「${post.content.slice(0, 30)}」下面他评论了：「${text.slice(0, 60)}」（tid=${post.tid}）`)
          newlyHandled.push(key)
        }
      }

      /* ② 他最近有没有发新说说 */
      const his = asList(
        await callOneBot('get_qzone_msg_list', { target_uin: Number(owner), page_num: 1, count: 10 }),
      )
      for (const raw of his.slice(0, 5)) {
        const post = readPost(raw)
        if (post.tid === '' || (post.createdAt > 0 && post.createdAt < since)) continue
        const key = `post|${post.tid}`
        if (handled.has(key)) continue
        findings.push(`- 他刚发了新说说：「${post.content.slice(0, 60)}」（tid=${post.tid}）`)
        newlyHandled.push(key)
      }

      if (findings.length === 0) {
        writeLog('INFO', `轮询：最近 ${config.qzonePollLookbackDays} 天没有新东西`)
        return
      }

      const text = [
        '【说说那边有新动静】你心里想他 / 吃醋压得有点高了，去看看。',
        ...findings,
        '',
        '怎么处理你自己定：想回就回、想点赞就点，都要用 qq_qzone 工具（comment / like）。',
        '不想理也行 —— 但别装看不见，也别每条都回一长串。',
      ].join('\n')

      const confirmed = await deliverTask(agent, text, 'qzone-poll')
      writeLog('INFO', `轮询：${findings.length} 条新动静，已交给她${confirmed ? '' : '（落盘未确认）'}`)

      // 交给她的同时就记成「已处理」：宁可漏回一次，也别同一个评论回两遍
      pollState.handled = [...pollState.handled, ...newlyHandled].slice(-500)
      savePollState()
    } catch (err) {
      writeLog('WARN', `轮询出错：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      pollBusy = false
    }
  }

  /** 每分钟看一眼：情绪到了、且到间隔了，才真去轮询。 */
  async function tickQzonePoll() {
    if (!config.enabled || !config.qzonePollEnabled) return
    if (!moodTriggered()) return
    const gap = Math.max(5, Number(config.qzonePollIntervalMinutes) || 20) * 60_000
    if (pollState.lastPollAt > 0 && Date.now() - pollState.lastPollAt < gap) return
    pollState.lastPollAt = Date.now()
    savePollState()
    await pollQzoneOnce()
  }

  function startPollTimer() {
    if (pollTimer !== null) return
    if (!config.qzonePollEnabled) return
    loadPollState()
    pollTimer = setInterval(() => {
      void tickQzonePoll().catch((err) => {
        writeLog('WARN', `轮询调度出错：${err instanceof Error ? err.message : String(err)}`)
      })
    }, 60_000)
    writeLog(
      'INFO',
      `轮询：已启动（想他/吃醋 >= ${config.qzonePollTriggerPercent}% 才干活，间隔 ${config.qzonePollIntervalMinutes} 分钟，只看最近 ${config.qzonePollLookbackDays} 天）`,
    )
  }

  function stopPollTimer() {
    if (pollTimer === null) return
    clearInterval(pollTimer)
    pollTimer = null
  }

  async function ensureSession(uin) {
    const cached = sessions.get(uin)
    const agents = ctx.get('agents')

    if (!agents) {
      throw new Error('拿不到 agents 服务（宿主还没就绪？）')
    }

    // 已缓存的 agent 还可能活着
    if (cached?.agent) {
      const still = agents.get?.(cached.sessionId)
      if (still) {
        cached.agent = still
        return cached
      }
      cached.agent = null
    }

    const sessionId = cached?.sessionId || `${config.sessionIdPrefix}${uin}`

    if (creating.has(uin)) return creating.get(uin)

    const task = (async () => {
      const existing = agents.get?.(sessionId)
      if (existing) {
        const record = { sessionId, agent: existing, handle: null, createdAt: cached?.createdAt ?? null, generation: cached?.generation ?? 1 }
        sessions.set(uin, record)
        return record
      }

      // ② 冷会话：agents.get() 只看"活着的"，持久化过的会话要靠 sessionController 恢复。
      //    这是 dsh-schedule 走的那条路，之前漏了这一步，导致重启后一路掉到 create 里撞"已存在"。
      const sc = ctx.get('sessionController')
      if (sc && typeof sc.resolveAgent === 'function') {
        try {
          const resolved = await sc.resolveAgent(sessionId)
          if (resolved && !('error' in resolved) && resolved.agent) {
            const agent = resolved.agent
            const record = {
              sessionId: String(agent.id ?? sessionId),
              agent,
              handle: null,
              createdAt: cached?.createdAt ?? null,
              generation: cached?.generation ?? 1,
            }
            sessions.set(uin, record)
            saveMap()
            writeLog('INFO', `已恢复冷会话 ${record.sessionId}`)
            return record
          }
          writeLog('INFO', `会话 ${sessionId} 恢复不了（` + String(resolved?.error?.message ?? resolved?.error ?? 'unknown') + '），走新建')
        } catch (err) {
          writeLog('WARN', `resolveAgent 失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }

      const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? {}
      /** 造一份 create 参数；sessionId 必传（原因见 mintSessionId 的注释）。 */
      const buildCreateArgs = (sid) => {
        /** @type {Record<string, unknown>} */
        const args = { sessionId: sid }
        if (typeof selection.provider === 'string' && typeof selection.model === 'string') {
          args.agentOptions = { provider: selection.provider, model: selection.model }
        }
        // cwd 要放在 meta 里 —— 顶层的 cwd 宿主不看，会话会掉进 sessions\_no-cwd。
        // （官方 dsh-api-session-controller 就是这么传的）
        if (config.workspacePath) args.meta = { cwd: config.workspacePath }
        return args
      }

      // 映射里可能躺着一个老版自造 id（qq-123456789）—— 那种会话从没以这个 id 落过盘，
      // resolveAgent 永远 not found，重试也没用，直接换一局新的。
      let targetId = sessionId.startsWith('session-') ? sessionId : mintSessionId()

      // 记下创建前的 agent 集合，靠前后差集拿"真正的那个 agent"
      const beforeIds = new Set((agents.list?.() ?? []).map((a) => a.id))
      let handle
      try {
        handle = await agents.create(buildCreateArgs(targetId))
      } catch (firstErr) {
        const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr)
        // 已经存在 = 这个会话是活的，只是我们手上没有它的 handle，取出来接着用
        const live = agents.get?.(targetId)
        if (live) {
          const record = { sessionId: String(live.id ?? targetId), agent: live, handle: null, createdAt: cached?.createdAt ?? null, generation: cached?.generation ?? 1 }
          sessions.set(uin, record)
          saveMap()
          writeLog('INFO', `会话 ${targetId} 已在宿主里活着，直接接上`)
          return record
        }
        // 其余情况（id 撞车 / 落盘脏数据）：换一个全新 id 再来一次，别退成"不传 id"
        writeLog('WARN', `建会话失败（${firstMsg}），换新 id 重试`)
        targetId = mintSessionId()
        handle = await agents.create(buildCreateArgs(targetId))
      }

      const freshAgents = (agents.list?.() ?? []).filter((a) => !beforeIds.has(a.id))
      const agent = freshAgents.find((a) => a.id === targetId) ?? freshAgents[0] ?? handle?.agent ?? null
      const realId = String(agent?.id ?? targetId)
      const record = { sessionId: realId, agent, handle, createdAt: new Date().toISOString(), generation: cached?.generation ?? 1, messages: 0 }
      // 老的那一局恢复不了、只好新建 —— 记一笔「会话失效」，
      // 否则它会连履历都没有，以后想切回去根本找不到。
      if (typeof cached?.sessionId === 'string' && cached.sessionId !== '' && cached.sessionId !== realId) {
        recordSessionEnd(uin, cached, 'gone', null)
      }
      sessions.set(uin, record)
      saveMap()
      writeLog('INFO', `已为 ${uin} 建立 DSH 会话 ${realId}`)
      return record
    })()

    creating.set(uin, task)
    try {
      return await task
    } finally {
      creating.delete(uin)
    }
  }

  /**
   * 她最后真正发出去的那句话（文本 + 时刻）。
   *
   * 只为了一件事：判断「道别是不是已经闭环了」——
   * 她说了晚安、他也说了晚安，那这条晚安就不该再触发她回一句。
   */
  /** @type {{text:string, at:number}} */
  let lastAssistantSaid = { text: '', at: 0 }

  /** 把一段文本发到 QQ。dryRun 时只记日志。 */
  async function sendText(uin, text) {
    const body = String(text ?? '').trim()
    if (body === '') return
    if (config.dryRun) {
      writeLog('INFO', `[dryRun] 本应发给 ${uin}：${body}`)
      return
    }
    try {
      await client.sendPrivateMsg(uin, body)
      // 记住她最后说的是什么 —— 道别闭环要靠它判断
      lastAssistantSaid = { text: body, at: Date.now() }
      writeLog('INFO', `→ QQ ${uin}：${body.slice(0, 120)}`)
    } catch (err) {
      writeLog('ERROR', `发送失败（${uin}）：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * 把一条回复按规则分段、延时、依次发出。
   *
   * 规则（2026-10-25 改定）：
   *   <= segment.shortMax（25 字）  整条发
   *   >    segment.shortMax         按实际语意停顿分条，多长都切
   * 例外（2026-10-25 晚上加的"正事"通道）：
   *   回复以 [[整条]] 开头，或者内容像正事（代码围栏 / 三行以上列表 /
   *   表格 / 命令行清单），就整条发、不切 —— 聊正事、干活讲究效率，
   *   清单被切成三段反而看不清
   *   非特殊必要场景不用句号收尾 → stripTrailingPeriod 在这里落地
   *
   * 每一段各自过一遍去尾句号：分段时「。」本来就是切点，留在尾巴上会变成
   * 每条消息都以句号结尾 —— 正好是规则里要去掉的那个东西。
   */
  async function deliverReply(uin, text) {
    // 先认标记再洗 markdown —— 标记是给他看不见的，清洗顺序不能反
    const marked = takeMergeMarker(text)
    const oneShot = marked.merge || (config.mergeOnWork && looksLikeWork(marked.text))
    const cleaned = config.cleanMarkdown ? cleanMarkdown(marked.text) : marked.text
    if (cleaned === '') return

    const pieces = splitLongText(cleaned, config.maxCharsPerMessage)
    /** @type {string[]} */
    const outgoing = []
    for (const piece of pieces) {
      const segments = oneShot ? [piece] : segmentText(piece, config.segment)
      for (const segment of segments) {
        const finalText = config.stripTrailingPeriod ? stripTrailingPeriod(segment) : segment
        if (finalText.trim() !== '') outgoing.push(finalText)
      }
    }
    if (outgoing.length === 0) return

    const typing = randomIn(config.typingDelayMs)
    await sleep(typing)

    for (let i = 0; i < outgoing.length; i += 1) {
      await sendText(uin, outgoing[i])
      if (i < outgoing.length - 1) await sleep(randomIn(config.segment.intervalMs))
    }
  }

  /** 串行化同一 uin 的发送，避免多条回复交错。 */
  function enqueueReply(uin, text) {
    const prev = sendChains.get(uin) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(() => deliverReply(uin, text))
      .catch((err) => {
        writeLog('ERROR', `回复投递失败：${err instanceof Error ? err.message : String(err)}`)
      })
    sendChains.set(uin, next)
    // 链尾清理，防止 Map 无限增长
    next.finally(() => {
      if (sendChains.get(uin) === next) sendChains.delete(uin)
    })
  }

  /* ── 引用展开 ────────────────────────────────────────────────────────────
     extractText 把 reply 段压成三个字「[引用]」，于是她只看得见「你引用了某条」，
     看不见引的到底是哪句 —— 他引用一句反问、一句吐槽，她全接不上。

     2026-10-28 改成：顺着 reply 段里的 message_id 调 get_msg，把被引用那条的
     原话取回来填进正文（逻辑在 policy.mjs 的 expandQuote，能单测）。

     取不到就原样退回「[引用]」：少一段上下文可以忍，把整条消息丢了不行。 */

  const QUOTE_MAX_DEPTH = 2
  const QUOTE_MAX_CHARS = 300
  /** 引用那条最多收几张图 —— 九宫格战报不该一次全塞进她的眼睛。 */
  const QUOTE_MAX_IMAGES = 4

  /**
   * 给图片段补 url。
   *
   * 实时入站的图自带 url，引用就不一定了：老消息的 rkey 早过期，协议端有时只回 file。
   * 没有 url 的话 saveOne 会直接跳过 —— 那就成了「引用的图还是看不见」。
   * 所以缺 url 且还有 file 的时候，向协议端要一次 get_image。要不到也别炸，退回占位。
   */
  async function withImageUrls(message) {
    if (!Array.isArray(message)) return message
    const out = []
    for (const seg of message) {
      if (seg === null || typeof seg !== 'object' || (seg.type !== 'image' && seg.type !== 'mface')) {
        out.push(seg)
        continue
      }
      const data = seg.data ?? {}
      const hasUrl = /^https?:\/\//i.test(String(data.url ?? ''))
      const file = String(data.file ?? '')
      if (hasUrl || file === '') {
        out.push(seg)
        continue
      }
      try {
        const res = await client.call('get_image', { file })
        const url = String(res?.data?.url ?? res?.url ?? '')
        if (/^https?:\/\//i.test(url)) {
          out.push({ ...seg, data: { ...data, url } })
        } else {
          // 2026-10-30：以前这里静默放过，于是「引用里的图看不见」在日志里
          // 连一行都不留 —— 查的时候只能看见一句「没有可下载的 url」，
          // 分不清是协议端没给、还是给了个不能直接 GET 的东西。
          writeLog('WARN', `get_image 没给出能直接下载的 url（file=${file}），这张图大概率看不到`)
          out.push(seg)
        }
      } catch (err) {
        writeLog('WARN', `取图片 url 失败（file=${file}）：${err instanceof Error ? err.message : String(err)}`)
        out.push(seg)
      }
    }
    return out
  }

  /**
   * 把正文里的「[引用]」换成被引用那条的原话；换不了就返回 null。
   *
   * onData 会在每取到一层时被叫一次（从最外层往里），handleInbound 用它
   * 抓住被引用那条的消息体，好把里面的图也收下来。
   */
  async function resolveQuote(message, onData = null) {
    return expandQuote(message, {
      fetchMsg: async (id) => {
        const res = await client.call('get_msg', { message_id: id })
        if (typeof onData === 'function') onData(res?.data ?? res)
        return res
      },
      maxDepth: QUOTE_MAX_DEPTH,
      maxChars: QUOTE_MAX_CHARS,
      onError: (id, err) => {
        writeLog('WARN', `引用展开失败（message_id=${id}）：${err instanceof Error ? err.message : String(err)}`)
      },
    })
  }

  /** 入站：一条 QQ 私聊。 */
  async function handleInbound(event) {
    const userId = String(event.user_id ?? '')
    if (!isAllowedUser(userId, config.allowUsers)) {
      writeLog('INFO', `忽略非白名单私聊 user_id=${userId}`)
      return
    }
    if (config.selfId && userId === config.selfId) return

    let text = extractText(event.message)
    /* 这条里有几段合并转发 —— 转发的内容根本不在正文里，只有一个 id。
       数出来是为了让正文能点她一句「必须调工具展开」：
       不点的话她十次里有八次会直接跳过，然后回一句「你发的是空的」。 */
    const forwardCount = countForwardSegments(event.message)

    /* 重复消息合并（2026-10-27 加的）：
       同一条话连发两遍（手滑 / 网络重投 / 复制粘贴）会被当成两轮，她就回两遍。
       只在「纯文本、内容完全一样、还在窗口内」时丢 —— 带图带文件的每份都是独立的，不能吞。 */
    const plainOnly = !event.message || !Array.isArray(event.message)
      ? true
      : !event.message.some((seg) => seg && ['image', 'file', 'video', 'record', 'mface'].includes(seg.type))
    if (plainOnly && text !== '' && (Number(config.dedupeSeconds) || 0) > 0) {
      const last = lastInbound.get(userId)
      const inFlight = (queueDepth.get(userId) ?? 0) > 0
      if (
        isDuplicateMessage({
          lastText: last?.text ?? null,
          lastAt: last?.at ?? 0,
          now: Date.now(),
          windowMs: Math.round(Number(config.dedupeSeconds) || 0) * 1000,
          lastInFlight: inFlight,
        }) &&
        last !== undefined &&
        last.text === text
      ) {
        writeLog('INFO', `重复消息，丢掉这一条：${text.slice(0, 40)}`)
        return
      }
    }
    lastInbound.set(userId, { text, at: Date.now() })

    /* 道别闭环（2026-10-27 加的）：她说了晚安、他也说了晚安 —— 这条就不回了。
       以前这种情况会被当成一轮新对话，于是她再回一句「晚安呀」，他没完没了。
       道别是句号，不是逗号。 */
    const farewell = shouldStopHere({
      text,
      lastAssistant: lastAssistantSaid,
      now: Date.now(),
      gapMin: config.farewellGapMin,
    })
    if (farewell.stop) {
      writeLog('INFO', `不追了：${farewell.reason}（他这条：${text.slice(0, 40)}）`)
      return
    }

    /* 他发来的东西：图片 / 商城表情 / 文件 / 语音 / 视频，一次全收下来。
       extractText 只给出「[图片]」「[表情]」「[语音]」这种占位，模型靠它等于什么都没看见。
       collectFromMessage 会把图（含带 url 的表情）下载、写进 DSH 附件库，
       文件下载到 files 目录，语音视频只报个数。 */
    /** @type {{images:Array<object>, files:Array<object>, voices:Array<object>, videos:Array<object>, skipped:number}} */
    let collected = { images: [], files: [], voices: [], videos: [], skipped: 0 }
    if (imageStore !== null) {
      const msgTime = Number(event.time)
      try {
        collected = await imageStore.collectFromMessage(event.message, {
          uin: userId,
          said: text,
          at: Number.isFinite(msgTime) && msgTime > 0 ? msgTime * 1000 : Date.now(),
        })
      } catch (err) {
        writeLog('WARN', `图片/文件处理失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }

    /* 这一条里本来有图、实际收到几张。
       差值 > 0 就是「图没下下来」—— 正文必须说清楚，否则她只看见一个裸的
       `[图片]`，只能回他「图没传过来」，而他自己在 QQ 里明明看得见那张图。
       注意这里只数「这一条自己的图」，引用的那部分在下面单独算。 */
    const plainImageSegments = parseImageSegments(event.message).length
    const imagesMissing = Math.max(0, plainImageSegments - collected.images.length)

    /* 引用展开：把正文里的「[引用]」换成被引用那条的原话。
       只在他真引用了才多打一次 get_msg，平时一毛钱开销没有。
       顺手抓住被引用那条的消息体 —— 他要是引一张图问「这个怎么办」，
       光有「[图片]」两个字等于没看见，下面得按图收。 */
    let quotedMessage = null
    if (text.includes('[引用]')) {
      const expanded = await resolveQuote(event.message, (data) => {
        if (quotedMessage === null) quotedMessage = data
      })
      // 取不到原文时别留下跟「已展开但内容为空」长得一模一样的 `[引用]`。
      // 明写「没取到」，她才不会把「缺了一段上下文」当成「本来就没什么」。
      text = text.replace('[引用]', expanded !== null ? expanded : QUOTE_MISSING)
    }

    /* 引用里带图：跟普通入站走同一条路（落附件库 + 挂原生附件），
       张数按 QUOTE_MAX_IMAGES 封顶。失败只 WARN，引文本身照旧。 */
    let quotedCount = 0
    /* 引用里本来有几张。按 QUOTE_MAX_IMAGES 封顶 —— 超出的那几张是我们主动
       不收的（省视觉 token），不算「没取到」，不能拿去吓她。 */
    const quotedImageSegments =
      quotedMessage !== null && hasImageSegments(quotedMessage.message)
        ? Math.min(countImageSegments(quotedMessage.message), QUOTE_MAX_IMAGES)
        : 0
    if (imageStore !== null && quotedMessage !== null && hasImageSegments(quotedMessage.message)) {
      try {
        const fromQuote = await imageStore.collectFromMessage(
          await withImageUrls(limitImageSegments(quotedMessage.message, QUOTE_MAX_IMAGES)),
          { uin: userId, said: text },
        )
        if (fromQuote.images.length > 0) {
          quotedCount = fromQuote.images.length
          collected = {
            ...collected,
            images: [...collected.images, ...fromQuote.images],
            skipped: collected.skipped + fromQuote.skipped,
          }
        }
      } catch (err) {
        writeLog('WARN', `引用里的图片处理失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const quotedImagesMissing = Math.max(0, quotedImageSegments - quotedCount)

    if (collected.videos.length > 0) lastVideo = collected.videos[collected.videos.length - 1]

 const nativeImages = collected.images.some((img) => img && img.block)
    const gotAnything = collected.images.length > 0 || collected.files.length > 0 ||
      collected.voices.length > 0 || collected.videos.length > 0

    if (text === '' && !gotAnything) {
      writeLog('INFO', `忽略空消息（可能只有小黄脸/引用）uin=${userId}`)
      return
    }

    /* 拼进会话的正文。光有图没文字的消息也要发 —— 那种以前会被上面这个空判断直接丢掉。 */
    const promptText = buildInboundText(text, collected, {
      nativeImages,
      quotedCount,
      forwards: forwardCount,
      imagesMissing,
      quotedImagesMissing,
    })

    // /qq 命令在插件本地处理，不送进 agent（关掉之后也还能用它开回来）
    const cmd = parseCommand(text)
    if (cmd !== null) {
      const reply = await runCommand(cmd, userId, sessions.get(userId) ?? null)
      if (reply !== '') enqueueReply(userId, reply)
      return
    }

    // /qq off 之后，消息只记日志、不回
    if (!runtime.forwarding) {
      writeLog('INFO', `转发已关，忽略：${text.slice(0, 40)}`)
      return
    }
    if (looksRejected(text)) writeLog('INFO', `他这句带情绪：${text.slice(0, 60)}`)

    // 限流
    let limiter = limiters.get(userId)
    if (limiter === undefined) {
      limiter = new RateLimiter(config.rateLimit)
      limiters.set(userId, limiter)
    }
    const gate = limiter.take()
    if (!gate.allowed) {
      writeLog('WARN', `限流：${userId} 在 ${config.rateLimit.windowMs}ms 内超过 ${config.rateLimit.max} 条`)
      if (config.rateLimitReply) enqueueReply(userId, config.rateLimitReply)
      return
    }

    const depth = queueDepth.get(userId) ?? 0
    if (depth >= config.maxQueue) {
      writeLog('WARN', `排队过深（${depth}），丢弃这条：${text.slice(0, 60)}`)
      if (config.busyReply) enqueueReply(userId, config.busyReply)
      return
    }

    queueDepth.set(userId, depth + 1)
    try {
      const record = await ensureSession(userId)
      // 每轮对话前校正模型 / 思考程度（2026-12-09）。一致时是纯比较，不等任何东西；
      // 只有真被改过才走一次 selectModel —— 所以这里可以放心 await。
      await ensureBotModel(record.sessionId, '入站', 'turn')
      const agent = record.agent
      if (!agent || typeof agent.followup !== 'function') {
        writeLog('ERROR', `会话 ${record.sessionId} 没有 followup 方法，消息丢弃`)
        return
      }
      const message = createQqUserMessage({
        text: promptText,
        images: collected.images,
        uin: userId,
        messageId: event.message_id,
        at: new Date().toISOString(),
      })
      agent.followup(message)
      rememberInbound(event.message_id, promptText)
      const tags = []
      if (collected.images.length > 0) tags.push(`图 ${collected.images.length}${nativeImages ? ' 原生' : ' 路径'}`)
      if (collected.files.length > 0) tags.push(`文件 ${collected.files.length}`)
      if (collected.voices.length > 0) tags.push(`语音 ${collected.voices.length}`)
      if (collected.videos.length > 0) tags.push(`视频 ${collected.videos.length}`)
      const tag = tags.length > 0 ? ` [${tags.join(' · ')}]` : ''
      writeLog('INFO', `← QQ ${userId}：${text.slice(0, 120)}${tag}（排队 ${depth + 1}）`)
    } catch (err) {
      writeLog('ERROR', `入站失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      const now = (queueDepth.get(userId) ?? 1) - 1
      if (now <= 0) queueDepth.delete(userId)
      else queueDepth.set(userId, now)
    }
  }

  /* ── 最近入站消息的 id → 原文（撤回时用） ──
     OneBot 的 friend_recall 事件只带 message_id，不带内容。原来那句
     「他把刚发的一条消息撤回了」因此永远是空指，她没法知道撤掉的是哪句。
     这里留一个内存环形表，撤回事件一来就按 id 查回去。不写盘，重启即清。 */
  const recentInbound = new Map()
  const RECENT_INBOUND_MAX = 50

  function rememberInbound(id, text) {
    const key = String(id ?? '')
    if (key === '' || text === '') return
    recentInbound.delete(key)
    recentInbound.set(key, text)
    while (recentInbound.size > RECENT_INBOUND_MAX) {
      const oldest = recentInbound.keys().next().value
      recentInbound.delete(oldest)
    }
  }

  /** 撤回：先查本地表，查不到再试一次 get_msg（部分实现撤回后短时间内还取得到）。 */
  async function recallTextOf(messageId) {
    const key = String(messageId ?? '')
    if (key === '') return null
    const cached = recentInbound.get(key)
    if (cached !== undefined) return cached
    try {
      if (client !== null && typeof client.call === 'function') {
        const res = await client.call('get_msg', { message_id: Number(key) })
        const segs = res?.data?.message ?? res?.message ?? []
        if (Array.isArray(segs)) {
          const text = segs
            .filter((s) => s?.type === 'text')
            .map((s) => String(s?.data?.text ?? ''))
            .join('')
            .trim()
          if (text !== '') return text
        }
      }
    } catch {
      /* 取不到就算了，退回原来那句话 */
    }
    return null
  }

  /**
   * 社交事件（戳一戳 / 撤回 / 好友申请）：翻成一句话送进他的会话。
   *
   * 统一送进「他」的会话，不是事件发起人的 —— 这些是给她看、让她回应的消息，
   * 源头本来就是他。陌生人加好友也一样：她是在他的会话里听说这件事。
   * 这样也不会给陌生人开一个空会话出来。
   */
  async function handleSocialEvent(event) {
    let text = socialEventToText(event, { selfUin: config.selfId })
    if (text === null) return

    // 撤回：把被撤掉的那条原文找回来，附在这句话后面
    if (event?.post_type === 'notice' && event?.notice_type === 'friend_recall') {
      const recalled = await recallTextOf(event?.message_id)
      if (typeof recalled === 'string' && recalled !== '') {
        text = `他把刚发的一条消息撤回了：「${recalled.slice(0, 200)}」`
      }
    }

    const owner = String(config.allowUsers[0] ?? '')
    if (owner === '') return
    if (!runtime.forwarding) {
      writeLog('INFO', `转发已关，社交事件只记日志：${text}`)
      return
    }

    try {
      const record = await ensureSession(owner)
      const agent = record.agent
      if (!agent || typeof agent.followup !== 'function') {
        writeLog('WARN', `社交事件没送出去（会话没有 followup）：${text}`)
        return
      }
      agent.followup(createQqUserMessage({
        text,
        images: [],
        uin: owner,
        messageId: event?.message_id ?? null,
        at: new Date().toISOString(),
      }))
      writeLog('INFO', `← QQ 事件：${text}`)
    } catch (err) {
      writeLog('WARN', `社交事件处理失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** OneBot 事件总入口。 */
  function onOneBotEvent(event) {
    try {
      if (event?.post_type === 'message') {
        if (event?.message_type !== 'private') return
        if (event?.sub_type !== undefined && event.sub_type !== 'friend') return
        void handleInbound(event)
        return
      }
      // 通知 / 请求：戳一戳、撤回、好友申请……
      // 2026-10-26 之前这里第一行就是 `post_type !== 'message'` 直接 return，
      // 于是这些事件全被扔掉，她那边永远收不到「他戳了你一下」。
      void handleSocialEvent(event)
    } catch (err) {
      writeLog('ERROR', `事件入口失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * 建立连接。
   *
   * 2026-10-29：原来是 `const client = ...`，而它建在「插件关着」那条早退之后 ——
   * 关掉插件时设置页的路由还在（有人在早退前挂上了），可 /reconnect 一取 client 就是 TDZ。
   * 现在提前声明成 let，关着的时候它一直是 null，面板点「重新连接」会得到一句人话。
   */
  client = new OneBotClient({
    url: buildSocketUrl(config),
    onEvent: onOneBotEvent,
    onLog: (m) => writeLog('INFO', m),
    onState: (state, detail) => {
      linkState = state
      if (state === STATE.OPEN) writeLog('INFO', 'OneBot 连接就绪')
      else if (state === STATE.CLOSED) writeLog('WARN', `OneBot 连接断开 ${detail ? JSON.stringify(detail) : ''}`)
    },
    baseReconnectMs: config.reconnect.baseMs,
    maxReconnectMs: config.reconnect.maxMs,
  })

  client.connect()

  /**
   * 多开 QQ 时 SnowLuma 的 hook 很容易挂错号（它自己的说明里都写了）。
   * 连上之后问一句「你到底登的哪个号」，和设置里的 selfId 对不上就明确报出来，
   * 免得用户以为插件坏了。
   */
  async function verifyBotAccount() {
    try {
      const reply = await client.call('get_login_info', {})
      const data = reply?.data ?? reply
      const uin = String(data?.user_id ?? '')
      if (uin === '') return
      if (config.selfId === '') {
        writeLog('WARN', `OneBot 实际登录的号是 ${uin}，但设置里 selfId 是空的 —— 建议填上（多开 QQ 时靠它核对）`)
      } else if (uin !== config.selfId) {
        writeLog('WARN', `SnowLuma 实际挂的是 ${uin}，和设置里的 BOT 号 ${config.selfId} 不一致 —— 多开 QQ 时 hook 挂错号了`)
      } else {
        writeLog('INFO', `BOT 号核对通过：${uin}`)
      }
    } catch (err) {
      writeLog('INFO', `BOT 号核对跳过：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  setTimeout(() => {
    void verifyBotAccount()
  }, 4000)

  /* ── 看门狗：卡住就中断 + 关思考 + 催一句（2026-10-27）──────────────
     零正文判定抓不到「请求发出去了、一直不回包」这种 —— 那一轮压根还没结束。
     所以再加一层只看时间的：这一轮还在跑、却已经 N 秒没有任何事件，就该动手。

     动手顺序（一次比一次硬）：
       第一次 → 打断 + 临时关思考 + 催一句
       第二次 → 打断 + 催（不再折腾档位）
       到上限 → 开新对话

     思考只对她这一个会话、且只对下一次请求生效，说完就恢复 —— 不永久关。 */

  /** @type {Map<string, {inTurn: boolean, lastAt: number, strikes: number, switchedOff: boolean, prev: any, expectNoThinking: boolean, warnedNoThinking: boolean}>} */
  const watchdogState = new Map()
  let watchdogTimer = null

  function watchdogOf(uin) {
    let state = watchdogState.get(uin)
    if (state === undefined) {
      state = {
        inTurn: false,
        lastAt: 0,
        strikes: 0,
        switchedOff: false,
        prev: null,
        expectNoThinking: false,
        warnedNoThinking: false,
      }
      watchdogState.set(uin, state)
    }
    return state
  }

  /** 任何事件都算「她还活着」；顺便记下这一轮的起止。 */
  function watchdogTouch(uin, event) {
    const state = watchdogOf(uin)
    state.lastAt = Date.now()
    if (event?.type === 'turn/start') {
      state.inTurn = true
      return
    }
    if (event?.type === 'turn/end') state.inTurn = false
  }

  /** 把临时关掉的思考档位还回去。 */
  async function restoreThinkingEffort(uin) {
    const state = watchdogOf(uin)
    if (!state.switchedOff) return
    const prev = state.prev
    /* 2026-10-28 修：原来一进门就把 switchedOff 清成 false，然后才去检查条件 ——
       于是只要这一次没恢复成（会话还没建好 / selectModel 抛错），状态就丢了，
       之后再也不会重试，她会一直停在 off 档，直到下次换局或重启才偶然恢复。
       现在只有**真的恢复成功**（或者确认根本没东西可恢复）才清状态。 */
    if (!prev || typeof prev.provider !== 'string' || typeof prev.model !== 'string') {
      state.switchedOff = false
      state.prev = null
      return
    }
    const service = ctx.get('sessionController')
    const sessionId = sessions.get(uin)?.sessionId
    // 会话暂时不在（换局中 / 刚重启）就留着状态，turn/end 时还会再调一次
    if (!service || typeof service.selectModel !== 'function' || typeof sessionId !== 'string') return
    try {
      /** @type {Record<string, unknown>} */
      const request = { sessionId, provider: prev.provider, model: prev.model }
      /* 档位兜底：先回到看门狗关思考之前的那个档位；prev 里没带档位就用配置里的
         目标档位（2026-12-09 起配置优先，写死的 TASK_REASONING_EFFORT 只当最后兜底），
         绝不能就这么留在 off —— 那等于永久关思考。 */
      const back =
        typeof prev.reasoningEffort === 'string' && prev.reasoningEffort !== ''
          ? prev.reasoningEffort
          : config.botReasoningEffort || TASK_REASONING_EFFORT
      if (back !== '') request.reasoningEffort = back
      await service.selectModel(request)
      state.switchedOff = false
      state.prev = null
      writeLog('INFO', `看门狗：思考档位已恢复（${prev.provider}/${prev.model}${back ? ` ${back}` : ''}）`)
    } catch (err) {
      writeLog(
        'WARN',
        `看门狗：恢复思考档位失败（下次 turn/end 再试），她还停在 off 档：${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /** 临时把她这个会话的思考关掉（只对下一次请求生效）。 */
  async function switchThinkingOff(uin, record) {
    const state = watchdogOf(uin)
    if (state.switchedOff) return true
    const service = ctx.get('sessionController')
    const sessionId = record?.sessionId
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? {}
    if (!service || typeof service.selectModel !== 'function' || typeof sessionId !== 'string') return false
    if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return false
    state.prev = {
      provider: selection.provider,
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
    }
    try {
      await service.selectModel({
        sessionId,
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: 'off',
      })
      state.switchedOff = true
      // 切完之后要亲眼确认一次「思考真没了」—— 不同 host/provider 对 off 档的实现不一样，
      // 有的只是「不发参数」，而这不发给会思考的模型等于没关（2026-10-27 就是这么被骗的）。
      state.expectNoThinking = true
      writeLog('INFO', `看门狗：这一轮先把思考关掉再试（${selection.provider}/${selection.model}）`)
      return true
    } catch (err) {
      writeLog('WARN', `看门狗：关思考没成功，那就只重试：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }

  /** 到点了：动手。 */
  async function watchdogRescue(uin, record, action) {
    const state = watchdogOf(uin)
    state.strikes += 1
    state.lastAt = Date.now()

    const agent = record?.agent
    // ① 打断正在跑的那一轮，但别把排队的消息一起扔掉
    if (agent && typeof agent.cancel === 'function') {
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        writeLog(
          'WARN',
          `看门狗：这一轮 ${config.watchdogSeconds} 秒没有动静，打断重来（第 ${state.strikes} 次）`,
        )
      } catch (err) {
        writeLog('WARN', `看门狗：打断失败 ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (action === 'rollover') {
      state.strikes = 0
      await rolloverForSilence(uin, record, `看门狗救了 ${config.watchdogMaxStrikes} 次仍然没有输出`)
      return
    }

    // ② 第一次救：临时关思考（第二次就不再动档位，免得来回切）
    if (config.watchdogSwitchThinkingOff && state.strikes === 1) {
      await switchThinkingOff(uin, record)
    }

    // ③ 催她接着说
    if (agent && typeof agent.followup === 'function') {
      await deliverTask(agent, config.watchdogNudgeText, 'watchdog-nudge').catch((err) => {
        writeLog('WARN', `看门狗催话失败：${err instanceof Error ? err.message : String(err)}`)
      })
    }
  }

  function startWatchdog() {
    if (watchdogTimer !== null) return
    // 定时器一律起来，阈值每次跳都从 config 现读 ——
    // 这样设置页把 300 改成 600（配置热载）立刻生效，把 0 改成 300 也能自己活过来。
    watchdogTimer = setInterval(() => {
      const now = Date.now()
      const thresholdMs = Math.round(Number(config.watchdogSeconds) || 0) * 1000
      for (const [uin, state] of watchdogState) {
        const action = judgeWatchdog({
          inTurn: state.inTurn,
          idleMs: now - state.lastAt,
          thresholdMs,
          strikes: state.strikes,
          maxStrikes: config.watchdogMaxStrikes,
        })
        if (action !== 'rescue' && action !== 'rollover') continue
        const record = sessions.get(uin)
        if (!record) continue
        void watchdogRescue(uin, record, action).catch((err) => {
          writeLog('WARN', `看门狗动作失败：${err instanceof Error ? err.message : String(err)}`)
        })
      }
    }, 5000)
    if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref()
    writeLog(
      'INFO',
      `看门狗：已启动（一轮 ${config.watchdogSeconds} 秒没动静就救；最多救 ${config.watchdogMaxStrikes} 次，` +
        `救的时候${config.watchdogSwitchThinkingOff ? '' : '不'}关思考）`,
    )
  }

  function stopWatchdog() {
    if (watchdogTimer === null) return
    clearInterval(watchdogTimer)
    watchdogTimer = null
  }

  /* ── 出站：只认映射到 QQ 的那些会话 ── */

  /** session id → 他那个 QQ 号。认不出来返回 null。 */
  function uinForSession(sessionId) {
    if (typeof sessionId !== 'string') return null
    for (const [candidateUin, record] of sessions) {
      if (record.sessionId === sessionId) return candidateUin
    }
    // 刚换过局：旧会话这一轮的尾巴也要能发出去
    return legacyIds.get(sessionId)?.uin ?? null
  }

  /**
   * 每个 QQ 会话「这一轮说过话没有 / 连续几轮没说」。
   *
   * 零正文是**静默故障**：模型只 thinking 不给正文的时候，QQ 那边就是一句不回，
   * 日志里只有几行「本段 0 字」——没人会盯着那几行看。2026-10-27 她就这么安静了十几分钟。
   *
   * @type {Map<string, {turn: number, spoke: boolean, silentRun: number}>}
   */
  const turnSpeech = new Map()

  /** 上次「推她补一句」的时间：防止一轮里反复推。 */
  const silentNudgeAt = new Map()

  /**
   * 她卡住、被救不回来 → 换局。
   *
   * 为什么不只靠 maybeRollover：它判的是「上下文百分比」——
   * 模型坏掉、或者上下文根本量不出来（没挂 tokenMeter）的时候它永远不触发，
   * 而那正是她完全不出声的时候。越不说话，越等不到救援。
   *
   * 注意说辞：这条**不是**上下文满了，所以不能说「上下文快满了哦」——
   * 2026-10-27 实测过一次：只有 12.2%，却在喊快满了，纯误导。
   */
  async function rolloverForSilence(uin, record, reason) {
    if (rollingOver.has(uin)) return
    rollingOver.add(uin)
    try {
      const usage = contextUsage(record) ?? { used: 0, limit: resolveContextWindow(), percent: 0 }
      writeLog('WARN', `连续零正文，主动换新局（${reason}）`)
      const switched = await rolloverSession(uin, record, usage, {
        notify: config.stuckRolloverNotice,
        why: `她卡住了（${reason}），不是上下文满 —— 当前 ${usage.percent}%`,
        reason: 'stuck',
      })
      if (switched) rolloverAt.set(uin, Date.now())
      else writeLog('ERROR', `换局失败（${reason}）—— 这个会话可能要人工介入了`)
    } finally {
      rollingOver.delete(uin)
    }
  }

  const offSession = ctx.on('session/event', (session, event) => {
    try {
      const sessionId = session?.id
      if (typeof sessionId !== 'string') return
      // 不是 QQ 会话就一个字都不发，也不进看门狗
      const uin = uinForSession(sessionId)
      if (uin === null) return
      // 任何事件都算「她还活着」，顺便记下这一轮的起止
      watchdogTouch(uin, event)

      /* ── 一轮结束：她这一轮到底说过话没有 ── */
      if (event?.type === 'turn/end') {
        const turnNo = Number(event?.data?.turn)
        const state = turnSpeech.get(uin)
        // 这一轮压根没见到她的 assistant 事件（纯工具轮 / 我们自己派的活）→ 不判她的嘴
        if (!state || state.turn !== turnNo) return

        const verdict = judgeTurnSilence(state)

        if (verdict === 'quiet') {
          // 她动了手（戳一戳、点赞、发表情包）但没说话 —— 那是她的表达方式，不是故障。
          // 2026-10-27 补的：不区分这个，她每次故意不吭声都会被"催话"，等于嫌她多做了动作。
          state.silentRun = 0
          turnSpeech.set(uin, state)
          writeLog('INFO', `她第 ${turnNo} 轮只动了手没说话（工具 ${state.toolCalls} 次），按故意处理，不催`)
          void restoreThinkingEffort(uin)
          return
        }

        if (verdict === 'spoken') {
          state.silentRun = 0
          turnSpeech.set(uin, state)
          // 这一轮正常说出话了：看门狗的计数归零，临时关掉的思考还回去
          watchdogOf(uin).strikes = 0
          void restoreThinkingEffort(uin)
          return
        }
        state.silentRun += 1
        state.spoke = false
        turnSpeech.set(uin, state)
        // 走到这儿就是 judgeTurnSilence 判的 stuck：要么思考里躺着整段回复（答案写错通道），
        // 要么这一轮连手都没动、一个字也没有。两种都得有人喊一嗓子。
        writeLog(
          'WARN',
          `她第 ${turnNo} 轮一个字都没说出来（连续 ${state.silentRun} 轮）—— ` +
            `思考 ${state.lastReasoningLen} 字 / 工具 ${state.toolCalls} 次，答案很可能写在思考里了`,
        )

        // 先推她一句把话补出来。只推第一轮，且 20 秒内不重复推 ——
        // 推了还有用，推了没用就交给下面的换局，别在这儿死循环。
        const lastNudge = silentNudgeAt.get(uin) ?? 0
        if (config.zeroTextNudge && state.silentRun === 1 && Date.now() - lastNudge > 20_000) {
          const record = sessions.get(uin)
          if (record?.agent && typeof record.agent.followup === 'function') {
            silentNudgeAt.set(uin, Date.now())
            writeLog('INFO', `零正文：推她一句，把刚才没说的补上（第 ${turnNo} 轮）`)
            /* 必须推到下一拍（setImmediate），不能就地同步调 followup。

               这儿是 session/event 的 turn/end 处理器，此刻 session 还在发布
               「零正文」那条 append，同步追加会被宿主判成重入：
               「session append cannot reenter while another append is being published」。

               2026-11-04 连着撞了两次（10:50 第 426 轮、16:21 第 54 轮），
               两次都是几毫秒内被打回来 —— 唯一一次补救没送出去，下一轮就只能
               掉进「连续零正文 → 换局」，把整个上下文断掉。

               注意延迟的只有这一个调用点：deliverTask 还喂着日记(1737)、
               说说互动(1961)、看门狗(2799)三条路，那三条各有时序，不能一起动。 */
            setImmediate(() => {
              void deliverTask(record.agent, config.zeroTextNudgeText, 'zero-text-nudge').catch((err) => {
                /* 没推成功就把占位退掉，否则 20 秒防抖会把下一轮的补救一起吃掉，
                   这个机制等于一次失败就永久报废。 */
                silentNudgeAt.delete(uin)
                writeLog('WARN', `零正文催话失败：${err instanceof Error ? err.message : String(err)}`)
              })
            })
          }
        }

        const limit = Math.round(Number(config.zeroTextRolloverTurns) || 0)
        if (limit > 0 && state.silentRun >= limit) {
          state.silentRun = 0
          turnSpeech.set(uin, state)
          void rolloverForSilence(uin, sessions.get(uin), `连续 ${limit} 轮零正文`).catch((err) => {
            writeLog('WARN', `零正文换局失败：${err instanceof Error ? err.message : String(err)}`)
          })
        }
        return
      }

      if (event?.type !== 'assistant/message') return

      const text = assistantText(event)
      // 这条日志是压测换新局时踩出来的：需要能一眼看出「事件到了但文本是 0 字」，
      // 否则只会看到"她没回话"，分不清是模型没说话还是出站把他吞了。
      writeLog('INFO', `出站：${sessionId.slice(0, 13)}… 匹配 QQ ${uin}，本段 ${text.length} 字`)
      if (text !== '') {
        enqueueReply(uin, text)
        // 顺手记一笔「这一局说过几句」——只用于面板上的履历显示，出错也不影响发送
        try {
          const live = sessions.get(uin)
          if (live && live.sessionId === sessionId) {
            live.messages = (Number(live.messages) || 0) + 1
            ensureHistoryLoaded()
            bumpHistoryMessages(historyData, uin, sessionId)
            saveHistorySoon()
          }
        } catch {
          // 履历计数失败不是事
        }
      }

      // 记一笔：这一轮她说出话了没有？零正文的判定全靠 turnSpeech
      const turnNo = Number(event?.data?.turn)
      if (Number.isFinite(turnNo)) {
        const state = turnSpeech.get(uin) ?? {
          turn: -1,
          spoke: false,
          silentRun: 0,
          hadToolCall: false,
          toolCalls: 0,
          lastReasoningLen: 0,
        }
        if (state.turn !== turnNo) {
          state.turn = turnNo
          state.spoke = false
          state.hadToolCall = false
          state.toolCalls = 0
          state.lastReasoningLen = 0
        }
        if (text !== '') state.spoke = true
        // 最后一步的思考字数 + 这一轮动过几次手 —— 判定「故障」还是「故意的」全靠这两个
        state.lastReasoningLen = assistantReasoningLen(event)
        // 刚把思考切成 off 之后，这里应该是 0。不是 0 就说明「关思考」这条路是假的，
        // 喊一嗓子让人去改 provider 配置 —— 否则这种骗子会一直骗下去。
        const wd = watchdogOf(uin)
        if (wd.expectNoThinking) {
          if (state.lastReasoningLen > 0) {
            if (!wd.warnedNoThinking) {
              wd.warnedNoThinking = true
              writeLog(
                'WARN',
                `看门狗：明明切到 off 档，思考还是有 ${state.lastReasoningLen} 字 —— ` +
                  '这个 provider 的 off 档可能是「不发参数」，而它对会思考的模型等于没关。' +
                  '去 provider 目录把 reasoningEfforts.off 从 null 改成一个真值（这个渠道是 none）',
              )
            }
          } else {
            wd.expectNoThinking = false
            writeLog('INFO', '看门狗：确认这次思考真的关掉了（0 字）')
          }
        }
        const calls = assistantToolCallCount(event)
        if (calls > 0) {
          state.hadToolCall = true
          state.toolCalls += calls
        }
        turnSpeech.set(uin, state)
      }

      // 把"这一轮我怎么回的"回填进图片索引 —— 索引里那列空着，过一个月就没人记得那张图是干嘛的
      if (text !== '' && imageStore !== null) {
        try {
          imageStore.noteReply(uin, text)
        } catch (err) {
          writeLog('WARN', `图片索引回填失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }

      // 一轮结束，顺手量一下上下文；快满了就换新局（异步，不挡这轮回复）。
      // 只在"这一轮真说出了话"时才考虑换局 —— 多步 agent 的中间 step 也会发
      // assistant/message（常常是空文本），在那儿换局会把本轮回复直接判死。
      // 零正文的情况归上面 turn/end 那段管（rolloverForSilence），不在这儿判。
      if (text !== '') {
        void maybeRollover(uin, sessions.get(uin)).catch((err) => {
          writeLog('WARN', `上下文检查失败：${err instanceof Error ? err.message : String(err)}`)
        })
      }
    } catch (err) {
      writeLog('ERROR', `出站失败：${err instanceof Error ? err.message : String(err)}`)
    }
  })

  /* ── 在 GUI 里说 /qq 也生效（session/event 这条路上来）── */
  const offLocalCommands = ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'user/message') return
      const kind = event.data?.source?.kind
      if (kind !== 'user' && kind !== 'qq') return
      const content = event.data?.content
      if (!Array.isArray(content)) return
      const text = content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('').trim()
      if (text === '') return

      const cmd = parseCommand(text)
      if (cmd === null) return

      const uin = config.allowUsers[0]
      void runCommand(cmd, uin ?? 'local', sessions.get(uin) ?? null)
        .then((reply) => {
          if (reply !== '' && uin !== undefined) enqueueReply(uin, reply)
        })
        .catch((err) => writeLog('WARN', `命令处理失败：${err instanceof Error ? err.message : String(err)}`))
    } catch (err) {
      writeLog('WARN', `命令入口失败：${err instanceof Error ? err.message : String(err)}`)
    }
  })

  /* ── 心跳：定期确认 OneBot 还活着 ── */
  const heartbeat = setInterval(() => {
    if (!client.isOpen) return
    client.getLoginInfo().catch((err) => {
      writeLog('WARN', `心跳失败：${err instanceof Error ? err.message : String(err)}`)
    })
  }, 60_000)

  /* ── send_meme：让她自己发表情包 ── */

  /** 情绪分类目录名 → 中文标签。 */
  const GROUP_CN = {
    shy: '害羞', happy: '开心', angry: '生气', sad: '难过', confused: '困惑',
    surprised: '惊讶', see: '惊讶', sleep: '睡觉', work: '干活', like: '喜欢',
    sigh: '无语', meow: '猫', morning: '早安', daily: '日常', cpu: '加班',
    baka: '笨蛋', color: '好色', fool: '笨蛋', givemoney: '要钱',
    affection: '亲昵', food: '吃饭', bixin: '比心', buyao: '拒绝',
  }

  /** @type {Array<{path:string, name:string, dir:string, label:string}> | null} */
  let memeIndex = null

  /* 表情包频率闸门的状态：最近发过的时刻（毫秒） */
  const memeStatePath = join(DATA_DIR, 'qq-bot-meme-state.json')
  /** @type {number[]} */
  let memeSentAt = []

  function loadMemeState() {
    try {
      const raw = JSON.parse(readFileSync(memeStatePath, 'utf8'))
      if (Array.isArray(raw?.sentAt)) {
        memeSentAt = raw.sentAt.filter((t) => Number.isFinite(Number(t))).map(Number).slice(-50)
      }
    } catch {
      // 第一次跑没有这个文件
    }
  }

  function saveMemeState() {
    try {
      writeFileSync(memeStatePath, `${JSON.stringify({ sentAt: memeSentAt.slice(-50) }, null, 2)}\n`, 'utf8')
    } catch {
      // 落盘失败不影响发图
    }
  }

  loadMemeState()

  /* ── 小动作的每日额度（戳一戳 / 说说 / 链接卡片）───────────────────────
     跟说话的额度完全分开记。理由见 lib/interact-budget.mjs —— 一句话：
     戳一戳不是说话，发说说更是**替他在社交圈公开发言**，不该跟聊天挤一个池子。 */
  const interactPath = join(DATA_DIR, 'qq-bot-interact.json')
  /** @type {{dayStart:number, poke:number, qzone:number, link:number}} */
  let interactBudget = emptyBudget(Date.now())

  function loadInteractBudget() {
    try {
      const raw = JSON.parse(readFileSync(interactPath, 'utf8'))
      if (raw !== null && typeof raw === 'object') {
        interactBudget = rollDay({
          dayStart: Number(raw.dayStart) || 0,
          poke: Number(raw.poke) || 0,
          qzone: Number(raw.qzone) || 0,
          link: Number(raw.link) || 0,
        }, Date.now())
      }
    } catch {
      // 第一次跑没有这个文件，就用空的
    }
  }

  function saveInteractBudget() {
    try {
      mkdirSync(DATA_DIR, { recursive: true })
      writeFileSync(interactPath, `${JSON.stringify(interactBudget, null, 2)}\n`, 'utf8')
    } catch {
      // 落盘失败不影响这一轮，最多重启后额度回滚
    }
  }

  /**
   * 先滚日、再看额度、过了就记一笔。
   * @param {'poke'|'qzone'|'link'} kind
   * @param {number} max
   * @returns {{ok:true} | {ok:false, note:string}}
   */
  function takeInteract(kind, max) {
    interactBudget = rollDay(interactBudget, Date.now())
    const verdict = checkBudget(interactBudget, kind, max)
    if (!verdict.ok) return { ok: false, note: verdict.reason ?? '这一项今天用完了' }
    interactBudget = takeBudget(interactBudget, kind)
    saveInteractBudget()
    return { ok: true }
  }

  loadInteractBudget()

  /**
   * 现在能不能发表情。
   * 三道闸：最小间隔 → 每小时上限 → 概率。
   * 全都只是"这次先别发"，不是错误 —— 模型看到 ok:false 就该当没这回事。
   *
   * @param {number} now
   * @returns {{ok:true} | {ok:false, reason:string, note:string}}
   */
  function canSendMeme(now) {
    const hourAgo = now - 3_600_000
    memeSentAt = memeSentAt.filter((t) => t > hourAgo - 86_400_000)

    const last = memeSentAt[memeSentAt.length - 1]
    if (last !== undefined && config.memeMinIntervalMin > 0) {
      const gapMs = now - last
      const needMs = config.memeMinIntervalMin * 60_000
      if (gapMs < needMs) {
        const waitMin = Math.ceil((needMs - gapMs) / 60_000)
        return { ok: false, reason: 'interval', note: `刚发过表情，${waitMin} 分钟后再发。这次就先不发了。` }
      }
    }

    const inHour = memeSentAt.filter((t) => t > hourAgo).length
    if (inHour >= config.memeMaxPerHour) {
      return { ok: false, reason: 'quota', note: `这一小时已经发了 ${inHour} 张，够了。这次就先不发了。` }
    }

    if (Math.random() >= config.memeProbability) {
      return { ok: false, reason: 'dice', note: '这次先不发了。' }
    }

    return { ok: true }
  }

  /** 扫一遍图库（缓存，重启才重扫）。 */
  function scanMemes() {
    if (memeIndex !== null) return memeIndex
    const found = []
    const walk = (dir, depth) => {
      if (depth > 4) return
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        const full = join(dir, ent.name)
        if (ent.isDirectory()) {
          walk(full, depth + 1)
          continue
        }
        if (!/\.(jpe?g|png|gif|webp)$/i.test(ent.name)) continue
        const parts = full.split(/[\\/]/)
        const dirName = parts[parts.length - 2] ?? ''
        found.push({
          path: full,
          name: ent.name.replace(/\.[^.]+$/, ''),
          dir: dirName,
          label: GROUP_CN[dirName.toLowerCase()] ?? dirName,
        })
      }
    }
    walk(config.memesDir, 0)
    memeIndex = found
    writeLog('INFO', `图库索引：${found.length} 张（${config.memesDir}）`)
    return found
  }

  /**
   * 一个关键词想覆盖多个分类目录时写在这儿（否则「喜欢」只能命中 like 那一张）。
   * 值是小写目录名列表，命中优先于 label / dir 的精确匹配。
   */
  const KW_ALIAS = {
    '喜欢': ['like', 'affection', 'bixin'],
    '亲昵': ['affection'],
    '比心': ['bixin', 'like'],
  }

  /** 按关键词挑图：先按别名，再按中文标签，再按目录名，最后按文件名；挑不到就随机。 */
  function pickMeme(keyword) {
    const all = scanMemes()
    if (all.length === 0) return null
    const kw = String(keyword ?? '').trim()
    if (kw === '') return all[Math.floor(Math.random() * all.length)]
    const alias = KW_ALIAS[kw]
    if (alias !== undefined) {
      const aliasPool = all.filter((m) => alias.includes(m.dir.toLowerCase()))
      if (aliasPool.length > 0) return aliasPool[Math.floor(Math.random() * aliasPool.length)]
    }
    const exact = all.filter((m) => m.label === kw || m.dir === kw)
    const pool = exact.length > 0 ? exact : all.filter((m) => m.label.includes(kw) || m.dir.includes(kw) || m.name.includes(kw))
    const finalPool = pool.length > 0 ? pool : all
    return finalPool[Math.floor(Math.random() * finalPool.length)]
  }

  /**
   * 发表情的内核。**两个入口共用**：
   *   · 工具 `send_meme`（模型自己想起来发的时候）
   *   · service `qqMeme.send()`（dsh-alive 主动开口前想先甩一张的时候）
   *
   * 闸门（最小间隔 / 每小时上限 / 概率骰子）和记账都在这里，保证两边待遇一致 ——
   * 不然 alive 那一路会把配额用光，模型自己就再也发不出来了。
   *
   * @param {string} [keyword]
   * @returns {Promise<{ok:boolean, sent?:string, note?:string}>}
   */
  async function sendMemeCore(keyword) {
    const target = config.allowUsers[0]
    if (target === undefined) return { ok: false, note: '没有配置 allowUsers，不知道发给谁。' }

    // 频率闸门：不是错误，是「这次先别发」。
    const now = Date.now()
    const gate = canSendMeme(now)
    if (gate.ok !== true) {
      writeLog('INFO', `表情闸门（${gate.reason}）：这次不发`)
      return { ok: false, note: gate.note }
    }

    const picked = pickMeme(keyword)
    if (picked === null) return { ok: false, note: `图库是空的（${config.memesDir} 里没找到图片）。` }

    const shown = `${picked.label}/${picked.name}`
    if (config.dryRun) {
      writeLog('INFO', `[dryRun] 本应发图：${shown}`)
      memeSentAt.push(now)
      saveMemeState()
      return { ok: true, sent: shown }
    }
    try {
      const fileUrl = `file:///${picked.path.replace(/\\/g, '/')}`
      await client.call('send_private_msg', {
        user_id: Number(target),
        message: [{ type: 'image', data: { file: fileUrl } }],
      })
      memeSentAt.push(now)
      saveMemeState()
      writeLog('INFO', `→ QQ ${target}：[图片] ${shown}`)
      return { ok: true, sent: shown }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      writeLog('ERROR', `发表情失败：${msg}`)
      return { ok: false, note: `图没发出去：${msg}` }
    }
  }

  /**
   * 对外开口子：`ctx.get('qqMeme')` 拿到本对象。
   *
   * 给 dsh-alive 用的 —— 她想主动找他说话的时候，可以先甩一张表情。
   * canSend() 是给调用方判断「现在发会不会被闸门拦」的，省得白掷骰子。
   */
  if (typeof ctx.provide === 'function') {
    ctx.provide('qqMeme', {
      send: (keyword) => sendMemeCore(keyword),
      canSend: () => canSendMeme(Date.now()).ok === true,
    })
  }

  /* ── OneBot 通用口 + 常用语义工具 ────────────────────────────────────
     白名单在 lib/api-allowlist.mjs：群聊类（77 个）、登录凭证、重启退出删好友
     一律不在里面。「发给谁」的强制改写也只在 TARGET_CLAMPED 那几个上生效。 */

  /** 他本人的 QQ 号 —— 工具里统一拿它当收件人。 */
  function ownerUin() {
    return String(config.allowUsers[0] ?? '')
  }

  /**
   * 调一次 OneBot，把「没白名单 / 连不上 / 接口报错」统一收成 {ok:false, note}。
   *
   * 刻意不 throw：工具抛异常会把整轮对话打断，那比「这次没调成」严重得多。
   */
  async function callOneBot(action, params) {
    const verdict = checkAction(action)
    if (!verdict.ok) return { ok: false, note: verdict.reason }
    const finalParams = clampTarget(action, params, ownerUin())
    try {
      const data = await client.call(action, finalParams)
      return { ok: true, data }
    } catch (err) {
      return { ok: false, note: `调 ${action} 失败：${err instanceof Error ? err.message : String(err)}` }
    }
  }

  /** tid → 它属于哪个空间（'me' 我这号 / 'owner' 他的号）。2026-10-31 加。 */
  const tidSpaceCache = new Map()

  /** 列表返回值里有没有这个 tid。结构可能是数组，也可能裹在 msglist / data.msglist 里。 */
  function listHasTid(data, tid) {
    const list = Array.isArray(data) ? data : (data?.msglist ?? data?.data?.msglist ?? [])
    return Array.isArray(list) && list.some((m) => String(m?.tid ?? '') === tid)
  }

  /**
   * 认一条说说是谁的：先翻我这号的列表，再翻他的列表。
   *
   * 为什么要有这一步：comment_qzone / like_qzone 都在 TARGET_CLAMPED 里，
   * 一旦带上 target_uin 就会被钉成「他的号」。要是这条说说其实是我自己发的，
   * 拿他的号去找这个 tid 必然找不到，服务端只回一句「该条内容已被删除」——
   * 那个提示会把人带到「内容没了」的错方向上去（2026-10-31 踩过）。
   *
   * 两边都翻不到（比如刚发完还没进列表）就按「他的空间」处理，跟旧行为一致。
   */
  async function resolveTidSpace(tid, selfUin, owner) {
    if (tidSpaceCache.has(tid)) return tidSpaceCache.get(tid)
    let space = ''
    const selfList = await callOneBot('get_qzone_msg_list', { pos: 0, num: 20 })
    if (selfList.ok && listHasTid(selfList.data, tid)) {
      space = 'me'
    } else {
      const p = { pos: 0, num: 20 }
      if (String(owner) !== '' && String(owner) !== String(selfUin)) p.target_uin = Number(owner)
      const ownerList = await callOneBot('get_qzone_msg_list', p)
      if (ownerList.ok && listHasTid(ownerList.data, tid)) space = 'owner'
    }
    const result = space === '' ? 'owner' : space
    tidSpaceCache.set(tid, result)
    return result
  }

  /** 接口返回值压成一段文本（太长就截断，别把上下文撑爆）。 */
  function jsonForModel(value, max = 4000) {
    try {
      const s = JSON.stringify(value ?? null)
      if (s === undefined || s === 'null') return ''
      return s.length > max ? `${s.slice(0, max)}…（后面截掉了）` : s
    } catch {
      return '（返回值没法序列化）'
    }
  }

  /** 通用输出契约：不管成败都只回 ok / note / json 三样。 */
  const CALL_OUTPUT = Object.freeze({
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean' },
        note: { type: 'string' },
        json: { type: 'string' },
      },
    },
    render: (_args, value) => [{
      type: 'text',
      text: value?.ok === true ? (value?.json || '（接口没有返回内容）') : (value?.note ?? '没调成。'),
    }],
  })

  /** 除 send_meme 之外的那些工具。 */
  function buildExtraTools() {
    return [
 {
 name: "qq_video_frames",
 description: "看他发来的视频：把视频抽成几帧 jpg，再用 read_image 一张张看。不传参数就抽他最后发的那段。QQ 里的视频在正文里只有一行占位，不调这个就等于没看见 —— 别装作看过，也别按文件名猜内容。",
 parameters: {
 type: "object",
 additionalProperties: false,
 properties: {
 count: { type: "number", description: "抽几帧，默认 6，最多 12。" },
 file: { type: "string", description: "本地视频文件路径，一般不用填。" },
 },
 },
 output: {
 schema: {
 type: "object",
 additionalProperties: false,
 properties: {
 ok: { type: "boolean" },
 note: { type: "string" },
 frames: { type: "array", items: { type: "string" } },
 },
 },
 render: (_args, value) =>
 value?.ok === true
 ? [{ type: "text", text: "抽了 " + value.frames.length + " 帧，用 read_image 一张张看：" + String.fromCharCode(10) + value.frames.join(String.fromCharCode(10)) }]
 : [{ type: "text", text: value?.note ?? "没抽成。" }],
 },
 async execute(args) {
 const src = String(args?.file ?? "").trim()
 const pick = src !== "" ? { file: src, url: "" } : lastVideo
 if (pick === null || pick === undefined) {
 return { ok: false, note: "手上没有视频 —— 他这条没带视频，或者插件重启把记录清了。", frames: [] }
 }
 const kUrl = String(pick.url ?? "")
 const kFile = String(pick.file ?? "")
 if (src === "" && kUrl === "" && kFile === "") {
 return { ok: false, note: "这段视频没给可用地址，抽不了。", frames: [] }
 }
 const avail = await ffmpegAvailable()
 if (!avail.ok) {
 return { ok: false, note: "这台机器上没找到 ffmpeg（" + avail.note + "）。装一个，或者把环境变量 QQ_BOT_FFMPEG 指到 ffmpeg.exe 再重启。", frames: [] }
 }

 const stamp = Date.now()
 const base = join(homedir(), ".dsh-qq-bot", "video-frames", String(stamp))
 let localFile = src
 try {
 mkdirSync(base, { recursive: true })
 if (localFile === "") {
 const tmp = join(base, "source.mp4")
 await downloadTo(kUrl, tmp)
 localFile = tmp
 }
 } catch (err) {
 return { ok: false, note: "视频下载失败：" + (err instanceof Error ? err.message : String(err)), frames: [] }
 }

 const got = await extractFrames(localFile, join(base, "frames"), { count: Number(args?.count) || 6 })
 if (!got.ok) return { ok: false, note: got.note, frames: [] }
 return { ok: true, note: "", frames: got.frames }
 },
 },
      {
        name: 'qq_api',
        description: `直接调 OneBot v11 接口 —— 常用之外那些都从这里走。
白名单一共 ${ALLOWED_ACTIONS.size} 个。群聊相关（群文件/群相册/群待办/精华）、登录凭证（cookies/credentials/csrf/rkey）、重启退出、改资料改头像、删好友 —— 全部被挡，调了会返回 ok:false 和原因，不是你调错了。
读类（get_friend_list / get_msg / get_forward_msg / get_qzone_msg_list …）随时可用；写类（send_private_msg / send_poke / send_qzone_msg …）先想清楚再调。
「发给谁」的参数（user_id / target_uin）会被强制钉成他本人 —— 你没法私聊别人。`,
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          properties: {
            action: { type: 'string', description: 'OneBot Action 名，比如 get_friend_list' },
            params: { type: 'object', description: '原样传给接口的参数对象，可为空。' },
          },
        },
        output: CALL_OUTPUT,
        async execute(args) {
          const action = String(args?.action ?? '').trim()
          const params = args?.params !== null && typeof args?.params === 'object' ? args.params : {}
          const r = await callOneBot(action, params)
          return r.ok
            ? { ok: true, note: '', json: jsonForModel(r.data) }
            : { ok: false, note: r.note, json: '' }
        },
      },

      {
        name: 'qq_poke',
        description: '戳他一下（QQ 里的「拍一拍」）。他没动静、你想引起他注意的时候用。别连着戳，一次就够。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
        output: CALL_OUTPUT,
        async execute() {
          const gate = takeInteract('poke', config.interactPokeMaxPerDay)
          if (!gate.ok) return { ok: false, note: gate.note, json: '' }
          const r = await callOneBot('send_poke', { user_id: ownerUin() })
          return r.ok ? { ok: true, note: '', json: '戳了他一下' } : { ok: false, note: r.note, json: '' }
        },
      },

      {
        name: 'qq_read_forward',
        description: '展开一条合并转发，读里面到底写了什么。他发来合并转发时，消息里只有一个「[合并转发:xxx]」，把那个 id（连方括号整段抄过来也认）给这个工具就能读到内容。不调这个工具，转发等于没发。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: {
            id: { type: 'string', description: '合并转发的 id，就是 [合并转发:xxx] 里那一段。' },
          },
        },
        output: CALL_OUTPUT,
        async execute(args) {
          // 2026-10-30：她手上看见的是带方括号的整段，顺手连 `[合并转发:` 一起抄
          // 进来是常事 —— 那种 id 打过去必然查不到，回来一句「读不到」，
          // 看着就像「转发功能坏了」。先剥壳再发。
          const id = normalizeForwardId(args?.id)
          if (id === '') return { ok: false, note: '没给 id。', json: '' }
          const r = await callOneBot('get_forward_msg', { id })
          if (!r.ok) return { ok: false, note: r.note, json: '' }
          // 格式化在 lib/forward.mjs（纯函数、有单测）：单节 600 字上限，
          // 图 / 表情 / 语音 / 文件 / 嵌套转发都留占位，不再静默丢掉。
          return { ok: true, note: '', json: renderForward(r.data) }
        },
      },

      {
        name: 'qq_forward',
        description: '把几句话打包成一条合并转发发给他。一口气想说一长串（清单、日记、一大段话）又不想刷屏的时候用。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['lines'],
          properties: {
            lines: { type: 'array', items: { type: 'string' }, description: '每一段是转发里的一条，按顺序排。' },
            title: { type: 'string', description: '转发卡片的标题，可省略。' },
          },
        },
        output: CALL_OUTPUT,
        async execute(args) {
          const lines = Array.isArray(args?.lines)
            ? args.lines.map((s) => String(s ?? '')).filter((s) => s.trim() !== '')
            : []
          if (lines.length === 0) return { ok: false, note: '没给内容。', json: '' }
          const nickname = String(config.selfId || args?.title || '转发')
          const messages = lines.map((text) => ({
            type: 'node',
            data: {
              name: nickname,
              uin: String(config.selfId || ''),
              content: [{ type: 'text', data: { text } }],
            },
          }))
          const r = await callOneBot('send_private_forward_msg', { user_id: ownerUin(), messages })
          return r.ok
            ? { ok: true, note: '', json: `发了 ${lines.length} 段合并转发` }
            : { ok: false, note: r.note, json: '' }
        },
      },

      {
        name: 'qq_typing',
        description: '在 QQ 里显示「正在输入…」。你要想一会儿再回、又不想让他觉得被晾着的时候用。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
        output: CALL_OUTPUT,
        async execute() {
          const r = await callOneBot('set_input_status', { user_id: ownerUin(), event_type: 1 })
          return r.ok ? { ok: true, note: '', json: '已显示正在输入' } : { ok: false, note: r.note, json: '' }
        },
      },

      {
        name: 'qq_qzone',
        description: `QQ 空间，六件事：
list = 列说说、detail = 看某条说说的详情和评论、feeds = 好友动态、
post = 发一条说说、like = 给说说点赞、comment = 评论说说。
删说说、改可见范围、封禁这几个是故意没开的。

**两个号别搞混（2026-10-28 修，之前这里写反过，导致她把 bot 号的说说当成自己的）：**
- 不给 uin（默认）= **他的空间**（allowUsers 里那个人）。想看他最近发了什么，直接 list，不用问。
- uin="me" = **我这号的空间** —— 就是挂载 bot 的那个号。我发说说用的也是这个号。
- uin="<数字>" = 指定号。
所以：post 发出去的说说挂在 **我这号** 名下，不是他的；list 默认看到的是 **他的**。
别把 bot 号里的东西说成"他的"，也别把自己的说说说成"他发的"。
post 时配图用 autoImages=1~3，图由插件自己准备，你拿不到路径也不用管。`,
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['list', 'detail', 'feeds', 'post', 'like', 'comment'] },
            uin: {
              type: 'string',
              description:
                '看谁的空间。省略 = 他的（默认）；"me" = 我这号（挂载 bot 那个号）；也可以给具体数字号。' +
                'comment / like 会自动判断这条说说是谁的，一般不用传；显式传了就照传的走。',
            },
            tid: { type: 'string', description: '说说 id（detail/like/comment 用）。' },
            content: { type: 'string', description: '发说说或评论的正文（post/comment 用）。' },
            images: { type: 'array', items: { type: 'string' }, description: '配图，本地路径或 URL（post 用，可省略）。' },
            autoImages: {
              type: 'number',
              description:
                '让插件自己备 1-3 张图（post 用）。你不用给路径——按权重一半现画、一半挑她的表情包。',
            },
            imagePrompt: {
              type: 'string',
              description: 'autoImages 时想要的画面描述，一两句就够（post 用）。',
            },
            num: { type: 'number', description: '取几条，默认 10，上限 100。' },
            pos: { type: 'number', description: '从第几条开始（list 用，默认 0）。翻历史就往上加 num 的整数倍。' },
            ugc_right: { type: 'number', description: '可见范围：1=所有人 4=好友 64=仅自己。默认 1。' },
          },
        },
        output: CALL_OUTPUT,
        async execute(args) {
          const act = String(args?.action ?? '').trim()
          /**
           * 把 uin 参数解析成 OneBot 的 target_uin。
           *
           * 2026-10-28 修：以前「不给 uin」= 不带 target_uin = OneBot 默认返回**挂载 bot
           * 自己那个号**的空间，而工具描述写的是「他自己号的空间」—— 模型把「他」读成
           * 用户，于是她拿 bot 号的说说当他的，反过来又把自己发的当他的。
           * 现在：省略 = 他的空间；'me' = 我这号（不带 target_uin 让 OneBot 走自己）。
           */
          const selfUin = String(config.selfId ?? '').trim()
          const rawUin = String(args?.uin ?? '').trim()
          const wantMe = /^(me|self|myself|自己|我)$/i.test(rawUin)
          const resolved = wantMe ? selfUin : rawUin === '' ? String(ownerUin()) : rawUin
          /** @returns {Record<string, unknown>} 补上 target_uin（看自己那个号时故意不带） */
          const withTarget = (params) => {
            if (resolved !== '' && resolved !== selfUin) params.target_uin = Number(resolved)
            return params
          }
          const num = Number.isFinite(Number(args?.num))
            ? Math.max(1, Math.min(100, Number(args.num)))
            : 10
          // 2026-10-31：pos 原来写死 0，等于只能从头往下取一段，翻不动历史。放出来给翻页用。
          const pos = Number.isFinite(Number(args?.pos))
            ? Math.max(0, Math.round(Number(args.pos)))
            : 0

          if (act === 'list') {
            const r = await callOneBot('get_qzone_msg_list', withTarget({ pos, num }))
            return r.ok ? { ok: true, note: '', json: jsonForModel(r.data) } : { ok: false, note: r.note, json: '' }
          }

          if (act === 'detail') {
            const tid = String(args?.tid ?? '').trim()
            if (tid === '') return { ok: false, note: 'detail 要给 tid。', json: '' }
            // 跟 comment / like 一样认门：不然读自己那条说说会回「内容已被删除」，评论也就读不到。
            const space = rawUin !== '' ? (wantMe ? 'me' : 'owner') : await resolveTidSpace(tid, selfUin, ownerUin())
            const params = { tid, pos: 0, num }
            if (space !== 'me') {
              const owner = String(ownerUin())
              if (owner !== '' && owner !== selfUin) params.target_uin = Number(owner)
            }
            const r = await callOneBot('get_qzone_msg_detail', params)
            return r.ok ? { ok: true, note: '', json: jsonForModel(r.data) } : { ok: false, note: r.note, json: '' }
          }

          if (act === 'feeds') {
            const r = await callOneBot('get_qzone_feeds', { page_num: 1, count: num })
            return r.ok ? { ok: true, note: '', json: jsonForModel(r.data) } : { ok: false, note: r.note, json: '' }
          }

          if (act === 'post') {
            const content = String(args?.content ?? '').trim()
            if (content === '') return { ok: false, note: '要发总得有正文。', json: '' }
            const gate = takeInteract('qzone', config.interactQzoneMaxPerDay)
            if (!gate.ok) return { ok: false, note: gate.note, json: '' }
            const params = { content, ugc_right: Number(args?.ugc_right) || config.interactQzoneUgcRight }
            const images = Array.isArray(args?.images)
              ? args.images.map((s) => String(s)).filter((s) => s !== '')
              : []
            // autoImages：让插件自己按权重备图（现画 / 表情包），她只管说「配几张」。
            // 她自己拿不到生成图的本地路径（工具只回纯文本），所以这一步必须在这儿做。
            const autoN = Math.max(0, Math.min(3, Math.round(Number(args?.autoImages) || 0)))
            if (autoN > 0) {
              try {
                images.push(...(await prepareQzoneImages(autoN, args?.imagePrompt)))
              } catch (err) {
                writeLog('WARN', `备图失败，先只发文字：${err instanceof Error ? err.message : String(err)}`)
              }
            }
            if (images.length > 0) params.images = images
            const r = await callOneBot('send_qzone_msg', params)
            return r.ok
              ? {
                  ok: true,
                  note: '',
                  json: `说说发出去了${images.length > 0 ? `（带 ${images.length} 张图）` : '（纯文字）'}`,
                }
              : { ok: false, note: r.note, json: '' }
          }

          if (act === 'like') {
            const tid = String(args?.tid ?? '').trim()
            if (tid === '') return { ok: false, note: 'like 要给 tid。', json: '' }
            const space = rawUin !== '' ? (wantMe ? 'me' : 'owner') : await resolveTidSpace(tid, selfUin, ownerUin())
            const params = { tid }
            if (space !== 'me') {
              const owner = String(ownerUin())
              if (owner !== '' && owner !== selfUin) params.target_uin = Number(owner)
            }
            const r = await callOneBot('like_qzone', params)
            return r.ok ? { ok: true, note: '', json: '赞了' } : { ok: false, note: r.note, json: '' }
          }

          if (act === 'comment') {
            const tid = String(args?.tid ?? '').trim()
            const content = String(args?.content ?? '').trim()
            if (tid === '' || content === '') return { ok: false, note: 'comment 要 tid 和 content。', json: '' }
            // 这条说说是谁的，就往谁的空间里评：自己号不带 target_uin，他的号带上。
            const space = rawUin !== '' ? (wantMe ? 'me' : 'owner') : await resolveTidSpace(tid, selfUin, ownerUin())
            const params = { tid, content }
            if (space !== 'me') {
              const owner = String(ownerUin())
              if (owner !== '' && owner !== selfUin) params.target_uin = Number(owner)
            }
            const r = await callOneBot('comment_qzone', params)
            return r.ok ? { ok: true, note: '', json: '评论发出去了' } : { ok: false, note: r.note, json: '' }
          }

          return { ok: false, note: `不认识的 action：${act}`, json: '' }
        },
      },

      {
        name: 'qq_share',
        description:
          '分享一个网页给他 —— 发成一张图文卡片（标题 + 一句说明 + 点开能跳）。' +
          '链接必须是你真搜到、真能打开的；编一个会被 QQ 拦成「该链接不安全」，他点开是空的。' +
          '一天最多一次。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'jump_url'],
          properties: {
            title: { type: 'string', description: '卡片标题。' },
            jump_url: { type: 'string', description: '真实链接，必须 http:// 或 https:// 开头。' },
            desc: { type: 'string', description: '一两句说明，可省略（默认用标题）。' },
            preview_url: { type: 'string', description: '封面图 URL，可省略。' },
            summary: { type: 'string', description: '卡片角标文字，默认 [分享]。' },
          },
        },
        output: CALL_OUTPUT,
        async execute(args) {
          const title = String(args?.title ?? '').trim()
          const jump = String(args?.jump_url ?? '').trim()
          if (title === '' || jump === '') return { ok: false, note: 'title 和 jump_url 都得给。', json: '' }
          if (!/^https?:\/\//i.test(jump)) {
            return { ok: false, note: 'jump_url 必须是 http/https 开头的真实链接。', json: '' }
          }
          const gate = takeInteract('link', config.interactLinkMaxPerDay)
          if (!gate.ok) return { ok: false, note: gate.note, json: '' }

          const params = {
            user_id: ownerUin(),
            title,
            desc: String(args?.desc ?? title),
            summary: String(args?.summary ?? '[分享]'),
            jump_url: jump,
          }
          const preview = String(args?.preview_url ?? '').trim()
          if (preview !== '') params.preview_url = preview

          const r = await callOneBot('send_tuwen_ark', params)
          return r.ok
            ? { ok: true, note: '', json: '卡片发出去了' }
            : { ok: false, note: r.note, json: '' }
        },
      },
    ]
  }

  ctx.inject(['tools'], (scope) => {
    scope.effect(
      () =>
        scope.tools.register({
          name: 'send_meme',
          description:
            '从她的表情包里挑一张发给他。想表达情绪、想撒个娇、想接一句玩笑的时候可以用。' +
            '注意：这个有频率限制，不是每句都能发 —— 如果返回 ok:false，说明这次先不发，' +
            '**就当没这回事，继续说你要说的话，不要解释自己为什么没发表情**。' +
            '关键词用中文：害羞 / 开心 / 生气 / 难过 / 困惑 / 惊讶 / 睡觉 / 干活 / 喜欢 / 亲昵 / 无语 / 加班 / 要钱 / 吃饭 / 比心 / 拒绝 / 猫 / 笨蛋 / 好色 / 早安 / 日常。留空就随机。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              keyword: { type: 'string', description: '情绪或关键词，留空随机。' },
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean' },
                sent: { type: 'string' },
                note: { type: 'string' },
              },
            },
            render: (_args, value) =>
              value?.ok === true
                ? [{ type: 'text', text: `发了一张表情：${value.sent}` }]
                : [{ type: 'text', text: value?.note ?? '没发出去。' }],
          },
          async execute(args) {
            // 真正的活儿在 sendMemeCore —— 和 alive 走的同一个入口，闸门、记账完全一致。
            return sendMemeCore(args?.keyword)
          },
        }),
      'dsh-qq-bot: send_meme',
    )

    // 通用口和几个常用的语义工具（戳一戳 / 合并转发 / 正在输入 / 空间）
    for (const tool of buildExtraTools()) {
      scope.effect(
        () => scope.tools.register(tool),
        `dsh-qq-bot: ${tool.name}`,
      )
    }
  })

  /* ── 同源 API：给「设置 → 插件 → dsh-qq-bot」的配置页用 ───────────────────
     webServer 是可选依赖：没有它插件照样聊天，只是配置页改不了。 */
  function countMemes() {
    try {
      // 图都在 memes/<分类>/ 下面，readdirSync 只数根目录会永远是 0 —— 直接用索引。
      return scanMemes().length
    } catch {
      return 0
    }
  }

  /**
   * 读 OneBot 上**正在登录的那个号**，让用户在设置页里"选"而不是手打。
   * 小号在机器上登录过一次、SnowLuma 挂载好之后，这里就能读到；
   * 读不到就把已经配过的 selfId 列出来（标成离线），别让下拉框是空的。
   */
  async function listAccounts() {
    const out = { ok: true, current: null, candidates: [], hint: '' }
    try {
      const reply = await client.call('get_login_info', {})
      const data = reply?.data ?? reply
      const uin = String(data?.user_id ?? '')
      if (uin !== '') {
        out.current = { uin, nickname: String(data.nickname ?? '') }
        out.candidates.push(out.current)
      } else {
        out.hint = 'OneBot 没返回登录信息：QQ 客户端登录了吗？SnowLuma 里挂载了吗？'
      }
    } catch (err) {
      out.hint = `连不上 OneBot（${err instanceof Error ? err.message : String(err)}）：先把 SnowLuma 起来并在里面挂载小号，再回来点「读取」`
    }
    if (config.selfId !== '' && !out.candidates.some((c) => c.uin === config.selfId)) {
      out.candidates.push({ uin: config.selfId, nickname: '', offline: true })
    }
    return out
  }

  /* ── 面板：会话履历（切回历史会话，2026-11-07）─────────────────────────── */

  /**
   * 扫磁盘找「QQ 专用的那些局」——`sessionQuery` 用不了时的兜底。
   *
   * 宿主把每个会话按 cwd 分目录：`<DSH_HOME>/sessions/--C-DSH-DSHBot-workspace--/session-<uuid>/`。
   * 目录名就是 cwd 把 `: \ /` 换成 `-` 再包一层 `--`，所以不用解压任何日志
   * 就能知道哪些会话属于 QQ 的工作目录。
   *
   * 时间用会话日志文件的 mtime 近似（**是最后一次写入**，不是创建时间）——
   * 只用来排序和显示，reason 会标成「历史遗留」，不会冒充精确时间。
   *
   * @param {string} cwd
   * @returns {{id:string, at:string|null}[]} 按时间升序
   */
  function scanWorkspaceSessions(cwd) {
    try {
      const home = (process.env.DSH_HOME ?? '').trim() !== '' ? process.env.DSH_HOME.trim() : join(homedir(), 'dsh-home')
      const root = join(home, 'sessions')
      if (!existsSync(root)) return []
      const key = `--${String(cwd).replace(/[:\\/]+/g, '-')}--`
      const dir = join(root, key)
      if (!existsSync(dir)) return []
      const out = []
      for (const name of readdirSync(dir)) {
        if (!name.startsWith('session-')) continue
        try {
          const st = statSync(join(dir, name, 'session.v4.jsonl.zstd'))
          out.push({ id: name, at: new Date(st.mtimeMs).toISOString() })
        } catch {
          // 目录里没有日志文件（空会话 / 被清过）就跳过
        }
      }
      out.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
      return out
    } catch {
      return []
    }
  }

  /**
   * 把「以前那些局」补进履历。
   *
   * 为什么需要：这个功能上线之前换掉的局一条记录都没有，而最想切回去的
   * 恰恰就是那些。两条数据来源，按可靠度排：
   *
   *   1. `sessionQuery.listSessions()` —— 有精确的 header（cwd / createdAt）；
   *   2. `scanWorkspaceSessions()`   —— 宿主没挂 sessionQuery 时扫目录，
   *      时间只能拿文件 mtime 近似。
   *
   * **只收 `cwd === 当前 workspacePath` 的会话** —— 那是 QQ 专用的目录；
   * 别的目录里的是他自己在 GUI 里干的活，不该出现在这个下拉框里，
   * 更不该被一键绑到 QQ 上。
   */
  async function backfillHistory() {
    if (backfillState.done) return backfillState
    if (backfillState.running !== null) return backfillState.running

    const run = (async () => {
      try {
        ensureHistoryLoaded()
        const cwd = String(config.workspacePath ?? '')
        if (cwd === '') {
          backfillState = { done: true, running: null, added: 0, reason: '没配 workspacePath，无法区分哪些会话是 QQ 的' }
          writeLog('INFO', `会话履历回填：${backfillState.reason}`)
          return backfillState
        }

        /** @type {{id:string, at:string|null}[]} */
        let usable = []
        let source = ''
        try {
          const query = ctx.get('sessionQuery')
          if (query && typeof query.listSessions === 'function') {
            const all = await query.listSessions()
            usable = (Array.isArray(all) ? all : [])
              .filter((item) => item && item.header && typeof item.header.id === 'string')
              .filter((item) => String(item.header.cwd ?? '') === cwd)
              .map((item) => ({
                id: item.header.id,
                at: typeof item.header.createdAt === 'string' ? item.header.createdAt : null,
              }))
            source = 'sessionQuery'
          }
        } catch (err) {
          writeLog('WARN', `会话履历回填：sessionQuery 读了但失败（${err instanceof Error ? err.message : String(err)}），改扫目录`)
          usable = []
        }
        if (usable.length === 0) {
          usable = scanWorkspaceSessions(cwd)
          source = source === '' ? '扫目录' : `${source} 没结果，改扫目录`
        }
        usable.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))

        const targets =
          sessions.size > 0
            ? [...sessions.keys()]
            : Array.isArray(config.allowUsers) && config.allowUsers.length > 0
              ? [String(config.allowUsers[0])]
              : []

        let added = 0
        for (const uin of targets) {
          const known = new Set((historyData.sessions[String(uin)] ?? []).map((item) => item.sessionId))
          const currentId = sessions.get(uin)?.sessionId ?? null
          for (const item of usable) {
            const id = item.id
            if (known.has(id)) continue
            if (currentId !== null && id === currentId) {
              openEntry(historyData, uin, { sessionId: id, startedAt: item.at })
              continue
            }
            // 不知道这一局是什么时候结束的 —— 用开始时间占位，reason 标「历史遗留」，
            // 面板上就不会把它显示成「正在用」。
            closeEntry(historyData, uin, { sessionId: id, startedAt: item.at, endedAt: item.at, reason: 'backfill' })
            added += 1
          }
        }
        if (added > 0) saveHistorySoon()
        backfillState = {
          done: true,
          running: null,
          added,
          reason: usable.length === 0 ? `工作目录 ${cwd} 下一个会话都没找到` : '',
        }
        writeLog('INFO', `会话履历回填：补进 ${added} 局（来源 ${source}，workspace=${cwd}）`)
        return backfillState
      } catch (err) {
        backfillState = {
          done: true,
          running: null,
          added: 0,
          reason: `回填失败：${err instanceof Error ? err.message : String(err)}`,
        }
        writeLog('WARN', `会话履历回填失败（不影响聊天）：${backfillState.reason}`)
        return backfillState
      }
    })()

    backfillState.running = run
    return run
  }

  /**
   * 面板要的履历 + 当前绑定。
   * 只做读和一次 `contextUsage`（当前局），不做任何模型调用。
   */
  function historyForPanel() {
    ensureHistoryLoaded()
    const keys =
      sessions.size > 0
        ? [...sessions.keys()]
        : Array.isArray(config.allowUsers) && config.allowUsers.length > 0
          ? [String(config.allowUsers[0])]
          : []
    const accounts = []
    for (const uin of keys) {
      const current = sessions.get(uin) ?? null
      const usage = current !== null ? contextUsage(current) : null
      const items = listFor(historyData, uin).map((item) => ({
        sessionId: item.sessionId,
        startedAt: item.startedAt,
        endedAt: item.endedAt,
        reason: item.reason,
        reasonText: item.reason === null || item.reason === undefined ? '' : describeReason(item.reason),
        percentAtEnd: item.percentAtEnd,
        messages: item.messages,
        current: current !== null && current.sessionId === item.sessionId,
      }))
      if (current !== null && !items.some((item) => item.sessionId === current.sessionId)) {
        items.unshift({
          sessionId: current.sessionId,
          startedAt: current.createdAt ?? null,
          endedAt: null,
          reason: null,
          reasonText: '',
          percentAtEnd: null,
          messages: current.messages ?? null,
          current: true,
        })
      }
      accounts.push({
        uin,
        current: current?.sessionId ?? null,
        generation: current?.generation ?? null,
        percent: usage?.percent ?? null,
        limit: usage?.limit ?? null,
        items,
      })
    }
    return {
      workspace: String(config.workspacePath ?? ''),
      backfill: { done: backfillState.done, added: backfillState.added, reason: backfillState.reason },
      accounts,
    }
  }

  function collectState() {
    let logTail = ''
    try {
      logTail = readFileSync(LOG_FILE, 'utf8').split('\n').filter((l) => l !== '').slice(-40).join('\n')
    } catch {
      logTail = ''
    }
    const list = []
    for (const [uin, record] of sessions) {
      list.push({ uin, sessionId: record.sessionId, generation: record.generation ?? 1 })
    }
    return {
      ok: true,
      version: 1,
      dataDir: DATA_DIR,
      configFile: CONFIG_FILE,
      config: pickPersistable(config),
      // 调参表一起发下去：面板按表渲染，以后加字段只改 settings-schema.mjs 一处
      schema: { bot: BOT_GROUPS },
      runtime: {
        forwarding: runtime.forwarding,
        connected: linkState === STATE.OPEN,
        linkState: String(linkState ?? ''),
        memes: countMemes(),
        sessions: list,
        // 会话履历 + 当前绑定：面板上的「切回历史会话」靠它画下拉框
        history: historyForPanel(),
      },
      logTail,
    }
  }

  function saveFromPanel(body) {
    if (body === null || typeof body !== 'object') return { ok: false, error: '请求体不是一个对象' }
    const candidate = { ...pickPersistable(config), ...body }
    const parsed = parseConfig(candidate)
    if (!writeJsonFile(CONFIG_FILE, pickPersistable(parsed.config))) {
      return { ok: false, error: `写不进配置文件：${CONFIG_FILE}` }
    }
    Object.assign(config, parsed.config)
    writeLog('INFO', '设置页保存了配置（已落盘）')
    return {
      ok: true,
      config: pickPersistable(parsed.config),
      problems: parsed.problems,
      note: '已保存。连接相关的四项（baseUrl / accessToken / allowUsers / selfId）要点「重新连接」才生效；其余参数即时生效。',
    }
  }

  /**
   * 设置页 / 调参面板的 HTTP 路由。
   *
   * 2026-10-28 改：原来是在 apply 里 `ctx.get('webServer')` 直接取 —— 那个时刻宿主
   * 往往还没挂上 webServer，于是每次启动都打一行「设置页 API 未注册」，插件页里
   * 那张配置表单就是空的（所以他只能去开 PowerShell 窗口调参）。
   * 现在改成 defer 注入：服务什么时候起来，什么时候挂路由；插件卸载时注销。
   */
  /**
   * 点号路径读写：调参表里有 `moodRates.missing` 这种两层键（数据是嵌套对象，
   * 直接 `next["moodRates.missing"]` 会写成一个平铺的怪键，alive 根本读不到）。
   */
  function getByPath(obj, dotted) {
    let cur = obj
    for (const part of String(dotted).split('.')) {
      if (cur === null || typeof cur !== 'object') return undefined
      cur = cur[part]
    }
    return cur
  }

  function setByPath(obj, dotted, value) {
    const parts = String(dotted).split('.')
    let cur = obj
    for (let i = 0; i < parts.length - 1; i += 1) {
      const key = parts[i]
      if (cur[key] === null || typeof cur[key] !== 'object' || Array.isArray(cur[key])) cur[key] = {}
      cur = cur[key]
    }
    cur[parts[parts.length - 1]] = value
    return obj
  }

  /** 两张「path → 字段定义」表：界面传回来的键必须在这两张表里才写。 */
  const BOT_BY_PATH = new Map(BOT_GROUPS.flatMap((g) => g.fields.map((f) => [f.path, f])))
  const ALIVE_BY_PATH = new Map(ALIVE_GROUPS.flatMap((g) => g.fields.map((f) => [f.path, f])))

  /**
   * 把界面送回来的值按字段类型洗干净。
   *
   * 数组字段（allowUsers / greetingWindows / quietHours / deepNightHours）在界面上是
   * 逗号分隔的一行字，写回 json 必须是数组 —— 跟 PowerShell 那张表一个规矩。
   * 数字按表里的 min/max/step/decimals 夹紧并取整，免得面板上敲个 1e9 把阈值干废。
   */
  function coerceField(field, value, current) {
    if (Array.isArray(current) && !Array.isArray(value)) {
      return String(value ?? '')
        .split(/[,，;；\s]+/)
        .map((s) => s.trim())
        .filter((s) => s !== '')
    }
    // range（滑条）跟 number 一样存数字 —— 漏了这条会把 2.5 写成字符串 "2.5"
    if (field.type === 'number' || field.type === 'range') {
      const n = Number(value)
      if (!Number.isFinite(n)) return current ?? 0
      const min = Number.isFinite(field.min) ? field.min : -Infinity
      const max = Number.isFinite(field.max) ? field.max : Infinity
      const step = Number.isFinite(field.step) && field.step > 0 ? field.step : 0
      let v = Math.min(max, Math.max(min, n))
      if (step > 0) v = Math.round(v / step) * step
      const dec = Number.isInteger(field.decimals) ? field.decimals : 0
      return Number(dec > 0 ? v.toFixed(dec) : Math.round(v))
    }
    if (field.type === 'bool') return value === true || value === 'true' || value === 'on' || value === 1
    return String(value ?? '')
  }

  /** 面板读：两份配置的现值 + 各自的文件路径（面板上会显示，方便对账）。 */
  function readPanelConfigs() {
    const bot = readJsonFile(CONFIG_FILE)
    const alive = readJsonFile(ALIVE_CONFIG_FILE)
    return {
      ok: true,
      bot: bot !== null && typeof bot === 'object' ? bot : pickPersistable(config),
      alive: alive !== null && typeof alive === 'object' ? alive : null,
      files: { bot: CONFIG_FILE, alive: ALIVE_CONFIG_FILE },
      // 调参表一起发下去：界面上那 71 个字段由数据生成，客户端不再抄一遍
      schema: { bot: BOT_GROUPS, alive: ALIVE_GROUPS },
      status: readAliveStatus(),
      note: alive === null ? `读不到 ${ALIVE_CONFIG_FILE} —— 活人感那页先禁用` : '',
    }
  }

  /** alive 插件的目录（跟本插件同一个 release 目录下的兄弟）。 */
  /* 用 function 声明而不是 const 箭头：下面「插件关着」那条早退分支也要挂路由，
     而早退发生在这一行之前 —— 箭头函数在那一刻还在 TDZ 里。 */
  function alivePluginDir() {
    return join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'dsh-alive')
  }

  /**
   * alive 的代码级开关：涩涩那两行常量写在 lib/mood.mjs 顶上，不读它分不清
   * 「代码里没开」「面板没勾」「真开着」三种状态 —— 老 PowerShell 窗口也是这么读的。
   */
  function readMoodSwitches() {
    const out = { lustEnabled: false, lustSliderEnabled: false }
    try {
      const src = readFileSync(join(alivePluginDir(), 'lib', 'mood.mjs'), 'utf8')
      out.lustEnabled = /export\s+const\s+LUST_ENABLED\s*=\s*true/.test(src)
      out.lustSliderEnabled = /export\s+const\s+LUST_SLIDER_ENABLED\s*=\s*true/.test(src)
    } catch { /* 读不到就当没开 */ }
    return out
  }

  /**
   * 只读状态：alive 那份 state.json 里的情绪、额度、静音 —— 原来 PowerShell 窗口
   * 上会显示的那一堆。**只读**，面板不写它（那个文件是 alive 自己的运行时状态）。
   *
   * 2026-10-29 补全：老窗口里还有「今天封顶 / 挂着的念头 / 你上次说话 / 作废几条 /
   * 主情绪 / 额度上限 / 现在为什么不会发」这些行，网页那半边一直没有 —— 这次全搬过来。
   * 「为什么不会发」不在这里算，读 alive 每跳写进 state.runtime.blocked 的那一份：
   * 闸门只归它自己管，宿主抄一遍迟早走岔。
   */
  function readAliveStatus() {
    const state = readJsonFile(join(DATA_DIR, 'alive-state.json'))
    const aliveCfg = readJsonFile(ALIVE_CONFIG_FILE)
    const cfg = aliveCfg !== null && typeof aliveCfg === 'object' ? aliveCfg : {}
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
    const str = (v) => (typeof v === 'string' ? v : '')
    const maxPerDay = Number.isFinite(Number(cfg.maxPerDay)) ? Number(cfg.maxPerDay) : 4
    const maxPerHour = Number.isFinite(Number(cfg.maxPerHour)) ? Number(cfg.maxPerHour) : 1
    const muteEnabled = cfg.muteEnabled !== false
    const switches = readMoodSwitches()
    const files = {
      state: join(DATA_DIR, 'alive-state.json'),
      config: ALIVE_CONFIG_FILE,
      log: join(DATA_DIR, 'logs', 'alive.log'),
      control: join(DATA_DIR, 'alive-control.json'),
    }
    if (state === null || typeof state !== 'object') {
      return {
        ok: false,
        missing: true,
        files,
        limits: { maxPerDay, maxPerHour },
        muteEnabled,
        blocked: ['状态文件不存在，说明插件还没启动过'],
        blockedAt: '',
        note: `读不到 ${files.state}`,
      }
    }

    const mood = state.mood !== null && typeof state.mood === 'object' ? state.mood : {}
    const control = state.control !== null && typeof state.control === 'object' ? state.control : {}
    const quota = state.quota !== null && typeof state.quota === 'object' ? state.quota : {}
    const stats = state.stats !== null && typeof state.stats === 'object' ? state.stats : {}
    const focus = state.focus !== null && typeof state.focus === 'object' ? state.focus : {}
    const runtime = state.runtime !== null && typeof state.runtime === 'object' ? state.runtime : {}
    const now = Date.now()
    const timeOf = (iso) => {
      if (typeof iso !== 'string' || iso === '') return null
      const t = new Date(iso).getTime()
      return Number.isFinite(t) ? t : null
    }
    const mutedUntilAt = timeOf(control.mutedUntil)
    const stopAt = timeOf(control.dayQuotaSuspendedUntil)
    const dayCount = num(quota.dayCount)
    const hourCount = num(quota.hourCount)
    const openLoops = (Array.isArray(state.loops) ? state.loops : [])
      .filter((l) => l !== null && typeof l === 'object' && l.status === 'open')
      .map((l) => ({ what: str(l.what), kind: str(l.kind), at: str(l.expectedBackAt) }))
    const blocked = Array.isArray(runtime.blocked)
      ? runtime.blocked.filter((x) => typeof x === 'string')
      : []

    return {
      ok: true,
      missing: false,
      files,
      updatedAt: str(state.updatedAt),
      blockedAt: str(runtime.at),
      limits: { maxPerDay, maxPerHour },
      muteEnabled,
      control: {
        enabled: control.enabled !== false,
        hardOff: control.hardOff === true,
        lastWasStop: control.lastWasStop === true,
        mutedUntil: str(control.mutedUntil),
        muteReason: str(control.muteReason),
        dayQuotaSuspendedUntil: str(control.dayQuotaSuspendedUntil),
        muted: mutedUntilAt !== null && mutedUntilAt > now,
        stopToday: stopAt !== null && stopAt > now,
      },
      quota: {
        hourCount,
        dayCount,
        hourLeft: Math.max(0, maxPerHour - hourCount),
        dayLeft: Math.max(0, maxPerDay - dayCount),
        consecutiveIgnored: num(quota.consecutiveIgnored),
        consecutiveReplied: num(quota.consecutiveReplied),
        lastProactiveAt: str(quota.lastProactiveAt),
      },
      mood: {
        missing: num(mood.missing),
        jealousy: num(mood.jealousy),
        warmth: num(mood.warmth),
        worry: num(mood.worry),
        boredom: num(mood.boredom),
        lust: num(mood.lust),
        annoyance: num(mood.annoyanceDebt),
        // 恼火是"欠债点数"不是百分比：60 点满，够 45 就全线闭嘴（G9）
        annoyanceMax: 60,
        annoyanceSilenceAt: 45,
        lustCodeEnabled: switches.lustEnabled,
        lustSliderEnabled: switches.lustSliderEnabled,
        lustModeEnabled: cfg.lustModeEnabled === true,
        // 真开着的条件跟插件里一致：代码开关 + 面板开关
        lustOn: switches.lustEnabled && cfg.lustModeEnabled === true,
      },
      stats: {
        totalDelivered: num(stats.totalDelivered),
        totalReplied: num(stats.totalReplied),
        abandoned: num(stats.abandoned),
      },
      focus: {
        lastHumanAt: str(focus.lastHumanAt),
        lastQqAt: str(focus.lastQqAt),
        lastTickAt: str(focus.lastTickAt),
      },
      openLoops,
      blocked,
    }
  }

  /** 面板写：只认表里有的键，其余原样保留（别把用户手写的键抹掉）。 */
  function savePanelConfigs(body) {
    const saved = []
    const skipped = []
    const src = body !== null && typeof body === 'object' ? body : {}
    const touched = []

    const applyTo = (file, table, incoming, label, required) => {
      if (incoming === null || typeof incoming !== 'object') return true
      const current = readJsonFile(file)
      const hasFile = current !== null && typeof current === 'object'
      if (!hasFile && required) {
        skipped.push(`${label}：配置文件读不到，整页跳过`)
        return false
      }
      const next = { ...(hasFile ? current : {}) }
      for (const [k, v] of Object.entries(incoming)) {
        const field = table.get(k)
        if (field === undefined) {
          skipped.push(`${label}.${k}（不在调参表里）`)
          continue
        }
        setByPath(next, field.path, coerceField(field, v, getByPath(next, field.path)))
        saved.push(`${label}.${field.path}`)
      }
      if (!writeJsonFile(file, next)) {
        skipped.push(`${label}：写盘失败`)
        return false
      }
      touched.push(required ? 'alive-config.json' : 'config.json')
      return true
    }

    const okBot = applyTo(CONFIG_FILE, BOT_BY_PATH, src.bot, 'bot', false)
    const okAlive = applyTo(ALIVE_CONFIG_FILE, ALIVE_BY_PATH, src.alive, 'alive', true)
    const ok = okBot && okAlive
    if (saved.length > 0) {
      writeLog('INFO', `调参面板保存了 ${saved.length} 项 → ${touched.join(' + ') || '（没落盘）'}`)
    }
    return {
      ok,
      saved,
      skipped,
      note: ok
        ? '已写入。能热应用的参数立刻生效；连接四项（baseUrl / accessToken / allowUsers / selfId）和 enabled 要重载插件。'
        : '有一部分没写成，看 skipped。',
    }
  }

  /* ── 面板上的那几个按钮（2026-10-29 从老 PowerShell 窗口搬过来）────────────

     老窗口那几个按钮是这么干的：不能直接改插件的内存，就往 alive 的「信箱」
     （alive-control.json）里写一条命令，插件扫到没见过的 id 就执行，执行完把 cmd 清空、
     写 doneAt 回执，窗口轮询到 cmd 空 = 办完了。
     这里照抄同一套 —— 不新开通道，也不碰 alive 的运行时状态文件。 */

  /** alive 真正在用的数据目录（配置里能改，所以别假定跟本插件一样）。 */
  function aliveDataDir() {
    const cfg = readJsonFile(ALIVE_CONFIG_FILE)
    if (cfg !== null && typeof cfg === 'object' && typeof cfg.dataDir === 'string' && cfg.dataDir.trim() !== '') {
      return cfg.dataDir.trim()
    }
    return DATA_DIR
  }

  /** 写一条命令进信箱，等插件回执（最多 ~5 秒，跟老窗口一样）。 */
  async function sendAliveCommand(cmd) {
    // 白名单写在这里而不是外面那个 const：那个 const 在「插件关着」早退之后才初始化，
    // 面板在关着的状态下点按钮会直接撞 TDZ。
    if (!new Set(['unmute', 'reset-quota']).has(cmd)) return { ok: false, error: `不认识的命令：${cmd}` }
    const controlPath = join(aliveDataDir(), 'alive-control.json')
    const id = randomUUID()
    try {
      writeFileSync(controlPath, `${JSON.stringify({
        cmd,
        id,
        requestedAt: new Date().toISOString(),
      }, null, 2)}\n`, 'utf8')
    } catch (err) {
      return { ok: false, error: `写信箱失败：${err instanceof Error ? err.message : String(err)}` }
    }
    for (let i = 0; i < 13; i += 1) {
      await sleep(400)
      const cur = readJsonFile(controlPath)
      if (cur !== null && typeof cur === 'object' && cur.id === id && (cur.cmd === '' || cur.cmd === undefined)) {
        writeLog('INFO', `设置页发了命令 ${cmd}（插件已回执）`)
        return {
          ok: true,
          note: cmd === 'unmute'
            ? '已解除静音，当天封顶也一起撤了'
            : '今日 / 本小时额度清零了，冷却也清了',
        }
      }
    }
    writeLog('WARN', `设置页发了命令 ${cmd} 但没等到回执（插件可能没在跑 / 还是旧代码）`)
    return {
      ok: false,
      error: '没等到插件回执：DSH 里那个活人感插件可能没在跑（或者还是旧代码）',
    }
  }

  /** 面板点「打开状态文件」：给宿主进程拉起记事本，路径只认白名单。 */
  function openAliveFile(which) {
    const dir = aliveDataDir()
    const table = {
      state: join(dir, 'alive-state.json'),
      mood: join(dir, 'alive-mood.json'),
      config: ALIVE_CONFIG_FILE,
      log: join(dir, 'logs', 'alive.log'),
    }
    const target = table[String(which ?? '')]
    if (target === undefined) return { ok: false, error: `不认识的文件：${which}` }
    try {
      const child = spawn('notepad.exe', [target], { detached: true, stdio: 'ignore', windowsHide: false })
      child.unref()
      return { ok: true, note: `已打开 ${target}` }
    } catch (err) {
      return { ok: false, error: `打不开 ${target}：${err instanceof Error ? err.message : String(err)}` }
    }
  }

  /** 设置页 API（同 function 声明的原因，见 alivePluginDir 上面那行注释）。 */
  function installRoutes(webServer) {
    const maybeOff = webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: async (req, res) => {
        const route = (req.url ?? '').split('?')[0].slice(API_PREFIX.length) || '/'
        try {
          if (route === '/state' && req.method === 'GET') {
            /* 模型目录 / 目标 / 档位候选一起发给面板（2026-12-09）：
               面板上的「主用模型」「思考程度」两个下拉靠它画。
               目录读不到就发空数组，面板会退回手填。 */
            const catalog = await readModelCatalog(true)
            const dm = ctx.get('agentDefaultModel')
            const sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null
            const refs = [config.botModel, ...(Array.isArray(config.botModelFallbacks) ? config.botModelFallbacks : [])]
              .filter((s) => typeof s === 'string' && s !== '')
            const target = pickTarget({ modelRefs: refs, effort: config.botReasoningEffort, catalog, defaultSelection: sel })
            sendJson(res, 200, {
              ...collectState(),
              catalog,
              model: {
                locked: config.botModelLock,
                target,
                efforts: collectEfforts(catalog),
                // 这一局现在实际挂着的（面板上对账用）
                current: (() => {
                  const first = [...sessions.values()][0] ?? null
                  if (first === null) return null
                  const agent = typeof ctx.get('agents')?.get === 'function' ? ctx.get('agents').get(first.sessionId) : null
                  return agent === null || agent === undefined ? null : sessionSelection(agent)
                })(),
              },
            })
            return
          }
          if (route === '/save' && req.method === 'POST') {
            const outcome = saveFromPanel(await readBody(req))
            sendJson(res, outcome.ok ? 200 : 400, outcome)
            return
          }
          if (route === '/panel' && req.method === 'GET') {
            sendJson(res, 200, readPanelConfigs())
            return
          }
          if (route === '/panel' && req.method === 'POST') {
            const outcome = savePanelConfigs(await readBody(req))
            sendJson(res, outcome.ok ? 200 : 400, outcome)
            return
          }
          if (route === '/accounts' && req.method === 'GET') {
            sendJson(res, 200, await listAccounts())
            return
          }
          if (route === '/reconnect' && req.method === 'POST') {
            if (client === null) {
              sendJson(res, 200, { ok: false, error: '插件现在是关着的（enabled=false）—— 先把「启用插件」勾上保存，再连' })
              return
            }
            try {
              client.close()
            } catch {
              // 没连上时 close 也可能抛，忽略
            }
            client.connect()
            writeLog('INFO', '设置页触发了重新连接')
            sendJson(res, 200, { ok: true, note: '已重新连接 OneBot' })
            return
          }
          /* 会话履历 / 切回历史会话（2026-11-07）
             GET  /sessions → 列出这个号用过的每一局（懒回填一次）
             POST /switch-session { uin, sessionId } → 切回其中某一局 */
          if (route === '/sessions' && req.method === 'GET') {
            await backfillHistory()
            sendJson(res, 200, { ok: true, ...historyForPanel() })
            return
          }
          if (route === '/switch-session' && req.method === 'POST') {
            const body = await readBody(req)
            const uin = String(body?.uin ?? '')
            const sessionId = String(body?.sessionId ?? '')
            if (uin === '' || sessionId === '') {
              sendJson(res, 400, { ok: false, error: '缺 uin 或 sessionId' })
              return
            }
            const outcome = await switchSession(uin, sessionId)
            sendJson(res, outcome.ok ? 200 : 400, outcome)
            return
          }
          if (route === '/reset-session' && req.method === 'POST') {
            // 2026-11-07：清之前先给每一局记一笔履历。
            // 这个接口以前只有 `sessions.clear()` —— 点一下「开新一局」，
            // 旧会话就从插件这边彻底消失了（文件还在，但没有任何地方记得它），
            // 想切回去只能凭记忆敲 id。现在记下来，面板的下拉框就能列。
            for (const [uin, record] of sessions) {
              const usage = contextUsage(record)
              recordSessionEnd(uin, record, 'manual', usage?.percent ?? null)
            }
            sessions.clear()
            // 有意清空 —— 必须 force，否则「内存空、磁盘有」的保护会把盘上的旧映射留下，
            // 点完按钮再重启一次就又回到旧局了（2026-12-09 查这个功能时发现的）
            saveMap(true)
            writeLog('INFO', '设置页清空了会话映射（旧局已记进会话履历）')
            sendJson(res, 200, { ok: true, note: '会话映射已清空，下一条消息会开新的一局；旧的那几局在「切回历史会话」里还能找到' })
            return
          }
          /* 活人感那几个按钮：跟老 PowerShell 窗口一套命令信箱 */
          if (route === '/alive-command' && req.method === 'POST') {
            const body = await readBody(req)
            const outcome = await sendAliveCommand(String(body?.cmd ?? ''))
            sendJson(res, outcome.ok ? 200 : 400, outcome)
            return
          }
          if (route === '/open-file' && req.method === 'POST') {
            const body = await readBody(req)
            const outcome = openAliveFile(body?.file)
            sendJson(res, outcome.ok ? 200 : 400, outcome)
            return
          }
          /* 宿主守护：面板上的「立即重启整机 / 取消重启」（2026-11-03）
             命令走 Windows 自己的 shutdown.exe —— 不自造重启逻辑，
             这样 /a 能撤销、系统日志里也留得到记录。 */
          if (route === '/hostguard' && req.method === 'POST') {
            const body = await readBody(req)
            const act = String(body?.action ?? '')
            const shutExe = 'C:\\Windows\\System32\\shutdown.exe'
            if (act === 'cancel') {
              try {
                const child = spawn(shutExe, ['/a'], { windowsHide: true, stdio: 'ignore' })
                child.on('error', () => {})
              } catch { /* 没排着也在撤销，Windows 自己会忽略 */ }
              writeLog('INFO', '设置页撤销了关机')
              sendJson(res, 200, { ok: true, note: '已撤销（如果本来就没事排着，Windows 会忽略）' })
              return
            }
            if (act !== 'restart') {
              sendJson(res, 400, { ok: false, error: `不认识的 action：${act}` })
              return
            }
            const delay = Math.max(0, Math.min(3600, Number(config.hostGuardRestartDelaySec) || 60))
            try {
              const child = spawn(shutExe, ['/r', '/t', String(delay), '/f', '/c', 'DSH 面板手动重启'], {
                windowsHide: true,
                stdio: 'ignore',
              })
              child.on('error', (err) => writeLog('WARN', `下重启指令失败：${err.message}`))
            } catch (err) {
              sendJson(res, 500, { ok: false, error: `下重启指令失败：${err instanceof Error ? err.message : String(err)}` })
              return
            }
            writeLog('WARN', `设置页要重启整机（${delay} 秒后）`)
            sendJson(res, 200, {
              ok: true,
              note: `${delay} 秒后重启整机。这期间点「取消重启」还能拦下来。`,
            })
            return
          }
          sendJson(res, 404, { ok: false, error: `未知接口 ${route}` })
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      },
    })
    return typeof maybeOff === 'function' ? maybeOff : null
  }

  /* 设置页路由已经在前面（早退之前）挂好了，这里不再重复注册 —— 重复会撞
     「duplicate prefix route」，而且会让关着插件的那两条早退分支没有面板。 */

  /* ── 定时任务：放到这里启动 ──────────────────────────────────
     必须在这之后 —— diaryTimer / pollTimer 是 let，声明在下面那些
     函数附近。放前面会撞 TDZ（临时性死区），2026-10-27 就是这么炸的：
     ReferenceError: Cannot access 'diaryTimer' before initialization。 */

  /* ── 自更新 + SnowLuma 随宿主启停（2026-10-28）─────────────────────
     自更新：启动先装上次下载好、校验过的包（本次仍跑旧代码，再启动才生效），
     然后异步去 GitHub 看一眼有没有新 tag。只认发版 tag，不跟 main 提交。
     SnowLuma：宿主起来时如果 3001 没人监听，就把协议端拉起来（静默）；
     卸载时**只杀我们自己起的那个**，你手动开着的不动。
     全程 try/catch —— 这两件事坏了都不该连累聊天。 */

  const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const aliveRoot = join(dirname(pluginRoot), 'dsh-alive')

  if (process.env.DSH_NO_AUTOUPDATE !== '1') {
    try {
      const updater = createUpdater({
        repo: 'phfb/dsh-qq-bot',
        localVersion: readLocalVersion(join(pluginRoot, 'package.json')),
        dataDir: DATA_DIR,
        mounts: [
          /**
           * 只覆盖「给用户真正跑的东西」：lib + 清单 + 说明 + 发行带的 tools。
           * test/ 是开发自用（本机新加了两份防回归测试，上游包里没有），
           * .gitignore / .sentry-native 这类也不该跟着上游走。
           * 2026-10-28：以前是整目录覆盖，等于把本机手改过的同名文件无声盖掉。
           */
          { from: 'dsh-qq-bot', to: pluginRoot, only: ['lib', 'package.json', 'cordis.patch.yml', 'README.md', 'LICENSE', 'tools'] },
          { from: 'dsh-alive', to: aliveRoot, only: ['lib', 'package.json', 'README.md', 'LICENSE', 'tools'] },
        ],
        log: (m) => writeLog('INFO', '更新：' + m),
        warn: (m) => writeLog('WARN', '更新：' + m),
      })
      const installed = updater.applyPending()
      if (installed !== null) writeLog('INFO', `更新：已装上 ${installed.tag}，再启动一次就是新代码`)
      const timer = setTimeout(() => {
        Promise.resolve(updater.checkAndStage()).catch(() => {})
      }, 8000)
      if (typeof timer.unref === 'function') timer.unref()
    } catch (err) {
      writeLog('WARN', `更新：初始化失败（不影响使用）：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /* ── SnowLuma 随宿主启停 ─────────────────────────────────────────── */
  /** 我们自己拉起来的协议端进程；不是你手动开的那个。 */
  let snowLumaChild = null

  /** 从 baseUrl 里抠出 host/port，判断协议端在不在。 */
  const oneBotTarget = () => {
    try {
      const u = new URL(config.baseUrl)
      return { host: u.hostname || '127.0.0.1', port: Number(u.port) || 3001 }
    } catch {
      return { host: '127.0.0.1', port: 3001 }
    }
  }

  /** 端口有没有人听（300ms 内连上就算在）。 */
  const portOpen = (host, port) => new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (ok) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(400)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })

  /** SnowLuma 目录：默认跟数据目录同级（`<数据目录>` → 同级的 `SnowLuma/`）。 */
  const snowLumaDir = () => {
    const fromConfig = typeof config.snowLumaDir === 'string' ? config.snowLumaDir.trim() : ''
    if (fromConfig !== '') return fromConfig
    return join(dirname(DATA_DIR), 'SnowLuma')
  }

  const stopSnowLuma = () => {
    if (snowLumaChild === null) return
    const pid = snowLumaChild.pid
    snowLumaChild = null
    try {
      // node.exe 会再拉起子进程，kill 单个 pid 留幽灵 —— 整棵树带走
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      writeLog('INFO', `SnowLuma：随宿主退出，已关闭（pid ${pid}）`)
    } catch (err) {
      writeLog('WARN', `SnowLuma：关闭失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const startSnowLuma = async () => {
    if (config.enabled === false || config.snowLumaAutoStart === false) return
    const { host, port } = oneBotTarget()
    if (await portOpen(host, port)) {
      writeLog('INFO', `SnowLuma：${host}:${port} 已经有人监听，不重复拉起`)
      return
    }
    const dir = snowLumaDir()
    const exe = join(dir, 'node.exe')
    const script = join(dir, 'index.mjs')
    if (!existsSync(exe) || !existsSync(script)) {
      writeLog('WARN', `SnowLuma：找不到 ${exe} 或 ${script}，这次不拉（要改路径就设 snowLumaDir）`)
      return
    }
    try {
      const child = spawn(exe, [script], {
        cwd: dir,
        windowsHide: true,
        stdio: 'ignore',
        detached: false,
      })
      snowLumaChild = child
      child.once('exit', (code) => {
        if (snowLumaChild === child) snowLumaChild = null
        writeLog('INFO', `SnowLuma：进程退出了（code ${code}）`)
      })
      child.once('error', (err) => {
        if (snowLumaChild === child) snowLumaChild = null
        writeLog('WARN', `SnowLuma：拉不起来：${err instanceof Error ? err.message : String(err)}`)
      })
      writeLog('INFO', `SnowLuma：宿主启动时拉起（pid ${child.pid}，${dir}）`)
    } catch (err) {
      writeLog('WARN', `SnowLuma：拉起失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 等自身的 ws 客户端先试一次；连不上再拉协议端（拉起来之后它会自己重连）
  setTimeout(() => {
    void startSnowLuma().catch(() => {})
  }, 3000).unref?.()

    startDiaryTimer()
  startPollTimer()
  startWatchdog()
  startNodeSwitchTimer()

  /* ── hostguard 保活（2026-11-03）────────────────────────────────────
     宿主守护 hostguard.ps1 负责 QQ → SnowLuma → DSH 的按序拉起和定时重启。
     但它自己只是个普通 powershell 进程：被谁顺手杀掉、或者宿主重启时被一起
     带走，就再没人知道了 —— 今天 15:49 起来的那个（pid 11608）就是这么没的，
     日志里连一行退出原因都没留。

     所以倒过来加一环：它盯三个程序，这里盯它。
     判断只看心跳：hostguard 每轮把 pid + 时间戳写进 hostguard-state.json，
     超过 3 个检查周期没更新就当它死了，拉一个新的。

     启动必须 detached + unref —— 新进程要脱离当前进程树，否则宿主一重启
     就被一起带走了，那这个保活等于白写。 */

  /** hostguard 目录：配置优先，留空就是数据目录的同级。 */
  const hostGuardDir = config.hostGuardDir !== '' ? config.hostGuardDir : join(DATA_DIR, '..', 'hostguard')
  const hostGuardStateFile = join(hostGuardDir, 'hostguard-state.json')
  let hostGuardTimer = null

  /** 心跳距今多少毫秒；状态文件不在或没心跳返回 Infinity。 */
  function hostGuardBeatAgeMs() {
    const raw = readJsonFile(hostGuardStateFile)
    if (raw === null || typeof raw !== 'object') return Number.POSITIVE_INFINITY
    const beat = Number(raw.heartbeat) || 0
    if (beat <= 0) return Number.POSITIVE_INFINITY
    return Date.now() - beat * 1000
  }

  /** 上一轮已经为哪个 pid 报过「进程还在」，免得每 90 秒刷一条同样的 WARN。 */
  let hostGuardAliveWarnedPid = 0

  /**
   * 状态文件里记的那个 hostguard 进程还在不在 —— **只探进程，不看心跳**。
   *
   * 加这一层是因为心跳文件会骗人：写它的进程可能好好的，只是某个字写歪了
   * （2026-11-05 就是状态文件带了 BOM，这边读成 null）。只看心跳的话，
   * 这种时候会一直判「它死了」，然后不停地拉起新的 —— 而新的每个都会在启动时
   * 看见老进程还活着，被自己的单实例锁挡回去立刻退出。结果是每 90 秒空转一次，
   * 拉起记录刷了 1237 条，真正的问题被埋在最底下。
   *
   * @returns {number} 进程号（活着）
   *          `0`  = pid 记着，但进程已经不在了（可以放心拉起）
   *          `-1` = 状态文件读不到 / 里面没有 pid，没法判断
   */
  function hostGuardLivePid() {
    const raw = readJsonFile(hostGuardStateFile)
    if (raw === null || typeof raw !== 'object') return -1
    const pid = Number(raw.pid) || 0
    if (pid <= 0) return -1
    try {
      // signal 0 只做存在性探测，不会真的给那个进程发信号
      process.kill(pid, 0)
      return pid
    } catch {
      return 0
    }
  }

  function spawnHostGuard(reason) {
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', join(hostGuardDir, 'hostguard.ps1')],
        { detached: true, stdio: 'ignore', windowsHide: true },
      )
      child.unref()
      writeLog('INFO', `宿主守护：${reason}，已经拉起来（pid=${child.pid ?? '?'}）`)
      return true
    } catch (err) {
      writeLog('WARN', `宿主守护：拉不起来 —— ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }

  function startHostGuardTimer() {
    if (hostGuardTimer !== null) return
    // 3 个检查周期没心跳才算死；最低 60 秒，免得检查间隔调得很小的时候误判
    const pokeMs = Math.max(60_000, (Number(config.hostGuardIntervalSec) || 30) * 3000)
    hostGuardTimer = setInterval(() => {
      try {
        if (config.hostGuardEnabled !== true) return
        const age = hostGuardBeatAgeMs()
        if (age < pokeMs) {
          hostGuardAliveWarnedPid = 0
          return
        }

        /* 心跳旧了，但先看进程还在不在 —— 心跳文件会骗人，进程不会。
           进程还活着就只是「心跳没写进去」，拉起新的纯属空转（新进程会被
           单实例锁挡回来），所以这里只报警、不动手。 */
        const livePid = hostGuardLivePid()
        if (livePid > 0) {
          if (hostGuardAliveWarnedPid !== livePid) {
            hostGuardAliveWarnedPid = livePid
            writeLog(
              'WARN',
              `宿主守护心跳 ${
                Number.isFinite(age) ? `${Math.round(age / 1000)} 秒没更新` : '读不到（状态文件可能是坏的）'
              }，但进程 ${livePid} 还在 —— 不重复拉起（心跳写盘那条路有问题）`,
            )
          }
          return
        }
        hostGuardAliveWarnedPid = 0

        spawnHostGuard(
          Number.isFinite(age) ? `心跳 ${Math.round(age / 1000)} 秒没更新` : '状态文件里没有心跳',
        )
      } catch (err) {
        writeLog('WARN', `宿主守护保活出错：${err instanceof Error ? err.message : String(err)}`)
      }
    }, pokeMs)
    if (typeof hostGuardTimer.unref === 'function') hostGuardTimer.unref()
    writeLog('INFO', `宿主守护保活：已启动（${Math.round(pokeMs / 1000)} 秒看一次心跳）`)
  }

  startHostGuardTimer()

  /* ── 清理：插件卸载 / 重载时全部拆掉 ── */
  ctx.effect(() => () => {
    try {
      clearInterval(heartbeat)
      stopDiaryTimer()
      stopPollTimer()
      stopWatchdog()
      stopNodeSwitchTimer()
      if (hostGuardTimer !== null) {
        clearInterval(hostGuardTimer)
        hostGuardTimer = null
      }
      offNodeSwitchTurns?.()
      offSession?.()
      offLocalCommands?.()
      offSessionTicks?.()
      if (typeof offRoute === 'function') {
        try { offRoute() } catch { /* 宿主可能已经自己清掉了 */ }
        offRoute = null
      }
      if (client !== null) client.close()
      if (config.snowLumaStopOnExit !== false) stopSnowLuma()
      for (const [, record] of sessions) {
        // 只 dispose 自己创建的 handle，别动宿主自己管理的会话
        if (record.handle && typeof record.handle.dispose === 'function') {
          Promise.resolve(record.handle.dispose()).catch(() => {})
        }
      }
      saveMap()
      writeLog('INFO', '插件已卸载，连接与定时器已清理')
    } catch (err) {
      writeLog('WARN', `卸载清理出错：${err instanceof Error ? err.message : String(err)}`)
    }
  }, 'dsh-qq-bot: cleanup')
}

export default { name, apply }
