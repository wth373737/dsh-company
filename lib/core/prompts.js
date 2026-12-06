// @ts-check
/**
 * 职位启动时的提示词。
 *
 * 只放"这个职位是谁、手册是什么、最近发生了什么、规则是什么"，
 * 不放任务本身 —— 任务由投递时的 intro 追加。
 */

/**
 * @param {{id:string,name:string,layer:number,parent:string|null}} role
 * @param {string} manual
 * @param {string} logTail
 * @param {Array<{scope: string, text: string}>} [blocks] 规范：项目约定 + 各级部门规则（外→内）
 */
export function roleBootstrap(role, manual, logTail, blocks = []) {
  const rules = Array.isArray(blocks)
    ? blocks.filter((block) => block && typeof block.text === 'string' && block.text.trim().length > 0)
    : []
  const parts = [
    `你是「${role.name}」（角色 id：${role.id}，第 ${role.layer} 层）。`,
    role.parent ? `你的直接上级是「${role.parent}」。` : '你是本公司的总负责人（leader）。',
    ...(rules.length > 0
      ? [
          '',
          '## 规范（外→内，内层更具体；与规则冲突时以规范为准）',
          ...rules.map((block) => `### ${block.scope === '项目' ? '项目约定（全公司）' : `部门规则：${block.scope}`}\n${block.text.trim()}`),
        ]
      : []),
    '',
    '## 工作手册',
    manual.trim().length > 0 ? manual : '_（尚未编写）_',
    '',
    '## 最近运行日志（尾部）',
    logTail.trim().length > 0 ? logTail : '_（尚无记录）_',
    '',
    '## 规则',
    '- 你只读取写给自己的关系文档；别人的边文档对你不可见，不要尝试。',
    '- 与其他职位沟通一律用 team_send：它会写边文档并唤醒对方，正文不进对方之外的任何上下文。',
    '- 需要把完整细节上交给某一层时用 team_submit，它生成不可变的 layer 包。',
    '- 交给下一任之前用 team_archive 归档，否则不会被允许轮换。',
  ]
  return parts.join('\n')
}
