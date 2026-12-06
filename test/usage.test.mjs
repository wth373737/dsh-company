// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import { addUsage, emptyUsage, formatTokens, normalizeUsage, sumEventsUsage } from '../lib/core/usage.js'

const event = (seq, usage) => ({ type: 'assistant/message', seq, data: { usage } })

test('归一化：只认数字，total 缺省时用 input+output', () => {
  assert.deepEqual(normalizeUsage({ inputTokens: 10, outputTokens: 5 }), {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    total: 15,
  })
  assert.deepEqual(normalizeUsage({ inputTokens: -3, outputTokens: 'x' }), emptyUsage())
  assert.equal(normalizeUsage({ inputTokens: 1, outputTokens: 1, totalTokens: 99 }).total, 99)
})

test('累加：五个字段各自相加', () => {
  const a = normalizeUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 })
  const b = normalizeUsage({ inputTokens: 1, outputTokens: 1 })
  assert.deepEqual(addUsage(a, b), { input: 11, output: 6, cacheRead: 2, cacheWrite: 0, total: 17 })
})

test('取事件用量：跳过已读游标之前的事件，返回新游标', () => {
  const events = [event(1, { inputTokens: 10, outputTokens: 5 }), event(2, { inputTokens: 1 }), event(5, null)]
  const first = sumEventsUsage(events, 0)
  assert.equal(first.usage.total, 16)
  assert.equal(first.lastSeq, 5)

  const second = sumEventsUsage(events, 2)
  assert.equal(second.usage.total, 0)
  assert.equal(second.lastSeq, 5, '没有用量的事件也要推进游标')
})

test('短格式', () => {
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1500), '1.5k')
  assert.equal(formatTokens(2_400_000), '2.4M')
  assert.equal(formatTokens(undefined), '0')
})
