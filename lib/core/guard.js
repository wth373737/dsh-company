// @ts-check
/**
 * 编制目录的读围栏。
 *
 * 设计里"每个角色只读写给自己的文档"如果只靠提示词，就等于没有。
 * 这里把判定写成纯函数，供 tools/pre-execute 在做 read/glob/grep 之前调用；
 * 纯函数的形式也让它能被单测覆盖。
 */

/** 读类工具：按路径判定。 */
export const READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep'])

/** 这些工具可以绕开路径字段读文件，直接整类拒绝访问编制目录。 */
export const SHELL_TOOLS = new Set(['bash', 'pwsh', 'win_bash', 'terminal_open', 'terminal_send'])

/**
 * 判定一个路径对某个角色是否可读。
 * 返回 undefined 表示放行，返回字符串表示拒绝原因。
 *
 * 规则：
 *  - edges/<a>__to__<b>.md：只有 b 能读；
 *  - roles/<r>/...：只有该职位自己；
 *  - inbox/<r>...：只有该职位自己；
 *  - layers / reports / roster.json / approvals.json：放行（层包是给层的，尚未按层细分）。
 *
 * @param {string} raw 路径原文（可能是绝对路径或相对路径，斜杠方向不限）
 * @param {string} roleId 调用者的职位 id
 */
export function checkCompanyPath(raw, roleId) {
  const norm = String(raw).replaceAll('\\', '/')
  const marker = '.engineering-team/'
  const at = norm.indexOf(marker)
  if (at < 0) return undefined
  const rel = norm.slice(at + marker.length)
  if (rel.length === 0) return undefined

  const segments = rel.split('/')
  const head = segments[0]

  if (head === 'edges') {
    const file = segments.slice(1).join('/')
    const match = /^([a-z0-9-]+)__to__([a-z0-9-]+)\.md$/.exec(file)
    if (match === null) return '边文档只能通过 team_read 读取'
    if (match[2] !== roleId) {
      return `边文档 ${match[1]} → ${match[2]} 不是写给「${roleId}」的，不可读`
    }
    return undefined
  }

  if (head === 'roles') {
    const owner = segments[1]
    if (owner === undefined) return undefined
    if (owner !== roleId) return `别人的职位目录（${owner}）不可读`
    return undefined
  }

  if (head === 'inbox') {
    const file = segments[1] ?? ''
    if (!file.startsWith(roleId)) return '别人的入箱不可读'
    return undefined
  }

  return undefined
}

/**
 * 主编织工作树上的写操作：只拦「在仓库根做 git 提交/合并/推送」这一种最危险的写法。
 *
 * 判据是命令文本里出现仓库根且不在 `.worktrees` 下；命令里不出现仓库根时，
 * 默认认为它在会话自己的 worktree 里执行（cd 过去之后运行），放行。
 *
 * @param {string} command
 * @param {string} workspace 工程根
 */
export function mainRepoWriteReason(command, workspace) {
  if (typeof command !== 'string' || command.length === 0) return undefined
  if (typeof workspace !== 'string' || workspace.length === 0) return undefined

  const cmd = command.replaceAll('\\', '/')
  const root = workspace.replaceAll('\\', '/').replace(/\/+$/, '')
  if (!cmd.includes(root)) return undefined
  if (cmd.includes(`${root}/.worktrees`)) return undefined
  if (!/\bgit\b[\s\S]*\b(commit|merge|push|rebase|reset)\b/i.test(cmd)) return undefined

  return '不要在主编织工作树里提交/合并：任务一开始就应该 team_task_start，它会把你切到自己的 worktree；在那里提交。'
}

/**
 * 工具调用是否需要被读围栏拦下。
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {string | undefined} roleId 调用者职位；未激活时为 undefined（放行）
 */
export function readGuardReason(toolName, args, roleId) {
  const fields = [args?.file_path, args?.path, args?.cwd, args?.command, args?.text].filter(
    (value) => typeof value === 'string',
  )
  const touches = fields.some((value) => value.includes('.engineering-team'))
  if (!touches) return undefined

  if (SHELL_TOOLS.has(toolName)) {
    return '编制目录只能通过 team_* 工具访问（读也不行），否则入箱可见性形同虚设。'
  }
  if (!READ_TOOLS.has(toolName)) return undefined
  if (roleId === undefined) return undefined

  const target =
    typeof args?.file_path === 'string'
      ? args.file_path
      : typeof args?.path === 'string'
        ? args.path
        : undefined
  if (target === undefined) return '无法判断要读取哪个路径'
  return checkCompanyPath(target, roleId)
}
