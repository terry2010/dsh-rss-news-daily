/** conn-api 防线专项：POST 缺 JSON content-type 403、handler 抛错 500 兜底、
 *  未注册路径不存在（old 前缀彻底消失）。conn-test-helper 默认补 content-type，
 *  本文件显式构造原始 Request 覆盖拒绝路径。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mountRaw = async (deps) => {
  const { mountConnApi } = await import('../lib/conn-api.js')
  const routes = []
  mountConnApi({ fetch: { register: (r) => { routes.push(r); return async () => {} } } }, deps)
  return routes
}

const mkDeps = async () => {
  const { SqliteStore } = await import('../lib/core/sqlite-store.js')
  const { PrefsStore } = await import('../lib/core/prefs.js')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-conn-def-'))
  const store = new SqliteStore({ path: join(dir, 's.db') })
  await store.load()
  const prefs = new PrefsStore(join(dir, 'p.json'))
  return {
    store, prefs, configSources: [], timezone: '', readerPageSize: 50,
    digestsDir: dir, runDigest: async () => {},
    svc: {
      listSources: () => [], addSource: async () => ({}), setEnabled: async () => {},
      removeSource: async () => true, importOpml: async () => ({ added: 0, duplicated: 0, skipped: 0 }),
      exportOpml: async () => '<opml/>', runFetch: async () => ({ totalAdded: 0, errors: 0 }),
      status: () => ({ sources: 0, enabled: 0, items: 0, lastFetchAt: '', lastDigestDay: '', failures: [] }),
    },
  }
}

test('conn-defense: POST 缺 JSON content-type → 415 拒绝（主插件全写端点统一防线）', async () => {
  const routes = await mountRaw(await mkDeps())
  for (const path of ['/api/rss-news-daily/feedback', '/api/rss-news-daily/fetch', '/api/rss-news-daily/prefs']) {
    const route = routes.find((r) => r.path === path)
    assert.ok(route, `${path} registered`)
    const res = await route.fetch(new Request(`http://x${path}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }))
    assert.equal(res.status, 415, `${path} text/plain POST must be 415`)
    const res2 = await route.fetch(new Request(`http://x${path}`, { method: 'POST', body: '{}' }))
    assert.equal(res2.status, 415, `${path} content-type 缺席 must be 415`)
  }
})

test('conn-defense: handler 抛错 → 500 JSON 兜底而非悬挂', async () => {
  const deps = await mkDeps()
  deps.store = { ...deps.store, items: undefined, queryItems: () => { throw new Error('store exploded') } }
  const routes = await mountRaw(deps)
  const route = routes.find((r) => r.path === '/api/rss-news-daily/items')
  const res = await route.fetch(new Request('http://x/api/rss-news-daily/items'))
  assert.equal(res.status, 500)
})

test('conn-defense: 旧命名空间路由不存在——/dsh-rss-news-daily/api/* 彻底消失', async () => {
  const routes = await mountRaw(await mkDeps())
  assert.ok(!routes.some((r) => r.path.includes('dsh-rss-news-daily/api')), 'no legacy-prefixed conn route')
  assert.ok(routes.every((r) => r.path.startsWith('/api/rss-news-daily')), 'all routes under new ns')
})

test('conn-defense: PATCH/DELETE 方法不达 handler——405', async () => {
  const routes = await mountRaw(await mkDeps())
  const route = routes.find((r) => r.path === '/api/rss-news-daily/sources')
  for (const m of ['PATCH', 'DELETE', 'PUT']) {
    const res = await route.fetch(new Request('http://x/api/rss-news-daily/sources', { method: m }))
    assert.equal(res.status, 405, `${m} must be 405`)
  }
})
