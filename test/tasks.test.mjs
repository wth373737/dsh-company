// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applyTaskUpdate,
  canAssign,
  canChangeStatus,
  createTask,
  depsOpen,
  taskCounts,
  tasksFor,
} from '../lib/core/tasks.js'

const roster = {
  roles: [
    { id: 'leader', parent: null },
    { id: 'dept-exec', parent: 'leader' },
    { id: 'dept-test', parent: 'leader' },
    { id: 'dept-exec-a', parent: 'dept-exec' },
    { id: 'dept-test-a', parent: 'dept-test' },
  ],
}

const at = '2026-12-06T00:00:00.000Z'
const build = () => {
  const first = createTask(undefined, { title: '做核心循环', assignee: 'dept-exec', creator: 'leader' }, at)
  return first
}

test('任务：编号递增、初始 todo、有创建历史', () => {
  const { task } = build()
  assert.equal(task.id, 't-1')
  assert.equal(task.status, 'todo')
  assert.equal(task.creator, 'leader')
  assert.equal(task.history[0].note, '创建')
})

test('指派：leader 可派给任何非 leader；部门只能派给直接下属或自己', () => {
  assert.equal(canAssign(roster, 'leader', 'dept-exec'), true)
  assert.equal(canAssign(roster, 'leader', 'dept-test-a'), true)
  assert.equal(canAssign(roster, 'leader', 'leader'), false)
  assert.equal(canAssign(roster, 'dept-exec', 'dept-exec-a'), true)
  assert.equal(canAssign(roster, 'dept-exec', 'dept-exec'), true)
  assert.equal(canAssign(roster, 'dept-exec', 'dept-test'), false)
  assert.equal(canAssign(roster, 'dept-exec-a', 'dept-exec'), false)
})

test('状态：负责人可推进，完成需要创建者或上级', () => {
  const { task } = build()
  assert.equal(canChangeStatus(roster, task, 'dept-exec', 'doing'), true)
  assert.equal(canChangeStatus(roster, task, 'dept-exec', 'blocked'), true)
  assert.equal(canChangeStatus(roster, task, 'dept-exec', 'review'), true)
  // 负责人不能自己宣布完成。
  assert.equal(canChangeStatus(roster, task, 'dept-exec', 'done'), false)
  // 创建者可以。
  assert.equal(canChangeStatus(roster, task, 'leader', 'done'), true)
  // 上级链上的人也可以。
  assert.equal(canChangeStatus(roster, task, 'leader', 'review'), true)
  // 无关职位不行。
  assert.equal(canChangeStatus(roster, task, 'dept-test', 'doing'), false)
})

test('依赖：未完成时不能开始，完成后可以', () => {
  const one = createTask(undefined, { title: 'A', assignee: 'dept-exec', creator: 'leader' }, at)
  const two = createTask(one.ledger, { title: 'B', assignee: 'dept-exec', creator: 'leader', deps: [one.task.id] }, at)
  assert.equal(depsOpen(two.ledger, two.task), true)

  const doneOne = applyTaskUpdate(two.ledger, 't-1', { status: 'done' }, 'leader', at)
  assert.equal(depsOpen(doneOne.ledger, doneOne.task), false)
})

test('更新：写入历史，计数与过滤可用', () => {
  const one = createTask(undefined, { title: 'A', assignee: 'dept-exec', creator: 'leader' }, at)
  const updated = applyTaskUpdate(one.ledger, 't-1', { status: 'doing', note: '开始' }, 'dept-exec', at)
  assert.equal(updated.task.status, 'doing')
  assert.equal(updated.task.history.at(-1).note, '开始')

  const counts = taskCounts(updated.ledger)
  assert.equal(counts['dept-exec'].doing, 1)
  assert.equal(tasksFor(updated.ledger, 'dept-exec', 'doing').length, 1)
  assert.equal(tasksFor(updated.ledger, 'dept-exec', 'done').length, 0)
})

test('产物引用：追加而不是替换，未知种类降级，空目标丢弃', () => {
  const one = createTask(
    undefined,
    { title: 'A', assignee: 'dept-exec', creator: 'leader' },
    at,
  )
  assert.deepEqual(one.task.refs, [])

  const withRefs = applyTaskUpdate(
    one.ledger,
    't-1',
    { note: '实现完成', refs: [{ kind: 'commit', target: 'abc123' }, { kind: 'nonsense', target: 'x.png' }, { target: '  ' }] },
    'dept-exec',
    at,
  )
  assert.equal(withRefs.task.refs.length, 2)
  assert.equal(withRefs.task.refs[0].kind, 'commit')
  assert.equal(withRefs.task.refs[1].kind, 'file', '未知种类降级为 file')

  const again = applyTaskUpdate(
    withRefs.ledger,
    't-1',
    { refs: [{ kind: 'image', target: 'shot.png', note: '运行截图' }] },
    'dept-exec',
    at,
  )
  assert.equal(again.task.refs.length, 3, '追加而不是替换')
  assert.equal(again.task.refs[2].note, '运行截图')
})
