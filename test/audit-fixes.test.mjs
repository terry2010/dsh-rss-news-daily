/** 审计修复回归（2026-11）：XSS 属性注入、zip 炸弹、ReDoS、路径穿越、同源收紧、去重等价性。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

const core = '../lib/core/'

// ---- 1. parser 属性扫描：ReDoS 消除 + 语义保持 ----

test('audit: parseTag 恶意长 tag 线性完成（原正则 O(n²) 回溯）', async () => {
  const { parseFeedDocument } = await import(core + 'parser.js')
  // 400KB 无 `=` 的交替 token——旧实现在此输入上分钟级停摆
  const hostile = 'x '.repeat(200_000)
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
<item ${hostile}><title>A</title><guid>a</guid></item></channel></rss>`
  const t0 = performance.now()
  const feed = parseFeedDocument(xml)
  const ms = performance.now() - t0
  assert.equal(feed.items.length, 1, 'hostile attrs must not break item parsing')
  assert.ok(ms < 2000, `parse took ${Math.round(ms)}ms — attr scan must be linear`)
})

test('audit: parseTag 属性语义与原实现一致（引号含>/空格环绕=/实体）', async () => {
  const { parseXml } = await import(core + 'parser.js')
  const el = parseXml('<a href="http://x/a>b" title=\'单引\' data-x = " spaced " label="A&amp;B" plain=v1/>')
  assert.equal(el.attributes.href, 'http://x/a>b', 'quoted value keeps >')
  assert.equal(el.attributes.title, '单引')
  assert.equal(el.attributes['data-x'], ' spaced ', 'whitespace around = tolerated (in-quote spaces preserved as value, same as original regex)')
  assert.equal(el.attributes.label, 'A&B', 'entities decoded')
  assert.equal(el.attributes.plain, 'v1', 'unquoted value')
  // 无 = 的裸 token 不产属性；attr 名后的怪字符不死循环
  const weird = parseXml('<b =bad disabled ok=1/>')
  assert.equal(weird.attributes.ok, '1')
  assert.equal(weird.attributes.disabled, undefined)
})

// ---- 2. zip 解压配额：炸弹拦截 ----

/** 手工 zip：单条目 deflate 压缩流 + 中央目录 + EOCD（可注入解压配额） */
function craftZip(entries) {
  const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 } return t })()
  const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunks = []; const central = []; let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const payload = deflateRawSync(e.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc32(e.data), 14); local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const cen = Buffer.alloc(46)
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(8, 10)
    cen.writeUInt32LE(crc32(e.data), 16); cen.writeUInt32LE(payload.length, 20); cen.writeUInt32LE(e.data.length, 24)
    cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(offset, 42)
    chunks.push(local, name, payload)
    central.push(Buffer.concat([cen, name]))
    offset += 30 + name.length + payload.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, cd, eocd])
}

test('audit: unzipEntries 单条目解压超限拒绝（zip 炸弹）', async () => {
  const { unzipEntries } = await import(core + 'zip.js')
  const bomb = craftZip([{ name: 'store.db', data: Buffer.alloc(1024 * 1024, 0) }]) // 1MB→deflate 极小
  assert.throws(() => unzipEntries(bomb, { entry: 64 * 1024 }), /larger than/i, 'inflate over entry cap must throw')
  const ok = unzipEntries(bomb, { entry: 2 * 1024 * 1024 })
  assert.equal(ok[0].data.length, 1024 * 1024, 'under cap inflates fully')
})

test('audit: unzipEntries 全包总量超限拒绝', async () => {
  const { unzipEntries } = await import(core + 'zip.js')
  const zip = craftZip([
    { name: 'a', data: Buffer.alloc(600 * 1024, 0) },
    { name: 'b', data: Buffer.alloc(600 * 1024, 0) },
  ])
  assert.throws(() => unzipEntries(zip, { entry: 1024 * 1024, total: 1024 * 1024 }), /总量/)
})

// ---- 3. NDJSON 导入 day 穿越 ----

test('audit: importNdjson 恶意 day 不落盘穿越路径', async () => {
  const { SqliteStore } = await import(core + 'sqlite-store.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-audit-imp-'))
  const st = new SqliteStore({ path: join(dir, 'store.db') })
  await st.load()
  const digestsDir = join(dir, 'digests')
  const file = join(dir, 'evil.ndjson')
  writeFileSync(file, [
    JSON.stringify({ type: 'digest', day: '../escape', data: 'EVIL' }),
    JSON.stringify({ type: 'digest', day: '2026-11-18', kind: 'hourly', data: 'GOOD' }),
    '',
  ].join('\n'))
  const counts = await st.importNdjson(file, digestsDir)
  assert.equal(counts.digests, 1, 'only the well-formed day line imports')
  assert.equal(readFileSync(join(digestsDir, '2026-11-18-hourly.md'), 'utf8'), 'GOOD')
  assert.equal(existsSync(join(dir, 'escape-rss-briefing.md')), false, 'no traversal write')
  assert.equal(existsSync(join(digestsDir, '../escape-rss-briefing.md')), false)
})

// ---- 4. briefFileFor 消毒 ----

test('audit: briefFileFor 剥离 typeKey 中的路径字符', async () => {
  const { briefFileFor } = await import('../lib/brief-types.js')
  const out = briefFileFor('/data/digests', '../../../etc/passwd', '2026-01-02')
  assert.ok(!out.includes('..'), `must not traverse: ${out}`)
  assert.ok(out.endsWith('2026-01-02-etcpasswd.md'), out)
  assert.equal(briefFileFor('/d', 'hourly', '2026-01-02'), '/d/2026-01-02-hourly.md')
})

// ---- 5. dedupeStories 倒排索引与全量对比等价 ----

test('audit: dedupeStories 倒排候选与全量两两对比结果完全一致', async () => {
  const { dedupeStories } = await import('../lib/digest-pipeline.js')
  // 参考实现：旧版 O(n²) 全量对比（语义基准）
  const reference = (items) => {
    const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    const toks = (s) => {
      const n = norm(s).replace(/([a-z0-9])([\u4e00-\u9fff])/g, '$1 $2').replace(/([\u4e00-\u9fff])([a-z0-9])/g, '$1 $2')
      const set = new Set()
      for (const w of n.split(' ').filter(Boolean)) {
        if (/[\u4e00-\u9fff]/.test(w)) for (let i = 0; i + 1 < w.length; i++) set.add(w.slice(i, i + 2))
        else set.add(w)
      }
      return set
    }
    const out = []; const tokSets = []
    for (const it of items) {
      const ts = toks(it.title)
      if (ts.size === 0) { out.push(it); tokSets.push(ts); continue }
      let hit = -1
      for (let j = 0; j < out.length; j++) {
        const inter = [...ts].filter((w) => tokSets[j].has(w)).length
        if (inter / (ts.size + tokSets[j].size - inter) > 0.55) { hit = j; break }
      }
      if (hit >= 0) { out[hit].dupCount = (out[hit].dupCount || 0) + 1; it.dupOf = out[hit].id }
      else { out.push(it); tokSets.push(ts) }
    }
    return out
  }
  const mk = (id, title) => ({ id, title, dupCount: 0, dupOf: undefined })
  let seed = 20261118
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
  const words = ['OpenAI', 'releases', 'GPT-6', 'model', '微软', '发布', '新模型', 'AI', '芯片', 'news', 'item', '苹果', '更新', '系统']
  const corpus = []
  for (let i = 0; i < 300; i++) {
    const base = words.filter(() => rnd() > 0.55)
    const t = base.length ? base.join(' ') : `solo ${i}`
    // 40% 概率同题变体：保证真实命中簇出现
    corpus.push(mk(`i${i}`, rnd() > 0.4 ? t : `${t} today`))
  }
  corpus.push(mk('e1', ''), mk('e2', '   '), mk('n1', 'News item 1'), mk('n2', 'News item 2'))
  const a = dedupeStories(structuredClone(corpus))
  const b = reference(structuredClone(corpus))
  assert.deepEqual(a.map((x) => [x.id, x.dupOf, x.dupCount]), b.map((x) => [x.id, x.dupOf, x.dupCount]))
})

// ---- 6. ssrf ipRejectReason（DNS 解析后复查） ----

test('audit: ipRejectReason 分类解析后的地址', async () => {
  const { ipRejectReason } = await import(core + 'ssrf.js')
  for (const bad of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '100.100.1.1', 'fe80::1', 'fd00::5', '::1', '::ffff:127.0.0.1', '[fe80::1%en0]', '0.0.0.0', '255.255.255.255']) {
    assert.ok(ipRejectReason(bad), `expected reject: ${bad}`)
  }
  for (const ok of ['8.8.8.8', '2606:4700::1111', '1.1.1.1']) {
    assert.equal(ipRejectReason(ok), null, `expected allow: ${ok}`)
  }
})

// ---- 7. API 同源收紧 + briefs/digest day 校验 + restore/import 门控 ----

import { mountApiForTest } from './conn-test-helper.mjs'

test('audit: sameSite 收紧——same-site 403，same-origin/无头放行', async () => {
  const { Store } = await import(core + 'store.js')
  const { PrefsStore } = await import(core + 'prefs.js')
  const store = new Store({ path: join(mkdtempSync(join(tmpdir(), 'rnd-audit-api-')), 's.json') })
  await store.load()
  const deps = {
    store,
    prefs: new PrefsStore(join(mkdtempSync(join(tmpdir(), 'rnd-audit-p-')), 'p.json')),
    svc: { status: () => ({ sources: 0, enabled: 0, items: 0, lastFetchAt: '', lastDigestDay: '', failures: [] }) },
    configSources: [], timezone: '', readerPageSize: 50, digestsDir: mkdtempSync(join(tmpdir(), 'rnd-audit-dg-')),
    runDigest: async () => {},
  }
  const call = await mountApiForTest(deps)
  for (const [site, want] of [['same-site', 403], ['cross-site', 403], ['same-origin', 200], ['', 200]]) {
    const res = await call('GET', '/status', undefined, { 'sec-fetch-site': site })
    assert.equal(res.statusCode, want, `sec-fetch-site=${JSON.stringify(site)}`)
  }
})

test('audit: /api/briefs day/type 白名单、/api/digest day 白名单', async () => {
  const { Store } = await import(core + 'store.js')
  const { PrefsStore } = await import(core + 'prefs.js')
  const store = new Store({ path: join(mkdtempSync(join(tmpdir(), 'rnd-audit-bf-')), 's.json') })
  await store.load()
  const digestsDir = mkdtempSync(join(tmpdir(), 'rnd-audit-dg2-'))
  const deps = {
    store,
    prefs: new PrefsStore(join(mkdtempSync(join(tmpdir(), 'rnd-audit-p2-')), 'p.json')),
    svc: {}, configSources: [], timezone: '', readerPageSize: 50, digestsDir, runDigest: async () => {},
  }
  const call = await mountApiForTest(deps)
  let res = await call('GET', '/briefs?day=../../x')
  assert.equal(res.statusCode, 400)
  res = await call('GET', '/briefs?type=../../evil')
  assert.equal(res.statusCode, 400)
  res = await call('GET', '/digest?day=..%2F..%2Fetc')
  assert.equal(res.statusCode, 404, 'non-day rejected outright')
  res = await call('GET', '/briefs?day=2026-11-18')
  assert.equal(res.statusCode, 404, 'valid day with no file → clean 404')
})

test('audit: /api/restore 非 .zip 拒绝、/api/import 非 .ndjson 拒绝', async () => {
  const { SqliteStore } = await import(core + 'sqlite-store.js')
  const { PrefsStore } = await import(core + 'prefs.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-audit-rt-'))
  const store = new SqliteStore({ path: join(dir, 'store.db') })
  await store.load()
  const deps = {
    store,
    prefs: new PrefsStore(join(dir, 'prefs.json')),
    svc: {}, configSources: [], timezone: '', readerPageSize: 50, digestsDir: join(dir, 'digests'),
    runDigest: async () => {},
  }
  const call = await mountApiForTest(deps)
  let res = await call('POST', '/restore', { path: '/tmp/anything.txt' })
  assert.equal(res.statusCode, 400)
  assert.match(JSON.parse(res.body).error, /\.zip/)
  res = await call('POST', '/import', { path: '/etc/passwd' })
  assert.equal(res.statusCode, 400)
  assert.match(JSON.parse(res.body).error, /ndjson/)
})

// ---- 8. tokenStats days 上限 ----

test('audit: tokenStats days 桶按 400 天上限收敛', async () => {
  const { addTokenStats } = await import(core + 'token-stats.js')
  const meta = {}
  for (let i = 0; i < 450; i++) {
    const d = new Date(Date.UTC(2025, 0, 1) + i * 86400e3).toISOString().slice(0, 10)
    addTokenStats(meta, 'digest', { inputTokens: 1, outputTokens: 1 }, d)
  }
  const keys = Object.keys(meta.tokenStats.days)
  assert.equal(keys.length, 400, 'capped at 400 day buckets')
  assert.equal(meta.tokenStats.totalIn, 450, 'lifetime totals unaffected')
  assert.ok(!meta.tokenStats.days['2025-01-01'], 'oldest buckets pruned')
  assert.ok(meta.tokenStats.days[keys[0]] < meta.tokenStats.days[keys[399]] || keys[0] > '2025-01-01', 'kept buckets are the newest')
})

// ---- 9. fetcher 读流途中 abort 不伪装成功（audit2） ----

test('audit: 响应体读流途中 abort 返回失败而非截断成功', async () => {
  const { createFetcher } = await import(core + 'fetcher.js')
  const ctrl = new AbortController()
  // 首 chunk 后永不闭合的流——只有 reader.cancel() 能把挂起的 read() 兑现成 done
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('partial')) } })
  const fetcher = createFetcher({ fetchImpl: async () => new Response(body, { status: 200 }) })
  setTimeout(() => ctrl.abort(), 20)
  const r = await fetcher('http://nonexistent.invalid/f', ctrl.signal)
  assert.ok('error' in r, 'mid-body abort must surface as failure, not a truncated success')
})

// ---- 10. exportNdjson briefs 覆盖 + 缺失目录容忍 + importNdjson rel 白名单（audit2） ----

test('audit: exportNdjson 覆盖 briefs/ 与缺失目录容忍；importNdjson rel 白名单', async () => {
  const { SqliteStore } = await import(core + 'sqlite-store.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-audit-exp-'))
  const st = new SqliteStore({ path: join(dir, 'store.db') })
  await st.load()
  // digestsDir 尚不存在（从未产出日报）也不抛
  const missing = await st.exportNdjson(join(dir, 'none.ndjson'), join(dir, 'no-such-dir'), 'digests')
  assert.equal(missing, 0)
  const digests = join(dir, 'digests')
  mkdirSync(join(digests, 'briefs'), { recursive: true })
  writeFileSync(join(digests, '2026-11-20-rss-briefing.md'), '# daily')
  writeFileSync(join(digests, 'briefs', '2026-11-20-tech.md'), '# brief')
  const f = join(dir, 'exp.ndjson')
  await st.exportNdjson(f, digests)
  const dir2 = mkdtempSync(join(tmpdir(), 'rnd-audit-imp2-'))
  const st2 = new SqliteStore({ path: join(dir2, 'store.db') })
  await st2.load()
  const c = await st2.importNdjson(f, join(dir2, 'digests'))
  assert.equal(c.digests, 2, 'daily + briefs/ custom type both round-trip')
  assert.equal(readFileSync(join(dir2, 'digests', 'briefs', '2026-11-20-tech.md'), 'utf8'), '# brief')
  // rel 穿越一律不落盘；干净 rel 正常落盘
  const evil = join(dir, 'evil-rel.ndjson')
  writeFileSync(evil, [
    JSON.stringify({ type: 'digest', rel: '../x.md', data: 'E' }),
    JSON.stringify({ type: 'digest', rel: 'briefs/../../x.md', data: 'E' }),
    JSON.stringify({ type: 'digest', rel: 'briefs\\win.md', data: 'E' }),
    JSON.stringify({ type: 'digest', rel: 'briefs/good-name.md', data: 'G' }),
  ].join('\n'))
  const c2 = await st2.importNdjson(evil, join(dir2, 'digests'))
  assert.equal(c2.digests, 1, 'only the clean rel lands')
  assert.equal(existsSync(join(dir2, 'x.md')), false, 'no traversal write outside digestsDir')
  assert.equal(readFileSync(join(dir2, 'digests', 'briefs', 'good-name.md'), 'utf8'), 'G')
})

// ---- 15. markdown 结构注入（四轮审计）：feed/用户可控串不得还原成 [x](url) 链 ----
// mdLite 无反斜杠转义——escapeLinkText/flatTopic/mdTopic 的职责是"剥掉结构符"，
// 断言口径：产物里不得出现 `](<敌意url>)` 链接目标形态；敌意 URL 作为纯文本残留可接受。

const EVIL = 'https://evil.example/x'
const mkMdItem = (id, over = {}) => ({
  id, title: `T-${id}`, link: `https://ok.example/${id}`, summary: `sum ${id}`, content: '',
  topic: 'AI', sourceId: 's1', publishedAt: '2026-01-01', fetchedAt: '2026-01-02',
  hash: `h${id}`, digestedDay: '', score: 5, llmScore: 8, reasons: [], tags: [],
  state: { read: false, hidden: false, liked: 0 }, ...over,
})

test('audit-r4: escapeLinkText 剥离结构符而非反斜杠转义', async () => {
  const { escapeLinkText } = await import('../lib/digest.js')
  const out = escapeLinkText(`[click](${EVIL}) \`code\` a]b`)
  assert.ok(!out.includes('[') && !out.includes(']') && !out.includes('`'), `brackets must be stripped: ${out}`)
  assert.ok(!out.includes('\\'), 'no backslash escapes — mdLite cannot honor them')
  assert.ok(!out.includes(']('), 'no link syntax survives')
})

test('audit-r4: renderDigest 敌意 topic/源名/标签/reasons/标题不产生敌意链接', async () => {
  const { renderDigest } = await import('../lib/digest.js')
  const md = renderDigest({
    date: '2026-01-02', language: 'zh', includeItemLinks: true,
    sourceTitles: new Map([['s1', `[src](${EVIL})`]]),
    items: [mkMdItem('a', {
      title: `[click](${EVIL})`, topic: `[t](${EVIL})`,
      reasons: [`主题偏好([k](${EVIL})×1.5)`], tags: [`[g](${EVIL})`],
    })],
    summaryText: '概述',
    domainSummaries: [{ topic: `[d](${EVIL})`, text: '领域摘要', count: 1 }],
  })
  assert.doesNotMatch(md, /\]\(https?:\/\/evil\.example/, 'no markdown link may target the hostile URL')
  assert.doesNotMatch(md, /\[click\]|\[src\]|\[t\]|\[d\]|\[g\]/, 'bracket structures stripped')
  // 敌意 URL 只许以"链接文字"残留（点击仍去真实条目 URL），不得出现在链接目标位
  assert.match(md, /\[click \(https:\/\/evil\.example\/x\)\]\(https:\/\/ok\.example\/a/, 'sanitized title still links to the real item URL')
})

test('audit-r4: appendHourlyBrief 敌意 topic/源名/标题不产生敌意链接，锚点仍对齐', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-audit-md-'))
  const n = await appendHourlyBrief({
    items: [mkMdItem('h1', { title: `[快讯](${EVIL})`, topic: `[领域](${EVIL})` })],
    sourcesById: new Map([['s1', { title: `[源](${EVIL})` }]]),
    day: '2026-01-02', time: '09:00', minScore: 0, digestsDir: dir,
    heuristicScores: true, // 无 LLM：走抽取式兜底 brief（同样进 > 引用行渲染）
  })
  assert.equal(n, 1)
  const md = readFileSync(join(dir, '2026-01-02-hourly.md'), 'utf8')
  assert.doesNotMatch(md, /\]\(https?:\/\/evil\.example/, 'no link may target the hostile URL')
  assert.doesNotMatch(md, /\[快讯\]|\[领域\]|\[源\]/, 'bracket structures stripped')
  // 领域速览锚点与 #### 标题同一消毒口径：TOC 链接文字 === H4 文本；锚点 === 文本剥引号类字符
  // （含空格的锚点 mdLite 不渲染成链——与存量多词 topic 行为一致，属已知外观限制非安全问题）
  const toc = md.match(/- \*\*\[([^\]]+)\]\(#([^)]+)\)\*\*/)
  assert.ok(toc, 'TOC entry rendered')
  assert.ok(md.includes(`#### ${toc[1]}`), `H4 heading must match TOC text: ${toc[1]}`)
  assert.equal(toc[2], toc[1].replace(/[<>"'`]/g, '').trim(), 'anchor must equal mdLite heading-id rule')
})

test('audit-r4: renderTopic 敌意关键词/焦点/标题/源名不产生敌意链接', async () => {
  const { renderTopic } = await import('../lib/topic-pipeline.js')
  const md = renderTopic({
    title: `[专题](${EVIL})`, keywords: [`[kw](${EVIL})`], focus: `[f](${EVIL})`,
    from: '', to: '', hitCount: 1, dedupCount: 0, itemCount: 1,
    usedItems: [], items: [mkMdItem('t1', { topic: `[tp](${EVIL})` })],
    sourcesById: new Map([['s1', { title: `[源](${EVIL})` }]]),
    body: '## 概述\n\n正文', createdAt: '2026-01-02T09:00:00', durationMs: 1000, degraded: true,
  })
  assert.doesNotMatch(md, /\]\(https?:\/\/evil\.example/, 'no link may target the hostile URL')
  assert.doesNotMatch(md, /\[专题\]|\[kw\]|\[f\]|\[tp\]|\[源\]/, 'bracket structures stripped')
})

test('audit-r4: queryItems FTS q 含引号/FTS 语法不炸不注入', async () => {
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-audit-fts-'))
  const st = new SqliteStore({ path: join(dir, 'store.db') })
  await st.load()
  st.addItems([mkMdItem('f1', { title: 'hello world news', summary: 'ai research' })])
  for (const q of ['a"b', '"""', 'title:x', 'NEAR(a b)', 'hello"world', '"']) {
    const r = st.queryItems({ q, pageSize: 5 }) // 不抛错即过——引号 doubling 已保证短语字面化
    assert.ok(Array.isArray(r.items))
  }
  const hit = st.queryItems({ q: 'hello', pageSize: 5 })
  assert.equal(hit.items.length, 1, 'plain term still matches via FTS')
})

// ---- 16. audit-r8 回归：NaN 冷却/权重、原型键配额、节标记锚定、ReDoS 上界、PATCH 收敛、兜底消毒 ----

test('audit-r8: scorer 非法 publishedAt/fetchedAt 不产 NaN 分数（按最旧处理）', async () => {
  const { scoreAndSelect } = await import('../lib/core/scorer.js')
  const items = [
    mkMdItem('bad', { publishedAt: 'not-a-date', fetchedAt: 'garbage!!', topic: '__proto__' }),
    mkMdItem('ok', {}),
  ]
  const out = scoreAndSelect(items, new Map(), 10, { digestDay: '2026-01-02' })
  for (const it of out) assert.ok(Number.isFinite(it.score), `score must be finite: ${it.id}=${it.score}`)
})

test('audit-r8: importNdjson 源行脏字段归一化（cooldownHours/weight/tier 不再带毒入库）', async () => {
  const { SqliteStore } = await import(core + 'sqlite-store.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-audit-src-'))
  const st = new SqliteStore({ path: join(dir, 'store.db') })
  await st.load()
  const file = join(dir, 'in.ndjson')
  writeFileSync(file, JSON.stringify({
    type: 'source',
    data: { url: 'https://dirty.example/feed', title: 'Dirty', method: 'direct', cooldownHours: 'abc', weight: 'heavy', tier: 9, enabled: 'yes' },
  }) + '\n')
  await st.importNdjson(file, join(dir, 'digests'))
  const s = st.sources.find((x) => x.url === 'https://dirty.example/feed')
  assert.ok(s, 'dirty source still imports — normalized, not skipped')
  assert.equal(s.weight, 1, 'non-numeric weight falls back to 1')
  assert.equal(s.cooldownHours, undefined, 'non-numeric cooldownHours dropped')
  assert.equal(s.tier, 3, 'out-of-range tier falls back')
  assert.equal(s.enabled, true, 'non-boolean enabled normalized')
})

test('audit-r8: appendHourlyBrief 节标记行首锚定——正文行内同名子串不截断文件', async () => {
  const { appendHourlyBrief } = await import('../lib/digest-pipeline.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-audit-marker-'))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, '2026-01-02-hourly.md')
  writeFileSync(file, '## 08:00 时段快报\n\n> 某条快讯标题里夹带 ## 09:00 时段快报 字样\n\n## 09:00 时段快报\n\n> 旧内容应被替换\n')
  const n = await appendHourlyBrief({
    items: [mkMdItem('m1')], sourcesById: new Map([['s1', { title: 'Src' }]]),
    day: '2026-01-02', time: '09:00', minScore: 0, digestsDir: dir,
    heuristicScores: true,
  })
  assert.equal(n, 1)
  const md = readFileSync(file, 'utf8')
  assert.ok(md.includes('夹带 ## 09:00 时段快报 字样'), 'mid-line marker text must survive untouched')
  assert.ok(!md.includes('旧内容应被替换'), 'real 09:00 section replaced')
  assert.equal((md.match(/^## 09:00 时段快报/gm) || []).length, 1, 'exactly one line-anchored 09:00 marker')
})

test('audit-r8: topicExcerpt 全 [ 输入线性完成（引用正则量词已加上界）', async () => {
  const { topicExcerpt } = await import('../lib/topic-pipeline.js')
  const hostile = '## 概述\n\n' + '['.repeat(200_000)
  const t0 = performance.now()
  const out = topicExcerpt(hostile)
  const ms = performance.now() - t0
  assert.ok(ms < 2000, `topicExcerpt took ${Math.round(ms)}ms — must be linear`)
  assert.equal(typeof out, 'string')
})

test('audit-r8: updateSource PATCH 非预期类型被忽略（cooldownHours/布尔位不产 NaN）', async () => {
  const { updateSource } = await import('../lib/service.js')
  const { Store } = await import('../lib/core/store.js')
  const st = new Store({ path: join(mkdtempSync(join(tmpdir(), 'rnd-audit-patch-')), 's.json') })
  await st.load()
  st.addSource({ id: 'u1', url: 'https://u.example/f', title: 'U', enabled: true, addedAt: '', category: 'AI', tier: 1, lang: 'en', method: 'direct', builtin: false, weight: 1, health: {} })
  await updateSource(st, 'u1', { cooldownHours: 'abc', enabled: 'yes', score: 'x', title: 42 })
  const s = st.sources.find((x) => x.id === 'u1')
  assert.equal(s.cooldownHours, undefined, 'string cooldownHours rejected')
  assert.equal(s.enabled, true, 'string enabled rejected')
  assert.equal(s.score, undefined, 'string score rejected')
  assert.equal(s.title, 'U', 'non-string title rejected')
})

test('audit-r8: extractiveSummary 敌意 title/summary/link 不产生 md 链接结构', async () => {
  const { extractiveSummary } = await import('../lib/summarizer.js')
  const out = extractiveSummary([mkMdItem('e1', {
    title: `[快讯](${EVIL})`,
    link: `https://ok.example/[x](${EVIL})`,
    summary: `详见 [here](${EVIL})`,
  })], 'zh', 800)
  assert.ok(!out.includes(']('), `no markdown link syntax may survive: ${out}`)
  assert.ok(!out.includes('\n##'), 'no heading injection via newlines')
})
