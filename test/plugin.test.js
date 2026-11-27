import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

test('插件使用真实 DSH defineTool 注册三个工具', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-apply-'))
  const definitions = []
  const effects = []
  const ctx = {
    tools: {
      register(definition) {
        definitions.push(definition)
        return () => {}
      },
    },
    effect(fn) {
      effects.push(fn)
      return () => {}
    },
    logger: { info() {}, warn() {} },
  }
  await apply(ctx, {
    enabled: false,
    managerDir: root,
    pythonCommand: 'python',
    dailyTime: '08:00',
    timeZone: 'Asia/Shanghai',
    accountId: '',
    stateDir: path.join(root, 'state'),
    catchUp: true,
    runOnStart: false,
    timeoutMinutes: 30,
  })
  assert.deepEqual(definitions.map(item => item.name), [
    'xmqb_wallet_run', 'xmqb_wallet_status', 'xmqb_wallet_accounts',
  ])
  assert.equal(definitions[0].timeoutMs, 245 * 60_000)
  assert.equal(definitions[1].timeoutMs, 10_000)
  assert.equal(definitions[2].timeoutMs, 15_000)
  for (const definition of definitions) {
    assert.equal('presentCall' in definition, false)
  }
  for (const effect of effects) {
    const disposer = effect()
    if (typeof disposer === 'function') disposer()
  }
})
