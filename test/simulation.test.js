import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WalletTaskService } from '../lib/service.js'

const logger = { info() {}, warn() {} }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function harness(t, behavior = {}, overrides = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-simulation-'))
  const files = {
    count: path.join(root, 'count.txt'),
    args: path.join(root, 'args.json'),
    pid: path.join(root, 'child.pid'),
    heartbeat: path.join(root, 'heartbeat.txt'),
  }
  const managerScript = path.join(root, 'xmqb_manager.py')
  await writeFile(managerScript, `import json
import subprocess
import sys
import time
from pathlib import Path
behavior = json.loads(${JSON.stringify(JSON.stringify(behavior))})
files = json.loads(${JSON.stringify(JSON.stringify(files))})
count_file = Path(files['count'])
count = int(count_file.read_text(encoding='utf-8')) if count_file.exists() else 0
count_file.write_text(str(count + 1), encoding='utf-8')
Path(files['args']).write_text(json.dumps(sys.argv[1:]), encoding='utf-8')
if behavior.get('childHeartbeat'):
    child_code = "import time\\nfrom pathlib import Path\\np = Path(" + repr(files['heartbeat']) + ")\\nwhile True:\\n    with p.open('a') as f: f.write('x')\\n    time.sleep(0.05)\\n"
    child = subprocess.Popen([sys.executable, '-c', child_code], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    Path(files['pid']).write_text(str(child.pid), encoding='utf-8')
if behavior.get('output'):
    sys.stdout.write(behavior['output'])
    sys.stdout.flush()
if behavior.get('splitUtf8'):
    data = behavior['splitUtf8'].encode('utf-8')
    sys.stdout.buffer.write(data[:1])
    sys.stdout.buffer.flush()
    time.sleep(0.04)
    sys.stdout.buffer.write(data[1:])
    sys.stdout.buffer.flush()
if behavior.get('delayMs'):
    time.sleep(behavior['delayMs'] / 1000)
sys.exit(behavior.get('exitCode', 0))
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
    ...overrides,
  }
  const service = new WalletTaskService({ logger }, config)
  await service.init()
  t.after(async () => {
    service.stop()
    try {
      const pid = Number(await readFile(files.pid, 'utf8'))
      process.kill(pid, 'SIGKILL')
    } catch {}
  })
  return { root, files, service }
}

test('模拟每日补跑：自动执行一次，当天第二次调度不重复', async t => {
  const { service, files } = await harness(t, { output: '浏览任务完成\n' })
  await service.tick()
  assert.equal(service.state.lastRun.code, 'success')
  assert.equal(service.state.lastRun.trigger, 'schedule')
  assert.equal(await readFile(files.count, 'utf8'), '1')
  const attemptDate = service.state.lastAttemptDate
  await service.tick()
  assert.equal(await readFile(files.count, 'utf8'), '1')
  assert.equal(service.state.lastAttemptDate, attemptDate)
})

test('模拟并发：第二个请求被拦截，不产生重复进程', async t => {
  const { service, files } = await harness(t, { output: '执行中\n', delayMs: 250 })
  const first = service.run({ trigger: 'manual' })
  const second = await service.run({ trigger: 'manual' })
  assert.equal(second.code, 'already_running')
  const result = await first
  assert.equal(result.code, 'success')
  assert.equal(await readFile(files.count, 'utf8'), '1')
})

test('模拟只查状态与异常退出', async t => {
  const ok = await harness(t, { output: '余额 30.00 天\n' })
  const status = await ok.service.run({ statusOnly: true })
  assert.equal(status.code, 'success')
  assert.deepEqual(JSON.parse(await readFile(ok.files.args, 'utf8')), [
    'run', '--status',
  ])
  const statusLog = await readFile(status.logFile, 'utf8')
  assert.equal(statusLog.includes('命令参数: ["xmqb_manager.py","run","--status"]'), true)

  const failed = await harness(t, { output: '模拟内部错误\n', exitCode: 7 })
  assert.equal((await failed.service.run()).code, 'process_failed')

  const noAccount = await harness(t, { output: '❌ 没有可用账号\n' })
  assert.equal((await noAccount.service.run()).code, 'process_failed')
})

test('模拟凭证输出：工具结果和原始日志都必须脱敏', async t => {
  const secretOutput = 'cUserId=mock-user-secret; jrairstar_serviceToken=mock-token-secret\n'
  const { service } = await harness(t, { output: secretOutput })
  const result = await service.run()
  assert.equal(result.code, 'success')
  assert.equal(result.outputTail.includes('mock-user-secret'), false)
  assert.equal(result.outputTail.includes('mock-token-secret'), false)
  const rawLog = await readFile(result.logFile, 'utf8')
  assert.equal(rawLog.includes('mock-user-secret'), false)
  assert.equal(rawLog.includes('mock-token-secret'), false)
})

test('模拟 UTF-8 中文跨数据块输出，不应出现乱码', async t => {
  const text = '浏览任务完成，获得 0.34 天奖励'
  const { service } = await harness(t, { splitUtf8: text })
  const result = await service.run()
  assert.equal(result.code, 'success')
  assert.equal(result.outputTail.includes(text), true)
})

test('模拟超时：返回 timeout，且管理器的子进程也被清理', async t => {
  const { service, files } = await harness(
    t,
    { output: '模拟长任务\n', delayMs: 10_000, childHeartbeat: true },
    { timeoutMinutes: 0.01 },
  )
  const result = await service.run()
  assert.equal(result.code, 'timeout')
  await wait(150)
  const before = (await stat(files.heartbeat)).size
  await wait(250)
  const after = (await stat(files.heartbeat)).size
  assert.equal(after, before, '超时后心跳仍在增长，说明子进程残留')
})
