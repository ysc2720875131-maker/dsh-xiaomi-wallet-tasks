import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  describeInterpreter,
  discoverInstallPaths,
  interpreterCandidates,
  probeInterpreter,
  resolveInterpreter,
  versionRank,
} from '../lib/python.js'
import { WalletTaskService } from '../lib/service.js'

const logger = { info() {}, warn() {} }
const PYTHON = process.env.XMQB_TEST_PYTHON || 'python'

const FAKE_MANAGER = `import json
import sys
from pathlib import Path
calls = Path(__file__).with_name('calls.jsonl')
with calls.open('a', encoding='utf-8') as handle:
    handle.write(json.dumps(sys.argv[1:]) + '\\n')
print('账号任务完成', flush=True)
`

/** 假装是缺 requests 的 Python：打印 Traceback 后以 1 退出。 */
const MISSING_REQUESTS = `import sys
print("Traceback (most recent call last):", flush=True)
print("ModuleNotFoundError: No module named 'requests'", flush=True)
sys.exit(1)
`

test('版本名排序：Python310 高于 Python39，Python3.13 最高', () => {
  assert.equal(versionRank('Python310'), 310)
  assert.equal(versionRank('Python39'), 309)
  assert.equal(versionRank('Python3.13'), 313)
  assert.ok(versionRank('Python3.13') > versionRank('Python310'))
  assert.equal(versionRank('not-python'), 0)
})

test('候选顺序：显式路径优先，其后是 PATH 名字、py -3 与安装路径，且去重', () => {
  const candidates = interpreterCandidates({
    explicit: 'D:\\py\\python.exe',
    platform: 'win32',
    installPaths: ['C:\\Program Files\\Python310\\python.exe'],
  })
  assert.deepEqual(candidates.map(item => item.command), [
    'D:\\py\\python.exe',
    'python',
    'python3',
    'py',
    'C:\\Program Files\\Python310\\python.exe',
  ])
  assert.deepEqual(candidates[3].args, ['-3'])
  assert.deepEqual(candidates.map(item => item.source), ['config', 'path', 'path', 'launcher', 'install'])
})

test('显式配置时 includeAuto=false 只保留用户那一条', () => {
  const candidates = interpreterCandidates({
    explicit: 'D:\\py\\python.exe',
    platform: 'win32',
    installPaths: ['C:\\Program Files\\Python310\\python.exe'],
    includeAuto: false,
  })
  assert.deepEqual(candidates.map(item => item.command), ['D:\\py\\python.exe'])
})

test('默认名（python / python3）视为未指定，走自动候选', () => {
  for (const explicit of ['', 'python', ' python3 ']) {
    const candidates = interpreterCandidates({ explicit, platform: 'win32', includeAuto: false })
    assert.equal(candidates[0].command, 'python')
    assert.equal(candidates.length, 3)
  }
})

test('安装路径枚举：只取存在的 python.exe，并按版本从新到旧', async () => {
  const roots = {
    'C:\\Program Files': [{ name: 'Python39' }, { name: 'Python310' }, { name: 'Common Files' }],
    'C:\\': [{ name: 'Python313' }, { name: 'Windows' }],
  }
  const calls = []
  const paths = await discoverInstallPaths({
    platform: 'win32',
    env: { LOCALAPPDATA: '' },
    listDir: async dir => {
      calls.push(dir)
      return roots[dir] ?? Promise.reject(new Error('nope'))
    },
    exists: async candidate => candidate.endsWith('python.exe'),
  })
  assert.deepEqual(paths, [
    'C:\\Python313\\python.exe',
    'C:\\Program Files\\Python310\\python.exe',
    'C:\\Program Files\\Python39\\python.exe',
  ])
  assert.ok(calls.includes('C:\\Program Files'))
})

test('探测解释器：第一个通过 import requests 的候选胜出', async () => {
  const tried = []
  const resolution = await resolveInterpreter(
    [
      { command: 'bad-python', args: [], source: 'path' },
      { command: 'good-python', args: ['-3'], source: 'install' },
      { command: 'never-python', args: [], source: 'install' },
    ],
    {
      probe: async candidate => {
        tried.push(candidate.command)
        return candidate.command === 'good-python'
      },
    },
  )
  assert.deepEqual(tried, ['bad-python', 'good-python'])
  assert.equal(resolution.resolved, true)
  assert.equal(resolution.command, 'good-python')
  assert.deepEqual(resolution.args, ['-3'])
  assert.equal(resolution.source, 'install')
  assert.equal(resolution.warning, undefined)
})

test('全部候选都不行时退回第一个候选并给出可操作提示', async () => {
  const resolution = await resolveInterpreter(
    [{ command: 'python', args: [], source: 'path' }],
    { probe: async () => false },
  )
  assert.equal(resolution.resolved, false)
  assert.equal(resolution.command, 'python')
  assert.match(resolution.warning, /requests/)
  assert.equal(describeInterpreter(resolution), 'python')
})

test('probeInterpreter：退出码 0 视为可用，启动失败与超时都算不可用', async () => {
  const okSpawn = () => {
    const child = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => child.emit('close', 0))
    return child
  }
  assert.equal(await probeInterpreter({ command: 'python' }, { spawnImpl: okSpawn }), true)

  const badExit = () => {
    const child = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => child.emit('close', 1))
    return child
  }
  assert.equal(await probeInterpreter({ command: 'python' }, { spawnImpl: badExit }), false)

  const spawnError = () => {
    const child = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => child.emit('error', new Error('ENOENT')))
    return child
  }
  assert.equal(await probeInterpreter({ command: 'missing-python' }, { spawnImpl: spawnError }), false)

  const slowClose = () => {
    const child = new EventEmitter()
    child.kill = () => {}
    setTimeout(() => child.emit('close', 0), 60)
    return child
  }
  assert.equal(
    await probeInterpreter({ command: 'python' }, { spawnImpl: slowClose, timeoutMs: 20 }),
    false,
  )
})

async function makeService(t, { configured = '', resolveInterpreter: resolver } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-python-'))
  await writeFile(path.join(root, 'xmqb_manager.py'), FAKE_MANAGER)
  const config = {
    enabled: false,
    managerDir: root,
    pythonCommand: configured,
    pythonArgs: [],
    dailyTime: '00:00',
    timeZone: 'Asia/Shanghai',
    accountId: '',
    stateDir: path.join(root, 'state'),
    catchUp: true,
    runOnStart: false,
    timeoutMinutes: 1,
  }
  const service = new WalletTaskService({ logger }, config, {
    resolveInterpreter: resolver,
    discoverInstallPaths: async () => [],
  })
  await service.init()
  t.after(() => service.stop())
  return { root, config, service }
}

test('ensurePython 把探测结果写回运行时配置，状态里带解释器信息', async t => {
  const { config, service } = await makeService(t, {
    resolveInterpreter: async candidates => ({
      command: candidates[0].command,
      args: candidates[0].args,
      source: candidates[0].source,
      resolved: true,
      checkedAt: '2026-01-01T00:00:00.000Z',
    }),
  })
  const statusBefore = service.status ? await service.status(false) : null
  assert.equal(statusBefore.python.resolved, null)

  const resolution = await service.ensurePython()
  assert.equal(resolution.resolved, true)
  assert.equal(config.pythonCommand, 'python')
  assert.deepEqual(config.pythonArgs, [])

  const status = await service.status(false)
  assert.equal(status.python.resolved, true)
  assert.equal(status.python.display, 'python')
})

test('run 遇到缺少 requests 时自动换解释器并重试一次', async t => {
  const calls = []
  const { root, config, service } = await makeService(t, {
    configured: 'python',
    resolveInterpreter: async () => {
      calls.push('resolve')
      if (calls.length === 1) {
        return {
          command: PYTHON,
          args: ['-c', MISSING_REQUESTS],
          source: 'path',
          resolved: true,
          checkedAt: '2026-01-01T00:00:00.000Z',
        }
      }
      return { command: PYTHON, args: [], source: 'install', resolved: true, checkedAt: '2026-01-01T00:00:00.000Z' }
    },
  })
  const result = await service.run({ trigger: 'manual' })
  assert.equal(calls.length >= 2, true, '缺少 requests 后应重新探测')
  assert.equal(result.pythonRetried, true)
  assert.equal(result.ok, true)
  assert.equal(result.code, 'success')
  assert.equal(config.pythonCommand, PYTHON)
  assert.deepEqual(config.pythonArgs, [])
  assert.ok(root)
})
