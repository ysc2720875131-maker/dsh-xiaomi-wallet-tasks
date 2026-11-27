import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { WalletTaskService } from './lib/service.js'
import { validateDailyTime, validateTimeZone } from './lib/time.js'
import { errorMessage, normalizeAccountId } from './lib/utils.js'
import { registerWebRoutes } from './lib/web.js'

export const name = 'dsh-xiaomi-wallet-tasks'
export const inject = ['tools']

export const Config = z.object({
  enabled: z.boolean().default(true),
  managerDir: z.string().default(''),
  pythonCommand: z.string().default(''),
  dailyTime: z.string().default('08:00'),
  timeZone: z.string().default('Asia/Shanghai'),
  accountId: z.string().default(''),
  stateDir: z.string().default(''),
  catchUp: z.boolean().default(true),
  runOnStart: z.boolean().default(false),
  timeoutMinutes: z.number().step(1).min(1).max(180).default(30),
  /** 默认禁止把同一个小米账号重复新增；需要刻意开两个 ID 时再打开。 */
  allowDuplicateAccounts: z.boolean().default(false),
})

const JSON_OUTPUT = {
  schema: { type: 'json' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

/** 配置项校验失败时回退默认值，只留一条告警，不阻断插件加载。 */
function withFallback(ctx, label, parse, fallback) {
  try {
    return parse()
  } catch (error) {
    ctx.logger.warn(`[xmqb] 配置 ${label} 无效（${errorMessage(error)}），已回退为 ${JSON.stringify(fallback)}。`)
    return fallback
  }
}

export async function apply(ctx, rawConfig) {
  const managerDir = String(rawConfig.managerDir || '').trim()
  const pythonCommand = String(rawConfig.pythonCommand || '').trim()
  if (!managerDir) throw new Error('managerDir 不能为空。')
  const config = {
    ...rawConfig,
    managerDir,
    // 留空表示自动探测：依次尝试 python / python3 / py -3 / 常见安装路径，取第一个能 import requests 的。
    pythonCommand,
    pythonArgs: [],
    // 配置写错（例如 dailyTime 写成 8:00、accountId 带空格/中文）时不要让整个插件加载失败：
    // 插件挂掉 = 设置页整块消失、路由全 404，用户根本没法进面板去改。这里回退默认值并告警。
    dailyTime: withFallback(ctx, 'dailyTime', () => validateDailyTime(rawConfig.dailyTime), '08:00'),
    timeZone: withFallback(ctx, 'timeZone', () => validateTimeZone(rawConfig.timeZone), 'Asia/Shanghai'),
    accountId: withFallback(ctx, 'accountId', () => normalizeAccountId(rawConfig.accountId), ''),
    // 布尔项也做一次收敛：YAML 里写成字符串 "true"/"false" 时不要让它变成“意外的真值”。
    allowDuplicateAccounts: rawConfig.allowDuplicateAccounts === true || rawConfig.allowDuplicateAccounts === 'true',
    stateDir: String(rawConfig.stateDir || '').trim(),
  }
  const service = new WalletTaskService(ctx, config)
  await service.init()

  ctx.tools.register(defineTool({
    name: 'xmqb_wallet_run',
    description: '立即调用用户现有的 XMQB 多账号管理器，执行小米钱包玩家视界常规每日任务。account_ids 省略时按用户勾选或全部账号依次执行；status_only=true 时只查询，不写任务。不会自动兑换，也不会启用 RPA。',
    parameters: {
      account_id: { type: 'string', description: '可选单个账号 ID，只允许字母、数字、下划线和连字符；省略则使用勾选或全部账号。' },
      account_ids: { type: 'array', items: { type: 'string' }, description: '可选多个账号 ID，按顺序逐个执行；与 account_id 同时给出时以本字段为准。' },
      status_only: { type: 'boolean', description: '是否只查询余额和任务状态，默认 false。' },
    },
    output: JSON_OUTPUT,
    timeoutMs: (config.timeoutMinutes * 8 + 5) * 60_000,
    async execute(args, exec) {
      return service.run({
        accountId: args.account_id === undefined ? '' : args.account_id,
        accountIds: Array.isArray(args.account_ids) ? args.account_ids : [],
        statusOnly: args.status_only === true,
        trigger: 'manual',
        signal: exec.signal,
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'xmqb_wallet_status',
    description: '读取小米钱包每日任务插件的调度状态、账号列表、当前勾选结果、管理器路径检查结果和上次运行结果；include_log=true 时附带脱敏日志尾部。',
    parameters: {
      include_log: { type: 'boolean', description: '是否读取上次运行日志尾部，默认 false。' },
    },
    output: JSON_OUTPUT,
    timeoutMs: 10_000,
    async execute(args) {
      return service.status(args.include_log === true)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'xmqb_wallet_accounts',
    description: '读取小米钱包管理器的账号列表与当前勾选结果。传入 selected 可写入勾选（空数组表示恢复为全部账号）；只读调用时不修改任何状态。',
    parameters: {
      selected: { type: 'array', items: { type: 'string' }, description: '可选，要参与每日任务的账号 ID 列表；空数组表示恢复为全部账号。' },
    },
    output: JSON_OUTPUT,
    timeoutMs: 15_000,
    async execute(args) {
      if (Array.isArray(args.selected)) {
        const accounts = await service.listAccounts()
        const known = accounts.map(account => account.id)
        await service.saveSelection(args.selected.filter(id => typeof id === 'string' && known.includes(id)))
      }
      const planned = await service.plannedTargets()
      return {
        ok: true,
        accounts: planned.accounts,
        selection: planned.selection,
        plannedAccounts: planned.targets.map(account => account.id),
        stateDir: service.stateDir,
        // 同一个小米账号被加了两次时在这里提示（值 = 先加入的账号 ID）。
        duplicates: await service.duplicateAccounts(),
      }
    },
  }))

  ctx.effect(() => {
    service.start()
    return () => service.stop()
  }, 'dsh-xiaomi-wallet-tasks: scheduler')

  // 设置页依赖宿主 webServer；该服务缺席时静默跳过，工具与调度照常可用。
  try {
    ctx.inject(['webServer'], webCtx => {
      let dispose
      try {
        dispose = registerWebRoutes(webCtx, service)
      } catch (error) {
        ctx.logger.warn(`[xmqb] 设置页路由注册失败：${error instanceof Error ? error.message : String(error)}`)
        return
      }
      ctx.effect(() => () => dispose(), 'dsh-xiaomi-wallet-tasks: web routes')
    })
  } catch (error) {
    ctx.logger.warn(`[xmqb] 未找到 webServer，设置页不可用：${error instanceof Error ? error.message : String(error)}`)
  }

  ctx.logger.info(`[xmqb] 插件已加载：每天 ${config.dailyTime}（${config.timeZone}），目录 ${config.managerDir}`)
}
