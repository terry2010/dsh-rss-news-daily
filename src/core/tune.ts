/**
 * 调教解析：自然语言 → 确定性 prefs 改动（不依赖 LLM，LLM 增强留给后续）。
 * 支持句式：多推/多给/增加 X；少推/少给/减少 X；屏蔽/不要/拉黑 X；
 *           重置/清空；权重可叠加（多次调教累积），clamp 到 [0.1, 3]。
 */

import type { Prefs } from './scorer.js'

export interface TuneAction {
  kind: 'topic_up' | 'topic_down' | 'keyword_up' | 'keyword_down' | 'ban' | 'unban' | 'reset'
  target: string
  factor?: number
}

export interface TuneResult {
  ok: boolean
  actions: TuneAction[]
  patch?: Partial<Prefs>
  error?: string
}

const UP_RE = /(?:多推|多给|增加|多来点|多来些|加强|喜欢|想看)\s*([^，。,;；]+)/g
const DOWN_RE = /(?:少推|少给|减少|少来点|少来些|降低|不想看|别推)\s*([^，。,;；]+)/g
const BAN_RE = /(?:屏蔽|拉黑|不要|过滤|去掉|封杀)\s*([^，。,;；]+)/g
const UNBAN_RE = /(?:取消屏蔽|解除屏蔽|放行)\s*([^，。,;；]+)/g
const RESET_RE = /(?:重置|清空|恢复默认|全部重来)/

/** 与 SOURCES.md 类目对齐的粗映射；未匹配项按关键词处理。 */
const TOPIC_WORDS = /^(AI|人工智能|大模型|LLM|科技|技术|开发|程序员|开源|产品|商业|财经|金融|国际|科学|研究|健康|环境|社会|人文|独立博客|币圈|加密货币|crypto|web3|AI ?Agent)/i

const clamp = (n: number) => Math.min(3, Math.max(0.1, n))

// hasOwn 读取：'__proto__'/'constructor' 等原型键会命中继承属性（Object.prototype/
// Function）→ cur*factor=NaN 污染权重表；own 检查后缺省回 1
const ownNum = (map: Record<string, number>, key: string): number =>
  Object.hasOwn(map, key) ? map[key]! : 1

function bump(map: Record<string, number>, key: string, factor: number): void {
  const cur = ownNum(map, key)
  map[key] = Math.round(clamp(cur * factor) * 100) / 100
  if (map[key] === 1) delete map[key]
}

/** 解析调教文本 → 动作列表 + prefs patch（调用方 applyTune 落盘）。 */
export function parseTune(text: string, prefs: Prefs): TuneResult {
  const t = text.trim()
  if (!t) return { ok: false, actions: [], error: '空输入' }
  if (RESET_RE.test(t)) {
    return {
      ok: true,
      actions: [{ kind: 'reset', target: '*' }],
      patch: { topics: {}, keywords: {}, bannedKeywords: [], sourceWeight: {} },
    }
  }

  const patch: Prefs = {
    topics: { ...prefs.topics },
    keywords: { ...prefs.keywords },
    bannedKeywords: [...prefs.bannedKeywords],
    sourceWeight: { ...prefs.sourceWeight },
  }
  const actions: TuneAction[] = []

  const segments = (re: RegExp, apply: (target: string) => void): void => {
    for (const m of t.matchAll(re)) {
      const target = m[1].trim().replace(/[的了和并以及].*$/, '').trim()
      if (target) apply(target)
    }
  }

  segments(UP_RE, (target) => {
    const isTopic = TOPIC_WORDS.test(target) || Object.hasOwn(patch.topics, target)
    if (isTopic) { bump(patch.topics, target, 1.3); actions.push({ kind: 'topic_up', target, factor: 1.3 }) }
    else { bump(patch.keywords, target, 1.5); actions.push({ kind: 'keyword_up', target, factor: 1.5 }) }
  })
  segments(DOWN_RE, (target) => {
    const isTopic = TOPIC_WORDS.test(target) || Object.hasOwn(patch.topics, target)
    if (isTopic) { bump(patch.topics, target, 0.7); actions.push({ kind: 'topic_down', target, factor: 0.7 }) }
    else { bump(patch.keywords, target, 0.6); actions.push({ kind: 'keyword_down', target, factor: 0.6 }) }
  })
  segments(BAN_RE, (target) => {
    if (!patch.bannedKeywords.includes(target)) patch.bannedKeywords.push(target)
    actions.push({ kind: 'ban', target })
  })
  segments(UNBAN_RE, (target) => {
    const i = patch.bannedKeywords.indexOf(target)
    if (i >= 0) patch.bannedKeywords.splice(i, 1)
    actions.push({ kind: 'unban', target })
  })

  if (actions.length === 0) {
    // 兜底：把整句当关键词加权（调教总是"立即生效点什么"，不静默失败）
    bump(patch.keywords, t.slice(0, 12), 1.3)
    actions.push({ kind: 'keyword_up', target: t.slice(0, 12), factor: 1.3 })
  }
  return { ok: true, actions, patch }
}

// ==== 反馈学习：👍/👎 → 权重微调（阅读习惯自学） ====

/** 从标题抽关键词：CJK 连续段 + 英文词，≥2 字，取前 3。 */
export function extractKeywords(title: string): string[] {
  const keys: string[] = []
  const cjk = title.match(/[一-鿿]{2,}/g) || []
  const en = title.match(/[A-Za-z][A-Za-z0-9-]{3,}/g) || []
  for (const w of [...cjk, ...en].slice(0, 6)) {
    const k = w.length > 8 ? w.slice(0, 8) : w
    if (!keys.includes(k)) keys.push(k)
    if (keys.length >= 3) break
  }
  return keys
}

/**
 * 👍 → topic×1.1、title 关键词×1.15、source×1.05；
 * 👎 → 全部反向（×0.9/×0.87/×0.95）。返回可合并的完整 Prefs 映射。
 */
export function learnFromFeedback(
  prefs: Prefs,
  item: { topic: string; title: string; sourceId: string },
  action: 'like' | 'dislike',
): { patch: Prefs; learned: string[] } {
  const patch: Prefs = {
    topics: { ...prefs.topics },
    keywords: { ...prefs.keywords },
    bannedKeywords: [...prefs.bannedKeywords],
    sourceWeight: { ...prefs.sourceWeight },
  }
  const learned: string[] = []
  const up = action === 'like'
  const topicF = up ? 1.1 : 0.9
  const kwF = up ? 1.15 : 0.87
  const srcF = up ? 1.05 : 0.95

  if (item.topic) { bump(patch.topics, item.topic, topicF); learned.push(`topic:${item.topic}×${topicF}`) }
  for (const kw of extractKeywords(item.title)) {
    bump(patch.keywords, kw, kwF)
    learned.push(`kw:${kw}×${kwF}`)
  }
  bump(patch.sourceWeight, item.sourceId, srcF)
  learned.push(`src:${item.sourceId.slice(0, 24)}×${srcF}`)

  return { patch, learned }
}

/**
 * 反馈学习的逆操作：取消赞/踩时把当时乘上的因子除回去。
 * 逆乘而非快照恢复——中途若用户又调教过同一键，调教效果按比例保留
 * （快照恢复会连调教一起吞掉）。rounding/clamp 边缘有 ±0.01 级残差，权重系统可容忍。
 */
export function unlearnFromFeedback(
  prefs: Prefs,
  item: { topic: string; title: string; sourceId: string },
  wasAction: 'like' | 'dislike',
): { patch: Prefs; learned: string[] } {
  const patch: Prefs = {
    topics: { ...prefs.topics },
    keywords: { ...prefs.keywords },
    bannedKeywords: [...prefs.bannedKeywords],
    sourceWeight: { ...prefs.sourceWeight },
  }
  const learned: string[] = []
  const up = wasAction === 'like'
  const topicF = up ? 1 / 1.1 : 1 / 0.9
  const kwF = up ? 1 / 1.15 : 1 / 0.87
  const srcF = up ? 1 / 1.05 : 1 / 0.95

  if (item.topic) { bump(patch.topics, item.topic, topicF); learned.push(`topic:${item.topic}÷${up ? 1.1 : 0.9}`) }
  for (const kw of extractKeywords(item.title)) {
    bump(patch.keywords, kw, kwF)
    learned.push(`kw:${kw}÷${up ? 1.15 : 0.87}`)
  }
  bump(patch.sourceWeight, item.sourceId, srcF)
  learned.push(`src:${item.sourceId.slice(0, 24)}÷${up ? 1.05 : 0.95}`)

  return { patch, learned }
}
// ==== LLM 增强调教：自然语言自由表述 → 结构化动作（正则听不懂的句式交给模型） ====

/** 最小 LLM 依赖形状：调用方把宿主 client 包成这个签名传入（测试可假造）。 */
export type TuneLlmFn = (system: string, user: string) => Promise<string>

const LLM_KINDS = new Set(['topic_up', 'topic_down', 'keyword_up', 'keyword_down', 'ban', 'unban', 'reset'])
// 目标词消毒：控制字符/路径分隔/引号全部剥掉
const TARGET_CLEAN_RE = /[\x00-\x1f\\/:*?"<>|#*`'"]+/g

interface LlmActionShape {
  kind?: unknown
  target?: unknown
  factor?: unknown
}

/** 从模型输出提取 JSON 数组（容忍前后废话/代码围栏）。 */
export function extractActionsJson(text: string): unknown[] | undefined {
  const m = text.match(/\[[\s\S]*\]/)
  if (!m) return undefined
  try {
    const v: unknown = JSON.parse(m[0])
    return Array.isArray(v) ? v : undefined
  } catch {
    return undefined
  }
}

/**
 * LLM 调教解析：模型输出动作 JSON → 白名单校验 → 与正则同款 patch 语义。
 * 校验失败/输出无合法动作 → ok:false（调用方回落正则）。
 */
export async function parseTuneWithLlm(text: string, prefs: Prefs, llm: TuneLlmFn): Promise<TuneResult> {
  const system = '你是新闻推荐调教解析器。把用户的自然语言调教指令解析成结构化动作 JSON 数组，不要输出任何解释。' +
    '动作类型：topic_up/topic_down=类目权重升降（目标必须是类目词，如 科技/财经/AI/体育）；' +
    'keyword_up/keyword_down=关键词权重升降；ban=屏蔽关键词（"不要X/别让X出现"类）；unban=取消屏蔽；reset=全部重置。' +
    'factor：up 类默认 1.5，down 类默认 0.6，程度词（"稍微/一点"）减弱到 1.2/0.8，强烈词（"千万别/绝对不要"）用 ban。' +
    '只输出 JSON 数组，如 [{"kind":"ban","target":"教程"},{"kind":"keyword_up","target":"汇率","factor":1.5}]，最多 6 个动作。' +
    '语义要点："重点关注X"=keyword_up；"不要/屏蔽X"=ban；"X少一点"=keyword_down；泛指领域（如"教程类内容"）优先当关键词。'
  const user = `当前已屏蔽词：${prefs.bannedKeywords.join('、') || '无'}\n用户指令：${text}`
  let raw: string
  try {
    raw = await llm(system, user)
  } catch (e) {
    return { ok: false, actions: [], error: `LLM 调用失败: ${(e as Error).message}` }
  }
  const arr = extractActionsJson(raw)
  if (!arr) return { ok: false, actions: [], error: 'LLM 输出无法解析' }

  const patch: Prefs = {
    topics: { ...prefs.topics },
    keywords: { ...prefs.keywords },
    bannedKeywords: [...prefs.bannedKeywords],
    sourceWeight: { ...prefs.sourceWeight },
  }
  const actions: TuneAction[] = []
  for (const item of arr.slice(0, 6) as LlmActionShape[]) {
    if (!item || typeof item !== 'object') continue
    const kind = typeof item.kind === 'string' && LLM_KINDS.has(item.kind) ? item.kind as TuneAction['kind'] : undefined
    if (!kind) continue
    if (kind === 'reset') {
      patch.topics = {}; patch.keywords = {}; patch.bannedKeywords = []; patch.sourceWeight = {}
      actions.push({ kind: 'reset', target: '*' })
      continue
    }
    const target = typeof item.target === 'string' ? item.target.replace(TARGET_CLEAN_RE, '').trim().slice(0, 24) : ''
    if (!target) continue
    // 方向约束：up 动作 factor 钳到 [1,3]、down 钳到 [0.1,1]——
    // LLM 输出 inverted factor（down 给 1.5）会反向加权，比缺省更糟
    const raw = typeof item.factor === 'number' && item.factor > 0 ? item.factor : undefined
    const upF = raw === undefined ? undefined : clamp(Math.max(1, raw))
    const downF = raw === undefined ? undefined : clamp(Math.min(1, raw))
    if (kind === 'topic_up') { bump(patch.topics, target, upF ?? 1.5); actions.push({ kind, target, factor: upF ?? 1.5 }) }
    else if (kind === 'topic_down') { bump(patch.topics, target, downF ?? 0.6); actions.push({ kind, target, factor: downF ?? 0.6 }) }
    else if (kind === 'keyword_up') { bump(patch.keywords, target, upF ?? 1.5); actions.push({ kind, target, factor: upF ?? 1.5 }) }
    else if (kind === 'keyword_down') { bump(patch.keywords, target, downF ?? 0.6); actions.push({ kind, target, factor: downF ?? 0.6 }) }
    else if (kind === 'ban') {
      if (!patch.bannedKeywords.includes(target)) patch.bannedKeywords.push(target)
      actions.push({ kind, target })
    } else if (kind === 'unban') {
      const i = patch.bannedKeywords.indexOf(target)
      if (i >= 0) patch.bannedKeywords.splice(i, 1)
      actions.push({ kind, target })
    }
  }
  if (!actions.length) return { ok: false, actions: [], error: 'LLM 未给出有效动作' }
  return { ok: true, actions, patch }
}
