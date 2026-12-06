// @ts-check
/**
 * 通用 git 操作（不含任何项目知识）。
 *
 * 这里不执行进程：所有命令都通过注入的 `run(args, cwd)` 发出去，返回
 * `{code, stdout, stderr}`。这样命令序列可以在测试里被逐条断言，真正的
 * 执行（ctx.subprocess）留在插件半区。
 *
 * 插件只提供形状：建 worktree、合并、列冲突、合入基线、打标签。
 * "跑什么验证、怎么算通过"是项目的事，见 settings.git.verifyCommand。
 */

import path from 'node:path'

/** 任务 id → 分支名。非法字符压成 `-`。 */
export function branchName(prefix, taskId) {
  const body = String(taskId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return `${prefix}${body.length > 0 ? body : 'task'}`
}

/** worktree 路径：<repo>/<dir>/<branch，斜杠换成短横线> */
export function worktreePath(repo, dir, branch) {
  return path.join(repo, dir, String(branch).replace(/[\\/]/g, '-'))
}

export async function isGitRepo(run, cwd) {
  const result = await run(['rev-parse', '--is-inside-work-tree'], cwd)
  return result.code === 0 && String(result.stdout).trim() === 'true'
}

/**
 * 建一条新分支 + 对应 worktree。
 * @param {(args: string[], cwd: string) => Promise<{code: number, stdout?: string, stderr?: string}>} run
 */
export async function addWorktree(run, repo, { branch, base, dir }) {
  const target = worktreePath(repo, dir, branch)
  const result = await run(['worktree', 'add', '-b', branch, target, base], repo)
  return {
    ok: result.code === 0,
    path: target,
    branch,
    message: String(result.stderr ?? result.stdout ?? '').trim(),
  }
}

/** 冲突文件清单（merge 之后看）。 */
export async function listConflicts(run, cwd) {
  const result = await run(['diff', '--name-only', '--diff-filter=U'], cwd)
  if (result.code !== 0) return []
  return String(result.stdout)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

/**
 * 把若干分支合进当前分支。冲突不视为异常：照样返回清单，交给部门 leader 解。
 */
export async function mergeBranches(run, cwd, branches) {
  const result = await run(['merge', '--no-ff', '-m', `merge: ${branches.join(' + ')}`, ...branches], cwd)
  const conflicts = await listConflicts(run, cwd)
  return {
    ok: result.code === 0,
    conflicts,
    message: String(result.stderr ?? result.stdout ?? '').trim(),
  }
}

export async function currentBranch(run, cwd) {
  const result = await run(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
  return result.code === 0 ? String(result.stdout).trim() : ''
}

/** 合入基线分支，可选打标签。 */
export async function mergeToBase(run, repo, { branch, base, tag }) {
  const checkout = await run(['checkout', base], repo)
  if (checkout.code !== 0) return { ok: false, step: 'checkout', message: String(checkout.stderr ?? '') }

  const merge = await run(['merge', '--no-ff', '-m', `merge: ${branch} into ${base}`, branch], repo)
  if (merge.code !== 0) return { ok: false, step: 'merge', message: String(merge.stderr ?? '') }

  if (tag) {
    const tagged = await run(['tag', tag], repo)
    if (tagged.code !== 0) return { ok: false, step: 'tag', message: String(tagged.stderr ?? '') }
  }
  return { ok: true }
}

/** 把工作树的改动提交掉；"没有改动可提交"当作成功。 */
export async function commitAll(run, cwd, message) {
  const add = await run(['add', '-A'], cwd)
  if (add.code !== 0) return { ok: false, message: String(add.stderr ?? '') }
  const commit = await run(['commit', '-m', message], cwd)
  const output = `${commit.stdout ?? ''}${commit.stderr ?? ''}`
  return {
    ok: commit.code === 0 || /nothing to commit/i.test(output),
    message: output.trim(),
  }
}

/** 清理 worktree（分支保留）。 */
export async function removeWorktree(run, repo, target) {
  const result = await run(['worktree', 'remove', '--force', target], repo)
  return { ok: result.code === 0, message: String(result.stderr ?? '').trim() }
}

/** 分支是否存在。 */
export async function branchExists(run, repo, branch) {
  const result = await run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo)
  return result.code === 0
}

/** 强制删除分支（用于清理上次失败残留的合并分支）。 */
export async function deleteBranch(run, repo, branch) {
  const result = await run(['branch', '-D', branch], repo)
  return { ok: result.code === 0, message: String(result.stderr ?? '').trim() }
}

/** 清理 registry 里已失效的 worktree 记录。 */
export async function pruneWorktrees(run, repo) {
  const result = await run(['worktree', 'prune'], repo)
  return { ok: result.code === 0, message: String(result.stderr ?? '').trim() }
}
