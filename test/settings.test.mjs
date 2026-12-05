// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_SETTINGS, normalizeSettings, quotaFor } from '../lib/core/settings.js'

test('默认设置完整', () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS)
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS)
  assert.deepEqual(normalizeSettings('nonsense'), DEFAULT_SETTINGS)
})

test('越界与类型错误回落默认，不污染其他字段', () => {
  const settings = normalizeSettings({
    maxRunning: 999,
    auditLimit: -5,
    submitQuota: { executor: 'x', 'test-lead': 3 },
    rotation: { auto: 'yes', deptTurns: 12 },
  })
  assert.equal(settings.maxRunning, DEFAULT_SETTINGS.maxRunning)
  assert.equal(settings.auditLimit, DEFAULT_SETTINGS.auditLimit)
  assert.equal(settings.submitQuota.executor, DEFAULT_SETTINGS.submitQuota.executor)
  assert.equal(settings.submitQuota['test-lead'], 3)
  assert.equal(settings.rotation.auto, false)
  assert.equal(settings.rotation.deptTurns, 12)
})

test('配额可覆盖；leader 留空表示不限，给数字则受限', () => {
  const open = normalizeSettings({ submitQuota: { leader: null, executor: 9 } })
  assert.equal(quotaFor({ kind: 'leader' }, open), Number.POSITIVE_INFINITY)
  assert.equal(quotaFor({ kind: 'executor' }, open), 9)
  assert.equal(quotaFor({ kind: 'test-lead' }, open), 8)
  assert.equal(quotaFor({ kind: 'mystery' }, open), 2)

  const capped = normalizeSettings({ submitQuota: { leader: 5 } })
  assert.equal(quotaFor({ kind: 'leader' }, capped), 5)
})
