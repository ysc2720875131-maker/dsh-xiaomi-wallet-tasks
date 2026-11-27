import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { findDuplicateAccounts, readAccountFingerprints } from '../lib/accounts.js'

async function fixture(accounts) {
  const root = await mkdtemp(path.join(tmpdir(), 'xmqb-audit-'))
  await mkdir(path.join(root, 'cookies'), { recursive: true })
  await writeFile(path.join(root, 'accounts.json'), JSON.stringify({ accounts, next_port: 9300 }, null, 2))
  for (const [id, value] of Object.entries(accounts)) {
    if (!value.cuser) continue
    await writeFile(path.join(root, 'cookies', `${id}.json`), JSON.stringify({ cUserId: value.cuser }))
  }
  return root
}

test('重复判定按创建时间排序：端口更小但在后加入的账号仍被认成重复项', async () => {
  const root = await fixture({
    // 端口被手工改小到 9222，但 created 明显晚于 early，方向必须是 late → early。
    late: { port: 9222, created: '2026-01-07 11:00', cuser: 'same-user' },
    early: { port: 9240, created: '2026-01-05 09:00', cuser: 'same-user' },
  })
  const duplicates = findDuplicateAccounts(await readAccountFingerprints(root))
  assert.deepEqual(duplicates, { late: 'early' })
})

test('创建时间缺失时退回按端口排序判断先后', async () => {
  const root = await fixture({
    older: { port: 9222, created: '', cuser: 'same-user' },
    newer: { port: 9231, created: '', cuser: 'same-user' },
  })
  const duplicates = findDuplicateAccounts(await readAccountFingerprints(root))
  assert.deepEqual(duplicates, { newer: 'older' })
})

test('不同小米账号不会互相判重', async () => {
  const root = await fixture({
    main: { port: 9222, created: '2026-01-05 09:12', cuser: 'user-a' },
    acc2: { port: 9231, created: '2026-01-06 10:30', cuser: 'user-b' },
  })
  assert.deepEqual(findDuplicateAccounts(await readAccountFingerprints(root)), {})
})
