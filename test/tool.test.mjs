// @ts-check
import assert from 'node:assert/strict'
import test from 'node:test'

import { defineTool, parametersToJsonSchema } from '../lib/core/tool.js'

test('声明式参数编译成 JSON Schema', () => {
  const schema = parametersToJsonSchema({
    to: { type: 'string', required: true, description: '目标职位 id。' },
    layer: { type: 'integer' },
  })
  assert.deepEqual(schema, {
    type: 'object',
    properties: {
      to: { type: 'string', description: '目标职位 id。' },
      layer: { type: 'integer' },
    },
    required: ['to'],
    additionalProperties: false,
  })
})

test('嵌套 object / array 参数递归编译', () => {
  const schema = parametersToJsonSchema({
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', required: true },
        },
      },
    },
  })
  assert.deepEqual(schema.properties.items, {
    type: 'array',
    items: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    },
  })
})

test('defineTool 产出注册表可接收的形状', () => {
  const tool = defineTool({
    name: 'x',
    description: 'd',
    parameters: { a: { type: 'string', required: true } },
    output: { schema: { type: 'json' } },
    async execute() {
      return { ok: true }
    },
  })
  assert.equal(tool.name, 'x')
  assert.deepEqual(tool.parameters.required, ['a'])
  assert.equal(tool.parameters.additionalProperties, false)
  // { type: 'json' } 表示任意 JSON，编译后不残留 type。
  assert.deepEqual(tool.output.schema, {})
  const rendered = tool.output.render({}, { ok: true })
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /"ok": true/)
})

test('defineTool 拒绝缺少 execute 的定义', () => {
  assert.throws(() => defineTool({ name: 'x', description: 'd', parameters: {} }), /execute must be a function/)
})
