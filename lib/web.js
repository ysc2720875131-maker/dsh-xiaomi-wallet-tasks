import { errorMessage, normalizeAccountId, tail } from './utils.js'

export const WEB_BASE = '/plugins/dsh-xiaomi-wallet-tasks'

const MAX_BODY_BYTES = 64 * 1024

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体超过 64 KiB 上限')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须是 JSON 对象')
  return parsed
}

/** 只允许本机来源；桌面端的 IPC 桥不携带 Origin，此时放行。 */
function originAllowed(req) {
  const origin = req.headers?.origin
  if (!origin) return true
  try {
    const host = new URL(origin).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

/** 把服务状态压成设置页需要的精简结构，避免把完整日志塞进浏览器。 */
export async function buildPanelState(service) {
  const status = await service.status(false)
  const lastRun = status.lastRun
    ? {
        ok: status.lastRun.ok === true,
        code: status.lastRun.code ?? null,
        trigger: status.lastRun.trigger ?? null,
        startedAt: status.lastRun.startedAt ?? null,
        finishedAt: status.lastRun.finishedAt ?? null,
        lastAttemptDate: status.lastAttemptDate ?? null,
        accounts: (status.lastRun.accounts ?? []).map(account => ({
          id: account.id ?? null,
          ok: account.ok === true,
          code: account.code ?? null,
        })),
        outputTail: tail(status.lastRun.outputTail || '', 1200),
        skippedDuplicates: Array.isArray(status.lastRun.skippedDuplicates) ? status.lastRun.skippedDuplicates : [],
      }
    : null
  return {
    ok: true,
    enabled: status.enabled === true,
    running: status.running === true,
    managerReady: status.managerReady === true,
    registry: status.registry ?? null,
    managerDir: status.managerDir,
    stateDir: status.stateDir,
    logDir: service.logDir,
    schedule: status.schedule,
    accountId: status.accountId,
    configAccountIdMissing: status.configAccountIdMissing === true,
    python: status.python ?? null,
    accounts: status.accounts ?? [],
    duplicates: status.duplicates ?? {},
    selection: status.selection ?? [],
    plannedAccounts: status.plannedAccounts ?? [],
    accountJob: status.accountJob ?? null,
    lastRun,
  }
}

export function registerWebRoutes(ctx, service) {
  const disposers = []
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/state`,
    handler: async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '仅支持 GET' })
      if (!originAllowed(req)) return sendJson(res, 403, { ok: false, error: '来源不被允许' })
      try {
        sendJson(res, 200, await buildPanelState(service))
      } catch (error) {
        sendJson(res, 500, { ok: false, error: errorMessage(error) })
      }
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/selection`,
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' })
      if (!originAllowed(req)) return sendJson(res, 403, { ok: false, error: '来源不被允许' })
      try {
        const body = await readJsonBody(req)
        if (!Array.isArray(body.selected)) {
          return sendJson(res, 400, { ok: false, error: 'selected 必须是账号 ID 数组' })
        }
        const accounts = await service.listAccounts()
        const known = accounts.map(account => account.id)
        await service.saveSelection(body.selected.filter(id => typeof id === 'string' && known.includes(id)))
        sendJson(res, 200, await buildPanelState(service))
      } catch (error) {
        sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/run`,
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' })
      if (!originAllowed(req)) return sendJson(res, 403, { ok: false, error: '来源不被允许' })
      try {
        const body = await readJsonBody(req)
        const statusOnly = body.status_only === true
        const accountIds = Array.isArray(body.account_ids) ? body.account_ids : []
        const result = await service.run({ accountIds, statusOnly, trigger: 'manual' })
        sendJson(res, 200, {
          ok: result.ok === true,
          code: result.code ?? null,
          message: result.message ?? null,
          trigger: result.trigger ?? null,
          skippedDuplicates: Array.isArray(result.skippedDuplicates) ? result.skippedDuplicates : [],
          pythonRetried: result.pythonRetried === true,
          accounts: (result.accounts ?? []).map(account => ({
            id: account.id ?? null,
            ok: account.ok === true,
            code: account.code ?? null,
            logFile: account.logFile ?? null,
          })),
          outputTail: tail(result.outputTail || '', 1200),
          logFile: result.logFile ?? null,
        })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: errorMessage(error) })
      }
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/log`,
    handler: async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '仅支持 GET' })
      if (!originAllowed(req)) return sendJson(res, 403, { ok: false, error: '来源不被允许' })
      try {
        sendJson(res, 200, await service.lastLog(4000))
      } catch (error) {
        sendJson(res, 500, { ok: false, error: errorMessage(error) })
      }
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/python`,
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' })
      if (!originAllowed(req)) return sendJson(res, 403, { ok: false, error: '来源不被允许' })
      try {
        await service.ensurePython({ force: true })
        const state = await buildPanelState(service)
        sendJson(res, 200, { ok: true, python: state.python })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: errorMessage(error) })
      }
    },
  }))

  const accountJobRoute = kind => async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' })
    if (!originAllowed(req)) return sendJson(res, 403, { ok: false, error: '来源不被允许' })
    try {
      const body = await readJsonBody(req)
      const id = normalizeAccountId(body.id)
      if (!id) return sendJson(res, 400, { ok: false, error: '账号 ID 不能为空' })
      const note = String(body.note ?? '').trim()
      if (note.length > 40) return sendJson(res, 400, { ok: false, error: '备注最多 40 个字符' })
      const result = await service.startAccountJob({ kind, id, note })
      const status = result.ok ? 200 : result.code === 'already_running' ? 409 : 400
      sendJson(res, status, { ...result, job: service.accountJobInfo() })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: errorMessage(error) })
    }
  }

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/accounts/add`,
    handler: accountJobRoute('add'),
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/accounts/login`,
    handler: accountJobRoute('login'),
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/accounts/cancel`,
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' })
      if (!originAllowed(req)) return sendJson(res, 403, { ok: false, error: '来源不被允许' })
      try {
        await readJsonBody(req).catch(() => ({}))
        const result = service.cancelAccountJob()
        sendJson(res, result.ok ? 200 : 409, { ...result, panel: await buildPanelState(service) })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/accounts/remove`,
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' })
      if (!originAllowed(req)) return sendJson(res, 403, { ok: false, error: '来源不被允许' })
      try {
        const body = await readJsonBody(req)
        if (body.confirm !== true) {
          return sendJson(res, 400, { ok: false, error: '删除账号需要显式确认（confirm: true）' })
        }
        const id = normalizeAccountId(body.id)
        if (!id) return sendJson(res, 400, { ok: false, error: '账号 ID 不能为空' })
        const result = await service.removeAccount({ id, purge: body.purge === true })
        if (result.ok !== true) {
          const status = result.code === 'already_running' ? 409 : 400
          return sendJson(res, status, result)
        }
        sendJson(res, 200, { ...result, panel: await buildPanelState(service) })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${WEB_BASE}/accounts/note`,
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' })
      if (!originAllowed(req)) return sendJson(res, 403, { ok: false, error: '来源不被允许' })
      try {
        const body = await readJsonBody(req)
        const id = normalizeAccountId(body.id)
        if (!id) return sendJson(res, 400, { ok: false, error: '账号 ID 不能为空' })
        const note = String(body.note ?? '').trim()
        if (note.length > 40) return sendJson(res, 400, { ok: false, error: '备注最多 40 个字符' })
        const result = await service.renameAccount({ id, note })
        if (result.ok !== true) return sendJson(res, 400, result)
        sendJson(res, 200, { ...result, panel: await buildPanelState(service) })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
    },
  }))

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 路由已随 webServer 一起卸载时忽略重复释放。
      }
    }
  }
}
