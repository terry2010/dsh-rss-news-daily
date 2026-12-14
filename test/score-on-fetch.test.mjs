import { test } from 'node:test'
import assert from 'node:assert'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const mkItem = (id, over = {}) => ({
  id: `i${id}`, title: `news ${id}`, link: `https://x/${id}`, summary: `s${id}`,
  topic: '科技', sourceId: 'src1', publishedAt: new Date(Date.now() - 3600e3).toISOString(), fetchedAt: new Date().toISOString(),
  hash: `h${id}`, digestedDay: '', score: 0, reasons: [], state: { read: false, hidden: false, liked: 0 }, ...over,
})
const mkStore = async (items) => {
  const { Store } = await import('../lib/core/store.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-sof-'))
  const store = new Store({ path: join(dir, 'store.json'), log: { info() {}, warn() {}, error() {} } })
  await store.load()
  store.items.push(...items)
  store.addSource({ id: 'src1', url: 'https://x/f', title: 'Src1', category: '科技', enabled: true, builtin: false, summarize: true, addedAt: '', health: { ok: 1, fail: 0, failStreak: 0 } })
  return store
}
const mkOpts = (store, over = {}) => ({
  store, configSources: [], llmEnabled: true, summaryEnabled: true,
  summaryMaxItems: 20, summaryConcurrency: 2, summaryMaxLength: 50,
  llmTimeoutMs: 60_000, llmMaxTokens: 4096,
  digestItems: 5, perTopicLimit: 0, digestMaxLength: 800,
  llmScoreCandidates: 40, minLlmScore: 5, dedupeStories: true,
  language: 'zh', timezone: '', digestsDir: mkdtempSync(join(tmpdir(), 'rnd-dg3-')),
  log: { info() {}, warn() {}, error() {} }, ...over,
})
const mkClient = (handler) => ({ generateText: async (req) => handler(req) })
const scoreHandler = (req) => {
  const n = (req.prompt.match(/^\d+\./gm) || []).length
  return JSON.stringify(Array.from({ length: n }, (_, i) => ({ i: i + 1, s: 8, r: 'ok', t: ['T'] })))
}
const noopLog = { info() {}, warn() {}, error() {} }

test('sof: scoreNewItems 分块评分写 llmScore/tags，dupOf 不送评分', async () => {
  const { scoreNewItems } = await import('../lib/digest-pipeline.js')
  const items = [mkItem(1), mkItem(2), mkItem(3)]
  items[1].title = items[0].title // 同题 → dupOf
  const calls = []
  const client = mkClient((req) => { calls.push(req); return scoreHandler(req) })
  const n = await scoreNewItems(items, client, { llmTimeoutMs: 60_000, llmScoreCandidates: 40, llmMaxTokens: 4096 }, noopLog)
  assert.equal(n, 2) // item1+item3 评出（item2 被并）
  assert.equal(items[0].llmScore, 8)
  assert.equal(items[0].tags[0], 'T')
  assert.ok(items[1].dupOf) // 被并条目标记
  assert.equal(items[1].llmScore, undefined) // 未送评分
})

test('sof: scoreNewItems onScoreProgress 按块回报进度', async () => {
  const { scoreNewItems } = await import('../lib/digest-pipeline.js')
  const items = [mkItem(1), mkItem(2), mkItem(3)]
  const client = mkClient(scoreHandler)
  const prog = []
  const n = await scoreNewItems(items, client, {
    llmTimeoutMs: 60_000, llmScoreCandidates: 2, llmMaxTokens: 4096,
    onScoreProgress: (d, t) => prog.push([d, t]),
  }, noopLog)
  assert.equal(n, 3)
  assert.deepEqual(prog, [[2, 3], [3, 3]]) // chunkSize=2 → 2 块：覆盖 2/3 条
})

test('sof: shouldPause 协作式让位——已评块保留，未评条目不送、幂等续评', async () => {
  const { scoreNewItems } = await import('../lib/digest-pipeline.js')
  const items = [mkItem(1), mkItem(2), mkItem(3), mkItem(4)]
  let calls = 0
  const client = mkClient((req) => { calls++; return scoreHandler(req) })
  const n = await scoreNewItems(items, client, {
    llmTimeoutMs: 60_000, llmScoreCandidates: 2, llmMaxTokens: 4096,
    shouldPause: () => calls >= 1, // 第一块评完即让位（进峰）
  }, noopLog)
  assert.equal(calls, 1) // 第二块没送
  assert.equal(n, 2)
  assert.equal(items[0].llmScore, 8)
  assert.equal(items[2].llmScore, undefined) // 未评——llmScore==null 下轮幂等续评
})

test('sof: 已评分条目幂等跳过', async () => {
  const { scoreNewItems } = await import('../lib/digest-pipeline.js')
  const items = [mkItem(1, { llmScore: 7 }), mkItem(2)]
  const calls = []
  const client = mkClient((req) => { calls.push(req); return scoreHandler(req) })
  await scoreNewItems(items, client, { llmTimeoutMs: 60_000, llmScoreCandidates: 40, llmMaxTokens: 4096 }, noopLog)
  assert.equal(items[0].llmScore, 7) // 未被覆盖
  assert.equal(items[1].llmScore, 8)
})

test('sof: 评分 prompt 带分类 + 偏好注入', async () => {
  const { scoreNewItems } = await import('../lib/digest-pipeline.js')
  const calls = []
  const client = mkClient((req) => { calls.push(req); return scoreHandler(req) })
  await scoreNewItems([mkItem(1, { topic: 'AI' })], client, {
    llmTimeoutMs: 60_000, llmScoreCandidates: 40, llmMaxTokens: 4096,
    prefs: { topics: { AI: 2.0 }, keywords: {}, bannedKeywords: ['裁员'], sourceWeight: {} },
  }, noopLog)
  assert.match(calls[0].prompt, /\[AI\] news 1/)
  assert.match(calls[0].system, /特别关注：AI/)
  assert.match(calls[0].system, /屏蔽：裁员/)
})

test('sof: pickFinal 无分条目不受阈值过滤、按启发式竞争', async () => {
  const { runDailyDigest } = await import('../lib/digest-pipeline.js')
  // item1 高分有评分(8)；item2 无分但启发式强 → 无分也能入选（未评≠低分）
  const store = await mkStore([mkItem(1, { llmScore: 8 }), mkItem(2, { title: 'unique topic news' }), mkItem(3, { llmScore: 3, title: 'zzz low' })])
  const doc = await runDailyDigest(mkOpts(store, {
    llmEnabled: false, summaryEnabled: false, rescoreMissing: false,
  }))
  assert.equal(doc.itemCount >= 2, true)
  assert.doesNotMatch(doc.markdown, /zzz low/) // 有分3<阈值5被过滤
})

test('sof: rescoreMissing 补评无分候选并写回', async () => {
  const { runDailyDigest } = await import('../lib/digest-pipeline.js')
  const it = mkItem(1)
  const store = await mkStore([it])
  await runDailyDigest(mkOpts(store, { llmClient: mkClient(scoreHandler), summaryEnabled: false }))
  assert.equal(it.llmScore, 8) // 补评写回
})

test('sof: subscribedTopics 过滤未订阅分类', async () => {
  const { runDailyDigest } = await import('../lib/digest-pipeline.js')
  const store = await mkStore([mkItem(1, { topic: 'AI' }), mkItem(2, { topic: '财经' })])
  const doc = await runDailyDigest(mkOpts(store, {
    llmEnabled: false, summaryEnabled: false, subscribedTopics: ['AI'], digestItems: 10,
  }))
  assert.equal(doc.itemCount, 1)
  assert.match(doc.markdown, /news 1/)
  assert.doesNotMatch(doc.markdown, /news 2/)
})

test('sof: 领域分块渲染 + 领域速览', async () => {
  const { runDailyDigest } = await import('../lib/digest-pipeline.js')
  const store = await mkStore([mkItem(1, { topic: 'AI' }), mkItem(2, { topic: '财经', title: 'finance story' })])
  const doc = await runDailyDigest(mkOpts(store, {
    llmClient: mkClient((req) => req.system.includes('新闻价值评审') ? scoreHandler(req) : '领域摘要文本'),
    digestItems: 10,
  }))
  assert.match(doc.markdown, /## 领域目录/)
  assert.match(doc.markdown, /### AI/)
  assert.match(doc.markdown, /### 财经/)
})

test('sof: appendHourlyBrief 按节追加+同刻覆盖幂等', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-hb-'))
  const srcMap = new Map([['src1', { title: 'Src1' }]])
  const items = [mkItem(1, { llmScore: 8 }), mkItem(2, { llmScore: 4 })]
  const base = { items, sourcesById: srcMap, day: '2026-10-28', digestsDir: dir, minScore: 6, log: noopLog }
  await appendHourlyBrief({ ...base, time: '09:00' })
  await appendHourlyBrief({ ...base, time: '10:00' })
  let md = readFileSync(join(dir, '2026-10-28-hourly.md'), 'utf8')
  assert.match(md, /## 09:00 时段快报/)
  assert.match(md, /## 10:00 时段快报/)
  assert.match(md, /news 1/) // 高分条目入快报(评分不再渲染)
  assert.doesNotMatch(md, /news 2/) // 低分不入快报
  await appendHourlyBrief({ ...base, time: '09:00' }) // 同刻覆盖不重复
  md = readFileSync(join(dir, '2026-10-28-hourly.md'), 'utf8')
  assert.equal((md.match(/## 09:00/g) || []).length, 1)
})

test('sof: 高峰快报——不传 llmClient 走零 AI 路径：未评条目启发式入选+抽取式兜底+未评未译标', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-hb-peak-'))
  // 未评分条目（无 llmScore）：heuristicScores 用 score×8 兜底——0.9→7.2 入选，0.4→3.2 落选
  const items = [mkItem(1, { score: 0.9, title: 'big story' }), mkItem(2, { score: 0.4, title: 'small story' })]
  const base = { items, sourcesById: new Map([['src1', { title: 'Src1' }]]), day: '2026-10-28', time: '11:00', minScore: 6, digestsDir: dir, log: noopLog }
  const n = await appendHourlyBrief({ ...base, noTranslate: true, heuristicScores: true }) // 峰内不传任何 client——有 client 就说明接线漏了
  assert.equal(n, 1)
  const md = readFileSync(join(dir, '2026-10-28-hourly.md'), 'utf8')
  assert.match(md, /## 11:00 时段快报（高峰·未评未译）/)
  assert.match(md, /本时段 1 条入选（科技），要点：「big story」。/) // 概括走抽取式兜底而非 LLM
  assert.match(md, /big story/)
  assert.doesNotMatch(md, /small story/) // 启发式分不足落选
  // 不开 heuristicScores：未评条目 keyOf=0 全落选 → 空时段
  const dir2 = mkdtempSync(join(tmpdir(), 'rnd-hb-peak2-'))
  const n2 = await appendHourlyBrief({ ...base, items: [mkItem(3, { score: 0.9 })], digestsDir: dir2, noTranslate: true })
  assert.equal(n2, 0)
})

test('sof: appendHourlyBrief 同刻覆盖机制——marker 前缀匹配吃掉带后缀旧节（槽位调用方现传 keepExisting 不重写）', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-hb-slot-'))
  const items = [mkItem(1, { score: 0.9, title: 'big story' }), mkItem(2, { score: 0.4 })]
  const base = { items, sourcesById: new Map([['src1', { title: 'Src1' }]]), day: '2026-10-28', time: '12:04', minScore: 6, digestsDir: dir, log: noopLog }
  // 峰内先写启发式节（未评未译标）
  await appendHourlyBrief({ ...base, noTranslate: true, heuristicScores: true })
  let md = readFileSync(join(dir, '2026-10-28-hourly.md'), 'utf8')
  assert.match(md, /## 12:04 时段快报（高峰·未评未译）/)
  // 出峰槽位任务同刻重写：llmScore 评上后正式节原位替换——marker 前缀匹配吃掉带后缀的旧节
  const scored = [mkItem(1, { llmScore: 8, title: 'big story', llmReason: '重要' }), mkItem(2, { llmScore: 3 })]
  await appendHourlyBrief({ ...base, items: scored, llmClient: mkClient(() => 'AI 要点概括。') })
  md = readFileSync(join(dir, '2026-10-28-hourly.md'), 'utf8')
  assert.equal((md.match(/## 12:04 时段快报/g) || []).length, 1) // 同刻只剩一节
  assert.doesNotMatch(md, /高峰·未评未译/)                        // 后缀随旧节被吃掉
  assert.match(md, /AI 要点概括。/)                              // 正式 LLM 概括进节
})

test('sof: keepExisting——峰内正式快报不被槽位重写（概括调用一并省）', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-hb-keep-'))
  const base = { sourcesById: new Map([['src1', { title: 'Src1' }]]), day: '2026-10-28', time: '12:04', minScore: 6, digestsDir: dir, log: noopLog }
  // 峰内先写正式节（AI 评分+概括，只缺译 → 未译标）
  let briefCalls = 0
  const n = await appendHourlyBrief({ ...base, items: [mkItem(1, { llmScore: 8, title: 'big story' })], noTranslate: true, llmClient: mkClient(() => { briefCalls++; return 'AI 要点。' }) })
  assert.equal(n, 1)
  let md = readFileSync(join(dir, '2026-10-28-hourly.md'), 'utf8')
  assert.match(md, /## 12:04 时段快报（高峰·未译）/) // 已评只缺译
  assert.equal(briefCalls, 1)
  // 槽位任务低峰跑来：同刻已有节 → 早退不写、概括调用也不发
  const n2 = await appendHourlyBrief({ ...base, items: [mkItem(1, { llmScore: 9, title: 'rewritten' })], keepExisting: true, llmClient: mkClient(() => { briefCalls++; return 'x' }) })
  assert.equal(n2, 0)
  assert.equal(briefCalls, 1) // 概括调用被省
  md = readFileSync(join(dir, '2026-10-28-hourly.md'), 'utf8')
  assert.doesNotMatch(md, /rewritten/) // 原节原样保留
})

test('sof: 快报输出总结/领域速览/重要新闻三段，并在 LLM 失败时回退', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-hb-format-'))
  const items = [
    mkItem(1, { topic: 'AI', llmScore: 9, title: 'AI breakthrough', llmReason: '影响广泛' }),
    mkItem(2, { topic: '科学', llmScore: 7, title: 'Space discovery' }),
  ]
  const base = { items, sourcesById: new Map([['src1', { title: 'Src1' }]]), day: '2026-10-28', time: '11:00', minScore: 6, digestsDir: dir, log: noopLog }
  await appendHourlyBrief({ ...base, llmClient: mkClient(() => 'AI 领域发布重要进展，科学领域也有新发现。') })
  let md = readFileSync(join(dir, '2026-10-28-hourly.md'), 'utf8')
  assert.match(md, /AI 领域发布重要进展，科学领域也有新发现。/)
  assert.match(md, /### 领域速览/)
  assert.match(md, /### 重要新闻/)
  assert.match(md, /#### AI/)
  assert.match(md, /#### 科学/)

  const fallbackDir = mkdtempSync(join(tmpdir(), 'rnd-hb-fallback-'))
  // 全新 items：第一次调用会把假译文写进共享条目，不复用才能验证英文标题回退
  const items2 = [
    mkItem(3, { topic: 'AI', llmScore: 9, title: 'AI breakthrough', llmReason: '影响广泛' }),
    mkItem(4, { topic: '科学', llmScore: 7, title: 'Space discovery' }),
  ]
  await appendHourlyBrief({ ...base, items: items2, digestsDir: fallbackDir, llmClient: mkClient(() => { throw new Error('offline') }) })
  md = readFileSync(join(fallbackDir, '2026-10-28-hourly.md'), 'utf8')
  assert.match(md, /本时段 2 条入选（AI、科学），要点：「AI breakthrough」、「Space discovery」。/)

  const emptyDir = mkdtempSync(join(tmpdir(), 'rnd-hb-empty-'))
  const n = await appendHourlyBrief({ ...base, items: [], digestsDir: emptyDir })
  assert.equal(n, 0)
  // 空时段：写唯一一行说明（而不是不写文件）
  md = readFileSync(join(emptyDir, '2026-10-28-hourly.md'), 'utf8')
  assert.match(md, /> ⏳ 11:00 时段无 ≥6 分新条目，跳过。/)
  // 连续空时段：说明文案更新为计数，全文仍只有一条
  await appendHourlyBrief({ ...base, items: [], digestsDir: emptyDir, time: '12:00' })
  md = readFileSync(join(emptyDir, '2026-10-28-hourly.md'), 'utf8')
  assert.match(md, /> ⏳ 截至 12:00，已连续 2 个时段无 ≥6 分新条目。/)
  assert.equal((md.match(/> ⏳/g) || []).length, 1)
  // 恢复有内容：说明保留、沉到新时段之下，成为最近空档的标记
  await appendHourlyBrief({ ...base, digestsDir: emptyDir, time: '13:00' })
  md = readFileSync(join(emptyDir, '2026-10-28-hourly.md'), 'utf8')
  assert.equal((md.match(/> ⏳/g) || []).length, 1)
  assert.match(md, /## 13:00 时段快报[\s\S]*> ⏳ 截至 12:00/)
  // 新一轮空档：旧记录被清，全文仍只有一条（且回到最上）
  await appendHourlyBrief({ ...base, items: [], digestsDir: emptyDir, time: '14:00' })
  md = readFileSync(join(emptyDir, '2026-10-28-hourly.md'), 'utf8')
  assert.equal((md.match(/> ⏳/g) || []).length, 1)
  assert.match(md, /# 时段快报[^\n]*\n\n> ⏳ 14:00 时段无 ≥6 分新条目，跳过。\n\n## 13:00/)
})

test('sof: 快报翻译失败计 translationRetries，达上限后不再自动重试', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-hb-tl-'))
  const items = [mkItem(1, { llmScore: 8, title: 'breaking news today' }), mkItem(2, { llmScore: 7, title: 'another big story' })]
  const base = { items, sourcesById: new Map([['src1', { title: 'Src1' }]]), day: '2026-10-28', minScore: 6, digestsDir: dir, log: noopLog, summaryConcurrency: 1 }
  let tlCalls = 0
  const tlClient = mkClient(() => { tlCalls++; throw new Error('model exploded') }) // 条目级失败（非系统性）
  const brief = mkClient(() => '要点。')
  for (const time of ['09:00', '10:00', '11:00']) await appendHourlyBrief({ ...base, time, llmClient: brief, translateClient: tlClient })
  assert.equal(tlCalls, 6) // 3 轮 × 2 条
  assert.equal(items[0].state.translationRetries, 3)
  await appendHourlyBrief({ ...base, time: '12:00', llmClient: brief, translateClient: tlClient })
  assert.equal(tlCalls, 6) // 达上限 → 本轮零调用
  assert.equal(items[0].state.translation, undefined)
})

test('sof: skipTranslate 跳过快报翻译步（自动翻译关闭语义），且不打「高峰·未译」标', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-hb-tl3-'))
  const items = [mkItem(1, { llmScore: 8, title: 'breaking news today' })]
  const base = { items, sourcesById: new Map([['src1', { title: 'Src1' }]]), day: '2026-10-28', minScore: 6, digestsDir: dir, log: noopLog }
  let tlCalls = 0
  const tlClient = mkClient(() => { tlCalls++; return '标题：译题\n正文：译文' })
  await appendHourlyBrief({ ...base, time: '09:00', skipTranslate: true, llmClient: mkClient(() => '要点。'), translateClient: tlClient })
  assert.equal(tlCalls, 0) // 翻译步整个跳过（translateClient 兜底概括模型的路径也关掉）
  const md = readFileSync(join(dir, '2026-10-28-hourly.md'), 'utf8')
  assert.match(md, /## 09:00 时段快报\n/) // 无「（高峰·未译）」后缀——非高峰语义
})

test('sof: 系统性失败熔断——凭证错误不耗重试次数且快速终止队列', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-hb-tl2-'))
  const items = Array.from({ length: 6 }, (_, i) => mkItem(i + 1, { llmScore: 8, title: `breaking news story ${i}` }))
  const base = { items, sourcesById: new Map([['src1', { title: 'Src1' }]]), day: '2026-10-28', minScore: 6, digestsDir: dir, log: noopLog, summaryConcurrency: 1 }
  let tlCalls = 0
  const tlClient = mkClient(() => { tlCalls++; throw new Error('LLM call failed: error: llm-pi-ai: no credential for provider route "omlx"') })
  await appendHourlyBrief({ ...base, time: '09:00', llmClient: mkClient(() => '要点。'), translateClient: tlClient })
  assert.equal(tlCalls, 3) // 连续系统性失败达阈值即熔断，不再逐条白撞
  assert.equal(items[0].state.translationRetries, undefined) // 通道故障不消耗条目重试次数
  assert.ok(items[0].state.translationError) // 仍留错误标记供诊断
})

test('sof: 评分块失败不阻塞后续块', async () => {
  const { scoreNewItems } = await import('../lib/digest-pipeline.js')
  const items = [mkItem(1), mkItem(2), mkItem(3), mkItem(4)]
  let call = 0
  const client = mkClient((req) => {
    call++
    if (call === 1) throw new Error('llm down')
    return scoreHandler(req)
  })
  // chunkSize=2 → 2 块；第 1 块抛错，第 2 块照常评出
  const n = await scoreNewItems(items, client, { llmTimeoutMs: 60_000, llmScoreCandidates: 2, llmMaxTokens: 4096 }, noopLog)
  assert.equal(call, 2)
  assert.equal(n, 2)
  assert.equal(items[2].llmScore, 8)
  assert.equal(items[0].llmScore, undefined)
})

test('sof: 全部有分时 digest 零评分调用', async () => {
  const { runDailyDigest } = await import('../lib/digest-pipeline.js')
  const store = await mkStore([mkItem(1, { llmScore: 8 }), mkItem(2, { llmScore: 6, title: 'other story' })])
  let scoreCalls = 0
  const client = mkClient((req) => {
    if (req.system.includes('新闻价值评审')) scoreCalls++
    return req.system.includes('新闻价值评审') ? scoreHandler(req) : '摘要'
  })
  await runDailyDigest(mkOpts(store, { llmClient: client, summaryEnabled: false }))
  assert.equal(scoreCalls, 0) // 有分不补评——零评分调用
})

test('sof: 持续热点检测——跨时段条目打 hotCycles 并渲染徽标', async () => {
  const { runDailyDigest, appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-hot-'))
  // 候选池按"该日报日"圈时间窗：补跑 10-28 日报时 fetchedAt 必须落在该日窗内才入选
  const { zonedDayBounds } = await import('../lib/core/time.js')
  const b = zonedDayBounds('2026-10-28', '')
  const midDay = new Date((Date.parse(b.after) + Date.parse(b.before)) / 2).toISOString()
  const it = mkItem(1, { llmScore: 8, fetchedAt: midDay, publishedAt: midDay })
  const srcMap = new Map([['src1', { title: 'Src1' }]])
  const base = { items: [it], sourcesById: srcMap, day: '2026-10-28', digestsDir: dir, minScore: 6, log: noopLog }
  await appendHourlyBrief({ ...base, time: '09:00' })
  await appendHourlyBrief({ ...base, time: '11:00' }) // 同条目出现两个时段
  const store = await mkStore([it])
  const doc = await runDailyDigest(mkOpts(store, {
    llmEnabled: false, summaryEnabled: false, digestsDir: dir,
    day: '2026-10-28', rescoreMissing: false,
  }))
  assert.equal(it.hotCycles, 2)
  assert.match(doc.markdown, /🔥2时段/)
})
