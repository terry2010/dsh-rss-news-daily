import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Retry feed</title>
<item><title>English astronomy headline</title><link>https://news.example/item-1</link><guid>retry-item-1</guid><description>English astronomy summary with enough additional words here to comfortably exceed the short-content threshold</description></item>
</channel></rss>`
const req = (method, url, body) => ({
  method, url, headers: {}, _body: body,
  on(event, callback) {
    if (event === 'data' && body !== undefined) callback(Buffer.from(JSON.stringify(body)))
    if (event === 'end') setImmediate(callback)
  },
})
const res = () => ({ statusCode: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v }, end(value) { this.body = value ?? '' } })
const json = (r) => JSON.parse(r.body)

test('单源重试显示进度并走自动翻译，翻译完成后恢复空闲态', async () => {
  const { Config, apply } = await import('../lib/index.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-retry-integration-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'prefs.json'), JSON.stringify({ autoTranslate: true }))
  const feedUrl = 'https://news.example/feed'
  const oldFetch = globalThis.fetch
  let feedBody = RSS
  let releaseFeed
  let startedFeed
  let feedStarted
  const resetFeedGate = () => {
    feedStarted = new Promise((resolve) => { startedFeed = resolve })
    releaseFeed = undefined
  }
  resetFeedGate()
  globalThis.fetch = (_url, init) => new Promise((resolve, reject) => {
    if (!String(_url).startsWith(feedUrl)) { reject(new Error('non-feed fetch blocked in test')) ; return } // 更新检查等旁路请求快速失败——不抢 releaseFeed 门控
    releaseFeed = () => resolve(new Response(feedBody, { status: 200, headers: { 'content-type': 'application/rss+xml' } }))
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    startedFeed()
  })

  const registrations = []
  let toolsReady
  const ready = new Promise((resolve) => { toolsReady = resolve })
  let blockTranslation = false
  let translationStartedResolve
  const waitForTranslation = () => new Promise((resolve) => { translationStartedResolve = resolve })
  const llm = {
    listProviders: () => [{ id: 'test-provider' }],
    listModels: async () => [{ id: 'test-model' }],
    stream: async function* (request) {
      // purpose 不透传到 stream——按 system 区分：评分调用先回分（翻译门槛 i.llmScore != null 才放行）
      if ((request.system || '').includes('新闻价值评审')) {
        yield { type: 'text-delta', text: '[{"i":1,"s":8,"r":"测试","t":["天文"]}]' }
        return
      }
      if (blockTranslation) {
        translationStartedResolve()
        await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }))
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } }
        return
      }
      yield { type: 'text-delta', text: '标题：天文学标题\n正文：天文学摘要' }
    },
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    tools: { register: () => { toolsReady(); return () => {} } },
    timeout: () => () => {},
    interval: () => () => {},
    effect: (fn) => { fn(); return () => {} },
    inject(names, callback) {
      if (names[0] === 'llm') callback({ llm })
      if (names[0] === 'std:timer' || names[0] === 'timer') callback(ctx) // timer 双键装配块：复用顶层 mock 的 tools/timeout/interval
      if (names[0] === 'webServer') callback({ webServer: { register: (entry) => { registrations.push(entry); return () => {} } } })
      if (names[0] === 'connection') callback({ effect: (fn) => { fn(); return () => {} }, connection: { fetch: { register: (route) => {
        registrations.push({
          path: route.path,
          handler: async (lreq, lres) => {
            const bodyText = lreq._body !== undefined ? JSON.stringify(lreq._body) : undefined
            const headers = {}
            if (bodyText !== undefined) headers['content-type'] = 'application/json'
            const request = new Request(`http://conn${lreq.url}`, { method: lreq.method, headers, body: bodyText })
            const response = await route.fetch(request)
            lres.statusCode = response.status
            response.headers.forEach((v, k) => lres.setHeader(k, v))
            lres.end(await response.text())
          },
        })
        return async () => {}
      } } } })
    },
  }
  const config = Config({
    dataDir: dir,
    sources: [{ url: feedUrl, title: 'Retry feed', category: '科学' }],
    fetch: { enabled: false, scoreOnFetch: true, hourlyBrief: false }, // scoreOnFetch：自动翻译门槛是 llmScore!=null，先评上才轮得到翻
  })
  const dispose = apply(ctx, config)
  try {
    await ready
    const route = (path) => registrations.find((entry) => entry.path === path)?.handler
    const patch = route('/api/rss-news-daily/sources')
    assert.equal(typeof patch, 'function')
    const patchRes = res()
    const patchPromise = patch(req('POST', '/api/rss-news-daily/sources', { action: 'retry', id: feedUrl }), patchRes)

    await feedStarted
    const progressRes = res()
    await route('/api/rss-news-daily/fetch-progress')(req('GET', '/api/rss-news-daily/fetch-progress'), progressRes)
    const progress = json(progressRes)
    assert.equal(progress.running, true)
    assert.equal(progress.current, feedUrl)
    releaseFeed()
    await patchPromise
    assert.equal(patchRes.statusCode, 200) // PATCH 异步返回：不再等抓取+翻译+评分
    const waitIdle = async () => {
      for (let i = 0; i < 200; i++) {
        const pr = res()
        await route('/api/rss-news-daily/fetch-progress')(req('GET', '/api/rss-news-daily/fetch-progress'), pr)
        if (!json(pr).running) return
        await new Promise((r2) => setTimeout(r2, 25))
      }
      throw new Error('fetch-progress did not go idle')
    }
    await waitIdle()

    const itemsRes = res()
    await route('/api/rss-news-daily/items')(req('GET', '/api/rss-news-daily/items'), itemsRes)
    const item = json(itemsRes).items[0]
    assert.equal(item.state.translation, '天文学标题\n\n天文学摘要')

    const doneRes = res()
    await route('/api/rss-news-daily/fetch-progress')(req('GET', '/api/rss-news-daily/fetch-progress'), doneRes)
    assert.equal(json(doneRes).running, false)
    const statusRes = res()
    await route('/api/rss-news-daily/status')(req('GET', '/api/rss-news-daily/status'), statusRes)
    assert.equal(json(statusRes).lastAdded, 1)

    feedBody = RSS.replace('retry-item-1', 'retry-item-2')
      .replace('English astronomy headline', 'New English astronomy headline')
      .replace('item-1', 'item-2')
    resetFeedGate()
    blockTranslation = true
    const translating = waitForTranslation()
    const retryRes2 = res()
    const retryPromise2 = patch(req('POST', '/api/rss-news-daily/sources', { action: 'retry', id: feedUrl }), retryRes2)
    await feedStarted
    releaseFeed()
    await translating
    const translatingRes = res()
    await route('/api/rss-news-daily/fetch-progress')(req('GET', '/api/rss-news-daily/fetch-progress'), translatingRes)
    assert.equal(json(translatingRes).stage, 'translate')
    const cancelRes = res()
    await route('/api/rss-news-daily/fetch-cancel')(req('POST', '/api/rss-news-daily/fetch-cancel', {}), cancelRes)
    assert.equal(json(cancelRes).ok, true)
    await retryPromise2 // PATCH 早已返回；取消效果要等后台循环收尾
    assert.equal(retryRes2.statusCode, 200)
    await waitIdle()
    blockTranslation = false
    const finalItemsRes = res()
    await route('/api/rss-news-daily/items')(req('GET', '/api/rss-news-daily/items'), finalItemsRes)
    const cancelledItem = json(finalItemsRes).items.find((entry) => entry.id === 'retry-item-2')
    assert.ok(cancelledItem)
    assert.equal(cancelledItem.state.translation, undefined)
    const cancelledDoneRes = res()
    await route('/api/rss-news-daily/fetch-progress')(req('GET', '/api/rss-news-daily/fetch-progress'), cancelledDoneRes)
    assert.equal(json(cancelledDoneRes).running, false)
  } finally {
    dispose()
    globalThis.fetch = oldFetch
  }
})

test('翻译 LLM 挂起不返回 → llm.timeoutMs 超时释放抓取循环，调度不被卡死', async () => {
  const { Config, apply } = await import('../lib/index.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-llm-hang-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'prefs.json'), JSON.stringify({ autoTranslate: true }))
  const feedUrl = 'https://news.example/feed'
  const oldFetch = globalThis.fetch
  globalThis.fetch = (_url, init) => new Promise((resolve, reject) => {
    if (!String(_url).startsWith(feedUrl)) { reject(new Error('non-feed fetch blocked in test')); return } // 更新检查等旁路请求快速失败
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    resolve(new Response(RSS, { status: 200, headers: { 'content-type': 'application/rss+xml' } }))
  })

  const registrations = []
  let toolsReady
  const ready = new Promise((resolve) => { toolsReady = resolve })
  let llmSignalAborted = false
  const llm = {
    listProviders: () => [{ id: 'test-provider' }],
    listModels: async () => [{ id: 'test-model' }],
    // 模拟本地模型半死：翻译调用永不产出 chunk，直到信号中止；
    // 评分调用照常回分（自动翻译门槛 llmScore!=null，scoreOnFetch 开着先评上）
    stream: async function* (request) {
      if ((request.system || '').includes('新闻价值评审')) {
        yield { type: 'text-delta', text: '[{"i":1,"s":8,"r":"测试","t":["天文"]}]' }
        return
      }
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }))
      llmSignalAborted = true
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } } }
    },
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    tools: { register: () => { toolsReady(); return () => {} } },
    timeout: () => () => {},
    interval: () => () => {},
    effect: (fn) => { fn(); return () => {} },
    inject(names, callback) {
      if (names[0] === 'llm') callback({ llm })
      if (names[0] === 'std:timer' || names[0] === 'timer') callback(ctx) // timer 双键装配块：复用顶层 mock 的 tools/timeout/interval
      if (names[0] === 'webServer') callback({ webServer: { register: (entry) => { registrations.push(entry); return () => {} } } })
      if (names[0] === 'connection') callback({ effect: (fn) => { fn(); return () => {} }, connection: { fetch: { register: (route) => {
        registrations.push({
          path: route.path,
          handler: async (lreq, lres) => {
            const bodyText = lreq._body !== undefined ? JSON.stringify(lreq._body) : undefined
            const headers = {}
            if (bodyText !== undefined) headers['content-type'] = 'application/json'
            const request = new Request(`http://conn${lreq.url}`, { method: lreq.method, headers, body: bodyText })
            const response = await route.fetch(request)
            lres.statusCode = response.status
            response.headers.forEach((v, k) => lres.setHeader(k, v))
            lres.end(await response.text())
          },
        })
        return async () => {}
      } } } })
    },
  }
  const config = Config({
    dataDir: dir,
    sources: [{ url: feedUrl, title: 'Hang feed', category: '科学' }],
    fetch: { enabled: false, scoreOnFetch: true, hourlyBrief: false },
    llm: { timeoutMs: 5000 },
  })
  const dispose = apply(ctx, config)
  // AbortSignal.timeout 是 unref 定时器不撑事件循环——测试进程需要显式保活才能等到 5s 超时
  const keepAlive = setInterval(() => {}, 1000)
  try {
    await ready
    const route = (path, kind) => registrations.find((entry) => entry.path === path && (kind === undefined || entry.kind === kind))?.handler
    const patch = route('/api/rss-news-daily/sources')
    const patchRes = res()
    const started = Date.now()
    const patchPromise = patch(req('POST', '/api/rss-news-daily/sources', { action: 'retry', id: feedUrl }), patchRes)
    // llm.timeoutMs=5000：PATCH 异步立即返回，整条链路必须自行恢复——轮询到空闲
    await patchPromise
    assert.equal(patchRes.statusCode, 200)
    let sawBusy = false
    for (let i = 0; i < 150; i++) {
      const pr = res()
      await route('/api/rss-news-daily/fetch-progress')(req('GET', '/api/rss-news-daily/fetch-progress'), pr)
      const prog = json(pr)
      if (prog.running || prog.queued || prog.taskWaiting) sawBusy = true
      else if (sawBusy) break // 先等到任务忙（排水有一拍延迟），再等到全部空闲
      if (i === 149) throw new Error('fetch-progress did not go idle after llm timeout')
      await new Promise((r2) => setTimeout(r2, 100))
    }
    assert.ok(sawBusy, 'fetch task should have become busy')
    assert.ok(Date.now() - started < 15_000, 'fetch cycle should settle after llm timeout')
    assert.equal(llmSignalAborted, true) // 超时信号确实中止了挂起的 LLM 流

    const itemsRes = res()
    await route('/api/rss-news-daily/items')(req('GET', '/api/rss-news-daily/items'), itemsRes)
    const item = json(itemsRes).items[0]
    assert.equal(item.state.translation, undefined)
    assert.ok(item.state.translationError, 'timed-out translation should record translationError')

    const progRes = res()
    await route('/api/rss-news-daily/fetch-progress')(req('GET', '/api/rss-news-daily/fetch-progress'), progRes)
    assert.equal(json(progRes).running, false) // 锁释放：下一轮定时抓取能正常进入
  } finally {
    clearInterval(keepAlive)
    dispose()
    globalThis.fetch = oldFetch
  }
})
