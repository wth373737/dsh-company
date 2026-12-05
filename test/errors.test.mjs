// @ts-check
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { CODES, describe, refuse } from '../lib/core/errors.js'

const source = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')

/** 源码里所有被返回的错误码字面量。 */
function codesInSource() {
  const found = new Set()
  for (const match of source.matchAll(/refuse\(\s*'([a-z-]+)'/g)) found.add(match[1])
  for (const match of source.matchAll(/code: '([a-z-]+)'/g)) found.add(match[1])
  return found
}

test('源码里用到的错误码都已登记', () => {
  const found = codesInSource()
  const missing = [...found].filter((code) => !(code in CODES))
  assert.deepEqual(missing, [], `未登记的错误码：${missing.join(', ')}`)
  assert.ok(found.size >= 25, `只扫到 ${found.size} 个码，扫描规则可能失效`)
})

test('每个登记项都有描述，兜底文案可用', () => {
  for (const [code, text] of Object.entries(CODES)) {
    assert.equal(typeof text, 'string')
    assert.ok(text.length > 0, `${code} 缺描述`)
  }
  assert.equal(describe('no-such-code'), '未知错误')
})

test('refuse 省略 message 时用目录描述', () => {
  const refused = refuse('quota-exhausted')
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'quota-exhausted')
  assert.equal(refused.message, CODES['quota-exhausted'])
  assert.equal(refuse('forbidden', '自定义').message, '自定义')
})
