// LLM 调教解析：动作白名单/目标消毒/factor 钳制/围栏容忍/失败回落语义
import { test } from 'node:test'
import assert from 'node:assert/strict'

const prefs = () => ({ topics: {}, keywords: {}, bannedKeywords: [], sourceWeight: {} })

test('tune-llm: 自然语言指令解析为合法动作并落 patch', async () => {
  const { parseTuneWithLlm } = await import('../lib/core/tune.js')
  const llm = async () => '[{"kind":"ban","target":"教程"},{"kind":"keyword_up","target":"汇率","factor":1.5}]'
  const r = await parseTuneWithLlm('不要有教程进入快报，重点关注汇率市场', prefs(), llm)
  assert.equal(r.ok, true)
  assert.deepEqual(r.actions.map((a) => a.kind), ['ban', 'keyword_up'])
  assert.equal(r.patch.bannedKeywords.includes('教程'), true)
  assert.equal(r.patch.keywords['汇率'], 1.5)
})

test('tune-llm: 围栏/废话容忍 + 非法动作丢弃 + 目标消毒', async () => {
  const { parseTuneWithLlm } = await import('../lib/core/tune.js')
  const llm = async () => '好的，这是结果：```json\n[{"kind":"hack","target":"x"},{"kind":"keyword_up","target":"a/b\\"c","factor":99}]\n```'
  const r = await parseTuneWithLlm('test', prefs(), llm)
  assert.equal(r.ok, true)
  assert.equal(r.actions.length, 1)
  assert.equal(r.actions[0].target, 'abc') // 分隔符/引号剥掉
  assert.equal(r.actions[0].factor, 3) // clamp 上限
})

test('tune-llm: 输出无 JSON/LLM 抛错 → ok:false（调用方回落正则）', async () => {
  const { parseTuneWithLlm } = await import('../lib/core/tune.js')
  assert.equal((await parseTuneWithLlm('x', prefs(), async () => '我不知道你在说什么')).ok, false)
  assert.equal((await parseTuneWithLlm('x', prefs(), async () => { throw new Error('boom') })).ok, false)
})

test('tune-llm: reset 动作清空全部权重', async () => {
  const { parseTuneWithLlm } = await import('../lib/core/tune.js')
  const p = { topics: { AI: 2 }, keywords: { x: 1.5 }, bannedKeywords: ['y'], sourceWeight: { z: 2 } }
  const r = await parseTuneWithLlm('全部重置', p, async () => '[{"kind":"reset"}]')
  assert.equal(r.ok, true)
  assert.deepEqual(r.patch.topics, {})
  assert.deepEqual(r.patch.bannedKeywords, [])
})
