/**
 * Chrome 进程与 CDP 探测。
 *
 * 为什么需要它：管理器的 `launch_chrome` 只要目标端口上已经有浏览器（`cdp_ready`）就直接复用，
 * 而 `profiles/<id>` 里存着上一次的登录态。结果是「新增账号」可能打开的是上一次那个人，
 * `grab_cookies` 又会立刻拿旧 token 收工——新账号存进去还是旧号。
 * 插件在开跑前把「属于这个账号 / 这个端口」的浏览器关掉，跑完再收尾，就能保证每次都是干净会话。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'

/**
 * 一条 PowerShell 语句：列出 chrome.exe 的「PID 空格 命令行」。
 * 注意必须写成单行、语句之间用分号——用空格拼多条语句会触发 ParserError（已踩过）。
 * 行首是 PID，第一个空格之后才是命令行（命令行里的空格不影响解析）。
 */
const PS_SCRIPT = [
  '$ErrorActionPreference = "SilentlyContinue"',
  'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | ForEach-Object { $c = $_.CommandLine; if (-not $c) { $c = "" }; $c = $c -replace "`r|`n", " "; "$($_.ProcessId) " + $c }',
].join('; ')

function runPowerShell(script, timeoutMs) {
  return new Promise(resolve => {
    const candidates = process.platform === 'win32' ? ['pwsh', 'powershell.exe'] : []
    const tryNext = index => {
      if (index >= candidates.length) return resolve('')
      const child = spawn(candidates[index], ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      let out = ''
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        resolve('')
      }, timeoutMs)
      timer.unref?.()
      child.stdout.on('data', chunk => { out += String(chunk) })
      child.once('error', () => {
        clearTimeout(timer)
        tryNext(index + 1)
      })
      child.once('close', code => {
        clearTimeout(timer)
        if (code === 0 && out.trim()) resolve(out)
        else tryNext(index + 1)
      })
    }
    tryNext(0)
  })
}

/** 列出所有 chrome.exe 的 { pid, commandLine }；非 Windows 或枚举失败时返回空数组。 */
export async function listChromeProcesses({ timeoutMs = 15_000 } = {}) {
  if (process.platform !== 'win32') return []
  const raw = await runPowerShell(PS_SCRIPT, timeoutMs)
  const list = []
  for (const line of raw.split(/\r?\n/)) {
    const space = line.indexOf(' ')
    if (space <= 0) continue
    const pid = Number(line.slice(0, space))
    if (!Number.isInteger(pid) || pid <= 0) continue
    list.push({ pid, commandLine: line.slice(space + 1).trim() })
  }
  return list
}

function killPids(pids) {
  return Promise.all(pids.map(pid => new Promise(resolve => {
    const child = spawn('taskkill', ['/PID', String(pid), '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0))
  })))
}

/** 归一化命令行里的路径比较：反斜杠统一、大小写不敏感。 */
function normalizePath(value) {
  return String(value || '').replace(/\//g, '\\').toLowerCase()
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 命令行是否真的把 `--user-data-dir` 指向了这个 profile 目录。
 *
 * 为什么不用 `includes(路径)`：`profiles\main` 是 `profiles\main2`、`profiles\main-old`
 * 的前缀，直接包含判断会把别的账号的浏览器一起杀掉。这里要求 path 前是 `--user-data-dir=`、
 * 后面紧跟引号/空白/结尾。
 */
export function commandLineUsesProfile(commandLine, profileDir) {
  const needle = normalizePath(profileDir).replace(/\\+$/, '')
  if (!needle) return false
  const pattern = new RegExp(`--user-data-dir=["']?${escapeRegExp(needle)}["']?(?=\\s|$)`)
  return pattern.test(normalizePath(commandLine))
}

/** 关掉「用这个 profile 目录」的 Chrome（含它的子进程）。返回被杀掉的 PID。 */
export async function killChromeForProfile(profileDir, options = {}) {
  if (process.platform !== 'win32' || !profileDir) return []
  const procs = await listChromeProcesses(options)
  const pids = procs.filter(item => commandLineUsesProfile(item.commandLine, profileDir)).map(item => item.pid)
  if (pids.length === 0) return []
  await killPids(pids)
  await waitCdpClosed(options.port, options.killWaitMs ?? 2500)
  return pids
}

/** 关掉占用指定调试端口的 Chrome。返回被杀掉的 PID。 */
export async function killChromeOnPort(port, options = {}) {
  if (process.platform !== 'win32' || !port) return []
  const needle = `--remote-debugging-port=${port}`
  const procs = await listChromeProcesses(options)
  const pids = procs.filter(item => item.commandLine.toLowerCase().includes(needle)).map(item => item.pid)
  if (pids.length === 0) return []
  await killPids(pids)
  await waitCdpClosed(port, options.killWaitMs ?? 2500)
  return pids
}

/**
 * 一次进程枚举同时按「profile 目录」和「调试端口」清理：
 * 扫码开跑前用它把旧的会话彻底断开（两次枚举会让每次扫码多等一秒）。
 */
export async function closeChromeForSession({ profileDir = null, port = null, ...options } = {}) {
  if (process.platform !== 'win32' || (!profileDir && !port)) return []
  const needlePort = port ? `--remote-debugging-port=${port}` : null
  const procs = await listChromeProcesses(options)
  const pids = procs
    .filter(item => {
      if (profileDir && commandLineUsesProfile(item.commandLine, profileDir)) return true
      if (needlePort && normalizePath(item.commandLine).includes(needlePort)) return true
      return false
    })
    .map(item => item.pid)
  if (pids.length === 0) return []
  await killPids(pids)
  await waitCdpClosed(port, options.killWaitMs ?? 2500)
  return pids
}

/**
 * 关掉「所有使用管理器目录下 profiles\<id> 的 Chrome」。
 *
 * 新增账号时只清「预测的那个端口 + 该账号 profile」还不够：管理器的 `launch_chrome` 只要
 * 它分到的端口上已经有浏览器就直接复用，哪怕那个浏览器是别的账号之前留下的。
 * 因此新增前把这批自动化浏览器全部清掉，才是真正的干净起点。
 * 只在没有正在运行的每日任务（lock 文件不存在）时才调用，避免打断别人的正常跑批。
 */
export async function closeChromeForManagerSessions(managerDir, options = {}) {
  if (process.platform !== 'win32' || !managerDir) return []
  const profilesRoot = `${normalizePath(path.join(managerDir, 'profiles'))}\\`
  const procs = await listChromeProcesses(options)
  const pids = procs
    .filter(item => normalizePath(item.commandLine).includes(profilesRoot))
    .map(item => item.pid)
  if (pids.length === 0) return []
  await killPids(pids)
  await waitCdpClosed(null, 300)
  return pids
}

/** CDP 是否在线。用来判断「扫码窗口还在不在」。 */
export async function cdpAlive(port, timeoutMs = 1200) {
  if (!port) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal })
    if (!res.ok) return false
    await res.text()
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** 等端口彻底释放（避免管理器在新浏览器起来之前又撞上正在退出的旧进程）。 */
async function waitCdpClosed(port, timeoutMs) {
  if (!port) {
    await new Promise(resolve => setTimeout(resolve, 300))
    return true
  }
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (Date.now() < deadline) {
    if (!(await cdpAlive(port, 600))) return true
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  return !(await cdpAlive(port, 600))
}
