// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import { SUBMIT_QUOTA, quotaFor } from '../lib/core/quota.js'

test('测试部门（leader 与执行者）的直交份额高于非测试职位', () => {
  assert.ok(SUBMIT_QUOTA['test-lead'] > SUBMIT_QUOTA['dept-lead'])
  assert.ok(SUBMIT_QUOTA['test-executor'] > SUBMIT_QUOTA.executor)
  assert.ok(SUBMIT_QUOTA['test-executor'] > SUBMIT_QUOTA['dept-lead'])
})

test('同一族内部 leader 高于执行者', () => {
  assert.ok(SUBMIT_QUOTA['dept-lead'] > SUBMIT_QUOTA.executor)
  assert.ok(SUBMIT_QUOTA['test-lead'] > SUBMIT_QUOTA['test-executor'])
})

test('leader 不限', () => {
  assert.equal(quotaFor({ kind: 'leader' }), Number.POSITIVE_INFINITY)
})

test('未知类型按最严一档处理', () => {
  assert.equal(quotaFor({ kind: 'mystery' }), 2)
  assert.equal(quotaFor(undefined), 2)
})
