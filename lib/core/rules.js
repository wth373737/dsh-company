// @ts-check
/**
 * 规范的分层与提醒（纯逻辑）。
 *
 * 生效顺序：项目约定 → 从根到自己的各级部门规则（外层在前，内层更具体）。
 * 提醒只截取开头，完整内容始终可以由 team_rules 读。
 */

/**
 * 从 roster 里找出某职位的祖先链（根在前，不含自己）。
 * @param {{roles: Array<{id: string, parent?: string | null}>}} roster
 * @param {string} roleId
 */
export function ancestorIds(roster, roleId) {
  const chain = []
  let current = roster.roles.find((role) => role.id === roleId)
  let guard = 0
  while (current?.parent && guard < 16) {
    current = roster.roles.find((role) => role.id === current.parent)
    if (!current) break
    chain.unshift(current.id)
    guard += 1
  }
  return chain
}

/**
 * 拼出某职位能看到的所有规范块（外层在前）。
 * @param {{roles: Array<{id: string, parent?: string | null}>}} roster
 * @param {string} roleId
 * @param {string} conventions 项目级约定
 * @param {(roleId: string) => Promise<string>} readRules
 */
export async function collectRules(roster, roleId, conventions, readRules) {
  const blocks = []
  if (conventions.trim().length > 0) blocks.push({ scope: '项目', text: conventions.trim() })
  for (const id of [...ancestorIds(roster, roleId), roleId]) {
    const text = (await readRules(id)).trim()
    if (text.length > 0) blocks.push({ scope: id, text })
  }
  return blocks
}

/** 提醒用的一行：只取开头，超出部分省略。 */
export function reminderText(blocks, max = 200) {
  if (!Array.isArray(blocks) || blocks.length === 0) return ''
  const flat = blocks.map((block) => block.text).join(' ｜ ')
  const oneLine = flat.replace(/\s+/g, ' ').trim()
  if (oneLine.length === 0) return ''
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`
}
