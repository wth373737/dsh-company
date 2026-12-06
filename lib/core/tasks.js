// @ts-check
/**
 * 任务实体（纯逻辑，不碰文件）。
 *
 * 没有任务之前，编制里只有"消息"：说过什么、谁发给谁。任务补上的是
 * "要做什么、谁负责、做到哪一步"。所有规则在这里，存储与投递在外面，
 * 这样规则可以在没有 Harness 的情况下被测试。
 */

export const STATUSES = ['todo', 'doing', 'review', 'done', 'blocked']

/** 产物引用的种类：路径、提交、构建、截图、日志、链接。 */
export const REF_KINDS = ['file', 'commit', 'build', 'image', 'log', 'url']

/**
 * 规整产物引用：未知种类降级为 file，空目标丢弃，限制条数与长度。
 * @param {unknown} input
 */
export function normalizeRefs(input) {
  if (!Array.isArray(input)) return []
  const out = []
  for (const item of input.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue
    const kind = REF_KINDS.includes(/** @type {any} */ (item).kind) ? /** @type {any} */ (item).kind : 'file'
    const target = String(/** @type {any} */ (item).target ?? '').trim()
    if (target.length === 0 || target.length > 500) continue
    const note = typeof /** @type {any} */ (item).note === 'string' ? /** @type {any} */ (item).note.slice(0, 300) : ''
    out.push({ kind, target, ...(note.length > 0 ? { note } : {}) })
  }
  return out
}

/** 这些状态要求依赖先全部完成。 */
const NEEDS_DEPS = new Set(['doing', 'review', 'done'])

/**
 * 某个职位是不是另一个职位的上级（逐层向上找）。
 * @param {{roles: Array<{id: string, parent?: string | null}>}} roster
 */
export function isSuperior(roster, ancestorId, roleId) {
  let current = roster.roles.find((role) => role.id === roleId)
  let guard = 0
  while (current?.parent && guard < 16) {
    if (current.parent === ancestorId) return true
    current = roster.roles.find((role) => role.id === current.parent)
    guard += 1
  }
  return false
}

/**
 * 谁能给谁派任务：leader 可以派给任何非 leader 职位；其余只能派给直接下属。
 * @param {{roles: Array<{id: string, parent?: string | null}>}} roster
 */
export function canAssign(roster, actorId, assigneeId) {
  const assignee = roster.roles.find((role) => role.id === assigneeId)
  if (!assignee || assignee.id === 'leader') return false
  if (actorId === assigneeId) return true
  if (actorId === 'leader') return true
  return assignee.parent === actorId
}

/**
 * 谁能把任务推到某个状态。
 * - 进行中 / 阻塞 / 待验收：负责人本人，或其上级链
 * - 完成 / 退回待办：创建者，或负责人上级链（含 leader）
 * @param {{roles: Array<{id: string, parent?: string | null}>}} roster
 */
export function canChangeStatus(roster, task, actorId, next) {
  if (!STATUSES.includes(next)) return false
  const isOwner = actorId === task.assignee
  const above = isSuperior(roster, actorId, task.assignee)
  if (next === 'doing' || next === 'blocked' || next === 'review') return isOwner || above
  return actorId === task.creator || above || actorId === 'leader'
}

/** 依赖是否都已完成。 */
export function depsOpen(ledger, task) {
  const items = ledger?.items ?? []
  return (task.deps ?? []).some((id) => items.find((item) => item.id === id)?.status !== 'done')
}

/**
 * 建一个任务；返回新的账本与任务，调用方负责落盘与通知。
 * @param {{seq: number, items: any[]} | undefined} ledger
 */
export function createTask(ledger, input, at) {
  const items = Array.isArray(ledger?.items) ? ledger.items : []
  const seq = (Number(ledger?.seq) || 0) + 1
  const task = {
    id: `t-${seq}`,
    seq,
    title: String(input.title).trim(),
    body: typeof input.body === 'string' ? input.body : '',
    assignee: input.assignee,
    creator: input.creator,
    status: 'todo',
    deps: Array.isArray(input.deps) ? input.deps.slice() : [],
    refs: normalizeRefs(input.refs),
    branch: null,
    worktree: null,
    createdAt: at,
    updatedAt: at,
    history: [{ at, status: 'todo', by: input.creator, note: '创建' }],
  }
  return { ledger: { seq, items: [...items, task] }, task }
}

/**
 * 改一个任务的状态/依赖；返回新账本与新任务。
 * @param {{seq: number, items: any[]}} ledger
 */
export function applyTaskUpdate(ledger, id, patch, actor, at) {
  const items = (ledger?.items ?? []).map((task) => {
    if (task.id !== id) return task
    const next = { ...task, updatedAt: at }
    if (typeof patch.status === 'string') next.status = patch.status
    if (Array.isArray(patch.deps)) next.deps = patch.deps.slice()
    if (Array.isArray(patch.refs)) next.refs = [...(task.refs ?? []), ...normalizeRefs(patch.refs)]
    if (typeof patch.branch === 'string' && patch.branch.length > 0) next.branch = patch.branch
    if (patch.worktree === null) next.worktree = null
    else if (typeof patch.worktree === 'string' && patch.worktree.length > 0) next.worktree = patch.worktree
    next.history = [
      ...(task.history ?? []),
      { at, status: next.status, by: actor, note: typeof patch.note === 'string' ? patch.note : '' },
    ]
    return next
  })
  return { ledger: { ...ledger, items }, task: items.find((task) => task.id === id) }
}

/** 某职位名下的任务（可按状态过滤）。 */
export function tasksFor(ledger, roleId, status) {
  return (ledger?.items ?? []).filter((task) => {
    if (task.assignee !== roleId) return false
    return status ? task.status === status : true
  })
}

/** 汇总：每个职位的任务计数，给状态面板用。 */
export function taskCounts(ledger) {
  /** @type {Record<string, Record<string, number>>} */
  const counts = {}
  for (const task of ledger?.items ?? []) {
    counts[task.assignee] ??= {}
    counts[task.assignee][task.status] = (counts[task.assignee][task.status] ?? 0) + 1
  }
  return counts
}

/** 状态是否处于"在做"的范畴（用于 UI 排序与提示）。 */
export function isActive(task) {
  return task.status === 'doing' || task.status === 'review' || task.status === 'blocked'
}

export { NEEDS_DEPS }
