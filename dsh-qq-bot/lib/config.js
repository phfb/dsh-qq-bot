/**
 * dsh-qq-bot 的配置解析。
 *
 * profile 里没有 @deepseek-ai/schemastery，所以这里手写默认值 + 校验，
 * 保证任何 DSH 版本、任何配置残缺的情况下插件都能安全启动。
 *
 * 设计原则：配置错了只 warn，绝不 throw —— 一个聊天插件不该让宿主起不来。
 */

import { normalizeEffort, normalizeModelRefs } from './bot-model.mjs'

/** 所有默认值集中在这里，README 里的表格与这份对象一一对应。 */
export const DEFAULTS = Object.freeze({
  /** OneBot v11 WebSocket 地址（SnowLuma 的 wsServers）。 */
  baseUrl: 'ws://127.0.0.1:3001/',
  /** SnowLuma 的 accessToken；Node 内置 WebSocket 只能走 query，插件会自动拼。 */
  accessToken: '',
  /** 只服务这些 QQ 号。空数组 = 谁都不服务（安全默认）。 */
  allowUsers: [],
  /** bot 自己的 QQ 号，用来过滤自己发的消息。 */
  selfId: '',

  /**
   * 跟着宿主一起启停 SnowLuma（2026-10-30 补成真键）。
   *
   * 原来 `startSnowLuma()` 里已经写了 `config.snowLumaAutoStart === false` 的
   * 判断，可 config.js **从来没解析过这个键** —— parseConfig 是照着已知字段
   * 重建对象的，未知键直接丢。于是写进 config.json 也没人读，
   * `=== false` 永远不成立，等于根本没有这个开关。
   *
   * 现在它是真键：false = DSH 启动时不拉协议端（没拉起过，退出时也就不会关它）。
   */
  snowLumaAutoStart: true,
  /**
   * SnowLuma 目录。空串 = 数据目录的同级 `SnowLuma/`（和以前一样）。
   * 同样是 2026-10-30 补的：`snowLumaDir()` 一直在读这个键，可它以前也不存在。
   */
  snowLumaDir: '',

  /** 总开关。false = 不连接、不转发。 */
  enabled: true,
  /** true = 走到发送那一步只打日志，不真发。 */
  dryRun: false,

  /** QQ 会话专用的 DSH 会话 id 前缀。 */
  sessionIdPrefix: 'qq-',
  /** QQ 会话的工作目录（尽量和干活的工作区隔离开）。空串 = 用 DSH 默认。 */
  workspacePath: '',

  /** 限流：windowMs 内最多 max 条，超了丢弃并回一句。 */
  rateLimit: Object.freeze({ windowMs: 60_000, max: 30 }),
  /** 排队上限：上一轮还在跑时最多积压几条，超了丢最老的。 */
  maxQueue: 3,

  /**
   * 分段规则（2026-10-27 统一，**别再加字数档位**）。
   *
   *   工作内容（[[整条]] 或自动认出代码块/列表/表格/命令）→ 整条发
   *   其他一切 → 按实际语意停顿分条（换行 > 句末标点 > 逗号 > 语气词），多长都切
   *
   * `shortMax` / `longMin` 已经**彻底退出逻辑**：这条规则被他改过三轮
   * （60 字合并 → 25 字整条 → 取消区间），两个字段留着只为不炸老配置文件，
   * 读进来也不会影响任何切分。
   *
   * 真正还会用的只有 `intervalMs`：两条之间的停顿（像人在打字）。
   */
  segment: Object.freeze({ shortMax: 25, longMin: 60, intervalMs: Object.freeze([2000, 4000]) }),

  /**
   * 非特殊必要场景不用句号收尾。
   * 开着的时候，每条消息发出去之前会把结尾的「。」抹掉（问号 / 感叹号 / 省略号不动）。
   */
  stripTrailingPeriod: true,

  /**
   * 聊正事 / 干活时整条发，不分条（2026-10-25 晚上加）。
   * 两条通道：回复以 [[整条]] 开头；或者内容像正事（代码围栏、三行以上列表、
   * 表格、命令行清单）。命中就整条发 —— 清单被切成三段反而看不清，也慢。
   */
  mergeOnWork: true,

  /** 发出前的"在打字"延迟（毫秒区间）。 */
  typingDelayMs: Object.freeze([800, 2200]),

  /** 出站清洗：去掉 markdown 记号，QQ 不认这些。 */
  cleanMarkdown: true,
  /** 单条消息上限字符数，超了转合并转发（OneBot 支持时）或截断。 */
  maxCharsPerMessage: 1500,

  /** 被限流 / 被排队丢弃时回的话。空串 = 不回。 */
  rateLimitReply: '说慢点，我一条一条回。',
  busyReply: '',

  /** 断线重连：起始间隔与上限。 */
  reconnect: Object.freeze({ baseMs: 3000, maxMs: 30_000 }),

  /** 上下文用到这个百分比就自动开新对话（0 = 关掉这个功能）。 */
  contextLimitPercent: 80,
  /**
   * 拿不到模型元信息时的兜底上下文窗口。
   * deepseek-flash / deepseek-v4-pro 的真实窗口都是 1,000,000
   * （@earendil-works/pi-ai/dist/providers/data/deepseek.json）。
   * 2026-10-25 之前这里写的 128_000 是个错基数，会让换局提前十几倍触发。
   */
  contextWindow: 1_000_000,
  /** 换新对话时在 QQ 里说的那句。 */
  rolloverNotice: '上下文快满了哦，我先换个新脑子。\n这是新的一局，接着陪你。',

  /**
   * 她卡住、被看门狗救不回来时换局说的话。
   *
   * 跟上面那条分开，因为原因不一样：这条不是因为上下文满了，
   * 说「上下文快满了哦」只会误导人（2026-10-27 实测过一次：明明只有 12%，却在喊快满了）。
   */
  stuckRolloverNotice: '脑子宕机了，重启一下...\n咱继续。',

  /**
   * 节点池切换后自动开新对话。
   *
   * 由来（2026-11-02）：探测脚本 node-pool.mjs 在 baseURL 变化时会写
   * `node-switch.json`（seq 递增）。节点一换，上游的 prompt 缓存池就换了。
   * 但 A-B-A 切回来时原节点的缓存还在，所以不是「一切就换」，而是先观察，
   * 满足下面几个条件才换（见 lib/node-rotate.mjs）。
   *
   * 关掉：rotateOnNodeSwitch: false。
   */
  rotateOnNodeSwitch: true,
  /** 切换事件文件路径。空串 = 默认 <DSH_HOME>/llm-deepseek/node-pool/node-switch.json */
  nodeSwitchStatePath: '',
  /** 因为换节点而换局时，在 QQ 里说的那句。 */
  nodeSwitchRotateNotice: '网路那边换节点了，我换一局重新接上你。\n刚才聊的我都记得，接着来。',
  /** 两次真换局之间的冷却（秒）。冷却期内发生的切换只记账、不换局。 */
  nodeSwitchRotateMinIntervalSec: 300,
  /**
   * 这一局累计用掉多少 token 才值得换局（口径跟界面上那个「总 tok」一样，
   * 不是当前上下文占用）。默认 5000 万 —— 只有跑到这个量级，全量重算才够贵，
   * 换局丢掉的那段对话才划算。嫌它太钝就往下调。
   */
  nodeSwitchRotateMinTokens: 50_000_000,
  /** 连续几轮都跑在新节点上，就认定"真留下来了"。 */
  nodeSwitchRotateStreak: 3,
  /** 观察窗口：看最近多少轮。 */
  nodeSwitchRotateWindow: 8,
  /** 窗口里有多少轮跑在新节点上就判定"大半时间不在原节点"。 */
  nodeSwitchRotateWindowHits: 5,

  /**
   * 数据目录：会话映射、控制开关、表情闸门状态、日志全放这里。
   * 空串 = 默认落到 `<用户主目录>/.dsh-qq-bot`（插件首次启动时创建）。
   * 用户想换位置就在设置页里填绝对路径。
   */
  dataDir: '',
  /** 表情包目录（send_meme 工具用）。空串 = `<dataDir>/memes`。 */
  memesDir: '',
  /** QQ 里控制 bot 的命令前缀。 */
  commandPrefix: '/qq',

  /* ── 入站图片（2026-10-25 加）── */
  /** 总开关：收到图片时下载、存本地、交给模型看、记索引。关掉就退回原来的「[图片]」占位。 */
  imageEnabled: true,
  /** 图片目录。空串 = `<dataDir>/images`。 */
  imageDir: '',
  /**
   * 缓存上限（MB）。超出就从最老的开始删。
   * 允许范围 512 MB ~ 6144 MB（6 GB）—— 再小会连一天的图都存不下，再大不如直接换块盘。
   */
  imageCacheLimitMB: 2048,
  /** 一次清理掉多少（MB）。他定的是 300：超一点点就删 300，不会把图库清空。 */
  imageCachePurgeMB: 300,
  /** 单张图片存盘上限（MB），超了不存（防那种几十兆的长图把盘吃满）。 */
  imageMaxMB: 20,
  /** 单张下载超时（毫秒）。腾讯图床偶尔很慢，别让她等太久。 */
  imageTimeoutMs: 20_000,

  /* ── 表情包频率闸门（防止一句话一个表情包）── */
  /** 两张表情之间的最小间隔（分钟）。0 = 不限间隔。 */
  memeMinIntervalMin: 6,
  /** 每小时最多几张。 */
  memeMaxPerHour: 3,
  /** 满足间隔和配额后，再掷一次骰子；0 = 必发，1 = 永不发。 */
  memeProbability: 0.75,

  /* ── 「小动作」的每日额度（2026-10-26 加的）──────────────────────────
     戳一戳 / 发说说 / 分享链接，这三样不走说话的额度，各记各的。
     0 = 关掉这一项。
     说说那条尤其要小：它是所有人可见的，等于替他在社交圈发言。 */
  /** 一天最多戳几次。 */
  interactPokeMaxPerDay: 5,
  /** 一天最多发几条说说。 */
  interactQzoneMaxPerDay: 1,
  /** 一天最多分享几个链接卡片。 */
  interactLinkMaxPerDay: 1,
  /** 主动发的说说默认给谁看：1=所有人 4=好友 64=仅自己。 */
  interactQzoneUgcRight: 1,

  /* ── 每日说说（日记）2026-10-27 ─────────────────────────────── */

  /**
   * 到点让她写一篇日记发到说说。
   *
   * **默认关**：说说所有人可见，等于替用户在自己的社交圈发言。开源给别人装的时候
   * 默认就自动发动态太冒犯 —— 要用的自己去设置里打开。
   */
  qzoneDiaryEnabled: false,
  /** 每天大概几点写（HH:MM）。实际会在下面的窗口里随机挑一分钟，别太机械。 */
  qzoneDiaryTime: '18:00',
  /** 时间窗口（分钟）：在上面那个时间点之后的这段时间里随机触发一次。 */
  qzoneDiaryWindowMinutes: 60,
  /** 日记字数下限。太短不发（那是糊弄），记一条日志就跳过。 */
  qzoneDiaryMinChars: 80,
  /** 日记字数上限。超了让插件截断 —— 说说太长没人看。 */
  qzoneDiaryMaxChars: 2000,
  /** 配几张图（0-3）。0 = 纯文字。 */
  qzoneDiaryImageCount: 2,
  /**
   * 0-100：配图里「现画」的比例，剩下走她自己的表情包。
   *
   * 50 = 一半一半。写 0 就是全用表情包（不花钱、最快），写 100 就全现画。
   */
  qzoneImageGenWeight: 50,

  /* ── 说说互动轮询（2026-10-27）─────────────────────────────────
     只在「想他 / 吃醋」压到阈值以上才干活 —— 情绪不高的时候跑去翻他空间，
     那不是她，那是监控。所以她心情不够就什么都不做，一次 API 都不调。 */

  /** 总开关。默认关（跟日记一样，开源装的人自己去开）。 */
  qzonePollEnabled: false,
  /** 想他 / 吃醋（0-100）任意一个到这个数，才开始轮询。 */
  qzonePollTriggerPercent: 80,
  /** 轮询间隔（分钟）。 */
  qzonePollIntervalMinutes: 20,
  /** 只看最近几天的内容。 */
  qzonePollLookbackDays: 3,

  /**
   * 道别闭环的有效期（分钟）。
   *
   * 她说了「晚安」、他也说了「晚安」之后，这条就不再回了 —— 道别是句号。
   * 超过这么久就算新的一轮，不再拦（免得一句午睡把一整个下午都封掉）。
   */
  farewellGapMin: 180,

  /* ── 派活投递（2026-10-27 加）──────────────────────────────────── */

  /**
   * 插件派活（每日说说 / 说说轮询）投递时用的 `source.kind`。
   *
   * 为什么这个值必须可配：DSH 的会话格式会**校验**它，
   * 而校验规则跟着 DSH 版本变。2026-10-27 那次写死 `'plugin'`，
   * v4 直接拒绝（`format v4 message requires a producer-owned source kind`），
   * 消息进队列后整个会话写盘都抛错 —— 表现就是「她一条都不回」，
   * 而且错在 flush 里、日志里只有一行 agent.failed，很难定位。
   *
   * 所以：换 DSH 版本、规则再变，改配置就行，不用改代码。
   *
   * 三条红线（parseConfig 会挡）：
   *   - 不能是 `'plugin'` —— v4 明确拒绝
   *   - 不能是 `'qq'` / `'user'` —— 记忆插件按 source.kind 收他的原话，
   *     这俩会让插件派的活被记成「他自己说的」
   *   - 不能是空串
   */
  taskSourceKind: 'dsh-qq-bot',

  /**
   * 派活之后盯多久（秒）：这么久这个会话一条事件都没有，就往日志里 WARN。
   *
   * 以前 followup 完就撒手，投递失败完全静默，用户只看到「她不回我」。
   * 0 = 不盯。
   */
  taskDeliveryWatchSeconds: 90,

  /**
   * 连续几轮「一个字都没说出来」就主动换新局。
   *
   * 2026-10-27 踩的：上下文压到 58 万 token 时，flash 模型开始只 thinking 不给正文，
   * 于是她在 QQ 里安静了十几分钟，日志里只有几行「本段 0 字」，没人知道出事了。
   * 换局是唯一的止血办法，但换局原本只在「她真说出话」之后才判定 —— 越不说话越换不了。
   *
   * 0 = 不自动换（只报警）。
   */
  zeroTextRolloverTurns: 2,

  /**
   * 零正文的时候，先推她一句把话补上（默认开）。
   *
   * 2026-10-27 查出来的真相：她不是不会说，是把答案**写进了思考通道**。
   * 那个模型的 reasoning 里常常整段都是已经起草好的回复（"分条。看到了 / 两条 8G…"），
   * 然后正文留空就 stop 了。这种「边想边起草」平时没事（下一步会把话真说出来），
   * 但只要发生在最后一步，这一轮就彻底静音 —— 他那边一个字都收不到。
   *
   * 所以：零正文的轮次先推一句让她把话补出来；推了还没用，才走换局那条路。
   */
  zeroTextNudge: true,

  /** 推她那句话说什么。太长会干扰她，一句话就够。 */
  zeroTextNudgeText: '（刚才那轮你把话写在思考里了，正文一个字都没发出去 —— 她那边什么都没收到。把话直接说出来。）',

  /* ── 看门狗（2026-10-27 加）──────────────────────────────────── */

  /**
   * 这一轮跑多久没有任何输出就算卡住（秒）。0 = 关掉看门狗。
   *
   * 300 秒是保守值：今晚实测有一轮「看起来死了」其实只是慢（等你把话说完 + 模型 110 秒），
   * 门槛定低了会把正常的长回答误杀。
   */
  watchdogSeconds: 300,

  /**
   * 卡住时先推她一句，说什么。
   * 注意这句是在**打断**她之后发的，所以要告诉她「刚才被打断了，接着说」。
   */
  watchdogNudgeText: '（刚才那一轮卡了太久，我把你打断了。别管刚才想到哪，直接把话说出来。）',

  /**
   * 卡住自救时临时把思考关掉（只对她这一个会话、只对下一次请求生效，说完就恢复）。
   *
   * 为什么要关：卡住的根因是思考把输出吃光了 / 思考完不吐正文。
   * **需要 provider 目录里 off 档真的能关**（现在是 `null` = 不发送参数，等于没关），
   * 别人的 provider 不支持 off 档时把这条设成 false 即可 —— 那就只中断重试，不碰档位。
   */
  watchdogSwitchThinkingOff: true,

  /** 这一轮最多救几次，到了就开新对话。0 = 不救、直接换局。 */
  watchdogMaxStrikes: 2,

  /* ── 重复消息（2026-10-27 加）────────────────────────────────── */

  /**
   * 同一个人连发一模一样的话，多久内算重复（秒）。0 = 不合并。
   *
   * 默认 8 秒：手滑重发、网络重投都在这个区间里；
   * 隔了几分钟他自己再讲一遍那是故意的，得让她听见。
   */
  dedupeSeconds: 8,

  /**
   * 日志轮转上限（MB）。超过就把 qq-bot.log 改名成 qq-bot.log.1，重新写。
   * 0 = 不轮转（不推荐：这文件只长不缩，跑久了反而更难查）。
   * 只保留一份旧的 .1，不做 .1 .2 .3 那种堆叠 —— 那只会让人不知道该看哪个。
   */
  logRotateMB: 10,

  /* ── 宿主守护（2026-11-03 加）────────────────────────────────── */

  /**
   * 宿主机常驻守护的总开关。
   *
   * 真正干活的是独立的 hostguard.ps1（不是本插件）—— 它必须活在插件外面，
   * 否则 DSH 自己挂了看门狗跟着一起死，就没人拉 DSH 了。
   * 这里只是把开关和参数写进 config.json 让它读到，插件自身不消费这几个键。
   */
  hostGuardEnabled: false,

  /**
   * 每天几点整机重启，24 小时制，逗号分隔：`04:00` 或 `04:00,16:00`。
   * 默认凌晨 4 点（2026-11-03 他定的）。显式清空 = 不定时重启。
   */
  hostGuardRestartTimes: '04:00',

  /** 同一个目标连续拉几次还不起来，就放弃它（不再无脑重启）。 */
  hostGuardRetryLimit: 5,

  /** 看门狗多久扫一遍（秒）。 */
  hostGuardIntervalSec: 30,

  /** 拉起一个程序后给它多久的就绪时间（秒），期间不判失败。 */
  hostGuardReadyTimeoutSec: 150,

  /** 整机重启前留多少秒收尾。 */
  hostGuardRestartDelaySec: 60,

  /**
   * 定时整机重启之后，自动把 QQ 这一头换到全新的一局（2026-12-09 加）。
   *
   * 可选功能，默认关。开着的时候：hostguard 到点关机前在 `<dataDir>` 下写一个
   * `restart-new-session.json`，插件下次启动读到它就清掉 QQ 的会话映射
   * （旧局记进会话履历），他下一条消息进全新的一局 —— 等同于在面板上点
   * 「清空会话（换新一局）」。
   */
  hostGuardNewSessionAfterRestart: false,

  /* ── 固定的模型 / 思考程度（2026-12-09 加）──────────────────────────────
   *
   * 起因：DSH 的默认模型是全局的。每次重启它回到 profile 默认值，别的插件
   * （dsh-model-override）还会按它自己的目标改所有会话 —— QQ 这一头就被带着走，
   * 上一秒 v4-pro、下一秒换人，思考档位也跟着丢。
   *
   * 这四项让 QQ 这一局**只认自己的设定**：每轮对话前检查一次，不一致就改回来。
   */

  /** 主用模型，写成 `provider/model`。空串 = 跟随 DSH 当前的默认模型。 */
  botModel: '',

  /** 备用模型列表（`provider/model`）。主用不在宿主的目录里时，按顺序往下找第一个能用的。 */
  botModelFallbacks: [],

  /**
   * 思考程度：minimal / low / medium / high / off / max ……
   * **档位名不写死** —— 以模型自己在宿主目录里声明的为准（bit 是 off/low/high/max）。
   * 留空 = 跟随 DSH 当前的默认档位（agentDefaultModel.currentSelection()）。
   */
  botReasoningEffort: '',

  /**
   * 每轮对话前检测并纠正。关掉 = 只在新建 / 换局时设一次，之后不再管
   * （别的插件把它改走就改走了）。默认开 —— 这个功能存在的理由就是「别被改走」。
   */
  botModelLock: true,

  /**
   * hostguard 所在目录。留空 = 数据目录的同级 `hostguard\`。
   *
   * 留空是常态：hostguard.ps1 和插件的数据目录摆在一起（`<dataDir>\..\hostguard`），
   * 绝大多数部署都是这个形状。装到别处才需要填。
   */
  hostGuardDir: '',
});

/** 图片缓存上限的允许范围（MB）：512 MB ~ 6 GB，2026-10-25 他定的。 */
export const IMAGE_LIMIT_MIN_MB = 512
export const IMAGE_LIMIT_MAX_MB = 6144

/** 取一个正数，非法就用默认值；超上限按上限算。 */
function num(value, fallback, { min = 0, max = Number.POSITIVE_INFINITY } = {}) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < min) return fallback
  return n > max ? max : n
}

/** 取一个 [a, b] 区间。 */
function range(value, fallback) {
  if (!Array.isArray(value) || value.length !== 2) return [...fallback]
  const a = Number(value[0])
  const b = Number(value[1])
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < a) return [...fallback]
  return [a, b]
}

/** 取字符串数组，去空、去重、全部转成字符串。 */
function strList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback]
  const out = []
  for (const v of value) {
    const s = String(v ?? '').trim()
    if (s !== '' && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * 把「04:00」/「4:0, 16:30」这种手写值规范成 `04:00,16:30`。
 *
 * 认不出的整段丢掉，但会记一条 problem —— 静默吞掉会让面板显示空白，
 * 他会以为自己存上了，第二天等到 4 点才发现没重启。
 *
 * 区别对待「没填过」和「填了个空」：
 *   undefined → 用默认（凌晨 4 点）
 *   ''        → 真的不重启（他手动清空的）
 */
function normalizeRestartTimes(value, problems) {
  if (value === undefined || value === null) return DEFAULTS.hostGuardRestartTimes
  if (typeof value !== 'string' || value.trim() === '') return ''
  const out = []
  const seen = new Set()
  for (const part of value.split(/[,;，；\s]+/)) {
    const t = part.trim()
    if (t === '') continue
    const m = /^(\d{1,2}):(\d{1,2})$/.exec(t)
    if (m === null) {
      problems.push(`定时重启里的「${t}」不是 HH:mm 格式，已忽略`)
      continue
    }
    const hh = Number(m[1])
    const mm = Number(m[2])
    if (hh > 23 || mm > 59) {
      problems.push(`定时重启里的「${t}」超出 00:00 ~ 23:59，已忽略`)
      continue
    }
    const norm = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
    if (seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
  }
  out.sort()
  // 填了一串但一个都认不出来：退回默认，别让它变成「从此不重启」
  if (out.length === 0 && value.trim() !== '') {
    problems.push(`定时重启里没有一个能认出来的时间，已退回默认 ${DEFAULTS.hostGuardRestartTimes}`)
    return DEFAULTS.hostGuardRestartTimes
  }
  return out.join(',')
}

/**
 * 把任意传入的配置规范化。
 * @param {unknown} raw cordis 传来的 config
 * @returns {{ config: object, problems: string[] }} 规范化配置 + 非致命问题清单
 */
export function parseConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const problems = []

  const baseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() !== ''
    ? input.baseUrl.trim()
    : DEFAULTS.baseUrl
  if (!/^wss?:\/\//i.test(baseUrl)) problems.push(`baseUrl 不是 ws:// 或 wss://，已退回默认值（原值：${baseUrl}）`)

  const accessToken = typeof input.accessToken === 'string' ? input.accessToken.trim() : ''
  if (accessToken === '' && input.accessToken !== undefined && input.accessToken !== '') {
    problems.push('accessToken 看起来不是字符串，已按空处理')
  }

  const allowUsers = strList(input.allowUsers, DEFAULTS.allowUsers)
  if (allowUsers.length === 0) problems.push('allowUsers 为空 —— 插件不会服务任何人')

  const rateRaw = input.rateLimit !== null && typeof input.rateLimit === 'object' ? input.rateLimit : {}
  const segRaw = input.segment !== null && typeof input.segment === 'object' ? input.segment : {}

  const config = {
    baseUrl: /^wss?:\/\//i.test(baseUrl) ? baseUrl : DEFAULTS.baseUrl,
    accessToken,
    allowUsers,
    selfId: String(input.selfId ?? '').trim(),
    /* 2026-10-30：这两个以前只出现在 index.js 里，config.js 从没解析过它们。
       所以「随宿主启停」「SnowLuma 目录」两个开关一直是死的。 */
    snowLumaAutoStart: input.snowLumaAutoStart !== false,
    snowLumaDir: typeof input.snowLumaDir === 'string' ? input.snowLumaDir.trim() : '',

    enabled: input.enabled !== false,
    dryRun: input.dryRun === true,

    sessionIdPrefix: typeof input.sessionIdPrefix === 'string' && input.sessionIdPrefix !== ''
      ? input.sessionIdPrefix
      : DEFAULTS.sessionIdPrefix,
    workspacePath: typeof input.workspacePath === 'string' ? input.workspacePath.trim() : '',

    rateLimit: {
      windowMs: num(rateRaw.windowMs, DEFAULTS.rateLimit.windowMs, { min: 1000 }),
      max: Math.max(1, Math.floor(num(rateRaw.max, DEFAULTS.rateLimit.max, { min: 1 }))),
    },
    maxQueue: Math.max(1, Math.floor(num(input.maxQueue, DEFAULTS.maxQueue, { min: 1 }))),

    segment: {
      shortMax: Math.max(1, Math.floor(num(segRaw.shortMax, DEFAULTS.segment.shortMax, { min: 1 }))),
      longMin: Math.max(1, Math.floor(num(segRaw.longMin, DEFAULTS.segment.longMin, { min: 1 }))),
      intervalMs: range(segRaw.intervalMs, DEFAULTS.segment.intervalMs),
    },
    typingDelayMs: range(input.typingDelayMs, DEFAULTS.typingDelayMs),

    cleanMarkdown: input.cleanMarkdown !== false,
    stripTrailingPeriod: input.stripTrailingPeriod !== false,
    mergeOnWork: input.mergeOnWork !== false,
    maxCharsPerMessage: Math.max(100, Math.floor(num(input.maxCharsPerMessage, DEFAULTS.maxCharsPerMessage, { min: 100 }))),

    rateLimitReply: typeof input.rateLimitReply === 'string' ? input.rateLimitReply : DEFAULTS.rateLimitReply,
    busyReply: typeof input.busyReply === 'string' ? input.busyReply : DEFAULTS.busyReply,

    reconnect: {
      baseMs: num(input.reconnect?.baseMs, DEFAULTS.reconnect.baseMs, { min: 500 }),
      maxMs: num(input.reconnect?.maxMs, DEFAULTS.reconnect.maxMs, { min: 1000 }),
    },

    contextLimitPercent: num(input.contextLimitPercent, DEFAULTS.contextLimitPercent, { min: 0, max: 100 }),
    contextWindow: num(input.contextWindow, DEFAULTS.contextWindow, { min: 8000, max: 2_000_000 }),
    rolloverNotice: typeof input.rolloverNotice === 'string' ? input.rolloverNotice : DEFAULTS.rolloverNotice,
    stuckRolloverNotice: typeof input.stuckRolloverNotice === 'string' && input.stuckRolloverNotice.trim() !== ''
      ? input.stuckRolloverNotice
      : DEFAULTS.stuckRolloverNotice,
    rotateOnNodeSwitch: input.rotateOnNodeSwitch !== false,
    nodeSwitchStatePath: typeof input.nodeSwitchStatePath === 'string' ? input.nodeSwitchStatePath.trim() : '',
    nodeSwitchRotateNotice: typeof input.nodeSwitchRotateNotice === 'string' && input.nodeSwitchRotateNotice.trim() !== ''
      ? input.nodeSwitchRotateNotice
      : DEFAULTS.nodeSwitchRotateNotice,
    nodeSwitchRotateMinIntervalSec: num(input.nodeSwitchRotateMinIntervalSec, DEFAULTS.nodeSwitchRotateMinIntervalSec, { min: 0, max: 86_400 }),
    nodeSwitchRotateMinTokens: Math.floor(
      num(input.nodeSwitchRotateMinTokens, DEFAULTS.nodeSwitchRotateMinTokens, { min: 0, max: 1e10 }),
    ),
    nodeSwitchRotateStreak: Math.floor(num(input.nodeSwitchRotateStreak, DEFAULTS.nodeSwitchRotateStreak, { min: 1, max: 50 })),
    nodeSwitchRotateWindow: Math.floor(num(input.nodeSwitchRotateWindow, DEFAULTS.nodeSwitchRotateWindow, { min: 1, max: 100 })),
    nodeSwitchRotateWindowHits: Math.floor(
      num(input.nodeSwitchRotateWindowHits, DEFAULTS.nodeSwitchRotateWindowHits, { min: 1, max: 100 }),
    ),
    dataDir: typeof input.dataDir === 'string' ? input.dataDir.trim() : '',
    memesDir: typeof input.memesDir === 'string' && input.memesDir.trim() !== '' ? input.memesDir.trim() : '',
    commandPrefix: typeof input.commandPrefix === 'string' && input.commandPrefix.trim() !== '' ? input.commandPrefix.trim() : DEFAULTS.commandPrefix,

    memeMinIntervalMin: num(input.memeMinIntervalMin, DEFAULTS.memeMinIntervalMin, { min: 0, max: 600 }),
    memeMaxPerHour: Math.floor(num(input.memeMaxPerHour, DEFAULTS.memeMaxPerHour, { min: 1, max: 60 })),
    memeProbability: num(input.memeProbability, DEFAULTS.memeProbability, { min: 0, max: 1 }),
    interactPokeMaxPerDay: Math.floor(num(input.interactPokeMaxPerDay, DEFAULTS.interactPokeMaxPerDay, { min: 0, max: 100 })),
    interactQzoneMaxPerDay: Math.floor(num(input.interactQzoneMaxPerDay, DEFAULTS.interactQzoneMaxPerDay, { min: 0, max: 20 })),
    interactLinkMaxPerDay: Math.floor(num(input.interactLinkMaxPerDay, DEFAULTS.interactLinkMaxPerDay, { min: 0, max: 20 })),
    interactQzoneUgcRight: Math.floor(num(input.interactQzoneUgcRight, DEFAULTS.interactQzoneUgcRight, { min: 1, max: 128 })),

    /* ── 每日说说（日记）── */
    qzoneDiaryEnabled: input.qzoneDiaryEnabled === true,
    qzoneDiaryTime: parseClock(input.qzoneDiaryTime, DEFAULTS.qzoneDiaryTime, problems),
    qzoneDiaryWindowMinutes: Math.round(
      num(input.qzoneDiaryWindowMinutes, DEFAULTS.qzoneDiaryWindowMinutes, { min: 1, max: 720 }),
    ),
    qzoneDiaryMinChars: Math.round(
      num(input.qzoneDiaryMinChars, DEFAULTS.qzoneDiaryMinChars, { min: 10, max: 2000 }),
    ),
    qzoneDiaryMaxChars: Math.round(
      num(input.qzoneDiaryMaxChars, DEFAULTS.qzoneDiaryMaxChars, { min: 100, max: 5000 }),
    ),
    qzoneDiaryImageCount: Math.round(
      num(input.qzoneDiaryImageCount, DEFAULTS.qzoneDiaryImageCount, { min: 0, max: 3 }),
    ),
    qzoneImageGenWeight: Math.round(
      num(input.qzoneImageGenWeight, DEFAULTS.qzoneImageGenWeight, { min: 0, max: 100 }),
    ),

    /* ── 说说互动轮询 ── */
    qzonePollEnabled: input.qzonePollEnabled === true,
    qzonePollTriggerPercent: Math.round(
      num(input.qzonePollTriggerPercent, DEFAULTS.qzonePollTriggerPercent, { min: 1, max: 100 }),
    ),
    qzonePollIntervalMinutes: Math.round(
      num(input.qzonePollIntervalMinutes, DEFAULTS.qzonePollIntervalMinutes, { min: 5, max: 720 }),
    ),
    qzonePollLookbackDays: Math.round(
      num(input.qzonePollLookbackDays, DEFAULTS.qzonePollLookbackDays, { min: 1, max: 30 }),
    ),
    farewellGapMin: num(input.farewellGapMin, DEFAULTS.farewellGapMin, { min: 10, max: 1440 }),

    /* ── 派活投递 ── */
    taskSourceKind: parseSourceKind(input.taskSourceKind, problems),
    taskDeliveryWatchSeconds: Math.round(
      num(input.taskDeliveryWatchSeconds, DEFAULTS.taskDeliveryWatchSeconds, { min: 0, max: 3600 }),
    ),
    zeroTextRolloverTurns: Math.round(
      num(input.zeroTextRolloverTurns, DEFAULTS.zeroTextRolloverTurns, { min: 0, max: 10 }),
    ),
    // 布尔项用 !== false：老配置文件里没有这个键时也要默认开着
    zeroTextNudge: input.zeroTextNudge !== false,
    zeroTextNudgeText: typeof input.zeroTextNudgeText === 'string' && input.zeroTextNudgeText.trim() !== ''
      ? input.zeroTextNudgeText.trim()
      : DEFAULTS.zeroTextNudgeText,

    /* ── 看门狗 ── */
    watchdogSeconds: parseWatchdogSeconds(input.watchdogSeconds, problems),
    watchdogNudgeText: typeof input.watchdogNudgeText === 'string' && input.watchdogNudgeText.trim() !== ''
      ? input.watchdogNudgeText.trim()
      : DEFAULTS.watchdogNudgeText,
    watchdogSwitchThinkingOff: input.watchdogSwitchThinkingOff !== false,
    watchdogMaxStrikes: Math.round(
      num(input.watchdogMaxStrikes, DEFAULTS.watchdogMaxStrikes, { min: 0, max: 5 }),
    ),
    dedupeSeconds: Math.round(
      num(input.dedupeSeconds, DEFAULTS.dedupeSeconds, { min: 0, max: 120 }),
    ),
    logRotateMB: num(input.logRotateMB, DEFAULTS.logRotateMB, { min: 0, max: 512 }),

    imageEnabled: input.imageEnabled !== false,
    imageDir: typeof input.imageDir === 'string' ? input.imageDir.trim() : '',
    // 上限夹在 512 MB ~ 6 GB：这是他在 2026-10-25 明确给的范围
    imageCacheLimitMB: Math.round(num(input.imageCacheLimitMB, DEFAULTS.imageCacheLimitMB, { min: IMAGE_LIMIT_MIN_MB, max: IMAGE_LIMIT_MAX_MB })),
    // 一次清多少：至少 50 MB，最多不超过上限本身
    imageCachePurgeMB: Math.round(num(input.imageCachePurgeMB, DEFAULTS.imageCachePurgeMB, { min: 50, max: IMAGE_LIMIT_MAX_MB })),
    imageMaxMB: num(input.imageMaxMB, DEFAULTS.imageMaxMB, { min: 1, max: 200 }),
    imageTimeoutMs: num(input.imageTimeoutMs, DEFAULTS.imageTimeoutMs, { min: 2000, max: 120_000 }),

    /* ── 宿主守护（2026-11-03 加）──────────────────────────────
       这几个键给 hostguard.ps1 读。这里做两件事：
         1. 把 hour:min 手写值规范化（9:5 → 09:05，24:00 之类直接丢）
         2. 数字夹到合理区间，免得面板手滑填个 0 让守护原地空转
    */
    hostGuardEnabled: input.hostGuardEnabled === true,
    hostGuardRestartTimes: normalizeRestartTimes(input.hostGuardRestartTimes, problems),
    hostGuardRetryLimit: Math.round(num(input.hostGuardRetryLimit, DEFAULTS.hostGuardRetryLimit, { min: 1, max: 50 })),
    hostGuardIntervalSec: Math.round(num(input.hostGuardIntervalSec, DEFAULTS.hostGuardIntervalSec, { min: 5, max: 3600 })),
    hostGuardReadyTimeoutSec: Math.round(
      num(input.hostGuardReadyTimeoutSec, DEFAULTS.hostGuardReadyTimeoutSec, { min: 20, max: 1800 }),
    ),
    hostGuardRestartDelaySec: Math.round(
      num(input.hostGuardRestartDelaySec, DEFAULTS.hostGuardRestartDelaySec, { min: 0, max: 3600 }),
    ),
    hostGuardNewSessionAfterRestart: input.hostGuardNewSessionAfterRestart === true,
    hostGuardDir: typeof input.hostGuardDir === 'string' ? input.hostGuardDir.trim() : '',

    /* ── 固定的模型 / 思考程度（2026-12-09 加）──
       模型一律规范成 `provider/model`；写错格式的条目会被丢掉并记一条 problem，
       而不是让整份配置退成默认（他填了三个只错一个，另外两个还得用）。 */
    botModel: normalizeModelRefs(input.botModel)[0] ?? '',
    botModelFallbacks: (() => {
      const refs = normalizeModelRefs(input.botModelFallbacks)
      if (typeof input.botModelFallbacks === 'string' && input.botModelFallbacks.trim() !== '' && refs.length === 0) {
        problems.push(`备用模型列表「${input.botModelFallbacks}」里没有一条能认出来的（要写成 provider/model），已忽略`)
      }
      return refs
    })(),
    botReasoningEffort: normalizeEffort(input.botReasoningEffort),
    botModelLock: input.botModelLock !== false,
  }

  // 2026-10-27：shortMax / longMin 不再参与切分，那条互相拉扯的校验也一起去掉了。

  // 一次清理不能超过上限本身，否则一张图库里全删光比不清理更糟
  if (config.imageCachePurgeMB > config.imageCacheLimitMB) {
    problems.push(`imageCachePurgeMB（${config.imageCachePurgeMB}）大于上限 ${config.imageCacheLimitMB} MB，已压到上限`)
    config.imageCachePurgeMB = config.imageCacheLimitMB
  }

  // 窗口命中阈值不能超过窗口本身，否则这条判定永远不成立
  if (config.nodeSwitchRotateWindowHits > config.nodeSwitchRotateWindow) {
    problems.push(
      `nodeSwitchRotateWindowHits（${config.nodeSwitchRotateWindowHits}）大于窗口 ${config.nodeSwitchRotateWindow} 轮，已压到窗口大小`,
    )
    config.nodeSwitchRotateWindowHits = config.nodeSwitchRotateWindow
  }

  return { config, problems }
}

/**
 * 拼出真正要连的 URL。
 * Node 内置 WebSocket 的构造函数只接受 (url, protocols)，不能带 header，
 * 所以 accessToken 只能走 query —— SnowLuma 认这个。
 * @param {object} config 规范化配置
 * @returns {string}
 */
export function buildSocketUrl(config) {
  const raw = config.baseUrl
  if (!config.accessToken) return raw
  const sep = raw.includes('?') ? '&' : '?'
  return `${raw}${sep}access_token=${encodeURIComponent(config.accessToken)}`
}

/**
 * 校验 `HH:MM` 形式的时间。坏值退回默认并记一条 problem ——
 * 配置错了只 warn，绝不让插件起不来（这个文件顶上的总原则）。
 *
 * @param {unknown} value
 * @param {string} fallback 形如 '18:00'
 * @param {string[]} problems 收集问题用
 * @returns {string}
 */
function parseClock(value, fallback, problems) {
  const s = typeof value === 'string' ? value.trim() : ''
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s)
  if (m === null) {
    if (s !== '') problems.push(`时间格式不是 HH:MM，已退回 ${fallback}（原值：${s}）`)
    return fallback
  }
  return `${String(m[1]).padStart(2, '0')}:${m[2]}`
}

/** 看门狗的时间范围（秒）。设置页的输入框也是这个范围。 */
export const WATCHDOG_MIN_SECONDS = 180
export const WATCHDOG_MAX_SECONDS = 900

/**
 * 校验看门狗阈值。
 *
 * 范围卡在 180~900 秒：低于 180 会把「她真的在慢慢想」当成卡死（2026-10-27 实测有一轮
 * 只是因为他在连发消息 + 模型慢，整整 110 秒才回），高于 900 等于不管。
 * 显式写 0 = 关掉看门狗（配置文件能写，设置页不给你这个选项）。
 *
 * @param {unknown} value
 * @param {string[]} problems
 * @returns {number}
 */
function parseWatchdogSeconds(value, problems) {
  const fallback = DEFAULTS.watchdogSeconds
  if (value === undefined || value === null) return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) {
    problems.push(`watchdogSeconds 不是数字，已退回 ${fallback}`)
    return fallback
  }
  if (n === 0) return 0
  if (n < WATCHDOG_MIN_SECONDS || n > WATCHDOG_MAX_SECONDS) {
    const clamped = Math.min(WATCHDOG_MAX_SECONDS, Math.max(WATCHDOG_MIN_SECONDS, Math.round(n)))
    problems.push(`watchdogSeconds 超出 ${WATCHDOG_MIN_SECONDS}~${WATCHDOG_MAX_SECONDS} 秒，已压到 ${clamped}`)
    return clamped
  }
  return Math.round(n)
}

/**
 * 校验派活用的 `source.kind`。
 *
 * 三个必须挡的坏值，每一个都在 2026-10-27 那摊子事里出现过：
 *   - `'plugin'`：DSH v4 会话格式显式拒绝（v3 那边还得配 `plugin` 字段才算正规），
 *     用了它 → 消息进队列 → 整个会话写盘抛 SessionFormatError → 她一条都不回
 *   - `'qq'` / `'user'`：这俩是「他说的话」的来源，插件派的活混进去会被记进记忆库
 *   - 空串：会话格式也拒（要求非空 kind）
 *
 * 挡掉的办法一律是**退回默认 + 记一条 problem**，不让插件起不来 ——
 * 这个文件顶上的总原则：配置错了只 warn。
 *
 * @param {unknown} value 用户填的值
 * @param {string[]} problems 收集问题用
 * @returns {string} 可用的 source kind
 */
function parseSourceKind(value, problems) {
  const fallback = DEFAULTS.taskSourceKind
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') {
    problems.push(`taskSourceKind 不是字符串，已退回 ${fallback}（原值：${String(value)}）`)
    return fallback
  }
  const s = value.trim()
  if (s === '') return fallback
  if (s === 'plugin') {
    problems.push(`taskSourceKind 不能是 'plugin' —— DSH v4 会话格式会拒绝它，会话写盘整个失败，已退回 ${fallback}`)
    return fallback
  }
  if (s === 'qq' || s === 'user') {
    problems.push(`taskSourceKind 用 '${s}' 会把插件派的活记成他说的话（记忆插件按 source.kind 收），已退回 ${fallback}`)
    return fallback
  }
  return s
}
