/** source-hub.js：rndSources 伴随插件注册面——method 重名拒绝、briefType 消毒+pool 糖、
 *  briefPool 校验与查询、view 注册/列表、notify 转发、removeSources 缺席回退。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { RndSourceHub } = await import('../lib/source-hub.js')

import { Context } from '@deepseek-ai/cordis'

const mkCtx = (logs = []) => {
  const ctx = new Context()
  const orig = ctx.logger.bind(ctx)
  ctx.logger = () => ({ info: (m) => logs.push(['i', m]), warn: (m) => logs.push(['w', m]), error() {}, debug() {}, success() {}, fail() {}, level: 3 })
  return ctx
}

const mkHub = () => {
  const logs = []
  const ctx = mkCtx(logs)
  const added = []
  const removed = []
  const hub = new RndSourceHub(ctx, (p, defs) => added.push({ p, defs }), async (p) => { removed.push(p); return 3 })
  return { hub, logs, added, removed, ctx }
}

test('hub: apiVersion=3；registerMethod 注册成功 + 重名抛错', async () => {
  const { hub } = mkHub()
  assert.equal(hub.apiVersion, 3)
  const name = `test-pkg-${Date.now()}:method`
  hub.registerMethod(name, async () => ({}))
  assert.throws(() => hub.registerMethod(name, async () => ({})), /duplicate/)
})

test('hub: 无命名空间前缀的 method 只警告不拒绝', async () => {
  const { hub, logs } = mkHub()
  const name = `noprefix${Date.now()}`
  hub.registerMethod(name, async () => ({}))
  assert.ok(logs.some(([lv, m]) => lv === 'w' && m.includes('namespace')))
})

test('hub: addSources/removeSources 转发到实现；removeSources 无实现回 0', async () => {
  const { hub, added, removed } = mkHub()
  hub.addSources('zk', [{ url: 'https://x/f' }])
  assert.deepEqual(added, [{ p: 'zk', defs: [{ url: 'https://x/f' }] }])
  assert.equal(await hub.removeSources('zk'), 3)
  assert.deepEqual(removed, ['zk'])
  // 无实现
  const bare = new RndSourceHub(mkCtx(), () => {})
  assert.equal(await bare.removeSources('zk'), 0)
  // 实现抛错 → 0 + warn（不炸调用方）
  const failing = new RndSourceHub(mkCtx(), () => {}, async () => { throw new Error('db dead') })
  assert.equal(await failing.removeSources('zk'), 0)
})

test('hub: registerBriefType 消毒 + items 糖自动建池挂接', async () => {
  const { hub } = mkHub()
  const items = [{ id: 'i1' }]
  hub.registerBriefType('kx', { id: 'kx-brief', name: '快讯快报', sourceNames: { cls: '财联社' } }, { items: () => items })
  // 池已建且 supplier 工作
  const pool = hub.briefPoolOf('kx-brief')
  assert.ok(pool, 'items 糖必须建同名池')
  assert.equal(pool.name, '快讯快报')
  assert.deepEqual(await pool.supplier('2026-01-01'), items)
  // bad id → 拒绝不注册
  hub.registerBriefType('kx', { id: 'bad id!', name: 'x' })
  assert.equal(hub.briefPoolOf('bad id!'), undefined)
})

test('hub: registerBriefPool 校验 + listBriefPools 不泄 supplier', async () => {
  const { hub } = mkHub()
  hub.registerBriefPool('kx', { id: 'pool1', name: '池一', sourceNames: { a: 'A' } }, () => [])
  hub.registerBriefPool('kx', { id: 'bad id', name: 'x' }, () => [])  // 拒
  hub.registerBriefPool('kx', { id: 'ok2', name: '' }, () => [])       // 拒：空名
  const pools = hub.listBriefPools()
  assert.equal(pools.length, 1)
  assert.equal(pools[0].id, 'pool1')
  assert.equal(pools[0].supplier, undefined, '列表不泄闭包')
  assert.deepEqual(pools[0].sourceNames, { a: 'A' })
})

test('hub: registerView/listViews/notify', async () => {
  const { hub } = mkHub()
  hub.registerView('zk', { id: 'zk-admin', title: '追看', url: '/dsh-rss-news-zhuikan/' })
  const views = hub.listViews()
  assert.equal(views.length, 1)
  assert.equal(views[0].provider, 'zk')
  assert.equal(views[0].id, 'zk-admin')
  // notify：未设 notifier 不炸；设了转发
  assert.doesNotThrow(() => hub.notify('t', 'b'))
  const sent = []
  hub.setNotifier?.((t, b, p) => sent.push({ t, b, p })) ?? hub.notifier
  if (typeof hub.setNotifier === 'function') {
    hub.notify('标题', '正文', '/path')
    assert.deepEqual(sent, [{ t: '标题', b: '正文', p: '/path' }])
  }
})
