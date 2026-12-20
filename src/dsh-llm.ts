/**
 * Adapter that routes summarization through the host's `ctx.llm` service.
 *
 * Provider/model resolution is deferred to the first call so that HMR or late
 * registrations (e.g. the DeepSeek adapter activating after startup) are
 * honored. When no adapter is registered yet the call fails loudly and the
 * summarizer degrades to its extractive fallback.
 */

import { appendFile, mkdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { LlmRuntime, ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'

class RssServiceError extends Error {}
import type { LlmClient, LlmTextRequest } from './summarizer.js'
import type { LogSink } from './core/types.js'

export interface DshLlmRoute {
  provider: string
  model: string
}

/** Pick a live provider/model pair honoring configured values. */
export async function resolveDshRoute(
  llm: LlmRuntime,
  route: DshLlmRoute,
): Promise<{ provider: string; model: string }> {
  // 成对校验：只填一个视为都未配置（走宿主默认路由，不猜半个配置）
  let provider = route.provider
  let model = route.model
  if (provider === '' || model === '') {
    provider = ''
    model = ''
  }
  if (provider === '') {
    const providers = llm.listProviders()
    const first = providers[0]
    if (first === undefined) {
      throw new RssServiceError('no LLM provider is registered in this dsh instance')
    }
    provider = (providers.find((entry) => /deepseek|official/i.test(entry.id)) ?? first).id
  }
  if (model === '') {
    const models = await llm.listModels(provider).catch(() => [])
    const first = models[0]
    if (first !== undefined) {
      model = (models.find((entry) => /chat|flash|deepseek|v3|r1|pro/i.test(entry.id)) ?? first).id
    }
  }
  if (model === '') {
    throw new RssServiceError(`provider ${provider} lists no model; configure summary.model`)
  }
  return { provider, model }
}

/** 诊断信息：reasoning 长度累计 + 截尾样本（死循环时尾巴就是复读内容）。 */
export interface CollectDiag { reasoningChars: number; tail: string; genMs?: number; partial?: string }

let rawUsageLogged = false // 一次性探针标记

/** LLM 诊断日志文件（ctx.logger 不落盘——模型死循环排查需要可查的文本证据）。
    单文件 append 一年 ~300MB+——超 8MB 轮转留一代 .1（audit-r6）。 */
let diagFile: string | undefined
let diagBytes = 0
const DIAG_MAX_BYTES = 8 * 1024 * 1024
export function setLlmDiagFile(path: string): void { diagFile = path; diagBytes = 0 }
function diagLog(line: string): void {
  if (!diagFile) return
  diagBytes += line.length + 40
  if (diagBytes > DIAG_MAX_BYTES) {
    diagBytes = 0
    const f = diagFile
    void rename(f, `${f}.1`).catch(() => {}) // 首跑无文件/并发轮转——尽力而为
  }
  void appendFile(diagFile, `${localIso(new Date())} ${line}\n`).catch(() => {})
}

/** 开发日志（prefs.devLog 开关）：完整 prompt/response + token/速度，按天 JSONL 落 devlog/。 */
let devLogDir: string | undefined
let devLogEnabled: () => boolean = () => false
export function setDevLogDir(dir: string): void { devLogDir = dir }
export function setDevLogEnabled(fn: () => boolean): void { devLogEnabled = fn }
let devLogDirReady: Promise<unknown> | undefined
function devLogRecord(rec: Record<string, unknown>): void {
  if (!devLogDir || !devLogEnabled()) return
  const now = new Date()
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const file = join(devLogDir, `dev-${day}.jsonl`)
  devLogDirReady ??= mkdir(devLogDir, { recursive: true }).catch(() => {})
  void devLogDirReady.then(() => appendFile(file, JSON.stringify(rec) + '\n').catch(() => {}))
}
const FIELD_CAP = 256 * 1024 // 单字段上限：新闻 prompt 正常 <10KB，防异常大输出撑爆日志
const capField = (s: string | undefined): string | undefined =>
  s === undefined ? undefined : (s.length > FIELD_CAP ? s.slice(0, FIELD_CAP) + '…[truncated]' : s)
/** 本地时区 ISO 时间（含偏移）：2026-11-08T17:32:36.091+08:00——比 UTC 直观且仍可排序 */
const localIso = (d: Date): string => {
  const p = (n: number, l = 2) => String(n).padStart(l, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const a = Math.abs(off)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}${sign}${p(Math.floor(a / 60))}:${p(a % 60)}`
}

/** dsh-loop-recover 的检测器（装了就用，没装就跳过——它只拦 agent 循环，不护我们的旁路调用）。
 *  变量形式的 specifier 让 tsc 不做静态解析——该包是宿主 profile 的可选共存插件，非本包依赖。 */
type LoopHit = { kind?: string; detail?: string; evidence?: string; cutStart?: number }
type LoopDetect = (text: string, options?: Record<string, number>) => LoopHit | null
let loopDetLoad: Promise<LoopDetect | null> | undefined
let loopDetResolve: ((patch: Record<string, number>) => Record<string, number>) | null = null
let loopDetState: 'untested' | 'active' | 'absent' = 'untested'
let loopGuardOn: () => boolean = () => true // 默认开；装了 loop-recover 才真生效
export function setLoopGuardEnabled(fn: () => boolean): void { loopGuardOn = fn }
/** 检测器实际状态：供 /api/loopguard 告诉用户"装了但没启用/根本没装" */
export function loopDetectStatus(): 'untested' | 'active' | 'absent' { return loopDetState }
function loadLoopDetect(log: LogSink): Promise<LoopDetect | null> {
  loopDetLoad ??= (async () => {
    try {
      const spec = 'dsh-loop-recover/detector'
      const m = await import(spec) as { detectRepetition?: LoopDetect; resolveDetectorOptions?: (p: Record<string, number>) => Record<string, number> }
      if (typeof m.detectRepetition !== 'function') { loopDetState = 'absent'; return null }
      loopDetResolve = typeof m.resolveDetectorOptions === 'function' ? m.resolveDetectorOptions : null
      loopDetState = 'active'
      log.info('loop-recover detector loaded: stream loop filter enabled')
      return m.detectRepetition
    } catch { loopDetState = 'absent'; return null }
  })()
  return loopDetLoad
}

/** 推理通道放宽的检测参数：逐条枚举分析时"该条相关/需要引用"这类模板判语会命中 pool——
 *  那是模型的正常文风不是死循环；周期/锚段/单字符层维持默认（真复读仍拦得住）。 */
const REASONING_GUARD_OPTS: Record<string, number> = { poolMinRepeats: 8, ngramRepeats: 4 }

/** Accumulate a stream into plain text, surfacing terminal failures. usage 传入对象则原地累计 token 用量（流中 usage 为累计值，取最新）。loopDetect 命中即截流。 */
export async function collectText(
  stream: AsyncIterable<StreamChunk>,
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; _seen?: number; _seenOut?: number; _seenCache?: number },
  diag?: CollectDiag & { loop?: string },
  loopDetect?: LoopDetect,
): Promise<string> {
  let text = ''
  let reasoningBuf = '' // 检测窗口：reasoning 死循环也只能靠它现形（截尾 8K 防全量重扫）
  let lastTextCheck = 0
  let lastReasoningCheck = 0
  let firstAt = 0 // 首个 chunk 到达时刻：genMs = 纯生成耗时（不含路由解析/建流）
  try {
    for await (const chunk of stream) {
      if (!firstAt) firstAt = Date.now()
      const u = (chunk as { usage?: { inputTokens?: number; outputTokens?: number } }).usage
      if (u && !rawUsageLogged) { rawUsageLogged = true; diagLog(`RAW usage ${JSON.stringify(u)}`) } // 探针：确认宿主透传了哪些 usage 字段
      const uc = (u as { cacheReadTokens?: number } | undefined)?.cacheReadTokens
      if (usage && u) {
        if (typeof u.inputTokens === 'number') usage.inputTokens += u.inputTokens - (usage._seen ?? 0) // 累计值取增量
        if (typeof u.outputTokens === 'number') usage.outputTokens += u.outputTokens - (usage._seenOut ?? 0)
        if (typeof uc === 'number') usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + uc - (usage._seenCache ?? 0)
        if (typeof u.inputTokens === 'number') usage._seen = u.inputTokens
        if (typeof u.outputTokens === 'number') usage._seenOut = u.outputTokens
        if (typeof uc === 'number') usage._seenCache = uc
      }
      switch (chunk.type) {
        case 'text-delta':
          text += chunk.text
          if (loopDetect && text.length - lastTextCheck >= 2048) {
            lastTextCheck = text.length
            const hit = loopDetect(text)
            if (hit) {
              if (diag) diag.loop = `${hit.kind ?? 'repetition'}@${hit.cutStart ?? text.length}`
              return text.slice(0, hit.cutStart ?? text.length) // for-await 退出即关闭底层流
            }
          }
          break
        case 'reasoning-delta':
          // Reasoning deltas are not part of the visible answer — 但留证供死循环诊断
          if (diag) {
            diag.reasoningChars += chunk.text.length
            diag.tail = (diag.tail + chunk.text).slice(-1200) // 留足尾巴：既是诊断证据，也是循环截流后"带上下文续写"的素材
          }
          if (loopDetect) {
            reasoningBuf = (reasoningBuf + chunk.text).slice(-8192)
            const totalR = diag?.reasoningChars ?? reasoningBuf.length // 增量按总量计：buffer 有上限，到顶后 length 不再涨
            if (reasoningBuf.length >= 2048 && totalR - lastReasoningCheck >= 2048) {
              lastReasoningCheck = totalR
              // 推理流放宽阈值：逐条分析时同一句收尾判语是正常文风而非死循环（pool 4→8、ngram 3→4）；text 通道维持严格默认
              // opts 必须经 resolveDetectorOptions 合并成完整配置——裸传 partial 会让检测器内部字段全 undefined 形同禁用
              const hit = loopDetect(reasoningBuf, loopDetResolve?.(REASONING_GUARD_OPTS))
              if (hit) throw new RssServiceError(`LLM reasoning loop detected: ${hit.kind ?? '?'} — ${hit.detail ?? ''}; ev="${(hit.evidence ?? '').slice(0, 80).replace(/\s+/g, ' ')}" (reasoning ${totalR} chars)`)
            }
          }
          break
        case 'finish':
          if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
            throw new RssServiceError(
              `LLM call failed: ${chunk.reason.kind}: ${chunk.reason.failure.message} (${chunk.reason.failure.code})`,
            )
          }
          break
        default:
          break
      }
    }
  } catch (e) {
    if (diag) { diag.partial = text; diag.genMs = firstAt ? Date.now() - firstAt : 0 }
    throw e
  }
  if (diag) diag.genMs = firstAt ? Date.now() - firstAt : 0
  if (text.trim() === '') {
    const d = diag ? ` (reasoning ${diag.reasoningChars} chars${diag.tail ? `, tail: "${diag.tail.slice(-160).replace(/\s+/g, ' ')}"` : ''})` : ''
    throw new RssServiceError(`LLM returned an empty completion${d}`)
  }
  return text
}

// ---- 全局 LLM 并发信号量 ----
// 所有 generateText 调用收口排队：日报/快报/翻译/评分/判定/专题共用一条模型通道。
// 上限经 getter 实时读取（改设置即生效）；超额调用 FIFO 排队，等待期 signal 可中断不占槽。
let llmSlots = 0
const llmQueue: Array<{ tag: string; purpose?: string; wake: () => void }> = []
const llmRunning: Array<{ tag: string; purpose?: string }> = []
const llmRunByTag = new Map<string, number>()
let llmConcurrencyFn: () => number = () => 1
export function setLlmConcurrency(fn: () => number): void { llmConcurrencyFn = fn }
const llmLimit = () => Math.max(1, Math.min(8, Math.floor(llmConcurrencyFn() || 1)))
// abort 冷却：在飞 fetch 被中止后 undici 拆除 socket 是异步竞态——立刻向同一 origin 连接池
// 发新请求，writeH1 会把写排进垂死 socket（setTypeOfService EINVAL 直接崩宿主进程）。
// 中止时刻打点，冷却期内拿槽「先同步占槽、延后兑现」：HTTP 推迟到 socket 拆完，计数语义不变。
let lastLlmAbortAt = 0
const LLM_ABORT_COOLDOWN_MS = 250
const llmAbortCooldownLeft = () => Math.max(0, LLM_ABORT_COOLDOWN_MS - (Date.now() - lastLlmAbortAt))
const noteLlmAbort = (): void => { lastLlmAbortAt = Date.now() }
const bumpRunTag = (tag: string, d: number) => {
  const n = (llmRunByTag.get(tag) ?? 0) + d
  if (n <= 0) llmRunByTag.delete(tag); else llmRunByTag.set(tag, n)
}
function releaseLlmSlot(): void {
  llmSlots = Math.max(0, llmSlots - 1)
  llmQueue.shift()?.wake() // 有等待者唤醒一个（其内部自增槽位）
}
function acquireLlmSlot(signal: AbortSignal | undefined, tag: string, purpose?: string): Promise<() => void> {
  const grant = (): (() => void) => {
    llmSlots++
    const runEntry = { tag, purpose }
    llmRunning.push(runEntry)
    bumpRunTag(tag, 1)
    return () => {
      const i = llmRunning.indexOf(runEntry)
      if (i >= 0) llmRunning.splice(i, 1)
      bumpRunTag(tag, -1); releaseLlmSlot()
    }
  }
  // 槽位已同步预留，兑现按冷却延后；冷却期 signal 中止→释放预留槽并 reject（不白占坑）
  const deferred = (release: () => void): Promise<() => void> => {
    const wait = llmAbortCooldownLeft()
    if (signal?.aborted) { release(); return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')) }
    if (wait <= 0) return Promise.resolve(release)
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(release) }, wait)
      const onAbort = () => { clearTimeout(t); release(); reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted')) }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
  if (llmSlots < llmLimit()) return deferred(grant())
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')); return } // 预检后到入队前的 abort 窗口：已终止的 signal 不会再派发 abort 事件
    let done = false
    const entry = {
      tag, purpose,
      wake: () => {
        if (done) return
        done = true
        signal?.removeEventListener('abort', onAbort)
        resolve(deferred(grant()))
      },
    }
    const onAbort = () => {
      if (done) return
      done = true
      const i = llmQueue.indexOf(entry)
      if (i >= 0) llmQueue.splice(i, 1) // 仍在排队：撤出不占槽
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    llmQueue.push(entry)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
/** LLM 队列快照：tagSet 圈定「本任务」客户端 tag 集合，进度端据此区分「在执行」与「排队等锁」。
 * tagAhead = 排在本任务首个排队调用之前的调用数 + 正占着槽位的他人调用数（并发=1 时即"还要等几个调用完成"） */
export function llmQueueSnapshot(tagSet?: readonly string[]): {
  limit: number; running: number; queued: number; tagRunning: number; tagQueued: number; tagAhead: number
  /** 本任务排队中的调用明细（purpose 列表，长度===tagQueued） */
  mineQueued: string[]
  /** 前方占用明细：在飞的他人调用 + 队列里排在本任务之前的调用（长度===tagAhead） */
  ahead: string[]
} {
  let tagRunning = 0
  if (tagSet) for (const t of tagSet) tagRunning += llmRunByTag.get(t) ?? 0
  const inSet = (t: string) => !!tagSet && tagSet.includes(t)
  const tagQueued = tagSet ? llmQueue.reduce((n, e) => n + (inSet(e.tag) ? 1 : 0), 0) : 0
  const firstIdx = tagSet ? llmQueue.findIndex((e) => inSet(e.tag)) : -1
  const tagAhead = firstIdx >= 0 ? firstIdx + Math.max(0, llmSlots - tagRunning) : 0
  const purposeOf = (e: { tag: string; purpose?: string }) => e.purpose ?? e.tag
  return {
    limit: llmLimit(), running: llmSlots, queued: llmQueue.length, tagRunning, tagQueued, tagAhead,
    mineQueued: llmQueue.filter((e) => inSet(e.tag)).map(purposeOf),
    ahead: [
      ...llmRunning.filter((e) => !inSet(e.tag)).map(purposeOf),
      ...(firstIdx >= 0 ? llmQueue.slice(0, firstIdx).map(purposeOf) : []),
    ],
  }
}

// ---- 调用耗时统计：按 purpose 分桶 EMA + 全局兜底（计时含等锁排队——并发=1 时这才是真实墙钟成本） ----
// EMA 经 durPersist 落到 store.meta：重启后首轮 LLM 调用完成前 ETA 即可估值——否则冷启动必然空估
export interface LlmDurState { global?: number; byPurpose?: Record<string, number> }
const llmDurEma = new Map<string, number>()
let llmDurGlobal: number | undefined
let durPersist: { save?: (s: LlmDurState) => void } | null = null
const LLM_EMA_A = 0.4
/** 某类调用的滑动平均耗时 ms；该桶无样本退全局均值，再无样本 undefined（前端据此显示「估算中」） */
export function llmCallAvgMs(purpose?: string): number | undefined {
  if (purpose) {
    const v = llmDurEma.get(purpose)
    if (v != null) return v
  }
  return llmDurGlobal
}
export function setLlmDurPersistence(p: { save?: (s: LlmDurState) => void } | null): void { durPersist = p }
/** 灌回持久化的 EMA——插件启动 store.load() 完成后调用 */
export function setLlmDurState(s: LlmDurState | undefined): void {
  if (!s) return
  if (typeof s.global === 'number' && Number.isFinite(s.global) && s.global > 0) llmDurGlobal = s.global
  for (const [k, v] of Object.entries(s.byPurpose ?? {})) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) llmDurEma.set(k, v)
  }
}
function recordLlmMs(purpose: string | undefined, ms: number): void {
  llmDurGlobal = llmDurGlobal == null ? ms : llmDurGlobal * (1 - LLM_EMA_A) + ms * LLM_EMA_A
  if (purpose) llmDurEma.set(purpose, llmDurEma.has(purpose) ? llmDurEma.get(purpose)! * (1 - LLM_EMA_A) + ms * LLM_EMA_A : ms)
  durPersist?.save?.({ global: llmDurGlobal, byPurpose: Object.fromEntries(llmDurEma) }) // 写 meta 内存对象；落盘随下一次 store.save()
}

/** {@link LlmClient} backed by the harness `ctx.llm` streaming service. */
export class DshLlmClient implements LlmClient {
  private readonly llm: LlmRuntime
  private readonly route: DshLlmRoute
  private readonly log: LogSink
  private readonly idleTimeoutMs: number
  private readonly tag: string
  private resolution?: { provider: string; model: string }
  /** 模型暴露的 reasoning effort 档位（随路由一次性探测）：undefined=未探测 null=模型无档位 */
  private efforts?: readonly ReasoningEffortId[] | null
  /** 本 client 生命周期内的累计 token 用量（pipeline 每次 digest 新建实例 → 即单次日报用量） */
  readonly usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; _seen?: number; _seenOut?: number; _seenCache?: number } = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }

  constructor(llm: LlmRuntime, route: DshLlmRoute, log: LogSink, tag = 'llm', idleTimeoutMs = LLM_IDLE_MS) {
    this.llm = llm
    this.route = route
    this.log = log
    this.idleTimeoutMs = idleTimeoutMs
    this.tag = tag
  }

  async generateText(request: LlmTextRequest): Promise<string> {
    if (request.signal?.aborted) throw request.signal.reason instanceof Error ? request.signal.reason : new Error('aborted')
    // 全局并发锁：槽位持有覆盖 system 折叠重试（同属一次逻辑调用）
    const t0 = Date.now()
    const release = await acquireLlmSlot(request.signal, this.tag, request.purpose)
    try {
      let text: string
      try {
        text = await this.call(request)
      } catch (error) {
        // 部分本地模型（translategemma 等）chat template 不支持 system 首条——
        // 把 system 折进 user prompt 重试一次，而不是整条翻译链失败
        const reason = error instanceof Error ? error.message : String(error)
        if (request.system !== undefined && /chat template|must start with a user/i.test(reason)) {
          this.log.warn(`LLM rejected system prompt, retrying folded into user message: ${reason.slice(0, 140)}`)
          text = await this.call({ ...request, system: undefined, prompt: `${request.system}\n\n${request.prompt}` })
        } else {
          throw error
        }
      }
      recordLlmMs(request.purpose, Date.now() - t0) // 仅成功入表：失败/中止的截断耗时不污染均值
      return text
    } finally {
      release()
    }
  }

  /** 把请求的 effort 意图映射到模型实际暴露的档位：精确匹配优先；
   *  'off'＝优先选关断义档位（off/none/disabled 类命名），无则取最低档近似关断；
   *  'min'/'max' 意图词取最低/最高档（efforts 按 least→greatest 排序）。模型没声明档位、
   *  或请求档位无匹配——丢弃并一次性告警（优雅降级照常调用），绝不传不支持的档位让 adapter 拒掉。 */
  private async resolveEffort(requested: string | undefined, route: { provider: string; model: string }, signal?: AbortSignal): Promise<ReasoningEffortId | undefined> {
    if (requested === undefined) return undefined
    if (this.efforts === undefined) {
      // signal 透传：探测发生在 attempt/timeout 信号构建之前，挂起的探测不能被调用方中断会卡住整条调用
      const info = await this.llm.resolveModelInfo?.(route.provider, route.model, signal).catch(() => undefined)
      this.efforts = info?.reasoning?.efforts?.map((e) => e.id) ?? null
      if (this.efforts !== null && this.efforts.length === 0) this.efforts = null
    }
    const list = this.efforts
    // 按路由全局一次性告警：单条调用类调用方（translateItemCore 等）每条新建 client，
    // 实例级标记会让"模型没声明档位"每翻一条刷一行 warn——几千条/天的量
    const warn = (msg: string): void => {
      const key = `${route.provider}/${route.model}`
      if (effortWarnedRoutes.has(key)) return
      effortWarnedRoutes.add(key)
      this.log.warn(msg)
    }
    if (!list?.length) {
      warn(`model ${route.provider}/${route.model} exposes no reasoning efforts — ignoring requested effort "${requested}"`)
      return undefined
    }
    const exact = list.find((id) => (id as string) === requested)
    if (exact !== undefined) return exact
    // 意图词按档位序解析——efforts 按 least→greatest 排列，与具体 provider/模型解耦
    if (/^(off|none|no_?think(ing)?|disabled?|false)$/i.test(requested)) {
      // 优先真关断档（off/none 类命名），没有这类档位的模型退最低档——"尽力关断"
      return list.find((id) => /^(off|none|no_?think(ing)?|disabled?)$/i.test(id as string)) ?? list[0]
    }
    if (/^(minimal|min|least|lowest|low)$/i.test(requested)) return list[0]
    if (/^(max|highest|high)$/i.test(requested)) return list[list.length - 1]
    warn(`model ${route.provider}/${route.model} has no effort "${requested}" (supports ${list.join('/')}) — ignoring`)
    return undefined
  }

  private async call(request: LlmTextRequest): Promise<string> {
    let route: { provider: string; model: string }
    try {
      route = this.resolution ??= await resolveDshRoute(this.llm, this.route)
    } catch (e) {
      // 路由解析失败（UNKNOWN_MODEL/无 provider 等）也要留痕——记的是配置的路由而非解析结果
      devLogRecord({
        tag: this.tag, purpose: request.purpose, ts: localIso(new Date()), ok: false, stage: 'resolve-route',
        provider: this.route.provider || undefined, model: this.route.model || undefined,
        system: capField(request.system), prompt: capField(request.prompt),
        error: e instanceof Error ? e.message : String(e),
      })
      throw e
    }
    this.log.info(`LLM summary via provider=${route.provider} model=${route.model}`)
    const reasoningEffort = await this.resolveEffort(request.reasoningEffort, route, request.signal)
    let lastReasoning = 0
    let lastTail = ''
    const attempt = async (maxTokens: number | undefined, promptSuffix = ''): Promise<string> => {
      // timeoutMs 按次生效：计时起点是本次尝试——排队等锁与空回复重试都不互吃预算
      const req: LlmTextRequest = { ...request, maxTokens, prompt: request.prompt + promptSuffix }
      if (req.timeoutMs) {
        req.signal = AbortSignal.any([...(req.signal ? [req.signal] : []), AbortSignal.timeout(req.timeoutMs)])
      }
      const message = createUserMessage({
        content: [{ type: 'text', text: req.prompt }],
        source: { kind: 'user' },
      })
      const stream = this.llm.stream({
        provider: route.provider,
        model: route.model,
        messages: [message],
        ...(req.system !== undefined ? { system: req.system } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        maxTokens: req.maxTokens,
        temperature: req.temperature,
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
      })
      const diag: CollectDiag & { loop?: string } = { reasoningChars: 0, tail: '' }
      const loopDetect = loopGuardOn() ? await loadLoopDetect(this.log) : null
      const t0 = Date.now()
      const u0in = this.usage.inputTokens, u0out = this.usage.outputTokens
      const base = {
        tag: this.tag, purpose: req.purpose, provider: route.provider, model: route.model,
        system: capField(req.system), prompt: capField(req.prompt),
      }
      try {
        const text = await collectText(idleWatch(stream, this.idleTimeoutMs, this.log), this.usage, diag, loopDetect ?? undefined)
        lastReasoning = diag.reasoningChars
        const ms = Date.now() - t0
        const rs = diag.reasoningChars ? ` reasoning=${diag.reasoningChars}c` : ''
        if (diag.loop) this.log.warn(`LLM output loop cut: ${diag.loop}`)
        this.log.info(`LLM done: ${text.length} chars${rs ? `,${rs}` : ''}, ${Math.round(ms / 1000)}s`)
        diagLog(`ok ${route.provider}/${route.model} text=${text.length}c${rs} in=${this.usage.inputTokens} out=${this.usage.outputTokens} ms=${ms}`)
        const din = this.usage.inputTokens - u0in, dout = this.usage.outputTokens - u0out
        const genMs = diag.genMs ?? 0
        devLogRecord({
          ...base, ts: localIso(new Date()), ok: true, ms, genMs,
          in: din, out: dout,
          tokPerSec: genMs > 0 && dout > 0 ? Math.round(dout / (genMs / 1000)) : undefined,
          response: capField(text), reasoningChars: diag.reasoningChars || undefined,
        })
        return text
      } catch (e) {
        lastReasoning = diag.reasoningChars
        lastTail = diag.tail
        if (req.signal?.aborted) noteLlmAbort() // 在飞请求中止→冷却打点：后续新 LLM 请求等 socket 拆完再发
        const tail = diag.tail ? ` tail="${diag.tail.slice(-200).replace(/\s+/g, ' ')}"` : ''
        diagLog(`FAIL ${route.provider}/${route.model} reasoning=${diag.reasoningChars}c ms=${Date.now() - t0} err="${e instanceof Error ? e.message : String(e)}"${tail}`)
        const din = this.usage.inputTokens - u0in, dout = this.usage.outputTokens - u0out
        const genMs = diag.genMs ?? 0
        devLogRecord({
          ...base, ts: localIso(new Date()), ok: false, ms: Date.now() - t0, genMs,
          in: din, out: dout,
          tokPerSec: genMs > 0 && dout > 0 ? Math.round(dout / (genMs / 1000)) : undefined,
          response: capField(diag.partial), error: e instanceof Error ? e.message : String(e),
          reasoningChars: diag.reasoningChars || undefined,
        })
        throw e
      }
    }
    try {
      return await attempt(request.maxTokens)
    } catch (e) {
      const emsg = e instanceof Error ? e.message : String(e)
      // 推理模型空补全自救：reasoning>0 的空输出＝思考吃光预算（summarizer 有同款翻倍重试，这里收口到所有调用）
      const boost = retryBudgetForEmpty(request.maxTokens, lastReasoning, emsg)
      if (boost != null) {
        this.log.warn(`LLM empty completion after ${lastReasoning}c reasoning — retry with maxTokens ${request.maxTokens ?? 'default'}→${boost}`)
        return await attempt(boost)
      }
      // 推理被死循环检测截流：分析成果在尾巴里——折回 prompt 让它跳过逐条分析直接收尾
      const cont = reasoningContinuation(request, lastReasoning, lastTail, emsg)
      if (cont != null) {
        this.log.warn(`LLM reasoning loop cut at ${lastReasoning}c — retry with analysis tail folded into prompt`)
        return await attempt(cont.maxTokens, cont.suffix)
      }
      throw e
    }
  }
}
/** 推理模型空补全重试预算：reasoning>0 的空输出＝思考吃光预算——+12K 封顶 24K 给足二次机会；无 reasoning 的空输出是另一种病（prompt/服务问题），不放大 */
function retryBudgetForEmpty(maxTokens: number | undefined, reasoningChars: number, message: string): number | undefined {
  if (reasoningChars <= 0 || !/empty completion/i.test(message)) return undefined
  const next = Math.min(24_576, (maxTokens ?? 4096) + 12_288)
  return next > (maxTokens ?? 0) ? next : undefined
}

/** 推理被检测器判死循环截流的续写方案：截流≠没干活——reasoning 尾巴里存着已完成的逐条分析，
 *  折回 prompt 让它跳过分析直接给最终输出；预算 +8K（输出+残留思考），素材尾取 1K 防再次复读。 */
function reasoningContinuation(request: LlmTextRequest, reasoningChars: number, tail: string, message: string): { maxTokens: number; suffix: string } | undefined {
  if (!/reasoning loop detected/i.test(message) || reasoningChars < 2048 || tail.length < 64) return undefined
  const excerpt = tail.slice(-1000).replace(/\s+/g, ' ').trim()
  return {
    maxTokens: Math.min(24_576, (request.maxTokens ?? 4096) + 8_192),
    suffix: `\n\n【续写指令】你之前已对本题做过详细分析，分析末尾片段如下：\n"${excerpt}"\n分析阶段已结束——不要再逐条分析或复述素材，直接输出最终答案。`,
  }
}

/** effort 降级告警去重（provider/model 维度，进程级一次）：逐条翻译调用共用路由，
 *  模型未声明档位属常态配置而非故障——但用户值得知道"请求的 effort 没生效"这一事实 */
const effortWarnedRoutes = new Set<string>()

/** 系统性 LLM 错误（凭证缺失/鉴权/路由解析/连接/超时/配额限流/网关）——是"通道坏了"不是"条目坏了"。
 *  逐条队列（翻译/判定）据此熔断：连续 SYSTEMIC_STREAK 次即终止本轮，且不计条目重试次数——
 *  通道故障期逐条调用只是白白烧钱（线上曾单天 9K 次无 credential 徒劳调用）。 */
const SYSTEMIC_ERR_RE = /no credential|unauthorized|forbidden|invalid api key|incorrect api key|\b40[13]\b|\b429\b|no llm provider|lists no model|unknown.?model|resolv\w* route|insufficient|quota|rate.?limit|too many requests|econnrefused|enotfound|eai_again|econnreset|etimedout|fetch failed|socket hang up|network|timed? ?out|stream idle|before a terminal response|bad gateway|\b50[234]\b|overloaded/i
export function isSystemicLlmError(e: unknown): boolean {
  return SYSTEMIC_ERR_RE.test(e instanceof Error ? e.message : String(e))
}
/** 连续同型系统性失败熔断阈值 */
export const LLM_SYSTEMIC_STREAK = 3
/** 连续任意失败兜底熔断阈值（系统性判定漏网时仍有上限） */
export const LLM_FAIL_STREAK = 10

/** 流每块输出间隔上限：只掐"连上但不出字"的死连接；推理模型持续吐 reasoning 不受影响。 */
const LLM_IDLE_MS = 45_000

async function* idleWatch<T>(stream: AsyncIterable<T>, idleMs: number, log: LogSink): AsyncGenerator<T> {
  const it = stream[Symbol.asyncIterator]()
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const r = await Promise.race([
        it.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new RssServiceError(`LLM stream idle for ${Math.round(idleMs / 1000)}s`)), idleMs)
        }),
      ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
      if (r.done) return
      yield r.value
    }
  } catch (e) {
    log.warn(`LLM stream aborted by idle watchdog: ${e instanceof Error ? e.message : e}`)
    // 底层流在半死时 return() 也可能永不 settle——fire-and-forget，
    // 否则这个 await 本身就把调用方（评分/翻译循环）永久挂死
    try { void it.return?.()?.catch(() => {}) } catch { /* 尽力收尾 */ }
    throw e
  }
}
