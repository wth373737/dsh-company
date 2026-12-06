// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import { checkCompanyPath, mainRepoWriteReason, readGuardReason } from '../lib/core/guard.js'

test('主工作树：拦在仓库根上的提交/合并/推送，放行只读与 worktree 内操作', () => {
  const ws = 'E:\\repo'
  assert.match(String(mainRepoWriteReason('git -C E:/repo commit -m x', ws)), /不要在主编织工作树/)
  assert.match(String(mainRepoWriteReason('cd E:/repo && git merge feat/a', ws)), /不要在主编织工作树/)
  assert.match(String(mainRepoWriteReason('git -C E:\\repo push', ws)), /不要在主编织工作树/)

  // 只读命令放行
  assert.equal(mainRepoWriteReason('git -C E:/repo log --oneline', ws), undefined)
  // worktree 内的操作放行
  assert.equal(mainRepoWriteReason('git -C E:/repo/.worktrees/feat-a commit -m x', ws), undefined)
  // 命令里不带仓库根：认为在会话自己的 worktree 里执行
  assert.equal(mainRepoWriteReason('git commit -m x', ws), undefined)
  // 空输入
  assert.equal(mainRepoWriteReason('', ws), undefined)
})

test('边文档：只有收件人能读', () => {
  const path = 'I:/ws/.engineering-team/edges/dept-exec__to__dept-test.md'
  assert.equal(checkCompanyPath(path, 'dept-test'), undefined)
  assert.match(String(checkCompanyPath(path, 'dept-exec')), /不是写给/)
  assert.match(String(checkCompanyPath(path, 'leader')), /不是写给/)
})

test('职位目录：只有本人', () => {
  assert.equal(checkCompanyPath('I:/ws/.engineering-team/roles/dept-exec/LOG.md', 'dept-exec'), undefined)
  assert.match(
    String(checkCompanyPath('I:/ws/.engineering-team/roles/dept-exec/LOG.md', 'dept-test')),
    /别人的职位目录/,
  )
})

test('入箱：只有本人', () => {
  assert.equal(checkCompanyPath('.engineering-team/inbox/dept-exec.json', 'dept-exec'), undefined)
  assert.match(String(checkCompanyPath('.engineering-team/inbox/dept-exec.json', 'dept-test')), /别人的入箱/)
})

test('层包、报告、编制表放行', () => {
  assert.equal(checkCompanyPath('.engineering-team/layers/L2/x.md', 'executor-a'), undefined)
  assert.equal(checkCompanyPath('.engineering-team/reports/r.md', 'executor-a'), undefined)
  assert.equal(checkCompanyPath('.engineering-team/roster.json', 'executor-a'), undefined)
  assert.equal(checkCompanyPath('.engineering-team/approvals.json', 'executor-a'), undefined)
})

test('反斜杠路径同样判定', () => {
  const path = 'I:\\ws\\.engineering-team\\edges\\a__to__b.md'
  assert.equal(checkCompanyPath(path, 'b'), undefined)
  assert.match(String(checkCompanyPath(path, 'a')), /不是写给/)
})

test('shell 一律不许碰编制目录，读也一样', () => {
  const reason = readGuardReason('bash', { command: 'cat .engineering-team/edges/a__to__b.md' }, 'b')
  assert.match(String(reason), /只能通过 team_\* 工具访问/)
})

test('read 走路径判定，未激活会话放行（它本来也不许自称成员）', () => {
  const args = { file_path: '.engineering-team/edges/a__to__b.md' }
  assert.equal(readGuardReason('read', args, undefined), undefined)
  assert.equal(readGuardReason('read', args, 'b'), undefined)
  assert.match(String(readGuardReason('read', args, 'a')), /不是写给/)
})

test('不涉及编制目录的工具完全不受影响', () => {
  assert.equal(readGuardReason('read', { file_path: 'DESIGN.md' }, 'a'), undefined)
  assert.equal(readGuardReason('bash', { command: 'git status' }, 'a'), undefined)
  assert.equal(readGuardReason('write', { file_path: '.engineering-team/roster.json' }, 'a'), undefined)
})
