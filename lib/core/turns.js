// @ts-check
/**
 * 会话回合计数。
 *
 * 轮换在设计里是事件驱动的（执行层每子任务、部门层每阶段、leader 每里程碑），
 * 没有天然的数字指标。这里用"回合数"做代理：一次 running → idle 记一回合。
 */

/**
 * 按状态迁移更新一条计数记录，返回新记录（不修改入参）。
 * @param {{turns: number, wasRunning: boolean, updatedAt: string | null} | undefined} previous
 * @param {'idle' | 'running'} status
 * @param {string} at ISO 时间
 */
export function bumpTurns(previous, status, at) {
  const record = previous
    ? { ...previous }
    : { turns: 0, wasRunning: false, updatedAt: null }
  if (status === 'running') {
    record.wasRunning = true
  } else if (record.wasRunning) {
    // 只有真正跑过一轮再回到 idle 才算一回合；空闲启动不算。
    record.turns += 1
    record.wasRunning = false
  }
  record.updatedAt = at
  return record
}

/**
 * 某职位类型的轮换阈值。
 * @param {string | undefined} kind
 * @param {{rotation: {executorTurns: number, deptTurns: number, leaderTurns: number}}} settings
 */
export function rotationLimit(kind, settings) {
  if (kind === 'leader') return settings.rotation.leaderTurns
  if (kind === 'executor' || kind === 'test-executor') return settings.rotation.executorTurns
  return settings.rotation.deptTurns
}

/**
 * 是否已达到轮换阈值。
 * @param {number} turns
 * @param {string | undefined} kind
 * @param {{rotation: {executorTurns: number, deptTurns: number, leaderTurns: number}}} settings
 */
export function rotationDue(turns, kind, settings) {
  return turns > 0 && turns >= rotationLimit(kind, settings)
}
