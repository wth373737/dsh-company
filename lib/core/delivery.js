// @ts-check
/**
 * 会话的创建与投递。
 *
 * 从 index.js 抽出来，是因为这是整套系统最深、也最该被测的一条路径：
 * 惰性唤醒、载体选择、跨分支投递都发生在这里。抽出来之后可以用假 ctx
 * 把每条分支都跑一遍，不必真的起会话。
 *
 * ctx 只需要用到两件事：
 *   ctx.agents.get(sessionId)
 *   ctx.subagents.startActivation(spec) / ctx.subagents.sendMessage(sender, target, content, {signal})
 */

import { randomUUID } from 'node:crypto'

import { collectRules, reminderText } from './rules.js'
import { roleBootstrap } from './prompts.js'

const refuse = (code, message) => ({ ok: false, code, message })

/**
 * 解析角色上钉住的模型路由（形如 `provider/model`）。
 * 解析不了就返回 undefined，由调用方决定是拒绝还是退回默认。
 * @param {unknown} pin
 * @returns {{provider:string, model:string} | undefined}
 */
export function parseModelRoute(pin) {
  if (typeof pin !== 'string') return undefined
  const trimmed = pin.trim()
  const at = trimmed.indexOf('/')
  if (at <= 0 || at === trimmed.length - 1) return undefined
  return { provider: trimmed.slice(0, at), model: trimmed.slice(at + 1) }
}

/**
 * 为职位创建会话并绑定。
 * intro 是"唤醒它的第一件事"：没有任务就不该有会话，所以只有收到消息时才调用。
 *
 * @param {any} ctx
 * @param {any} store
 * @param {any} roster
 * @param {any} role
 * @param {any} parentAgent
 * @param {AbortSignal} signal
 * @param {string} [intro]
 */
export async function seatRole(ctx, store, roster, role, parentAgent, signal, intro) {
  if (role.session) return refuse('already-seated', `职位 ${role.id} 已有在职会话 ${role.session}`)
  if (!parentAgent) return refuse('parent-offline', '上级会话不在线，无法为该职位创建会话')

  // 模型钉住：解析不了就不假装钉住，直接拒绝让调用方看到。
  let route
  if (role.model) {
    route = parseModelRoute(role.model)
    if (route === undefined) return refuse('bad-model-pin', `职位 ${role.id} 的模型钉住 "${role.model}" 不是 provider/model 形式`)
  }

  const childId = randomUUID()
  const manual = await store.readManual(role.id)
  const logTail = await store.readLogTail(role.id, 3000)
  const blocks = await collectRules(roster, role.id, await store.readConventions(), (id) => store.readRoleRules(id))
  const workspace = parentAgent?.session?.header?.cwd ?? store.workspace
  const text = [roleBootstrap(role, manual, logTail, blocks), intro ?? '']
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n\n')
  try {
    await ctx.subagents.startActivation({
      delivery: 'parent',
      childId,
      provider: 'spawn',
      label: role.name,
      request: {
        prompt: [{ type: 'text', text }],
        parent: parentAgent,
        cwd: workspace,
        ...(role.preset ? { agentPreset: role.preset } : {}),
        ...(route ? { agentOptions: route } : {}),
      },
      signal,
    })
  } catch (error) {
    return refuse('spawn-failed', String(error))
  }

  // 权限钉住：与界面上的权限开关走同一条命令通道。
  let warning
  if (role.permission) {
    try {
      const child = ctx.agents.get(childId)
      if (!child || typeof ctx.commands?.execute !== 'function') {
        warning = '权限钉住未生效：命令通道不可用'
      } else {
        const result = await ctx.commands.execute(child, `/permission ${role.permission}`, [], AbortSignal.timeout(15000))
        if (result === undefined || result.kind !== 'success') {
          warning = `权限钉住未确认：${result?.text ?? 'no acknowledgement'}`
        }
      }
    } catch (error) {
      warning = `权限钉住失败：${String(error)}`
    }
  }

  await store.bindSession(role.id, childId)
  await store.appendLog(
    role.id,
    intro ? 'wake' : 'hired',
    intro ? `收到任务，会话 ${childId}` : `到岗，会话 ${childId}`,
    { ref: childId },
  )
  return { ok: true, role: role.id, session: childId, running: true, ...(warning ? { warning } : {}) }
}

/**
 * 通知正文。只放指针与哈希，正文留在文档里。
 * @param {any} from
 * @param {any} to
 * @param {{kind?:string, layer?:number, id?:string, sha256?:string}} [extra]
 */
export function noticeFor(from, to, extra) {
  const base =
    extra?.kind === 'task'
      ? `[编制系统] ${from.name} 派了一个任务给你：${extra.id}「${extra.title}」。状态用 team_task_update 更新，列表用 team_task_list。**改动文件前先调 team_task_start**，它会给你独立分支与 worktree；否则你会在主树上直接改，合并门禁会拒绝。`
      : extra?.kind === 'layer'
        ? `[编制系统] ${from.name} 提交了第 ${extra.layer} 层包：.engineering-team/layers/L${extra.layer}/${extra.id}.md（sha256 ${String(extra.sha256).slice(0, 12)}…）。正文请在你自己需要时读取，勿转述。`
        : `[编制系统] ${from.name} 给你写了一条：.engineering-team/edges/${from.id}__to__${to.id}.md（seq 已追加）。用 team_read 读取。`
  return extra?.reminder ? `${base}\n约定提醒：${extra.reminder}（全文可用 team_rules 读）` : base
}

/** 提醒一行：项目约定 + 该职位祖先链上的部门规则，截到 200 字。 */
async function reminderFor(store, roster, to) {
  try {
    const blocks = await collectRules(roster, to.id, await store.readConventions(), (id) => store.readRoleRules(id))
    return reminderText(blocks, 200)
  } catch {
    return ''
  }
}

/** 当前在跑的编制会话数。 */
export function runningCount(ctx, roster) {
  let count = 0
  for (const role of roster.roles) {
    if (!role.session) continue
    if (ctx.agents.get(role.session)?.status === 'running') count += 1
  }
  return count
}

/**
 * 带并发上限的投递：目标已在跑就照常投；否则先看容量，满了就排队。
 * 目标是静默职位时，"唤醒"同样占一个并发位。
 */
export async function deliverWithCap(ctx, roster, from, to, callerAgent, store, signal, extra, maxRunning) {
  const targetAgent = to.session ? ctx.agents.get(to.session) : undefined
  const targetRunning = targetAgent?.status === 'running'
  if (!targetRunning && runningCount(ctx, roster) >= maxRunning) {
    const entry = await store.enqueueDelivery({ from: from.id, to: to.id, at: new Date().toISOString() })
    return {
      delivered: false,
      queued: true,
      queueId: entry.id,
      reason: `同时在跑的会话已达上限 ${maxRunning}，已排队；下次派活或状态刷新时重投`,
    }
  }
  return deliver(ctx, roster, from, to, callerAgent, store, signal, extra)
}

/**
 * 重投队列里的一条：用目标角色的直接上级做载体，不依赖调用者与目标相邻。
 * @param {any} ctx
 * @param {any} roster
 * @param {any} from
 * @param {any} to
 * @param {any} store
 * @param {AbortSignal} signal
 */
export async function deliverQueued(ctx, roster, from, to, store, signal) {
  if (!to.session) return { delivered: false, reason: '目标没有会话' }
  const reminder = await reminderFor(store, roster, to)
  const notice = noticeFor(from, to, { ...(extra ?? {}), reminder })
  const parentRole = to.parent ? roster.roles.find((r) => r.id === to.parent) : undefined
  const sender = parentRole ? ctx.agents.get(parentRole.session) : undefined
  if (!sender) return { delivered: false, reason: '载体不在线' }
  try {
    await ctx.subagents.sendMessage(sender, to.session, [{ type: 'text', text: notice }], { signal })
    return { delivered: true, via: parentRole?.id }
  } catch (error) {
    return { delivered: false, reason: String(error) }
  }
}

/**
 * 把通知投递给目标角色。
 *
 * 规则：投递只发生在相邻会话之间，载体恒为目标角色的直接上级。
 *  - 目标是自己的下属：载体 = 调用者；
 *  - 目标是自己的上级：调用者自己发（子→父）；
 *  - 兄弟边（例如部门 -> 测试部门）：载体 = 目标的上级。
 * 目标没有会话 = 静默待命，此时用这条通知作为首条任务唤醒它。
 *
 * @param {any} ctx
 * @param {any} roster
 * @param {any} from
 * @param {any} to
 * @param {any} callerAgent
 * @param {any} store
 * @param {AbortSignal} signal
 * @param {any} [extra]
 */
export async function deliver(ctx, roster, from, to, callerAgent, store, signal, extra) {
  const reminder = await reminderFor(store, roster, to)
  const notice = noticeFor(from, to, { ...(extra ?? {}), reminder })

  if (!to.session) {
    const parentRole = to.parent ? roster.roles.find((r) => r.id === to.parent) : undefined
    const parentAgent = parentRole ? ctx.agents.get(parentRole.session) : undefined
    const started = await seatRole(
      ctx,
      store,
      roster,
      to,
      parentAgent,
      signal,
      `${notice}\n这是你收到的第一件事，请按它开始工作。`,
    )
    if (started.ok === false) return { delivered: false, reason: started.message }
    return { delivered: true, started: true, session: started.session }
  }

  const targetAgent = ctx.agents.get(to.session)
  const parentRole = to.parent ? roster.roles.find((r) => r.id === to.parent) : undefined
  const carrier = parentRole ? ctx.agents.get(parentRole.session) : undefined
  const content = [{ type: 'text', text: notice }]

  try {
    if (targetAgent && carrier && parentRole && parentRole.id === from.id) {
      // 父 -> 子：调用者就是载体。
      await ctx.subagents.sendMessage(callerAgent, to.session, content, { signal })
      return { delivered: true, via: from.id }
    }
    if (to.parent === from.id) {
      await ctx.subagents.sendMessage(callerAgent, to.session, content, { signal })
      return { delivered: true, via: from.id }
    }
    if (from.parent === to.id) {
      // 子 -> 父：自己发自己。
      await ctx.subagents.sendMessage(callerAgent, to.session, content, { signal })
      return { delivered: true, via: from.id }
    }
    if (carrier) {
      // 兄弟边：借目标的上级做载体。
      await ctx.subagents.sendMessage(carrier, to.session, content, { signal })
      return { delivered: true, via: parentRole?.id }
    }
    return { delivered: false, reason: '目标者的上级不在线，已落文档，待其下次唤醒时读取' }
  } catch (error) {
    return { delivered: false, reason: String(error) }
  }
}
