import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WalletTaskService } from '../lib/service.js'
import { registerWebRoutes, WEB_BASE } from '../lib/web.js'
import { readSelection } from '../lib/accounts.js'

const logger = { info() {}, warn() {} }

const FAKE_MANAGER = `import json
import sys
from pathlib import Path
calls = Path(__file__).with_name('calls.jsonl')
with calls.open('a', encoding='utf-8') as handle:
    handle.write(json.dumps(sys.argv[1:], ensure_ascii=False) + '\\n')
print('余额 30.00 天', flush=True)
`

function makeRequest(method, body, origin) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  return {
    method,
    headers: origin ? { origin } : {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

function makeResponse() {
  const state = { status: null, headers: null, body: '' }
  return {
    state,
    writeHead(status, headers) {
      state.status = status
      state.headers = headers
    },
    end(body) {
      state.body = body
    },
    json() {
      return JSON.parse(state.body)
    },
  }
}

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-web-'))
  await writeFile(path.join(root, 'xmqb_manager.py'), FAKE_MANAGER)
  await writeFile(path.join(root, 'accounts.json'), JSON.stringify({
    accounts: { main: { port: 9222, note: '主账号' }, acc2: { port: 9223 } },
    next_port: 9224,
  }))
  const service = new WalletTaskService({ logger }, {
    enabled: false,
    managerDir: root,
    pythonCommand: process.env.XMQB_TEST_PYTHON || 'python',
    dailyTime: '08:00',
    timeZone: 'Asia/Shanghai',
    accountId: '',
    stateDir: path.join(root, 'state'),
    catchUp: true,
    runOnStart: false,
    timeoutMinutes: 1,
  })
  await service.init()
  t.after(() => service.stop())
  const routes = new Map()
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }
  const dispose = registerWebRoutes(ctx, service)
  return { root, service, routes, dispose }
}

test('注册十条设置页路由，并返回 path/kind', async t => {
  const { routes, dispose } = await setup(t)
  assert.deepEqual([...routes.keys()].sort(), [
    `${WEB_BASE}/accounts/add`,
    `${WEB_BASE}/accounts/cancel`,
    `${WEB_BASE}/accounts/login`,
    `${WEB_BASE}/accounts/note`,
    `${WEB_BASE}/accounts/remove`,
    `${WEB_BASE}/log`,
    `${WEB_BASE}/python`,
    `${WEB_BASE}/run`,
    `${WEB_BASE}/selection`,
    `${WEB_BASE}/state`,
  ])
  for (const route of routes.values()) assert.equal(route.kind, 'exact')
  dispose()
  assert.equal(routes.size, 0)
})

test('POST /accounts/note 改备注并回显面板状态', async t => {
  const { routes } = await setup(t)
  const res = makeResponse()
  await routes.get(`${WEB_BASE}/accounts/note`).handler(makeRequest('POST', { id: 'main', note: '老王的号' }), res)
  assert.equal(res.state.status, 200)
  const payload = res.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.note, '老王的号')
  const main = payload.panel.accounts.find(item => item.id === 'main')
  assert.equal(main.note, '老王的号')

  const long = makeResponse()
  await routes.get(`${WEB_BASE}/accounts/note`).handler(makeRequest('POST', { id: 'main', note: '备'.repeat(41) }), long)
  assert.equal(long.state.status, 400)

  const ghost = makeResponse()
  await routes.get(`${WEB_BASE}/accounts/note`).handler(makeRequest('POST', { id: 'ghost', note: 'x' }), ghost)
  assert.equal(ghost.state.status, 400)
  assert.equal(ghost.json().code, 'unknown_account')
})

test('POST /accounts/add 启动扫码新增，返回运行中的 job', async t => {
  const { routes } = await setup(t)
  const res = makeResponse()
  await routes.get(`${WEB_BASE}/accounts/add`).handler(makeRequest('POST', { id: 'acc3', note: '第三个号' }), res)
  assert.equal(res.state.status, 200)
  const payload = res.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.job.status, 'running')
  assert.equal(payload.job.id, 'acc3')
})

test('POST /accounts/add 校验账号 ID 与备注长度', async t => {
  const { routes } = await setup(t)
  const bad = makeResponse()
  await routes.get(`${WEB_BASE}/accounts/add`).handler(makeRequest('POST', { id: '-oops' }), bad)
  assert.equal(bad.state.status, 400)
  assert.match(bad.json().error, /只能包含字母、数字/)

  const longNote = makeResponse()
  await routes.get(`${WEB_BASE}/accounts/add`).handler(
    makeRequest('POST', { id: 'acc9', note: '备'.repeat(41) }),
    longNote,
  )
  assert.equal(longNote.state.status, 400)
  assert.match(longNote.json().error, /最多 40 个字符/)
})

test('POST /accounts/remove 必须显式确认', async t => {
  const { routes } = await setup(t)
  const noConfirm = makeResponse()
  await routes.get(`${WEB_BASE}/accounts/remove`).handler(makeRequest('POST', { id: 'acc2' }), noConfirm)
  assert.equal(noConfirm.state.status, 400)
  assert.match(noConfirm.json().error, /confirm/)

  const ok = makeResponse()
  await routes.get(`${WEB_BASE}/accounts/remove`).handler(
    makeRequest('POST', { id: 'acc2', confirm: true, purge: true }),
    ok,
  )
  assert.equal(ok.state.status, 200)
  const payload = ok.json()
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.panel.accounts.map(account => account.id), ['main'])
})

test('POST /accounts/login 拒绝不存在的账号', async t => {
  const { routes } = await setup(t)
  const res = makeResponse()
  await routes.get(`${WEB_BASE}/accounts/login`).handler(makeRequest('POST', { id: 'ghost' }), res)
  assert.equal(res.state.status, 400)
  assert.equal(res.json().code, 'unknown_account')
})

test('POST /python 强制重新探测解释器并回写状态', async t => {
  const { routes, service } = await setup(t)
  const res = makeResponse()
  await routes.get(`${WEB_BASE}/python`).handler(makeRequest('POST', {}), res)
  assert.equal(res.state.status, 200)
  const payload = res.json()
  assert.equal(payload.ok, true)
  assert.equal(typeof payload.python.command, 'string')
  assert.equal(payload.python.resolved, true)
  const state = await service.status(false)
  assert.equal(state.python.resolved, true)
})

test('GET /state 返回账号、勾选和上次结果，不含凭证', async t => {
  const { routes } = await setup(t)
  const res = makeResponse()
  await routes.get(`${WEB_BASE}/state`).handler(makeRequest('GET'), res)
  assert.equal(res.state.status, 200)
  const body = res.json()
  assert.equal(body.ok, true)
  assert.deepEqual(body.accounts.map(account => account.id), ['acc2', 'main'])
  assert.deepEqual(body.selection, [])
  assert.deepEqual(body.plannedAccounts, ['acc2', 'main'])
  assert.equal(body.managerReady, true)
  assert.equal(typeof body.logDir, 'string')
  const text = JSON.stringify(body)
  for (const key of ['cUserId', 'jrairstar_serviceToken', 'passToken']) {
    assert.equal(text.includes(key), false)
  }
})

test('POST /selection 只接受注册表里存在的账号', async t => {
  const { routes, service, root } = await setup(t)
  const res = makeResponse()
  await routes.get(`${WEB_BASE}/selection`).handler(
    makeRequest('POST', { selected: ['main', 'ghost', 42] }),
    res,
  )
  assert.equal(res.state.status, 200)
  assert.deepEqual(res.json().selection, ['main'])
  assert.deepEqual(await readSelection(service.stateDir), ['main'])

  const bad = makeResponse()
  await routes.get(`${WEB_BASE}/selection`).handler(makeRequest('POST', { selected: 'main' }), bad)
  assert.equal(bad.state.status, 400)
  assert.equal(typeof root, 'string')
})

test('POST /run 只跑勾选账号，并把结果回给页面', async t => {
  const { routes, service, root } = await setup(t)
  await service.saveSelection(['acc2'])
  const res = makeResponse()
  await routes.get(`${WEB_BASE}/run`).handler(
    makeRequest('POST', { status_only: false }),
    res,
  )
  const body = res.json()
  assert.equal(res.state.status, 200)
  assert.equal(body.code, 'success')
  assert.deepEqual(body.accounts.map(account => account.id), ['acc2'])
  const calls = (await import('node:fs/promises')).readFile(path.join(root, 'calls.jsonl'), 'utf8')
  assert.deepEqual((await calls).trim().split('\n').map(line => JSON.parse(line)), [['run', 'acc2']])
})

test('GET /log 返回脱敏日志尾部', async t => {
  const { routes, service } = await setup(t)
  await service.saveSelection(['main'])
  await service.run({ trigger: 'manual' })
  const res = makeResponse()
  await routes.get(`${WEB_BASE}/log`).handler(makeRequest('GET'), res)
  const body = res.json()
  assert.equal(res.state.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.logTail.includes('余额 30.00 天'), true)
})

test('方法、来源与请求体校验', async t => {
  const { routes } = await setup(t)
  const wrongMethod = makeResponse()
  await routes.get(`${WEB_BASE}/run`).handler(makeRequest('GET'), wrongMethod)
  assert.equal(wrongMethod.state.status, 405)

  const wrongOrigin = makeResponse()
  await routes.get(`${WEB_BASE}/state`).handler(makeRequest('GET', undefined, 'https://evil.example'), wrongOrigin)
  assert.equal(wrongOrigin.state.status, 403)

  const localOrigin = makeResponse()
  await routes.get(`${WEB_BASE}/state`).handler(makeRequest('GET', undefined, 'http://127.0.0.1:3000'), localOrigin)
  assert.equal(localOrigin.state.status, 200)

  const badJson = makeResponse()
  await routes.get(`${WEB_BASE}/run`).handler(makeRequest('POST', undefined), badJson)
  assert.equal(badJson.state.status, 200)
})
