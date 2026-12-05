// @ts-check
/**
 * 本地的工具声明器。
 *
 * 为什么不用 `@deepseek-ai/dsh-tools` 的 defineTool：
 * 工作区插件是以 link 方式装进 profile 的，Node 解析符号链接到真实路径后，
 * 沿工作区目录向上找不到 Harness 自带的 @deepseek-ai/* 包，导入会直接失败。
 * defineTool 的实质只是"把声明式参数编译成 JSON Schema + 补一个 render"，
 * 这两件事在这里各二十行就能做完，于是插件保持零外部依赖。
 */

/** 把声明式参数规格编译成 JSON Schema（Harness 支持的子集）。
 * @param {Record<string, any>} spec
 */
export function parametersToJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, raw] of Object.entries(spec ?? {})) {
    const { required: isRequired, ...rest } = raw ?? {}
    properties[key] = propertyToJsonSchema(rest)
    if (isRequired === true) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}

/** @param {Record<string, any>} def */
function propertyToJsonSchema(def) {
  if (def.type === 'object' && def.properties !== undefined) {
    return { ...def, ...parametersToJsonSchema(def.properties) }
  }
  if (def.type === 'array' && def.items !== undefined) {
    return { ...def, items: propertyToJsonSchema(def.items) }
  }
  return { ...def }
}

/** `{ type: 'json' }` 表示"任意 JSON"，等价于无约束 schema。 */
function outputSchemaOf(spec) {
  if (spec === undefined || spec === null) return {}
  if (spec.type === 'json') {
    const { type: _type, ...rest } = spec
    return rest
  }
  return spec
}

/** 默认渲染：字符串原样，其余 JSON 化。 */
export function defaultRender(_args, value) {
  const text =
    typeof value === 'string'
      ? value
      : value === undefined
        ? ''
        : JSON.stringify(value, null, 2)
  return [{ type: 'text', text }]
}

/**
 * 生成一份注册表可直接接收的工具定义。
 * @param {{
 *   name: string
 *   description: string
 *   parameters?: Record<string, any>
 *   output?: { schema?: any, render?: (args: any, value: any) => any[] }
 *   execute: (args: any, exec: any) => any
 * }} options
 */
export function defineTool(options) {
  if (typeof options?.name !== 'string' || options.name.length === 0) {
    throw new TypeError('defineTool: name must be a non-empty string')
  }
  if (typeof options.execute !== 'function') {
    throw new TypeError(`defineTool(${options.name}): execute must be a function`)
  }
  return {
    name: options.name,
    description: options.description ?? '',
    parameters: parametersToJsonSchema(options.parameters),
    output: {
      schema: outputSchemaOf(options.output?.schema),
      render: options.output?.render ?? defaultRender,
    },
    execute: options.execute,
  }
}
