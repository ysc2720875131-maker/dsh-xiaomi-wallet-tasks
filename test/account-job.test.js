import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WalletTaskService } from '../lib/service.js'

const logger = { info() {}, warn() {} }
const PYTHON = process.env.XMQB_TEST_PYTHON || 'python'

/** 假管理器：只实现 add / login 两个子命令，注册表结构与真管理器一致。 */
const FAKE_MANAGER = `import json
import os
import sys
import time

BASE = os.path.dirname(os.path.abspath(sys.argv[0]))
REG = os.path.join(BASE, 'accounts.json')


def load():
    try:
        with open(REG, 'r', encoding='utf-8-sig') as f:
            return json.load(f)
    except Exception:
        return {'accounts': {}, 'next_port': 9222}


def save(reg):
    with open(REG, 'w', encoding='utf-8') as f:
        json.dump(reg, f, ensure_ascii=False, indent=2)


cmd = sys.argv[1]
aid = sys.argv[2]
reg = load()
if cmd == 'add':
    note = sys.argv[3] if len(sys.argv) > 3 else ''
    if aid.startswith('slow'):
        # 用于验证插件卸载时会中断正在跑的账号操作。
        time.sleep(10)
    if aid.startswith('fail'):
        print('[*] 启动浏览器...', flush=True)
        print('❌ 抓不到 cookie，登录超时', flush=True)
        sys.exit(0)
    if aid in reg['accounts']:
        print('❌ 账号 %s 已存在，用 login 命令重新登录' % aid, flush=True)
        sys.exit(0)
    port = reg.get('next_port', 9222)
    reg['accounts'][aid] = {'port': port, 'note': note, 'created': time.strftime('%Y-%m-%d %H:%M')}
    reg['next_port'] = port + 1
    save(reg)
    # 模拟管理器抓到的凭证：same* 开头的账号共用同一个小米身份，用于重复检测。
    cookies = os.path.join(BASE, 'cookies')
    os.makedirs(cookies, exist_ok=True)
    cuser = 'shared-user' if aid.startswith('same') else 'user-%s' % aid
    with open(os.path.join(cookies, aid + '.json'), 'w', encoding='utf-8') as handle:
        json.dump({'cUserId': cuser, 'jrairstar_serviceToken': 'fake-token-secret'}, handle)
    print('[*] 账号 %s 分配到端口 %d，启动浏览器...' % (aid, port), flush=True)
    print('✅ 账号 %s 登录成功：余额 30.00 天' % aid, flush=True)
    print('cUserId=fake-user-secret; jrairstar_serviceToken=fake-token-secret', flush=True)
elif cmd == 'login':
    if aid not in reg['accounts']:
        print('❌ 账号不存在：%s' % aid, flush=True)
        sys.exit(0)
    print('✅ 账号 %s 重新登录成功：余额 30.00 天' % aid, flush=True)
else:
    print('unsupported: %s' % cmd, flush=True)
    sys.exit(2)
`

async function makeService(t, { accounts = null } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-job-'))
  await writeFile(path.join(root, 'xmqb_manager.py'), FAKE_MANAGER)
  await mkdir(path.join(root, 'cookies'), { recursive: true })
  await mkdir(path.join(root, 'profiles'), { recursive: true })
  if (accounts) {
    await writeFile(path.join(root, 'accounts.json'), JSON.stringify(accounts, null, 2))
  }
  const config = {
    enabled: false,
    managerDir: root,
    pythonCommand: PYTHON,
    pythonArgs: [],
    dailyTime: '00:00',
    timeZone: 'Asia/Shanghai',
    accountId: '',
    stateDir: path.join(root, 'state'),
    catchUp: true,
    runOnStart: false,
    timeoutMinutes: 1,
  }
  const service = new WalletTaskService({ logger }, config, { discoverInstallPaths: async () => [] })
  await service.init()
  t.after(() => service.stop())
  return { root, config, service }
}

async function exists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function waitJob(service, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const info = service.accountJobInfo()
    if (info && info.status === 'done') return info
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error('账号操作在 8 秒内没有结束')
}

test('新增账号：后台跑管理器 add，成功后账号进注册表并自动勾选', async t => {
  const { root, service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222, note: '主账号' } }, next_port: 9223 },
  })
  await service.saveSelection(['main'])
  const start = await service.startAccountJob({ kind: 'add', id: 'acc2', note: '第二个号' })
  assert.equal(start.ok, true)
  assert.equal(start.status, 'running')

  const job = await waitJob(service)
  assert.equal(job.ok, true)
  assert.equal(job.code, 'success')
  assert.equal(job.kind, 'add')
  assert.equal(job.id, 'acc2')
  assert.match(job.outputTail, /登录成功/)
  // 输出里的凭证被脱敏。
  assert.equal(job.outputTail.includes('fake-token-secret'), false)
  assert.match(job.outputTail, /jrairstar_serviceToken=\[REDACTED\]/)

  const saved = JSON.parse(await readFile(path.join(root, 'accounts.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.accounts).sort(), ['acc2', 'main'])
  assert.equal(saved.accounts.acc2.note, '第二个号')
  assert.equal(saved.next_port, 9224)
  assert.deepEqual(await service.readSelection(), ['main', 'acc2'])
})

test('新增账号：重复 ID 时直接拒绝，不启动进程', async t => {
  const { service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  const start = await service.startAccountJob({ kind: 'add', id: 'main', note: '' })
  assert.equal(start.ok, false)
  assert.equal(start.code, 'already_exists')
  assert.equal(service.accountJobInfo(), null)
})

test('新增账号：管理器用 ❌ 标记失败时，退出码是 0 也算失败', async t => {
  const { service } = await makeService(t, {
    accounts: { accounts: {}, next_port: 9222 },
  })
  await service.startAccountJob({ kind: 'add', id: 'failacc', note: '' })
  const job = await waitJob(service)
  assert.equal(job.ok, false)
  assert.equal(job.code, 'process_failed')
  assert.match(job.outputTail, /抓不到 cookie/)
})

test('账号操作互斥：上一个还在跑时第二个直接被拒绝', async t => {
  const { service } = await makeService(t, {
    accounts: { accounts: {}, next_port: 9222 },
  })
  await service.startAccountJob({ kind: 'add', id: 'acc2', note: '' })
  const second = await service.startAccountJob({ kind: 'add', id: 'acc3', note: '' })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'already_running')
  await waitJob(service)
  // 前一个结束后可以继续加。
  const third = await service.startAccountJob({ kind: 'add', id: 'acc3', note: '' })
  assert.equal(third.ok, true)
  const job = await waitJob(service)
  assert.equal(job.ok, true)
  assert.equal(job.id, 'acc3')
})

test('重新登录：不存在账号拒绝，存在账号可重新抓凭证', async t => {
  const { service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  const missing = await service.startAccountJob({ kind: 'login', id: 'ghost' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'unknown_account')

  const start = await service.startAccountJob({ kind: 'login', id: 'main' })
  assert.equal(start.ok, true)
  const job = await waitJob(service)
  assert.equal(job.ok, true)
  assert.match(job.outputTail, /重新登录成功/)
})

test('新增账号：同一小米账号重复新增会被硬拦截并回滚（不再留重复条目）', async t => {
  const { root, service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222, note: '主账号' } }, next_port: 9223 },
  })
  await writeFile(path.join(root, 'cookies', 'main.json'), JSON.stringify({ cUserId: 'shared-user', jrairstar_serviceToken: 'x' }))

  await service.startAccountJob({ kind: 'add', id: 'same1', note: '' })
  const job = await waitJob(service)
  assert.equal(job.ok, false)
  assert.equal(job.code, 'duplicate_account')
  assert.equal(job.duplicateOf, 'main')
  // 注册表回滚：不留空壳/重复条目。
  assert.equal(job.rolledBack, true)
  const saved = JSON.parse(await readFile(path.join(root, 'accounts.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.accounts), ['main'])
  // 抓到的重复凭证也一并删掉，避免下次复用。
  assert.equal(await exists(path.join(root, 'cookies', 'same1.json')), false)
  // 状态里不应再出现重复项。
  assert.deepEqual((await service.status(false)).duplicates, {})
})

test('新增账号：allowDuplicateAccounts 打开时只提示不拦截', async t => {
  const { root, config } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222, note: '主账号' } }, next_port: 9223 },
  })
  config.allowDuplicateAccounts = true
  await writeFile(path.join(root, 'cookies', 'main.json'), JSON.stringify({ cUserId: 'shared-user', jrairstar_serviceToken: 'x' }))
  const service = new WalletTaskService({ logger }, config, { discoverInstallPaths: async () => [] })
  await service.init()
  t.after(() => service.stop())

  await service.startAccountJob({ kind: 'add', id: 'same2', note: '' })
  const job = await waitJob(service)
  assert.equal(job.ok, true)
  assert.equal(job.duplicateOf, 'main')
  assert.match(job.autoNote, /^小米账号 [0-9a-f]{8}$/)
  const saved = JSON.parse(await readFile(path.join(root, 'accounts.json'), 'utf8'))
  assert.equal(saved.accounts.same2.note, job.autoNote)
  // 备注里不能出现原始 cUserId。
  assert.equal(JSON.stringify(saved).includes('shared-user'), false)
})

test('改备注：写进 accounts.json 并回显，未知账号被拒绝', async t => {
  const { root, service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222, note: '主账号' } }, next_port: 9223 },
  })
  const ok = await service.renameAccount({ id: 'main', note: '张三的号' })
  assert.equal(ok.ok, true)
  assert.equal(ok.note, '张三的号')
  const saved = JSON.parse(await readFile(path.join(root, 'accounts.json'), 'utf8'))
  assert.equal(saved.accounts.main.note, '张三的号')
  assert.equal(saved.next_port, 9223)

  const missing = await service.renameAccount({ id: 'ghost', note: 'x' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'unknown_account')
})

test('删除账号：摘掉注册表条目、清掉勾选，可选清理本地凭证', async t => {
  const { root, service } = await makeService(t, {
    accounts: {
      accounts: { main: { port: 9222, note: '主账号' }, acc2: { port: 9223, note: '' } },
      next_port: 9224,
    },
  })
  await service.saveSelection(['main', 'acc2'])
  await writeFile(path.join(root, 'cookies', 'acc2.json'), '{"cUserId":"x"}')
  await mkdir(path.join(root, 'profiles', 'acc2'), { recursive: true })
  await writeFile(path.join(root, 'profiles', 'acc2', 'Preferences'), '{}')

  const result = await service.removeAccount({ id: 'acc2', purge: true })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'removed')
  assert.deepEqual(result.purged.map(item => item.split(path.sep).join('/')).sort(), ['cookies/acc2.json', 'profiles/acc2'].sort())
  assert.equal(result.selectionUpdated, true)
  assert.deepEqual(await service.readSelection(), ['main'])

  const saved = JSON.parse(await readFile(path.join(root, 'accounts.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.accounts), ['main'])
  assert.equal(saved.next_port, 9224)

  const accounts = await service.listAccounts()
  assert.deepEqual(accounts.map(account => account.id), ['main'])
})

test('删除账号：不存在时报错；有任务在跑时拒绝', async t => {
  const { service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  const missing = await service.removeAccount({ id: 'ghost' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'unknown_account')

  await service.startAccountJob({ kind: 'login', id: 'main' })
  const blocked = await service.removeAccount({ id: 'main' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'already_running')
  await waitJob(service)
  const after = await service.removeAccount({ id: 'main' })
  assert.equal(after.ok, true)
})

test('并发扫码：两个请求同时进来时只放行一个，不会开两个 Chrome', async t => {
  const { root, service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  // 不 await 第一个：第二个在最开始那次同步互斥判定上就应该被挡下。
  const first = service.startAccountJob({ kind: 'add', id: 'acc2', note: '' })
  const second = await service.startAccountJob({ kind: 'add', id: 'acc3', note: '' })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'already_running')

  const started = await first
  assert.equal(started.ok, true)
  const job = await waitJob(service)
  assert.equal(job.ok, true)
  assert.equal(job.id, 'acc2')
  const saved = JSON.parse(await readFile(path.join(root, 'accounts.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.accounts).sort(), ['acc2', 'main'])
})

test('有账号操作在跑时，手动/定时执行直接拒绝，不会去抢同一个 CDP 端口', async t => {
  const { service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  await service.startAccountJob({ kind: 'login', id: 'main' })
  const rejected = await service.run({ trigger: 'manual' })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'already_running')
  assert.match(rejected.message, /扫码/)
  // 拒绝时不应该落 lastRun。
  assert.equal(service.state.lastRun, null)
  await waitJob(service)
})

test('插件卸载时，正在跑的账号操作会被中断', async t => {
  const { service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  await service.startAccountJob({ kind: 'add', id: 'slow1', note: '' })
  await new Promise(resolve => setTimeout(resolve, 900))
  service.stop()
  const started = Date.now()
  while (Date.now() - started < 8000) {
    const info = service.accountJobInfo()
    if (info && info.status === 'done') {
      assert.equal(info.ok, false)
      assert.match(String(info.code), /cancelled|process_failed|spawn_error/)
      return
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('插件卸载后账号操作没有被中断')
})

test('新增账号前会清掉上次会话残留，避免新账号一开就“已登录”', async t => {
  const { root, service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  // 模拟上一次没删干净：acc2 不在注册表，但 cookie 与 profile 还在（指纹是旧号）。
  await writeFile(path.join(root, 'cookies', 'acc2.json'), JSON.stringify({ cUserId: 'shared-user' }))
  await mkdir(path.join(root, 'profiles', 'acc2'), { recursive: true })
  await writeFile(path.join(root, 'profiles', 'acc2', 'Preferences'), '{}')

  const start = await service.startAccountJob({ kind: 'add', id: 'acc2', note: '' })
  assert.equal(start.ok, true)
  const job = await waitJob(service)
  assert.equal(job.ok, true)
  // 清场记录进 job：说明残留 cookie/profile 确实被删过一次。
  assert.equal(job.clearedFiles.includes('cookies\\acc2.json'), true)
  assert.equal(job.clearedFiles.includes('profiles\\acc2'), true)
  // 抓到的凭证是这次登录的账号，而不是残留里的旧身份。
  const saved = JSON.parse(await readFile(path.join(root, 'cookies', 'acc2.json'), 'utf8'))
  assert.equal(saved.cUserId, 'user-acc2')
  assert.deepEqual(await service.duplicateAccounts(), {})
})

test('重新登录只关浏览器、保留 profile 登录态', async t => {
  const { root, service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  await mkdir(path.join(root, 'profiles', 'main'), { recursive: true })
  await writeFile(path.join(root, 'profiles', 'main', 'Preferences'), '{}')

  const start = await service.startAccountJob({ kind: 'login', id: 'main' })
  assert.equal(start.ok, true)
  const job = await waitJob(service)
  assert.equal(job.ok, true)
  assert.equal(await exists(path.join(root, 'profiles', 'main', 'Preferences')), true)
})

test('新增失败会回滚注册表，不留下没有凭证的空壳账号', async t => {
  const { root, service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  await service.startAccountJob({ kind: 'add', id: 'failacc', note: '' })
  const job = await waitJob(service)
  assert.equal(job.ok, false)
  assert.equal(job.rolledBack, true)
  const saved = JSON.parse(await readFile(path.join(root, 'accounts.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.accounts), ['main'])
})

test('取消扫码：立刻结束 job 并标记为 cancelled', async t => {
  const { service } = await makeService(t, {
    accounts: { accounts: { main: { port: 9222 } }, next_port: 9223 },
  })
  await service.startAccountJob({ kind: 'add', id: 'slow1', note: '' })
  await new Promise(resolve => setTimeout(resolve, 900))
  const cancelled = service.cancelAccountJob()
  assert.equal(cancelled.ok, true)
  const job = await waitJob(service)
  assert.equal(job.ok, false)
  assert.equal(job.code, 'cancelled')

  // 没有任务时再取消要明确拒绝。
  const again = service.cancelAccountJob()
  assert.equal(again.ok, false)
  assert.equal(again.code, 'no_job')
})
