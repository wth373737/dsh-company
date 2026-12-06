// @ts-check
/**
 * 用量统计（纯逻辑）。
 *
 * 数据来自会话事件：每条 `assistant/message` 带 `usage`。这里只做累加，
 * 不碰文件、不猜价格——tokens 是事实，费用是配置。
 */

/** @returns {{input: number, output: number, cacheRead: number, cacheWrite: number, total: number}} */
export function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

const num = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)

/** @param {any} usage */
export function normalizeUsage(usage) {
  const input = num(usage?.inputTokens)
  const output = num(usage?.outputTokens)
  return {
    input,
    output,
    cacheRead: num(usage?.cacheReadTokens),
    cacheWrite: num(usage?.cacheWriteTokens),
    total: num(usage?.totalTokens) || input + output,
  }
}

export function addUsage(a, b) {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    total: a.total + b.total,
  }
}

/**
 * 从会话事件里累加用量；只数 `seq > fromSeq` 的事件。
 * 返回累计值与新的游标（末条事件 seq，没有事件时保持原值）。
 * @param {readonly any[]} events
 * @param {number} fromSeq
 */
export function sumEventsUsage(events, fromSeq = 0) {
  let usage = emptyUsage()
  let lastSeq = fromSeq
  for (const event of events) {
    const seq = Number(event?.seq ?? 0)
    if (!Number.isFinite(seq) || seq <= fromSeq) continue
    if (seq > lastSeq) lastSeq = seq
    if (event?.type !== 'assistant/message') continue
    const delta = normalizeUsage(event?.data?.usage)
    usage = addUsage(usage, delta)
  }
  return { usage, lastSeq }
}

/** 人看的短格式：1234 → 1.2k */
export function formatTokens(value) {
  const n = Number(value) || 0
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}
