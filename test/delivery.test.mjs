// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import { deliver, deliverWithCap, noticeFor, parseModelRoute, seatRole } from '../lib/core/delivery.js'

/** 假 ctx：只实现 delivery 真正用到的两个入口。 */
function fakeCtx({ agents = {} } = {}) {
  const sent = []
  const started = []
  return {
    sent,
    started,
    agents: { get: (id) => agents[id] },
    subagents: {
      async sendMessage(sender, target, content, options) {
        sent.push({ sender, target, content, options })
      },
      async startActivation(spec) {
        started.push(spec)
        return { childId: spec.childId, result: Promise.resolve({}) }
      },
    },
  }
}

function fakeStore({ manual = '', logTail = '' } = {}) {
  const calls = []
  const queued = []
  return {
    dir: 'X:/ws/.engineering-team',
    calls,
    queued,
    async readManual() {
      return manual
    },
    async readLogTail() {
      return logTail
    },
    async readConventions() {
      return '统一 2 空格缩进'
    },
    async readRoleRules() {
      return ''
    },
    async bindSession(role, session) {
      calls.push(['bind', role, session])
    },
    async appendLog(role, kind, body, meta) {
      calls.push(['log', role, kind, meta?.ref])
    },
    async enqueueDelivery(entry) {
      const item = { id: `q${queued.length + 1}`, ...entry }
      queued.push(item)
      return item
    },
    async readQueue() {
      return { version: 1, items: [...queued] }
    },
    async dropDeliveries(ids) {
      const drop = new Set(ids)
      const keep = queued.filter((item) => !drop.has(item.id))
      queued.length = 0
      queued.push(...keep)
    },
  }
}

const roster = {
  roles: [
    { id: 'leader', name: '总指挥', layer: 1, parent: null, session: 'session-leader' },
    { id: 'dept-exec', name: '执行部', layer: 2, parent: 'leader' },
    { id: 'dept-test', name: '测试部', layer: 2, parent: 'leader' },
    { id: 'exec-a1', name: '执行者 A1', layer: 3, parent: 'dept-exec' },
  ],
}

const signal = new AbortController().signal

test('通知正文：边消息只给指针，layer 包给层号与哈希前缀', () => {
  const from = { id: 'dept-exec', name: '执行部' }
  const to = { id: 'dept-test', name: '测试部' }
  const edge = noticeFor(from, to)
  assert.match(edge, /dept-exec__to__dept-test\.md/)
  assert.match(edge, /team_read/)

  const layer = noticeFor(from, to, {
    kind: 'layer',
    layer: 2,
    id: 'L2-20261205-abcd',
    sha256: 'abcdef0123456789abcdef',
  })
  assert.match(layer, /第 2 层包/)
  assert.match(layer, /abcdef012345/)
  assert.match(layer, /勿转述/)
})

test('静默职位在派活时被唤醒，首条任务就是这条通知', async () => {
  const leaderAgent = { id: 'session-leader' }
  const ctx = fakeCtx({ agents: { 'session-leader': leaderAgent } })
  const store = fakeStore()
  const from = roster.roles[0]
  const to = { ...roster.roles[1], session: null }

  const result = await deliver(ctx, roster, from, to, leaderAgent, store, signal)

  assert.equal(result.delivered, true)
  assert.equal(result.started, true)
  assert.equal(ctx.started.length, 1)
  const spec = ctx.started[0]
  assert.equal(spec.request.parent, leaderAgent)
  const prompt = spec.request.prompt[0].text
  assert.match(prompt, /这是你收到的第一件事/)
  assert.match(prompt, /dept-exec__to__dept-test|leader__to__dept-exec/)
  assert.ok(store.calls.some((call) => call[0] === 'bind' && call[1] === 'dept-exec'))
  assert.ok(store.calls.some((call) => call[0] === 'log' && call[2] === 'wake'))
})

test('已有的下属会话：调用者本人投递（父→子）', async () => {
  const leaderAgent = { id: 'session-leader' }
  const childAgent = { id: 'session-exec' }
  const ctx = fakeCtx({ agents: { 'session-leader': leaderAgent, 'session-exec': childAgent } })
  const store = fakeStore()
  const from = roster.roles[0]
  const to = { ...roster.roles[1], session: 'session-exec' }

  const result = await deliver(ctx, roster, from, to, leaderAgent, store, signal)

  assert.equal(result.delivered, true)
  assert.equal(result.via, 'leader')
  assert.equal(ctx.sent.length, 1)
  assert.equal(ctx.sent[0].sender, leaderAgent)
  assert.equal(ctx.sent[0].target, 'session-exec')
})

test('兄弟边（部门→测试部门）：借目标的上级做载体', async () => {
  const leaderAgent = { id: 'session-leader' }
  const testAgent = { id: 'session-test' }
  const ctx = fakeCtx({ agents: { 'session-leader': leaderAgent, 'session-test': testAgent } })
  const store = fakeStore()
  const from = { ...roster.roles[1], session: 'session-exec' }
  const to = { ...roster.roles[2], session: 'session-test' }

  const result = await deliver(ctx, roster, from, to, from, store, signal)

  assert.equal(result.delivered, true)
  assert.equal(result.via, 'leader')
  // 载体是 leader，而不是发送者自己。
  assert.equal(ctx.sent[0].sender, leaderAgent)
  assert.equal(ctx.sent[0].target, 'session-test')
})

test('子→父：自己发自己', async () => {
  const leaderAgent = { id: 'session-leader' }
  const execAgent = { id: 'session-exec' }
  const ctx = fakeCtx({ agents: { 'session-leader': leaderAgent, 'session-exec': execAgent } })
  const store = fakeStore()
  const from = { ...roster.roles[1], session: 'session-exec' }
  const to = { ...roster.roles[0], session: 'session-leader' }

  const result = await deliver(ctx, roster, from, to, execAgent, store, signal)

  assert.equal(result.delivered, true)
  assert.equal(ctx.sent[0].sender, execAgent)
  assert.equal(ctx.sent[0].target, 'session-leader')
})

test('载体不在线：不假装送达，落文档等下次唤醒', async () => {
  const execAgent = { id: 'session-exec' }
  // 只有执行者在线，部门 leader（它的上级）不在。
  const ctx = fakeCtx({ agents: { 'session-exec': execAgent } })
  const store = fakeStore()
  const from = { ...roster.roles[0], session: 'session-leader' }
  const to = { ...roster.roles[3], session: 'session-exec' }

  const result = await deliver(ctx, roster, from, to, from, store, signal)

  assert.equal(result.delivered, false)
  assert.match(String(result.reason), /上级不在线/)
  assert.equal(ctx.sent.length, 0)
})

test('seatRole 拒绝重复绑定', async () => {
  const ctx = fakeCtx()
  const store = fakeStore()
  const result = await seatRole(
    ctx,
    store,
    roster,
    { ...roster.roles[1], session: 'already' },
    { id: 'session-leader' },
    signal,
    'task',
  )
  assert.equal(result.ok, false)
  assert.equal(result.code, 'already-seated')
  assert.equal(ctx.started.length, 0)
})

test('模型钉住必须是 provider/model', () => {
  assert.deepEqual(parseModelRoute('deepseek-account/deepseek-flash'), {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
  })
  assert.equal(parseModelRoute('flash'), undefined)
  assert.equal(parseModelRoute('/x'), undefined)
  assert.equal(parseModelRoute('x/'), undefined)
  assert.equal(parseModelRoute(undefined), undefined)
  assert.equal(parseModelRoute(''), undefined)
})

test('seatRole 把钉住的模型传给 startActivation', async () => {
  const ctx = fakeCtx({ agents: { 'session-leader': { id: 'session-leader' } } })
  const store = fakeStore()
  const role = { ...roster.roles[1], session: null, model: 'deepseek-account/deepseek-flash' }
  const result = await seatRole(ctx, store, roster, role, { id: 'session-leader' }, signal, 'task')

  assert.equal(result.ok, true)
  assert.deepEqual(ctx.started[0].request.agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
  })
})

test('模型钉住格式不对时拒绝创建，且不启动会话', async () => {
  const ctx = fakeCtx({ agents: { 'session-leader': { id: 'session-leader' } } })
  const store = fakeStore()
  const role = { ...roster.roles[1], session: null, model: 'broken' }
  const result = await seatRole(ctx, store, roster, role, { id: 'session-leader' }, signal, 'task')

  assert.equal(result.ok, false)
  assert.equal(result.code, 'bad-model-pin')
  assert.equal(ctx.started.length, 0)
})

test('权限钉住走命令通道，失败会回报 warning', async () => {
  const ctx = fakeCtx()
  ctx.agents.get = () => ({ id: 'child' })
  const executed = []
  ctx.commands = {
    async execute(agent, line) {
      executed.push(line)
      return { kind: 'success' }
    },
  }
  const store = fakeStore()
  const role = { ...roster.roles[1], session: null, permission: 'read-only' }
  const result = await seatRole(ctx, store, roster, role, { id: 'session-leader' }, signal, 'task')

  assert.equal(result.ok, true)
  assert.equal(result.warning, undefined)
  assert.deepEqual(executed, ['/permission read-only'])
})

test('并发上限：容量满时给静默职位排队，而不是唤醒', async () => {
  const agents = {
    a: { id: 'a', status: 'running' },
    b: { id: 'b', status: 'running' },
    c: { id: 'c', status: 'running' },
  }
  const ctx = fakeCtx({ agents })
  const store = fakeStore()
  const wide = {
    roles: [
      { id: 'leader', name: '总指挥', layer: 1, parent: null, session: 'a' },
      { id: 'dept-exec', name: '执行部', layer: 2, parent: 'leader', session: 'b' },
      { id: 'dept-test', name: '测试部', layer: 2, parent: 'leader', session: 'c' },
      { id: 'dept-art', name: '美术部', layer: 2, parent: 'leader', session: null },
    ],
  }
  const from = wide.roles[0]
  const to = wide.roles[3]

  const result = await deliverWithCap(ctx, wide, from, to, from, store, signal, undefined, 3)

  assert.equal(result.delivered, false)
  assert.equal(result.queued, true)
  assert.equal(store.queued.length, 1)
  assert.equal(store.queued[0].to, 'dept-art')
  assert.equal(ctx.started.length, 0)
  assert.equal(ctx.sent.length, 0)
})

test('并发上限：目标本来就在跑，不占新位、照常投递', async () => {
  const agents = {
    a: { id: 'a', status: 'running' },
    b: { id: 'b', status: 'running' },
    c: { id: 'c', status: 'running' },
  }
  const ctx = fakeCtx({ agents })
  const store = fakeStore()
  const wide = {
    roles: [
      { id: 'leader', name: '总指挥', layer: 1, parent: null, session: 'a' },
      { id: 'dept-exec', name: '执行部', layer: 2, parent: 'leader', session: 'b' },
      { id: 'dept-test', name: '测试部', layer: 2, parent: 'leader', session: 'c' },
    ],
  }
  const from = wide.roles[0]
  const to = wide.roles[2]

  const result = await deliverWithCap(ctx, wide, from, to, from, store, signal, undefined, 3)

  assert.equal(result.delivered, true)
  assert.equal(store.queued.length, 0)
  assert.equal(ctx.sent.length, 1)
})

test('并发上限：还有空位时正常投递', async () => {
  const agents = { a: { id: 'a', status: 'running' } }
  const ctx = fakeCtx({ agents })
  const store = fakeStore()
  const wide = {
    roles: [
      { id: 'leader', name: '总指挥', layer: 1, parent: null, session: 'a' },
      { id: 'dept-exec', name: '执行部', layer: 2, parent: 'leader', session: 'b' },
    ],
  }
  const from = wide.roles[0]
  const to = wide.roles[1]

  const result = await deliverWithCap(ctx, wide, from, to, from, store, signal, undefined, 3)

  assert.equal(result.delivered, true)
  assert.equal(store.queued.length, 0)
})
