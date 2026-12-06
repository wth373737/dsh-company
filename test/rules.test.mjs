// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import { ancestorIds, collectRules, reminderText } from '../lib/core/rules.js'

const roster = {
  roles: [
    { id: 'leader', parent: null },
    { id: 'dept-exec', parent: 'leader' },
    { id: 'exec-a', parent: 'dept-exec' },
  ],
}

test('祖先链：根在前，不含自己', () => {
  assert.deepEqual(ancestorIds(roster, 'exec-a'), ['leader', 'dept-exec'])
  assert.deepEqual(ancestorIds(roster, 'leader'), [])
})

test('规范拼装：项目约定在前，部门规则外→内', async () => {
  const store = { read: async (id) => (id === 'dept-exec' ? '部门：先写测试' : '') }
  const blocks = await collectRules(roster, 'exec-a', '项目：2 空格缩进', store.read)
  assert.deepEqual(
    blocks.map((block) => block.scope),
    ['项目', 'dept-exec'],
  )
  assert.equal(blocks[1].text, '部门：先写测试')
})

test('提醒：压成一行并截到上限', () => {
  assert.equal(reminderText([]), '')
  assert.equal(reminderText([{ scope: '项目', text: 'a\nb' }]), 'a b')
  const long = reminderText([{ scope: '项目', text: 'x'.repeat(300) }], 20)
  assert.equal(long.length, 21)
  assert.ok(long.endsWith('…'))
})
