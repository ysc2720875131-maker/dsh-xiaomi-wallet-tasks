import { spawn } from 'node:child_process'
import { access, readdir } from 'node:fs/promises'
import path from 'node:path'

/** 走自动探测的默认名字；配置里出现这些名字时视为“没指定”。 */
export const AUTO_NAMES = ['python', 'python3']

const PROBE_TIMEOUT_MS = 5_000
const PROBE_CODE = 'import requests'

function normalizeArgs(args) {
  return Array.isArray(args) ? args.filter(item => typeof item === 'string' && item.length > 0) : []
}

function keyOf(candidate) {
  return `${candidate.command}|${normalizeArgs(candidate.args).join(' ')}`
}

/** 从 `Python310` / `Python3.13` 这类目录名里取版本权重，越大越新。 */
export function versionRank(name) {
  const match = /3(?:\.)?(\d{1,2})/.exec(String(name))
  if (!match) return 0
  return 300 + Number(match[1])
}

function isPythonDir(name) {
  return /^python3(\d{1,2})?$/i.test(name)
}

/**
 * 找出常见的 Python 安装路径（只做目录枚举与存在性检查，不执行任何解释器）。
 * 找不到时返回空数组，由调用方退回按名字解析。
 */
export async function discoverInstallPaths({
  platform = process.platform,
  env = process.env,
  listDir = readdir,
  exists = async candidate => {
    try {
      await access(candidate)
      return true
    } catch {
      return false
    }
  },
} = {}) {
  if (platform !== 'win32') {
    const available = []
    for (const item of ['/usr/bin/python3', '/usr/local/bin/python3']) {
      if (await exists(item)) available.push(item)
    }
    return available
  }
  const roots = []
  if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, 'Programs', 'Python'))
  roots.push('C:\\Program Files', 'C:\\')
  const found = []
  for (const root of roots) {
    let entries = []
    try {
      entries = await listDir(root, { withFileTypes: true })
    } catch {
      continue
    }
    const dirs = entries
      .map(entry => (typeof entry === 'string' ? entry : entry?.name))
      .filter(name => typeof name === 'string' && isPythonDir(name))
    for (const dir of dirs) {
      const exe = path.join(root, dir, 'python.exe')
      if (await exists(exe)) found.push({ exe, rank: versionRank(dir) })
    }
  }
  return found.sort((left, right) => right.rank - left.rank).map(item => item.exe)
}

/**
 * 生成探测顺序：显式配置 > PATH 名字 > Windows 启动器 > 常见安装路径。
 * 显式配置里写绝对路径时它排在最前面，永远不会被自动结果顶掉；
 * `includeAuto=false` 时只探测显式值（用于尊重用户手写的解释器，失败也不会被悄悄替换）。
 */
export function interpreterCandidates({
  explicit = '',
  platform = process.platform,
  installPaths = [],
  includeAuto = true,
} = {}) {
  const list = []
  const push = (command, args, source) => {
    if (typeof command !== 'string' || command.trim() === '') return
    list.push({ command: command.trim(), args: normalizeArgs(args), source })
  }
  const configured = String(explicit || '').trim()
  const hasExplicit = configured !== '' && !AUTO_NAMES.includes(configured)
  if (hasExplicit) push(configured, [], 'config')
  if (includeAuto || !hasExplicit) {
    for (const name of AUTO_NAMES) push(name, [], 'path')
    if (platform === 'win32') push('py', ['-3'], 'launcher')
    for (const item of installPaths) push(item, [], 'install')
  }

  const seen = new Set()
  const unique = []
  for (const candidate of list) {
    const key = keyOf(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(candidate)
  }
  return unique
}

/** 用一个比重 5 秒上限的子进程确认这个解释器能 import requests。 */
export async function probeInterpreter(candidate, { timeoutMs = PROBE_TIMEOUT_MS, spawnImpl = spawn } = {}) {
  const command = candidate?.command
  if (typeof command !== 'string' || command.trim() === '') return false
  return await new Promise(resolve => {
    let settled = false
    let child = null
    let timer = null
    const finish = ok => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        child?.kill()
      } catch {
        // 探测进程已退出时忽略。
      }
      resolve(ok)
    }
    try {
      child = spawnImpl(command, [...normalizeArgs(candidate.args), '-c', PROBE_CODE], {
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
    } catch {
      resolve(false)
      return
    }
    timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    child.once('error', () => finish(false))
    child.once('close', code => finish(code === 0))
  })
}

/** 逐个探测，第一个能 import requests 的胜出；全都不行时退回第一个候选并给出提示。 */
export async function resolveInterpreter(candidates, { probe = probeInterpreter } = {}) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : []
  for (const candidate of list) {
    if (await probe(candidate)) {
      return {
        command: candidate.command,
        args: normalizeArgs(candidate.args),
        source: candidate.source || 'auto',
        resolved: true,
        checkedAt: new Date().toISOString(),
      }
    }
  }
  const fallback = list[0] || { command: 'python', args: [], source: 'path' }
  return {
    command: fallback.command,
    args: normalizeArgs(fallback.args),
    source: fallback.source || 'path',
    resolved: false,
    checkedAt: new Date().toISOString(),
    warning:
      '没有找到能 import requests 的 Python。请先 pip install requests，或在插件配置里把 pythonCommand 写成 python.exe 的绝对路径。',
  }
}

/** 供日志与设置页展示的一条命令文本。 */
export function describeInterpreter(resolution) {
  if (!resolution) return ''
  const args = normalizeArgs(resolution.args)
  return [resolution.command, ...args].join(' ')
}
