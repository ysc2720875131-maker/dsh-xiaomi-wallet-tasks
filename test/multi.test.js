import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WalletTaskService } from '../lib/service.js'
import { writeSelection } from '../lib/accounts.js'

const logger = { info() {}, warn() {} }

const FAKE_MANAGER = `import json
import sys
import time
from pathlib import Path
calls = Path(__file__).with_name('calls.jsonl')
line = json.dumps(sys.argv[1:], ensure_ascii=False)
with calls.open('a', encoding='utf-8') as handle:
    handle.write(line + '\\n')
if 'slowacc' in sys.argv:
    time.sleep(1.5)
print('账号任务完成', flush=True)
`

async function makeService(t, accounts) {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-multi-'))
  await writeFile(path.join(root, 'xmqb_manager.py'), FAKE_MANAGER)
  if (accounts) {
    await writeFile(path.join(root, 'accounts.json'), JSON.stringify({
      accounts: Object.fromEntries(accounts.map((id, index) => [id, { port: 9222 + index, note: `${id}-备注` }])),
      next_port: 9222 + accounts.length,
    }))
  }
  const config = {
    enabled: false,
    managerDir: root,
    pythonCommand: process.env.XMQB_TEST_PYTHON || 'python',
    dailyTime: '00:00',
    timeZone: 'Asia/Shanghai',
    accountId: '',
    stateDir: path.join(root, 'state'),
    catchUp: true,
    runOnStart: false,
    timeoutMinutes: 1,
  }
  const service = new WalletTaskService({ logger }, config)
  await service.init()
  t.after(() => service.stop())
  return { root, config, service }
}

async function callsOf(root) {
  try {
    const raw = await readFile(path.join(root, 'calls.jsonl'), 'utf8')
    return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

test('勾选两个账号时只跑这两个，并按顺序记录每个账号结果', async t => {
  const { root, service } = await makeService(t, ['main', 'acc2', 'acc3'])
  await writeSelection(service.stateDir, ['acc2', 'acc3'])
  const result = await service.run({ trigger: 'manual' })
  assert.equal(result.code, 'success')
  assert.deepEqual(result.accounts.map(account => account.id), ['acc2', 'acc3'])
  assert.deepEqual(await callsOf(root), [['run', 'acc2'], ['run', 'acc3']])
  assert.equal(service.state.lastRun.accounts.length, 2)
})

test('没有勾选时按全部账号依次执行', async t => {
  const { root, service } = await makeService(t, ['main', 'acc2'])
  const result = await service.run({ trigger: 'manual' })
  assert.equal(result.code, 'success')
  assert.deepEqual(await callsOf(root), [['run', 'acc2'], ['run', 'main']])
})

test('显式 account_ids 覆盖勾选结果', async t => {
  const { root, service } = await makeService(t, ['main', 'acc2', 'acc3'])
  await writeSelection(service.stateDir, ['main'])
  const result = await service.run({ accountIds: ['acc3', 'main'], trigger: 'manual' })
  assert.equal(result.code, 'success')
  assert.deepEqual(await callsOf(root), [['run', 'acc3'], ['run', 'main']])
})

test('不存在的账号直接拒绝，不启动任何进程', async t => {
  const { root, service } = await makeService(t, ['main'])
  const result = await service.run({ accountIds: ['ghost'], trigger: 'manual' })
  assert.equal(result.code, 'unknown_account')
  assert.deepEqual(result.unknownAccounts, ['ghost'])
  assert.deepEqual(await callsOf(root), [])
  await assert.rejects(readFile(service.stateDir + path.sep + 'state.json', 'utf8'))
})

test('只查状态时同样逐个账号加 --status', async t => {
  const { root, service } = await makeService(t, ['main', 'acc2'])
  await writeSelection(service.stateDir, ['acc2'])
  const result = await service.run({ statusOnly: true, trigger: 'manual' })
  assert.equal(result.code, 'success')
  assert.deepEqual(await callsOf(root), [['run', 'acc2', '--status']])
})

test('单账号失败不影响其余账号，批次结果标记失败', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-multi-fail-'))
  const manager = `import json
import sys
from pathlib import Path
calls = Path(__file__).with_name('calls.jsonl')
with calls.open('a', encoding='utf-8') as handle:
    handle.write(json.dumps(sys.argv[1:], ensure_ascii=False) + '\\n')
if sys.argv[2] == 'acc2':
    print('模拟失败账号', flush=True)
    sys.exit(9)
print('正常账号', flush=True)
`
  await writeFile(path.join(root, 'xmqb_manager.py'), manager)
  await writeFile(path.join(root, 'accounts.json'), JSON.stringify({
    accounts: { main: { port: 9222 }, acc2: { port: 9223 } }, next_port: 9224,
  }))
  const service = new WalletTaskService({ logger }, {
    enabled: false,
    managerDir: root,
    pythonCommand: process.env.XMQB_TEST_PYTHON || 'python',
    dailyTime: '00:00',
    timeZone: 'Asia/Shanghai',
    accountId: '',
    stateDir: path.join(root, 'state'),
    catchUp: true,
    runOnStart: false,
    timeoutMinutes: 1,
  })
  await service.init()
  t.after(() => service.stop())
  const result = await service.run({ trigger: 'manual' })
  assert.equal(result.code, 'process_failed')
  assert.equal(result.ok, false)
  const codes = Object.fromEntries(result.accounts.map(account => [account.id, account.code]))
  assert.equal(codes.main, 'success')
  assert.equal(codes.acc2, 'process_failed')
  assert.deepEqual(await callsOf(root), [['run', 'acc2'], ['run', 'main']])
  const lastLog = await readFile(result.logFile, 'utf8')
  assert.equal(lastLog.includes('--- 结果 ---'), true)
})

test('每日调度按勾选执行一次，并只写一次当天日期', async t => {
  const { root, service } = await makeService(t, ['main', 'acc2'])
  await writeSelection(service.stateDir, ['main'])
  const day = '2026-11-27'
  const first = await service.run({ trigger: 'schedule', scheduledDate: day })
  assert.equal(first.code, 'success')
  assert.equal(service.state.lastAttemptDate, day)
  const second = await service.run({ trigger: 'schedule', scheduledDate: day })
  assert.equal(second.code, 'already_attempted')
  assert.deepEqual(await callsOf(root), [['run', 'main']])
})

test('账号管理：写入勾选后状态查询反映实际计划账号', async t => {
  const { service } = await makeService(t, ['main', 'acc2', 'acc3'])
  await service.saveSelection(['acc3'])
  const status = await service.status()
  assert.deepEqual(status.accounts.map(account => account.id), ['acc2', 'acc3', 'main'])
  assert.deepEqual(status.selection, ['acc3'])
  assert.deepEqual(status.plannedAccounts, ['acc3'])
  await service.saveSelection([])
  const all = await service.status()
  assert.deepEqual(all.plannedAccounts, ['acc2', 'acc3', 'main'])
})

test('互斥拒绝不会把正在运行的那次标志清掉', async t => {
  const { service } = await makeService(t, ['slowacc'])
  const first = service.run({ trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(service.running, true)

  const second = await service.run({ trigger: 'manual' })
  assert.equal(second.code, 'already_running')
  // 关键：被拒绝的那次不能把第一次的 running 复位，否则会放开第三个并发任务。
  assert.equal(service.running, true)

  const firstResult = await first
  assert.equal(firstResult.code, 'success')
  assert.equal(service.running, false)
})

test('同一小米账号被登记两次时，只跑最早的一条并回报跳过', async t => {
  const { root, service } = await makeService(t, ['main', 'same1'])
  await mkdir(path.join(root, 'cookies'), { recursive: true })
  for (const id of ['main', 'same1']) {
    await writeFile(
      path.join(root, 'cookies', `${id}.json`),
      JSON.stringify({ cUserId: 'one-xiaomi-user', jrairstar_serviceToken: 'x' }),
    )
  }
  const result = await service.run({ trigger: 'manual' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.skippedDuplicates, [{ id: 'same1', duplicateOf: 'main' }])
  assert.match(result.message, /跳过重复账号/)
  assert.deepEqual(await callsOf(root), [['run', 'main']])
  // 状态里也能看到重复标记，下次打开设置页还能提示删号。
  const status = await service.status()
  assert.deepEqual(status.duplicates, { same1: 'main' })
})

test('计划账号全是重复条目时，仍然只跑第一条而不是退化成跑全部', async t => {
  const { root, service } = await makeService(t, ['main', 'same1'])
  await mkdir(path.join(root, 'cookies'), { recursive: true })
  for (const id of ['main', 'same1']) {
    await writeFile(
      path.join(root, 'cookies', `${id}.json`),
      JSON.stringify({ cUserId: 'one-xiaomi-user', jrairstar_serviceToken: 'x' }),
    )
  }
  await writeSelection(service.stateDir, ['same1'])
  const result = await service.run({ trigger: 'manual' })
  assert.equal(result.ok, true)
  assert.equal(result.skippedDuplicates, undefined)
  assert.deepEqual(await callsOf(root), [['run', 'same1']])
})
