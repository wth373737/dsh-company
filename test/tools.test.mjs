// @ts-check
/**
 * 工具层集成测试。
 *
 * store/delivery/guard 的单测覆盖的是"零件"，这里覆盖的是 lib/index.js 里
 * 真正注册给模型的工具与路由：用工假 ctx 把工具抓出来，按 agent 身份调用，
 * 验证审批、惰性到岗、投递、配额、撤销这些跨模块的行为。
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

// DSH_HOME 必须在 import 之前设置：插件在模块加载时读它决定激活登记表的位置。
const HOME = await mkdtemp(path.join(os.tmpdir(), 'dsh-engineering-team-home-'))
process.env.DSH_HOME = HOME
const { apply } = await import('../lib/index.js')

const signal = new AbortController().signal

/** 假 ctx：抓取工具与路由，记录会话创建与消息投递。 */
function makeHarness({ agents = {} } = {}) {
  const tools = new Map()
  const routes = new Map()
  const started = []
  const sent = []
  const listeners = new Map()

  const ctx = {
    effect(fn) {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    on(event, listener) {
      const bucket = listeners.get(event) ?? []
      bucket.push(listener)
      listeners.set(event, bucket)
      return () => {}
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
      guard() {
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    agents: { get: (id) => agents[id] },
    subagents: {
      async startActivation(spec) {
        started.push(spec)
        // 让被唤醒的职位"上线"：后续投递才走 sendMessage 而不是再次唤醒。
        agents[spec.childId] = { id: spec.childId, status: 'idle' }
        return { childId: spec.childId, result: Promise.resolve({}) }
      },
      async sendMessage(sender, target, content, options) {
        sent.push({ sender, target, content, options })
      },
      async drainChildren() {},
    },
    commands: { async execute() { return { kind: 'success' } } },
    systemPrompt: { section: () => () => {} },
    get(name) {
      if (name === 'subprocess') return ctx.subprocess
      if (name === 'workingDirectory') return ctx.workingDirectory
      return undefined
    },
    subprocess: {
      async resolveExecutable() {
        return 'git'
      },      spawn(spec) {
        const joined = spec.argv.join(' ')
        let stdout = ''
        if (joined.includes('rev-parse --is-inside-work-tree')) stdout = 'true\n'
        const reader = (text) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
        return {
          collected: { stdout: reader(stdout), stderr: reader('') },
          done: Promise.resolve({ exitCode: 0, signal: null }),
        }
      },
    },
    workingDirectory: {
      moved: [],
      async set(agent, path) {
        this.moved.push({ id: agent.id, path })
        return path
      },
    },
  }

  apply(ctx, {})
  return {
    ctx,
    tools,
    routes,
    started,
    sent,
    agents,
    async emit(event, payload) {
      for (const listener of listeners.get(event) ?? []) await listener(payload)
    },
  }
}

/** 发一条 HTTP 请求给已注册的路由。 */
function callRoute(route, { method = 'GET', url = '/', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      headers: { origin: 'http://127.0.0.1:60436', host: '127.0.0.1:60436' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body))
      },
    }
    let out = ''
    const res = {
      statusCode: 200,
      setHeader() {},
      end(chunk) {
        out += chunk ?? ''
        try {
          resolve({ status: this.statusCode, json: JSON.parse(out) })
        } catch (error) {
          reject(error)
        }
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

async function withWorkspace(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-engineering-team-ws-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 一个 leader 会话 agent：open 之后它就是编制根。
 *  每个用例用唯一 id，否则会命中共享激活登记表里上一轮留下的记录。 */
let sessionSeq = 0
function leaderAgent(workspace, id = `session-leader-${(sessionSeq += 1)}`) {
  return { id, session: { header: { cwd: workspace } } }
}

test('工具层：open 建编制并绑定 leader，status 能看到职位', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent

    const opened = await h.tools.get('team_open').execute({}, { agent, signal })
    assert.equal(opened.ok, true)
    assert.equal(opened.roles.length, 3)

    const status = await h.tools.get('team_status').execute({}, { agent, signal })
    assert.equal(status.ok, true)
    const leader = status.roles.find((row) => row.id === 'leader')
    assert.equal(leader.session, agent.id)
    assert.equal(leader.submitQuota, null) // leader 不限
  })
})

test('工具层：新建部门先待批，经用户路由批准后才出现且静默', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })

    const hire = await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    assert.equal(hire.code, 'pending-approval')

    let status = await h.tools.get('team_status').execute({}, { agent, signal })
    assert.equal(
      status.roles.some((row) => row.id === 'dept-art'),
      false,
    )

    const state = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    assert.equal(state.status, 200)
    assert.equal(state.json.approvals.length, 1)
    assert.equal(state.json.approvals[0].name, '美术部')

    const approved = await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: state.json.approvals[0].id, decision: 'approve' },
    })
    assert.equal(approved.status, 200)
    assert.equal(approved.json.state, 'silent')

    status = await h.tools.get('team_status').execute({}, { agent, signal })
    const art = status.roles.find((row) => row.id === 'dept-art')
    assert.ok(art)
    assert.equal(art.session, null) // 静默：批准不建会话
    assert.equal(h.started.length, 0)
  })
})

test('工具层：给静默职位派活会唤醒一次，随后 message 落边文档且对方能读', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })
    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    const state = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: state.json.approvals[0].id, decision: 'approve' },
    })

    const sentResult = await h.tools
      .get('team_send')
      .execute({ to: 'dept-art', body: '先做界面草图' }, { agent, signal })
    assert.equal(sentResult.ok, true)
    assert.equal(sentResult.delivery.started, true)
    assert.equal(h.started.length, 1)

    const childId = h.started[0].childId
    const deptAgent = { id: childId, session: { header: { cwd: workspace } } }
    h.agents[childId] = deptAgent

    const read = await h.tools.get('team_read').execute({}, { agent: deptAgent, signal })
    assert.equal(read.ok, true)
    assert.equal(read.inbox.length, 1)
    assert.equal(read.inbox[0].blocks[0].body, '先做界面草图')
  })
})

test('工具层：直交配额按会话计数，超限拒绝', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })
    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    const state = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: state.json.approvals[0].id, decision: 'approve' },
    })
    await h.tools.get('team_send').execute({ to: 'dept-art', body: '开始吧' }, { agent, signal })
    const deptAgent = { id: h.started[0].childId, session: { header: { cwd: workspace } } }
    h.agents[deptAgent.id] = deptAgent

    // 部门 leader 配额是 4：前 4 次成功，第 5 次拒绝。
    for (let i = 0; i < 4; i += 1) {
      const ok = await h.tools
        .get('team_submit')
        .execute({ layer: 1, body: `第 ${i + 1} 包` }, { agent: deptAgent, signal })
      assert.equal(ok.ok, true, `第 ${i + 1} 次应当成功`)
    }
    const blocked = await h.tools
      .get('team_submit')
      .execute({ layer: 1, body: '第 5 包' }, { agent: deptAgent, signal })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'quota-exhausted')
  })
})

test('工具层：撤销部门走审批，批准后职位消失', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })
    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    let state = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: state.json.approvals[0].id, decision: 'approve' },
    })

    const fire = await h.tools.get('team_fire').execute({ role: 'dept-art' }, { agent, signal })
    assert.equal(fire.code, 'pending-approval')

    state = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    const pending = state.json.approvals.find((item) => item.action === 'fire')
    assert.ok(pending)

    const removed = await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: pending.id, decision: 'approve' },
    })
    assert.equal(removed.status, 200)
    assert.equal(removed.json.fired, 'dept-art')

    const status = await h.tools.get('team_status').execute({}, { agent, signal })
    assert.equal(
      status.roles.some((row) => row.id === 'dept-art'),
      false,
    )
  })
})

test('工具层：设置页读写，改完立刻影响配额', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent

    const before = await callRoute(h.routes.get('/dsh-engineering-team/api/settings'), { url: '/dsh-engineering-team/api/settings' })
    assert.equal(before.status, 200)
    assert.equal(before.json.settings.maxRunning, 3)
    assert.equal(before.json.settings.submitQuota['test-lead'], 8)

    const saved = await callRoute(h.routes.get('/dsh-engineering-team/api/settings'), {
      method: 'POST',
      body: { maxRunning: 5, submitQuota: { 'test-lead': 3 } },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.settings.maxRunning, 5)
    assert.equal(saved.json.settings.submitQuota['test-lead'], 3)
    // 没提供的字段保留默认。
    assert.equal(saved.json.settings.submitQuota.executor, 2)

    await h.tools.get('team_open').execute({}, { agent, signal })
    const detail = await callRoute(h.routes.get('/dsh-engineering-team/api/role'), {
      url: `/dsh-engineering-team/api/role?sessionId=${agent.id}&roleId=dept-test`,
    })
    assert.equal(detail.json.submitQuota, 3, '设置改动应立即反映在职位详情上')
  })
})

test('工具层：新会话接任 leader（先归档或强制），旧会话退出编制', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })

    const next = { id: `${agent.id}-next`, session: { header: { cwd: workspace } } }
    h.agents[next.id] = next

    const state = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${next.id}`,
    })
    assert.equal(state.json.active, false)
    // leader 在线且未到期：对话里不给接任入口。
    assert.equal(state.json.claimable, undefined)

    // 席位空缺也不在对话里给入口：补位走设置页。
    delete h.agents[agent.id]
    const vacant = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${next.id}`,
    })
    assert.equal(vacant.json.claimable, undefined, '未到期时对话里不给入口')
    h.agents[agent.id] = agent

    // 设置页的临时更换不受到期限制，但仍受归档门禁。
    const blocked = await callRoute(h.routes.get('/dsh-engineering-team/api/claim-leader'), {
      method: 'POST',
      body: { sessionId: next.id },
    })
    assert.equal(blocked.status, 409)
    assert.equal(blocked.json.code, 'archive-required')

    await h.tools.get('team_archive').execute({ body: '交接：任务进度与未决事项' }, { agent, signal })

    const claimed = await callRoute(h.routes.get('/dsh-engineering-team/api/claim-leader'), {
      method: 'POST',
      body: { sessionId: next.id },
    })
    assert.equal(claimed.status, 200)
    assert.equal(claimed.json.previous, agent.id)

    const oldState = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    assert.equal(oldState.json.active, false, '旧会话应当退出编制')

    const status = await h.tools.get('team_status').execute({}, { agent: next, signal })
    assert.equal(status.ok, true)
    assert.equal(status.roles.find((row) => row.id === 'leader').session, next.id)
  })
})

test('工具层：审计返回跨职位时间线，详情返回可发/可收边', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })
    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    const state = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: state.json.approvals[0].id, decision: 'approve' },
    })

    const audit = await callRoute(h.routes.get('/dsh-engineering-team/api/audit'), {
      url: `/dsh-engineering-team/api/audit?sessionId=${agent.id}&limit=20`,
    })
    assert.equal(audit.status, 200)
    assert.ok(audit.json.entries.length > 0, '审计应当有内容')
    assert.ok(audit.json.entries.every((entry) => entry.roleName && entry.at))
    // 时间线按时间倒序：最新的一条不会早于最后一条。
    const times = audit.json.entries.map((entry) => entry.at)
    assert.deepEqual(times, [...times].sort().reverse())

    const detail = await callRoute(h.routes.get('/dsh-engineering-team/api/role'), {
      url: `/dsh-engineering-team/api/role?sessionId=${agent.id}&roleId=dept-art`,
    })
    assert.equal(detail.status, 200)
    assert.ok(detail.json.edges.out.includes('leader'), '子可以发父')
    assert.ok(detail.json.edges.in.includes('leader'), '父可以发子')
    assert.ok(Array.isArray(detail.json.recent), '详情应带最近记录字段')
    const leaderDetail = await callRoute(h.routes.get('/dsh-engineering-team/api/role'), {
      url: `/dsh-engineering-team/api/role?sessionId=${agent.id}&roleId=leader`,
    })
    assert.ok(leaderDetail.json.recent.length > 0, 'leader 的最近记录应有内容')
    assert.ok(leaderDetail.json.recent.every((entry) => entry.at && entry.kind))
  })
})

test('工具层：自动轮换在空闲时换掉达到阈值的下属，leader 不动', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })

    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    const state = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: state.json.approvals[0].id, decision: 'approve' },
    })

    await h.tools.get('team_send').execute({ to: 'dept-art', body: '开始' }, { agent, signal })
    const deptId = h.started[0].childId
    const dept = { id: deptId, session: { header: { cwd: workspace } } }
    h.agents[deptId] = dept

    await h.tools.get('team_archive').execute({ body: '交接：做完的与没做完的' }, { agent: dept, signal })

    await callRoute(h.routes.get('/dsh-engineering-team/api/settings'), {
      method: 'POST',
      body: { rotation: { auto: true, deptTurns: 1 } },
    })

    // 一次完整的回合：running → idle，空闲时触发自动轮换。
    await h.emit('agent/status', { agent: dept, status: 'running' })
    await h.emit('agent/status', { agent: dept, status: 'idle' })

    assert.equal(h.started.length, 2, '应当为这个职位新建会话')
    const rotated = h.started[1].childId
    assert.notEqual(rotated, deptId)

    const detail = await callRoute(h.routes.get('/dsh-engineering-team/api/role'), {
      url: `/dsh-engineering-team/api/role?sessionId=${agent.id}&roleId=dept-art`,
    })
    assert.equal(detail.json.role.session, rotated, '职位应当已重绑到新会话')
    assert.equal(detail.json.role.id, 'dept-art')

    // leader 不会被自动轮换。
    const leader = await callRoute(h.routes.get('/dsh-engineering-team/api/role'), {
      url: `/dsh-engineering-team/api/role?sessionId=${agent.id}&roleId=leader`,
    })
    assert.equal(leader.json.role.session, agent.id)
  })
})

test('工具层：任务创建会唤醒负责人，状态权限与依赖都被挡住', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })
    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    const state = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: state.json.approvals[0].id, decision: 'approve' },
    })

    const created = await h.tools
      .get('team_task_create')
      .execute({ title: '出 3 张色调草图', assignee: 'dept-art' }, { agent, signal })
    assert.equal(created.ok, true)
    assert.equal(created.task.id, 't-1')
    assert.equal(created.delivery.started, true, '创建任务应当唤醒负责人')

    const dept = { id: h.started[0].childId, session: { header: { cwd: workspace } } }
    h.agents[dept.id] = dept

    const doing = await h.tools
      .get('team_task_update')
      .execute({ id: 't-1', status: 'doing' }, { agent: dept, signal })
    assert.equal(doing.ok, true)

    // 负责人不能自己宣布完成。
    const denied = await h.tools
      .get('team_task_update')
      .execute({ id: 't-1', status: 'done' }, { agent: dept, signal })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'forbidden')

    const done = await h.tools
      .get('team_task_update')
      .execute({ id: 't-1', status: 'done', note: '验收通过' }, { agent, signal })
    assert.equal(done.ok, true)

    // 依赖未完成时不能开始。
    const t3 = await h.tools
      .get('team_task_create')
      .execute({ title: '上色', assignee: 'dept-art' }, { agent, signal })
    const t4 = await h.tools
      .get('team_task_create')
      .execute({ title: '导出', assignee: 'dept-art', deps: [t3.task.id] }, { agent, signal })
    assert.equal(t4.ok, true)

    const blocked = await h.tools
      .get('team_task_update')
      .execute({ id: t4.task.id, status: 'doing' }, { agent: dept, signal })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'bad-request')

    const list = await h.tools.get('team_task_list').execute({ assignee: 'dept-art' }, { agent, signal })
    assert.equal(list.tasks.length, 3)

    const detail = await callRoute(h.routes.get('/dsh-engineering-team/api/role'), {
      url: `/dsh-engineering-team/api/role?sessionId=${agent.id}&roleId=dept-art`,
    })
    assert.equal(detail.json.tasks.length, 3)
  })
})

test('工具层：开分支建 worktree 并把负责人 cwd 切过去', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })
    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    const st = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: st.json.approvals[0].id, decision: 'approve' },
    })

    await h.tools
      .get('team_task_create')
      .execute({ title: '草图', assignee: 'dept-art' }, { agent, signal })
    const dept = { id: h.started[0].childId, session: { header: { cwd: workspace } } }
    h.agents[dept.id] = dept

    const started = await h.tools.get('team_task_start').execute({ id: 't-1' }, { agent: dept, signal })
    assert.equal(started.ok, true)
    assert.equal(started.branch, 'feat/t-1')
    assert.ok(started.worktree.endsWith('feat-t-1'))
    assert.equal(started.cwdMoved, true)
    assert.equal(started.task.status, 'doing')
    assert.equal(started.task.branch, 'feat/t-1')

    const moved = h.ctx.workingDirectory.moved
    assert.equal(moved.length, 1)
    assert.equal(moved[0].id, dept.id)

    // 再调一次不会重复建分支。
    const again = await h.tools.get('team_task_start').execute({ id: 't-1' }, { agent: dept, signal })
    assert.equal(again.reused, true)
  })
})
test('工具层：待验收任务只能由 leader 会话验收或退回', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })
    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    const st = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: st.json.approvals[0].id, decision: 'approve' },
    })

    await h.tools
      .get('team_task_create')
      .execute({ title: '草图', assignee: 'dept-art' }, { agent, signal })
    const dept = { id: h.started[0].childId, session: { header: { cwd: workspace } } }
    h.agents[dept.id] = dept

    // 闸门：打开后没有分支不能进待验收。
    await callRoute(h.routes.get('/dsh-engineering-team/api/settings'), {
      method: 'POST',
      body: { git: { requireBranchForReview: true } },
    })
    const gated = await h.tools
      .get('team_task_update')
      .execute({ id: 't-1', status: 'review' }, { agent: dept, signal })
    assert.equal(gated.ok, false)
    assert.equal(gated.code, 'bad-request')
    await callRoute(h.routes.get('/dsh-engineering-team/api/settings'), {
      method: 'POST',
      body: { git: { requireBranchForReview: false } },
    })

    await h.tools
      .get('team_task_update')
      .execute({ id: 't-1', status: 'review' }, { agent: dept, signal })

    // 非 leader 会话不能验收。
    const denied = await callRoute(h.routes.get('/dsh-engineering-team/api/task-verdict'), {
      method: 'POST',
      body: { sessionId: dept.id, id: 't-1', decision: 'done' },
    })
    assert.equal(denied.status, 403)

    const done = await callRoute(h.routes.get('/dsh-engineering-team/api/task-verdict'), {
      method: 'POST',
      body: { sessionId: agent.id, id: 't-1', decision: 'done', note: '通过' },
    })
    assert.equal(done.status, 200)
    assert.equal(done.json.task.status, 'done')
    assert.equal(done.json.task.history.at(-1).by, 'user')
  })
})

test('工具层：广播给多个下属，各写自己的边并各自唤醒', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })
    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    const st = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: st.json.approvals[0].id, decision: 'approve' },
    })

    const sent = await h.tools
      .get('team_broadcast')
      .execute({ body: '本周统一先做核心循环', to: ['dept-art', 'dept-test'] }, { agent, signal })
    assert.equal(sent.ok, true)
    assert.equal(sent.count, 2)
    assert.deepEqual(
      sent.results.map((row) => row.to),
      ['dept-art', 'dept-test'],
    )
    assert.equal(h.started.length, 2, '两个目标各自被唤醒')

    // 每个目标读到的是自己那份边，内容相同但不是共享文件。
    const artId = h.started[0].childId
    const art = { id: artId, session: { header: { cwd: workspace } } }
    h.agents[artId] = art
    const inbox = await h.tools.get('team_read').execute({}, { agent: art, signal })
    assert.equal(inbox.inbox.length, 1)
    assert.equal(inbox.inbox[0].blocks[0].body, '本周统一先做核心循环')

    // 不合规的目标会被过滤掉（部门 leader 不能直接发给兄弟部门）。
    const narrowed = await h.tools
      .get('team_broadcast')
      .execute({ body: 'hi', to: ['dept-exec'] }, { agent: art, signal })
    assert.equal(narrowed.ok, false)
    assert.equal(narrowed.code, 'edge-denied')
  })
})

test('工具层：项目约定写入后进入新上岗职位的提示，非 leader 不能改', async () => {
  await withWorkspace(async (workspace) => {
    const h = makeHarness()
    const agent = leaderAgent(workspace)
    h.agents[agent.id] = agent
    await h.tools.get('team_open').execute({}, { agent, signal })
    await h.tools
      .get('team_hire')
      .execute({ id: 'dept-art', name: '美术部', kind: 'dept-lead' }, { agent, signal })
    const st = await callRoute(h.routes.get('/dsh-engineering-team/api/state'), {
      url: `/dsh-engineering-team/api/state?sessionId=${agent.id}`,
    })
    await callRoute(h.routes.get('/dsh-engineering-team/api/approve'), {
      method: 'POST',
      body: { sessionId: agent.id, approvalId: st.json.approvals[0].id, decision: 'approve' },
    })

    const draft = await h.tools
      .get('team_conventions')
      .execute({ body: '统一 2 空格缩进；提交信息用中文。' }, { agent, signal })
    assert.equal(draft.ok, true)
    assert.ok(draft.pending?.id, '写入应变成待确认草稿')

    // 确认前不生效：读接口里 conventions 仍是空。
    const before = await callRoute(h.routes.get('/dsh-engineering-team/api/rules'), {
      url: `/dsh-engineering-team/api/rules?sessionId=${agent.id}`,
    })
    assert.equal(before.json.conventions, '')
    assert.equal(before.json.pending.length, 1)

    const approved = await callRoute(h.routes.get('/dsh-engineering-team/api/rules-verdict'), {
      method: 'POST',
      body: { sessionId: agent.id, id: draft.pending.id, decision: 'approve' },
    })
    assert.equal(approved.json.ok, true)

    const applied = await callRoute(h.routes.get('/dsh-engineering-team/api/rules'), {
      url: `/dsh-engineering-team/api/rules?sessionId=${agent.id}`,
    })
    assert.ok(applied.json.conventions.includes('统一 2 空格缩进'))

    await h.tools.get('team_send').execute({ to: 'dept-art', body: '开始' }, { agent, signal })
    const prompt = h.started[0].request.prompt[0].text
    assert.ok(prompt.includes('统一 2 空格缩进'), '约定应进入上岗提示')
    assert.ok(prompt.includes('项目约定（全公司）'), '应带小节标题')

    const dept = { id: h.started[0].childId, session: { header: { cwd: workspace } } }
    h.agents[dept.id] = dept
    const denied = await h.tools.get('team_conventions').execute({ body: 'x' }, { agent: dept, signal })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'forbidden')

    const read = await h.tools.get('team_conventions').execute({}, { agent: dept, signal })
    assert.equal(read.conventions.includes('统一 2 空格缩进'), true)
  })
})
