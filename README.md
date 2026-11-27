# 小米钱包每日任务 DSH 插件

复用现有 `<管理器目录>\xmqb_manager.py`，为 DSH 增加**设置页勾选账号**、每日调度、手动执行、状态查询、跨进程互斥和本地日志。

## 设置页：像其他插件一样自己勾选账号

安装并重启 GUI 后，「设置」左侧导航会多出一栏 **小米钱包**，页面提供：

- 账号列表 + 勾选框，**全选 / 全不选**；
- 「+ 添加账号」（弹 Chrome 扫码新增）、每个账号的「重新登录」与「删除」按钮；
- 「执行选中账号」「只查状态」「查看上次日志」按钮；
- 账号操作卡片：实时进度、已等待秒数、本次使用的端口、关掉的旧浏览器数量、失败回滚提示，以及 **取消扫码** 按钮；
- 上次结果、每个账号的返回码、日志尾部（已脱敏）；
- 管理器是否就绪、每日时间、上次执行日期、当前 Python 解释器等状态标记。

勾选结果保存在插件自己的状态目录，不写 profile 配置：

```text
%USERPROFILE%\.dsh\xiaomi-wallet-tasks\selected-accounts.json
```

**不勾选任何账号 = 全部账号**，与 1.1.x 的行为一致。账号在管理器里被删除后，勾选里的失效项会自动忽略。

### 新增 / 删除账号（设置页直接做）

- **+ 添加账号**：填账号 ID（字母、数字、下划线、连字符，1–64 位）和备注，点「开始扫码新增」。
  插件会调用管理器自己的 `add <ID> <备注>`：弹出一个 Chrome 窗口，用要添加的小米账号扫码，
  管理器校验余额并保存凭证；成功后账号写入 `accounts.json`，设置页自动勾选它。
  进度在页面上的「账号操作」卡片里实时刷新（默认 15 秒轮询，扫码期间 2.5 秒）。
  开跑前会先**清场**：关掉占用该账号 `profiles/<ID>/` 或该端口的 Chrome，并清掉残留的
  `cookies/<ID>.json`、`profiles/<ID>/`，保证弹出来的一定是全新、未登录的会话；失败会自动
  **回滚**注册表，不留空壳账号。扫码期间点「**取消扫码**」可立即中止；把扫码窗口手动叉掉，
  看门狗会在 10 秒内识别并中止任务，不会卡在「等待扫码中」。账号操作结束时会一并关掉它开的浏览器。
- **重新登录**（每个账号行）：对已存在账号跑 `login <ID>`，凭证失效时用它重扫。
  与新增不同，重新登录**保留**原有 `profiles/<ID>/` 登录态（只关掉可能复用的旧浏览器窗口），
  这样能最大化命中已登录会话；要彻底重扫请先删除账号并勾选「同时删除本地凭证」。
- **改备注**（每个账号行）：给账号起个可辨识的名字，写进 `accounts.json` 的 `note`，只改这一个字段。
  新增账号时如果备注留空，插件会自动填一个「小米账号 <身份指纹前 8 位>」的默认名（指纹是 cUserId 的 SHA-256 前缀，不可逆、不含原始凭证）。
- **重复账号拦截**：插件会比对每个账号 `cookies/<ID>.json` 里的 `cUserId` 指纹。扫码新增时如果发现
  这个小米号已经存在，会**直接判定失败并回滚**：把刚写进 `accounts.json` 的条目摘掉、删掉刚抓到的
  `cookies/<ID>.json`，任务结果给 `duplicate_account` 并提示「账号 <ID> 与 <X> 是同一个小米账号，已阻止这次新增并回滚」。
  原因和管理器行为有关：它会把同一个小米号当成两个账号各跑一遍，等于同一份凭证提交两次，既有风控风险，
  也会让人误以为「加进来的还是旧账号」。确实需要两个 ID 跑同一账号时，把 `allowDuplicateAccounts` 设为 `true`，
  此时只提示不拦截（后加入的那行会显示「与 X 同一个小米账号」，新增成功的提示里也带警告），并自动补一个默认备注。
  注意：**小米账号昵称拿不到**。管理器落盘的凭证只有 `cUserId / jrairstar_serviceToken / jrairstar_ph / jrairstar_slh` 四个字段，
  不含昵称或手机号，所以无法自动同步成“小米账号名称”，只能手动改备注（或用上面的指纹默认名区分）。
- **删除**（每个账号行）：先点一次变成「确认删除」，再点才真正执行，避免误删。
  删除只摘掉 `accounts.json` 里的这一条（保留 `next_port` 等字段），不影响其它账号；
  勾选列表里的这一项也会同步清掉。下方确认区可勾选「同时删除本地凭证」，
  会一并删掉 `cookies/<ID>.json` 与 `profiles/<ID>/`（浏览器登录态），此后恢复该账号需要重新扫码。

账号 ID 也仍可在命令行里新增：

```powershell
cd <管理器目录>
python xmqb_manager.py add acc2 "第二个号"
```

## 1.3.6 修掉的隐藏问题

- **回滚时 profile 删不干净**：回滚跑在“关浏览器”之前，Windows 上 Chrome 还占着 `profiles/<ID>`，
  删目录必然 EBUSY，于是磁盘上会留下一个已登录、却不在 `accounts.json` 里的孤儿 profile。
  现在关闭浏览器后再补一遍清理，删不掉的会进 `purgeErrors`，面板上直接说明是哪个文件被占用。
- **被拦截的重复新增在日志里写成 success**：日志收尾原本早于重复判定。已挪到判定之后，日志头写 `duplicate_account`，
  排查时不会再把一次回滚当成成功。
- **重复方向可能判反**：先后顺序按端口排序，一旦 `next_port` 被手工改小或重置，端口不再单调，
  `duplicates[新ID]` 就取不到值、硬拦截静默失效。改为按 `created` 排序，端口只作兜底。
- **`allowDuplicateAccounts` 写成字符串**：`"true"` / `"false"` 现在会被收敛成布尔，不会出现“意外的真值”。
- **任务状态提前变 done**：`status='done'` 原本在收尾之前就置位，轮询方会读到“已完成”，
  但自动勾选、注册表回滚、补清 profile、写日志都还没跑完。现在 done/finishedAt 挪到全部收尾之后；
  同时给 `runAccountJob` 加了兜底 catch，收尾抛异常会落成 `post_process_error`，不会把任务永久挂在 running。
- **面板文案**：被拦截时说“已阻止并回滚，不用再手动删”，不再提示“建议删掉其中一个”；重新登录场景仍保留旧提示。

## 1.3.5 修掉的逻辑问题

- **同一个小米账号能被重复新增**：以前只在面板上打个「与 X 同一个小米账号」的红标，任务照样成功、条目照样留在
  注册表里，于是调度会把同一份凭证跑两遍。现在扫码新增一旦检测到重复就判失败（`duplicate_account`）并走既有的
  **回滚**路径：摘掉注册表条目、删掉刚抓的 cookie、关掉它开的浏览器。需要刻意保留两个重复 ID 时，把
  `allowDuplicateAccounts` 设为 `true` 回到“只提示”的老行为。
- **管理器目录里的遗留凭证**：`cookies/1.json` 与 `profiles/1/` 这种不属于任何账号的残留会被管理器继续复用，
  造成「新增出来的还是旧登录状态」。插件侧靠 `purgeAccountFiles` 在新增前清场，
  正常流程不会再产生这类残留。

## 1.3.4 修掉的逻辑问题

- **配置写错会让整个插件消失**：`dailyTime` 写成 `8:00`、`accountId` 带空格时，`apply()` 直接抛错，
  插件不加载 = 设置页整块消失、路由全 404，用户反而没法进面板改回来。现在三个校验项都回退默认值并告警。
- **快速连点勾选会丢**：每次点击都发一个 POST，两次写文件互相覆盖会吃掉一次勾选。改为“记下最新意图 + 单队列串行写”，
  最后一次请求一定带上最终状态。
- **accounts.json 损坏时面板显示 0 个账号**：`readAccounts` 为只读展示会把损坏文件当空表，看起来像“账号全没了”。
  新增 `registryHealth()`，状态里带 `registry`，设置页对异常显示「accounts.json 读取异常」红标。
## 1.3.3 修掉的逻辑问题

- **profile 前缀误杀**：按路径「包含」判断会把 `profiles\main` 命中 `profiles\main2`、`profiles\main-old`，
  关旧浏览器时可能连别的账号一起杀掉。改为严格匹配 `--user-data-dir=<该目录>`（后接引号/空白/结尾）。
- **看门狗盯错端口**：插件预测的端口与管理器实际分配的端口可能不一致，旧实现只盯预测端口，
  CDP 永远探测不到就等于没有看门狗。现在每次探测都先从 `accounts.json` 读该账号的真实端口。
- **浏览器压根没起来**：新增了「从没见过 CDP 上线、超过 25 秒」也结束等待的兜底（`browser_not_opened`），
  不再空等 180 秒。
- **新增前全清**：管理器的端口分配可能与预测不同，只要它分到的端口上有浏览器就复用。新增时若没有每日任务
  在跑（无 `manager.lock`），会把管理器目录下所有 `profiles\<id>` 的自动化浏览器一并清掉，确保是全新会话。

## 1.3.2 修掉的逻辑问题

- **新增账号却加进来旧账号**：根因是管理器的 `launch_chrome` 只要目标端口上已有浏览器（`cdp_ready`）就直接复用，
  而 `profiles/<ID>/` 里存的是上一次的登录态，`grab_cookies` 一发现 `serviceToken` 就立刻收工——于是新加的账号
  抓到的还是旧号。1.3.2 在新增/重新登录**之前**先清场：新增按「profile 目录 + CDP 端口」双重匹配关掉旧 Chrome
  并清掉残留 cookie/profile；重新登录只关浏览器、保留 profile。
- **清场本身曾不生效**：新增的 `lib/chrome.js` 用 PowerShell `Get-CimInstance Win32_Process` 枚举 Chrome，
  最初把多条语句用空格拼成一行，触发 `ParserError`、静默返回 0 条，等于没清。现已改为单行分号拼接，
  实测 0.7 秒内精确枚举出全部 chrome.exe 进程。
- **新增失败留空壳**：`cmd_add` 失败时退出码仍是 0，注册表里会留下一个没凭证的账号。现在插件在任务失败/取消时
  自动从 `accounts.json` 摘掉该条目，并把清掉的本地文件一并回收。
- **叉掉扫码窗口后卡死**：管理器会空等 180 秒，插件 UI 在此期间全锁、无退出入口。现在扫码看门狗每 5 秒探测 CDP，
  见过存活后连续两次不可达即中止任务并标记 `browser_closed`；同时新增 `POST /accounts/cancel` 和面板「取消扫码」按钮，
  随时可中止，取消后立刻解冻按钮。
- **端口分配**：新增账号不再依赖管理器内部逻辑，插件用 `nextFreePort()` 复刻「`next_port` + 跳过已占用端口」，
  避免两个账号抢同一端口。
- **任务收尾**：账号操作结束（无论成功、失败、取消）都会关掉本次打开的浏览器，不留孤儿 Chrome 进程。

## 1.3.1 修掉的逻辑问题

- **并发扫码**：`/accounts/add|login` 的互斥占位改成同步判定。原来判定在 `await`（解释器探测）之后，
  两个请求同时进来会各开一个 Chrome、抢同一个端口；现在第二个直接 409。
- **调度与账号操作互斥**：正在扫码新增/重新登录时，定时触发会跳过（等下一轮 20 秒 tick），
  手动执行也会明确拒绝。否则 `refresh_one` 会复用登录中的 CDP 端口，可能抓到不完整 cookie 并覆盖该账号凭证。
- **每日任务去重**：按 `cUserId` 指纹去重，同一个小米账号只跑最早加入的那条，结果里给出 `skippedDuplicates`，
  设置页显示「本轮跳过了重复账号 acc2（与 main 同一个小米账号）」。计划里全是重复条目时仍只跑第一条，不会退化成跑全部。
- **running 标志**：被互斥挡下的那次运行不再误清正在运行那次的标志（否则会放开第三个并发任务）；
  同时外层 `try/finally` 兜底，异常也不会把 `running` 永久卡住。
- **卸载中断**：`stop()` 会 abort 正在跑的账号操作子进程（含 Chrome 启动流程），不再留孤儿进程。
- **设置页**：
  - 提示文案不再被 15 秒轮询清掉（「已删除账号」这类结果不会一闪就没）；
  - 勾选保存请求在途时，轮询到的旧值不会覆盖刚点出来的勾选；
  - 定时任务运行时同样锁住账号按钮（原来只锁手动执行）；
  - 账号操作卡片显示「已等待 N 秒 / 管理器最多等 180 秒」，避免一直傻等。
- **重复检测缓存**：结果缓存 30 秒，增删账号/改备注/跑完一轮后立即失效；不再每次 2.5 秒轮询都读一遍 `cookies/*.json`。
- **死配置自愈**：配置里的 `accountId` 指向已被删除的账号时，不再每天报 `unknown_account` 空转，
  而是回落到设置页勾选/全部账号，并在设置页顶部提示清空该配置。


## 从 GitHub 直接安装（三种方式）

每个版本都在 GitHub Release 里挂了 `.tgz`，也可以直接装源码目录。三种方式任选其一，都装到 `desktop`。

**方式一：一条命令装 Release 附件（推荐）**

```powershell
# 走本地代理拉 GitHub（只需一次；不需要代理可跳过）
git config --global http.https://github.com.proxy http://127.0.0.1:10808

dsh plugin --profile desktop add https://github.com/ysc2720875131-maker/dsh-xiaomi-wallet-tasks/releases/download/v1.3.6/dsh-xiaomi-wallet-tasks-1.3.6.tgz
```

升级就是换 URL 里的版本号；`package.json` 里会记录成这条 URL。

**方式二：浏览器下载附件再装**

Release 页面下载 `dsh-xiaomi-wallet-tasks-1.3.6.tgz`，然后：

```powershell
dsh plugin --profile desktop add D:\Downloads\dsh-xiaomi-wallet-tasks-1.3.6.tgz
```

**方式三：下载仓库 ZIP，按源码目录安装**

Code → Download ZIP → 解压，然后：

```powershell
dsh plugin --profile desktop add file:D:\Downloads\dsh-xiaomi-wallet-tasks-main
```

本插件没有构建步骤，源码目录可直接运行；pnpm 会把它记成 `file:` 依赖。

**三种方式都躲不掉的一步：补 `managerDir`**

包内 `cordis.patch.yml` 的 `managerDir` 是占位符 `<管理器目录>`，装完改成你自己的管理器目录：

```powershell
$p = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-xiaomi-wallet-tasks\cordis.patch.yml"
$managerDir = Read-Host '你的管理器目录（xmqb_manager.py 所在目录）'
(Get-Content $p -Raw).Replace('<管理器目录>', $managerDir) | Set-Content $p -Encoding utf8 -NoNewline
```

不改的话插件仍会加载、设置页也会出现，但 `managerReady` 为 `false`，工具报「找不到 xmqb_manager.py」。改完**完全重启** GUI 才生效。

> pnpm 会按 URL 缓存 tarball；重装没拿到预期版本时加 `--force`，或先 `pnpm store prune`。

## 先确认 profile：当前桌面 GUI 用 `desktop`

如果启动命令是 `DeepSeek Harness.exe ... --profile desktop`，插件就必须安装到 **desktop**。装进 `web` 后，当前桌面 GUI 不会加载。

### 从 web 迁移到 desktop（推荐）

```powershell
# 先移除误装到 web 的旧版，避免两个 profile 同时调度
dsh plugin --profile web remove dsh-xiaomi-wallet-tasks

# 安装到当前桌面 GUI 实际使用的 desktop profile
dsh plugin --profile desktop add .\dsh-xiaomi-wallet-tasks-1.3.6.tgz

# 验证配置确实进入 desktop
dsh --profile desktop --dump-config | Select-String -Pattern 'xmqb|dsh-xiaomi-wallet-tasks'

# 再核对 desktop 实际加载副本的版本，不能只检查 web 或解包目录
Get-Content "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-xiaomi-wallet-tasks\package.json" |
  ConvertFrom-Json | Select-Object name, version
```

`version` 应显示 `1.3.6`。只把 `.tgz` 解压到 `_plugin_inspect` 等目录并不等于安装，GUI 不会因此加载插件。

然后**完全重启**当前 DSH 桌面 GUI：客户端 UI 是随页面一起加载的，不重启看不到设置页。**只启用一个 profile**；1.3.6 虽然有共享磁盘锁和共享状态去重，但不建议把 desktop、web 同时当调度器运行。

全新安装时，跳过上面的 `remove` 命令即可。不要仅用裸 `node` 导入插件来判断是否安装成功：`@deepseek-ai/dsh-tools` 是宿主提供的 peer，实际验证必须走 DSH 运行时和 `--dump-config`。

## 功能

- 每天定时执行，默认 **08:00（Asia/Shanghai）**。
- 按设置页勾选执行；未勾选则处理全部账号，也可在对话里指定单个或多个账号。
- 多账号按顺序逐个执行，单个账号失败不影响后续账号。
- 管理器执行结束后才记录当天状态；中途强杀不会把当天误记为已执行。
- 跨进程 `manager.lock`：包含 PID、主机、开始和过期时间，支持过期锁回收。
- 取锁后重新读取共享状态，避免不同 profile 同时或先后重复执行。
- 状态保存失败会写入对应运行日志，不再只留在内存。
- 防并发、进程超时、工具调用超时、取消执行、中文流式解码和日志脱敏。
- 提供 `xmqb_wallet_run`、`xmqb_wallet_status`、`xmqb_wallet_accounts` 三个 Agent 工具。
- 插件不保存、不复制参考包中的 Cookie，继续复用原目录的登录态和凭证。

**边界：** 继承原管理器的 `run` 行为，只执行常规任务，不启用 RPA，不自动兑换。仅用于自己的账号，并遵守活动规则。


## 前置条件

1. DSH 0.2.0–0.2.3（含 RC/Alpha），Node.js 22.19+。
2. 原目录保持完整，且 `xmqb_manager.py` 可运行。
3. Windows 中可使用 `python`，并已安装原管理器需要的 Python 依赖。
4. 已按原说明添加账号；可先手动验证：

```powershell
Set-Location <管理器目录>
python xmqb_manager.py list
python xmqb_manager.py run --status
```

## 使用

在已加载 desktop 插件的 DSH 对话中可以直接说：

- “立即执行小米钱包每日任务。”
- “只查询小米钱包任务状态，不要完成任务。”
- “查看小米钱包插件的上次运行结果和日志。”
- “只对 acc2 执行小米钱包每日任务。”

默认状态、锁和日志位于：

```text
%USERPROFILE%\.dsh\xiaomi-wallet-tasks\
├─ manager.lock
├─ state.json
└─ logs\
```

该目录独立于被管理器的源码目录，并由不同 profile 共享。旧版在 `<managerDir>\.dsh-xiaomi-wallet` 下的日志不会自动迁移，也不会影响新版。

## 修改时间、目录或账号

在 **desktop profile** 的 `cordis.patch.yml` 中覆盖 `xmqb-daily` 配置。DSH 的配置覆盖不是逐字段合并，因此应保留完整配置：

```yaml
- id: xmqb-daily
  config:
    enabled: true
    managerDir: '<管理器目录>'
    pythonCommand: python
    dailyTime: '09:30'
    timeZone: Asia/Shanghai
    accountId: ''
    stateDir: ''
    catchUp: true
    runOnStart: false
    timeoutMinutes: 30
```

| 配置 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用每日调度；关闭后仍可手动调用工具 |
| `managerDir` | 包内是占位符 `<管理器目录>` | `xmqb_manager.py` 所在目录，装完改成你自己的 |
| `pythonCommand` | `python` | Python 命令或解释器绝对路径，不要附加参数 |
| `dailyTime` | `08:00` | 每天执行时间，24 小时制 |
| `timeZone` | `Asia/Shanghai` | IANA 时区 |
| `accountId` | 空 | 强制只跑一个账号时填账号 ID，优先级高于设置页勾选；空则按勾选或全部账号 |
| `stateDir` | 空 | 空时使用 `%USERPROFILE%\.dsh\xiaomi-wallet-tasks` |
| `catchUp` | `true` | 当天错过时间后是否补跑 |
| `runOnStart` | `false` | 插件启动时是否直接执行；执行结束后当天不再自动重复 |
| `timeoutMinutes` | `30` | 单次管理器进程超时，1–180 分钟；工具超时额外留 2 分钟 |
| `allowDuplicateAccounts` | `false` | 是否允许新增同一个小米账号的第二个 ID；`false` 时检测到重复直接回滚 |

> 自动调度依赖 DSH 进程运行。电脑关机或 DSH 完全退出期间不能执行；当天重新启动后会按 `catchUp` 处理。

## 状态与故障排查

- `managerReady: false`：检查 `managerDir` 和原文件是否完整。
- `spawn_error`：检查 Python；必要时将 `pythonCommand` 改为解释器绝对路径。
- `timeout`：调大 `timeoutMinutes` 并查看日志；工具有独立的外层超时。
- `already_running`：当前进程或其他 DSH 进程正在执行，返回的 `owner` 包含锁信息。
- `already_attempted`：共享状态显示当天已执行，本次自动去重。
- `lock_error`：锁目录不可写或锁操作失败，不是 Python 业务错误。
- `stateSaveError`：管理器结果已返回，但状态保存失败；该错误会同时写入运行日志。
- 提示登录态失效：按原项目说明执行 `python xmqb_manager.py login <账号ID>` 扫码。
- 进程退出码为 0 不代表小米服务端每个任务都成功，应同时查看输出和日志。
- `include_log: true` 最多返回日志尾部 6000 字符，并通过 `logTruncated`、`logTotalChars` 标明截断情况。
- `browser_closed`：扫码窗口被手动关闭，任务已自动中止；重新点「新增/重新登录」即可再来一次。
- `cancelled`：点了「取消扫码」。
- `duplicate_account`：新增时发现这个小米号已经存在，任务按失败处理并回滚（`rolledBack: true`），
  注册表条目与刚抓的 cookie 都已被删除；确实需要重复账号时把 `allowDuplicateAccounts` 设为 `true`。
- `rolledBack: true`：新增失败或取消后，注册表里那一行已自动摘除，可安全重试同一账号 ID。
- `closedBrowsers` / `clearedFiles`：本次清场关掉的旧浏览器进程数、清掉的残留 cookie/profile 文件；
  若 `clearedFiles` 报 `EBUSY`，说明 profile 目录仍被其它进程占用，先关掉那个 Chrome 窗口再重试。

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-xiaomi-wallet-tasks
```

如果旧版曾误装到 web，也执行：

```powershell
dsh plugin --profile web remove dsh-xiaomi-wallet-tasks
```

卸载不会删除原管理器、账号、Cookie、配置或运行日志。

## 开发校验

安装包和源码包均包含测试文件。在完整源码目录执行：

```powershell
npm install --ignore-scripts
npm run check   # 11 个模块语法检查 + 104 条用例
npm pack
```

测试覆盖每日调度、跨实例磁盘锁、共享状态去重、状态保存失败、执行后写日期、过期锁回收、并发、异常退出、凭证脱敏、中文分块和超时进程树清理；另有 1.3.2 新增的 Chrome 进程枚举/CDP 探测、端口分配、新增前清场、登录保留 profile、失败回滚、取消任务和无 job 取消（409）用例。
全部使用临时目录，由真实 Python 解释器执行临时假管理器，不访问小米接口；可通过 `XMQB_TEST_PYTHON` 指定解释器路径。Windows 不再直接 spawn 带 shebang 的 `.mjs` 假 Python。并发第二请求可按实际时序返回 `already_running` 或 `already_attempted`，测试始终要求管理器只执行一次。

## 版本历史

| 版本 | 要点 |
|---|---|
| 1.3.6 | 回滚后补清 profile（消除孤儿登录态）、日志按最终 `duplicate_account` 收尾、重复方向改按 `created` 判定、任务 done 延后到收尾之后并兜底 `post_process_error`、`allowDuplicateAccounts` 收敛布尔、被拦截时改文案 |
| 1.3.5 | 重复新增同一个小米账号改为**硬拦截**（`duplicate_account` + 回滚注册表/cookie），新增 `allowDuplicateAccounts` 开关 |
| 1.3.4 | 配置校验失败回退默认值（不再拖垮插件加载）、勾选保存串行化（快速连点不丢）、registryHealth 让损坏的 accounts.json 显性化 |
| 1.3.3 | profile 路径严格匹配（防前缀误杀）、看门狗按注册表真实端口探测、浏览器未启动 25 秒兜底、新增前清空所有管理器 profile 浏览器 |
| 1.3.2 | 新增/重新登录前清场（`lib/chrome.js` 关旧浏览器 + 清残留 cookie/profile）、失败回滚、扫码看门狗、`POST /accounts/cancel` 与面板「取消扫码」、`nextFreePort` 端口分配；修复清场脚本 `ParserError` |
| 1.3.1 | 并发扫码互斥、调度与账号操作互斥、按 `cUserId` 指纹去重、`running` 标志防误清、卸载中断、重复检测 30 秒缓存、死配置自愈 |
| 1.3.0 | `cUserId` SHA-256 指纹重复检测、行内改备注、`POST /accounts/note` |
| 1.2.4 | 账号 ID 自动预填、弹可见 Chrome 窗口 |
| 1.2.3 | 修「扫码新增按钮点不了」 |
| 1.2.2 | 设置页新增/删除账号按钮 |
| 1.2.1 | 自动探测能 `import requests` 的 Python（`py -3` / 安装目录扫描 / PATH） |
| 1.2.0 | 设置页勾选账号、多账号支持 |
