// @ts-check
/**
 * "提交第 x 层"的配额。
 *
 * 依据原始设计：每个执行者的打标签次数受到限制，而**测试部门的提交限制最小**
 * —— 也就是测试部门（leader 与执行者）拥有最多的直交份额，因为它需要把缺陷
 * 直接送到指定层级；其余执行者最少。
 *
 * 默认值见 settings.js；设置页可逐档覆盖。配额按**当前会话**计数
 * （日志里 kind=submit、ref=会话 id 的条数），因此一次轮换会带来一份新配额。
 */

/** @type {Record<string, number>} */
export const SUBMIT_QUOTA = {
  leader: Number.POSITIVE_INFINITY,
  'test-lead': 8,
  'test-executor': 6,
  'dept-lead': 4,
  executor: 2,
}

/** 未知类型按最严的那一档处理，不静默放大权限。 */
const FALLBACK = 2

/**
 * @param {{kind?: string} | undefined} role
 * @param {{submitQuota?: Record<string, number | null>}} [settings]
 * @returns {number} 配额；`Infinity` 表示不限
 */
export function quotaFor(role, settings) {
  const table = settings?.submitQuota ?? SUBMIT_QUOTA
  const quota = role ? table[role.kind] : undefined
  if (quota === null || quota === Infinity) return Number.POSITIVE_INFINITY
  if (quota === undefined) return FALLBACK
  return quota
}
