import assert from 'node:assert/strict'
import test from 'node:test'
import { buildManagerArgs, normalizeAccountId, redactSecrets } from '../lib/utils.js'

test('管理器参数只接受固定子命令和安全账号 ID', () => {
  assert.deepEqual(buildManagerArgs(), ['xmqb_manager.py', 'run'])
  assert.deepEqual(buildManagerArgs({ accountId: 'acc_2', statusOnly: true }), [
    'xmqb_manager.py', 'run', 'acc_2', '--status',
  ])
  assert.equal(normalizeAccountId(' main-1 '), 'main-1')
  assert.throws(() => normalizeAccountId('acc;whoami'))
  assert.throws(() => normalizeAccountId('--status'))
})

test('工具结果中的常见凭证会被脱敏', () => {
  const source = 'cUserId=secret-user; jrairstar_serviceToken=secret-token; jrairstar_ph=secret-ph'
  const redacted = redactSecrets(source)
  assert.equal(redacted.includes('secret-user'), false)
  assert.equal(redacted.includes('secret-token'), false)
  assert.equal(redacted.includes('secret-ph'), false)
  const json = redactSecrets('{"jrairstar_slh":"json-secret"}')
  assert.equal(json.includes('json-secret'), false)
})
