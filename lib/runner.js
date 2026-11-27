import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, appendFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { compactLocalStamp } from './time.js'
import { buildManagerArgs, redactSecrets, tail } from './utils.js'

const OUTPUT_LIMIT_CHARS = 2_000_000
const KNOWN_FATAL_OUTPUT = /没有可用账号|没有账号，先 add|找不到 Chrome/

export async function finalizeRunLog(logFile, result) {
  const footer = `\n--- 结果 ---\n${JSON.stringify({ ...result, outputTail: undefined }, null, 2)}\n`
  await appendFile(logFile, footer, { encoding: 'utf8', mode: 0o600 })
}

export async function executeManager(config, {
  accountId = '',
  statusOnly = false,
  trigger = 'manual',
  signal,
  logDir,
  args: explicitArgs = null,
  timeoutMs = null,
  logPrefix = 'run',
} = {}) {
  const managerScript = path.join(config.managerDir, 'xmqb_manager.py')
  await access(managerScript)
  await mkdir(logDir, { recursive: true, mode: 0o700 })

  const startedAt = new Date()
  const logFile = path.join(
    logDir,
    `${logPrefix}-${compactLocalStamp(startedAt, config.timeZone)}-${randomUUID().slice(0, 8)}.log`,
  )
  const args = Array.isArray(explicitArgs) ? explicitArgs : buildManagerArgs({ accountId, statusOnly })
  const pythonArgs = Array.isArray(config.pythonArgs) ? config.pythonArgs : []
  const child = spawn(config.pythonCommand, [...pythonArgs, ...args], {
    cwd: config.managerDir,
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    },
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let output = ''
  let truncated = false
  let timedOut = false
  let aborted = false
  let settled = false
  let killRequested = false
  let timeout
  let forceKillTimer
  let hardFinishTimer
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')

  const append = value => {
    if (output.length >= OUTPUT_LIMIT_CHARS) {
      if (!truncated) {
        output += '\n[插件] 输出超过 200 万字符，后续内容已省略。\n'
        truncated = true
      }
      return
    }
    output += String(value).slice(0, OUTPUT_LIMIT_CHARS - output.length)
  }
  child.stdout.on('data', chunk => {
    if (!settled) append(stdoutDecoder.write(chunk))
  })
  child.stderr.on('data', chunk => {
    if (!settled) append(stderrDecoder.write(chunk))
  })

  const killProcessTree = signalName => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    if (process.platform === 'win32') {
      if (signalName === 'SIGKILL') {
        child.kill('SIGKILL')
        return
      }
      const fallback = () => {
        try { child.kill('SIGKILL') } catch {}
      }
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.once('error', fallback)
      killer.once('exit', code => {
        if (code !== 0) fallback()
      })
      return
    }
    try {
      process.kill(-child.pid, signalName)
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        try { child.kill(signalName) } catch {}
      }
    }
  }

  return new Promise(resolve => {
    const finish = async ({ exitCode = null, processSignal = null, spawnError = null, cleanupWarning = null }) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (forceKillTimer) clearTimeout(forceKillTimer)
      if (hardFinishTimer) clearTimeout(hardFinishTimer)
      signal?.removeEventListener('abort', onAbort)
      append(stdoutDecoder.end())
      append(stderrDecoder.end())
      const safeOutput = redactSecrets(output)
      const finishedAt = new Date()
      const ok = !spawnError && !timedOut && !aborted && exitCode === 0 && !KNOWN_FATAL_OUTPUT.test(safeOutput)
      const result = {
        ok,
        code: aborted ? 'cancelled' : timedOut ? 'timeout' : spawnError ? 'spawn_error' : ok ? 'success' : 'process_failed',
        trigger,
        statusOnly,
        accountId: accountId || null,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        exitCode,
        signal: processSignal,
        logFile,
        outputTail: tail(safeOutput),
        ...(spawnError ? { error: spawnError.message } : {}),
        ...(cleanupWarning ? { cleanupWarning } : {}),
      }
      const header = [
        `开始时间: ${result.startedAt}`,
        `触发方式: ${trigger}`,
        `只查状态: ${statusOnly}`,
        `账号: ${accountId || '全部'}`,
        `工作目录: ${config.managerDir}`,
        `解释器: ${[config.pythonCommand, ...pythonArgs].join(' ')}`,
        `命令参数: ${JSON.stringify(args)}`,
        '--- 输出 ---',
        '',
      ].join('\n')
      try {
        await writeFile(logFile, header + safeOutput, { encoding: 'utf8', mode: 0o600 })
      } catch (error) {
        result.logError = error instanceof Error ? error.message : String(error)
      }
      resolve(result)
    }

    const killChild = () => {
      if (killRequested || child.exitCode !== null || child.signalCode !== null) return
      killRequested = true
      killProcessTree('SIGTERM')
      if (process.platform !== 'win32') {
        forceKillTimer = setTimeout(() => killProcessTree('SIGKILL'), 5000)
        forceKillTimer.unref?.()
      }
      hardFinishTimer = setTimeout(() => {
        void finish({
          processSignal: 'FORCED_SETTLE',
          cleanupWarning: '终止后 5 秒内未收到进程关闭事件；工具已返回，进程清理结果需要检查。',
        })
      }, 5000)
      hardFinishTimer.unref?.()
    }

    child.once('error', error => void finish({ spawnError: error }))
    child.once('close', (exitCode, processSignal) => void finish({ exitCode, processSignal }))
    timeout = setTimeout(() => {
      timedOut = true
      killChild()
    }, timeoutMs ?? config.timeoutMinutes * 60_000)
    const onAbort = () => {
      aborted = true
      killChild()
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}
