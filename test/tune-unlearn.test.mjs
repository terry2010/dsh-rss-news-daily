// 反馈学习逆操作：取消赞/踩时权重还原
import { test } from 'node:test'
import assert from 'node:assert/strict'

const prefs = () => ({ topics: {}, keywords: {}, bannedKeywords: [], sourceWeight: {} })
const item = { topic: '科技', title: 'OpenAI 发布新模型 GPT 重大更新', sourceId: 'src-1' }

test('unlearn: 赞后取消——权重还原为空（base 1 精确往返）', async () => {
  const { learnFromFeedback, unlearnFromFeedback } = await import('../lib/core/tune.js')
  const p1 = prefs()
  const up = learnFromFeedback(p1, item, 'like')
  const back = unlearnFromFeedback(up.patch, item, 'like')
  assert.deepEqual(back.patch.topics, {})
  assert.deepEqual(back.patch.keywords, {})
  assert.deepEqual(back.patch.sourceWeight, {})
})

test('unlearn: 踩后取消——权重还原', async () => {
  const { learnFromFeedback, unlearnFromFeedback } = await import('../lib/core/tune.js')
  const p1 = prefs()
  const down = learnFromFeedback(p1, item, 'dislike')
  assert.ok((down.patch.topics['科技'] ?? 1) < 1) // 踩确实降权了
  const back = unlearnFromFeedback(down.patch, item, 'dislike')
  assert.deepEqual(back.patch.topics, {})
})

test('unlearn: 中途调教按比例保留（逆乘不吞调教）', async () => {
  const { learnFromFeedback, unlearnFromFeedback } = await import('../lib/core/tune.js')
  const p1 = prefs()
  p1.topics['科技'] = 2 // 用户已调教过：科技×2
  const up = learnFromFeedback(p1, item, 'like') // 2×1.1=2.2
  assert.equal(up.patch.topics['科技'], 2.2)
  const back = unlearnFromFeedback(up.patch, item, 'like') // 2.2/1.1=2——调教保留
  assert.equal(back.patch.topics['科技'], 2)
})
