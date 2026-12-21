/**
 * 阅读器 web 面：静态文件服务（webServer）+ 全部 JSON endpoint 的 legacy handler 工厂。
 * 静态路由由 mountStatic 挂在 webServer；JSON handler 工厂被 conn-api.ts 经
 * connection.fetch 认证 exact 路由复用——本文件不再直接向 webServer 暴露数据端点。
 */

import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { zonedDayBounds, isValidDayKey, zonedDayKey } from './core/time.js'

import type { StoreLike } from './core/store.js'
import type { PrefsStore } from './core/prefs.js'
import type { NewsService } from './tools.js'
import { learnFromFeedback, unlearnFromFeedback } from './core/tune.js'
import { normalizeTopicParams, listTopics, deleteTopic, exportTopic, topicsDirOf, type TopicParams } from './topic-pipeline.js'
import { briefFileFor, briefScheduleText, briefsDirOf, mergeBriefMarkdown, newBriefTypeId, normalizeBriefType, normalizeBriefTypes, resolveBriefTypes } from './brief-types.js'
import type { BriefType } from './brief-types.js'
import { declareModelEntry } from './effort-config.js'

const BASE = '/dsh-rss-news-daily'

export interface Req {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  on(ev: string, cb: (c?: unknown) => void): void
  destroy?(): void // 可选：conn-api 的 legacyReq shim 无此方法，readBody 里 try/catch 兜底
}
export interface Res {
  statusCode: number
  setHeader(k: string, v: string): void
  end(b?: string): void
}

interface WebServerLike {
  register(opts: { kind: string; path: string; handler: (req: Req, res: Res) => void }): () => void
}

export function sendJson(res: Res, status: number, value: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(value))
}

export function readBody(req: Req, limit = 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on('data', (c: unknown) => {
      if (tooLarge) return // 超限后 reject 已结算——继续收 chunk 会把整个 body 攒进内存（DoS）
      const buf = c as Buffer
      size += buf.length
      if (size > limit) {
        tooLarge = true
        reject(new Error('body too large'))
        try { req.destroy?.() } catch { /* 套接字可能已关 */ }
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
      catch { resolve({}) }
    })
    req.on('error', reject)
  })
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

/** 同源防护：拒绝 cross-site 与 same-site 请求（阅读器只服务本实例页面）。
 *  same-site 也拒（audit P2）：本机其他端口的应用发 fetch 属 same-site——text/plain
 *  POST 可免 preflight 直达写接口（restore/import/prefs）。现代浏览器直开页面=
 *  none、同源 fetch=same-origin，均放行；无该头的非浏览器客户端不受浏览器攻击面约束。 */
export function sameSite(req: Req): boolean {
  const site = String(req.headers?.['sec-fetch-site'] || '').toLowerCase()
  return site !== 'cross-site' && site !== 'same-site'
}

/** 日历日 key 白名单（audit P2）：day 进文件路径前必须过它，防 ../ 穿越 */
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/** decodeURIComponent 对残缺 % 序列抛 URIError——路由 id 解码失败按"不存在"处理而非 500（audit-r7） */
const safeDecode = (s: string): string => { try { return decodeURIComponent(s) } catch { return s } }
/** 年库 JSON 列容错：库文件本地可写——单行坏 JSON 不再让整页档案 500（与 sqlite-store jsonColumn 同口径） */
const jcol = <T>(v: unknown, fb: T): T => { try { return (v ? JSON.parse(v as string) : fb) as T } catch { return fb } }

export interface ApiDeps {
  store: StoreLike
  prefs: PrefsStore
  svc: NewsService
  configSources: Array<{ url: string; title?: string; category?: string; enabled?: boolean }>
  timezone: string
  readerPageSize: number
  digestsDir: string
  runDigest: (force?: boolean, day?: string, opts?: { peakBypass?: boolean }) => Promise<unknown>
  /** 宿主 LLM runtime（可选能力）；用于 /api/llm 列 provider/model */
  getLlm?: () => {
    listProviders(): Array<{ id: string }>
    listModels(p: string): Promise<Array<{ id: string }>>
    /** 可配置 provider 目录：拿到 settingsNs/settingsPath 才能去 settings 里读该路由的 baseURL */
    listConfigurableProviders?(): Array<{ provider: string; settingsNs: string; settingsPath: readonly string[]; declared?: boolean }>
    /** 在线询问 provider 端点 /models（pi-ai 按 provider 自解析已存凭据）；宿主未注册该 ns 的 discovery 会抛 */
    discoverModels?(ns: string, req: { provider?: string; baseURL?: string; api?: string }, signal?: AbortSignal): Promise<Array<{ id: string }>>
  } | undefined
  /** 宿主 settings 服务（可选能力）；读 provider profile 的 baseURL/api 供在线模型发现 */
  getSettings?: () => { get?(ns: string): unknown } | undefined
  /** llm 路由保存后触发：探测翻译路由推理档位，未声明的推理模型自动生成 cordis 配置 */
  probeLlmEffort?: () => void
  /** 宿主目录选择服务（可选能力）；native 能力弹系统对话框，browse/缺失时 pick-dir 返回 supported:false */
  getDirectoryPicker?: () => { capability?: () => { kind?: string; pick?: (s: AbortSignal) => Promise<string | null> } } | undefined
  /** config 层的 llm 路由对（用于 effective 判定展示） */
  configLlm?: { provider: string; model: string }
  /** config 层的调度默认（UI 覆盖的回落） */
  configSchedule?: { digestTimes: string[]; fetchTimes: string[] }
  /** 开发日志目录（prefs.devLog 开启时 LLM 全量对话 JSONL 落这里） */
  devlogDir?: string
  /** 页面活跃心跳：每个 API/静态请求都打一下——无心跳=页面已关（statusbar 2s 轮询天然是心跳） */
  onApiHit?: () => void
  /** 用户真实手势信号：前端只在最近 60s 内有鼠标/键盘/滚动/触屏交互时在 status 轮询上带 act=1——区分"页面挂机"和"人在用" */
  onGesture?: () => void
  /** 伴随插件注册的阅读器视图（/api/views；iframe tab 列表） */
  listViews?: () => Array<{ id: string; title: string; url: string; provider?: string }>
  /** 启动时间线打点（devlog/boot.log）——定位冷启动占位屏的真实空档 */
  bootMark?: (mark: string) => void
  /** 内置「时段快报」种子参数（svc.listBriefTypes 缺失时的回落——测试挂载可省略） */
  briefDefaults?: { enabled: boolean; minScore: number }
  /** 备份等旁路的告警出口（超限跳过文件等） */
  log?: { warn: (m: string) => void }
}

// === API 端点 ===

export function apiItems(deps: ApiDeps) {
  let itemsMarked = 0
  return async (req: Req, res: Res) => {
    const u = new URL(req.url || '', 'http://x')
    const day = u.searchParams.get('day') || ''
    // 形合法但非真实日历日（2025-13-45/2025-02-30）会让 zonedDayBounds 抛 RangeError、
    // 也会让 day 过滤静默失效返回全量——入口直接 400（audit-r6）
    if (day && !isValidDayKey(day)) return sendJson(res, 400, { ok: false, error: 'day 必须是有效的 YYYY-MM-DD 日期' })
    const category = u.searchParams.get('category') || ''
    const source = u.searchParams.get('source') || ''
    const q = (u.searchParams.get('q') || '').toLowerCase()
    const after = u.searchParams.get('after') || ''   // ISO 下界（含）；优先于 day
    const before = u.searchParams.get('before') || '' // ISO 上界（含）
    const unread = u.searchParams.get('unread') === '1'
    const page = Math.max(1, Number(u.searchParams.get('page')) || 1)
    const dayStart = day ? new Date(`${day}T00:00:00`).getTime() : 0 // day 已过 isValidDayKey——形合法且真实日历日
    const dayEnd = dayStart ? dayStart + 86400e3 : 0
    const sortKey = u.searchParams.get('sort') === 'fetched' ? 'fetched' : 'published'
    const qi = (deps.store as { queryItems?: (o: { day?: string; category?: string; source?: string; unread?: boolean; q?: string; sort?: string; page?: number; pageSize?: number; skipTotal?: boolean }) => { total: number; totalPending?: boolean; items: typeof deps.store.items } }).queryItems
    if (qi) { // SQLite 后端:filter/sort/FTS/分页全下推——先判再走，不碰内存窗口（冷启动时触碰会惰性引爆全量加载）
      const b = day ? zonedDayBounds(day, deps.timezone || undefined) : undefined // day 入口已 isValidDayKey——不再可能 NaN
      const t0 = Date.now()
      const r = qi.call(deps.store, { day: day || undefined, fetchedAfter: after || b?.after, fetchedBefore: before || b?.before, category: category || undefined, source: source || undefined, unread, q: q || undefined, sort: sortKey, page, pageSize: deps.readerPageSize, skipTotal: true }) // skipTotal 只在预热期生效：冷启动先回页数据，COUNT 留到窗口就绪后
      if (itemsMarked++ === 0) deps.bootMark?.(`first /api/items handler: ${Date.now() - t0}ms total=${r.total}`)
      // 响应剥 content：列表渲染只用 summary/aiSummary/translation——全文 ~14KB/条 是纯传输税（50条≈700KB JSON）
      const items = r.items.map(({ content: _c, ...rest }) => rest)
      sendJson(res, 200, { ok: true, total: r.total, ...(r.totalPending ? { totalPending: true } : {}), page, pageSize: deps.readerPageSize, items })
      return
    }
    let items = deps.store.items
    if (dayStart) items = items.filter((i) => { const t = new Date(i.fetchedAt).getTime(); return t >= dayStart && t < dayEnd })
    const afterMs = after ? Date.parse(after) : NaN, beforeMs = before ? Date.parse(before) : NaN
    if (Number.isFinite(afterMs)) items = items.filter((i) => Date.parse(i.fetchedAt) >= afterMs)
    if (Number.isFinite(beforeMs)) items = items.filter((i) => Date.parse(i.fetchedAt) <= beforeMs)
    if (category) items = items.filter((i) => i.topic === category)
    if (source) items = items.filter((i) => i.sourceId === source || i.sourceId.includes(source))
    if (unread) items = items.filter((i) => !i.state.read && !i.state.hidden)
    items = items.filter((i) => !i.state.hidden)
    if (q) items = items.filter((i) => `${i.title} ${i.summary}`.toLowerCase().includes(q))
    const keyOf = (i: (typeof items)[number]) => sortKey === 'fetched' ? i.fetchedAt : (i.publishedAt || i.fetchedAt)
    const sorted = [...items].sort((a, b) => keyOf(b).localeCompare(keyOf(a))) // sort=fetched 按抓取时间;默认按发布时间缺则回退抓取时间
    const pageSize = deps.readerPageSize
    sendJson(res, 200, {
      ok: true,
      total: sorted.length,
      page,
      pageSize,
      items: sorted.slice((page - 1) * pageSize, page * pageSize).map((i) => ({
        id: i.id, title: i.title, link: i.link, summary: i.summary,
        aiSummary: i.aiSummary, aiSummaryError: i.aiSummaryError, publishedAt: i.publishedAt, fetchedAt: i.fetchedAt,
        sourceId: i.sourceId, topic: i.topic, score: i.score, reasons: i.reasons,
        state: i.state, digestedDay: i.digestedDay,
      })),
    })
  }
}

/** 年库档案：list 扫同目录 archive-YYYY.db；items 只读按年查询（FTS/LIKE+分页，与热库同字段）。
    连接按文件复用（旧实现每请求新建 DatabaseSync——页缓存永远冷、schema 探测每回重跑）。
    计数器/状态列是按需探测的——新年库经 ensureArchiveSchema 同构硬化后走 O(1) 读数+索引筛选；
    未收敛的旧年库回落 COUNT(*)/json_extract（巡检会逐个补上）。 */
export function apiArchive(deps: ApiDeps) {
  const dir = () => dirname(deps.store.path)
  type ArchDb = { db: InstanceType<typeof DatabaseSync>; stateCols: boolean; counters: { total: number; hidden: number } | undefined }
  const cache = new Map<string, ArchDb>()
  const open = (p: string): ArchDb => {
    let e = cache.get(p)
    if (!e) {
      // DatabaseSync 对不存在路径会新建空库——探测任意 4 位年份都会在数据目录
      // 落一个空 archive-YYYY.db，从此混进 list 且永不消失；先查存在性再开
      if (!existsSync(p)) throw new Error(`archive not found: ${p}`)
      const db = new DatabaseSync(p)
      // table_xinfo 不用 table_info：VIRTUAL 生成列对后者不可见
      const cols = new Set((db.prepare('PRAGMA table_xinfo(items)').all() as Array<{ name: string }>).map((r) => r.name))
      let counters: ArchDb['counters']
      try {
        const t = db.prepare("SELECT n FROM counters WHERE key='total'").get() as { n: number } | undefined
        const h = db.prepare("SELECT n FROM counters WHERE key='hidden'").get() as { n: number } | undefined
        if (t && h) counters = { total: t.n, hidden: h.n }
      } catch { /* 旧年库无 counters 表 */ }
      e = { db, stateCols: cols.has('state_hidden'), counters }
      cache.set(p, e)
    }
    return e
  }
  return async (req: Req, res: Res) => {
    const u = new URL(req.url || '', 'http://x')
    // op 走 query（认证 exact 路由无路径参数）；路径尾巴解析仅兼容旧调用形状
    const tail = u.searchParams.get('op') ?? (u.pathname.split('/api/archive/')[1] || '').replace(/\/+$/, '')
    if (tail === 'list' || tail === '') {
      const { readdir, stat } = await import('node:fs/promises')
      const files = (await readdir(dir()).catch(() => [])).filter((f) => /^archive-\d{4}\.db$/.test(f))
      const out: Array<{ file: string; year: string; items: number; sizeKB: number }> = []
      for (const f of files) {
        const p = join(dir(), f)
        let n = -1
        try { const e = open(p); n = e.counters ? e.counters.total : (e.db.prepare('SELECT COUNT(*) c FROM items').get() as { c: number }).c } catch { cache.delete(p) /* 打不开给 -1 */ }
        const st = await stat(p).catch(() => null)
        out.push({ file: f, year: f.slice(8, 12), items: n, sizeKB: st ? Math.round(st.size / 1024) : 0 })
      }
      sendJson(res, 200, { ok: true, archives: out.sort((a, b) => b.year.localeCompare(a.year)) })
      return
    }
    if (tail === 'items') {
      const sp = u.searchParams
      const year = sp.get('year') || ''
      if (!/^\d{4}$/.test(year)) { sendJson(res, 400, { ok: false, error: 'year 必须是 4 位数字' }); return }
      let e: ArchDb
      try { e = open(join(dir(), `archive-${year}.db`)) }
      catch { sendJson(res, 404, { ok: false, error: `无 ${year} 年档案` }); return }
      try {
        const { db, stateCols, counters } = e
        const where: string[] = [stateCols ? 'state_hidden = 0' : "json_extract(state,'$.hidden') IS NOT 1"]
        const args: Array<string | number> = []
        const cat = sp.get('category'), src = sp.get('source'), q = (sp.get('q') || '').trim()
        if (cat) { where.push('topic = ?'); args.push(cat) }
        if (src) { where.push('sourceId LIKE ?'); args.push(`%${src}%`) }
        let from = 'FROM items'
        if (q) {
          let fts = false
          if (q.length >= 3) { try { db.prepare('SELECT rowid FROM items_fts LIMIT 1').get(); fts = true } catch { /* 无 FTS 表 */ } }
          if (fts) { from = 'FROM items_fts JOIN items ON items.rowid = items_fts.rowid'; where.push('items_fts MATCH ?'); args.push(`"${q.replace(/"/g, '""')}"`) }
          else { where.push('(title LIKE ? OR summary LIKE ?)'); args.push(`%${q}%`, `%${q}%`) }
        }
        const w = where.join(' AND ')
        const page = Math.max(1, Number(sp.get('page') || 1) | 0)
        const size = deps.readerPageSize
        // 无筛选且年库有计数器 → total-hidden O(1)；否则真实 COUNT（有筛选必需评估）
        const unfiltered = !cat && !src && !q
        const total = unfiltered && counters ? counters.total - counters.hidden
          : (db.prepare(`SELECT COUNT(*) c ${from} WHERE ${w}`).get(...args) as { c: number }).c
        const sortKey = sp.get('sort') === 'fetched' ? 'fetchedAt' : "COALESCE(NULLIF(publishedAt,''),fetchedAt)"
        const rows = db.prepare(`SELECT items.* ${from} WHERE ${w} ORDER BY ${sortKey} DESC LIMIT ? OFFSET ?`).all(...args, size, (page - 1) * size) as Array<Record<string, unknown>>
        // 同热库列表：剥 content 省 ~700KB/页传输（档案视图复用列表渲染，同样不读 content）
        const items = rows.map((r) => ({ ...r, content: undefined, tags: jcol(r.tags, undefined), reasons: jcol(r.reasons, []), state: jcol(r.state, {}) }))
        sendJson(res, 200, { ok: true, total, page, pageSize: size, items })
      } catch (err) { sendJson(res, 500, { ok: false, error: String((err as Error)?.message || err) }) }
      return
    }
    sendJson(res, 404, { ok: false, error: 'unknown archive endpoint' })
  }
}

export function apiDigest(deps: ApiDeps) {
  return async (req: Req, res: Res, day: string) => {
    if (!DAY_RE.test(day)) { sendJson(res, 404, { ok: false, error: `no digest for ${day}` }); return }
    const { readFile: rf } = await import('node:fs/promises')
    try {
      const kind = new URL(req.url || '', 'http://x').searchParams.get('kind')
      const file = kind === 'hourly' ? `${day}-hourly.md` : `${day}-rss-briefing.md`
      const md = await rf(join(deps.digestsDir, file), 'utf8')
      sendJson(res, 200, { ok: true, day, markdown: md })
    } catch {
      sendJson(res, 404, { ok: false, error: `no digest for ${day}` })
    }
  }
}

/** 已生效的快报类型列表（svc 注入优先；测试挂载回落到 prefs+briefDefaults 种子） */
const resolvedBriefTypes = (deps: ApiDeps): BriefType[] =>
  deps.svc.listBriefTypes?.() ?? resolveBriefTypes(deps.prefs.get(), deps.briefDefaults ?? { enabled: true, minScore: 6 })

/** 把整份类型列表落 prefs（resolve 出的虚拟内置随之固化）；变更后重挂调度钟 */
const saveBriefTypes = (deps: ApiDeps, types: BriefType[]) => {
  deps.prefs.save({ briefTypes: types })
  deps.svc.briefsChanged?.()
}

/** 快报类型 CRUD：GET 列表 / POST 新增 / PATCH :id 改 / DELETE :id 删 */
export function apiBriefTypes(deps: ApiDeps) {
  return async (req: Req, res: Res, sub: string) => {
    const method = String(req.method || 'GET').toUpperCase()
    if (method === 'GET' && !sub) {
      const types = resolvedBriefTypes(deps).map((t) => ({ ...t, scheduleText: briefScheduleText(t) }))
      // pools=伴随插件注册的条目池（UI「条目池」下拉+源 picker 用其 sourceNames）
      const pools = deps.svc?.listBriefPools?.() ?? []
      return sendJson(res, 200, { ok: true, types, pools })
    }
    if (method === 'POST' && !sub) {
      const body = await readBody(req) as Record<string, unknown>
      if (!String(body.name ?? '').trim()) return sendJson(res, 400, { ok: false, error: '快报名称不能为空' })
      const type = normalizeBriefType({ ...body, id: newBriefTypeId() })
      if (!type) return sendJson(res, 400, { ok: false, error: '快报类型参数无效' })
      saveBriefTypes(deps, [...resolvedBriefTypes(deps), type])
      return sendJson(res, 200, { ok: true, type: { ...type, scheduleText: briefScheduleText(type) } })
    }
    const id = safeDecode(sub || '')
    if (!id) return sendJson(res, 404, { ok: false, error: 'not found' })
    const types = resolvedBriefTypes(deps)
    const idx = types.findIndex((t) => t.id === id)
    if (method === 'PATCH') {
      if (idx < 0) return sendJson(res, 404, { ok: false, error: '快报类型不存在' })
      const body = await readBody(req) as Record<string, unknown>
      // 白名单字段合并；schedule 整体替换（前端总是提交完整频率对象）
      const merged: Record<string, unknown> = { ...types[idx] }
      for (const k of ['name', 'enabled', 'builtin', 'schedule', 'sourceIds', 'keywords', 'minScore', 'maxItems', 'focus', 'poolId'] as const) {
        if (body[k] !== undefined) merged[k] = body[k]
      }
      const type = normalizeBriefType({ ...merged, id })
      if (!type) return sendJson(res, 400, { ok: false, error: '快报类型参数无效' })
      types[idx] = type
      saveBriefTypes(deps, types)
      return sendJson(res, 200, { ok: true, type: { ...type, scheduleText: briefScheduleText(type) } })
    }
    if (method === 'DELETE') {
      if (idx < 0) return sendJson(res, 404, { ok: false, error: '快报类型不存在' })
      // 注册类型（伴随插件提供、prefs 未固化）删除 → enabled:false 墓碑；否则下次 resolve 又被注册表复活
      const inPrefs = (normalizeBriefTypes(deps.prefs.get().briefTypes) ?? []).some((t) => t.id === id)
      if (inPrefs) types.splice(idx, 1)
      else types[idx] = { ...types[idx], enabled: false }
      saveBriefTypes(deps, types)
      return sendJson(res, 200, { ok: true })
    }
    sendJson(res, 405, { ok: false, error: `unsupported ${method} ${sub}` })
  }
}

/** 今日快报列表读取：type=all→各类型文件按节合并（时倒序）；type=<key>→单类型文件直读（已删类型历史文件也读得到） */
export function apiBriefs(deps: ApiDeps) {
  return async (req: Req, res: Res) => {
    const u = new URL(req.url || '', 'http://x')
    const day = u.searchParams.get('day') || zonedDayKey(new Date(), deps.timezone || undefined)
    const type = u.searchParams.get('type') || 'all'
    // day/type 白名单（audit P2）：两者都进 briefFileFor 的拼路径——不校验即 ../ 任意读
    if (!DAY_RE.test(day)) return sendJson(res, 400, { ok: false, error: 'day 必须是 YYYY-MM-DD' })
    if (type !== 'all' && !/^[A-Za-z0-9_-]{1,60}$/.test(type)) return sendJson(res, 400, { ok: false, error: 'type 非法' })
    if (type !== 'all') {
      try {
        const md = await readFile(briefFileFor(deps.digestsDir, type, day), 'utf8')
        return sendJson(res, 200, { ok: true, day, markdown: md })
      } catch {
        return sendJson(res, 404, { ok: false, error: `no brief for ${day}` })
      }
    }
    const bodies: string[] = []
    try { bodies.push(await readFile(join(deps.digestsDir, `${day}-hourly.md`), 'utf8')) } catch { /* 无内置快报文件 */ }
    try {
      const bdir = briefsDirOf(deps.digestsDir)
      for (const f of await readdir(bdir)) {
        if (f.startsWith(`${day}-`) && f.endsWith('.md')) bodies.push(await readFile(join(bdir, f), 'utf8'))
      }
    } catch { /* 无 briefs 目录 */ }
    const md = mergeBriefMarkdown(day, bodies)
    if (!md) return sendJson(res, 404, { ok: false, error: `no brief for ${day}` })
    sendJson(res, 200, { ok: true, day, markdown: md })
  }
}

export function apiFeedback(deps: ApiDeps) {
  return async (req: Req, res: Res) => {
    const body = await readBody(req) as { id?: string; action?: string }
    // getItem：窗口未命中走主键点查——高摄入下被挤出窗口的库内条目照常可操作（旧逻辑直接 404）
    const item = (deps.store as { getItem?: (id: string) => (typeof deps.store.items)[number] | undefined }).getItem?.(body.id ?? '')
      ?? deps.store.items.find((i) => i.id === body.id)
    if (!item) return sendJson(res, 404, { ok: false, error: 'item not found' })
    const wasLiked = item.state.liked // unlike 前快照：决定撤销的是赞的学习还是踩的学习
    switch (body.action) {
      case 'read': item.state.read = true; break
      case 'unread': item.state.read = false; break
      case 'like': item.state.liked = 1; break
      case 'dislike': item.state.liked = -1; break
      case 'unlike': item.state.liked = 0; break
      case 'hide': item.state.hidden = true; break
      case 'translate': {
        const tr = await deps.svc.translateItem!(item.id)
        if (!tr.ok) return sendJson(res, 400, tr)
        return sendJson(res, 200, { ok: true, state: item.state, translation: tr.translation })
      }
      case 'unhide': item.state.hidden = false; break
      default: return sendJson(res, 400, { ok: false, error: `unknown action: ${body.action}` })
    }
    await deps.store.save()
    // 反馈学习：👍/👎 直接微调偏好权重（不进 tuningHistory——反馈不是显式调教）
    if (body.action === 'like' || body.action === 'dislike') {
      const { patch, learned } = learnFromFeedback(deps.prefs.get(), item, body.action)
      deps.prefs.save(patch)
      return sendJson(res, 200, { ok: true, state: item.state, learned })
    }
    // 取消赞/踩：连同反馈学习一起撤销（逆乘还原，中途调教按比例保留）
    if (body.action === 'unlike' && (wasLiked === 1 || wasLiked === -1)) {
      const { patch, learned } = unlearnFromFeedback(deps.prefs.get(), item, wasLiked === 1 ? 'like' : 'dislike')
      deps.prefs.save(patch)
      return sendJson(res, 200, { ok: true, state: item.state, learned })
    }
    sendJson(res, 200, { ok: true, state: item.state })
  }
}

export function apiSources(deps: ApiDeps) {
  return async (req: Req, res: Res, sub: string) => {
    const method = String(req.method || 'GET').toUpperCase()
    if (method === 'GET' && !sub) {
      return sendJson(res, 200, {
        ok: true,
        deletedBuiltins: (deps.store.meta.deletedBuiltin || []),
        sources: deps.svc.listSources()
          .sort((a, b) => (a.builtin === b.builtin ? (a.builtin ? 0 : (b.addedAt || '').localeCompare(a.addedAt || '')) : a.builtin ? 1 : -1)) // 用户源在最上且按添加时间倒序
          .map((s) => ({
          id: s.id, url: s.url, title: s.title, category: s.category, tier: s.tier, lang: s.lang,
          enabled: s.enabled, builtin: s.builtin, summarize: s.summarize, stream: s.stream, proxy: s.proxy, cooldownHours: s.cooldownHours,
          score: s.score, translate: s.translate, brief: s.brief, digest: s.digest, health: s.health,
        })),
      })
    }
    if (method === 'POST' && sub === 'preview') { // 预览：验证+抓取不落库，确认后再走 add
      const body = await readBody(req) as { url?: string; title?: string; category?: string }
      try {
        const pv = await deps.svc.previewSource!({ url: String(body.url || ''), title: body.title, category: body.category })
        return sendJson(res, 200, { ok: true, ...pv })
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String((e as Error)?.message || e) })
      }
    }
    if (method === 'POST' && !sub) {
      const body = await readBody(req) as { url?: string; title?: string; category?: string; score?: boolean; translate?: boolean; brief?: boolean; digest?: boolean }
      try {
        const flags = Object.fromEntries((['score', 'translate', 'brief', 'digest'] as const).filter((k) => typeof body[k] === 'boolean').map((k) => [k, body[k]]))
        const src = await deps.svc.addSource({ url: String(body.url || ''), title: body.title, category: body.category, ...flags })
        return sendJson(res, 200, { ok: true, source: { id: src.id, url: src.url, title: src.title } })
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String((e as Error)?.message || e) })
      }
    }
    const id = safeDecode((sub || '').split('?')[0])
    if (method === 'PATCH') {
      const body = await readBody(req) as { enabled?: boolean; title?: string; action?: string; summarize?: boolean; category?: string; proxy?: string | boolean | null; cooldownHours?: number | null; score?: boolean; translate?: boolean; brief?: boolean; digest?: boolean }
      if (body.action === 'restore') {
        const ok = await (deps.svc as { restoreSource?: (u: string) => Promise<boolean> }).restoreSource?.(id)
        return sendJson(res, ok ? 200 : 404, { ok: !!ok })
      }
      if (body.action === 'retry') {
        const found = await deps.svc.retrySource(id) // 冷却源手动复活：清 cooldownUntil + failStreak
        return sendJson(res, found ? 200 : 404, { ok: found })
      }
      if (typeof body.enabled === 'boolean') await deps.svc.setEnabled(id, body.enabled)
      if (typeof body.summarize === 'boolean') await deps.svc.setSummarize(id, body.summarize)
      await deps.svc.updateSource(id, body as Record<string, unknown>)
      return sendJson(res, 200, { ok: true })
    }
    if (method === 'DELETE') {
      const removed = await deps.svc.removeSource(id)
      return sendJson(res, removed ? 200 : 404, { ok: removed })
    }
    sendJson(res, 405, { ok: false, error: `unsupported ${method} ${sub}` })
  }
}

/** AI 专题：列表/详情/生成/预览/再生成/导出/删除。读操作走 topics/ 目录文件；写操作经 svc。 */
export function apiTopics(deps: ApiDeps) {
  const activeIds = async () => { // 在跑+排队的 id：列表懒修复要放行它们（不能把自己修成 error）
    const p = deps.svc.topicProgress ? await deps.svc.topicProgress().catch(() => undefined) : undefined
    return { activeId: p?.running ? (p.id || '') : '', queuedIds: p?.queuedIds || [] }
  }
  return async (req: Req, res: Res, sub: string) => {
    const method = String(req.method || 'GET').toUpperCase()
    const parts = sub.split('/').filter(Boolean) // '' | '<id>' | '<id>/<act>' | 'preview'
    // GET /api/topics —— 列表（generating/queued 懒修复，排除在跑的与在内存队列里的）
    if (method === 'GET' && parts.length === 0) {
      const topics = await listTopics(deps.digestsDir, await activeIds())
      return sendJson(res, 200, { ok: true, topics })
    }
    // POST /api/topics —— 校验后同步落 generating/queued 元数据，fire-and-forget；busy 时进内存队列
    if (method === 'POST' && parts.length === 0) {
      const body = await readBody(req) as Record<string, unknown>
      const norm = normalizeTopicParams(body)
      if (!norm.ok) return sendJson(res, 400, { ok: false, error: norm.error })
      if (!deps.svc.runTopic) return sendJson(res, 501, { ok: false, error: 'topic service unavailable' })
      const r = await deps.svc.runTopic(norm.params, { peakBypass: body.peakBypass === true })
      return sendJson(res, r.ok ? 200 : 409, r)
    }
    // POST /api/topics/preview —— 只读候选预览；不调 LLM、不受生成锁限制；page 翻页入文集
    if (method === 'POST' && parts[0] === 'preview' && parts.length === 1) {
      const body = await readBody(req)
      const norm = normalizeTopicParams(body)
      if (!norm.ok) return sendJson(res, 400, { ok: false, error: norm.error })
      if (!deps.svc.previewTopic) return sendJson(res, 501, { ok: false, error: 'topic service unavailable' })
      const page = typeof (body as { page?: unknown }).page === 'number' ? (body as { page: number }).page : 1
      const filterSourceId = typeof (body as { filterSourceId?: unknown }).filterSourceId === 'string' && (body as { filterSourceId: string }).filterSourceId
        ? (body as { filterSourceId: string }).filterSourceId : undefined
      const r = await deps.svc.previewTopic(norm.params, page, filterSourceId)
      return sendJson(res, 200, { ok: true, ...r })
    }
    const id = parts[0] || ''
    if (!/^[A-Za-z0-9_-]{4,40}$/.test(id)) return sendJson(res, 404, { ok: false, error: 'unknown topics endpoint' })
    const act = parts[1] || ''
    // GET /api/topics/:id —— {meta, markdown?}；generating/queued/error 无 markdown，前端渲状态卡
    if (method === 'GET' && !act) {
      const meta = (await listTopics(deps.digestsDir, await activeIds())).find((m) => m.id === id)
      if (!meta) return sendJson(res, 404, { ok: false, error: 'not found' })
      // markdown 只要落过盘就返回——重生成/排队/失败期间旧版仍可读，前端按 meta.status 叠状态条
      const markdown = await readFile(join(topicsDirOf(deps.digestsDir), `${id}.md`), 'utf8').catch(() => undefined)
      return sendJson(res, 200, { ok: true, meta, ...(markdown !== undefined ? { markdown } : {}) })
    }
    if (method !== 'POST') return sendJson(res, 405, { ok: false, error: `unsupported ${method}` })
    // 写动作与列表同口径：listTopics+activeIds——僵死 generating/queued 先修成 error（可删可再生），真在跑/排队的才挡住
    const metas = await listTopics(deps.digestsDir, await activeIds())
    const meta = metas.find((m) => m.id === id)
    if (!meta) return sendJson(res, 404, { ok: false, error: 'not found' })
    if (act === 'regen') { // 覆盖重生成：body 带 keywords=修改专题按新参数重跑，空 body=沿用 meta 参数；generating/queued 行禁用
      if (meta.status === 'generating' || meta.status === 'queued') return sendJson(res, 409, { ok: false, error: '生成中/排队中不可重生成' })
      if (!deps.svc.regenTopic) return sendJson(res, 501, { ok: false, error: 'topic service unavailable' })
      const body = await readBody(req).catch(() => ({})) as Record<string, unknown>
      let params: TopicParams | undefined
      if (Array.isArray(body.keywords)) { // 修改专题提交：整包新参数归一化后落 meta 重跑
        const n = normalizeTopicParams(body)
        if (!n.ok) return sendJson(res, 400, { ok: false, error: n.error })
        params = n.params
      }
      const r = await deps.svc.regenTopic(id, params, { peakBypass: body.peakBypass === true })
      return sendJson(res, r.ok ? 200 : 409, r)
    }
    if (act === 'delete') { // 前端二次确认已到才到；generating 行禁用；queued 先摘内存队列再删档
      if (meta.status === 'generating') return sendJson(res, 409, { ok: false, error: '生成中不可删除' })
      if (meta.status === 'queued') deps.svc.dequeueTopic?.(id)
      await deleteTopic(deps.digestsDir, id)
      return sendJson(res, 200, { ok: true })
    }
    if (act === 'export') {
      if (meta.status !== 'done') return sendJson(res, 409, { ok: false, error: '仅已完成的专题可导出' })
      const body = await readBody(req) as { dir?: string }
      const target = (typeof body.dir === 'string' && body.dir.trim()) ? body.dir.trim() : join(dirname(deps.store.path), 'exports')
      try {
        const file = await exportTopic(deps.digestsDir, id, target)
        return sendJson(res, 200, { ok: true, file })
      } catch (e) { return sendJson(res, 500, { ok: false, error: String((e as Error)?.message || e) }) }
    }
    sendJson(res, 404, { ok: false, error: 'unknown topics endpoint' })
  }
}

export function apiOpml(deps: ApiDeps) {
  return async (req: Req, res: Res) => {
    const method = String(req.method || 'GET').toUpperCase()
    if (method === 'GET') {
      const opml = await deps.svc.exportOpml()
      res.statusCode = 200
      res.setHeader('content-type', 'text/xml; charset=utf-8')
      res.setHeader('content-disposition', 'attachment; filename="dsh-rss-news-daily.opml"')
      res.end(opml)
      return
    }
    if (method === 'POST') {
      const body = await readBody(req, 4 * 1024 * 1024) as { opml?: string }
      try {
        const r = await deps.svc.importOpml(String(body.opml || ''))
        return sendJson(res, 200, { ok: true, ...r })
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String((e as Error)?.message || e) })
      }
    }
    sendJson(res, 405, { ok: false, error: `unsupported ${method}` })
  }
}

export function apiPrefs(deps: ApiDeps) {
  return async (req: Req, res: Res) => {
    const method = String(req.method || 'GET').toUpperCase()
    if (method === 'GET') return sendJson(res, 200, { ok: true, prefs: deps.prefs.get() })
    if (method === 'POST') {
      const body = await readBody(req) as Partial<ReturnType<PrefsStore['get']>>
      // 只落显式给出的字段——undefined 会让 normalizePrefs 把已学权重清成默认
      const patch = Object.fromEntries(Object.entries({
        topics: body.topics, keywords: body.keywords,
        bannedKeywords: body.bannedKeywords, sourceWeight: body.sourceWeight,
        proxyUrl: body.proxyUrl, autoTranslate: body.autoTranslate, translateTitleOnly: body.translateTitleOnly,
        showNavEntry: body.showNavEntry, loopGuard: body.loopGuard, backup: body.backup,
        devLog: body.devLog, notifyDesktop: body.notifyDesktop,
        digestOpts: body.digestOpts, subscribedTopics: body.subscribedTopics,
        fontSize: body.fontSize, llmConcurrency: body.llmConcurrency, wide: body.wide,
        contentBlocklist: body.contentBlocklist, stubLimits: body.stubLimits, tokenPrice: body.tokenPrice,
        peak: body.peak, briefTypes: body.briefTypes,
      }).filter(([, v]) => v !== undefined))
      deps.prefs.save(patch)
      // 名单变更后回扫存量：新加词条命中的短正文条目立刻隐藏（删词条不解隐——hidden 可能来自别的途径）
      if (body.contentBlocklist !== undefined) await deps.svc?.rescanStubContent?.()
      // 高峰窗口变更：重挂边界定时器；若已在峰外立刻放行挂起任务+补跑欠账
      if (body.peak !== undefined) deps.svc?.peakChanged?.()
      // 快报类型整表覆盖写入（UI 之外的直接改表路径）：重挂调度钟
      if (body.briefTypes !== undefined) deps.svc?.briefsChanged?.()
      return sendJson(res, 200, { ok: true, prefs: deps.prefs.get() })
    }
    sendJson(res, 405, { ok: false, error: `unsupported ${method}` })
  }
}

/** ?provider= 的在线补单：手写目录 provider（omlx 类本地网关）的 models 清单是配路时刻的
 *  快照——端点删模型/下新模型后快照照旧。仅对用户声明型路由（declared，宿主目录不提供兜底
 *  catalog、清单本就来自端点或手填）走 model discovery 问 {baseURL}/models；答了就用活清单
 *  （已删模型才会消失），任何一步不可用/失败回落配置快照。目录型 provider 不问——在线列表会
 *  冲掉用户在配置里精选的模型子集。 */
const liveSkipLogged = new Set<string>() // 按 provider+原因只记一次——llm.log 不被开页刷量

/** cordis.patch.yml 窄行解析：providers: → <provider>: → baseURL/api 标量。
 *  文件由 `omlx launch dsh` 等工具生成、缩进稳定——不引 yaml 依赖。 */
function patchProviderScalars(text: string, provider: string): { baseURL?: string; api?: string } | undefined {
  const lines = text.split('\n')
  const indent = (l: string) => l.length - l.trimStart().length
  const meaningful = (l: string) => l.trim() !== '' && !l.trim().startsWith('#')
  const scalar = (l: string): string | undefined => {
    const v = l.slice(l.indexOf(':') + 1).trim().replace(/\s+#.*$/, '').trim()
    if (!v) return undefined
    const q = v[0]
    return v.length > 1 && (q === '"' || q === "'") && v.endsWith(q) ? v.slice(1, -1) : v
  }
  const keyRe = new RegExp(`^\\s*${provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(?:#.*)?$`)
  const pi = lines.findIndex((l) => /^\s*providers:\s*(?:#.*)?$/.test(l))
  if (pi < 0) return undefined
  const pIndent = indent(lines[pi])
  let ki = -1
  for (let i = pi + 1; i < lines.length; i++) {
    const l = lines[i]
    if (!meaningful(l)) continue
    if (indent(l) <= pIndent) break
    if (keyRe.test(l)) { ki = i; break }
  }
  if (ki < 0) return undefined
  const kIndent = indent(lines[ki])
  const out: { baseURL?: string; api?: string } = {}
  for (let j = ki + 1; j < lines.length; j++) {
    const l = lines[j]
    if (!meaningful(l)) continue
    if (indent(l) <= kIndent) break
    if (/^\s*baseURL\s*:/.test(l)) out.baseURL = scalar(l)
    else if (/^\s*api\s*:/.test(l)) out.api = scalar(l)
  }
  return out
}

/** settings 服务对第三方插件不可见时，直读 profile 的 cordis.patch.yml 拿
 *  providers.<provider> 的 baseURL/api。候选：本包装在 profile/node_modules
 *  下时 lib/api.js 上三级即 profile 根；否则扫 <dshHome>/profiles/*。 */
async function patchProviderEntry(provider: string): Promise<{ baseURL?: string; api?: string } | undefined> {
  const candidates: string[] = []
  try {
    // fileURLToPath(URL('.')) 本身就是模块目录（lib/）——此前又叠了一层 dirname
    // 把候选顶到了 profiles/ 根（死路径）；lib 上三级 = profile 根
    candidates.push(join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'cordis.patch.yml'))
  } catch { /* 非 file: 模块时忽略 */ }
  try {
    const dshHome = process.env.DSH_HOME || join(process.env.HOME || homedir(), '.dsh')
    for (const prof of await readdir(join(dshHome, 'profiles')))
      candidates.push(join(dshHome, 'profiles', prof, 'cordis.patch.yml'))
  } catch { /* profiles 目录不存在 */ }
  for (const file of candidates) {
    const text = await readFile(file, 'utf8').catch(() => '')
    const entry = text ? patchProviderScalars(text, provider) : undefined
    if (entry?.baseURL) return entry
  }
  return undefined
}

async function listLiveModels(deps: ApiDeps, runtime: NonNullable<ReturnType<NonNullable<ApiDeps['getLlm']>>>, provider: string): Promise<string[] | undefined> {
  const skip = (reason: string): undefined => {
    const key = `${provider}:${reason}`
    if (!liveSkipLogged.has(key)) { liveSkipLogged.add(key); deps.bootMark?.(`llm-live skip ${provider}: ${reason}`) }
    return undefined
  }
  if (typeof runtime.listConfigurableProviders !== 'function' || typeof runtime.discoverModels !== 'function') return skip('no discovery api')
  const settings = deps.getSettings?.() as { get?: (ns: string) => unknown; section?: (ns: string) => unknown } | undefined
  const readNs = (ns: string): unknown => settings?.get?.(ns) ?? settings?.section?.(ns)
  try {
    const entry = runtime.listConfigurableProviders().find((e) => e.provider === provider)
    if (!entry?.declared) return undefined // 目录型 provider：配置清单即精选子集，不问端点
    let profile: unknown = readNs(entry.settingsNs)
    for (const seg of entry.settingsPath) profile = (profile as Record<string, unknown> | null | undefined)?.[seg]
    let { baseURL, api } = (profile ?? {}) as { baseURL?: string; api?: string }
    if (!baseURL) { // settings 服务拿不到 → 直读 profile 的 cordis.patch.yml
      const patch = await patchProviderEntry(provider)
      baseURL = patch?.baseURL
      api ??= patch?.api
    }
    if (!baseURL) return skip('no baseURL via settings or patch')
    const ids = (await runtime.discoverModels(entry.settingsNs, { provider, baseURL, api }, AbortSignal.timeout(4_000))).map((m) => m.id)
    if (ids.length === 0) return skip('endpoint listed zero models')
    return ids
  } catch (e) { return skip(`discover failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`) }
}

/** 保存的模型不在路由声明清单（runtime.listModels）时补登 cordis.patch.yml——
 *  在线发现会把"端点已加载但 pi-ai 未声明"的模型放进下拉，选了必 UNKNOWN_MODEL。
 *  pendingRestart：已写入/已存在但 runtime 不可见，重启生效；undeclared：写不进去的原因。 */
async function declareIfMissing(runtime: NonNullable<ReturnType<NonNullable<ApiDeps['getLlm']>>>, provider: string, model: string): Promise<{ pendingRestart?: true; undeclared?: string }> {
  try {
    const declared = await runtime.listModels(provider).then((ms) => ms.map((m) => m.id)).catch(() => undefined)
    if (declared?.includes(model)) return {}
    const r = await declareModelEntry(provider, model)
    if (r.kind === 'written' || r.kind === 'exists') return { pendingRestart: true }
    return { undeclared: r.detail }
  } catch (e) { return { undeclared: (e instanceof Error ? e.message : String(e)).slice(0, 120) } }
}

/** /api/llm：GET 列 provider（?provider=p 时列其 model）；POST 设/清 UI 模型覆盖 */
export function apiLlm(deps: ApiDeps) {
  return async (req: Req, res: Res) => {
    const method = String(req.method || 'GET').toUpperCase()
    const runtime = deps.getLlm?.()
    const ui = deps.prefs.get().llm
    const cfg = deps.configLlm
    const effective = ui?.provider && ui?.model ? 'ui' : (cfg?.provider && cfg?.model ? 'config' : 'auto')
    const current = effective === 'ui' ? ui! : effective === 'config' ? cfg! : { provider: '', model: '' }
    if (method === 'GET') {
      if (!runtime) return sendJson(res, 200, { ok: true, available: false, providers: [], models: [], current, effective })
      const u = new URL(req.url || '', 'http://x')
      const provider = u.searchParams.get('provider') || ''
      const providers = runtime.listProviders().map((p) => ({ id: p.id }))
      let models: string[] = []
      if (provider) {
        models = (await listLiveModels(deps, runtime, provider))
          ?? (await runtime.listModels(provider).catch(() => [])).map((m) => m.id)
      }
      // 待重启判定：已选模型不在 runtime 声明清单——多半是补登的条目等重启生效（也可能是配置失效）
      const pendingCheck = async (route?: { provider: string; model: string }): Promise<boolean> => {
        if (!route?.provider || !route.model) return false
        const declared = await runtime.listModels(route.provider).then((ms) => ms.map((m) => m.id)).catch(() => undefined)
        return declared !== undefined && !declared.includes(route.model)
      }
      const pending: { llm?: true; translate?: true } = {}
      if (await pendingCheck(effective === 'ui' ? ui : effective === 'config' ? cfg : undefined)) pending.llm = true
      if (await pendingCheck(deps.prefs.get().translateLlm)) pending.translate = true
      return sendJson(res, 200, { ok: true, available: true, providers, models, current, effective, ...(pending.llm || pending.translate ? { pending } : {}) })
    }
    if (method === 'POST') {
      const body = await readBody(req) as { provider?: string; model?: string; scope?: string }
      const provider = String(body.provider || '').trim()
      const model = String(body.model || '').trim()
      const extra = provider && model && runtime ? await declareIfMissing(runtime, provider, model) : {}
      if (body.scope === 'translate') {
        if (provider && model) deps.prefs.save({ translateLlm: { provider, model } })
        else deps.prefs.save({ translateLlm: undefined })
        deps.probeLlmEffort?.() // 翻译路由变了：后台探测是否需要生成 effort 配置
        return sendJson(res, 200, { ok: true, translateLlm: deps.prefs.get().translateLlm, ...extra })
      }
      if (provider && model) deps.prefs.save({ llm: { provider, model } })
      else deps.prefs.save({ llm: undefined }) // 空对 = 清除覆盖回自动
      deps.probeLlmEffort?.() // 日报路由是翻译的回落——同样复探
      return sendJson(res, 200, { ok: true, llm: deps.prefs.get().llm, ...extra })
    }
    sendJson(res, 405, { ok: false, error: `unsupported ${method}` })
  }
}

// webDir 惰性缓存+兜底：宿主热重载可能产出 import.meta.url 残缺的僵尸模块实例（market 升级窗口实测崩溃，
// ERR_INVALID_URL input '.'）——此时静态服务降级 500 而不是让异常穿透崩宿主；冷启动实例不受影响
let cachedWebDir: string | null | undefined
function webDirOf(): string | null {
  if (cachedWebDir !== undefined) return cachedWebDir
  try { cachedWebDir = join(fileURLToPath(new URL('.', import.meta.url)), 'web') } catch { cachedWebDir = null }
  return cachedWebDir
}
async function serveStatic(res: Res, rel: string): Promise<void> {
  const webDir = webDirOf()
  if (!webDir) { res.statusCode = 500; res.end('static unavailable: hot-reload instance, restart required'); return }
  const safe = rel.split('?')[0].replace(/^\/+|\.{2,}/g, '') || 'index.html'
  const file = join(webDir, safe)
  try {
    const body = await readFile(file)
    res.statusCode = 200
    res.setHeader('content-type', MIME[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream')
    res.end(body as unknown as string)
  } catch {
    res.statusCode = 404
    res.end('not found')
  }
}

/** 注册阅读器静态路由（页面+资源）；返回 disposer。MOUNT 于 ctx.inject(['webServer']) 内调用。
 *  JSON API 已全部迁往 conn-api.ts 的认证连接 exact 路由——webServer 不再暴露任何数据端点。 */
export function mountStatic(ws: WebServerLike, deps: ApiDeps): () => void {
  const disposers: Array<() => void> = []
  let firstReqMarked = false
  const guard = (fn: (req: Req, res: Res) => void | Promise<void>) => (req: Req, res: Res): Promise<void> => {
    if (!firstReqMarked) { firstReqMarked = true; deps.bootMark?.(`first request: ${req.url}`) }
    if (!sameSite(req)) { res.statusCode = 403; res.end('forbidden'); return Promise.resolve() }
    deps.onApiHit?.() // 任何请求都算页面活跃——空闲判定（integrity_check 避让）据此
    // .then 包装：fn 同步抛错发生在 Promise.resolve 求值之前会穿透——统一转 rejection 进 catch
    return Promise.resolve().then(() => fn(req, res)).catch((e) => sendJson(res, 500, { ok: false, error: String(e) }))
  }

  // 静态页（exact 匹配目录入口 + prefix 资源）
  // 注意：花括号体必须 return serveStatic 的 promise——丢弃会让 rejection 变 unhandledRejection 崩宿主（market 升级实测）
  try {
    disposers.push(ws.register({ kind: 'exact', path: `${BASE}/`, handler: guard((_q, r) => { deps.bootMark?.('index.html served'); return serveStatic(r, 'index.html') }) }))
    disposers.push(ws.register({ kind: 'exact', path: BASE, handler: guard((_q, r) => serveStatic(r, 'index.html')) }))
    // 宿主 prefix 语义 = 精确命中 p 或 p/<x>；注册必须不带尾斜杠（否则要求双斜杠才中）
    disposers.push(ws.register({ kind: 'prefix', path: `${BASE}/web`, handler: guard((q, r) => serveStatic(r, (q.url || '').replace(`${BASE}/web/`, ''))) }))
  } catch (e) {
    // 半注册回滚：register 中途抛错（重载竞争撞 duplicate 等）时已挂路由必须摘掉，否则重试必撞已注册
    for (const d of disposers.splice(0)) { try { d() } catch { /* 回滚失败不挡主错 */ } }
    throw e
  }

  return () => disposers.forEach((d) => d())
}
