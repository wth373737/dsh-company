// @ts-check
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  CompanyStore,
  canSend,
  defaultRoster,
  onCompanyChange,
  parseEdge,
  sha256,
  verifyEdgeChain,
} from '../lib/core/store.js'

/** 每个用例一个临时工作区，跑完即删。 */
async function withStore(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-engineering-team-'))
  try {
    return await fn(new CompanyStore(dir), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('工作区与元数据目录分离：dir 是 .engineering-team，workspace 是工程根', async () => {
  await withStore(async (store, dir) => {
    assert.equal(store.dir, path.join(dir, '.engineering-team'))
    assert.equal(store.workspace, dir)
    // git 操作必须拿 workspace，不能拿 dir——这正是 e2e 暴露的 bug。
    assert.notEqual(store.workspace, store.dir)
  })
})

test('默认编制是最小合法形态：leader + 执行部 + 测试部，执行者为 0', async () => {
  await withStore(async (store) => {
    const roster = await store.init()
    assert.deepEqual(
      roster.roles.map((r) => r.id),
      ['leader', 'dept-exec', 'dept-test'],
    )
    assert.equal(roster.roles.filter((r) => r.layer === 3).length, 0)
    assert.equal(roster.roles.find((r) => r.id === 'dept-test').kind, 'test-lead')
  })
})

test('重复 init 不会覆盖已有编制', async () => {
  await withStore(async (store) => {
    await store.init()
    const roster = await store.readRoster()
    roster.roles.push({ id: 'x', name: 'X', layer: 3, parent: 'dept-exec', kind: 'executor' })
    await store.writeRoster(roster)
    await assert.rejects(() => store.init(), /already exists/)
    const after = await store.readRoster()
    assert.equal(after.roles.length, 4)
  })
})

test('边文档：序号递增、哈希链成立', async () => {
  await withStore(async (store) => {
    await store.init()
    const a = await store.appendEdge('dept-exec', 'dept-test', '第一条：战斗逻辑准备进入测试')
    const b = await store.appendEdge('dept-exec', 'dept-test', '第二条：用例清单见附件')
    assert.equal(a.seq, 1)
    assert.equal(a.prev, 'GENESIS')
    assert.equal(b.seq, 2)
    assert.equal(b.prev, a.sha256)
    assert.equal(b.sha256, sha256('第二条：用例清单见附件'))

    const verdict = await store.verifyEdge('dept-exec', 'dept-test')
    assert.equal(verdict.ok, true)
    assert.equal(verdict.blocks, 2)
  })
})

test('边文档被改动过，链校验会在第一处断裂报错', async () => {
  await withStore(async (store, dir) => {
    await store.init()
    await store.appendEdge('dept-exec', 'dept-test', '原始正文')
    const file = path.join(dir, '.engineering-team', 'edges', 'dept-exec__to__dept-test.md')
    const raw = await readFile(file, 'utf8')
    const tampered = raw.replace('原始正文', '被改过的正文')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(file, tampered, 'utf8')

    const verdict = await store.verifyEdge('dept-exec', 'dept-test')
    assert.equal(verdict.ok, false)
    assert.match(String(verdict.reason), /哈希不符/)
  })
})

test('边文档：正文里出现块尾标记会被拒绝', async () => {
  await withStore(async (store) => {
    await store.init()
    await assert.rejects(
      () => store.appendEdge('dept-exec', 'dept-test', '正文 <!--@end--> 想伪造结尾'),
      /block terminator/,
    )
  })
})

test('边文档：since 游标只返回新块', async () => {
  await withStore(async (store) => {
    await store.init()
    await store.appendEdge('leader', 'dept-exec', '一')
    await store.appendEdge('leader', 'dept-exec', '二')
    await store.appendEdge('leader', 'dept-exec', '三')
    const { blocks, lastSeq } = await store.readEdge('leader', 'dept-exec', 1)
    assert.deepEqual(
      blocks.map((b) => b.body),
      ['二', '三'],
    )
    assert.equal(lastSeq, 3)
  })
})

test('边方向：父子双向允许，部门->测试单向允许，其余拒绝', async () => {
  const roster = defaultRoster()
  assert.equal(canSend(roster, 'leader', 'dept-exec'), true)
  assert.equal(canSend(roster, 'dept-exec', 'leader'), true)
  assert.equal(canSend(roster, 'dept-exec', 'dept-test'), true)
  assert.equal(canSend(roster, 'dept-test', 'dept-exec'), false)
  assert.equal(canSend(roster, 'leader', 'dept-test'), true)
  assert.equal(canSend(roster, 'leader', 'leader'), false)
})

test('执行者只与自己的部门 leader 相连', async () => {
  const roster = defaultRoster()
  roster.roles.push(
    { id: 'exec-a1', name: '执行者 A1', layer: 3, parent: 'dept-exec', kind: 'executor' },
  )
  assert.equal(canSend(roster, 'dept-exec', 'exec-a1'), true)
  assert.equal(canSend(roster, 'exec-a1', 'dept-exec'), true)
  assert.equal(canSend(roster, 'exec-a1', 'dept-test'), false)
  assert.equal(canSend(roster, 'exec-a1', 'leader'), false)
})

test('一个职位同一时间只能有一个在职会话', async () => {
  await withStore(async (store) => {
    await store.init()
    await store.bindSession('dept-exec', 'session-1')
    await store.bindSession('dept-exec', 'session-1') // 幂等
    await assert.rejects(() => store.bindSession('dept-exec', 'session-2'), /rotate instead/)
    await store.bindSession('dept-exec', null)
    await store.bindSession('dept-exec', 'session-2')
    const { role } = await store.role('dept-exec')
    assert.equal(role.session, 'session-2')
  })
})

test('日志只追加，seq 连续，可按内容检查归档块', async () => {
  await withStore(async (store) => {
    await store.init()
    const first = await store.appendLog('dept-exec', 'archive', '本次任务：战斗数值表')
    const second = await store.appendLog('dept-exec', 'note', '未决问题：暴击上限')
    assert.equal(first.seq, 1)
    assert.equal(second.seq, 2)
    assert.equal(await store.logContains('dept-exec', '未决问题'), true)
    assert.equal(await store.logContains('dept-exec', '不存在的句子'), false)
    const tail = await store.readLogTail('dept-exec', 200)
    assert.match(tail, /本次任务/)
  })
})

test('layer 包：一次写死，清单记哈希，读回一致', async () => {
  await withStore(async (store) => {
    await store.init()
    const body = '第 2 层交接：战斗逻辑的关键决策与完整输入输出。'
    const sub = await store.submitLayer(2, body, { from: 'dept-exec', note: '阶段交接' })
    assert.equal(sub.layer, 2)
    assert.equal(sub.sha256, sha256(body))

    const read = await store.readLayer(2, sub.id)
    assert.equal(read.body, body)
    assert.equal(read.sha256, sub.sha256)

    const manifest = await store.listLayers(2)
    assert.equal(manifest.length, 1)
    assert.equal(manifest[0].id, sub.id)
  })
})

test('layer 包：同一 id 不能二次创建（独占创建）', async () => {
  await withStore(async (store, dir) => {
    await store.init()
    const sub = await store.submitLayer(1, '第一版', { from: 'leader' })
    const file = path.join(dir, '.engineering-team', 'layers', 'L1', `${sub.id}.md`)
    const { open } = await import('node:fs/promises')
    await assert.rejects(() => open(file, 'wx'), /EEXIST/)
  })
})

test('入箱索引只列出允许给自己发信的角色，未读游标可推进', async () => {
  await withStore(async (store) => {
    await store.init()
    const roster = await store.readRoster()
    await store.appendEdge('leader', 'dept-exec', '立项')
    await store.appendEdge('dept-exec', 'dept-test', '提测')

    const inbox = await store.listInbox('dept-exec', roster)
    assert.deepEqual(inbox.map((row) => row.from), ['leader'])
    assert.equal(inbox[0].lastSeq, 1)

    const testInbox = await store.listInbox('dept-test', roster)
    assert.deepEqual(testInbox.map((row) => row.from).sort(), ['dept-exec', 'leader'])

    await store.markRead('dept-test', 'dept-exec', 1)
    const cursors = await store.readCursors('dept-test')
    assert.equal(cursors['dept-exec'], 1)
  })
})

test('parseEdge / verifyEdgeChain 对空链与合法链都给出一致结论', () => {
  assert.deepEqual(parseEdge(''), [])
  assert.equal(verifyEdgeChain([]).ok, true)
})

test('日志门禁：只有带精确 ref 的归档记录才算数', async () => {
  await withStore(async (store) => {
    await store.init()
    await store.appendLog('dept-exec', 'note', '随手提到 session-1，但这不是归档')
    assert.equal(await store.hasLogRef('dept-exec', 'archive', 'session-1'), false)

    await store.appendLog('dept-exec', 'archive', '本次任务与未决问题', { ref: 'session-1' })
    assert.equal(await store.hasLogRef('dept-exec', 'archive', 'session-1'), true)
    assert.equal(await store.hasLogRef('dept-exec', 'archive', 'session-2'), false)
    assert.equal(await store.hasLogRef('dept-exec', 'note', 'session-1'), false)
  })
})

test('轮换是原子的：旧会话对不上就拒绝，对得上才换绑', async () => {
  await withStore(async (store) => {
    await store.init()
    await store.bindSession('dept-exec', 'session-1')
    await assert.rejects(
      () => store.rotateSession('dept-exec', 'session-x', 'session-2'),
      /not session-x/,
    )
    const role = await store.rotateSession('dept-exec', 'session-1', 'session-2')
    assert.equal(role.session, 'session-2')
    const { role: after } = await store.role('dept-exec')
    assert.equal(after.session, 'session-2')
  })
})

test('审批账：待批先登记，批准前职位不出现', async () => {
  await withStore(async (store) => {
    await store.init()
    const approval = await store.createApproval({
      kind: 'dept',
      requestedBy: 'leader',
      payload: { id: 'dept-art', name: '美术部', kind: 'dept-lead', layer: 2, parent: 'leader' },
    })
    assert.equal(approval.status, 'pending')
    assert.equal(approval.kind, 'dept')

    const roster = await store.readRoster()
    assert.equal(
      roster.roles.some((role) => role.id === 'dept-art'),
      false,
    )

    const pending = await store.listApprovals('pending')
    assert.equal(pending.length, 1)

    await store.decideApproval(approval.id, { status: 'approved', decidedBy: 'user' })
    assert.equal((await store.listApprovals('pending')).length, 0)
    const decided = await store.listApprovals('approved')
    assert.equal(decided[0].decidedBy, 'user')
  })
})

test('审批账：同一条不能重复裁决，未知 id 报错', async () => {
  await withStore(async (store) => {
    await store.init()
    const approval = await store.createApproval({
      kind: 'executor',
      requestedBy: 'dept-exec',
      payload: { id: 'exec-a1', name: '执行者 A1', kind: 'executor', layer: 3, parent: 'dept-exec' },
    })
    await store.decideApproval(approval.id, { status: 'rejected', decidedBy: 'leader' })
    await assert.rejects(
      () => store.decideApproval(approval.id, { status: 'approved', decidedBy: 'leader' }),
      /already rejected/,
    )
    await assert.rejects(
      () => store.decideApproval('nope', { status: 'approved', decidedBy: 'leader' }),
      /unknown approval/,
    )
  })
})

test('日志计数：按 kind+ref 精确统计直交配额', async () => {
  await withStore(async (store) => {
    await store.init()
    await store.appendLog('dept-exec', 'submit', '一', { ref: 'session-1' })
    await store.appendLog('dept-exec', 'submit', '二', { ref: 'session-1' })
    await store.appendLog('dept-exec', 'submit', '三', { ref: 'session-2' })
    await store.appendLog('dept-exec', 'note', '不是提交', { ref: 'session-1' })

    assert.equal(await store.countLogRef('dept-exec', 'submit', 'session-1'), 2)
    assert.equal(await store.countLogRef('dept-exec', 'submit', 'session-2'), 1)
    assert.equal(await store.countLogRef('dept-exec', 'submit', 'session-3'), 0)
  })
})

test('变更监听：写操作会通知，读操作不会', async () => {
  await withStore(async (store) => {
    await store.init()
    let count = 0
    onCompanyChange(() => {
      count += 1
    })
    try {
      await store.appendLog('dept-exec', 'note', '一')
      assert.equal(count, 1)

      await store.appendEdge('leader', 'dept-exec', '二')
      assert.equal(count, 2)

      await store.writeManual('dept-exec', '# 手册')
      assert.equal(count, 3)

      await store.readLogTail('dept-exec')
      await store.readRoster()
      assert.equal(count, 3)
    } finally {
      onCompanyChange(() => {})
    }
  })
})

test('日志条目：结构化解析 kind/ref 与多行正文', async () => {
  await withStore(async (store) => {
    await store.init()
    await store.appendLog('dept-exec', 'archive', '任务进度：一', { ref: 'session-1' })
    await store.appendLog('dept-exec', 'note', '第二行\n第三行')

    const entries = await store.readLogEntries('dept-exec')
    assert.equal(entries.length, 2)
    assert.equal(entries[0].kind, 'archive')
    assert.equal(entries[0].ref, 'session-1')
    assert.equal(entries[0].body, '任务进度：一')
    assert.equal(entries[1].kind, 'note')
    assert.equal(entries[1].ref, null)
    assert.equal(entries[1].body, '第二行\n第三行')
  })
})

test('边文档上限：单条 64 KiB，单个文件 1 MiB', async () => {
  await withStore(async (store) => {
    await store.init()

    // 单条超限：直接拒绝，并指向 layer 包。
    await assert.rejects(() => store.appendEdge('leader', 'dept-exec', 'x'.repeat(70 * 1024)), /64 KiB/)

    // 累积超限：文件到 1 MiB 后不再追加。
    const chunk = 'y'.repeat(60 * 1024)
    let rejected = false
    for (let i = 0; i < 25; i += 1) {
      try {
        await store.appendEdge('leader', 'dept-exec', chunk)
      } catch (error) {
        rejected = true
        assert.match(String(error), /1 MiB/)
        break
      }
    }
    assert.equal(rejected, true, '累计到 1 MiB 后应当拒绝')
  })
})
