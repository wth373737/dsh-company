// @ts-check
/**
 * 错误码目录。
 *
 * 代码里返回给模型的拒绝一律是 `{ ok: false, code, message }`；code 必须来自
 * 这张表。`test/errors.test.mjs` 会扫描源码，发现未登记的字面量就红——
 * 这是"统一"的实际约束，而不是一份没人看的文档。
 */

/** @type {Record<string, string>} */
export const CODES = {
  // 激活与会话
  'not-activated': '编制系统未开启，或当前会话没有职位',
  'no-agent': '缺少调用者身份',
  'no-role': '当前会话没有对应职位',
  'session-not-live': '会话当前不在线',
  'caller-offline': '调用者会话不在线',
  'already-open': '当前会话已经开启编制系统',

  // 编制
  'init-failed': '编制初始化失败',
  'missing-kind': '新建职位需要 name 与 kind',
  'bad-kind': '未知职位类型',
  'bad-layer': '层级不合法（只能建下一层）',
  'self': '不能对自己执行该操作',
  'unknown-role': '未知职位',
  'has-children': '该职位还有下属，先处理下属',
  'unknown-requester': '申请者已不存在',
  'already-member': '该会话已经是编制成员',

  // 审批
  'pending-approval': '已登记为待批，批准前不生效',
  'unknown-approval': '找不到该待批事项',
  'user-only': '该事项只能由用户在界面上批准',
  'leader-only': '只有 leader 能执行该操作',
  'not-leader': '调用者不是 leader',
  'wrong-kind': '该事项应由另一条审批通道处理',
  'not-your-report': '只能操作自己的直接下属',

  // 投递与创建
  'edge-denied': '编制表不允许这条边',
  'spawn-failed': '创建会话失败',
  'materialize-failed': '写入编制表失败',
  'parent-offline': '上级会话不在线',

  // 轮换与配额
  'archive-required': '轮换前必须先归档',
  'no-session': '该职位还没有在职会话',
  'quota-exhausted': '直交配额已用完',

  // 请求与参数
  'bad-request': '请求不合法',
  'bad-model-pin': '模型钉住必须是 provider/model',
  'bad-permission': '权限钉住不在允许集合内',
  'too-large': '内容超过大小上限',
  'not-found': '找不到目标',
  'method-not-allowed': '方法不允许',
  'forbidden': '拒绝访问',
  'internal': '内部错误',
}

/**
 * @param {string} code
 * @returns {string} 人话描述；未登记的码返回兜底文案
 */
export function describe(code) {
  return CODES[code] ?? '未知错误'
}

/**
 * 领域拒绝：返回值，不是异常。
 * @param {string} code
 * @param {string} [message] 省略时用目录里的描述
 */
export const refuse = (code, message) => ({ ok: false, code, message: message ?? describe(code) })
