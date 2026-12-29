import { test } from 'node:test'
import assert from 'node:assert/strict'

test('bundle contract: name/inject/Config/apply all exported', async () => {
  const mod = await import('../lib/index.js')
  assert.equal(mod.name, 'rss-news-daily')
  assert.ok(Array.isArray(mod.inject))
  assert.ok(mod.inject.includes('tools'), 'inject missing tools')
  // timer 服务键按 dsh 版本二选一（std:timer / timer）——静态写死任一键都会让另一版本永久 pending
  assert.ok(!mod.inject.includes('std:timer') && !mod.inject.includes('timer'),
    'timer must be injected dynamically for old/new dsh compatibility')
  assert.ok(!mod.inject.includes('webServer'), 'webServer must stay optional (ctx.inject), not static')
  assert.equal(typeof mod.apply, 'function')
  assert.ok(mod.Config, 'Config schema missing')
  const { existsSync } = await import('node:fs')
  const { join, dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  assert.ok(existsSync(join(dirname(fileURLToPath(import.meta.url)), '../lib/client.js')),
    'lib/client.js missing — dsh.client declared in package.json would throw ClientPackageCompositionError')
})

test('apply is callable with stub ctx and does not throw', async () => {
  const { apply } = await import('../lib/index.js')
  const logs = []
  const ctx = {
    logger: () => ({ info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) }),
    inject: (names, cb) => { cb?.({}) },
  }
  const { Config } = await import('../lib/index.js')
  // schemastery Config 直接当函数调用取默认值（cordis 加载器同款语义）
  const config = typeof Config === 'function' ? Config({}) : {}
  assert.doesNotThrow(() => apply(ctx, config))
  assert.ok(logs.some((m) => String(m).includes('loaded')), 'expected loaded log')
})

test('timer runtime injection covers both std:timer (dsh 0.4+) and legacy timer', async () => {
  const { apply, Config } = await import('../lib/index.js')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'rnd-dual-timer-'))
  writeFileSync(join(dir, 'prefs.json'), '{}')
  const seen = []
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    inject(names) { seen.push(names[0]) },
  }
  const dispose = apply(ctx, Config({ dataDir: dir }))
  for (let i = 0; i < 100 && !(seen.includes('std:timer') && seen.includes('timer')); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.ok(seen.includes('std:timer'), 'must dynamically inject std:timer for dsh 0.4+')
  assert.ok(seen.includes('timer'), 'must also dynamically inject legacy timer for older dsh')
  dispose?.()
})

test('enabled=false: apply returns inert without IO', async () => {
  const { apply, Config } = await import('../lib/index.js')
  const logs = []
  const ctx = {
    logger: () => ({ info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) }),
    inject: () => { throw new Error('inject must not be called when disabled') },
  }
  const config = Config({ enabled: false })
  assert.doesNotThrow(() => apply(ctx, config))
  assert.ok(logs.some((m) => String(m).includes('inert')))
})

test('dataDir resolution: configured > $DSH_HOME > ~/.dsh', async () => {
  const { apply, Config } = await import('../lib/index.js')
  const logs = []
  const ctx = {
    logger: () => ({ info: (m) => logs.push(m), warn: () => {}, error: () => {} }),
    inject: () => {},
  }
  const prev = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '/tmp/dsh-home-test'
    assert.doesNotThrow(() => apply(ctx, Config({})))
    assert.ok(logs.some((m) => String(m).includes('/tmp/dsh-home-test/data/rss-news-daily')), logs.join('|'))
    logs.length = 0
    assert.doesNotThrow(() => apply(ctx, Config({ dataDir: '/tmp/custom-dir' })))
    assert.ok(logs.some((m) => String(m).includes('/tmp/custom-dir')), logs.join('|'))
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})
