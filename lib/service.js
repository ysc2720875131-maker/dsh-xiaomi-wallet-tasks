import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { acquireManagerLock } from './lock.js'
import { cdpAlive, closeChromeForManagerSessions, closeChromeForSession, killChromeForProfile } from './chrome.js'
import { describeInterpreter, discoverInstallPaths, interpreterCandidates, resolveInterpreter } from './python.js'
import { executeManager, finalizeRunLog } from './runner.js'
import { shouldTrigger, zonedParts } from './time.js'
import {
  findDuplicateAccounts,
  nextFreePort,
  normalizeAccountIds,
  purgeAccountFiles,
  readAccountFingerprints,
  readAccounts,
  readSelection,
  registryHealth,
  removeAccountFromRegistry,
  resolveTargets,
  safeAccountFileName,
  updateAccountNote,
  writeSelection,
} from './accounts.js'
import { errorMessage, normalizeAccountId, redactSecrets, tail } from './utils.js'

const BATCH_OUTPUT_LIMIT = 12_000
/** 管理器报“缺少 requests”时触发一次重新探测解释器。 */
const MISSING_REQUESTS = /No module named ['"]?requests['"]?/
/** 管理器用 ❌ 标记失败，但退出码仍是 0；账号操作按这个标记判定成败。 */
const MANAGER_FAILURE_MARK = /❌/
const ACCOUNT_JOB_OUTPUT_LIMIT = 2_000

/**
 * 新增的账号和已有账号是同一个（`cUserId` 指纹相同）时要不要拦下来。
 *
 * 为什么默认硬拦：管理器会把同一个小米账号当成两个账号各跑一遍，等于同一份凭证提交两次，
 * 既可能触发风控，也会让“为什么加进来的还是旧账号”这种困惑反复出现。
 * 需要刻意开两个 ID 跑同一账号的人，把 `allowDuplicateAccounts` 打开即可。
 */
export function shouldBlockDuplicate({ kind, duplicateOf, allowDuplicateAccounts = false }) {
  return kind === 'add' && Boolean(duplicateOf) && allowDuplicateAccounts !== true
}

export class WalletTaskService {
  constructor(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config
    /** 用户原始配置值；自动探测只改运行时副本，不改这份记录。 */
    this.pythonConfigured = String(config.pythonCommand || '').trim()
    this.resolveInterpreter = options.resolveInterpreter || resolveInterpreter
    this.discoverInstallPaths = options.discoverInstallPaths || discoverInstallPaths
    this.pythonResolution = null
    this.pythonProbing = null
    this.stateDir = config.stateDir || path.join(os.homedir(), '.dsh', 'xiaomi-wallet-tasks')
    this.logDir = path.join(this.stateDir, 'logs')
    this.stateFile = path.join(this.stateDir, 'state.json')
    this.lockFile = path.join(this.stateDir, 'manager.lock')
    this.lockTtlMs = (config.timeoutMinutes + 5) * 60_000
    this.state = { lastAttemptDate: null, lastRun: null }
    this.running = false
    this.disposed = false
    this.timer = null
    this.activeController = null
    /** 单次账号操作（新增扫码 / 重新登录）的进度，供设置页轮询。 */
    this.accountJob = null
    /** 同步占位：避免两个并发请求同时通过互斥检查各开一个 Chrome。 */
    this.accountJobReserved = false
    this.accountJobController = null
    /** 重复账号检测结果缓存，避免每次 /state 轮询都读一遍 cookie 文件。 */
    this.duplicatesCache = null
    this.duplicatesCachedAt = 0
    /** 持有 running 标志的那次运行的令牌，避免被互斥挡下的调用误复位。 */
    this.runToken = null
  }

  /** 管理器入口是否就绪。 */
  async managerReady() {
    try {
      await access(path.join(this.config.managerDir, 'xmqb_manager.py'))
      return true
    } catch {
      return false
    }
  }

  /** 设置页展示用的账号操作进度；输出做脱敏与截断。 */
  accountJobInfo() {
    const job = this.accountJob
    if (!job) return null
    return {
      kind: job.kind,
      id: job.id,
      note: job.note || '',
      status: job.status,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      ok: job.ok === null || job.ok === undefined ? null : job.ok === true,
      code: job.code || null,
      outputTail: redactSecrets(tail(job.outputTail || '', ACCOUNT_JOB_OUTPUT_LIMIT)),
      logFile: job.logFile || null,
      port: job.port ?? null,
      ...(job.duplicateOf ? { duplicateOf: job.duplicateOf } : {}),
      ...(job.autoNote ? { autoNote: job.autoNote } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(job.rolledBack ? { rolledBack: true } : {}),
      ...(job.closedBrowsers ? { closedBrowsers: job.closedBrowsers } : {}),
      ...(job.closedBrowserProcesses ? { closedBrowserProcesses: job.closedBrowserProcesses } : {}),
      ...(job.clearedFiles && job.clearedFiles.length > 0 ? { clearedFiles: job.clearedFiles } : {}),
      ...(job.purgeErrors && job.purgeErrors.length > 0 ? { purgeErrors: job.purgeErrors } : {}),
    }
  }

  /** 当前注册表里“同一个小米账号被加了两次”的情况：{ 重复ID: 先加入的ID }。 */
  async duplicateAccounts({ force = false } = {}) {
    const ttlMs = 30_000
    if (!force && this.duplicatesCache && Date.now() - this.duplicatesCachedAt < ttlMs) {
      return this.duplicatesCache
    }
    let duplicates = {}
    try {
      duplicates = findDuplicateAccounts(await readAccountFingerprints(this.config.managerDir))
    } catch {
      duplicates = {}
    }
    this.duplicatesCache = duplicates
    this.duplicatesCachedAt = Date.now()
    return duplicates
  }

  /** 账号相关写操作后清掉重复检测缓存。 */
  invalidateDuplicates() {
    this.duplicatesCache = null
    this.duplicatesCachedAt = 0
  }

  /** 修改账号备注（用来自定义显示名），不动凭证也不动其它字段。 */
  async renameAccount({ id, note }) {
    if (this.disposed) return { ok: false, code: 'disposed', message: '插件正在卸载。' }
    const accounts = await this.listAccounts()
    if (!accounts.some(account => account.id === id)) {
      return { ok: false, code: 'unknown_account', message: `账号 ${id} 不在 accounts.json 里。` }
    }
    const result = await updateAccountNote(this.config.managerDir, id, note)
    if (!result.updated) return { ok: false, code: result.reason || 'not_updated', message: '备注未写入。' }
    return { ok: true, code: 'renamed', id, note: result.note }
  }

  /**
   * 启动一次账号操作：
   * - `add`：调用管理器 `add <id> <备注>`，会弹出 Chrome 等待扫码登录并验证余额；
   * - `login`：对已存在账号 `login <id>` 重新抓 cookie。
   * 进程在后台跑，进度通过 accountJob 轮询，不阻塞 HTTP 请求。
   */
  async startAccountJob({ kind, id, note = '' }) {
    if (this.disposed) return { ok: false, code: 'disposed', message: '插件正在卸载。' }
    if (kind !== 'add' && kind !== 'login') throw new Error('kind 只能是 add 或 login')
    const trimmedNote = String(note ?? '').trim()
    if (trimmedNote.length > 40) {
      return { ok: false, code: 'invalid_note', message: '备注最多 40 个字符。' }
    }
    // 互斥判定和占位必须是同步的：下面有多个 await，若先等再占，两个并发请求会各开一个 Chrome。
    if (this.running || this.accountJob?.status === 'running' || this.accountJobReserved) {
      return { ok: false, code: 'already_running', message: '已经有一个管理器任务在运行，等它结束再操作账号。' }
    }
    this.accountJobReserved = true
    try {
      const accounts = await this.listAccounts()
      const known = accounts.map(account => account.id)
      if (kind === 'add' && known.includes(id)) {
        return { ok: false, code: 'already_exists', message: `账号 ${id} 已存在，请用该账号行上的「重新扫码登录」。` }
      }
      if (kind === 'login' && accounts.length > 0 && !known.includes(id)) {
        return { ok: false, code: 'unknown_account', message: `账号 ${id} 不在 accounts.json 里。` }
      }
      if (!(await this.managerReady())) {
        return { ok: false, code: 'manager_missing', message: '找不到 xmqb_manager.py，请检查管理器目录配置。' }
      }
      if (this.disposed) return { ok: false, code: 'disposed', message: '插件正在卸载。' }
      await this.ensurePython()
      if (this.disposed) return { ok: false, code: 'disposed', message: '插件正在卸载。' }
      const args = kind === 'add'
        ? ['xmqb_manager.py', 'add', id, trimmedNote]
        : ['xmqb_manager.py', 'login', id]
      // 开跑前清场：管理器会复用「同一个 profile」和「同一个调试端口」上已有的浏览器，
      // 那里面是上一次那个人的登录态，会让新账号直接抓到旧 cookie。必须在启动前断开。
      const port = kind === 'add' ? await nextFreePort(this.config.managerDir).catch(() => null) : accounts.find(account => account.id === id)?.port ?? null
      const sweep = await this.prepareAccountSession({ kind, id, port })
      const controller = new AbortController()
      const job = {
        kind,
        id,
        note: trimmedNote,
        port: sweep.port ?? port ?? null,
        status: 'running',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        ok: null,
        code: null,
        outputTail: '',
        logFile: null,
        ...(sweep.closedBrowsers ? { closedBrowsers: sweep.closedBrowsers } : {}),
        ...(sweep.clearedFiles.length > 0 ? { clearedFiles: sweep.clearedFiles } : {}),
        // add 失败时要回滚这条注册表：管理器是「先写注册表再登录」，失败会留下垃圾账号。
        createdByJob: kind === 'add',
      }
      this.accountJob = job
      this.accountJobController = controller
      this.invalidateDuplicates()
      this.ctx.logger.info(`[xmqb] 账号操作开始：${kind} ${id}（端口 ${job.port ?? '待定'}，清理旧会话 ${sweep.closedBrowsers} 个进程 / ${sweep.clearedFiles.length} 个文件）`)
      void this.runAccountJob(job, args, controller.signal)
      return { ok: true, kind, id, status: 'running', port: job.port, clearedFiles: sweep.clearedFiles }
    } finally {
      this.accountJobReserved = false
    }
  }

  profileDirFor(id) {
    const safe = safeAccountFileName(id)
    return safe ? path.join(this.config.managerDir, 'profiles', safe) : null
  }

  /** 是否有别的进程正持有磁盘锁（有的话不要动它的浏览器）。 */
  async managerLockPresent() {
    try {
      await access(this.lockFile)
      return true
    } catch {
      return false
    }
  }

  /**
   * 让这一次扫码从「干净会话」开始：
   * - 关掉占用该 profile 目录 / 该调试端口的 Chrome（管理器会复用它们）；
   * - 新增账号时清掉上次失败残留的 cookies/<id>.json 与 profiles/<id>/（否则新账号一开就“已登录”）。
   * 重新登录只关浏览器、保留 profile（保留的登录态正是它的价值）。
   */
  async prepareAccountSession({ kind, id, port }) {
    const result = { port: port ?? null, closedBrowsers: 0, clearedFiles: [] }
    const profileDir = this.profileDirFor(id)
    try {
      // 一次枚举同时按 profile 目录 + 调试端口清理，管理器才不会复用到旧会话。
      const pids = await closeChromeForSession({ profileDir, port })
      result.closedBrowsers += pids.length
    } catch (error) {
      this.ctx.logger.warn(`[xmqb] 关闭旧浏览器失败（继续执行）：${errorMessage(error)}`)
    }
    if (kind === 'add') {
      try {
        // 管理器的端口分配可能与插件预测不一致，只要它分到的端口上有浏览器就会复用；
        // 因此没人在跑批（无 lock）时，把管理器目录下所有 profiles 的浏览器一起清掉。
        if (!(await this.managerLockPresent())) {
          const pids = await closeChromeForManagerSessions(this.config.managerDir)
          result.closedBrowsers += pids.length
        }
      } catch (error) {
        this.ctx.logger.warn(`[xmqb] 清理管理器遗留浏览器失败（继续执行）：${errorMessage(error)}`)
      }
      try {
        const purged = await purgeAccountFiles(this.config.managerDir, id)
        result.clearedFiles = purged.purged
        if (purged.errors.length > 0) {
          // 目录被占用时 rm 会失败；这不影响新建，但要留痕。
          this.ctx.logger.warn(`[xmqb] 新增前清理残留不完整：${purged.errors.join('；')}`)
        }
      } catch (error) {
        this.ctx.logger.warn(`[xmqb] 新增前清理残留失败（继续执行）：${errorMessage(error)}`)
      }
    }
    return result
  }

  /**
   * 扫码期间盯着浏览器：用户把窗口叉掉后，管理器还会傻等到 180 秒，
   * 页面也会一直锁在「等待扫码」。这里发现 CDP 连续两次不可达就提前收工。
   *
   * 两个细节：
   * - 端口每次 tick 都优先从 `accounts.json` 重新读：插件预测的端口与管理器实际分配的
   *   可能不一致（`next_port` 被别的进程推进过），盯错端口就等于没看门狗；
   * - 从没见过浏览器上线（例如 Chrome 根本没启动）超过 `graceMs` 也要收工，
   *   否则一样会空等 3 分钟。
   */
  watchBrowser(job, controller, { intervalMs = 5000, missesBeforeAbort = 2, graceMs = 25_000 } = {}) {
    let seenAlive = false
    let misses = 0
    let stopped = false
    const startedAt = Date.parse(job.startedAt || '') || Date.now()
    const abort = (code, reason) => {
      stopped = true
      job.code = code
      this.ctx.logger.warn(`[xmqb] ${job.id} 的扫码窗口异常（${code}）：${reason}，提前结束等待`)
      controller.abort(new Error(reason))
    }
    const tick = async () => {
      if (stopped || controller.signal.aborted) return
      const port = (await this.resolveAccountPort(job.id).catch(() => null)) || job.port
      if (!port) {
        if (Date.now() - startedAt > graceMs) abort('browser_not_opened', '没有拿到调试端口，浏览器可能没启动')
        return
      }
      job.port = port
      if (await cdpAlive(port)) {
        seenAlive = true
        misses = 0
        return
      }
      if (!seenAlive) {
        if (Date.now() - startedAt > graceMs) abort('browser_not_opened', `端口 ${port} 一直没有 CDP 响应`)
        return
      }
      misses += 1
      if (misses >= missesBeforeAbort) abort('browser_closed', '浏览器窗口已关闭')
    }
    const timer = setInterval(() => void tick(), intervalMs)
    timer.unref?.()
    return {
      stop() {
        stopped = true
        clearInterval(timer)
      },
    }
  }

  async resolveAccountPort(id) {
    const accounts = await readAccounts(this.config.managerDir)
    return accounts.find(account => account.id === id)?.port ?? null
  }

  /** 用户点「取消扫码」：中断管理器子进程，并把这次打开的浏览器一起关掉。 */
  cancelAccountJob() {
    const job = this.accountJob
    if (!job || job.status !== 'running') {
      return { ok: false, code: 'no_job', message: '当前没有正在进行的扫码任务。' }
    }
    job.code = 'cancelled'
    job.cancelRequestedAt = new Date().toISOString()
    this.accountJobController?.abort(new Error('用户取消扫码'))
    this.ctx.logger.info(`[xmqb] 用户取消账号操作：${job.kind} ${job.id}`)
    return { ok: true, code: 'cancelled', status: 'running', job: this.accountJobInfo() }
  }

  /**
   * 账号操作的外壳：只在全部收尾（回滚、补清 profile、写日志）完成后才把 status 置为 done。
   * 之前 status 在收尾前就变成 done，轮询方（设置页/测试）会读到“完成”、但注册表/勾选还没改完。
   */
  async runAccountJob(job, args, signal) {
    try {
      await this.runAccountJobInner(job, args, signal)
    } catch (error) {
      job.ok = false
      job.code = job.code && job.code !== 'success' ? job.code : 'post_process_error'
      job.error = errorMessage(error)
      this.ctx.logger.warn(`[xmqb] 账号操作收尾异常 ${job.kind} ${job.id}：${job.error}`)
    } finally {
      job.status = 'done'
      job.finishedAt = new Date().toISOString()
      this.ctx.logger.info(`[xmqb] 账号操作结束：${job.kind} ${job.id} → ${job.code}${job.rolledBack ? '（已回滚注册表）' : ''}`)
    }
  }

  async runAccountJobInner(job, args, signal) {
    let result
    const watchdog = this.watchBrowser(job, this.accountJobController ?? new AbortController())
    try {
      result = await executeManager(this.config, {
        accountId: job.id,
        statusOnly: false,
        trigger: job.kind === 'add' ? 'add-account' : 'login-account',
        logDir: this.logDir,
        args,
        logPrefix: job.kind === 'add' ? 'add' : 'login',
        signal,
      })
    } catch (error) {
      result = { ok: false, code: 'runner_error', outputTail: '', logFile: null, error: errorMessage(error) }
    } finally {
      watchdog.stop()
      this.accountJobController = null
    }
    const failedMark = MANAGER_FAILURE_MARK.test(result.outputTail || '')
    let ok = result.ok === true && !failedMark
    /** cancel / browser_closed 这类「不是管理器报错，而是被外部结束」的原因要保留下来。 */
    const presetCode = job.code && job.code !== 'success' ? job.code : null
    job.ok = ok
    job.code = ok
      ? 'success'
      : presetCode || (result.code === 'success' ? 'process_failed' : result.code || 'process_failed')
    job.outputTail = result.outputTail || ''
    job.logFile = result.logFile || null
    if (result.error) job.error = result.error
    if (ok) {
      try {
        const fingerprints = await readAccountFingerprints(this.config.managerDir)
        const duplicateOf = findDuplicateAccounts(fingerprints)[job.id]
        if (duplicateOf) {
          job.duplicateOf = duplicateOf
          // 硬拦截：新增出来的又是同一个小米账号，就直接回滚，别留一个重复条目继续跑两遍。
          if (shouldBlockDuplicate({ kind: job.kind, duplicateOf, allowDuplicateAccounts: this.config.allowDuplicateAccounts })) {
            ok = false
            job.ok = false
            job.code = 'duplicate_account'
            job.error = `账号 ${job.id} 与 ${duplicateOf} 是同一个小米账号，已阻止这次新增并回滚。`
            this.ctx.logger.warn(`[xmqb] 阻止重复新增 ${job.id}：与 ${duplicateOf} 同一个小米账号，已回滚`)
            this.invalidateDuplicates()
          }
        }
        if (ok && job.kind === 'add' && !String(job.note || '').trim()) {
          const fingerprint = fingerprints[job.id]
          if (fingerprint) {
            // 备注留空时用身份指纹前 8 位当可辨识的默认名（哈希，不含任何凭证原文）。
            const note = `小米账号 ${fingerprint.slice(0, 8)}`
            const renamed = await updateAccountNote(this.config.managerDir, job.id, note)
            if (renamed.updated) job.autoNote = note
          }
        }
      } catch {
        // 指纹读取或备注写入失败不改变“账号已新增成功”这个事实。
      }
    }
    // 日志收尾放在重复判定之后：否则被拦截的重复新增会在日志头上写成 success，排查时被误导。
    if (result.logFile && !result.logError) {
      try {
        await finalizeRunLog(result.logFile, {
          ok,
          code: job.code,
          trigger: job.kind === 'add' ? 'add-account' : 'login-account',
          accountId: job.id,
          outputTail: undefined,
        })
      } catch {
        // 日志收尾失败不影响账号操作结果。
      }
    }
    if (ok && job.kind === 'add') {
      // 新增成功的账号自动加入勾选，省得用户再点一次。
      try {
        const selection = await this.readSelection()
        if (selection.length > 0 && !selection.includes(job.id)) {
          await this.saveSelection(selection.concat([job.id]))
        }
      } catch {
        // 勾选写入失败不改变“账号已新增成功”这个事实。
      }
    }
    if (!ok && job.kind === 'add' && job.createdByJob) {
      // 管理器是「先把账号写进注册表、再去登录」。登录失败/取消时要回滚，
      // 否则页面上会多出一个没有凭证的空壳账号，看着就像“加进来的还是旧账号”。
      try {
        const removal = await removeAccountFromRegistry(this.config.managerDir, job.id)
        // not_found 说明管理器压根没写进去（例如启动就失败），同样算“注册表干净”。
        if (removal.removed || removal.reason === 'not_found') {
          job.rolledBack = true
          if (removal.removed) {
            const purged = await purgeAccountFiles(this.config.managerDir, job.id)
            job.clearedFiles = (job.clearedFiles || []).concat(purged.purged)
            if (purged.errors.length > 0) job.purgeErrors = purged.errors
          }
          this.invalidateDuplicates()
        }
      } catch (error) {
        this.ctx.logger.warn(`[xmqb] 新增失败后回滚 ${job.id} 失败：${errorMessage(error)}`)
      }
    }
    // 不论成败，都关掉本次打开的浏览器：它占着 profiles/<id>，下次「新增」复用它就会带上旧登录态。
    try {
      const pids = await killChromeForProfile(this.profileDirFor(job.id), { port: job.port })
      if (pids.length > 0) job.closedBrowserProcesses = pids.length
    } catch (error) {
      this.ctx.logger.warn(`[xmqb] 关闭 ${job.id} 的浏览器失败：${errorMessage(error)}`)
    }
    // 回滚时先删 profiles/<id>、浏览器可能还开着它（Windows → EBUSY），刚才那次清理会失败。
    // 关掉浏览器后再补一遍，确保不留下一个已登录、却不在 accounts.json 里的孤儿 profile。
    if (!ok && job.kind === 'add' && job.rolledBack) {
      try {
        const retried = await purgeAccountFiles(this.config.managerDir, job.id)
        job.clearedFiles = (job.clearedFiles || []).concat(retried.purged)
        if (retried.errors.length > 0) {
          job.purgeErrors = (job.purgeErrors || []).concat(retried.errors)
          this.ctx.logger.warn(`[xmqb] ${job.id} 的 profile 在浏览器关闭后仍未删净：${retried.errors.join('；')}`)
        }
      } catch (error) {
        this.ctx.logger.warn(`[xmqb] 关闭浏览器后补清 ${job.id} 失败：${errorMessage(error)}`)
      }
    }
  }

  /** 从注册表删除账号，可选连带清掉 cookies/ 与 profiles/ 下的本地凭证。 */
  async removeAccount({ id, purge = false }) {
    if (this.disposed) return { ok: false, code: 'disposed', message: '插件正在卸载。' }
    if (this.running || this.accountJob?.status === 'running' || this.accountJobReserved) {
      return { ok: false, code: 'already_running', message: '管理器任务正在运行，等它结束再删除账号。' }
    }
    const accounts = await this.listAccounts()
    if (!accounts.some(account => account.id === id)) {
      return { ok: false, code: 'unknown_account', message: `账号 ${id} 不在 accounts.json 里。` }
    }
    const removal = await removeAccountFromRegistry(this.config.managerDir, id)
    if (!removal.removed) {
      return { ok: false, code: removal.reason || 'not_removed', message: `账号 ${id} 未被删除。` }
    }
    let purged = []
    let purgeError = null
    let purgeHint = null
    if (purge) {
      try {
        const purgedResult = await purgeAccountFiles(this.config.managerDir, id)
        purged = purgedResult.purged
        if (purgedResult.errors.length > 0) {
          purgeError = purgedResult.errors.join('；')
          // Windows 上 Chrome 还开着这个账号的 profile 时目录删不掉，属正常占用，给出明确下一步。
          if (/EBUSY|EPERM|EACCES/.test(purgeError)) {
            purgeHint = `该账号的 Chrome 窗口还开着（或占用 profiles/${id}），先关掉它，再点一次「删除」并勾上「同时删除本地凭证」即可彻底清理。`
          }
          this.ctx.logger.warn(`[xmqb] 账号 ${id} 凭证清理不完整：${purgeError}`)
        }
      } catch (error) {
        purgeError = errorMessage(error)
        this.ctx.logger.warn(`[xmqb] 账号 ${id} 凭证清理失败：${purgeError}`)
      }
    }
    let selectionUpdated = false
    try {
      const selection = await this.readSelection()
      if (selection.includes(id)) {
        await this.saveSelection(selection.filter(item => item !== id))
        selectionUpdated = true
      }
    } catch {
      // 勾选自愈会在下次读取时按注册表过滤，这里失败不影响删除。
    }
    if (this.accountJob && this.accountJob.id === id) this.accountJob = null
    this.invalidateDuplicates()
    this.ctx.logger.info(`[xmqb] 账号已删除：${id}${purge ? `（清理 ${purged.length} 个本地文件/目录）` : ''}`)
    return {
      ok: true,
      code: 'removed',
      id,
      port: removal.port,
      note: removal.note,
      purged,
      selectionUpdated,
      ...(purgeError ? { purgeError } : {}),
      ...(purgeHint ? { purgeHint } : {}),
    }
  }

  async readSavedState() {
    try {
      const saved = JSON.parse(await readFile(this.stateFile, 'utf8'))
      if (saved && typeof saved === 'object') {
        return {
          lastAttemptDate: typeof saved.lastAttemptDate === 'string' ? saved.lastAttemptDate : null,
          lastRun: saved.lastRun && typeof saved.lastRun === 'object' ? saved.lastRun : null,
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    return { lastAttemptDate: null, lastRun: null }
  }

  async init() {
    try {
      this.state = await this.readSavedState()
    } catch (error) {
      this.ctx.logger.warn(`[xmqb] 状态文件读取失败，将使用空状态：${errorMessage(error)}`)
    }
  }

  async saveState() {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    const temporary = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.stateFile)
  }

  /**
   * 选定本次要用的 Python 解释器，并写回运行时配置（`pythonCommand` + `pythonArgs`）。
   * 结果会缓存；`force` 时重新枚举候选再探测一遍。
   */
  async ensurePython({ force = false } = {}) {
    if (this.pythonResolution && !force) return this.pythonResolution
    if (this.pythonProbing) return this.pythonProbing
    this.pythonProbing = (async () => {
      let installPaths = []
      try {
        installPaths = await this.discoverInstallPaths()
      } catch {
        installPaths = []
      }
      const candidates = interpreterCandidates({
        explicit: this.pythonConfigured,
        installPaths,
        // 正常路径尊重用户显式配置；重新探测（force）时放开自动候选，用于“缺少 requests”补救。
        includeAuto: force || !this.pythonConfigured || this.pythonConfigured === 'python' || this.pythonConfigured === 'python3',
      })
      const resolution = await this.resolveInterpreter(candidates)
      this.pythonResolution = resolution
      this.config.pythonCommand = resolution.command
      this.config.pythonArgs = resolution.args
      if (resolution.resolved) {
        this.ctx.logger.info(`[xmqb] 使用 Python 解释器：${describeInterpreter(resolution)}（来源 ${resolution.source}）`)
      } else {
        this.ctx.logger.warn(`[xmqb] ${resolution.warning}（当前仍使用 ${describeInterpreter(resolution)}）`)
      }
      return resolution
    })()
    try {
      return await this.pythonProbing
    } finally {
      this.pythonProbing = null
    }
  }

  /** 设置页展示用的解释器信息；尚未探测过时先返回“检测中”并顺手触发一次后台探测。 */
  pythonInfo() {
    const resolution = this.pythonResolution
    if (!resolution) {
      if (!this.pythonProbing) void this.ensurePython().catch(() => {})
      return {
        configured: this.pythonConfigured || null,
        command: null,
        args: [],
        resolved: null,
        source: null,
        checkedAt: null,
        pending: true,
      }
    }
    return {
      configured: this.pythonConfigured || null,
      command: resolution.command,
      args: resolution.args,
      resolved: resolution.resolved === true,
      source: resolution.source,
      checkedAt: resolution.checkedAt,
      pending: false,
      ...(resolution.warning ? { warning: resolution.warning } : {}),
      display: describeInterpreter(resolution),
    }
  }

  /** 读取管理器账号列表；注册表缺失或损坏时返回空数组。 */
  async listAccounts() {
    return readAccounts(this.config.managerDir)
  }

  /** 读取设置页的账号勾选结果。 */
  async readSelection() {
    return readSelection(this.stateDir)
  }

  /** 保存设置页的账号勾选结果。 */
  async saveSelection(ids) {
    return writeSelection(this.stateDir, ids)
  }

  /** 只读地算出本次实际要跑的账号，供状态查询与设置页展示使用。 */
  async plannedTargets(explicitIds = []) {
    const accounts = await this.listAccounts()
    const selection = await this.readSelection()
    const normalized = normalizeAccountIds(explicitIds)
    const { targets, unknown } = resolveTargets({
      accounts,
      explicitIds: normalized,
      configAccountId: this.config.accountId || '',
      selection,
    })
    return { accounts, selection, targets, unknown }
  }

  async status(includeLog = false) {
    const managerReady = await this.managerReady()
    const current = zonedParts(new Date(), this.config.timeZone)
    const planned = await this.plannedTargets().catch(() => ({ accounts: [], selection: [], targets: [] }))
    const duplicates = await this.duplicateAccounts()
    // 注册表损坏时 readAccounts 会当空表，面板看起来“账号都没了”；这里把真实原因带出去。
    const registry = await registryHealth(this.config.managerDir).catch(error => ({
      ok: false,
      error: errorMessage(error),
    }))
    const result = {
      ok: true,
      enabled: this.config.enabled,
      managerReady,
      registry,
      managerDir: this.config.managerDir,
      stateDir: this.stateDir,
      lockFile: this.lockFile,
      running: this.running,
      schedule: {
        dailyTime: this.config.dailyTime,
        timeZone: this.config.timeZone,
        catchUp: this.config.catchUp,
        runOnStart: this.config.runOnStart,
        currentLocalDate: current.date,
        currentLocalTime: current.time,
      },
      accountId: this.config.accountId || null,
      // 配置里的单账号已被删掉时不要再无视勾选，status 里明确提示一下。
      configAccountIdMissing: Boolean(this.config.accountId) && !(planned.accounts || []).some(account => account.id === this.config.accountId),
      python: this.pythonInfo(),
      accounts: planned.accounts || [],
      selection: planned.selection || [],
      duplicates,
      plannedAccounts: (planned.targets || []).map(account => account.id),
      accountJob: this.accountJobInfo(),
      lastAttemptDate: this.state.lastAttemptDate,
      lastRun: this.state.lastRun,
    }
    if (includeLog && this.state.lastRun?.logFile) {
      const logFile = this.state.lastRun.logFile
      const relative = path.relative(path.resolve(this.logDir), path.resolve(logFile))
      const insideLogDir = relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      if (!insideLogDir) {
        result.logError = '日志路径不在当前插件日志目录中，已拒绝读取。'
      } else {
        try {
          const rawLog = await readFile(logFile, 'utf8')
          result.logTail = redactSecrets(tail(rawLog))
          result.logTruncated = rawLog.length > 6000
          result.logTotalChars = rawLog.length
        } catch (error) {
          result.logError = errorMessage(error)
        }
      }
    }
    return result
  }

  /** 读取上一次运行日志尾部，供设置页“查看日志”使用。 */
  async lastLog(limit = 4000) {
    const logFile = this.state.lastRun?.logFile
    if (!logFile) return { ok: true, logFile: null, logTail: '', message: '还没有运行记录。' }
    const relative = path.relative(path.resolve(this.logDir), path.resolve(logFile))
    const insideLogDir = relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    if (!insideLogDir) return { ok: false, logFile, error: '日志路径不在当前插件日志目录中，已拒绝读取。' }
    try {
      const rawLog = await readFile(logFile, 'utf8')
      return {
        ok: true,
        logFile,
        logTail: redactSecrets(tail(rawLog, limit)),
        logTruncated: rawLog.length > limit,
        logTotalChars: rawLog.length,
      }
    } catch (error) {
      return { ok: false, logFile, error: errorMessage(error) }
    }
  }

  /** 依次执行一批账号；单个账号失败不会中断后续账号。 */
  async executeBatch(targets, { statusOnly, trigger, signal }) {
    if (targets.length === 0) {
      const single = await executeManager(this.config, {
        accountId: '',
        statusOnly,
        trigger,
        signal,
        logDir: this.logDir,
      })
      return [single]
    }
    const results = []
    for (const account of targets) {
      if (signal?.aborted) break
      results.push(await executeManager(this.config, {
        accountId: account.id,
        statusOnly,
        trigger,
        signal,
        logDir: this.logDir,
      }))
    }
    return results
  }

  /** 把多个账号的执行结果合成一个批次结果。 */
  aggregateResults(results, { trigger, statusOnly }) {
    if (results.length === 0) {
      return {
        ok: false,
        code: 'cancelled',
        trigger,
        statusOnly,
        accountId: null,
        accounts: [],
        logFile: null,
        message: '执行在开始前被取消。',
      }
    }
    const accounts = results.map(item => ({
      id: item.accountId,
      ok: item.ok,
      code: item.code,
      exitCode: item.exitCode,
      logFile: item.logFile,
      outputTail: tail(item.outputTail || '', 1200),
      ...(item.error ? { error: item.error } : {}),
    }))
    if (results.length === 1) {
      return { ...results[0], accounts }
    }
    const ok = results.every(item => item.ok)
    const code = results.some(item => item.code === 'cancelled')
      ? 'cancelled'
      : results.some(item => item.code === 'timeout')
        ? 'timeout'
        : ok
          ? 'success'
          : 'process_failed'
    const joinedTail = []
    for (const item of results) {
      joinedTail.push(`--- ${item.accountId || '全部账号'} ---`, item.outputTail || '')
    }
    return {
      ok,
      code,
      trigger,
      statusOnly,
      accountId: null,
      startedAt: results[0].startedAt,
      finishedAt: results[results.length - 1].finishedAt,
      logFile: results[results.length - 1].logFile,
      accounts,
      outputTail: tail(joinedTail.join('\n'), BATCH_OUTPUT_LIMIT),
    }
  }

  /** 先给每个账号日志收尾，再给批次日志补一条汇总。 */
  async finalizeLogs(result) {
    const entries = result.accounts || []
    const stripped = entries.map(({ outputTail, ...rest }) => rest)
    if (entries.length <= 1) {
      if (!result.logFile || result.logError) return
      await finalizeRunLog(result.logFile, { ...result, accounts: stripped, outputTail: undefined })
      return
    }
    for (const entry of entries) {
      if (!entry.logFile || entry.logError) continue
      try {
        await finalizeRunLog(entry.logFile, { ...entry, outputTail: undefined })
      } catch {
        // 单个账号日志收尾失败不影响批次结果，失败会由下方汇总日志记录。
      }
    }
    if (result.logFile) {
      await finalizeRunLog(result.logFile, {
        ...result,
        accounts: stripped,
        outputTail: undefined,
      })
    }
  }

  /**
   * 同一个小米账号被重复登记时只跑最早的那一条，避免把同一份凭证提交两遍。
   * 返回 { targets, skipped }；若全是重复条目，则保留第一条，避免退化成“跑全部账号”。
   */
  async effectiveTargets(targets) {
    const list = Array.isArray(targets) ? targets : []
    if (list.length < 2) return { targets: list, skipped: [] }
    const duplicates = await this.duplicateAccounts()
    const kept = []
    const skipped = []
    for (const account of list) {
      const duplicateOf = duplicates[account.id]
      if (duplicateOf) skipped.push({ id: account.id, duplicateOf })
      else kept.push(account)
    }
    if (kept.length === 0) return { targets: [list[0]], skipped: [] }
    return { targets: kept, skipped }
  }

  async run(options = {}) {
    const token = {}
    try {
      return await this.runOnce(options, token)
    } finally {
      // 兜底复位，但只复位“自己那次”：被互斥挡下的调用不能把别人的 running 清掉。
      if (this.runToken === token) {
        this.running = false
        this.activeController = null
        this.runToken = null
      }
    }
  }

  async runOnce({
    accountId = '',
    accountIds = [],
    statusOnly = false,
    trigger = 'manual',
    scheduledDate = null,
    signal,
  } = {}, runToken = null) {
    if (this.disposed) return { ok: false, code: 'disposed', message: '插件正在卸载。' }
    if (this.running) return { ok: false, code: 'already_running', message: '当前进程已有一个小米钱包任务在运行。' }
    if (this.accountJob?.status === 'running' || this.accountJobReserved) {
      return {
        ok: false,
        code: 'already_running',
        message: '正在扫码新增/重新登录账号，等它结束后再执行任务（否则会抢同一个 Chrome 端口）。',
      }
    }

    let explicitIds = normalizeAccountIds(accountIds)
    if (explicitIds.length === 0 && accountId) {
      explicitIds = [accountId]
    }
    try {
      explicitIds = explicitIds.map(id => normalizeAccountId(id)).filter(Boolean)
    } catch (error) {
      return { ok: false, code: 'invalid_account_id', message: errorMessage(error) }
    }

    this.running = true
    this.runToken = runToken
    const controller = new AbortController()
    this.activeController = controller
    const onAbort = () => controller.abort(signal?.reason)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    let lock = null
    let result
    let recordResult = true
    try {
      lock = await acquireManagerLock(this.lockFile, this.lockTtlMs)
      this.state = await this.readSavedState()
      if (scheduledDate && this.state.lastAttemptDate === scheduledDate) {
        result = {
          ok: true,
          code: 'already_attempted',
          trigger,
          statusOnly,
          accountId: null,
          accounts: [],
          message: '共享状态显示当天已经执行过，本次不再重复。',
          logFile: null,
        }
        recordResult = false
      } else {
        const planned = await this.plannedTargets(explicitIds)
        if (planned.unknown.length > 0) {
          result = {
            ok: false,
            code: 'unknown_account',
            trigger,
            statusOnly,
            accountId: null,
            accounts: [],
            unknownAccounts: planned.unknown,
            message: `账号不存在：${planned.unknown.join(', ')}`,
            logFile: null,
          }
          recordResult = false
        } else {
          const effective = await this.effectiveTargets(planned.targets)
          const first = await this.ensurePython()
          const results = await this.executeBatch(effective.targets, {
            statusOnly,
            trigger,
            signal: controller.signal,
          })
          result = this.aggregateResults(results, { trigger, statusOnly })
          // 管理器报缺少 requests 时，换一个解释器再跑一次，避免用户手动改配置。
          if (result.ok !== true && MISSING_REQUESTS.test(result.outputTail || '')) {
            const retry = await this.ensurePython({ force: true })
            const switched =
              retry.command !== first.command ||
              (retry.args || []).join(' ') !== (first.args || []).join(' ')
            if (switched && !signal?.aborted) {
              this.ctx.logger.warn(`[xmqb] 解释器缺少 requests，改用 ${describeInterpreter(retry)} 重试`)
              const retried = await this.executeBatch(effective.targets, {
                statusOnly,
                trigger,
                signal: controller.signal,
              })
              result = { ...this.aggregateResults(retried, { trigger, statusOnly }), pythonRetried: true }
            }
          }
          if (effective.skipped.length > 0) {
            const detail = effective.skipped.map(item => `${item.id}（与 ${item.duplicateOf} 同一个小米账号）`).join('、')
            this.ctx.logger.warn(`[xmqb] 跳过重复账号：${detail}`)
            result.skippedDuplicates = effective.skipped
            result.message = result.message
              ? `${result.message} 已跳过重复账号 ${detail}。`
              : `已跳过重复账号 ${detail}。`
          }
        }
      }
    } catch (error) {
      const conflict = error?.code === 'already_running'
      result = {
        ok: false,
        code: conflict ? 'already_running' : lock ? 'runner_error' : 'lock_error',
        trigger,
        statusOnly,
        accountId: null,
        accounts: [],
        logFile: null,
        error: errorMessage(error),
        ...(error?.owner ? { owner: error.owner } : {}),
      }
      if (conflict) recordResult = false
    }

    if (lock && recordResult) {
      if (scheduledDate) this.state.lastAttemptDate = scheduledDate
      this.state.lastRun = result
      try {
        await this.saveState()
      } catch (error) {
        result.stateSaveError = errorMessage(error)
        this.ctx.logger.warn(`[xmqb] 运行状态保存失败：${result.stateSaveError}`)
      }
    }

    if (lock) {
      try {
        await lock.release()
      } catch (error) {
        result.lockReleaseError = errorMessage(error)
        this.ctx.logger.warn(`[xmqb] 磁盘锁释放失败：${result.lockReleaseError}`)
      }
    }

    if (result.logFile && !result.logError) {
      try {
        await this.finalizeLogs(result)
      } catch (error) {
        result.logError = errorMessage(error)
        if (lock && recordResult) await this.saveState().catch(() => {})
      }
    }

    this.running = false
    this.runToken = null
    this.activeController = null
    signal?.removeEventListener('abort', onAbort)
    // 跑过一轮后 cookie 可能被管理器刷新，指纹缓存同步失效。
    if (result.ok === true) this.invalidateDuplicates()
    return result
  }

  start() {
    if (!this.config.enabled || this.disposed) return
    const tick = () => void this.tick()
    this.timer = setInterval(tick, 20_000)
    this.timer.unref?.()
    if (this.config.runOnStart) {
      const today = zonedParts(new Date(), this.config.timeZone).date
      // 不传 accountId：让设置页勾选优先，accountId 配置只作为“没有勾选时的兜底”。
      void this.run({
        trigger: 'startup',
        scheduledDate: today,
      }).catch(error => this.ctx.logger.warn(`[xmqb] 启动执行失败：${errorMessage(error)}`))
    } else {
      tick()
    }
  }

  async tick() {
    if (this.disposed || this.running) return
    // 正在扫码新增/重新登录时必须让路：否则 refresh_one 会复用登录中的 CDP 端口，
    // 可能抓到不完整的 cookie 并覆盖该账号的凭证。
    if (this.accountJob?.status === 'running' || this.accountJobReserved) return
    const now = new Date()
    const current = zonedParts(now, this.config.timeZone)
    const due = shouldTrigger(now, {
      dailyTime: this.config.dailyTime,
      timeZone: this.config.timeZone,
      catchUp: this.config.catchUp,
      lastAttemptDate: this.state.lastAttemptDate,
    })
    if (!due) return
    try {
      const result = await this.run({
        trigger: 'schedule',
        scheduledDate: current.date,
      })
      if (result.code === 'already_running' && !this.running) {
        // 账号操作刚结束或其它实例占锁：等下一轮 tick 再试，不写 lastAttemptDate。
        this.ctx.logger.info('[xmqb] 本次定时触发被占用，稍后重试。')
        return
      }
      this.ctx.logger.info(`[xmqb] 每日任务进程结束：${result.code}，日志：${result.logFile || '无'}`)
    } catch (error) {
      this.ctx.logger.warn(`[xmqb] 每日调度失败：${errorMessage(error)}`)
    }
  }

  stop() {
    this.disposed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.activeController?.abort(new Error('插件卸载'))
    // 账号操作的子进程也要一起收掉，否则插件卸载后 Chrome/管理器会继续挂着。
    this.accountJobController?.abort(new Error('插件卸载'))
    this.accountJobController = null
  }
}
