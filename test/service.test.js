import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WalletTaskService } from '../lib/service.js'

function configFor(root, pythonCommand) {
  return {
    enabled: false,
    managerDir: root,
    pythonCommand,
    dailyTime: '08:00',
    timeZone: 'Asia/Shanghai',
    accountId: '',
    stateDir: path.join(root, 'state'),
    catchUp: true,
    runOnStart: false,
    timeoutMinutes: 1,
  }
}

const logger = { info() {}, warn() {} }

test('通过假管理器完整验证执行、参数、状态持久化和日志脱敏', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-plugin-'))
  const manager = path.join(root, 'xmqb_manager.py')
  const argsFile = path.join(root, 'args.json')
  await writeFile(manager, `import json
import sys
from pathlib import Path
Path(${JSON.stringify(argsFile)}).write_text(json.dumps(sys.argv[1:]), encoding='utf-8')
print('RUN_OK cUserId=fake-secret; jrairstar_serviceToken=fake-token')
`)

  const pythonCommand = process.env.XMQB_TEST_PYTHON || 'python'
  const service = new WalletTaskService({ logger }, configFor(root, pythonCommand))
  await service.init()
  const result = await service.run({ accountId: 'acc1', trigger: 'manual' })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.outputTail.includes('RUN_OK'), true)
  assert.equal(result.outputTail.includes('fake-secret'), false)
  assert.deepEqual(JSON.parse(await readFile(argsFile, 'utf8')), [
    'run', 'acc1',
  ])
  const rawLog = await readFile(result.logFile, 'utf8')
  assert.equal(rawLog.includes('命令参数: ["xmqb_manager.py","run","acc1"]'), true)

  const status = await service.status(true)
  assert.equal(status.managerReady, true)
  assert.equal(status.lastRun.ok, true)
  assert.equal(status.logTail.includes('fake-token'), false)
  const persisted = JSON.parse(await readFile(path.join(root, 'state', 'state.json'), 'utf8'))
  assert.equal(persisted.lastRun.ok, true)
  service.stop()
})

test('只查模式追加 --status，非法账号不会启动进程', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-plugin-'))
  await writeFile(path.join(root, 'xmqb_manager.py'), '# test placeholder\n')
  const service = new WalletTaskService({ logger }, configFor(root, 'definitely-not-a-real-python'))
  await service.init()
  const invalid = await service.run({ accountId: 'acc;bad' })
  assert.equal(invalid.code, 'invalid_account_id')
  const missing = await service.run({ statusOnly: true })
  assert.equal(missing.code, 'spawn_error')
  service.stop()
})
