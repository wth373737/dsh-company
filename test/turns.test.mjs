// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import { bumpTurns, rotationDue, rotationLimit } from '../lib/core/turns.js'
import { normalizeSettings } from '../lib/core/settings.js'

const settings = normalizeSettings(undefined)

test('回合计数：只有 running 之后的 idle 才算一回合', () => {
  let record
  record = bumpTurns(record, 'idle', 't1')
  assert.equal(record.turns, 0, '空闲启动不算回合')

  record = bumpTurns(record, 'running', 't2')
  record = bumpTurns(record, 'idle', 't3')
  assert.equal(record.turns, 1)

  record = bumpTurns(record, 'running', 't4')
  record = bumpTurns(record, 'idle', 't5')
  assert.equal(record.turns, 2)
  assert.equal(record.wasRunning, false)
})

test('回合计数：重复 idle 不会叠加', () => {
  let record = bumpTurns(undefined, 'running', 't1')
  record = bumpTurns(record, 'idle', 't2')
  record = bumpTurns(record, 'idle', 't3')
  assert.equal(record.turns, 1)
})

test('轮换阈值按职位类型取档', () => {
  assert.equal(rotationLimit('executor', settings), 20)
  assert.equal(rotationLimit('test-executor', settings), 20)
  assert.equal(rotationLimit('dept-lead', settings), 60)
  assert.equal(rotationLimit('test-lead', settings), 60)
  assert.equal(rotationLimit('leader', settings), 200)
})

test('到达阈值才算到期；0 回合永不到期', () => {
  assert.equal(rotationDue(19, 'executor', settings), false)
  assert.equal(rotationDue(20, 'executor', settings), true)
  assert.equal(rotationDue(0, 'leader', settings), false)
  assert.equal(rotationDue(200, 'leader', settings), true)
})

test('阈值可被设置覆盖', () => {
  const custom = normalizeSettings({ rotation: { executorTurns: 5, deptTurns: 6, leaderTurns: 7 } })
  assert.equal(rotationDue(5, 'executor', custom), true)
  assert.equal(rotationDue(6, 'dept-lead', custom), true)
  assert.equal(rotationDue(7, 'leader', custom), true)
  assert.equal(rotationDue(4, 'executor', custom), false)
})
