import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

function runNode(script, config) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, JSON.stringify(config)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', code => {
      if (code !== 0) return reject(new Error(`worker exit=${code}: ${stderr}`))
      resolve(JSON.parse(stdout))
    })
  })
}

test('真实双进程竞争同一 manager.lock，最终只执行一次', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-cross-process-'))
  const countFile = path.join(root, 'count.txt')
  const managerScript = path.join(root, 'xmqb_manager.py')
  const worker = path.join(root, 'worker.mjs')
  await writeFile(managerScript, `import time
from pathlib import Path
file = Path(${JSON.stringify(countFile)})
count = int(file.read_text(encoding='utf-8')) if file.exists() else 0
file.write_text(str(count + 1), encoding='utf-8')
print('跨进程模拟执行', flush=True)
time.sleep(0.4)
`)
  const serviceUrl = new URL('../lib/service.js', import.meta.url).href
  await writeFile(worker, `import { WalletTaskService } from ${JSON.stringify(serviceUrl)}
const service = new WalletTaskService({ logger: { info() {}, warn() {} } }, JSON.parse(process.argv[2]))
await service.init()
const result = await service.run({ trigger: 'schedule', scheduledDate: '2026-11-27' })
process.stdout.write(JSON.stringify(result))
service.stop()
`)
  const config = {
    enabled: false,
    managerDir: root,
    pythonCommand: process.env.XMQB_TEST_PYTHON || 'python',
    dailyTime: '00:00',
    timeZone: 'Asia/Shanghai',
    accountId: '',
    stateDir: path.join(root, 'shared-state'),
    catchUp: true,
    runOnStart: false,
    timeoutMinutes: 1,
  }
  const results = await Promise.all([runNode(worker, config), runNode(worker, config)])
  assert.equal(results.filter(item => item.code === 'success').length, 1)
  assert.equal(results.filter(item => item.code === 'already_running' || item.code === 'already_attempted').length, 1)
  assert.equal(await readFile(countFile, 'utf8'), '1')
  const saved = JSON.parse(await readFile(path.join(config.stateDir, 'state.json'), 'utf8'))
  assert.equal(saved.lastAttemptDate, '2026-11-27')
  await assert.rejects(access(path.join(config.stateDir, 'manager.lock')), error => error?.code === 'ENOENT')
})
