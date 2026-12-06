// @ts-check
/**
 * 编制系统的存储内核。
 *
 * 这一层不依赖 DSH：只碰文件系统。插件半区（lib/index.js）把 DSH 的会话、
 * 投递与工具面接在这上面。这样"只追加 / 一次写死 / 哈希链"可以在没有
 * Harness 的情况下被测试证明。
 *
 * 目录布局见 DESIGN.md 第 4 节。
 */

import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, open, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

const ROLE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const BLOCK_END = '<!--@end-->'
const EDGE_HEADER =
  /^<!--@edge seq=(\d+) from=(\S+) to=(\S+) at=(\S+) sha256=([0-9a-f]{64}) prev=([0-9a-f]{64}|GENESIS)-->$/
const LOG_HEADER = /^<!--@log seq=(\d+) kind=(\S+) at=(\S+)(?: ref=(\S+))?-->$/

/** 编制目录发生写入时通知一次；由插件半区接到 SSE。 */
let changeListener = () => {}

/** @param {() => void} listener */
export function onCompanyChange(listener) {
  changeListener = typeof listener === 'function' ? listener : () => {}
}

function notifyChange() {
  try {
    changeListener()
  } catch {
    // 通知失败绝不能影响写入本身。
  }
}

/** @param {string} text */
export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 校验并返回角色 id；越界即抛。 @param {string} id */
export function requireRoleId(id) {
  if (typeof id !== 'string' || !ROLE_ID.test(id) || id.length > 64) {
    throw new TypeError(`invalid role id: ${JSON.stringify(id)}`)
  }
  return id
}

/** 把正文按块头/块尾切成块。正文里的块尾标记会被拒绝，保证可解析。 */
/** @param {string} body */
function assertBody(body) {
  if (typeof body !== 'string' || body.length === 0) throw new TypeError('body must be a non-empty string')
  if (body.includes(BLOCK_END)) throw new TypeError(`body must not contain the block terminator ${BLOCK_END}`)
  return body
}

/**
 * 解析边文档。返回按 seq 升序的块，以及链是否完整。
 * @param {string} raw
 */
export function parseEdge(raw) {
  const lines = raw.split('\n')
  /** @type {{seq:number,from:string,to:string,at:string,sha256:string,prev:string,body:string}[]} */
  const blocks = []
  let i = 0
  while (i < lines.length) {
    const head = EDGE_HEADER.exec(lines[i] ?? '')
    if (head === null) {
      i += 1
      continue
    }
    const body = []
    i += 1
    let closed = false
    while (i < lines.length) {
      const line = lines[i]
      if (line === BLOCK_END) {
        closed = true
        i += 1
        break
      }
      body.push(line)
      i += 1
    }
    if (!closed) throw new Error(`edge block seq=${head[1]} is not terminated`)
    blocks.push({
      seq: Number(head[1]),
      from: head[2],
      to: head[3],
      at: head[4],
      sha256: head[5],
      prev: head[6],
      body: body.join('\n'),
    })
  }
  return blocks
}

/**
 * 走一遍链：seq 连续、sha 对得上正文、prev 指向上一个 sha。
 * @param {ReturnType<typeof parseEdge>} blocks
 */
export function verifyEdgeChain(blocks) {
  let prev = 'GENESIS'
  let expectedSeq = 1
  for (const block of blocks) {
    if (block.seq !== expectedSeq) {
      return { ok: false, reason: `seq 不连续：期望 ${expectedSeq}，实际 ${block.seq}` }
    }
    if (block.prev !== prev) {
      return { ok: false, reason: `第 ${block.seq} 块的 prev 与上一块不符` }
    }
    if (sha256(block.body) !== block.sha256) {
      return { ok: false, reason: `第 ${block.seq} 块的正文哈希不符（正文已被改动）` }
    }
    prev = block.sha256
    expectedSeq += 1
  }
  return { ok: true, blocks: blocks.length }
}

/** 默认编制：leader + 执行部 + 测试部，执行者为 0。 */
export function defaultRoster() {
  const at = new Date().toISOString()
  const role = (id, name, layer, parent, kind) => ({
    id,
    name,
    layer,
    parent,
    kind,
    session: null,
    preset: null,
    model: null,
    status: 'active',
    createdAt: at,
  })
  return {
    version: 1,
    createdAt: at,
    roles: [
      role('leader', '总指挥', 1, null, 'leader'),
      role('dept-exec', '执行部', 2, 'leader', 'dept-lead'),
      role('dept-test', '测试部', 2, 'leader', 'test-lead'),
    ],
  }
}

/**
 * 有向边是否允许。规则来自编制表本身，不是提示词：
 *  - 父子之间双向允许；
 *  - 其他部门 leader -> 测试部门 leader 单向允许；
 *  - 其余拒绝。
 * @param {any} roster
 * @param {string} fromId
 * @param {string} toId
 */
export function canSend(roster, fromId, toId) {
  if (fromId === toId) return false
  const from = roster.roles.find((r) => r.id === fromId)
  const to = roster.roles.find((r) => r.id === toId)
  if (!from || !to) return false
  if (from.parent === to.id || to.parent === from.id) return true
  if (from.kind === 'dept-lead' && to.kind === 'test-lead') return true
  return false
}

export class CompanyStore {
  /** @type {string} */
  #root
  /** @type {string} 工程根（编制目录的上一级），git 操作与展示都用它 */
  #workspace
  /** @type {Map<string, Promise<unknown>>} 单进程内的写串行化 */
  #queues = new Map()

  /** @param {string} workspaceRoot */
  constructor(workspaceRoot) {
    this.#workspace = workspaceRoot
    this.#root = path.join(workspaceRoot, '.engineering-team')
  }

  /** 编制元数据目录（`.engineering-team`），只给编制内部用。 */
  get dir() {
    return this.#root
  }

  /** 工程根：git 仓库、会话 cwd、界面展示都用这个，不要拿 dir 当工作区。 */
  get workspace() {
    return this.#workspace
  }

  /** @param {string} rel */
  #path(rel) {
    return path.join(this.#root, rel)
  }

  /** 串行执行同一把钥匙上的写操作，避免并发追加互相覆盖 prev。 */
  #serial(key, fn) {
    const prev = this.#queues.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    this.#queues.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    )
    return next
  }

  async #ensureDirs() {
    for (const dir of ['roles', 'edges', 'layers', 'reports', 'inbox']) {
      await mkdir(this.#path(dir), { recursive: true })
    }
    for (const layer of [0, 1, 2, 3]) {
      await mkdir(this.#path(path.join('layers', `L${layer}`)), { recursive: true })
    }
  }

  /** 幂等：目录已存在就跳过。 */
  async ensure() {
    await this.#ensureDirs()
  }

  /**
   * 建立编制。已有编制表时抛错（不覆盖用户数据）。
   * @param {any} [roster]
   */
  async init(roster = defaultRoster()) {
    await this.#ensureDirs()
    try {
      await stat(this.#path('roster.json'))
      throw new Error('company/roster.json already exists')
    } catch (error) {
      if (error instanceof Error && error.message.includes('already exists')) throw error
    }
    await this.writeRoster(roster)
    return roster
  }

  async readRoster() {
    const raw = await readFile(this.#path('roster.json'), 'utf8')
    return JSON.parse(raw)
  }

  /** 原子写：临时文件 + rename。 */
  async writeRoster(roster) {
    await this.#ensureDirs()
    const target = this.#path('roster.json')
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(roster, null, 2)}\n`, 'utf8')
    await rename(tmp, target)
    notifyChange()
    return roster
  }

  /** @param {string} roleId */
  async role(roleId) {
    const roster = await this.readRoster()
    const role = roster.roles.find((r) => r.id === requireRoleId(roleId))
    if (!role) throw new Error(`unknown role: ${roleId}`)
    return { roster, role }
  }

  /**
   * 绑定/解绑在职会话，并校验"一个职位只有一个在职会话"。
   * @param {string} roleId
   * @param {string | null} sessionId
   */
  async bindSession(roleId, sessionId) {
    return this.#serial('roster', async () => {
      const roster = await this.readRoster()
      const role = roster.roles.find((r) => r.id === requireRoleId(roleId))
      if (!role) throw new Error(`unknown role: ${roleId}`)
      if (sessionId !== null && role.session !== null && role.session !== sessionId) {
        throw new Error(`role ${roleId} is already hosted by ${role.session}; rotate instead of rebinding`)
      }
      role.session = sessionId
      role.sessionAt = new Date().toISOString()
      await this.writeRoster(roster)
      return role
    })
  }

  /**
   * 原子轮换：校验旧会话仍是当前在职者，再换成新会话。
   * @param {string} roleId
   * @param {string} expectedOld
   * @param {string} newSession
   */
  async rotateSession(roleId, expectedOld, newSession) {
    return this.#serial('roster', async () => {
      const roster = await this.readRoster()
      const role = roster.roles.find((r) => r.id === requireRoleId(roleId))
      if (!role) throw new Error(`unknown role: ${roleId}`)
      if (role.session !== expectedOld) {
        throw new Error(`role ${roleId} is hosted by ${role.session}, not ${expectedOld}`)
      }
      role.session = newSession
      role.sessionAt = new Date().toISOString()
      await this.writeRoster(roster)
      return role
    })
  }

  /** @param {string} roleId */
  async #roleDir(roleId) {
    const dir = this.#path(path.join('roles', requireRoleId(roleId)))
    await mkdir(dir, { recursive: true })
    return dir
  }

  /** @param {string} roleId @param {string} text */
  async writeManual(roleId, text) {
    const dir = await this.#roleDir(roleId)
    await writeFile(path.join(dir, 'MANUAL.md'), text, 'utf8')
    notifyChange()
  }

  /** @param {string} roleId */
  async readManual(roleId) {
    try {
      return await readFile(path.join(this.#path(path.join('roles', requireRoleId(roleId))), 'MANUAL.md'), 'utf8')
    } catch {
      return ''
    }
  }

  /**
   * 日志只追加。返回本条 seq。
   * @param {string} roleId
   * @param {string} kind
   * @param {string} body
   * @param {{ref?: string}} [meta] ref 用于精确门禁（例如归档绑定某个会话 id）
   */
  async appendLog(roleId, kind, body, meta = {}) {
    return this.#serial(`log:${roleId}`, async () => {
      const dir = await this.#roleDir(roleId)
      const file = path.join(dir, 'LOG.md')
      let raw = ''
      try {
        raw = await readFile(file, 'utf8')
      } catch {
        raw = ''
      }
      const seq = raw.split('\n').filter((line) => LOG_HEADER.test(line)).length + 1
      const at = new Date().toISOString()
      const ref = meta.ref === undefined ? '' : ` ref=${meta.ref}`
      const block = `<!--@log seq=${seq} kind=${kind} at=${at}${ref}-->\n### [${seq}] ${kind} · ${at}\n${assertBody(body)}\n\n`
      await appendFile(file, block, 'utf8')
      notifyChange()
      return { seq, at }
    })
  }

  /**
   * 是否存在一条指定 kind 且 ref 精确匹配的日志记录。
   * 轮换门禁用它，"日志里提到过"不算数。
   * @param {string} roleId
   * @param {string} kind
   * @param {string} ref
   */
  async hasLogRef(roleId, kind, ref) {
    try {
      const raw = await readFile(
        path.join(this.#path(path.join('roles', requireRoleId(roleId))), 'LOG.md'),
        'utf8',
      )
      return raw.split('\n').some((line) => {
        const match = LOG_HEADER.exec(line)
        return match !== null && match[2] === kind && match[4] === ref
      })
    } catch {
      return false
    }
  }

  /**
   * 数一数指定 kind 且 ref 精确匹配的日志条数（配额用）。
   * @param {string} roleId
   * @param {string} kind
   * @param {string} ref
   */
  async countLogRef(roleId, kind, ref) {
    try {
      const raw = await readFile(
        path.join(this.#path(path.join('roles', requireRoleId(roleId))), 'LOG.md'),
        'utf8',
      )
      return raw.split('\n').reduce((count, line) => {
        const match = LOG_HEADER.exec(line)
        return match !== null && match[2] === kind && match[4] === ref ? count + 1 : count
      }, 0)
    } catch {
      return 0
    }
  }

  /** 任务账本：{seq, items}；文件不存在时视为空。 */
  async readTasks() {
    try {
      const raw = await readFile(this.#path('tasks.json'), 'utf8')
      const ledger = JSON.parse(raw)
      return { seq: Number(ledger?.seq) || 0, items: Array.isArray(ledger?.items) ? ledger.items : [] }
    } catch {
      return { seq: 0, items: [] }
    }
  }

  /** @param {{seq: number, items: any[]}} ledger */
  async writeTasks(ledger) {
    const target = this.#path('tasks.json')
    await mkdir(path.dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    await rename(tmp, target)
    notifyChange()
    return ledger
  }

  /** 串行化的读-改-写：并发创建不会撞号。mutate 返回 `{ledger, ...rest}`。 */
  async mutateTasks(mutate) {
    return this.#serial('tasks', async () => {
      const ledger = await this.readTasks()
      const result = mutate(ledger)
      await this.writeTasks(result.ledger)
      return { ...result, ledger: result.ledger }
    })
  }

  /** 项目级约定：全公司一致，进每个职位的上岗提示。 */
  async readConventions() {
    try {
      return await readFile(this.#path('CONVENTIONS.md'), 'utf8')
    } catch {
      return ''
    }
  }

  /** @param {string} text */
  async writeConventions(text) {
    const target = this.#path('CONVENTIONS.md')
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, text, 'utf8')
    notifyChange()
    return text
  }

  /** 某职位的部门规则（作用于该职位及其下属子树）。 */
  async readRoleRules(roleId) {
    try {
      return await readFile(this.#path(path.join('roles', requireRoleId(roleId), 'RULES.md')), 'utf8')
    } catch {
      return ''
    }
  }

  /** @param {string} roleId @param {string} text */
  async writeRoleRules(roleId, text) {
    const dir = this.#path(path.join('roles', requireRoleId(roleId)))
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'RULES.md'), text, 'utf8')
    notifyChange()
    return text
  }

  /** 待用户确认的规范草稿。 */
  async readRulesPending() {
    try {
      const parsed = JSON.parse(await readFile(this.#path('rules-pending.json'), 'utf8'))
      return { seq: Number(parsed?.seq) || 0, items: Array.isArray(parsed?.items) ? parsed.items : [] }
    } catch {
      return { seq: 0, items: [] }
    }
  }

  /** @param {{seq: number, items: any[]}} ledger */
  async writeRulesPending(ledger) {
    const target = this.#path('rules-pending.json')
    await mkdir(path.dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    await rename(tmp, target)
    notifyChange()
    return ledger
  }

  /** 串行化的读-改-写；mutate 返回 `{ledger, ...rest}`。 */
  async mutateRulesPending(mutate) {
    return this.#serial('rules-pending', async () => {
      const ledger = await this.readRulesPending()
      const result = mutate(ledger)
      await this.writeRulesPending(result.ledger)
      return { ...result, ledger: result.ledger }
    })
  }

  /**
   * 读某职位的全部日志条目（结构化，按 seq 升序）。
   * @param {string} roleId
   */
  async readLogEntries(roleId) {
    let raw = ''
    try {
      raw = await readFile(
        path.join(this.#path(path.join('roles', requireRoleId(roleId))), 'LOG.md'),
        'utf8',
      )
    } catch {
      return []
    }
    const lines = raw.split('\n')
    const entries = []
    let i = 0
    while (i < lines.length) {
      const head = LOG_HEADER.exec(lines[i] ?? '')
      if (head === null) {
        i += 1
        continue
      }
      const body = []
      i += 1
      while (i < lines.length && !LOG_HEADER.test(lines[i] ?? '')) {
        body.push(lines[i])
        i += 1
      }
      // 去掉紧跟块头的 "### [n] kind · at" 这行人头，只保留用户写的内容。
      if (body.length > 0 && body[0].startsWith('### [')) body.shift()
      entries.push({
        seq: Number(head[1]),
        kind: head[2],
        at: head[3],
        ref: head[4] ?? null,
        body: body.join('\n').trim(),
      })
    }
    return entries
  }

  /** @param {string} roleId @param {number} [chars] */
  async readLogTail(roleId, chars = 4000) {
    try {
      const raw = await readFile(
        path.join(this.#path(path.join('roles', requireRoleId(roleId))), 'LOG.md'),
        'utf8',
      )
      return raw.length <= chars ? raw : raw.slice(raw.length - chars)
    } catch {
      return ''
    }
  }

  /** @param {string} roleId @param {string} needle */
  async logContains(roleId, needle) {
    try {
      const raw = await readFile(
        path.join(this.#path(path.join('roles', requireRoleId(roleId))), 'LOG.md'),
        'utf8',
      )
      return raw.includes(needle)
    } catch {
      return false
    }
  }

  /** @param {string} from @param {string} to */
  #edgeFile(from, to) {
    return path.join('edges', `${requireRoleId(from)}__to__${requireRoleId(to)}.md`)
  }

  /**
   * 追加一条边文档。返回 seq / sha / prev。
   * @param {string} from
   * @param {string} to
   * @param {string} body
   */
  async appendEdge(from, to, body) {
    const key = this.#edgeFile(from, to)
    return this.#serial(`edge:${key}`, async () => {
      await this.#ensureDirs()
      const file = this.#path(key)
      let raw = ''
      try {
        raw = await readFile(file, 'utf8')
      } catch {
        raw = ''
      }
      const blocks = parseEdge(raw)
      const last = blocks.at(-1)
      const seq = (last?.seq ?? 0) + 1
      const prev = last?.sha256 ?? 'GENESIS'
      const at = new Date().toISOString()
      const hash = sha256(body)
      const header = `<!--@edge seq=${seq} from=${from} to=${to} at=${at} sha256=${hash} prev=${prev}-->`
      const block = `${header}\n${assertBody(body)}\n${BLOCK_END}\n`
      const size = Buffer.byteLength(block, 'utf8')
      if (size > 64 * 1024) {
        throw new Error('单条边消息超过 64 KiB：正文请改用 team_submit 交 layer 包')
      }
      let existing = 0
      try {
        existing = (await stat(file)).size
      } catch {
        existing = 0
      }
      if (existing + size > 1024 * 1024) {
        throw new Error('这条边文档已到 1 MiB 上限：改用 layer 包，或另开一个主题再沟通')
      }
      await appendFile(file, block, 'utf8')
      notifyChange()
      return { seq, at, sha256: hash, prev }
    })
  }

  /**
   * 读取一条边文档。
   * @param {string} from
   * @param {string} to
   * @param {number} [sinceSeq]
   */
  async readEdge(from, to, sinceSeq = 0) {
    const file = this.#path(this.#edgeFile(from, to))
    let raw = ''
    try {
      raw = await readFile(file, 'utf8')
    } catch {
      return { blocks: [], lastSeq: 0 }
    }
    const blocks = parseEdge(raw).filter((block) => block.seq > sinceSeq)
    const all = parseEdge(raw)
    return { blocks, lastSeq: all.at(-1)?.seq ?? 0 }
  }

  /** @param {string} from @param {string} to */
  async verifyEdge(from, to) {
    const file = this.#path(this.#edgeFile(from, to))
    let raw = ''
    try {
      raw = await readFile(file, 'utf8')
    } catch {
      return { ok: true, reason: '文件尚不存在，视为空链', blocks: 0 }
    }
    return verifyEdgeChain(parseEdge(raw))
  }

  /**
   * 列出写给某角色的边（入箱索引）。
   * @param {string} roleId
   * @param {any} roster
   */
  async listInbox(roleId, roster) {
    const id = requireRoleId(roleId)
    const rows = []
    for (const role of roster.roles) {
      if (role.id === id) continue
      if (!canSend(roster, role.id, id)) continue
      const { blocks, lastSeq } = await this.readEdge(role.id, id)
      rows.push({
        from: role.id,
        fromName: role.name,
        edge: this.#edgeFile(role.id, id).replaceAll('\\', '/'),
        lastSeq,
        count: blocks.length,
      })
    }
    return rows
  }

  /** 读游标：记住每个入箱读到第几条。 @param {string} roleId */
  async #cursorFile(roleId) {
    return this.#path(path.join('inbox', `${requireRoleId(roleId)}.json`))
  }

  /** @param {string} roleId */
  async readCursors(roleId) {
    try {
      return JSON.parse(await readFile(await this.#cursorFile(roleId), 'utf8'))
    } catch {
      return {}
    }
  }

  /** @param {string} roleId @param {string} from @param {number} seq */
  async markRead(roleId, from, seq) {
    const cursors = await this.readCursors(roleId)
    cursors[from] = Math.max(cursors[from] ?? 0, seq)
    const file = await this.#cursorFile(roleId)
    await writeFile(file, `${JSON.stringify(cursors, null, 2)}\n`, 'utf8')
    notifyChange()
    return cursors
  }

  /**
   * 写一个 layer 包。独占创建：同 id 第二次必然失败。
   * @param {number} layer
   * @param {string} body
   * @param {{from:string, note?:string}} meta
   */
  async submitLayer(layer, body, meta) {
    if (!Number.isInteger(layer) || layer < 0 || layer > 3) throw new RangeError(`invalid layer: ${layer}`)
    await this.#ensureDirs()
    const dir = this.#path(path.join('layers', `L${layer}`))
    const at = new Date().toISOString()
    const compact = at.replace(/[-:.TZ]/g, '').slice(0, 17)
    const id = `${compact}-${randomUUID().slice(0, 8)}`
    const file = path.join(dir, `${id}.md`)
    const handle = await open(file, 'wx')
    try {
      await handle.writeFile(body, 'utf8')
    } finally {
      await handle.close()
    }
    const hash = sha256(body)
    const entry = {
      id,
      layer,
      sha256: hash,
      bytes: Buffer.byteLength(body, 'utf8'),
      from: requireRoleId(meta.from),
      at,
      ...(meta.note === undefined ? {} : { note: meta.note }),
    }
    await appendFile(path.join(dir, 'MANIFEST.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8')
    return { ...entry, file: `layers/L${layer}/${id}.md` }
  }

  /** @param {number} layer @param {string} id */
  async readLayer(layer, id) {
    if (!Number.isInteger(layer) || layer < 0 || layer > 3) throw new RangeError(`invalid layer: ${layer}`)
    if (!/^[A-Za-z0-9-]+$/.test(id)) throw new TypeError(`invalid layer id: ${id}`)
    const body = await readFile(this.#path(path.join('layers', `L${layer}`, `${id}.md`)), 'utf8')
    return { id, layer, body, sha256: sha256(body), bytes: Buffer.byteLength(body, 'utf8') }
  }

  /** @param {number} layer */
  async listLayers(layer) {
    const dir = this.#path(path.join('layers', `L${layer}`))
    let raw = ''
    try {
      raw = await readFile(path.join(dir, 'MANIFEST.jsonl'), 'utf8')
    } catch {
      return []
    }
    return raw
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line))
  }

  /** 列出已落盘的阶段报告（新的在前）。 */
  async listReports() {
    try {
      const dir = this.#path('reports')
      const names = await readdir(dir)
      const rows = []
      for (const name of names) {
        if (!name.endsWith('.md')) continue
        try {
          const info = await stat(path.join(dir, name))
          rows.push({ id: name.slice(0, -3), at: new Date(info.mtimeMs).toISOString(), bytes: info.size })
        } catch {
          // 单个文件读不到就跳过。
        }
      }
      rows.sort((a, b) => String(b.at).localeCompare(String(a.at)))
      return rows
    } catch {
      return []
    }
  }

  /** @param {string} id */
  async readReport(id) {
    if (!/^[0-9]{17}-[0-9a-f]{8}$/.test(String(id))) throw new TypeError(`invalid report id: ${id}`)
    return await readFile(this.#path(path.join('reports', `${id}.md`)), 'utf8')
  }

  /** @param {string} body */
  async appendReport(body) {
    await this.#ensureDirs()
    const at = new Date().toISOString()
    const id = `${at.replace(/[-:.TZ]/g, '').slice(0, 17)}-${randomUUID().slice(0, 8)}`
    const file = this.#path(path.join('reports', `${id}.md`))
    await writeFile(file, body, 'utf8')
    return { id, file: `reports/${id}.md`, at }
  }

  /**
   * 投递回执，用于"已通知过哪些块"的幂等判断。
   * @param {string} roleId
   * @param {Record<string, unknown>} entry
   */
  async appendReceipt(roleId, entry) {
    await this.#ensureDirs()
    const file = await this.#cursorFile(roleId)
    const receiptFile = file.replace(/\.json$/, '.receipts.jsonl')
    await appendFile(receiptFile, `${JSON.stringify({ ...entry, at: new Date().toISOString() })}\n`, 'utf8')
    return entry
  }

  // ---------------------------------------------------------------- 审批账

  /** @returns {Promise<{version:number, items:any[]}>} */
  async readApprovals() {
    try {
      return JSON.parse(await readFile(this.#path('approvals.json'), 'utf8'))
    } catch {
      return { version: 1, items: [] }
    }
  }

  /** @param {{version:number, items:any[]}} ledger */
  async #writeApprovals(ledger) {
    const target = this.#path('approvals.json')
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    await rename(tmp, target)
    notifyChange()
    return ledger
  }

  /**
   * 记一条待批事项。只有被批准之后，对应的职位才会被创建。
   * @param {{kind:'dept'|'executor', action?:'hire'|'fire', requestedBy:string, payload:any}} request
   */
  async createApproval(request) {
    return this.#serial('approvals', async () => {
      const ledger = await this.readApprovals()
      const at = new Date().toISOString()
      const entry = {
        id: `${request.kind}-${at.replace(/[-:.TZ]/g, '').slice(0, 17)}-${randomUUID().slice(0, 6)}`,
        kind: request.kind,
        action: request.action ?? 'hire',
        requestedBy: requireRoleId(request.requestedBy),
        payload: request.payload,
        status: 'pending',
        at,
      }
      ledger.items.push(entry)
      await this.#writeApprovals(ledger)
      return entry
    })
  }

  /** @param {'pending'|'approved'|'rejected'} [status] */
  async listApprovals(status) {
    const ledger = await this.readApprovals()
    return status === undefined ? ledger.items : ledger.items.filter((item) => item.status === status)
  }

  /**
   * @param {string} id
   * @param {{status:'approved'|'rejected', decidedBy:string}} decision
   */
  async decideApproval(id, decision) {
    return this.#serial('approvals', async () => {
      const ledger = await this.readApprovals()
      const entry = ledger.items.find((item) => item.id === id)
      if (!entry) throw new Error(`unknown approval: ${id}`)
      if (entry.status !== 'pending') throw new Error(`approval ${id} is already ${entry.status}`)
      entry.status = decision.status
      entry.decidedBy = requireRoleId(decision.decidedBy)
      entry.decidedAt = new Date().toISOString()
      await this.#writeApprovals(ledger)
      return entry
    })
  }

  // ---------------------------------------------------------------- 待投队列

  /** @returns {Promise<{version:number, items:any[]}>} */
  async readQueue() {
    try {
      return JSON.parse(await readFile(this.#path('queue.json'), 'utf8'))
    } catch {
      return { version: 1, items: [] }
    }
  }

  /** @param {{version:number, items:any[]}} ledger */
  async #writeQueue(ledger) {
    const target = this.#path('queue.json')
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    await rename(tmp, target)
    return ledger
  }

  /**
   * 排队一条待投通知（并发上限打满时）。
   * @param {{from:string, to:string, at:string}} entry
   */
  async enqueueDelivery(entry) {
    return this.#serial('queue', async () => {
      const ledger = await this.readQueue()
      const item = { id: randomUUID().slice(0, 8), ...entry }
      ledger.items.push(item)
      await this.#writeQueue(ledger)
      return item
    })
  }

  /** @param {string[]} ids */
  async dropDeliveries(ids) {
    if (ids.length === 0) return { version: 1, items: [] }
    return this.#serial('queue', async () => {
      const ledger = await this.readQueue()
      const removed = new Set(ids)
      ledger.items = ledger.items.filter((item) => !removed.has(item.id))
      await this.#writeQueue(ledger)
      return ledger
    })
  }
}
