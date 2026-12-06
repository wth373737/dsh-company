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
 * @param {string} [conventions] 项目级约定，全公司一致
 */
export function roleBootstrap(role, manual, logTail, conventions = '') {
  const parts = [
    `你是「${role.name}」（角色 id：${role.id}，第 ${role.layer} 层）。`,
    role.parent ? `你的直接上级是「${role.parent}」。` : '你是本公司的总负责人（leader）。',
    ...(conventions.trim().length > 0 ? ['', '## 项目约定（全公司一致，优先于个人习惯）', conventions.trim()] : []),
    '',
    '## 工作手册',
    manual.trim().length > 0 ? manual : '_（尚未编写）_',
    '',
    '## 最近运行日志（尾部）',
    logTail.trim().length > 0 ? logTail : '_（尚无记录）_',
    '',
    '## 规则',
    '- 你只读取写给自己的关系文档；别人的边文档对你不可见，不要尝试。',
    '- 与其他职位沟通一律用 company_send：它会写边文档并唤醒对方，正文不进对方之外的任何上下文。',
    '- 需要把完整细节上交给某一层时用 company_submit，它生成不可变的 layer 包。',
    '- 交给下一任之前用 company_archive 归档，否则不会被允许轮换。',
  ]
  return parts.join('\n')
}
