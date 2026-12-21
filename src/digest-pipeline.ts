/**
 * 日报管线：候选 → 打分精选 → 逐条摘要（逐条降级）→ 整体总结（整段降级）
 * → 渲染落盘 → 标记已推 + meta.lastDigestDay。
 *
 * 铁律 2：任何一条/一段 LLM 失败只降级该处，日报永远产出。
 */

import { mkdir, writeFile, readFile, readdir, access, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { DigestDocument, DigestLanguage, FeedItem, LogSink } from './core/types.js'
import { noopLog, isStaleItem } from './core/types.js'
import type { StoreLike } from './core/store.js'
import { isSystemicLlmError, LLM_SYSTEMIC_STREAK, LLM_FAIL_STREAK } from './dsh-llm.js'
import type { LlmClient } from './summarizer.js'
import { summarize } from './summarizer.js'
import type { SummarizableItem } from './summarizer.js'
import { renderDigest, digestFileName, safeLinkUrl } from './digest.js'
import { scoreAndSelect } from './core/scorer.js'
import type { Prefs } from './core/scorer.js'
import { zonedDayKey, zonedDayBounds } from './core/time.js'
import { effectiveSources } from './service.js'
import { truncateCodePoints } from './core/parser.js'

export interface DigestPipelineOptions {
  store: StoreLike
  configSources: Array<{ url: string; title?: string; category?: string; enabled?: boolean }>
  llmClient?: LlmClient
  llmEnabled: boolean
  summaryEnabled: boolean
  summaryMaxItems: number
  summaryConcurrency: number
  summaryMaxLength: number
  /** LLM 单次调用超时（流挂起兜底，防 digestRunning 闩锁） */
  llmTimeoutMs: number
  /** 外部取消信号（「停止生成」）；与 llmTimeoutMs 合并为任一触发即停 */
  signal?: AbortSignal
  /** 指定生成的目标日（yyyy-mm-dd），缺省按 now 所在日 */
  day?: string
  /** 订阅分类（缺省/空=全部订阅）；不在表内的 topic 不进日报候选池 */
  subscribedTopics?: string[]
  /** 日报补评无分候选（存量/评分失败兜底），默认 true */
  rescoreMissing?: boolean
  /** 翻译用 LLM client（translateLlm 路由）；存在时对英文条目生成中英对照译文 */
  translateClient?: LlmClient
  /** 自动翻译只译标题（prefs.translateTitleOnly 透传）：译文存单行译题，摘要译文不进 LLM */
  translateTitleOnly?: boolean
  /** 每完成一条回调（done, total, stage）——stage: cluster/score/summaries/translate/finishing，进度上报用；阶段入口先发 (0,N,stage) 让 ETA 立即可算 */
  onItemDone?: (done: number, total: number, stage?: string) => void
  /** LLM maxTokens（config 透传，不再用 summarizer 内算值） */
  llmMaxTokens: number
  digestItems: number
  perTopicLimit: number
  digestMaxLength: number
  language: DigestLanguage
  timezone: string
  digestsDir: string
  prefs?: Prefs
  log?: LogSink
  now?: Date
  /** 候选池 = 该日报日终点前最近 N 小时抓取的条目；0=不限。缺省 72h——
      全库无界会让高 llmScore 旧条目按分数永久霸榜（旧闻混入日报的根因） */
  candidateHours?: number
  /** 重推窗口（天）：digestedDay 距今 N 天内（含今天）的条目不再入候选池；缺省 3。
      digestedDay 只标"入选日"，不排除会让昨日入选条目次日原样回炉 */
  redigestDays?: number
  /** 跨日降权的窗口天数（dedupe.windowDays；0=不罚） */
  penaltyWindowDays?: number
  /** force 重跑：纳入当日已推条目重算（news_regen /api/digest-run force 语义） */
  force?: boolean
  /** 候选池上限（SQL 直取，默认 50000）：窗口不再是数据边界——高摄入下全天未消化条目
      都该进评分视野；超上限按 fetchedAt 倒序取最新（旧条目饿死与旧窗口语义一致） */
  candidateMax?: number
  /** P1 抓取后评分进度回调（done,total=已处理块覆盖/待评条数）——fetch-progress 的 score 段用 */
  onScoreProgress?: (done: number, total: number) => void
  /** v2：LLM 评分候选池上限（启发式粗排后取前 N）；0=关闭用纯启发式 */
  llmScoreCandidates?: number
  /** v2：LLM 评分入选阈值（1-10），评过分的低于此值不入选 */
  minLlmScore?: number
  /** v2：同题新闻合并去重（标题 token 重叠聚类） */
  dedupeStories?: boolean
  /** v2：分类→输出指令映射（覆盖内置默认） */
  categoryPrompts?: Record<string, string>
}

/** 中文展示题：aiTitle（日报重写题）→ 译文首行（抓取期译题）→ 原标题（专题管线复用） */
export function zhTitleOf(item: FeedItem): string {
  const tl = (item.state?.translation || '').trim()
  const nl = tl.indexOf('\n')
  return item.aiTitle || (tl ? (nl > 0 ? tl.slice(0, nl) : tl).trim() : '') || item.title
}

/** tmp+rename 原子写：kill/插件重载落在写窗口不留截断日报/快报（22:18 事故实证——topic 侧早已同款） */
const writeFileAtomic = async (file: string, data: string): Promise<void> => {
  const tmp = `${file}.tmp`
  await writeFile(tmp, data, 'utf8')
  await rename(tmp, file)
}

/** feed 可控的 topic/源名/标签进 markdown 前的结构符消毒：mdLite 无反斜杠转义，
 *  空白折叠 + 剥掉 []()——否则 [x](url) 原样成链（标题结构/链接注入）。 */
const mdTopic = (t: unknown): string => String(t ?? '').replace(/[\s[\]()]+/g, ' ').trim()

/** 日报候选默认时间界（小时）：未配置 candidateHours 时按"近 3 天抓取"收口 */
const DEFAULT_CANDIDATE_HOURS = 72
/** 重推窗口默认（天）：digestedDay 在近 N 天内的条目不再入候选 */
const DEFAULT_REDIGEST_DAYS = 3

function toSummarizable(item: FeedItem, sourceTitle: string): SummarizableItem {
  return {
    title: zhTitleOf(item),
    link: item.link,
    summary: item.summary,
    content: item.content,
    sourceTitle,
    topic: item.topic,
    hour: (item.fetchedAt || '').slice(11, 16),
    publishedAt: item.publishedAt,
  }
}

/** 外文判定：非汉字"词"（连续非汉字字母串，拉丁/谚文/假名/西里尔等）≥3 个且数量
 *  超过汉字数才算外文——分母是 外文词数+汉字数，即词级占比 >50%。
 *  按词而非字母计数：产品名「Ultrafast」是 1 个词而非 9 个字母，中文标题夹带
 *  型号/产品名（GPT-6.2 Astra、Windows 8GB）不会再被字母数放大成"外文"。 */
export function textLooksForeign(text: string): boolean {
  const t = text.replace(/https?:\/\/\S+|www\.\S+/g, ' ')
  const han = (t.match(/\p{Script=Han}/gu) || []).length
  const words = (t.replace(/\p{Script=Han}/gu, ' ').match(/\p{L}+/gu) || []).length
  return words >= 3 && words > han
}

/** 自动翻译单条重试上限：达上限后快报/日报不再自动重试（手动「译」/积压重扫同款口径）——
 *  此前失败条目每次快报运行都白撞一遍，同一批坏条目一天可被重试几十次。 */
export const MAX_TRANSLATE_RETRIES = 3

/** 逐条翻译：外文条目调翻译模型写 state.translation（'标题\n\n正文'），日报渲染中英对照。 */
async function translateItems(items: FeedItem[], client: LlmClient, opts: Partial<Pick<DigestPipelineOptions, 'summaryConcurrency' | 'llmTimeoutMs' | 'signal' | 'onItemDone' | 'log' | 'translateTitleOnly'>>): Promise<void> {
  const targets = items.filter((i) => textLooksForeign(i.title + (i.summary || '')) && (i.state.translationRetries ?? 0) < MAX_TRANSLATE_RETRIES)
  const queue = [...targets]
  let done = 0
  let stopped = false // 熔断标记：置位后各 worker 取完在飞条即退出
  let systemicStreak = 0 // 连续系统性失败（凭证/路由/连接）：达阈值终止本轮，不扣条目重试次数
  let failStreak = 0 // 连续任意失败兜底
  if (targets.length) opts.onItemDone?.(0, targets.length, 'translate') // 入口即报：上一阶段 stale ETA 不外溢，本阶段 EMA 立刻可估
  const workers = Array.from({ length: Math.max(1, opts.summaryConcurrency ?? 2) }, async () => {
    for (;;) {
      if (opts.signal?.aborted || stopped) return
      const item = queue.shift()
      if (!item) return
      try {
        // translateTitleOnly（prefs 透传）：只译题——入/出 token 各砍 ~70%/90%；译文存单行
        const text = await client.generateText(opts.translateTitleOnly ? {
          system: '你是翻译助手。把给定新闻标题翻译成简体中文。只输出译题一行，不要解释。',
          prompt: `标题：${item.title}`,
          maxTokens: 256,
          reasoningEffort: 'off',
          purpose: 'translate',
          signal: opts.signal,
          timeoutMs: opts.llmTimeoutMs ?? 30_000,
        } : {
          system: '你是翻译助手。把给定新闻标题和摘要翻译成简体中文，严格按此格式输出两行：\n标题：<译题>\n正文：<译文>\n只输出译文，不要解释。',
          prompt: `标题：${item.title}\n\n正文：${item.summary || item.title}`,
          maxTokens: 2048, // 推理模型 reasoning 计入输出预算——1200 曾被思考吃光产出空回复
          reasoningEffort: 'off', // 翻译禁用推理——无关断档则取最低档近似
          purpose: 'translate',
          signal: opts.signal,
          timeoutMs: opts.llmTimeoutMs ?? 30_000,
        })
        if (opts.translateTitleOnly) {
          item.state.translation = (text.split('\n').find((l) => l.trim()) ?? text.trim()).replace(/^标题[:：]\s*/, '').trim()
        } else {
          const m = text.match(/标题：\s*([^\n]+)\n+(?:[\s\S]*?)正文：\s*([\s\S]+)/)
          item.state.translation = m ? `${m[1].trim()}\n\n${m[2].trim()}` : text.trim()
        }
        delete item.state.translationError
        delete item.state.translationRetries // 成功即重置——此前满限的条目（换模型后）可重新进入自动翻译
        systemicStreak = 0; failStreak = 0
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        item.state.translationError = msg
        failStreak += 1
        if (isSystemicLlmError(e)) {
          systemicStreak += 1 // 通道故障不是条目的错：不消耗重试次数，但连续即熔断本轮
          if (systemicStreak >= LLM_SYSTEMIC_STREAK) {
            stopped = true
            opts.log?.warn?.(`translate aborted: ${systemicStreak} consecutive systemic failures (last: ${msg.slice(0, 140)})`)
          }
        } else {
          systemicStreak = 0
          item.state.translationRetries = (item.state.translationRetries ?? 0) + 1
          if (failStreak >= LLM_FAIL_STREAK) {
            stopped = true
            opts.log?.warn?.(`translate aborted: ${failStreak} consecutive failures (last: ${msg.slice(0, 140)})`)
          }
        }
      }
      done++
      opts.onItemDone?.(done, targets.length, 'translate')
    }
  })
  await Promise.all(workers)
}

/** v2 分类输出指令默认表：不同内容类型给不同的处理角度（Horizon profiles 轻量版）。 */
const DEFAULT_CAT_PROMPTS: Record<string, string> = {
  '国际': '这件事为什么重要、影响谁',
  '财经': '这件事为什么重要、影响谁',
  '社会·人文': '这件事为什么重要、影响谁',
  '开发': '对从业者有什么用、能直接带走什么',
  '科技': '对从业者有什么用、能直接带走什么',
  'AI': '对从业者有什么用、能直接带走什么',
  '科学': '发现了什么、证据强度如何',
  '产品': '是什么、面向谁、谁会买单',
  '综合': '核心信息是什么、价值何在',
}

/** 偏好提示段：调教权重→特别关注、banned→屏蔽（注入评分 system prompt）。 */
function buildPrefsHint(prefs?: DigestPipelineOptions['prefs']): string {
  if (!prefs) return ''
  const top = [...Object.entries(prefs.topics ?? {}), ...Object.entries(prefs.keywords ?? {})]
    .filter(([, w]) => w > 1.1).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => k)
  const banned = (prefs.bannedKeywords ?? []).slice(0, 10)
  const parts: string[] = []
  if (top.length) parts.push(`用户特别关注：${top.join('、')}——相关条目可上调 1-2 档`)
  if (banned.length) parts.push(`用户明确屏蔽：${banned.join('、')}——命中建议 ≤2 分`)
  return parts.length ? `\n${parts.join('\n')}` : ''
}

/** 单块评分核心：一次批量调用给 items 打 llmScore/tags；返回评出条数（失败 0）。 */
async function scoreChunk(
  chunk: FeedItem[],
  client: LlmClient,
  opts: Pick<DigestPipelineOptions, 'llmTimeoutMs' | 'llmMaxTokens' | 'signal' | 'prefs'>,
  log: LogSink,
): Promise<number> {
  try {
    const text = await client.generateText({
      system: '你是新闻价值评审。按该条目所属领域的价值分档打分：9-10 突破（领域内原创深度/重大版本/行业变革）；7-8 高值（重要进展值得即读）；5-6 有趣（增量/教程/值得关注）；3-4 低优先（例行更新/软文）；0-2 噪声（垃圾/标题党）。不要奖励夸张标题；区分厂商宣称与已交付能力。并给每条 2-4 个主题标签。'
        + buildPrefsHint(opts.prefs)
        + ' 只输出 JSON 数组 [{"i":序号,"s":分数,"r":"10字内理由","t":["标签"]}]，不要解释。',
      prompt: chunk.map((it, idx) => `${idx + 1}. [${it.topic || '综合'}] ${it.title}`).join('\n'),
      maxTokens: opts.llmMaxTokens,
      reasoningEffort: 'off', // 评分禁用推理——机械 JSON 任务，推理 token 曾占输出大头
      purpose: 'score',
      signal: opts.signal,
      timeoutMs: opts.llmTimeoutMs,
    })
    const m = text.match(/\[[\s\S]*\]/)
    const arr: Array<{ i: number; s: number; r?: string; t?: string[] }> = m ? JSON.parse(m[0]) : []
    let n = 0
    for (const e of arr) {
      const it = chunk[Number(e.i) - 1]
      if (it && typeof e.s === 'number' && e.s >= 1 && e.s <= 10) {
        const stale = isStaleItem(it)
        it.llmScore = stale ? Math.min(e.s, 4) : e.s // 旧闻降权：压到快报/日报入选线下
        // LLM 输出消毒：理由/标签会进快报 meta 行与日报正文——压平空白防换行注入结构、限长防行爆炸
        const reason = e.r === undefined ? '' : String(e.r).replace(/\s+/g, ' ').trim().slice(0, 60)
        if (reason) it.llmReason = reason
        const lt = (Array.isArray(e.t) ? e.t : []).map((t) => String(t).replace(/\s+/g, '')).filter((t) => t.length > 0 && t.length <= 24).slice(0, 4)
        if (lt.length || stale) it.tags = [...(stale ? ['旧闻'] : []), ...lt].slice(0, 4)
        n += 1
      }
    }
    log.info(`llmScore: ${n}/${chunk.length} items scored`)
    return n
  } catch (e) {
    log.warn(`scoreChunk failed: ${e instanceof Error ? e.message : e}`)
    return 0
  }
}

/** v2 LLM 评分：启发式粗排 top N 批量打分 [{i,s,r}]；覆盖过半才有效（回退启发式）。 */
async function llmScoreItems(
  items: FeedItem[],
  client: LlmClient,
  opts: DigestPipelineOptions,
  log: LogSink,
): Promise<boolean> {
  const top = items.filter((i) => (i.score ?? 0) > -0.5).slice(0, opts.llmScoreCandidates ?? 40)
  if (!top.length) return false
  const n = await scoreChunk(top, client, opts, log)
  return n >= Math.ceil(top.length / 2) // 覆盖过半才算数——只评出几条会误杀未评条目
}

/** P1 抓取后评分：本轮新条目本批去重 → 分块批量评分（无分跳过幂等）；返回评出条数。 */
export async function scoreNewItems(
  items: FeedItem[],
  client: LlmClient,
  opts: Pick<DigestPipelineOptions, 'llmTimeoutMs' | 'llmScoreCandidates' | 'llmMaxTokens' | 'signal' | 'prefs' | 'onScoreProgress'> & { shouldPause?: () => boolean },
  log: LogSink,
): Promise<number> {
  const fresh = items.filter((i) => i.llmScore == null && !i.state.hidden)
  if (!fresh.length || (opts.llmScoreCandidates ?? 40) <= 0) return 0 // 0=关闭评分
  dedupeStories(fresh) // 本批 Jaccard 去重：dupOf 不送评分省 token；跨批同题日报时再并
  const scorable = fresh.filter((i) => !i.dupOf)
  const chunkSize = Math.max(1, opts.llmScoreCandidates ?? 40)
  const maxChunks = 50 // 防洪：单轮最多 50 块
  let scored = 0
  for (let i = 0; i < scorable.length && i / chunkSize < maxChunks; i += chunkSize) {
    if (opts.signal?.aborted) break
    if (opts.shouldPause?.()) break // 协作式让位：进峰即停——已评块保留，未评的 llmScore==null 下轮幂等续评
    scored += await scoreChunk(scorable.slice(i, i + chunkSize), client, opts, log)
    opts.onScoreProgress?.(Math.min(i + chunkSize, scorable.length), scorable.length)
  }
  if (scorable.length > maxChunks * chunkSize) log.warn(`scoreNewItems truncated: ${scorable.length} items > ${maxChunks} chunks`)
  return scored
}

/** P8 时段快报/自定义快报：高分条目按领域分组追加/覆盖 `## HH:mm <节名>` 节（缺省 {day}-hourly.md）。 */
export async function appendHourlyBrief(opts: {
  items: FeedItem[]
  sourcesById: Map<string, { title: string; summarize?: boolean; stream?: boolean; translate?: boolean; brief?: boolean; digest?: boolean }>
  day: string
  time: string // "HH:mm"
  minScore: number
  digestsDir: string
  llmClient?: LlmClient
  translateClient?: LlmClient
  summaryConcurrency?: number
  signal?: AbortSignal
  onItemDone?: (done: number, total: number, stage?: string) => void
  llmTimeoutMs?: number
  llmMaxTokens?: number
  /** 实段写入后回调（时段摘要, 入选数）；0 入选的空时段说明不触发 */
  onBrief?: (brief: string, count: number) => void
  /** 高峰快报：跳过入选条目的翻译步（标题按原文进快报，低峰不补译——由 autoTranslate 积压自愈） */
  noTranslate?: boolean
  /** 「自动翻译」总开关关闭时跳过翻译步——与 noTranslate 同为闸门但不打「高峰·未译」标 */
  skipTranslate?: boolean
  /** 自动翻译只译标题（prefs.translateTitleOnly 透传）——摘要译文不进 LLM */
  translateTitleOnly?: boolean
  /** 高峰快报：llmScore 未评出的条目用启发式 score×8 兜底入选（高峰不跑评分，等低峰补评） */
  heuristicScores?: boolean
  /** 槽位任务用：同刻已有快报节（峰内生成的正式节）则不重写——连概括/翻译调用一并省掉 */
  keepExisting?: boolean
  /** 自定义类型：输出文件（缺省 `{digestsDir}/{day}-hourly.md`） */
  file?: string
  /** 自定义类型：文件头（缺省 `# 时段快报 · day`） */
  head?: string
  /** 节名（缺省 '时段快报'；`## HH:mm <节名>`） */
  sectionName?: string
  /** 使用新闻源 id 集；空/未设=全部源 */
  sourceIds?: string[]
  /** 筛选关键字（标题/摘要 OR 命中）；空/未设=不筛 */
  keywords?: string[]
  /** 入文条数上限；0/未设=不限 */
  maxItems?: number
  /** 快报重点：注入概括 prompt 的侧重说明 */
  focus?: string
  /** 整段替换概括指令（BriefType.prompt 透传）；空=内置「总起+分点」模板 */
  prompt?: string
  /** 渲染行加逐条 HH:mm（按 timezone 格式化）——快讯类时序条目用 */
  itemTime?: boolean
  /** itemTime 的时区（config.timezone 透传）；空=服务器本地 */
  timezone?: string
  /** 条目来自供给器池：空 sourceIds=全池（跳过 stream 剔除——池成员由供给器定） */
  fromPool?: boolean
  log?: LogSink
}): Promise<number> {
  const log = opts.log || noopLog
  // 入选分键：正常只看 llmScore；高峰快报对未评条目回落启发式分（pickFinal 同款映射）
  const keyOf = (i: FeedItem) => i.llmScore ?? (opts.heuristicScores ? Math.min(10, Math.max(0, (i.score ?? 0) * 8)) : 0)
  const secName = opts.sectionName || '时段快报'
  // 类型过滤链：源 → 关键字 → 分数 → 条数上限（按分键倒序截断）
  let scored = opts.items.filter((i) => !i.dupOf && !i.state.hidden)
  if (opts.sourceIds?.length) { const allow = new Set(opts.sourceIds); scored = scored.filter((i) => allow.has(i.sourceId)) }
  else if (!opts.fromPool) scored = scored.filter((i) => { const s = opts.sourcesById.get(i.sourceId); return s?.stream !== true && s?.brief !== false }) // 通配快报不装 stream/brief 关闭源；池类型空 sourceIds=全池（池成员由供给器定）
  if (opts.keywords?.length) {
    const kws = opts.keywords.map((k) => k.toLowerCase())
    scored = scored.filter((i) => kws.some((k) => `${i.title}\n${i.summary ?? ''}`.toLowerCase().includes(k)))
  }
  scored = scored.filter((i) => keyOf(i) >= opts.minScore)
  if (opts.maxItems && opts.maxItems > 0 && scored.length > opts.maxItems) scored = scored.sort((a, b) => keyOf(b) - keyOf(a)).slice(0, opts.maxItems)
  const file = opts.file ?? join(opts.digestsDir, `${opts.day}-hourly.md`)
  const head = opts.head ?? `# 时段快报 · ${opts.day}\n\n`
  await mkdir(dirname(file), { recursive: true })
  let body = ''
  try { body = await readFile(file, 'utf8') } catch { /* 新文件 */ }
  if (body.startsWith(head)) body = body.slice(head.length)
  const marker = `## ${opts.time} ${secName}`
  // 行首锚定（audit-r8）：裸 indexOf 会命中条目行内的同名子串——feed 标题含
  // "## 14:00 时段快报" 时切片点落在行中，前缀被截断、文件结构损坏
  const markerAt = body.startsWith(marker) ? 0 : (() => { const i = body.indexOf(`\n${marker}`); return i < 0 ? -1 : i + 1 })()
  if (opts.keepExisting && markerAt >= 0) { // 峰内快报已是 AI 正式质量——槽位任务低峰不重写（早退连概括调用都省）
    log.info(`hourly brief ${opts.time}: 同刻已有节，keepExisting 跳过重写`)
    return 0
  }
  if (!scored.length) {
    // 空时段说明（`> ⏳` 单行）：全文至多一条。连续空档就地更新文案（累计数）；
    // 实段进来时说明被压到其下、留作最近空档的标记；再起新空档时清掉旧记录保证唯一。
    const prevTop = body.match(/^> ⏳[^\n]*/)
    const streak = prevTop ? (Number(prevTop[0].match(/已连续 (\d+) 个时段/)?.[1]) || 1) + 1 : 1
    const note = streak > 1
      ? `> ⏳ 截至 ${opts.time}，已连续 ${streak} 个时段无 ≥${opts.minScore} 分新条目。`
      : `> ⏳ ${opts.time} 时段无 ≥${opts.minScore} 分新条目，跳过。`
    body = body.replace(/^> ⏳[^\n]*\n?/gm, '').replace(/^\n+/, '')
    await writeFileAtomic(file, head + note + '\n\n' + body)
    log.info(`hourly brief ${opts.time}: 0 入选，空时段说明（连续 ${streak} 个）`)
    return 0
  }
  // 快报生成时补翻入选外文条目：isForeign 由 translateItems 内判（CJK≤50%），无译文才调；高峰快报不翻；stream 源永不翻
  if (!opts.noTranslate && !opts.skipTranslate && (opts.llmClient || opts.translateClient)) await translateItems(scored.filter((i) => { const s = opts.sourcesById.get(i.sourceId); return !i.state.translation && s?.stream !== true && s?.translate !== false }), opts.translateClient ?? opts.llmClient!, opts)
  const groups = new Map<string, FeedItem[]>()
  for (const it of [...scored].sort((a, b) => keyOf(b) - keyOf(a))) {
    const t = it.topic || '综合'
    groups.set(t, [...(groups.get(t) ?? []), it])
  }
  // 本时段总结：LLM 一句话概括（无 client→抽取式兜底）
  let brief = ''
  if (opts.llmClient) {
    try {
      // 概括指令可整段替换（BriefType.prompt）——快讯等异构条目换骨架；尾部输出规约恒在
      const instr = opts.prompt
        ?? '概括本时段新闻要点：先一句总起（主线/主题是什么），再分点列出具体事件（谁、做了什么），每点一行以 - 开头，至多 4 点，挑最重要的。'
      // prompt 行喂「领域+来源+tags+标题」——来源/栏目标签不进料，模型写不出"3源互证"类语义
      const lineOf = (it: FeedItem, i: number) => {
        const src = opts.sourcesById.get(it.sourceId)?.title ?? ''
        const tags = (it.tags ?? []).slice(0, 3).map((tg) => `#${tg}`).join(' ')
        const meta = [src, tags].filter(Boolean).join(' ')
        return `${i + 1}. [${it.topic || '综合'}]${meta ? ` ${meta}` : ''} ${zhTitleOf(it)}`
      }
      brief = (await opts.llmClient.generateText({
        system: `你是新闻快报编辑。${opts.focus ? `本快报重点：${opts.focus}。` : ''}${instr} 不要解释。`,
        prompt: scored.slice(0, 30).map(lineOf).join('\n'),
        maxTokens: Math.min(opts.llmMaxTokens ?? 4096, 4096), // 快报概括+推理思考共用预算，2K 易被吃光
        purpose: 'brief',
        signal: opts.signal,
        timeoutMs: opts.llmTimeoutMs ?? 30_000,
      })).trim() // 不压平：模型若分行输出则保留（多行逐行加 > 前缀）
    } catch (e) { log.warn(`hourly brief summary failed: ${String((e as Error)?.message || e)}`) }
  }
  // LLM 不可用/空回复时的抽取式兜底：点名 Top 标题，不再是无内容的"领域有更新"
  if (!brief) {
    // 兜底文案同样进 > 引用行渲染——标题/topic 是 feed 可控，须过 mdTopic 剥结构符防注入链接
    const tops = [...scored].sort((a, b) => keyOf(b) - keyOf(a)).slice(0, 3).map((it) => `「${mdTopic(zhTitleOf(it))}」`).join('、')
    brief = `本时段 ${scored.length} 条入选（${[...groups.keys()].slice(0, 4).map((t) => mdTopic(t) || '综合').join('、')}），要点：${tops}。`
  }

  // 逐行 > 前缀：mdLite 把连续引用行合并成一个白色卡片（保卡片底色；碎片化 bug 已修）
  // 峰内快报标按条目实况：有 LLM 评分=已评只缺译 →（高峰·未译）；纯启发式入选 →（高峰·未评未译）
  const peakSuffix = opts.noTranslate ? (scored.some((i) => i.llmScore != null) ? '（高峰·未译）' : '（高峰·未评未译）') : ''
  const lines = [`## ${opts.time} ${secName}${peakSuffix}`, '', brief.split('\n').map((l) => `> ${l}`).join('\n'), '']
  // 领域速览：有新闻才出——每域一行（条数+最高分）
  lines.push('### 领域速览', '')
  for (const [topic, list] of groups) {
    const top = Math.round(Math.max(...list.map(keyOf))) // 显示入选键：启发式入选的条目也显示其实分（取整），不再是 0
    // 与日报目录同款锚点：#### topic 标题 id 即领域名，点击走 fastScrollTo 快速跳。
    // topic 可来自 feed 分类——链接文本/锚点剥掉 markdown 结构符（mdLite 无反斜杠转义，[x](url) 会原样成链），
    // 锚点再按 mdLite id 规则剥引号类字符，与下方 #### 标题（同一 mdTopic 口径）保持一致
    const safeTopic = mdTopic(topic) || '综合'
    const anchor = safeTopic.replace(/[<>"'`]/g, '').trim()
    lines.push(`- **[${safeTopic}](#${anchor})** ${list.length} 条 · 最高 ${top} 分`)
  }
  lines.push('', '### 重要新闻', '')
  // itemTime：逐条 HH:mm（ISO 是 UTC——必须按 timezone 格式化，不能切字符串）
  const hmItem = (iso?: string) => {
    const t = iso ? Date.parse(iso) : NaN
    if (!Number.isFinite(t)) return ''
    const p = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, ...(opts.timezone ? { timeZone: opts.timezone } : {}) }).formatToParts(new Date(t))
    return `${String(Number(p.find((x) => x.type === 'hour')?.value ?? 0) % 24).padStart(2, '0')}:${p.find((x) => x.type === 'minute')?.value ?? '00'}`
  }
  for (const [topic, list] of groups) {
    lines.push(`#### ${mdTopic(topic) || '综合'}`) // 与领域速览同一消毒口径：feed 分类可注入 [x](url) 标题结构
    for (const it of list) {
      const src = mdTopic(opts.sourcesById.get(it.sourceId)?.title ?? it.sourceId) // 源标题 feed 可控——压平空白+剥结构符防换行/链接注入 meta 行
      const meta = [src, ...(it.tags ?? []).map((t) => `#${mdTopic(t).replace(/ /g, '').slice(0, 24)}`)].join(' · ') // 渲染侧再消毒：兼容修复前入库的脏值
      const zhTitle = zhTitleOf(it)
      const safeTitle = mdTopic(zhTitle) // 防 []() 破坏 markdown 链接语法（顺带折叠空白/控制符）
      const safeLink = safeLinkUrl(it.link) || '#' // 与日报同口径：http(s) 白名单+空白/括号百分号编码——弱化版会把带空格/引号的 link 截断成断链
      const tip = zhTitle.trim() !== it.title.trim() ? ` "${it.title.replace(/"/g, "'").replace(/\s+/g, ' ').trim()}"` : ''
      const itm = opts.itemTime ? `${hmItem(it.publishedAt || it.fetchedAt)} ` : ''
      const llmReason = it.llmReason ? mdTopic(it.llmReason).slice(0, 60) : '' // 渲染侧再消毒：兼容修复前入库的脏值（LLM 产出可夹带 [x](url)，走 mdLite 会成链）
      lines.push(`- **${itm}[${safeTitle}](${safeLink}${tip})**  \n  ${meta}${llmReason ? ` — ${llmReason}` : ''}`)
    }
    lines.push('')
  }
  const section = lines.join('\n').trimEnd() + '\n'
  // 幂等：同刻已存在则替换该节（到下一个 ## 或文件尾），否则插到最前（新快报在上）
  if (markerAt >= 0) {
    const rest = body.slice(markerAt + marker.length)
    const nextH = rest.indexOf('\n## ')
    body = body.slice(0, markerAt) + section + (nextH >= 0 ? rest.slice(nextH + 1) : '')
  } else {
    body = section + body
  }
  await writeFileAtomic(file, head + body)
  log.info(`hourlyBrief ${opts.time}: ${scored.length} items -> ${file}`)
  try { opts.onBrief?.(brief, scored.length) } catch { /* 通知等旁路不得影响写盘结果 */ }
  return scored.length
}

/** v2 同题合并：标题归一化后 token 重叠 >0.55 视为同一事件；合并到排序靠前的主条目，dupCount 计数。
 *  倒排索引收敛候选（audit P3）：只跟共享 ≥1 token 的已收条目比 Jaccard（交集 0 必不可能过阈），
 *  结果与全量两两对比完全一致——大候选集（日报候选上限 5 万）从 O(n²) 降到近线性。 */
export function dedupeStories(items: FeedItem[]): FeedItem[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const toks = (s: string) => {
    // CJK/拉丁边界断开：'openai发布gpt-6模型' → 'openai 发布 gpt 6 模型'
    const n = norm(s)
      .replace(/([a-z0-9])([\u4e00-\u9fff])/g, '$1 $2')
      .replace(/([\u4e00-\u9fff])([a-z0-9])/g, '$1 $2')
    const set = new Set<string>()
    for (const w of n.split(' ').filter(Boolean)) {
      if (/[\u4e00-\u9fff]/.test(w)) // CJK 段只进字符 bigram（整词几乎不重复，混进来会稀释相似度）
        for (let i = 0; i + 1 < w.length; i++) set.add(w.slice(i, i + 2))
      else set.add(w) // 拉丁/数字词原样进（单字符保留——靠数字区分 News item 1/2）
    }
    return set
  }
  const out: FeedItem[] = []
  const tokSets: Array<Set<string>> = []
  const inverted = new Map<string, number[]>() // token → out 下标
  for (const it of items) {
    const ts = toks(it.title)
    if (ts.size === 0) { out.push(it); tokSets.push(ts); continue }
    const cand = new Set<number>()
    for (const w of ts) { const l = inverted.get(w); if (l) for (const i of l) cand.add(i) }
    let hit = -1
    for (const j of [...cand].sort((a, b) => a - b)) { // 升序=与全量对比相同的"首个命中"语义
      const inter = [...ts].filter((w) => tokSets[j]!.has(w)).length
      // 真 Jaccard（交/并）：合成标题 "News item 1" vs "News item 2" → 2/4=0.5 不合并；
      // 真实同题 "OpenAI releases GPT-6" vs "OpenAI releases GPT-6 model today" → 5/6≈0.83 合并
      if (inter / (ts.size + tokSets[j]!.size - inter) > 0.55) { hit = j; break }
    }
    if (hit >= 0) { out[hit]!.dupCount = (out[hit]!.dupCount || 0) + 1; it.dupOf = out[hit]!.id }
    else {
      const ni = out.length
      out.push(it); tokSets.push(ts)
      for (const w of ts) { const l = inverted.get(w); if (l) l.push(ni); else inverted.set(w, [ni]) }
    }
  }
  return out
}

/** v2 LLM 聚类：标题不同的同事件条目（语义同题，Jaccard 抓不到）→ dupOf 合并；失败返回 false。 */
async function llmClusterItems(
  items: FeedItem[],
  client: LlmClient,
  opts: DigestPipelineOptions,
  log: LogSink,
): Promise<boolean> {
  const top = items.filter((i) => (i.score ?? 0) > -0.5).slice(0, opts.llmScoreCandidates ?? 40)
  if (top.length < 2) return false
  try {
    const text = await client.generateText({
      system: '把报道同一事件/同一主体的条目分组（措辞不同但同一件事）。只输出 JSON 数组的数组 [[序号,序号],[序号]]，无同题输出 []，不要解释。',
      prompt: top.map((it, idx) => `${idx + 1}. ${it.title}`).join('\n'),
      maxTokens: 2048, // 聚类 JSON+推理思考共用预算，800 易被吃光
      purpose: 'cluster',
      signal: opts.signal,
      timeoutMs: opts.llmTimeoutMs,
    })
    const arr = JSON.parse(text.match(/\[[\s\S]*\]/)?.[0] || 'null')
    if (!Array.isArray(arr)) return false
    for (const g of arr as unknown[]) {
      if (!Array.isArray(g)) continue
      const idxs = g.map(Number).filter((n) => n >= 1 && n <= top.length)
      if (idxs.length < 2) continue
      const keep = top[idxs[0] - 1] // 组内第一个（启发式序最靠前）为主条目
      for (const n of idxs.slice(1)) {
        const it = top[n - 1]
        if (it === keep) continue
        keep.dupCount = (keep.dupCount || 0) + 1 + (it.dupCount || 0)
        it.dupOf = keep.id
      }
    }
    return true
  } catch (e) {
    log.warn(`llmCluster failed, jaccard only: ${e instanceof Error ? e.message : e}`)
    return false
  }
}

/** v3 最终挑选：llmScore ?? 启发式 单键降序；阈值只管有分条目；perTopicLimit 软配额。 */
function pickFinal(items: FeedItem[], opts: DigestPipelineOptions): FeedItem[] {
  const minScore = opts.minLlmScore ?? 5
  // ingest 时一次写入的 llmScore 参与排序；无分条目启发式分(~0-1.2域)线性映射到 0-10 正常竞争（未评≠低分）
  const keyOf = (it: FeedItem) => it.llmScore ?? Math.min(10, Math.max(0, (it.score ?? 0) * 8))
  const ranked = [...items].sort((a, b) => (keyOf(b) - keyOf(a)) || (b.score ?? 0) - (a.score ?? 0))
  const picked: FeedItem[] = []
  const overflow: FeedItem[] = []
  // Map 而非裸对象：item.topic 来自 feed 分类——'__proto__'/'constructor' 会读到
  // Object.prototype（计数恒为对象→比较失效）且赋值被 __proto__ setter 吞掉，
  // 该主题配额永远绕过（audit-r8，与 r2 scorer 同款原型键面）
  const perTopic = new Map<string, number>()
  for (const it of ranked) {
    if ((it.score ?? 0) <= -0.5) continue // 屏蔽/隐藏
    if (it.llmScore != null && it.llmScore < minScore) continue // 评过且未达标才过滤
    const topic = it.topic || '综合'
    const tCnt = perTopic.get(topic) ?? 0
    if (opts.perTopicLimit > 0 && tCnt >= opts.perTopicLimit) { overflow.push(it); continue }
    picked.push(it)
    perTopic.set(topic, tCnt + 1)
    if (picked.length >= opts.digestItems) break
  }
  // 主题配额用完后仍不足 N：溢出项按序补齐（宁可满员不空缺——与 scoreAndSelect 原语义一致）
  for (const it of overflow) {
    if (picked.length >= opts.digestItems) break
    picked.push(it)
  }
  return picked
}

/** 逐条一句话摘要：并发受限、单条失败只写 aiSummaryError 不丢条目；summarize=false 的源跳过（用 feed 原摘要）。 */
async function itemSummaries(
  items: FeedItem[],
  sourcesById: ReadonlyMap<string, { title: string; summarize?: boolean; stream?: boolean; translate?: boolean; brief?: boolean; digest?: boolean }>,
  client: LlmClient,
  opts: DigestPipelineOptions,
): Promise<void> {
  const targets = items.filter((i) => sourcesById.get(i.sourceId)?.summarize !== false && sourcesById.get(i.sourceId)?.stream !== true).slice(0, opts.summaryMaxItems)
  const queue = [...targets]
  let done = 0
  if (targets.length) opts.onItemDone?.(0, targets.length, 'summaries') // 入口即报：total 非零 ETA 才可算（progressEta 对 total=0 返回空）
  const workers = Array.from({ length: Math.max(1, opts.summaryConcurrency ?? 2) }, async () => {
    for (;;) {
      const item = queue.shift()
      if (!item) return
      try {
        // v2：分类定制 + JSON 结构化块（bg/point/takeaway）；解析失败回退纯文本 aiSummary
        // hasOwn 兜底：item.topic 是 feed 分类——'__proto__'/'constructor' 会命中原型链
        // 继承值（对象/函数真值）混进 prompt（audit-r8，与 r2 scorer 同款口径）
        const catTopic = item.topic || ''
        const catPrompt = (opts.categoryPrompts && Object.hasOwn(opts.categoryPrompts, catTopic) ? opts.categoryPrompts[catTopic] : undefined)
          || (Object.hasOwn(DEFAULT_CAT_PROMPTS, catTopic) ? DEFAULT_CAT_PROMPTS[catTopic] : undefined)
          || DEFAULT_CAT_PROMPTS['综合']
        const text = await client.generateText({
          system: `你是资深新闻编辑。针对这条新闻重写短标题并写三块，严格只输出 JSON {"title":"重写标题（≤15词/等价短句，去标题党，保留产品名与关键变化）","summary":"核心事实：变了什么、对谁（区分厂商宣称与已交付能力，1-2句）","background":"读懂这条需要的前提概念或前情（1句）","impact":"${catPrompt}（具体后果，一句话）"}，不要解释、不要代码块围栏。`,
          prompt: `标题：${item.title}\n来源：${sourcesById.get(item.sourceId)?.title ?? item.sourceId}\n分类：${item.topic || '综合'}\n摘要：${truncateCodePoints(item.summary || item.content || '', 500)}`,
          maxTokens: opts.llmMaxTokens,
          purpose: 'item-summary',
          signal: opts.signal,
          timeoutMs: opts.llmTimeoutMs ?? 30_000,
        })
        const m = text.match(/\{[\s\S]*\}/)
        const j = m ? (JSON.parse(m[0]) as { title?: string; summary?: string; background?: string; impact?: string }) : null
        if (j && (j.summary || j.background || j.impact)) {
          if (j.title) item.aiTitle = String(j.title).slice(0, 80)
          item.aiBlocks = { summary: String(j.summary || ''), background: String(j.background || ''), impact: String(j.impact || '') }
          item.aiSummary = item.aiBlocks.summary // 列表行沿用 summary 段做一行摘要
        } else {
          const flat = text.trim()
          if (flat) item.aiSummary = truncateCodePoints(flat, opts.summaryMaxLength * 4)
          else item.aiSummaryError = 'empty response'
        }
      } catch (e) {
        item.aiSummaryError = e instanceof Error ? e.message : String(e)
      }
      done += 1
      opts.onItemDone?.(done, targets.length, 'summaries')
    }
  })
  await Promise.all(workers)
}

/** 生成并落盘当日日报；返回 DigestDocument（含 degraded/note 元数据）。 */
export async function runDailyDigest(opts: DigestPipelineOptions): Promise<DigestDocument> {
  const log = opts.log || noopLog
  const startMs = Date.now()
  const now = opts.now ?? new Date()
  const day = opts.day || zonedDayKey(now, opts.timezone || undefined)
  const sources = effectiveSources(opts.configSources, opts.store)
  const sourcesById = new Map(sources.map((s) => [s.id, s]))

  // 候选池：消化窗口外未推过 + 未隐藏；candidateHours>0（缺省 72h）时限"该日报日终点前 N 小时"抓取的条目——
  // 全库无界会让高 llmScore 旧条目按分数永久霸榜（旧闻混入日报的根因）。界按日报日而非 now：
  // 补跑/重生成历史日的日报时，候选仍落在该日的时间窗内
  const dayEndMs = Date.parse(zonedDayBounds(day, opts.timezone || undefined).before)
  const refMs = Math.min(now.getTime(), dayEndMs)
  const candHours = opts.candidateHours ?? DEFAULT_CANDIDATE_HOURS
  const cutoff = candHours > 0 ? refMs - candHours * 3600e3 : 0
  // 重推窗口（缺省 3 天）：digestedDay 距今 N 天内（含今天）的条目不再入池——
  // digestedDay 只标"入选日"，不排除会让昨日入选条目次日原样回炉。sinceDay=day-(N-1)
  const redigestDays = Math.max(1, opts.redigestDays ?? DEFAULT_REDIGEST_DAYS)
  const sinceDay = new Date(Date.parse(`${day}T00:00:00Z`) - (redigestDays - 1) * 86400e3).toISOString().slice(0, 10)
  const subs = opts.subscribedTopics
  // SQLite 路径候选走 SQL——store.items 只是内存工作集窗口（≤windowSize 条）：
  // 高摄入下当天条目远超窗口，窗口过滤会让日报漏掉大半天（静默残缺）。
  // 条件与旧内存过滤同口径：未消化(hidden 由 queryItems 内建排除)+时间界+订阅分类。
  type CandOpts = { fetchedAfter?: string; fetchedBefore?: string; excludeDigestedSince?: string; topics?: string[]; limit?: number; lite?: boolean; sort?: 'fetched'; skipTotal?: boolean }
  const st = opts.store as {
    queryItems?: (o: CandOpts) => { items: FeedItem[] }
    queryItemsChunked?: (o: CandOpts) => Promise<FeedItem[]>
    hydrateItems?: (items: FeedItem[]) => void
  }
  const hydrate = (items: FeedItem[]) => st.hydrateItems?.(items)
  // lite=true：候选物化只取轻列（无 content/aiSummary）；真正读 content 的只有
  // unscored(补评prompt)与 picked(概括输入)，挑出后 hydrate 补水。
  // chunked 优先：万级候选单条 SELECT 仍是数百 ms 同步段（启动补跑正撞首屏），分块+让渡保响应。
  const candArgs: CandOpts = {
    fetchedAfter: cutoff ? new Date(cutoff).toISOString() : undefined,
    fetchedBefore: candHours > 0 ? new Date(dayEndMs).toISOString() : undefined,
    excludeDigestedSince: opts.force ? undefined : sinceDay,
    topics: subs?.length ? [...subs] : undefined,
    limit: opts.candidateMax ?? 50_000,
    lite: true,
    sort: 'fetched',
    skipTotal: true,
  }
  const candidatesRaw: FeedItem[] = st.queryItemsChunked
    ? await st.queryItemsChunked(candArgs)
    : st.queryItems ? st.queryItems(candArgs).items
    : opts.store.items.filter((i) =>
      (opts.force || !i.digestedDay || i.digestedDay < sinceDay) && !i.state.hidden
      && (!cutoff || new Date(i.fetchedAt).getTime() >= cutoff)
      && (candHours <= 0 || new Date(i.fetchedAt).getTime() <= dayEndMs)
      && (!subs?.length || subs.includes(i.topic || '综合')), // P5 订阅分类：未订阅不进池
    )
  // stream 源（快讯类纯流）不进日报候选——在去重/评分之前就剔，避免 stream 条目
  // 在 dedupeStories 里把同题正常条目并掉（日报要留完整版不要一句话版）
  const candidates = candidatesRaw.filter((i) => { const s = sourcesById.get(i.sourceId); return s?.stream !== true && s?.digest !== false })
  // v2：启发式全量粗排 → 同题合并 → LLM 评分（可关/失败回退）→ 阈值+perTopic 挑选
  // 大候选集下各同步段（粗排/合并）插让渡点——启动补跑撞首屏时请求可插缝服务
  const tick = () => new Promise<void>((r) => setImmediate(r))
  for (const i of candidates) { i.dupCount = undefined; i.dupOf = undefined; i.aiBlocks = undefined } // 清上轮产物；llmScore/tags 是 ingest 一次性属性不清
  await tick()
  const allScored = scoreAndSelect(candidates, sourcesById, Math.max(candidates.length, 1), {
    prefs: opts.prefs,
    digestDay: day,
    now,
    perTopicLimit: 0, // 上限在 pickFinal 统一应用（LLM 评分后才有意义）
    penaltyWindowDays: opts.penaltyWindowDays,
  })
  await tick()
  let merged = (opts.dedupeStories ?? true) ? dedupeStories(allScored) : allScored
  await tick()
  if ((opts.dedupeStories ?? true) && opts.llmEnabled && opts.llmClient) {
    // LLM 语义聚类（措辞不同的同事件）；失败仅 Jaccard
    opts.onItemDone?.(0, 1, 'cluster') // 单次调用阶段：以 1 为 total，ETA 走 cluster 桶 EMA
    await llmClusterItems(merged, opts.llmClient, opts, log)
    merged = merged.filter((i) => !i.dupOf)
    opts.onItemDone?.(1, 1, 'cluster')
  }
  // P3 补评兜底：无分候选（存量/评分失败批次）补评一次，写回持久化
  let rescored: FeedItem[] = []
  if ((opts.rescoreMissing ?? true) && opts.llmEnabled && opts.llmClient && (opts.llmScoreCandidates ?? 40) > 0) {
    const unscored = merged.filter((i) => i.llmScore == null && (i.score ?? 0) > -0.5)
    if (unscored.length) {
      hydrate(unscored) // lite 候选补 content——评分 prompt 用 summary||content 兜底
      opts.onItemDone?.(0, 1, 'score')
      await llmScoreItems(unscored, opts.llmClient, opts, log)
      rescored = unscored.filter((i) => i.llmScore != null)
      opts.onItemDone?.(1, 1, 'score')
    }
  }
  const picked = pickFinal(merged, opts)
  hydrate(picked) // lite 候选补 content/aiSummary——toSummarizable 的概括输入需要正文

  // 逐条摘要（仅当有可用 LLM）；summarize=false 的源在 itemSummaries 内跳过
  if (opts.summaryEnabled && opts.llmEnabled && opts.llmClient) {
    await itemSummaries(picked, sourcesById, opts.llmClient, opts)
  }
  // 英文条目生成中英对照译文（翻译模型/缺省跟随摘要模型）；translate=false/stream 源不翻（与快报产线同源级口径）
  if (opts.llmEnabled && opts.translateClient) {
    await translateItems(picked.filter((i) => { const s = sourcesById.get(i.sourceId); return !i.state.translation && s?.stream !== true && s?.translate !== false }), opts.translateClient, opts)
  }
  // queryItems 候选是普通对象（非窗口代理）——管线写入的评分/摘要/译文不会自动标脏，
  // 小集合（补评成功+入选）手动标脏借 save() UPDATE 通道回写；dupOf/dupCount 是临时注解不回写
  ;(opts.store as { persistItems?: (i: FeedItem[]) => void }).persistItems?.([...rescored, ...picked])

  // 持续热点检测：读当日 hourly.md + briefs/{day}-*.md（自定义类型快报），统计每条在几个 ## HH:mm 节出现（≥2=持续发酵）
  try {
    const bodies: string[] = []
    try { bodies.push(await readFile(join(opts.digestsDir, `${day}-hourly.md`), 'utf8')) } catch { /* 无内置快报文件 */ }
    try {
      const bdir = join(opts.digestsDir, 'briefs')
      for (const f of await readdir(bdir)) if (f.startsWith(`${day}-`) && f.endsWith('.md')) bodies.push(await readFile(join(bdir, f), 'utf8'))
    } catch { /* 无 briefs 目录 */ }
    const sections = bodies.flatMap((hb) => hb.split(/^## \d{2}:\d{2}/m).slice(1))
    if (sections.length >= 2) {
      for (const it of picked) {
        const key = it.link || it.title
        it.hotCycles = sections.filter((sec) => key && sec.includes(key)).length
      }
    }
  } catch { /* 无快报文件——热点检测跳过 */ }
  const hotTopics = [...new Set(picked.filter((i) => (i.hotCycles ?? 0) >= 2).map((i) => i.topic || '综合'))]

  // 整体总结：>25 条走两段式——分块各总结→合并块总结再压一遍（单次调用压 100+ 条必然丢细节）
  const summaryItems = picked.map((i) => toSummarizable(i, sourcesById.get(i.sourceId)?.title ?? i.sourceId))
  opts.onItemDone?.(1, 1, 'finishing')
  const notes = [
    hotTopics.length ? `以下领域话题全天持续发酵，请在重点中体现纵深：${hotTopics.join('、')}` : '',
    picked.length >= 15 ? '按上午/下午/晚间时间线组织重点；同一事件的多次报道归并到首发时段，不要重复' : '',
  ].filter(Boolean).join('；')
  const sumReq = (items: typeof summaryItems, maxLength: number) => ({
    items, language: opts.language, mode: 'batch' as const, maxLength,
    maxTokens: opts.llmMaxTokens,
    notes: notes || undefined,
    signal: opts.signal,
    timeoutMs: opts.llmTimeoutMs,
  })
  const llmOn = opts.llmEnabled && !!opts.llmClient
  // P6：按领域分组做 chunk——块摘要即领域速览，合并后仍得今日重点
  const byTopic = new Map<string, typeof summaryItems>()
  for (const it of summaryItems) {
    const t = it.topic || '综合'
    byTopic.set(t, [...(byTopic.get(t) ?? []), it])
  }
  const topicChunks: Array<{ topic: string; items: typeof summaryItems }> = []
  for (const [topic, list] of byTopic) {
    for (let i = 0; i < list.length; i += 25) topicChunks.push({ topic, items: list.slice(i, i + 25) })
  }
  const domainSummaries: Array<{ topic: string; text: string; count: number }> = []
  const sum = !llmOn
    ? await summarize(sumReq(summaryItems, opts.digestMaxLength), opts.llmClient, llmOn)
    : await (async () => {
        const chunkMax = Math.max(300, Math.ceil(opts.digestMaxLength / Math.max(1, topicChunks.length)))
        const parts = await Promise.all(topicChunks.map((c) => summarize(sumReq(c.items, chunkMax), opts.llmClient, llmOn)))
        // 同主题多块合并为一行速览（首块摘要+总条数）
        const agg = new Map<string, { text: string; count: number }>()
        for (const [i, c] of topicChunks.entries()) {
          const e = agg.get(c.topic)
          if (e) e.count += c.items.length
          else agg.set(c.topic, { text: parts[i].text.slice(0, 300), count: c.items.length })
        }
        for (const [topic, e] of agg) domainSummaries.push({ topic, text: e.text, count: e.count })
        if (topicChunks.length === 1) return parts[0]
        const merged = parts.map((p, i) => ({ title: `${topicChunks[i].topic}板块摘要`, sourceTitle: '', publishedAt: '', link: '', summary: p.text, content: '', topic: '', reasons: [] }))
        return summarize(sumReq(merged, opts.digestMaxLength), opts.llmClient, llmOn)
      })()

  // 概述/速览中的标题处理：中译题→带原文悬停的链接；残留的英文原标题→替换为中文题链接
  const linkify = (hay: string, needle: string, mk: string) => {
    let i = hay.indexOf(needle)
    while (i >= 0) {
      const prev = hay[i - 1] || ''
      const next = hay[i + needle.length] || ''
      if (prev !== '[' && prev !== '(' && next !== ']' && next !== '(') {
        return hay.slice(0, i) + mk + hay.slice(i + needle.length)
      }
      i = hay.indexOf(needle, i + 1)
    }
    return hay
  }
  let overviewMd = sum.text
  for (const it of picked) {
    const zh = zhTitleOf(it).trim()
    const orig = (it.title || '').trim()
    // orig 空串时 indexOf('')=0 会把链接塞到文首（audit-r8）；zh 空/同题跳过照旧
    if (!zh || !orig || zh === orig) continue
    const url = safeLinkUrl(it.link)
    const tip = orig.replace(/"/g, "'").replace(/\s+/g, ' ')
    const mk = url ? `[${zh.replace(/[\[\]]/g, ' ')}](${url} "${tip}")` : zh
    overviewMd = linkify(overviewMd, orig, mk)
    overviewMd = linkify(overviewMd, zh, mk)
    for (const d of domainSummaries) {
      d.text = linkify(linkify(d.text, orig, mk), zh, mk)
    }
  }

  // 源状态行：失败/冷却的源点名
  const failed = sources.filter((s) => s.health.lastError)
  const cooling = sources.filter((s) => s.health.cooldownUntil && new Date(s.health.cooldownUntil).getTime() > now.getTime()).length
  const statusLines = [`采集源状态：${sources.filter((s) => s.enabled).length}/${sources.length} 源 · ${opts.store.items.length} 条 · ${failed.length ? `${failed.length} 源异常${cooling ? `（${cooling} 冷却中）` : ''}` : '健康'}`]

  const degraded = sum.source !== 'llm'
  // 0 候选时 summarize 直接 fallback（items 空）——归因 "no candidates" 而非 "llm unavailable"，
  // 否则冻结库/窗口外空池会把用户引向排查正常的 LLM（2026-12-14 误报实例）
  const note = picked.length === 0 ? 'no candidates' : degraded ? `summary degraded: ${sum.error ?? 'llm unavailable'}` : ''

  // 幂等保护：非 force 重跑若选出 0 条且当日已有日报，不覆盖旧文件
  const file = join(opts.digestsDir, digestFileName(day, opts.language))
  if (picked.length === 0 && !opts.force) {
    try {
      await access(file)
      const markdown = await readFile(file, 'utf8')
      // 同步 meta 防重启后 catch-up 反复白跑（digest-pipeline.ts:154 早退）
      opts.store.meta.lastDigestDay = day
      opts.store.meta.lastDigestAt = now.toISOString()
      await opts.store.save()
      log.warn(`digest ${day}: 0 candidates; kept existing digest file`)
      return { title: `每日精选 · ${day}`, date: day, language: opts.language, markdown, itemCount: 0, itemIds: [], summarySource: sum.source, degraded: true, note: 'no candidates; kept existing digest' }
    } catch { /* no existing file — fall through and write empty digest */ }
  }

  const elapsedMs = Date.now() - startMs
  const markdown = renderDigest({
    durationMs: elapsedMs,
    generatedAt: now,
    date: day,
    language: opts.language,
    sourceTitles: new Map(sources.map((s) => [s.id, s.title])),
    items: picked,
    summaryText: overviewMd,
    includeItemLinks: true,
    sourcesStatus: statusLines,
    degradedNote: degraded ? note.replace('summary degraded: ', '') : undefined,
    domainSummaries,
  })

  await mkdir(opts.digestsDir, { recursive: true })
  await writeFileAtomic(file, markdown)

  opts.store.markDigested([...picked.map((i) => i.id), ...allScored.filter((i) => i.dupOf).map((i) => i.id)], day)
  opts.store.meta.lastDigestDay = day
  opts.store.meta.lastDigestAt = now.toISOString()
  await opts.store.save()

  // digests/index.json：历史日报索引（§4 契约，供 API/外部列历史）
  const indexFile = join(opts.digestsDir, 'index.json')
  let index: Array<{ date: string; items: number; degraded: boolean; note: string }> = []
  try {
    const parsed: unknown = JSON.parse((await readFile(indexFile, 'utf8')).replace(/^\uFEFF/, '')) // BOM 会让 parse 抛错→历史索引被当首跑清空
    // index.json 是本地可写数据（手改/损坏/旧版）：非数组或条目缺 date 字符串时
    // findIndex/sort 的 .date.localeCompare 抛 TypeError——日报文件已写完才炸，
    // 此后每天重跑都在同一位置失败直到手工修（audit-r17）。逐条归一而非整体丢弃
    if (Array.isArray(parsed)) {
      index = parsed.flatMap((e) => {
        if (typeof e !== 'object' || e === null) return []
        const d = e as Record<string, unknown>
        if (typeof d.date !== 'string' || !d.date) return []
        return [{
          date: d.date,
          items: typeof d.items === 'number' && Number.isFinite(d.items) ? d.items : 0,
          degraded: d.degraded === true,
          note: typeof d.note === 'string' ? d.note : '',
        }]
      })
    }
  } catch { /* first run */ }
  const entry = { date: day, items: picked.length, degraded, note }
  const i = index.findIndex((e) => e.date === day)
  if (i >= 0) index[i] = entry
  else index.push(entry)
  index.sort((a, b) => b.date.localeCompare(a.date))
  await writeFileAtomic(indexFile, JSON.stringify(index.slice(0, 90), null, 2))

  log.info(`digest ${day}: ${picked.length} items, summary=${sum.source}${note ? ` (${note})` : ''} -> ${file}`)

  return {
    title: `每日精选 · ${day}`,
    date: day,
    language: opts.language,
    markdown,
    itemCount: picked.length,
    itemIds: picked.map((i) => i.id),
    summarySource: sum.source,
    degraded,
    note,
    tokens: (() => { const u = (opts.llmClient as { usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } } | undefined)?.usage; return u && (u.inputTokens + u.outputTokens) > 0 ? { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens } : undefined })(),
    translateTokens: (() => { const u = (opts.translateClient as { usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } } | undefined)?.usage; return u && (u.inputTokens + u.outputTokens) > 0 ? { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens } : undefined })(),
  }
}
