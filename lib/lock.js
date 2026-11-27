import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export class LockConflictError extends Error {
  constructor(owner) {
    super('另一个进程正在执行小米钱包管理器。')
    this.name = 'LockConflictError'
    this.code = 'already_running'
    this.owner = owner
  }
}

function publicOwner(owner) {
  if (!owner) return null
  const record = owner.record || {}
  return {
    pid: record.pid || null,
    hostname: record.hostname || null,
    startedAt: record.startedAt || null,
    expiresAt: record.expiresAt || null,
    corrupt: owner.corrupt === true,
  }
}

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

export async function acquireManagerLock(lockFile, ttlMs) {
  await mkdir(path.dirname(lockFile), { recursive: true, mode: 0o700 })
  const token = randomUUID()

  const readOwner = async () => {
    try {
      const [text, info] = await Promise.all([readFile(lockFile, 'utf8'), stat(lockFile)])
      try {
        return { record: JSON.parse(text), mtimeMs: info.mtimeMs, corrupt: false }
      } catch {
        return { record: {}, mtimeMs: info.mtimeMs, corrupt: true }
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }

  const isStale = owner => {
    if (!owner) return false
    const { record } = owner
    if (record.hostname === os.hostname() && Number.isInteger(record.pid) && record.pid > 0) {
      if (!pidIsAlive(record.pid)) return true
    }
    const expiresAt = Date.parse(record.expiresAt)
    if (Number.isFinite(expiresAt)) return expiresAt <= Date.now()
    return Date.now() - owner.mtimeMs >= ttlMs
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const now = new Date()
    const record = {
      token,
      pid: process.pid,
      hostname: os.hostname(),
      startedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    }
    let handle
    try {
      handle = await open(lockFile, 'wx', 0o600)
      await handle.writeFile(JSON.stringify(record, null, 2), 'utf8')
      await handle.close()
      handle = null
      const verified = await readOwner()
      if (verified?.record?.token === token) {
        return {
          owner: publicOwner(verified),
          release: async () => {
            const current = await readOwner()
            if (current?.record?.token === token) await unlink(lockFile)
          },
        }
      }
    } catch (error) {
      if (handle) await handle.close().catch(() => {})
      if (error?.code !== 'EEXIST') throw error
    }

    const owner = await readOwner()
    if (!owner) continue
    if (!isStale(owner)) throw new LockConflictError(publicOwner(owner))

    const current = await readOwner()
    if (!current || !isStale(current)) continue
    if (current.record?.token !== owner.record?.token || current.mtimeMs !== owner.mtimeMs) continue
    const stalePath = `${lockFile}.stale.${process.pid}.${randomUUID()}`
    try {
      await rename(lockFile, stalePath)
      await unlink(stalePath).catch(() => {})
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  throw new LockConflictError(null)
}
