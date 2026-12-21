import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mk = async (opts = {}) => {
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-sql-'))
  const st = new SqliteStore({ path: join(dir, 'store.db'), maxItems: 10, ...opts })
  await st.load()
  return { st, dir }
}
const mkItem = (id, over = {}) => ({
  id, sourceId: 's1', title: `T-${id}`, link: `https://x/${id}`, summary: `sum ${id}`, content: '',
  publishedAt: '2026-01-01', fetchedAt: new Date().toISOString(), hash: `h${id}`, digestedDay: '',
  topic: 'AI', score: 0, reasons: [], state: { read: false, hidden: false, liked: 0 }, ...over,
})

test('sql: probeSqlite 探测 node:sqlite+FTS5', async () => {
  const { probeSqlite } = await import('../lib/core/sqlite-store.js')
  const r = probeSqlite()
  assert.equal(r.ok, true)
  assert.equal(r.fts, true)
})

test('sql: addItems 去重(hash)+count+窗口', async () => {
  const { st } = await mk()
  assert.equal(st.addItems([mkItem('a'), mkItem('b')]), 2)
  assert.equal(st.addItems([mkItem('a')]), 0) // hash 重复忽略
  assert.equal(st.count(), 2)
  assert.equal(st.items.length, 2)
})

test('sql: 删除订阅源时删除其全部历史新闻并同步 FTS/内存窗口', async () => {
  const { st } = await mk()
  const source = { id: 'https://x/feed', url: 'https://x/feed', title: 'X', enabled: true, addedAt: '', category: 'AI', tier: 1, lang: 'en', method: 'direct', builtin: false, weight: 1, summarize: true, proxy: null, health: {} }
  st.addSource(source)
  st.addItems([mkItem('a', { sourceId: source.id, title: '删除源新闻测试' }), mkItem('b', { sourceId: 'other' })])
  assert.equal(await st.removeSource(source.id), true)
  assert.equal(st.count(), 1)
  assert.equal(st.items.length, 1)
  assert.equal(st.items[0].id, 'b')
  assert.equal(st.queryItems({ q: '删除源新闻' }).total, 0)
})

test('sql: 老 store.json 归档+sources 保留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rnd-sql-'))
  const legacy = join(dir, 'store.json')
  writeFileSync(legacy, JSON.stringify({ sources: [{ id: 'u1', url: 'https://u/feed', title: 'U', enabled: true, addedAt: '', category: 'AI', tier: 1, lang: 'zh', method: 'direct', builtin: false, weight: 1, summarize: true }] }))
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const st = new SqliteStore({ path: join(dir, 'store.db') })
  await st.load()
  assert.ok(existsSync(`${legacy}.migrated`))
  assert.equal(st.sources.find((s) => s.id === 'u1')?.url, 'https://u/feed')
  assert.equal(st.items.length, 0) // 条目不迁
})

test('sql: save 持久化窗口内修改（state/meta）', async () => {
  const { st, dir } = await mk()
  st.addItems([mkItem('a')])
  st.items[0].state.read = true
  st.meta.lastFetchAt = '2026-10-28T00:00:00Z'
  await st.save()
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const st2 = new SqliteStore({ path: join(dir, 'store.db') })
  await st2.load()
  assert.equal(st2.items[0].state.read, true)
  assert.equal(st2.meta.lastFetchAt, '2026-10-28T00:00:00Z')
})

test('sql: 脏标记覆盖嵌套 state/顶层字段/deleteProperty', async () => {
  const { st, dir } = await mk()
  st.addItems([mkItem('a'), mkItem('b')])
  const a = st.items.find((i) => i.id === 'a')
  a.state.translation = '标题\n\n正文'
  a.state.translationRetries = 2
  a.llmScore = 8.5
  a.llmReason = 'r'
  delete a.llmReason
  st.items.find((i) => i.id === 'b').tags = ['x']
  await st.save()
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const st2 = new SqliteStore({ path: join(dir, 'store.db') })
  await st2.load()
  const a2 = st2.items.find((i) => i.id === 'a')
  assert.equal(a2.state.translation, '标题\n\n正文')
  assert.equal(a2.state.translationRetries, 2)
  assert.equal(a2.llmScore, 8.5)
  assert.equal(a2.llmReason, undefined) // delete 落库为 NULL
  assert.deepEqual(st2.items.find((i) => i.id === 'b').tags, ['x'])
})

test('sql: 脏标记跨 refreshWindow 存活（删源重建窗口后 save 仍落盘在途修改）', async () => {
  const { st, dir } = await mk()
  const srcA = { id: 'https://a/feed', url: 'https://a/feed', title: 'A', enabled: true, addedAt: '', category: 'AI', tier: 1, lang: 'en', method: 'direct', builtin: false, weight: 1, summarize: true, proxy: null, health: {} }
  st.addSource(srcA)
  st.addItems([mkItem('a', { sourceId: srcA.id }), mkItem('b', { sourceId: 'other' })])
  st.items.find((i) => i.id === 'b').state.read = true // b 脏、尚未 save
  st.removeSource(srcA.id) // 删 a → refreshWindow 重建窗口（b 换新代理外壳）
  await st.save()
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const st2 = new SqliteStore({ path: join(dir, 'store.db') })
  await st2.load()
  assert.equal(st2.items.find((i) => i.id === 'b')?.state.read, true)
})

test('sql: prune 过期+低质优先', async () => {
  const old = new Date(Date.now() - 100 * 86400e3).toISOString()
  const { st } = await mk({ maxItems: 2, retentionDays: () => 90, pruneLowQuality: () => true })
  st.addItems([mkItem('exp', { fetchedAt: old })])
  await st.save()
  assert.equal(st.count(), 0) // 过期砍
  st.addItems([mkItem('lo', { llmScore: 1 }), mkItem('hi', { llmScore: 9 }), mkItem('mid', { llmScore: 5 })])
  await st.save()
  assert.equal(st.count(), 2)
  assert.equal(st.items.find((i) => i.id === 'lo'), undefined) // 低质先走
})

test('sql: queryItems filter+sort+分页', async () => {
  const { st } = await mk()
  st.addItems([
    mkItem('a', { topic: 'AI', fetchedAt: '2026-10-28T10:00:00Z' }),
    mkItem('b', { topic: '财经', fetchedAt: '2026-10-28T11:00:00Z' }),
    mkItem('c', { topic: 'AI', fetchedAt: '2026-10-27T09:00:00Z', publishedAt: '2026-10-28T01:00:00Z' }),
  ])
  let r = st.queryItems({ category: 'AI' })
  assert.equal(r.total, 2)
  r = st.queryItems({ day: '2026-10-28' })
  assert.equal(r.total, 2) // c 是 27 号抓的不算
  r = st.queryItems({ sort: 'published' })
  assert.equal(r.items[0].id, 'c') // published 序:c 最新
  r = st.queryItems({ sort: 'fetched' })
  assert.equal(r.items[0].id, 'b') // fetched 序:b 最新
  r = st.queryItems({ pageSize: 2, page: 2 })
  assert.equal(r.total, 3); assert.equal(r.items.length, 1)
})

test('sql: fetchedAfter 单独过滤用于实时本轮新增计数', async () => {
  const { st } = await mk()
  st.addItems([
    mkItem('before', { fetchedAt: '2026-10-28T09:59:59.999Z' }),
    mkItem('during-1', { fetchedAt: '2026-10-28T10:00:00.000Z' }),
    mkItem('during-2', { fetchedAt: '2026-10-28T10:00:01.000Z' }),
  ])
  const r = st.queryItems({ fetchedAfter: '2026-10-28T10:00:00.000Z', fetchedBefore: '9999-12-31', pageSize: 1 })
  assert.equal(r.total, 2)
  assert.equal(r.items.length, 1)
})

test('sql: FTS 中文子串搜索（trigram）', async () => {
  const { st } = await mk()
  st.addItems([mkItem('z', { title: '苹果手机发布新款芯片', summary: '性能提升' })])
  let r = st.queryItems({ q: '苹果手机' })
  assert.equal(r.total, 1) // trigram 3+字符子串命中
  r = st.queryItems({ q: '苹果' })
  assert.equal(r.total, 1) // <3字符降级 LIKE 也能命中
})

test('sql: NDJSON 导出→导入 roundtrip+幂等', async () => {
  const { st, dir } = await mk()
  st.addItems([mkItem('a'), mkItem('b')])
  st.addSource({ id: 'u1', url: 'https://u/f', title: 'U', enabled: true, addedAt: '', category: 'AI', tier: 1, lang: 'zh', method: 'direct', builtin: false, weight: 1, summarize: true, proxy: null, health: {} })
  const digests = join(dir, 'digests')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(digests, { recursive: true })
  writeFileSync(join(digests, '2026-10-28-rss-briefing.md'), '# daily')
  writeFileSync(join(digests, '2026-10-28-hourly.md'), '# hourly')
  const f = join(dir, 'exp.ndjson')
  const n = await st.exportNdjson(f, digests)
  assert.equal(n, 2)
  // 新库导入
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const dir2 = mkdtempSync(join(tmpdir(), 'rnd-sql-'))
  const st2 = new SqliteStore({ path: join(dir2, 'store.db') })
  await st2.load()
  const c = await st2.importNdjson(f, join(dir2, 'digests'))
  assert.equal(c.items, 2); assert.equal(c.sources, 1); assert.equal(c.digests, 2)
  assert.equal(st2.count(), 2)
  const c2 = await st2.importNdjson(f, join(dir2, 'digests')) // 幂等：重复导入 0 新增
  assert.equal(c2.items, 0)
})

test('sql: markDigested + countUndigested', async () => {
  const { st } = await mk()
  st.addItems([mkItem('a'), mkItem('b')])
  st.markDigested(['a'], '2026-10-28')
  assert.equal(st.countUndigested('2026-10-28'), 1)
})

test('sql: 低质清退不饿死未评分新条目（NULL llmScore 视为中档）', async () => {
  // 复现生产冻结：撞 cap 后新条目 llmScore=NULL，若落入启发式低质分
  // 会在评分前被清退——整条 fetch→score→brief 链断供
  const { st } = await mk({ maxItems: 3, retentionDays: () => 0, pruneLowQuality: () => true })
  st.addItems([
    mkItem('old1', { fetchedAt: '2026-10-29T01:00:00Z' }),
    mkItem('old2', { fetchedAt: '2026-10-29T02:00:00Z', score: 0.3 }),
    mkItem('hi', { fetchedAt: '2026-10-29T03:00:00Z', llmScore: 9 }),
  ])
  await st.save()
  // 新条目（llmScore NULL，启发式 score 很低）入库后应存活，最老的 old1 出局
  st.addItems([mkItem('fresh', { fetchedAt: '2026-10-30T01:00:00Z', score: 0.2 })])
  await st.save()
  assert.equal(st.count(), 3)
  assert.notEqual(st.items.find((i) => i.id === 'fresh'), undefined, 'unscored fresh item must survive prune')
  assert.equal(st.items.find((i) => i.id === 'old1'), undefined, 'oldest ungraded item should be evicted first')
})

test('sql: 配额清退保护宽限期内未评分新条目（COALESCE 地板死锁回归）', async () => {
  // 生产死锁复现：store 顶到 cap 且全是 llmScore≥5.5 的幸存者时，
  // 新条目 llmScore=NULL 按 COALESCE(·,5) 永远垫底先清——score-on-fetch
  // 在 save→prune 之后才跑，评分永远轮不到，整库冻结（12-06 起 store.db 停更）
  const { st } = await mk({ maxItems: 3, retentionDays: () => 0, pruneLowQuality: () => true })
  st.addItems([
    mkItem('s1', { llmScore: 5.5, fetchedAt: '2026-12-01T00:00:00Z' }),
    mkItem('s2', { llmScore: 7, fetchedAt: '2026-12-01T01:00:00Z' }),
    mkItem('s3', { llmScore: 9, fetchedAt: '2026-12-01T02:00:00Z' }),
  ])
  await st.save()
  st.addItems([mkItem('fresh', { fetchedAt: new Date().toISOString() })]) // 未评分+宽限内 → 保护
  await st.save()
  assert.equal(st.count(), 3)
  assert.notEqual(st.items.find((i) => i.id === 'fresh'), undefined, 'unscored fresh item must survive cap prune')
  assert.equal(st.items.find((i) => i.id === 's1'), undefined, 'lowest scored item should be evicted instead')
})

test('sql: 超宽限期的未评分条目仍可被清退（保护不变成永久豁免）', async () => {
  const { st } = await mk({ maxItems: 2, retentionDays: () => 0, pruneLowQuality: () => true })
  const staleFetched = new Date(Date.now() - 48 * 3600e3).toISOString() // 48h 前 > 24h 宽限
  st.addItems([
    mkItem('s1', { llmScore: 8 }),
    mkItem('stale-null', { fetchedAt: staleFetched }), // NULL+超宽限 → 不受保护
  ])
  await st.save()
  st.addItems([mkItem('s2', { llmScore: 9 })])
  await st.save() // count 3 > cap 2 → 质量键 stale-null=5 最低先清
  assert.equal(st.items.find((i) => i.id === 'stale-null'), undefined)
  assert.equal(st.count(), 2)
})

test('sql: queryItems excludeDigestedSince 排除消化窗口内条目', async () => {
  const { st } = await mk()
  st.addItems([
    mkItem('never', { digestedDay: '' }),
    mkItem('old-digest', { digestedDay: '2026-12-10' }),
    mkItem('boundary', { digestedDay: '2026-12-12' }), // == since 边界：digestedDay < since 才保留 → 排除
    mkItem('recent-digest', { digestedDay: '2026-12-13' }),
  ])
  const r = st.queryItems({ excludeDigestedSince: '2026-12-12' })
  assert.deepEqual(r.items.map((i) => i.id).sort(), ['never', 'old-digest'])
})

test('sql: queryItems 专题参数——sources 精确 IN / 日期 COALESCE 回退 / minScore 公式', async () => {
  const { st } = await mk()
  st.addItems([
    // publishedAt 空 → 过滤键回退 fetchedAt（2026-11-05 命中区间）
    mkItem('a', { sourceId: 's1', publishedAt: '', fetchedAt: '2026-11-05T08:00:00Z', llmScore: 8 }),
    // publishedAt 有效 → 用发布时间（fetchedAt 在区间内但发布日在区间外 → 不命中）
    mkItem('b', { sourceId: 's1', publishedAt: '2026-10-01T00:00:00Z', fetchedAt: '2026-11-06T08:00:00Z', llmScore: 9 }),
    mkItem('c', { sourceId: 's2', publishedAt: '2026-11-06T00:00:00Z', fetchedAt: '2026-11-06T08:00:00Z', llmScore: 4 }),
    // 无 llmScore → 回退 score*8（score 0.9→7.2 <8 不命中 minScore=8）
    mkItem('d', { sourceId: 's1', publishedAt: '2026-11-06T00:00:00Z', fetchedAt: '2026-11-06T08:00:00Z', score: 0.9 }),
    // hidden 条目永不出现
    mkItem('e', { sourceId: 's1', publishedAt: '2026-11-06T00:00:00Z', fetchedAt: '2026-11-06T08:00:00Z', llmScore: 10, state: { read: false, hidden: true, liked: 0 } }),
  ])
  const range = { publishedAfter: '2026-11-01T00:00:00Z', publishedBefore: '2026-11-08T00:00:00Z' }
  const all = st.queryItems({ ...range })
  assert.deepEqual(all.items.map((i) => i.id).sort(), ['a', 'c', 'd']) // b 发布日出区间、e 隐藏
  const bySrc = st.queryItems({ ...range, sources: ['s1'] })
  assert.deepEqual(bySrc.items.map((i) => i.id).sort(), ['a', 'd']) // c 源 s2 排除（精确 IN，不做 LIKE）
  const hi = st.queryItems({ ...range, minScore: 8 })
  assert.deepEqual(hi.items.map((i) => i.id), ['a']) // c=4、d=7.2 都不够
})

test('sql: 导入进行中 save() 不撞事务/不误杀导入（audit-r5 回归）', async () => {
  const { st, dir } = await mk()
  // 行多→for-await 多次让出→导入事务悬空窗口足够大；旧实现 save() 的 BEGIN 撞
  // "within a transaction"，其 catch ROLLBACK 还会把导入事务整体误杀
  const items = Array.from({ length: 20_000 }, (_, i) => ({ type: 'item', data: mkItem(`imp${i}`) }))
  const f = join(dir, 'bulk.ndjson')
  writeFileSync(f, items.map((o) => JSON.stringify(o)).join('\n') + '\n')
  const digests = join(dir, 'digests')
  const p = st.importNdjson(f, digests)
  const saveErrs = []
  for (let i = 0; i < 30; i++) { // 导入全程反复 save——至少有一次落在事务悬空窗口内
    await new Promise((r) => setImmediate(r))
    st.meta.lastFetchAt = `t${i}`
    await st.save().catch((e) => saveErrs.push(e))
  }
  const c = await p
  assert.deepEqual(saveErrs, [], 'save() during import must not throw')
  assert.equal(c.items, 20_000)
  assert.equal(st.count(), 20_000)
})

test('sql: 并发 NDJSON 导入串行化不互杀事务（audit-r5）', async () => {
  const { st, dir } = await mk()
  const f = join(dir, 'a.ndjson')
  writeFileSync(f, [mkItem('x'), mkItem('y')].map((d) => JSON.stringify({ type: 'item', data: d })).join('\n') + '\n')
  // 旧实现：第二个导入的 BEGIN 撞 within-a-transaction，其 catch ROLLBACK 误杀首个事务
  const [c1, c2] = await Promise.all([st.importNdjson(f, join(dir, 'd1')), st.importNdjson(f, join(dir, 'd2'))])
  assert.equal(c1.items + c2.items, 2) // 一个导 2、另一个幂等 0
  assert.equal(st.count(), 2)
})

test('sql: NDJSON 导入消毒畸形条目/拒非 http(s) 源（audit-r6 回归）', async () => {
  const { st, dir } = await mk()
  const lines = [
    // 畸形条目：数字标题/字符串 tags/标量 state/数字时间戳/对象 sourceId——全部归一不炸下游
    { type: 'item', data: { id: 'bad1', title: 123, link: null, tags: 'oops', reasons: {}, state: 'x', fetchedAt: 1700000000000, score: 'high', sourceId: { evil: 1 }, publishedAt: 1700000000000 } },
    // 无 id 条目无法寻址——丢弃计 skipped
    { type: 'item', data: { title: 'no id' } },
    // 非 http(s) 源拒收；正常源收
    { type: 'source', data: { id: 'sx', url: 'javascript:alert(1)', title: 'evil' } },
    { type: 'source', data: { id: 's-ok', url: 'https://example.com/feed.xml', title: 'ok' } },
  ]
  const f = join(dir, 'dirty.ndjson')
  writeFileSync(f, lines.map((o) => JSON.stringify(o)).join('\n') + '\n')
  const c = await st.importNdjson(f, join(dir, 'digests'))
  assert.equal(c.items, 1)   // bad1 消毒后入库
  assert.equal(c.sources, 1) // 仅 http(s) 源
  assert.equal(c.skipped, 2) // 无 id 条目 + javascript: 源
  const r = st.queryItems({})
  const it = r.items.find((i) => i.id === 'bad1')
  assert.ok(it, 'coerced item must be stored')
  assert.equal(it.title, '')          // 数字标题 → ''
  assert.equal(typeof it.fetchedAt, 'string')
  assert.ok(it.fetchedAt.includes('T'), 'epoch ms → ISO')
  assert.equal(it.score, 0)           // 'high' → 0
  assert.deepEqual(it.state, { read: false, hidden: false, liked: 0 })
  assert.ok(Array.isArray(it.tags) || it.tags === undefined)
  assert.ok(!st.sources.some((s) => s.url.startsWith('javascript:')), 'non-http source must not be stored')
})

test('sql: meta 形状归一——__proto__ 键与脏结构化字段加载时收敛', async () => {
  const { st, dir } = await mk()
  // 手改库/旧版脏数据场景：直接写 meta 行（NDJSON 导入不碰 meta，故走 db 层）
  const ins = st.db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)')
  ins.run('__proto__', '{"polluted":1}')
  ins.run('tokenStats', '"str"')
  ins.run('briefRuns', '"x"')
  ins.run('deletedBuiltin', '"not-array"')
  ins.run('peakDefer', '[1,2]')
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const st2 = new SqliteStore({ path: join(dir, 'store.db') })
  await st2.load()
  // 旧代码下 metaObj 原型被换成 {polluted:1}——meta.polluted 经原型链读到 1；
  // 修复后 __proto__ 键被跳过，原型保持 Object.prototype
  assert.equal(Object.getPrototypeOf(st2.meta), Object.prototype)
  assert.equal(st2.meta.polluted, undefined)
  assert.equal(st2.meta.tokenStats, undefined)   // 'str' → 丢弃（否则 addTokenStats 每次 LLM 调用 TypeError）
  assert.equal(st2.meta.briefRuns, undefined)
  assert.equal(st2.meta.deletedBuiltin, undefined)
  assert.equal(st2.meta.peakDefer, undefined)
})

test('sql: meta 合法结构化字段原样保留', async () => {
  const { st, dir } = await mk()
  const ins = st.db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)')
  ins.run('briefRuns', JSON.stringify({ hourly: '2026-01-01T08:00:00Z' }))
  ins.run('peakDefer', JSON.stringify({ since: '2026-01-01T00:00:00Z', digest: true, briefSkipped: 2 }))
  ins.run('tokenStats', JSON.stringify({ totalIn: 10, totalOut: 5, days: { '2026-01-01': { in: 10, out: 5, digest: 3, score: 2, translate: 0, topic: 0 } } }))
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const st2 = new SqliteStore({ path: join(dir, 'store.db') })
  await st2.load()
  assert.equal(st2.meta.briefRuns.hourly, '2026-01-01T08:00:00Z')
  assert.equal(st2.meta.peakDefer.since, '2026-01-01T00:00:00Z')
  assert.equal(st2.meta.peakDefer.briefSkipped, 2)
  assert.equal(st2.meta.tokenStats.days['2026-01-01'].in, 10)
})

test('sql: health 形状归一——非对象整体丢弃、条目字段收敛、__proto__ 键安全', async () => {
  const { st, dir } = await mk()
  const ins = st.db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)')
  ins.run('health', JSON.stringify({
    good: { ok: 3, fail: 1, failStreak: 0, avgMs: 120, cooldownUntil: '2026-01-02T00:00:00Z', lastError: 'boom' },
    dirty: { ok: 'x', fail: -2, failStreak: 'y', avgMs: 'z', cooldownUntil: 42, lastError: {} },
    notobj: 'str',
    nul: null,
  }))
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const st2 = new SqliteStore({ path: join(dir, 'store.db') })
  await st2.load()
  const g = st2.getHealth('good')
  assert.equal(g.ok, 3); assert.equal(g.avgMs, 120); assert.equal(g.cooldownUntil, '2026-01-02T00:00:00Z')
  const d = st2.getHealth('dirty')
  assert.equal(d.ok, 0); assert.equal(d.fail, 0); assert.equal(d.failStreak, 0) // 脏数值归零非透传
  assert.equal(d.avgMs, undefined); assert.equal(d.cooldownUntil, undefined); assert.equal(d.lastError, undefined)
  assert.equal(st2.getHealth('notobj'), undefined); assert.equal(st2.getHealth('nul'), undefined)
  // 整体非对象形状：health='str' 时丢弃——health getter 惰性重建 {}，setHealth 不再 TypeError
  ins.run('health', '"str"')
  const st3 = new SqliteStore({ path: join(dir, 'store.db') })
  await st3.load()
  assert.equal(st3.getHealth('anything'), undefined)
  st3.setHealth('x', { ok: 1, fail: 0, failStreak: 0 }) // 不抛
  assert.equal(st3.getHealth('x').ok, 1)
})

test('sql: setHealth __proto__ 源 id——own 属性落库不换原型（audit-r16）', async () => {
  const { st, dir } = await mk()
  const h = { ok: 2, fail: 1, failStreak: 1, avgMs: 50, lastError: 'e' }
  st.setHealth('__proto__', h)
  // 修复前：healthObj['__proto__']=h 触发原型 setter——原型被换成 health 形对象、own 属性不存在
  assert.equal(Object.getPrototypeOf(st.health), Object.prototype)
  assert.ok(Object.prototype.hasOwnProperty.call(st.health, '__proto__'))
  assert.equal(st.getHealth('__proto__'), h)
  // 全局 Object.prototype 未被污染
  assert.equal({}.ok, undefined)
  // save→load 往返：own __proto__ 键经 JSON 序列化保留，coerceHealthMap defineProperty 读回
  await st.save()
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const st2 = new SqliteStore({ path: join(dir, 'store.db') })
  await st2.load()
  const h2 = st2.getHealth('__proto__')
  assert.equal(h2.ok, 2); assert.equal(h2.failStreak, 1); assert.equal(h2.lastError, 'e')
})

test('sql: NDJSON 导入容忍 BOM 首行——不再静默丢首条（audit-r18）', async () => {
  const { st, dir } = await mk()
  const f = join(dir, 'bom.ndjson')
  const lines = [mkItem('b1'), mkItem('b2')].map((d) => JSON.stringify({ type: 'item', data: d }))
  writeFileSync(f, '﻿' + lines.join('\n') + '\n') // ﻿=U+FEFF BOM
  const c = await st.importNdjson(f, join(dir, 'digests'))
  assert.equal(c.items, 2)    // 旧实现：首行 \uFEFF→JSON.parse 抛错→skipped，只进 1 条
  assert.equal(c.skipped, 0)
  assert.equal(st.count(), 2)
})
