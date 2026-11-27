import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { errorMessage } from './utils.js'

/** 勾选结果文件名，写在插件自己的状态目录里。 */
export const SELECTION_FILE = 'selected-accounts.json'
export const REGISTRY_FILE = 'accounts.json'

/**
 * 读取账号注册表原始结构（保留 next_port 等未知字段）。
 * 文件缺失或损坏时抛错，让调用方拒绝写操作，避免把注册表误建成空表。
 */
async function readRegistryRaw(managerDir) {
  const file = path.join(managerDir, REGISTRY_FILE)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('找不到 accounts.json，请先在管理器目录执行一次 init。')
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('accounts.json 不是合法 JSON，已拒绝修改，避免覆盖原有账号。')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('accounts.json 结构异常，已拒绝修改。')
  }
  const registry = parsed.accounts
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
    throw new Error('accounts.json 缺少 accounts 表，已拒绝修改。')
  }
  return { file, registry: parsed }
}

/** 与管理器一致的账号 ID 收敛规则，用于拼 cookies/ 与 profiles/ 下的文件名。 */
export function safeAccountFileName(accountId) {
  return String(accountId ?? '').replace(/[^A-Za-z0-9_-]/g, '')
}

/**
 * 只读检查账号注册表是否可用。
 *
 * 为什么要单独暴露：`readAccounts` 为了“只读展示”会把损坏的 accounts.json 当空表，
 * 面板就会出现“明明有账号却显示 0 个”的假象。这里把真实原因带出来，设置页可以直接提示。
 */
export async function registryHealth(managerDir) {
  try {
    const { registry } = await readRegistryRaw(managerDir)
    return { ok: true, accounts: Object.keys(registry.accounts).length }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

/**
 * 账号身份指纹：对 cUserId 做 SHA-256 取前 12 位。
 * 只用于判断“两个条目是不是同一个小米账号”，返回值不可逆，不落盘原始值。
 */
export function identityFingerprint(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

/**
 * 读取每个账号的身份指纹：只从 cookies/<ID>.json 取 cUserId 计算哈希，
 * 原值读完立即丢弃，绝不返回、不写日志、不落盘。
 *
 * 遍历顺序按端口升序（管理器每新增一个账号就分配更大的端口，等价于加入先后），
 * 这样重复条目能稳定地报成“后加入的那个重复了先加入的那个”。
 */
export async function readAccountFingerprints(managerDir) {
  const accounts = (await readAccounts(managerDir)).slice().sort((left, right) => {
    // 按创建时间排「先加入 → 后加入」，端口只是兜底：next_port 被手工改小/重置时端口不再单调，
    // 只按端口排会把重复的方向判反，`duplicates[新ID]` 就取不到值，硬拦截也就失效了。
    if (left.created && right.created && left.created !== right.created) {
      return left.created < right.created ? -1 : 1
    }
    const leftPort = Number.isInteger(left.port) ? left.port : Number.MAX_SAFE_INTEGER
    const rightPort = Number.isInteger(right.port) ? right.port : Number.MAX_SAFE_INTEGER
    if (leftPort !== rightPort) return leftPort - rightPort
    return left.id.localeCompare(right.id)
  })
  const fingerprints = {}
  for (const account of accounts) {
    const file = path.join(managerDir, 'cookies', `${safeAccountFileName(account.id)}.json`)
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      const fingerprint = identityFingerprint(parsed?.cUserId)
      if (fingerprint) fingerprints[account.id] = fingerprint
    } catch {
      // 没有凭证或文件损坏：跳过，不参与重复判定。
    }
  }
  return fingerprints
}

/** 找出同一指纹下后加入的条目：返回 { 重复ID: 先加入的ID }。 */
export function findDuplicateAccounts(fingerprints) {
  const byFingerprint = new Map()
  const duplicates = {}
  for (const [id, fingerprint] of Object.entries(fingerprints || {})) {
    if (!fingerprint) continue
    const previous = byFingerprint.get(fingerprint)
    if (previous) duplicates[id] = previous
    else byFingerprint.set(fingerprint, id)
  }
  return duplicates
}

/** 修改某个账号的备注，保留注册表其它字段与顺序，原子写回。 */
export async function updateAccountNote(managerDir, accountId, note) {
  const { file, registry } = await readRegistryRaw(managerDir)
  const entry = registry.accounts[accountId]
  if (!entry) return { updated: false, accountId, reason: 'not_found' }
  entry.note = typeof note === 'string' ? note : ''
  const payload = JSON.stringify(registry, null, 2)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, payload, { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, file)
  return { updated: true, accountId, note: entry.note }
}

/**
 * 从 accounts.json 里删掉一个账号，保留其余字段与顺序，原子写回。
 * 只动注册表，不碰 cookies/ 与 profiles/（凭证清理由 purgeAccountFiles 负责）。
 */
export async function removeAccountFromRegistry(managerDir, accountId) {
  const { file, registry } = await readRegistryRaw(managerDir)
  const entry = registry.accounts[accountId]
  if (!entry) return { removed: false, accountId, reason: 'not_found' }
  delete registry.accounts[accountId]
  const payload = JSON.stringify(registry, null, 2)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, payload, { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, file)
  return {
    removed: true,
    accountId,
    port: Number.isInteger(entry?.port) ? entry.port : null,
    note: typeof entry?.note === 'string' ? entry.note : '',
  }
}

/**
 * 删除某个账号在本地的登录态与凭证文件（cookies/<id>.json 与 profiles/<id>/）。
 * 传入路径全部收敛到 managerDir 之下，越界一律拒绝。
 */
export async function purgeAccountFiles(managerDir, accountId) {
  const safe = safeAccountFileName(accountId)
  if (!safe) throw new Error('账号 ID 无法映射到本地文件，已拒绝清理。')
  const root = path.resolve(managerDir)
  const targets = [
    path.join(root, 'cookies', `${safe}.json`),
    path.join(root, 'profiles', safe),
  ]
  const purged = []
  const errors = []
  for (const target of targets) {
    const resolved = path.resolve(target)
    if (!resolved.startsWith(root + path.sep)) {
      throw new Error('清理路径越界，已拒绝执行。')
    }
    // Windows 上 Chrome 还开着这个 profile 时会 EBUSY/EPERM：短暂重试几次，
    // 仍失败就单独记错误，绝不因为一个目录删不掉而让别的文件也留着没删。
    // 先确认存在：`rm` 带 force 时对不存在的路径也会静默成功，直接计入会把没删的也算成删了。
    try {
      await lstat(resolved)
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    const retryable = ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']
    let lastError = null
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await rm(resolved, { recursive: true, force: true })
        purged.push(path.relative(root, resolved))
        lastError = null
        break
      } catch (error) {
        lastError = error
        if (error?.code === 'ENOENT') break
        if (!retryable.includes(error?.code)) break
        await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)))
      }
    }
    if (lastError && lastError?.code !== 'ENOENT') {
      errors.push(`${path.relative(root, resolved)}：${lastError.code || lastError.message}`)
    }
  }
  return { purged, errors }
}

/**
 * 读取管理器账号注册表。
 *
 * 只读取 id / 端口 / 备注 / 创建时间，绝不读取或返回任何凭证；
 * accounts.json 不存在时返回空数组，由调用方按"全部账号"处理。
 */
export async function readAccounts(managerDir) {
  let raw
  try {
    raw = await readFile(path.join(managerDir, 'accounts.json'), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    return []
  }
  const registry = parsed?.accounts
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) return []
  return Object.entries(registry)
    .map(([id, value]) => ({
      id,
      port: Number.isInteger(value?.port) ? value.port : null,
      note: typeof value?.note === 'string' ? value.note : '',
      created: typeof value?.created === 'string' ? value.created : '',
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * 读注册表里管理器「下一个会分配给新账号」的调试端口。
 * 逻辑跟 `xmqb_manager.py` 的 cmd_add 保持一致：取 next_port，跳过已被占用的端口。
 */
export async function nextFreePort(managerDir, basePort = 9222) {
  let parsed
  try {
    const raw = await readFile(path.join(managerDir, 'accounts.json'), 'utf8')
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch (error) {
    if (error?.code === 'ENOENT') return basePort
    return basePort
  }
  const registry = parsed?.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {}
  const used = new Set()
  for (const value of Object.values(registry)) {
    if (Number.isInteger(value?.port)) used.add(value.port)
  }
  let port = Number.isInteger(parsed?.next_port) ? parsed.next_port : basePort
  while (used.has(port)) port += 1
  return port
}

/**
 * 把任意输入收敛成合法账号 ID 列表：只保留非空字符串、去重、去空白。
 * 是否存在由调用方结合注册表判断，这里不做账号存在性校验。
 */
export function normalizeAccountIds(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
  }
  return [...seen]
}

/** 读取勾选结果；文件缺失或损坏时返回空数组，表示按全部账号处理。 */
export async function readSelection(stateDir) {
  let raw
  try {
    raw = await readFile(path.join(stateDir, SELECTION_FILE), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  try {
    const parsed = JSON.parse(raw)
    return normalizeAccountIds(parsed?.selected)
  } catch {
    return []
  }
}

/** 原子写入勾选结果。 */
export async function writeSelection(stateDir, ids) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const file = path.join(stateDir, SELECTION_FILE)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  const payload = {
    selected: normalizeAccountIds(ids),
    updatedAt: new Date().toISOString(),
  }
  await writeFile(temporary, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, file)
  return payload
}

/**
 * 计算本次实际要跑的账号。
 *
 * 优先级：显式指定 > 配置里的单账号 > 页面勾选 > 全部账号。
 * 勾选里已经不存在的账号会被自动忽略，避免账号删除后一直空转。
 */
export function resolveTargets({ accounts, explicitIds = [], configAccountId = '', selection = [] }) {
  const known = accounts.map(account => account.id)
  const byIds = ids => accounts.filter(account => ids.includes(account.id))
  // 没有账号注册表时不做存在性校验：显式指定的账号仍然交给管理器自己判断，
  // 这是 1.1.x 的行为，避免没有 accounts.json 的部署直接失效。
  if (accounts.length === 0) {
    if (explicitIds.length > 0) {
      return { targets: explicitIds.map(id => ({ id, port: null, note: '', created: '' })), unknown: [] }
    }
    return { targets: [], unknown: [] }
  }
  if (explicitIds.length > 0) {
    return { targets: byIds(explicitIds), unknown: explicitIds.filter(id => !known.includes(id)) }
  }
  if (configAccountId) {
    const matched = byIds([configAccountId])
    if (matched.length > 0) return { targets: matched, unknown: [] }
  }
  const selected = selection.filter(id => known.includes(id))
  if (selected.length > 0) return { targets: byIds(selected), unknown: [] }
  return { targets: accounts, unknown: [] }
}
