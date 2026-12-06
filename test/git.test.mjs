// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  addWorktree,
  branchExists,
  branchName,
  commitAll,
  currentBranch,
  deleteBranch,
  isGitRepo,
  listConflicts,
  mergeBranches,
  mergeToBase,
  pruneWorktrees,
  removeWorktree,
  worktreePath,
} from '../lib/core/git.js'

/** 记录命令的假 run：按前缀返回预设结果。 */
function fakeRun(script = []) {
  const calls = []
  const run = async (args, cwd) => {
    calls.push({ args, cwd })
    for (const [match, result] of script) {
      if (args.join(' ').startsWith(match)) return result
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { run, calls }
}

test('分支名：任务 id 压成合法片段', () => {
  assert.equal(branchName('feat/', 't-3'), 'feat/t-3')
  assert.equal(branchName('feat/', 'T 3/怪'), 'feat/t-3')
  assert.equal(branchName('feat/', ''), 'feat/task')
})

test('worktree 路径：斜杠分支名换成短横线', () => {
  const target = worktreePath('E:/repo', '.worktrees', 'feat/spell-system')
  assert.ok(target.endsWith('feat-spell-system'))
  assert.ok(target.includes('.worktrees'))
})

test('探测仓库', async () => {
  const yes = fakeRun([['rev-parse', { code: 0, stdout: 'true\n' }]])
  assert.equal(await isGitRepo(yes.run, 'E:/repo'), true)

  const no = fakeRun([['rev-parse', { code: 128, stdout: '', stderr: 'not a repo' }]])
  assert.equal(await isGitRepo(no.run, 'E:/repo'), false)
})

test('建 worktree：命令带 -b 分支 路径 基线', async () => {
  const { run, calls } = fakeRun()
  const result = await addWorktree(run, 'E:/repo', { branch: 'feat/a', base: 'main', dir: '.worktrees' })
  assert.equal(result.ok, true)
  assert.deepEqual(calls[0].args.slice(0, 3), ['worktree', 'add', '-b'])
  assert.equal(calls[0].args[3], 'feat/a')
  assert.ok(calls[0].args[4].endsWith('feat-a'))
  assert.equal(calls[0].args[5], 'main')
  assert.equal(calls[0].cwd, 'E:/repo')
})

test('合并：冲突清单来自 diff，不算失败', async () => {
  const { run } = fakeRun([
    ['merge', { code: 1, stdout: '', stderr: 'CONFLICT' }],
    ['diff', { code: 0, stdout: 'scenes/a.tscn\nscripts/b.gd\n' }],
  ])
  const result = await mergeBranches(run, '/wt', ['feat/a', 'feat/b'])
  assert.equal(result.ok, false)
  assert.deepEqual(result.conflicts, ['scenes/a.tscn', 'scripts/b.gd'])
})

test('无冲突的合并', async () => {
  const { run } = fakeRun([['merge', { code: 0, stdout: 'ok' }], ['diff', { code: 0, stdout: '' }]])
  const result = await mergeBranches(run, '/wt', ['feat/a'])
  assert.equal(result.ok, true)
  assert.deepEqual(result.conflicts, [])
})

test('合入基线：checkout、merge、tag 三步顺序', async () => {
  const { run, calls } = fakeRun()
  const result = await mergeToBase(run, 'E:/repo', { branch: 'merge/x', base: 'main', tag: 'v0.1' })
  assert.equal(result.ok, true)
  assert.deepEqual(
    calls.map((call) => call.args[0]),
    ['checkout', 'merge', 'tag'],
  )
  assert.deepEqual(calls[1].args, ['merge', '--no-ff', '-m', 'merge: merge/x into main', 'merge/x'])
})

test('合入基线：冲突立即停下，不打标签', async () => {
  const { run, calls } = fakeRun([['merge', { code: 1, stdout: '', stderr: 'CONFLICT' }]])
  const result = await mergeToBase(run, 'E:/repo', { branch: 'merge/x', base: 'main', tag: 'v0.1' })
  assert.equal(result.ok, false)
  assert.equal(result.step, 'merge')
  assert.equal(calls.length, 2, '冲突后不应继续打标签')
})

test('提交：没有改动也视为成功', async () => {
  const nothing = fakeRun([
    ['add', { code: 0 }],
    ['commit', { code: 1, stdout: 'nothing to commit, working tree clean' }],
  ])
  assert.equal((await commitAll(nothing.run, '/wt', 'x')).ok, true)

  const real = fakeRun([['add', { code: 0 }], ['commit', { code: 0, stdout: '1 file changed' }]])
  assert.equal((await commitAll(real.run, '/wt', 'x')).ok, true)
})

test('当前分支与清理', async () => {
  const branch = fakeRun([['rev-parse', { code: 0, stdout: 'feat/a\n' }]])
  assert.equal(await currentBranch(branch.run, '/wt'), 'feat/a')

  const { run, calls } = fakeRun()
  assert.equal((await removeWorktree(run, 'E:/repo', '/wt/feat-a')).ok, true)
  assert.deepEqual(calls[0].args, ['worktree', 'remove', '--force', '/wt/feat-a'])
})

test('分支存在性、删除与 prune（残留合并分支的重试路径）', async () => {
  const exists = fakeRun([['rev-parse --verify', { code: 0, stdout: '' }]])
  assert.equal(await branchExists(exists.run, 'E:/repo', 'merge/m-1'), true)

  const missing = fakeRun([['rev-parse --verify', { code: 1 }]])
  assert.equal(await branchExists(missing.run, 'E:/repo', 'merge/m-1'), false)

  const { run, calls } = fakeRun([['branch -D', { code: 0 }]])
  assert.equal((await deleteBranch(run, 'E:/repo', 'merge/m-1')).ok, true)
  assert.deepEqual(calls[0].args, ['branch', '-D', 'merge/m-1'])

  const prune = fakeRun()
  assert.equal((await pruneWorktrees(prune.run, 'E:/repo')).ok, true)
  assert.deepEqual(prune.calls[0].args, ['worktree', 'prune'])
})
