/** token 用量分账（store.meta.tokenStats）——纯函数便于单测 */
export interface TokenDayStat {
  in: number
  out: number
  /** 命中缓存的输入 token（宿主记账约定：inputTokens 不含缓存，cacheRead 独立维度） */
  cached?: number
  digest: number
  score: number
  translate: number
  topic: number
  /** 各功能桶的输入/输出/缓存拆分（旧日期缺省=只有合计值） */
  featureIO?: Partial<Record<TokenFeature, { in: number; out: number; cached?: number }>>
}
export interface TokenStats { totalIn: number; totalOut: number; totalCached?: number; days: Record<string, TokenDayStat> }
export type TokenFeature = 'digest' | 'score' | 'translate' | 'topic'
export interface TokenUsage { inputTokens: number; outputTokens: number; cacheReadTokens?: number }
export interface TokenMeta { tokenStats?: TokenStats }

/** days 明细保留上限（audit P3）：按日桶无清理会无限增长；400 天 ≈ 13 个月，超出删最旧（totalIn/totalOut 是终身累计不受影响） */
const DAYS_CAP = 400

/** 把一次 LLM 用量累计进 meta（按日+按功能）；零用量跳过 */
export function addTokenStats(meta: TokenMeta, feature: TokenFeature, usage: TokenUsage | undefined, day: string): void {
  const tin = Math.max(0, usage?.inputTokens ?? 0), tout = Math.max(0, usage?.outputTokens ?? 0) // 负增量（流累计值跨重试错位）钳 0 防污染
  const tcache = Math.max(0, usage?.cacheReadTokens ?? 0)
  if (tin + tout + tcache <= 0) return
  const st = meta.tokenStats ?? (meta.tokenStats = { totalIn: 0, totalOut: 0, days: {} })
  const d = st.days[day] ?? (st.days[day] = { in: 0, out: 0, digest: 0, score: 0, translate: 0, topic: 0 })
  const total = tin + tout
  st.totalIn += tin; st.totalOut += tout; st.totalCached = (st.totalCached ?? 0) + tcache
  d.in += tin; d.out += tout; d.cached = (d.cached ?? 0) + tcache
  d[feature] = (d[feature] ?? 0) + total // 旧数据可能缺新桶字段（topic）——??0 兼容
  const fio = d.featureIO ?? (d.featureIO = {})
  const fb = fio[feature] ?? (fio[feature] = { in: 0, out: 0 })
  fb.in += tin; fb.out += tout; fb.cached = (fb.cached ?? 0) + tcache
  const keys = Object.keys(st.days)
  if (keys.length > DAYS_CAP) for (const k of keys.sort().slice(0, keys.length - DAYS_CAP)) delete st.days[k]
}

const asObj = (v: unknown): Record<string, unknown> | undefined =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined)
const fin = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** meta.tokenStats 落盘值形状归一：值是任意 JSON（手改/旧版脏行可达）——
 *  'str'/缺 days 的对象会让 addTokenStats 的 ?? 链拿到非对象后属性写入 TypeError，
 *  每次 LLM 调用都炸。非法整体丢弃（统计是展示面，重建即可）；
 *  days 键必须 YYYY-MM-DD（日桶键由 zonedDayKey 生成，其他键含 __proto__ 一律丢）。 */
export function coerceTokenStats(v: unknown): TokenStats | undefined {
  const o = asObj(v)
  const days = o && asObj(o.days)
  if (!o || !days) return undefined
  const out: TokenStats = { totalIn: fin(o.totalIn) ?? 0, totalOut: fin(o.totalOut) ?? 0, days: {} }
  const tc = fin(o.totalCached); if (tc !== undefined) out.totalCached = tc
  for (const [k, dv] of Object.entries(days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue
    const d = asObj(dv)
    const din = d && fin(d.in), dout = d && fin(d.out)
    if (din === undefined || dout === undefined) continue
    const day: TokenDayStat = { in: din, out: dout, digest: fin(d!.digest) ?? 0, score: fin(d!.score) ?? 0, translate: fin(d!.translate) ?? 0, topic: fin(d!.topic) ?? 0 }
    const c = fin(d!.cached); if (c !== undefined) day.cached = c
    const fio = asObj(d!.featureIO)
    if (fio) {
      const fo: NonNullable<TokenDayStat['featureIO']> = {}
      for (const [f, fv] of Object.entries(fio)) {
        if (f !== 'digest' && f !== 'score' && f !== 'translate' && f !== 'topic') continue
        const p = asObj(fv)
        const fi = p && fin(p.in), fo2 = p && fin(p.out)
        if (fi === undefined || fo2 === undefined) continue
        const e: { in: number; out: number; cached?: number } = { in: fi, out: fo2 }
        const fc = p && fin(p.cached); if (fc !== undefined) e.cached = fc
        fo[f] = e
      }
      if (Object.keys(fo).length) day.featureIO = fo
    }
    out.days[k] = day
  }
  return out
}
