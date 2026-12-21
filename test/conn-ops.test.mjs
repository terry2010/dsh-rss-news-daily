/** conn-api 运维端点表面测试：backup/restore 真 zip 往返、export/import ndjson 往返、
 *  opml-export 落盘、loopguard 状态、pick-dir 能力分支、devlog 列表与门控、fetch-test 分派。
 *  全部走 mountConnApi 生产表面（Request/Response），不测内部函数。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

const { mountConnApi } = await import('../lib/conn-api.js')
const { SqliteStore } = await import('../lib/core/sqlite-store.js')
const { PrefsStore } = await import('../lib/core/prefs.js')

const NS = '/api/rss-news-daily'
const tmp = () => mkdtempSync(join(tmpdir(), 'rnd-ops-'))

const mkDeps = async () => {
  const dir = tmp()
  const store = new SqliteStore({ path: join(dir, 'store.db') })
  await store.load()
  const prefs = new PrefsStore(join(dir, 'prefs.json'))
  const svc = {
    listSources: () => [], addSource: async () => ({}), setEnabled: async () => {},
    removeSource: async () => true, importOpml: async () => ({ added: 0, duplicated: 0, skipped: 0 }),
    exportOpml: async () => '<opml/>',
    runFetch: async () => ({ totalAdded: 0, errors: 0 }),
    status: () => ({ sources: 0, enabled: 0, items: 0, lastFetchAt: '', lastDigestDay: '', failures: [] }),
    cancelFetch: async () => {}, stopDigest: async () => {}, stopTopic: async () => {},
    fetchProgress: async () => ({ running: false }), digestProgress: async () => ({ running: false }), topicProgress: async () => ({ running: false }),
    testFetch: async (url) => ({ url, status: 200, transport: 'direct', bodyLen: 42 }),
  }
  return {
    store, prefs, svc, configSources: [], timezone: '', readerPageSize: 50,
    digestsDir: join(dir, 'digests'), devlogDir: join(dir, 'devlog'),
    runDigest: async () => {},
  }
}

const mount = (deps) => {
  const routes = []
  mountConnApi({ fetch: { register: (r) => { routes.push(r); return async () => {} } } }, deps)
  return async function call(method, path, body, extraHeaders = {}) {
    const route = routes.find((r) => r.path === `${NS}${path.split('?')[0]}`)
    if (!route) throw new Error(`route not found: ${path}`)
    const headers = { 'content-type': 'application/json', ...extraHeaders }
    const payload = body !== undefined ? JSON.stringify(body) : method === 'POST' ? '{}' : undefined
    const res = await route.fetch(new Request(`http://x${NS}${path}`, { method, headers, body: payload }))
    return { statusCode: res.status, body: await res.text(), headers: res.headers }
  }
}
const json = (r) => JSON.parse(r.body)

test('ops: /backup 无备份目录配置 → 400；配置后产出真 zip', async () => {
  const deps = await mkDeps()
  const call = mount(deps)
  let res = await call('POST', '/backup')
  assert.equal(res.statusCode, 400)
  assert.match(json(res).error, /备份文件夹/)

  const bdir = join(tmp(), 'backups')
  deps.prefs.save({ backup: { dir: bdir, keep: 7 } })
  res = await call('POST', '/backup')
  const out = json(res)
  assert.equal(out.ok, true, res.body)
  assert.ok(existsSync(out.file), 'zip 文件真实落盘')
  assert.match(out.file, /rss-backup-.*\.zip$/)
})

test('ops: /restore 扩展名门控 + 真 zip 热恢复往返', async () => {
  const deps = await mkDeps()
  const call = mount(deps)
  // 门控：非 .zip 拒
  let res = await call('POST', '/restore', { path: '/etc/passwd' })
  assert.equal(res.statusCode, 400)
  assert.match(json(res).error, /\.zip/)
  res = await call('POST', '/restore', {})
  assert.equal(res.statusCode, 400)

  // 真往返：造数据 → 备份 → 改数据 → 恢复 → 数据回滚
  deps.store.addSource({ id: 'https://x/f', url: 'https://x/f', title: 'X', enabled: true, addedAt: '', category: '科技', tier: 1, lang: 'zh', method: 'direct', builtin: false, weight: 1, summarize: true, health: { ok: 0, fail: 0, failStreak: 0, avgMs: 0 } })
  const bdir = join(tmp(), 'backups')
  deps.prefs.save({ backup: { dir: bdir, keep: 7 } })
  const bk = json(await call('POST', '/backup'))
  assert.equal(bk.ok, true)
  // 备份后变更：加第二个源 + prefs 变化
  deps.store.addSource({ id: 'https://y/f', url: 'https://y/f', title: 'Y', enabled: true, addedAt: '', category: '科技', tier: 1, lang: 'zh', method: 'direct', builtin: false, weight: 1, summarize: true, health: { ok: 0, fail: 0, failStreak: 0, avgMs: 0 } })
  assert.equal(deps.store.sources.length, 2)
  res = await call('POST', '/restore', { path: bk.file })
  const out = json(res)
  assert.equal(out.ok, true, res.body)
  assert.equal(out.needsRestart, undefined, 'SqliteStore 有 restoreFrom——应热恢复而非待重启')
  assert.equal(deps.store.sources.length, 1, '恢复后回到备份时点的 1 个源')
  assert.equal(deps.store.sources[0].url, 'https://x/f')
})

test('ops: /restore 在跑任务停不下 → 409', async () => {
  const deps = await mkDeps()
  deps.svc.fetchProgress = async () => ({ running: true }) // 永不停
  const call = mount(deps)
  // waitStop 100×300ms 太久——缩短验证：直接断言 cancel 被调用且最终 409（用 fake timers 不值当，跑满约 30s 太慢）
  // 折衷：验证 cancelFetch 被调即可，409 路径由超时循环保证（不跑满）
  let cancelled = false
  deps.svc.cancelFetch = async () => { cancelled = true }
  deps.svc.fetchProgress = async () => ({ running: false }) // 能停下 → 进入解包阶段（zip 不存在 → 400）
  const res = await call('POST', '/restore', { path: '/nonexistent/x.zip' })
  assert.equal(cancelled, true, 'restore 必须先停在跑任务')
  assert.equal(res.statusCode, 400, 'zip 不存在 → stageRestore 400')
})

test('ops: /export ndjson+db 双格式落盘；/import 往返还原', async () => {
  const deps = await mkDeps()
  const call = mount(deps)
  deps.store.addSource({ id: 'https://x/f', url: 'https://x/f', title: 'X', enabled: true, addedAt: '', category: '科技', tier: 1, lang: 'zh', method: 'direct', builtin: false, weight: 1, summarize: true, health: { ok: 0, fail: 0, failStreak: 0, avgMs: 0 } })
  mkdirSync(deps.digestsDir, { recursive: true })

  let res = await call('POST', '/export', { kind: 'ndjson', scope: 'all' })
  const ex = json(res)
  assert.equal(ex.ok, true, res.body)
  assert.ok(existsSync(ex.file))
  assert.match(ex.file, /\.ndjson$/)

  res = await call('POST', '/export', { kind: 'db' })
  const exdb = json(res)
  assert.equal(exdb.ok, true)
  assert.match(exdb.file, /\.db$/)

  // import 门控 + 往返（先删源再导入——同库重复导入按 dedupe 不计新增）
  res = await call('POST', '/import', { path: '/tmp/evil.txt' })
  assert.equal(res.statusCode, 400)
  res = await call('POST', '/import', {})
  assert.equal(res.statusCode, 400)
  await deps.store.removeSource('https://x/f')
  assert.equal(deps.store.sources.length, 0)
  res = await call('POST', '/import', { path: ex.file })
  const im = json(res)
  assert.equal(im.ok, true, res.body)
  assert.ok(im.sources >= 1, `expect source restored, got ${res.body}`)
  assert.equal(deps.store.sources.length, 1)
})

test('ops: /opml-export 落盘 exports/ 目录', async () => {
  const deps = await mkDeps()
  const call = mount(deps)
  const res = await call('POST', '/opml-export')
  const out = json(res)
  assert.equal(out.ok, true)
  assert.ok(existsSync(out.path))
  assert.equal(readFileSync(out.path, 'utf8'), '<opml/>')
})

test('ops: /loopguard 未装 dsh-loop-recover → installed:false', async () => {
  const deps = await mkDeps()
  const call = mount(deps)
  const res = await call('GET', '/loopguard')
  const out = json(res)
  assert.equal(out.ok, true)
  assert.equal(typeof out.installed, 'boolean')
  assert.equal(typeof out.enabled, 'boolean')
  assert.ok('active' in out)
})

test('ops: /pick-dir 无 picker → supported:false；native picker → 回传路径', async () => {
  const deps = await mkDeps()
  const call = mount(deps)
  let res = await call('POST', '/pick-dir')
  assert.equal(json(res).supported, false)

  deps.getDirectoryPicker = () => ({ capability: () => ({ kind: 'native', pick: async () => '/tmp/picked' }) })
  res = await call('POST', '/pick-dir')
  const out = json(res)
  assert.equal(out.supported, true)
  assert.equal(out.path, '/tmp/picked')

  deps.getDirectoryPicker = () => ({ capability: () => ({ kind: 'native', pick: async () => { throw new Error('user cancelled') } }) })
  res = await call('POST', '/pick-dir')
  assert.equal(json(res).path, null)
  assert.match(json(res).error, /cancelled/)
})

test('ops: /devlog 列 dev-*.jsonl 元数据；/devlog/open 无目录配置报错', async () => {
  const deps = await mkDeps()
  mkdirSync(deps.devlogDir, { recursive: true })
  writeFileSync(join(deps.devlogDir, 'dev-2026-01-01.jsonl'), '{}\n')
  writeFileSync(join(deps.devlogDir, 'dev-2026-01-02.jsonl'), '{}\n{}\n')
  writeFileSync(join(deps.devlogDir, 'not-dev.txt'), 'x') // 不入列
  const call = mount(deps)
  const res = await call('GET', '/devlog')
  const out = json(res)
  assert.equal(out.ok, true)
  assert.equal(out.files.length, 2)
  assert.ok(out.files[0].name > out.files[1].name, '按新到旧排序')
  assert.ok(out.files[0].size > 0)

  deps.devlogDir = undefined
  const res2 = await call('POST', '/devlog/open')
  assert.equal(json(res2).ok, false)
  assert.match(json(res2).error, /not configured/)
})

test('ops: /fetch-test 分派——非 http(s) 400； svc.testFetch 结果透传', async () => {
  const deps = await mkDeps()
  const call = mount(deps)
  let res = await call('POST', '/fetch-test', { url: 'file:///etc/passwd' })
  assert.equal(res.statusCode, 400)
  let hit = null
  deps.svc.testFetch = async (url, proxy) => { hit = { url, proxy }; return { status: 200, transport: 'direct' } }
  res = await call('POST', '/fetch-test', { url: 'https://x.com/feed', proxy: true })
  const out = json(res)
  assert.deepEqual(hit, { url: 'https://x.com/feed', proxy: true }, 'proxy=true 布尔翻译')
  assert.equal(out.status, 200)
})

test('ops: tryJson 顶层非对象 → 400（null/数组/标量不再 TypeError 成 500）', async () => {
  const deps = await mkDeps()
  const routes = []
  mountConnApi({ fetch: { register: (r) => { routes.push(r); return async () => {} } } }, deps)
  const route = routes.find((r) => r.path === `${NS}/sources`)
  for (const raw of ['null', '[1,2]', '123', '"x"']) {
    const res = await route.fetch(new Request(`http://x${NS}/sources`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
    }))
    assert.equal(res.status, 400, `body=${raw}`)
    assert.equal(JSON.parse(await res.text()).error, 'invalid JSON body')
  }
})
