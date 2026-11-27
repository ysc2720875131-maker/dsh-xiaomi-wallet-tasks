import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  findDuplicateAccounts,
  identityFingerprint,
  nextFreePort,
  normalizeAccountIds,
  purgeAccountFiles,
  readAccountFingerprints,
  readAccounts,
  readSelection,
  removeAccountFromRegistry,
  resolveTargets,
  safeAccountFileName,
  updateAccountNote,
  writeSelection,
} from '../lib/accounts.js'

async function tempRoot(prefix) {
  return mkdtemp(path.join(tmpdir(), prefix))
}

test('读取账号注册表：只暴露 id、端口、备注，不碰凭证', async () => {
  const root = await tempRoot('xmqb-accounts-')
  await writeFile(path.join(root, 'accounts.json'), JSON.stringify({
    accounts: {
      main: { port: 9222, note: '主账号', created: '2026-01-05 09:12' },
      acc2: { port: 9223, note: '', created: '2026-01-06 10:30' },
    },
    next_port: 9224,
    token: 'should-not-surface',
  }))
  const accounts = await readAccounts(root)
  assert.deepEqual(accounts.map(account => account.id), ['acc2', 'main'])
  assert.equal(accounts[0].port, 9223)
  assert.equal(accounts[1].note, '主账号')
  for (const account of accounts) {
    assert.deepEqual(Object.keys(account).sort(), ['created', 'id', 'note', 'port'])
  }
})

test('账号注册表缺失或损坏时返回空数组', async () => {
  const missing = await tempRoot('xmqb-accounts-none-')
  assert.deepEqual(await readAccounts(missing), [])
  const broken = await tempRoot('xmqb-accounts-broken-')
  await writeFile(path.join(broken, 'accounts.json'), '{ not json')
  assert.deepEqual(await readAccounts(broken), [])
})

test('勾选结果可原子写入并读回，非法输入被收敛', async () => {
  const root = await tempRoot('xmqb-selection-')
  const stateDir = path.join(root, 'state')
  await writeSelection(stateDir, ['main', ' acc2 ', 'main', 42, ''])
  const saved = await readSelection(stateDir)
  assert.deepEqual(saved, ['main', 'acc2'])
  await mkdir(stateDir, { recursive: true })
  const raw = JSON.parse(await readFile(path.join(stateDir, 'selected-accounts.json'), 'utf8'))
  assert.deepEqual(raw.selected, ['main', 'acc2'])
  assert.equal(typeof raw.updatedAt, 'string')
})

test('勾选文件损坏时按全部账号处理', async () => {
  const root = await tempRoot('xmqb-selection-broken-')
  const stateDir = path.join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  await writeFile(path.join(stateDir, 'selected-accounts.json'), 'not json')
  assert.deepEqual(await readSelection(stateDir), [])
})

test('normalizeAccountIds 去重、去空白、丢弃非字符串', () => {
  assert.deepEqual(normalizeAccountIds([' a ', 'a', '', null, 7, 'b']), ['a', 'b'])
  assert.deepEqual(normalizeAccountIds('a'), [])
  assert.deepEqual(normalizeAccountIds(undefined), [])
})

test('目标账号优先级：显式 > 配置 > 勾选 > 全部', () => {
  const accounts = [{ id: 'main' }, { id: 'acc2' }, { id: 'acc3' }]
  assert.deepEqual(
    resolveTargets({ accounts, explicitIds: ['acc3'] }).targets.map(a => a.id),
    ['acc3'],
  )
  assert.deepEqual(
    resolveTargets({ accounts, configAccountId: 'main', selection: ['acc2'] }).targets.map(a => a.id),
    ['main'],
  )
  assert.deepEqual(
    resolveTargets({ accounts, selection: ['acc2', 'acc3'] }).targets.map(a => a.id),
    ['acc2', 'acc3'],
  )
  assert.deepEqual(
    resolveTargets({ accounts, selection: [] }).targets.map(a => a.id),
    ['main', 'acc2', 'acc3'],
  )
  const stale = resolveTargets({ accounts, selection: ['deleted'] })
  assert.deepEqual(stale.targets.map(a => a.id), ['main', 'acc2', 'acc3'])
  const unknown = resolveTargets({ accounts, explicitIds: ['ghost'] })
  assert.deepEqual(unknown.unknown, ['ghost'])
})

test('没有账号注册表时，显式账号仍交给管理器判断', () => {
  const explicit = resolveTargets({ accounts: [], explicitIds: ['acc1'] })
  assert.deepEqual(explicit.targets.map(a => a.id), ['acc1'])
  assert.deepEqual(explicit.unknown, [])
  assert.deepEqual(resolveTargets({ accounts: [], explicitIds: [] }).targets, [])
})

test('身份指纹：同一个 cUserId 得到同一指纹，且不可逆、不暴露原文', () => {
  const fingerprint = identityFingerprint('abc123')
  assert.equal(fingerprint.length, 12)
  assert.match(fingerprint, /^[0-9a-f]{12}$/)
  assert.equal(fingerprint.includes('abc123'), false)
  assert.equal(identityFingerprint('abc123'), fingerprint)
  assert.notEqual(identityFingerprint('abc124'), fingerprint)
  assert.equal(identityFingerprint(''), '')
  assert.equal(identityFingerprint(undefined), '')
})

test('重复账号检测：同一 cUserId 的两个条目被认出来，先加入的保留', async () => {
  const root = await tempRoot('xmqb-dup-')
  await mkdir(path.join(root, 'cookies'), { recursive: true })
  await writeFile(path.join(root, 'accounts.json'), JSON.stringify({
    accounts: {
      main: { port: 9222, note: '主账号' },
      acc2: { port: 9224, note: '' },
      acc3: { port: 9225, note: '' },
    },
    next_port: 9226,
  }, null, 2))
  await writeFile(path.join(root, 'cookies', 'main.json'), JSON.stringify({ cUserId: 'same-user', jrairstar_serviceToken: 'x' }))
  await writeFile(path.join(root, 'cookies', 'acc2.json'), JSON.stringify({ cUserId: 'same-user', jrairstar_serviceToken: 'y' }))
  await writeFile(path.join(root, 'cookies', 'acc3.json'), JSON.stringify({ cUserId: 'other-user', jrairstar_serviceToken: 'z' }))

  const fingerprints = await readAccountFingerprints(root)
  assert.deepEqual(Object.keys(fingerprints).sort(), ['acc2', 'acc3', 'main'])
  for (const value of Object.values(fingerprints)) {
    assert.equal(value.includes('same-user'), false)
    assert.equal(value.includes('other-user'), false)
  }
  assert.deepEqual(findDuplicateAccounts(fingerprints), { acc2: 'main' })
})

test('重复账号检测：没有 cookies/ 或凭证缺失时不算重复', async () => {
  const root = await tempRoot('xmqb-dup-none-')
  await writeFile(path.join(root, 'accounts.json'), JSON.stringify({
    accounts: { main: { port: 9222 }, acc2: { port: 9223 } },
    next_port: 9224,
  }))
  assert.deepEqual(await readAccountFingerprints(root), {})
  assert.deepEqual(findDuplicateAccounts({}), {})
  assert.deepEqual(findDuplicateAccounts(undefined), {})
})

test('改备注：只改 note，不动端口与其它字段；不存在账号时报 no', async () => {
  const root = await tempRoot('xmqb-note-')
  const file = path.join(root, 'accounts.json')
  await writeFile(file, JSON.stringify({
    accounts: { main: { port: 9222, note: '旧名字', created: '2026-01-05 09:12' } },
    next_port: 9223,
    schema: 'keep-me',
  }, null, 2))
  const updated = await updateAccountNote(root, 'main', '张三的号')
  assert.equal(updated.updated, true)
  assert.equal(updated.note, '张三的号')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.accounts.main.note, '张三的号')
  assert.equal(saved.accounts.main.port, 9222)
  assert.equal(saved.accounts.main.created, '2026-01-05 09:12')
  assert.equal(saved.next_port, 9223)
  assert.equal(saved.schema, 'keep-me')

  const missing = await updateAccountNote(root, 'ghost', 'x')
  assert.equal(missing.updated, false)
  assert.equal(missing.reason, 'not_found')
})

test('删除账号：只摘掉这一条，保留 next_port 等其它字段', async () => {
  const root = await tempRoot('xmqb-remove-')
  const file = path.join(root, 'accounts.json')
  await writeFile(file, JSON.stringify({
    accounts: {
      main: { port: 9222, note: '主账号', created: '2026-01-05 09:12' },
      acc2: { port: 9223, note: '第二个号', created: '2026-01-06 10:30' },
    },
    next_port: 9224,
    schema: 'keep-me',
  }, null, 2))
  const result = await removeAccountFromRegistry(root, 'acc2')
  assert.equal(result.removed, true)
  assert.equal(result.port, 9223)
  assert.equal(result.note, '第二个号')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(Object.keys(saved.accounts), ['main'])
  assert.equal(saved.next_port, 9224)
  assert.equal(saved.schema, 'keep-me')
  const again = await removeAccountFromRegistry(root, 'acc2')
  assert.equal(again.removed, false)
  assert.equal(again.reason, 'not_found')
})

test('删除账号：注册表缺失或损坏时拒绝写入，不建空表', async () => {
  const missing = await tempRoot('xmqb-remove-missing-')
  await assert.rejects(() => removeAccountFromRegistry(missing, 'main'), /找不到 accounts.json/)
  await assert.rejects(async () => {
    await readFile(path.join(missing, 'accounts.json'), 'utf8')
  }, /ENOENT/)

  const broken = await tempRoot('xmqb-remove-broken-')
  const file = path.join(broken, 'accounts.json')
  await writeFile(file, '{ oops')
  await assert.rejects(() => removeAccountFromRegistry(broken, 'main'), /不是合法 JSON/)
  assert.equal(await readFile(file, 'utf8'), '{ oops')
})

test('清理本地凭证：删掉 cookies/<id>.json 与 profiles/<id>/，不动别的账号', async () => {
  const root = await tempRoot('xmqb-purge-')
  await mkdir(path.join(root, 'cookies'), { recursive: true })
  await mkdir(path.join(root, 'profiles', 'main'), { recursive: true })
  await mkdir(path.join(root, 'profiles', 'acc2'), { recursive: true })
  await writeFile(path.join(root, 'cookies', 'main.json'), '{"cUserId":"x"}')
  await writeFile(path.join(root, 'cookies', 'acc2.json'), '{"cUserId":"y"}')
  await writeFile(path.join(root, 'profiles', 'acc2', 'Preferences'), '{}')

  const { purged, errors } = await purgeAccountFiles(root, 'acc2')
  assert.deepEqual(purged.map(item => item.split(path.sep).join('/')).sort(), ['cookies/acc2.json', 'profiles/acc2'].sort())
  assert.deepEqual(errors, [])
  const left = await readdir(path.join(root, 'cookies'))
  assert.deepEqual(left, ['main.json'])
  const profiles = await readdir(path.join(root, 'profiles'))
  assert.deepEqual(profiles, ['main'])

  // 再删一次不报错（幂等）。
  const again = await purgeAccountFiles(root, 'acc2')
  assert.deepEqual(again.purged, [])
  assert.deepEqual(again.errors, [])
})

test('清理本地凭证：ID 收敛后映射不到文件时拒绝，路径不会越界', async () => {
  const root = await tempRoot('xmqb-purge-bad-')
  await assert.rejects(() => purgeAccountFiles(root, '@@@'), /拒绝清理/)
  // 带路径分隔符的输入被收敛成单段文件名，清理范围仍留在 managerDir 内。
  const purged = await purgeAccountFiles(root, '../../evil')
  for (const item of purged.purged) {
    const resolved = path.resolve(root, item)
    assert.equal(resolved.startsWith(path.resolve(root) + path.sep), true)
  }
  assert.equal(safeAccountFileName('../../evil'), 'evil')
  assert.equal(safeAccountFileName('acc-2_测试'), 'acc-2_')
  await rm(root, { recursive: true, force: true })
})

test('新增前预判端口：跳过已占用端口，没有注册表时用基础端口', async () => {
  const root = await tempRoot('xmqb-port-')
  assert.equal(await nextFreePort(root, 9222), 9222)

  await writeFile(path.join(root, 'accounts.json'), JSON.stringify({
    accounts: { main: { port: 9222 }, acc2: { port: 9224 } },
    next_port: 9222,
  }, null, 2))
  assert.equal(await nextFreePort(root, 9222), 9223)

  await writeFile(path.join(root, 'accounts.json'), JSON.stringify({
    accounts: { main: { port: 9222 }, acc2: { port: 9223 } },
    next_port: 9223,
  }, null, 2))
  assert.equal(await nextFreePort(root, 9222), 9224)
  await rm(root, { recursive: true, force: true })
})

