import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WalletTaskService } from '../lib/service.js'

const logger = { info() {}, warn() {} }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function makeService(t, delayMs = 0) {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-reliability-'))
  const countFile = path.join(root, 'count.txt')
  const managerScript = path.join(root, 'xmqb_manager.py')
  await writeFile(managerScript, `import sys
import time
from pathlib import Path
file = Path(${JSON.stringify(countFile)})
count = int(file.read_text(encoding='utf-8')) if file.exists() else 0
file.write_text(str(count + 1), encoding='utf-8')
print('模拟执行成功', flush=True)
time.sleep(${Number(delayMs)} / 1000)
`)
  const config = {
    enabled: true,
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
  return { root, config, countFile, service }
}

test('跨实例磁盘锁：并发互斥，共享状态阻止随后重复补跑', async t => {
  const { config, countFile, service: first } = await makeService(t, 350)
  const second = new WalletTaskService({ logger }, config)
  await second.init()
  t.after(() => second.stop())
  const day = '2026-11-27'
  const running = first.run({ trigger: 'schedule', scheduledDate: day })
  await wait(80)
  const secondRun = second.run({ trigger: 'schedule', scheduledDate: day })
  const [firstResult, conflict] = await Promise.all([running, secondRun])
  assert.equal(firstResult.code, 'success')
  assert.ok(
    ['already_running', 'already_attempted'].includes(conflict.code),
    `第二个请求应被磁盘锁或共享状态拦截，实际为 ${conflict.code}`,
  )
  const duplicate = await second.run({ trigger: 'schedule', scheduledDate: day })
  assert.equal(duplicate.code, 'already_attempted')
  assert.equal(await readFile(countFile, 'utf8'), '1')
  await assert.rejects(access(first.lockFile), error => error?.code === 'ENOENT')
})

test('状态保存失败：错误字段和中文原因都会进入本次运行日志', async t => {
  const { service } = await makeService(t)
  service.saveState = async () => { throw new Error('模拟状态目录不可写') }
  const result = await service.run({ trigger: 'manual' })
  assert.equal(result.code, 'success')
  assert.equal(result.stateSaveError, '模拟状态目录不可写')
  const log = await readFile(result.logFile, 'utf8')
  assert.equal(log.includes('"stateSaveError": "模拟状态目录不可写"'), true)
})

test('调度日期只在管理器执行结束后保存，不在执行前预写', async t => {
  const { service, countFile } = await makeService(t)
  const saveState = service.saveState.bind(service)
  const countAtSave = []
  service.saveState = async () => {
    countAtSave.push(await readFile(countFile, 'utf8').catch(() => '0'))
    return saveState()
  }
  const day = '2026-11-27'
  const result = await service.run({ trigger: 'schedule', scheduledDate: day })
  assert.equal(result.code, 'success')
  assert.deepEqual(countAtSave, ['1'])
  assert.equal(service.state.lastAttemptDate, day)
})

test('过期锁可被回收，运行结束后正常释放', async t => {
  const { service } = await makeService(t)
  await mkdir(service.stateDir, { recursive: true })
  await writeFile(service.lockFile, JSON.stringify({
    token: 'stale', pid: 999999, hostname: os.hostname(),
    startedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:01:00.000Z',
  }))
  const result = await service.run()
  assert.equal(result.code, 'success')
  await assert.rejects(access(service.lockFile), error => error?.code === 'ENOENT')
})
