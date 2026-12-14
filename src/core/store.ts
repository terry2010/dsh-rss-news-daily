/**
 * Local JSON persistence for sources, items, and metadata.
 *
 * - Single JSON document, written atomically (temp file + rename) to survive
 *   process kills.
 * - Versioned schema with a defensive migration hook (nothing to migrate at
 *   schema 1, but future formats land here).
 * - Corrupted documents are quarantined (renamed aside) instead of being
 *   silently deleted, and a fresh store starts in their place.
 *
 * Pure module: node:fs / node:path only, no dsh dependency.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { FeedItem, FeedSource, LogSink } from './types.js'
import { noopLog, UNSCORED_PRUNE_GRACE_MS } from './types.js'

export const STORE_SCHEMA = 1

export interface StoreMeta {
  /** ISO timestamp of the latest successful fetch cycle. */
  lastFetchAt: string
  /** ISO timestamp of the latest digest generation. */
  lastDigestAt: string
  /** Date key (YYYY-MM-DD in the digest timezone) of the latest digest. */
  lastDigestDay: string
  /** 最近一次抓取周期新增条目数（状态栏"本次新增"） */
  lastFetchAdded?: number
  lastFetchStartedAt?: string // 本轮抓取起点(UTC ISO)——「本次」实时计数以此为界
  deletedBuiltin?: string[] // 用户删除的内置源 URL(归一化)——墓碑,restart 后不复活
  /** token 用量统计：按日+按功能分账（digest 日报/score 评分快报/translate 翻译/topic 专题） */
  tokenStats?: {
    totalIn: number
    totalOut: number
    days: Record<string, { in: number; out: number; digest: number; score: number; translate: number; topic: number }>
  }
  /** LLM 调用耗时 EMA（global 全局均值 + byPurpose 分桶）——重启后首轮即可给 ETA；随 save() 落盘 */
  llmDurEma?: { global?: number; byPurpose?: Record<string, number> }
  /** 高峰时段被推迟的 AI 工作：since=首个被跳过的抓取周期起点（补跑窗口）；digest=到点日报被推迟；briefSkipped=跳过的快报时段数（信息展示） */
  peakDefer?: { since?: string; digest?: boolean; briefSkipped?: number }
  /** 快报类型上次运行时刻台账：typeId → ISO——槽位覆盖判定与候选窗口起点 */
  briefRuns?: Record<string, string>
  /** 最后打开此库的插件版本号——跨版本数据形状迁移/排障依据（区别于 PRAGMA user_version 的结构纪元） */
  pluginVersion?: string
  /** 每日更新检查台账：lastAttemptDay=当天已试过（成败都记，每天最多一次）；其余为最近一次成功结果 */
  updateCheck?: {
    lastAttemptDay: string
    lastCheckedAt?: string
    latest?: string
    hasUpdate?: boolean
    url?: string
    notes?: string
    /** 持久随机安装标识（uuid，首跑生成）——仅随更新检查上报，统计去重用 */
    installId?: string
  }
}

export interface StoreData {
  schema: number
  meta: StoreMeta
  sources: FeedSource[]
  items: FeedItem[]
  /** 全源健康度表（含纯内置源）：key=normalizeUrl(url) */
  health: Record<string, FeedSource['health']>
}

const EMPTY_META: StoreMeta = {
  lastFetchAt: '',
  lastDigestAt: '',
  lastDigestDay: '',
}

/** Safely normalize an unknown value into {@link StoreData}, or null. */
export function normalizeStoreData(value: unknown): StoreData | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (typeof record.schema === 'number' && record.schema > STORE_SCHEMA) {
    // Written by a newer version; never downgrade or truncate it.
    return null
  }
  const sources = Array.isArray(record.sources)
    ? record.sources.filter(isSourceLike).map((source) => ({
      // 先展开保留扩展字段（category/tier/health/weight…），再归一化必填项
      ...(source as Record<string, unknown>),
      id: stringOf(source.id),
      url: stringOf(source.url),
      title: stringOf(source.title),
      enabled: typeof source.enabled === 'boolean' ? source.enabled : true,
      addedAt: stringOf(source.addedAt),
    })).map((s) => sanitizeSource(s as Record<string, unknown>)) as unknown as FeedSource[]
    : []
  const items = Array.isArray(record.items)
    ? record.items.filter(isItemLike).map((item) => ({
      // 同上：保留 topic/score/reasons/state/aiSummary 等扩展字段
      ...(item as Record<string, unknown>),
      id: stringOf(item.id),
      sourceId: stringOf(item.sourceId),
      title: stringOf(item.title),
      link: stringOf(item.link),
      summary: stringOf(item.summary),
      content: stringOf(item.content),
      publishedAt: stringOf(item.publishedAt),
      fetchedAt: stringOf(item.fetchedAt),
      hash: stringOf(item.hash),
      digestedDay: stringOf(item.digestedDay),
    })).map((i) => sanitizeItem(i as Record<string, unknown>)) as unknown as FeedItem[]
    : []
  const meta = (typeof record.meta === 'object' && record.meta !== null
    ? record.meta
    : {}) as Record<string, unknown>
  const health = (typeof record.health === 'object' && record.health !== null
    ? record.health
    : {}) as StoreData['health']
  return {
    schema: STORE_SCHEMA,
    meta: {
      lastFetchAt: typeof meta.lastFetchAt === 'string' ? meta.lastFetchAt : '',
      lastDigestAt: typeof meta.lastDigestAt === 'string' ? meta.lastDigestAt : '',
      lastDigestDay: typeof meta.lastDigestDay === 'string' ? meta.lastDigestDay : '',
      ...(typeof meta.peakDefer === 'object' && meta.peakDefer !== null ? { peakDefer: meta.peakDefer as StoreMeta['peakDefer'] } : {}), // 高峰欠账台账：JSON 后端重启不丢
      ...(typeof meta.briefRuns === 'object' && meta.briefRuns !== null ? { briefRuns: meta.briefRuns as Record<string, string> } : {}), // 快报类型槽位台账：重启不丢 lastRun
      ...(typeof meta.methodState === 'object' && meta.methodState !== null ? { methodState: meta.methodState as Record<string, Record<string, string>> } : {}), // adapter 游标 kv：JSON 后端重启不丢
      ...(typeof meta.updateCheck === 'object' && meta.updateCheck !== null ? { updateCheck: meta.updateCheck as StoreMeta['updateCheck'] } : {}), // 更新检查台账：JSON 后端重启不丢 lastAttemptDay
    },
    sources,
    items,
    health,
  }
}

/** spread 保留扩展字段后，对已知类型字段做消毒——防手写坏数据在运行期崩掉（如 health:5） */
export function sanitizeSource(s: Record<string, unknown>): Record<string, unknown> {
  if (typeof s.health !== 'object' || s.health === null) {
    s.health = { ok: 0, fail: 0, failStreak: 0 }
  }
  const h = s.health as Record<string, unknown>
  h.ok = typeof h.ok === 'number' ? h.ok : 0
  h.fail = typeof h.fail === 'number' ? h.fail : 0
  h.failStreak = typeof h.failStreak === 'number' ? h.failStreak : 0
  s.weight = typeof s.weight === 'number' ? s.weight : 1
  s.tier = s.tier === 1 || s.tier === 2 || s.tier === 3 ? s.tier : 3
  return s
}

/** 同上，条目侧：state/reasons/score 畸形时回默认。 */
export function sanitizeItem(it: Record<string, unknown>): Record<string, unknown> {
  if (typeof it.state !== 'object' || it.state === null) {
    it.state = { read: false, hidden: false, liked: 0 }
  }
  const st = it.state as Record<string, unknown>
  st.read = st.read === true
  st.hidden = st.hidden === true
  st.liked = st.liked === 1 || st.liked === -1 ? st.liked : 0
  if (!Array.isArray(it.reasons)) it.reasons = []
  it.score = typeof it.score === 'number' ? it.score : 0
  return it
}

/** Minimal structural guard: a source-like entry carries a string url. */
function isSourceLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>).url === 'string'
}

/** Minimal structural guard: an item-like entry carries a string id. */
function isItemLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>).id === 'string'
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export interface StoreOptions {
  /** File path of the JSON store. */
  path: string
  /** Maximum number of items kept (oldest fetched are pruned on save). 数字或实时读取函数（偏好覆盖走后者） */
  maxItems?: number | (() => number)
  /** 条目保留天数（0=不按时间过期，仅数量上限）；每次 prune 实时读取 */
  retentionDays?: () => number
  /** 数量超限清退时低质优先（llmScore/启发式分最低的先走）；false=最老的先走 */
  pruneLowQuality?: () => boolean
  log?: LogSink
}

/**
 * In-memory working copy of the store document with persisted side effects.
 * Mutation methods update memory; persistence happens on {@link save}.
 */
/** Store 公共契约——JSON Store 与 SqliteStore 共同实现（DESIGN-SQLITE.md P2） */
export interface StoreLike {
  /** 清空全部条目；返回删除数（SqliteStore 大库走 DROP+重建的异步路径） */
  clearItems(): number | Promise<number>
  readonly path: string
  readonly maxItems: number
  readonly meta: StoreMeta
  readonly sources: FeedSource[]
  readonly items: FeedItem[]
  readonly health: Record<string, FeedSource['health']>
  load(): Promise<void>
  save(): Promise<void>
  addItems(items: FeedItem[]): number
  addSource(source: FeedSource): void
  /** 只删源记录不动条目——改 URL 换 id 时清旧行（缺省实现的宿主可没有） */
  deleteSourceRow?(id: string): void | Promise<void>
  /** SqliteStore 为分块删除+让渡是异步的 */
  removeItemsBySource(sourceId: string): number | Promise<number>
  removeSource(id: string): boolean | Promise<boolean>
  setHealth(id: string, health: FeedSource['health']): void
  getHealth(id: string): FeedSource['health'] | undefined
  markDigested(ids: string[], day: string): void
  countUndigested(day: string): number
  /** 按 id 取条目：窗口未命中时 SqliteStore 走主键点查兜底（窗口外条目照常可操作） */
  getItem?(id: string): FeedItem | undefined
  /** 把非窗口条目（如 queryItems 候选）标脏，下次 save 回写——管线产物持久化用 */
  persistItems?(items: FeedItem[]): void
}

export class Store {
  readonly path: string
  private readonly maxItemsFn: () => number
  get maxItems(): number { return this.maxItemsFn() }
  private readonly log: LogSink
  private readonly retentionDays: () => number
  private readonly pruneLowQuality: () => boolean
  private data: StoreData
  private dirty = false
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: StoreOptions) {
    this.path = options.path
    const mi = options.maxItems
    this.maxItemsFn = typeof mi === 'function' ? mi : () => mi ?? 1000
    this.retentionDays = options.retentionDays ?? (() => 0)
    this.pruneLowQuality = options.pruneLowQuality ?? (() => false)
    this.log = options.log ?? noopLog
    this.data = {
      schema: STORE_SCHEMA,
      meta: { ...EMPTY_META },
      sources: [],
      items: [],
      health: {},
    }
  }

  get meta(): StoreMeta {
    return this.data.meta
  }

  get sources(): FeedSource[] {
    return this.data.sources
  }

  get items(): FeedItem[] {
    return this.data.items
  }

  /** 全源健康度表（含纯内置源），直接改引用后需 save() 持久化。 */
  get health(): StoreData['health'] {
    return this.data.health
  }

  /** 写某源健康度并标脏（fetchOne 每轮调用）。 */
  setHealth(id: string, health: FeedSource['health']): void {
    this.data.health[id] = { ...health }
    this.dirty = true
  }

  getHealth(id: string): FeedSource['health'] | undefined {
    return this.data.health[id]
  }

  /** Load the document from disk; missing/corrupt files start empty. */
  async load(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (error) {
      if (isNotFound(error)) {
        this.log.info(`store not found at ${this.path}; starting empty`)
      } else {
        this.log.warn(`store unreadable at ${this.path}: ${messageOf(error)}`)
      }
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      await this.quarantine(raw)
      this.log.warn(`store at ${this.path} is corrupt (${messageOf(error)}); it was moved aside and a fresh store will be used`)
      return
    }
    const normalized = normalizeStoreData(parsed)
    if (normalized === null) {
      await this.quarantine(raw)
      this.log.warn(`store at ${this.path} has an unknown schema; it was moved aside and a fresh store will be used`)
      return
    }
    this.data = normalized
    this.log.info(`store loaded: ${this.data.sources.length} sources, ${this.data.items.length} items`)
  }

  /** Persist the in-memory state atomically. Never throws. */
  async save(): Promise<void> {
    this.prune()
    this.dirty = true
    const snapshot = JSON.stringify(this.data, null, 2)
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        await mkdir(dirname(this.path), { recursive: true })
        const tmp = `${this.path}.tmp`
        await writeFile(tmp, snapshot, 'utf8')
        await rename(tmp, this.path)
      } catch (error) {
        this.log.warn(`failed to persist store at ${this.path}: ${messageOf(error)}`)
      }
    })
    return this.writeQueue
  }

  /** 清退：先按保留天数过期，再按数量上限砍（低质优先 or 最老优先）。 */
  private prune(): void {
    const days = this.retentionDays()
    if (days > 0) {
      const cutoff = Date.now() - days * 86400e3
      const before = this.data.items.length
      this.data.items = this.data.items.filter((i) => new Date(i.fetchedAt).getTime() >= cutoff)
      if (this.data.items.length < before) this.log.info(`pruned ${before - this.data.items.length} expired items (>${days}d)`)
    }
    if (this.data.items.length <= this.maxItems) return
    // 未评分宽限（与 SqliteStore 同口径）：llmScore==null 且在宽限期内的新条目不参与配额清退——
    // score-on-fetch 晚于 save→prune 执行，不保护会让新条目先被清、评分永远轮不到
    const graceCutoff = Date.now() - UNSCORED_PRUNE_GRACE_MS
    const protectedItems = this.data.items.filter((i) => i.llmScore == null && new Date(i.fetchedAt).getTime() > graceCutoff)
    const pset = new Set(protectedItems)
    const pool = this.data.items.filter((i) => !pset.has(i))
    // 低质优先：按质量键升序砍；否则按 fetchedAt 最老优先
    const lowQ = this.pruneLowQuality()
    const qualityKey = (i: FeedItem) => i.llmScore ?? Math.min(10, Math.max(0, (i.score ?? 0) * 8))
    const sorted = [...pool].sort((a, b) => lowQ
      ? (qualityKey(a) - qualityKey(b)) || a.fetchedAt.localeCompare(b.fetchedAt)
      : a.fetchedAt.localeCompare(b.fetchedAt))
    const keepPool = Math.max(0, this.maxItems - protectedItems.length)
    const kept = [...protectedItems, ...sorted.slice(sorted.length - keepPool)]
    this.data.items = kept
    this.log.info(`pruned ${sorted.length - keepPool} items (cap ${this.maxItems}${lowQ ? ', low-quality first' : ''}${protectedItems.length ? `, ${protectedItems.length} unscored-grace kept` : ''})`)
  }

  /** Rename a corrupt file aside so the original is moved, not copied. */
  private async quarantine(raw: string): Promise<void> {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const nonce = Math.random().toString(36).slice(2, 8)
      const target = `${this.path}.corrupt-${stamp}-${nonce}`
      try {
        await rename(this.path, target)
      } catch {
        // Rename may fail across devices or on locked files; fall back to a
        // copy so the bytes are still preserved, then clear the original.
        await writeFile(target, raw, 'utf8')
        await writeFile(this.path, '', 'utf8').catch(() => {})
      }
    } catch {
      // Quarantine is best-effort only.
    }
  }

  // ---- sources ----

  addSource(source: FeedSource): void {
    // upsert by id：与 SqliteStore.addSource 的 INSERT OR REPLACE 同语义——调用方拿
    // 内存对象改完再 addSource 是合法的写穿透姿势（sqlite save() 不写 sources 表）
    const i = this.data.sources.findIndex((s) => s.id === source.id)
    if (i >= 0) this.data.sources[i] = source; else this.data.sources.push(source)
  }

  /** 只删源记录、不动条目（改 URL 换 id 时清旧行用；removeSource 会连删条目，语义不同） */
  deleteSourceRow(id: string): void {
    const i = this.data.sources.findIndex((s) => s.id === id)
    if (i >= 0) this.data.sources.splice(i, 1)
  }

  removeSource(id: string): boolean {
    const index = this.data.sources.findIndex((source) => source.id === id)
    if (index < 0) return false
    this.data.sources.splice(index, 1)
    this.removeItemsBySource(id)
    return true
  }

  removeItemsBySource(sourceId: string): number {
    const before = this.data.items.length
    this.data.items = this.data.items.filter((item) => item.sourceId !== sourceId)
    return before - this.data.items.length
  }

  /** Append items not yet present by id, marking duplicates by identity. */
  addItems(items: FeedItem[]): number {
    const known = new Set(this.data.items.map((item) => item.id))
    let added = 0
    for (const item of items) {
      if (known.has(item.id)) continue
      known.add(item.id)
      this.data.items.push(item)
      added += 1
    }
    return added
  }

  clearItems(): number {
    const removed = this.data.items.length
    this.data.items = []
    this.dirty = true
    return removed
  }

  /** Mark digest inclusion: set digestedDay for the given item ids. */
  markDigested(ids: string[], day: string): void {
    const wanted = new Set(ids)
    for (const item of this.data.items) {
      if (wanted.has(item.id)) item.digestedDay = day
    }
  }

  /** Count items whose digestedDay differs from `day` (candidates for digest). */
  countUndigested(day: string): number {
    return this.data.items.filter((item) => item.digestedDay !== day).length
  }
}

/** Items eligible for a digest with the given day key, newest first. */
export function undigestedItems(items: FeedItem[], day: string, limit: number): FeedItem[] {
  return items
    .filter((item) => item.digestedDay !== day)
    .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))
    .slice(0, limit)
}

function isNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'ENOENT'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}