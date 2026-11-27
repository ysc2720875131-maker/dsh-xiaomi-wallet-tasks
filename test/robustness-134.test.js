import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'
import { registryHealth } from '../lib/accounts.js'
import { shouldBlockDuplicate } from '../lib/service.js'

test('registryHealth：正常注册表返回账号数量', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xmqb-health-'))
  await writeFile(path.join(dir, 'accounts.json'), JSON.stringify({
    accounts: { main: { port: 9222 }, acc2: { port: 9223 } },
    next_port: 9224,
  }))
  assert.deepEqual(await registryHealth(dir), { ok: true, accounts: 2 })
})

test('registryHealth：缺失或损坏时给出可读原因，而不是静默当空表', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xmqb-health-'))
  const missing = await registryHealth(dir)
  assert.equal(missing.ok, false)
  assert.match(missing.error, /accounts\.json/)

  await writeFile(path.join(dir, 'accounts.json'), '{"accounts": {oops')
  const broken = await registryHealth(dir)
  assert.equal(broken.ok, false)
  assert.match(broken.error, /JSON/)

  await writeFile(path.join(dir, 'accounts.json'), '[]')
  const wrongShape = await registryHealth(dir)
  assert.equal(wrongShape.ok, false)
})

test('重复账号硬拦截的判定：新增拦截、登录不拦、可显式放开', () => {
  assert.equal(shouldBlockDuplicate({ kind: 'add', duplicateOf: 'main' }), true)
  assert.equal(shouldBlockDuplicate({ kind: 'add', duplicateOf: 'main', allowDuplicateAccounts: false }), true)
  // 显式放开时允许同一小米账号开第二个 ID。
  assert.equal(shouldBlockDuplicate({ kind: 'add', duplicateOf: 'main', allowDuplicateAccounts: true }), false)
  // 没检测到重复，正常放行。
  assert.equal(shouldBlockDuplicate({ kind: 'add', duplicateOf: null }), false)
  // 重新登录不删已有账号，只提示，不拦。
  assert.equal(shouldBlockDuplicate({ kind: 'login', duplicateOf: 'main' }), false)
})

test('配置写错不会让插件整体加载失败（回退默认值 + 告警）', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-apply-'))
  const warnings = []
  const ctx = {
    tools: { register: () => () => {} },
    effect: () => () => {},
    logger: { info() {}, warn: message => warnings.push(String(message)) },
  }
  await apply(ctx, {
    enabled: false,
    managerDir: root,
    pythonCommand: 'python',
    dailyTime: '8:00', // 非法：必须是两位小时
    timeZone: 'Mars/Olympus', // 非法时区
    accountId: 'acc 2', // 非法：带空格
    stateDir: path.join(root, 'state'),
    catchUp: true,
    runOnStart: false,
    timeoutMinutes: 30,
  })
  assert.equal(warnings.filter(item => item.includes('dailyTime')).length, 1)
  assert.equal(warnings.filter(item => item.includes('timeZone')).length, 1)
  assert.equal(warnings.filter(item => item.includes('accountId')).length, 1)
})
