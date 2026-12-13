# opencode-nightmare

[English](README.en.md) | **简体中文**

Nightmare 帮你在 OpenCode v2 里跟踪长任务。侧栏会把子代理消耗的 Token 计入总用量。你可以给每个会话设预算，快用完时收到提醒，达到硬上限时阻止后续工具调用。

想知道某个子代理停在哪一步？在父会话里输入 `/nightmare-subagents`，选中它就能查看执行记录。即使任务已经结束或中断，也能从这里打开。按 `Esc` 返回父会话。

需要验收时，用 `testflight` 跑测试，让 `assesser` 对照任务要求检查结果，列出需要返工的地方。插件没有运行时依赖，也不需要额外启动后台服务。

## 安装

要求：OpenCode v2.x + Node.js >= 18。插件是源码目录，**不需要 `npm install`、不需要 build**；OpenCode 直接加载 `src/index.ts` 与 `src/tui.tsx`。

```bash
git clone https://github.com/neiworldfirst1314-cell/opencode-nightmare.git
cd opencode-nightmare
node scripts/install.mjs
```

`install.mjs` 会一次做完：

- 把 `commands/*.md`、`agents/{assesser,testflight}.md` 链接到 `~/.config/opencode/{commands,agents}`
  （Windows 无符号链接权限时自动复制，并打印 `copied (no symlink privilege)`）。
- 备份并修改 `~/.config/opencode/opencode.json`，在 `plugins` 数组加入
  `file:///绝对路径/opencode-nightmare/src`。保留已有插件与 `//` 注释；重复运行不会重复添加。
- 打印配置路径、备份路径和重启提示。

常用参数：

```bash
node scripts/install.mjs --dry-run         # 只预览，不写盘
node scripts/install.mjs --no-register     # 只装 commands/agents，不改 opencode.json
node scripts/install.mjs --project         # 装到当前项目 .opencode/ + 项目根 opencode.json
node scripts/install.mjs --force           # 覆盖用户/其他插件的同名 agent（默认跳过）
```

Windows 可直接用 PowerShell 薄包装：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

手动注册（与安装器等价，把路径换成你的 clone 目录）：

```json
{
  "plugins": ["file:///abs/path/to/opencode-nightmare/src"]
}
```

装完**重启 OpenCode / TUI** 让插件、命令和 TUI 组件重新加载。

> 需要 opencode v2.0.26（本机实测）与对应 `@opencode/plugin` 2.0.26：插件用 `Plugin.define({ id, setup })` 注册。
> `file://` 必须指向含 `index.ts` 的目录（即 `.../opencode-nightmare/src`）；v2.0.26 只在该目录下找
> `server` 或 `index`，不解析包根 `exports`（配包根会报 entrypoint not found），直接配单文件会被警告跳过。

> 不需要 `plugin.json`；不需要 oh-my-opencode-slim。
>
> 注册位置二选一（本机全局配置 `~/.config/opencode/opencode.json` 的
> `plugins` 数组当前仅有 `oh-my-opencode-slim@3.0.5` 与
> `@slkiser/opencode-quota@5.0.3`，**未含 nightmare**——如需全局生效，
> 把上行 `file:///.../opencode-nightmare/src` 加进该数组；如仅本项目生效，
> 加进项目根 `opencode.json` 的 `plugins` 数组即可）。

## 配置

复制示例并改名：

```bash
cp opencode-nightmare/config.example.json ./nightmare.config.json
```

或用环境变量：`NIGHTMARE_CONFIG=/path/to/json`，
`NIGHTMARE_BUDGET_LIMIT=100000`，`NIGHTMARE_BUDGET_UNIT=tokens|usd`，
`NIGHTMARE_DISABLED_TOOLS=question,webfetch`，
`NIGHTMARE_PERMISSIONS_MODE=sandbox|full`（默认 `sandbox`，非法值回落 `sandbox`）。

| 键 | 默认 | 说明 |
|---|---|---|
| `budget.soft/hard.{limit,unit}` | `soft 100000 tokens / hard 200000 tokens` | soft 超限仅 `warn` 参考（永不阻断）；hard 超限抛错终止一切（含 commit）；`hard>=soft` 同单位时自动钳制 |
| `refineAfterAccept` | `false` | 验收无不足且预算充足时做一次 polish，否则直接通过 |
| `maxFixRounds` | `2` | 验收返工最多轮次（`0..10`；`0` = 有缺陷也不返工）。超出后 assess 不再下发 fix，而是停止并如实上报；`NIGHTMARE_MAX_FIX_ROUNDS` 可覆盖；TUI 侧栏 `rework` 行 / `/nightmare-settings` 可按会话或全局修改 |
| `context.warnAt/forceAt/action` | `0.7/0.9/ask` | 接近阈值时把提示注入**模型可见的 system context**（不改用户消息）。`warn` 档每档位只提示一次：收窄范围。`force` 档：`action:"compact"` → 插件直接调宿主 `session.compact`（真强制，失败则告诉模型让用户 `/compact`）；`action:"ask"` → 交给模型选（`/compact` 或只用很窄的范围把当前步骤做完再停），未行动前每轮重发。宿主没有 compact API 时只降级提示，不假装压缩 |
| `disabledTools` | `["question"]` | 执行前拦截并说明原因；默认拦 `question`（无人值守时它会等待人工输入）。TUI 设置里是可勾选列表（`tools.list`，逐个切换/清空），也可在配置里直接增删；清空即全部放行 |
| `permissions.mode` | `sandbox` | 全局权限开关：`sandbox`（默认，外部工具 advisory warn）/`full`（普通工具不拦截）；denylist 破坏性指令（`rm -rf /`、`mkfs`、`dd`、fork 炸弹、包管理器装/更、`/etc /boot /sys /proc` 写、`chmod -R 777 /` 等 13 项，见 `docs/PERMISSIONS.md`）在 `before` 门首行强制拒绝，`full` 也绕不过 |
| `autoCommit` | `false` | 默认不提交；`true` 才注册自主提交工具，且不绕过预算/禁用 |
| `profileAutoCollect` | `false` | 工具结果文本自动记入偏好片段缓冲（默认关，避免测试日志/命令输出污染 mirror；`NIGHTMARE_PROFILE_AUTOCOLLECT=1` 可开） |
| `autoRun` | `true` | 新 root 会话自动建 run 台账，并将接收提示一次性注入出站 system prompt（用户可见文本不变；子会话跳过；`NIGHTMARE_AUTO_RUN=0` 可关）。是否先征得用户同意见 `forkConfirm` |
| `forkConfirm` | `true` | fork 前先让用户确认（子代理会话永不 fork；`nightmare_todo_create` 的隐式快照也只在确认后执行）：`session.created` 只创建一次布尔表单（字段 `fork`，固定 form id 按会话去重，多实例也不会重复弹窗），用户答“是”后才建 run 台账；拒绝/取消不 fork。宿主没有表单 API 时不静默 fork，改为在 system prompt 里提示模型先问用户。手动 `nightmare_run start` / `nightmare_todo_fork` 也须 `confirm:true`。`NIGHTMARE_FORK_CONFIRM=0/false/no/off` 或配置 `"forkConfirm": false` 恢复旧的静默 fork |
| `subagentConcurrency` | `5` | 同时**运行**的子代理上限（1..5）；不是总量上限，槽位释放后可继续开。host/OMO 若限制更低，以更低者为准 |
| `mirror.model` | 未设 | Mirror 专用模型 `providerID/modelID`；设置后用一个嵌套子会话执行（会话树可见），缺省继承会话模型、不建子会话 |
| `orchestratorPersona` | `""` | 只注入 `orchestrator` agent 的 system prompt（`session.hook("context")`，出站生效、不写历史；≤4000 字，超限拒绝不截断） |
| `agentsInjection` | `true` | 用宿主实时 agent 注册表生成 `<Agents>` 段，替换 OMO 硬编码的子代理清单（只替换真正的清单块；没有块时追加，保证模型知道能委派给谁、各自用途）；`false` 保留 OMO 原文 |
| `quotaLive` | `true` | 读取 `opencode.json` 中带 `baseURL + apiKey` 的 provider，`GET {baseURL}/usage` 显示余额/配额（60s 缓存、8s 超时；失败如实标注 unavailable，不补零）；`false` 只读缓存、不发网络 |
| `repo.maxFiles/maxBytes/maxDepth` | `200/65536/5` | 扫描范围上限 |

## 使用

- 只读工具（开箱即用）：`nightmare_git_status` / `nightmare_git_diff` / `nightmare_git_log` / `nightmare_file_list` / `nightmare_file_read` / `nightmare_session_list` / `nightmare_session_read` / `nightmare_sidebar`（server 侧自定义只读工具，返回 settings/todo/tokens/compacts 四段 JSON 视图；**不是** TUI 原生侧栏，原生侧栏见 `src/tui.tsx`） / `nightmare_fork_view`（只读：fork 快照 + 本会话在宿主会话树中的父/子/原生 fork 结构；TUI 侧栏 Fork 区块同源） / `nightmare_quota`（只读 quota 缓存：provider 余额/配额，无网络/无写入，见 `docs/QUOTA.md`） / `nightmare_branch_list` / `nightmare_repo_read` / `nightmare_ci_preview` / `nightmare_todo_list`；验收与测试：`nightmare_assess` / `nightmare_testflight`；todo 写工具：`nightmare_todo_create` / `nightmare_todo_add` / `nightmare_todo_status` / `nightmare_todo_close` / `nightmare_todo_fork`（`forkConfirm` 开启时须 `confirm:true`） / `nightmare_todo_rollback`；画像工具：`nightmare_persona_get/set` / `nightmare_prefs_get/append/merge` / `nightmare_profile_distill`（collect/pending/clear，超限拒绝+精简提示） / `nightmare_mirror`（画像总结 plan/apply，写经 setPersona/mergePrefs 受控回写）；写工具（需 `confirm:true` 显式授权 + 私库校验）：`nightmare_branch_create` / `nightmare_repo_write` / `nightmare_ci_apply`。
- 流程台账与时钟：`nightmare_run`（start/accept/compare/resume/report，纯数据台账；`forkConfirm` 开启时 `start` 须 `confirm:true`，`/run_nightmare` 由用户主动调用即可视为同意；todo 清空时 run 内走 needs-assess，非 run 沿旧自动验收） / `nightmare_clock_set` / `nightmare_clock_get` / `nightmare_clock_clear`（`Date.now()` 存 deadline，查询时现算；覆盖写须 `confirm:true`；超时只报告，是否停由 budget/assess 门决定；进程重启清零）。
- 提交策略：默认只有 `nightmare_commit_preview`（展示 `status`+`diffstat` 供人批准，不提交）；`autoCommit:true` 才出现 `nightmare_commit`。
- 子代理消耗：委派出的子代理是独立会话（`parentID`），宿主的父会话 `tokens` 不含它。nightmare 通过 `session.list` 沿 `parentID` 汇总整棵子树，叠加进预算门与侧栏（节流 15s，成功事件强制刷新）；`status.get` 额外返回 `subtree`，TUI 显示 `host <total> tok (+N sub)`。见 `docs/USAGE.md §3.2`。
- 子代理清单注入：`context` hook 读宿主实时 agent 注册表（`agent.list()`），渲染成 `<Agents>` 段并**替换** OMO 硬编码的那份（只换真正的清单块；没有块就追加），告诉模型当前能委派给谁、各自用途。`agentsInjection:false` 可关闭。见 `docs/AGENTS_INJECTION.md`。
- 余额/配额：`nightmare_quota` 与侧栏 `QUOTA / BALANCE` 段在读取 `@slkiser/opencode-quota` 缓存之外，还会直接探测 `opencode.json` 里带 `baseURL+apiKey` 的 provider 的 `GET {baseURL}/usage`，显示 `remaining/balance`、周/月配额与今日花费；探测失败如实标 `unavailable`。见 `docs/QUOTA.md §3`。
- 用量口径：预算与侧栏用宿主 `session.get` / `session.usage.updated` 的**累计快照**
  （input+output+reasoning+cache.read+cache.write，与 quota 同口径）；`execute.after`
  没有 token 字段，有 host 能力时不再用工具输出文本估算。旧宿主才回退 `est.`
  （打一次警告），未知显示 `—` 而不是 0，且未知不触发 hard kill。详见 `docs/USAGE.md`。
- `orchestratorPersona`（agent 人设提示词）只经 `session.hook("context")` 追加到
  `orchestrator` agent 的 system prompt（出站生效、不写历史、不影响其他 agent；
  agent 名可用 `NIGHTMARE_ORCHESTRATOR_AGENT` 覆盖）。它**不同于**画像 `persona`
  （`nightmare_persona_*` 是用户画像，跟具体 agent 无关）。全局画像 `persona`
  会持久化到 `nightmare.config.json` 并在启动时回填，跨会话/重连共享。
- fork 策略：**每次 fork 由用户决定**（表单答 yes 或手动 `confirm:true`）；**子代理会话永不 fork**（`nightmare_todo_fork` / `nightmare_run start` 直接拒绝，`nightmare_todo_create` 只建清单不拍快照）。TUI 侧栏的 **Fork** 区块显示快照时间/todo/用量、run stage/runID 和会话树，点 `view` 看完整结构。
- 自动模式（`autoRun`，默认开）：`session.created` 时对 **root 会话**（有 `parentID` 的子会话一律跳过）先按 `forkConfirm` 征得同意——开启时（默认）只创建一个布尔确认表单（字段 `fork`），用户答“是”后才建 `forked` run 台账；拒绝/取消不建。之后该会话在 run 仍为 `forked` 期间，每条**新的用户消息**都会把接收提示（`buildAcceptPrompt`）重新挂起一次并追加到**出站 system prompt**（`accept` 后停止，避免首条问候把提示烧掉），用户的可见消息文本保持原样。宿主缺表单 API 或 `form.create` 失败时**不会**静默 fork，而是改为在出站 system prompt 挂一条一次性指令，要求模型先向用户确认、得到明确同意后再调 `nightmare_run start`（`confirm:true`）。宿主缺 `context` hook 时才回退到 `prompt.text` 追加；两者都缺则只给 in-band 指令、不注入。台账是内存态，重启清零。
- 设置分层：**全局**设置（`/nightmare_settings_global` 或 `settings.set {scope:"global"}`）是持久化默认值，写入 `NIGHTMARE_CONFIG`（未设则 `<cwd>/nightmare.config.json`），新会话继承、重连不回退；**会话内**设置（默认 `scope:"session"`，`/nightmare-settings`）只覆盖当前会话，持久化到 state 文件（`~/.local/state/opencode/nightmare/sessions.json`，可用 `NIGHTMARE_SESSION_STATE` 覆盖），不写 `nightmare.config.json`；其他/新会话仍用全局值，重启后本会话的覆盖仍在。`settings.get` 接受 `{sessionID, scope}` 返回对应快照；`settings.set` 回包含 `scope`/`sessionID`/`persisted`/`configPath`。
- 子代理并发：`subagentConcurrency`（1..5，默认 5）是**同时运行**上限，不是总量上限；通过 orchestrator system prompt 注入，跑完一个槽位可继续开，任务内总子代理数不封顶。
- 会话级开关：`nightmare_session_control {op:"disable"|"enable"|"status"}` 可关掉单个会话的插件（预算/上下文门、Mirror、自动注入、其他 `nightmare_*` 工具全部停用），**破坏性 denylist 仍强制**；TUI 侧栏也有对应开关（RPC `session.set`，状态来自 `status.get` 的 `disabled`）。开关状态持久化，重启不会再自己变回“开启”。
- `todoStore`（`list/add/update`，按调用方 session 桥接）为真实现；`setStatus` 清空列表时自动跑验收链（结论只记录，最多 fix 2 轮，不自启新 agent）。
- 旧单轨配置 `{ budget: { unit, limit, onExceeded } }` 仅作兼容（非 canonical）：`limit`→soft+hard 同值；`onExceeded:"stop"` 保留 hard 阻断；其余值（含旧值 `confirm`，等价于 `warn`，只告警永不阻断——server 侧无 confirm 交互；TUI 设置对话框的 confirm 只用于设置变更）只走 soft 语义（hard 停放于不可达上限）。新配置请直接写双轨 `soft`/`hard`。
- 禁用示例：`"disabledTools": ["question"]` 后调用 question 会直接返回 `nightmare: tool "question" is disabled…`。
- 权限示例：`"permissions": { "mode": "full" }` 下普通工具静默放行，但 `rm -rf /` 等 denylist 仍抛错 `nightmare: destructive command refused by denylist…`（`full` 绕不过；完整 13 项见 `docs/PERMISSIONS.md`）。
- 兼容：opencode v2.0.26 + omo 3.0.5 实地核对结论与协作路径见 `docs/COMPAT.md`；`nightmare_sidebar` 为自定义只读 JSON 视图（非 TUI 原生侧栏；原生侧栏由 `src/tui.tsx` 提供，两者独立）。

## 终端 slash 命令与 TUI 原生侧栏

- TUI 原生侧栏由 `src/tui.tsx` 提供（TUI 插件 API：`Plugin.define({ id, setup })` +
  `ui.slot({ append: "sidebar.content" })`）。宿主在终端宽度不足（约 <106 列）时会
  **直接隐藏 42 列侧栏**；此时用 `/nightmare-status` 读取同一份只读文本快照作为 fallback。
- `nightmare_sidebar` **仍是** server 侧自定义只读工具，返回 settings/todo/tokens/compacts
  四段 JSON 视图；它不是 TUI 原生侧栏、不挂载 TUI、不推送、不常驻。原生侧栏（`src/tui.tsx`）
  与 JSON 工具是两个独立能力，文档中不要混称。
- TUI slash（`context.keymap.layer`，同时进命令面板）：
  - `/nightmare-settings`：编辑**当前会话**的 permissions.mode、budget soft/hard、
    context warn/force/action、mirror target、refineAfterAccept、maxFixRounds 等；默认 `scope:"session"`，
    只影响当前会话、不写配置文件，其他/新会话仍用全局值。
  - `/nightmare_settings_global`（别名 `/nightmare-settings-global`）：编辑**全局默认值**，
    持久化写入 `NIGHTMARE_CONFIG`；新会话继承，当前会话没有自己的覆盖时也立即跟随。
  - 两种设置都走 server RPC `settings.set`，必须由服务器返回 `applied` 且返回/重读快照确认后才报告成功；
    clamp、拒绝、RPC 失败显示 warning/error，不假装已应用；RPC 不可用时侧栏显示
    `unavailable`，设置不可编辑。
  - `/nightmare_stop`（别名 `/nightmare-stop`）：停止当前会话的 nightmare（RPC `session.set {disabled:true}`），
    预算/上下文门、Mirror、自动注入与其他 `nightmare_*` 工具全部停用，破坏性 denylist 仍强制；`/nightmare-on` 恢复。
  - `/budget-refresh`：清空**当前会话的预算消耗值**和 hard kill 标记，soft/hard 设定值不变；用 baseline 抵消 host 累计 token，所以刷新后不会立刻再次触发 hard。hard 被锁时也可用（RPC `budget.reset` 不经过预算门）。
  - `/nightmare-status`：当前会话的只读文本快照（侧栏隐藏时尤其有用）。
  - `/nightmare-subagents`：也可点侧栏 `subagents` 或在 `Ctrl+P` 选 `Nightmare: open subagents`。直接按父会话 ID 查询，不过滤已完成、失败或中断的子会话。点击或回车进入，子会话中可选 `Back to parent` 返回。每次打开重新读取，时间为宿主记录的最后更新时间，并非连续执行时长。
  - `/nightmare_quota`：读取 `@slkiser/opencode-quota` 的本地缓存，展示 provider 余额/配额；
    无网络、无写入，显示真实缓存年龄（>6h 标 stale），空缓存如实提示。
  - `/nightmare-about`：配置/安全说明（RPC 不可用也可打开）。
  - 侧栏 `plugin` 行：一键切换本会话插件开关（RPC `session.set`，server 确认后才翻转）。
    关闭后侧栏显示 `plugin off · denylist still enforced`，其他 `nightmare_*` 工具被拒。
  - `/nightmare-off`、`/nightmare-on`：同一开关的快捷键（只调 `session.set`，不调模型）。
- `/nightmare_session <off|on|status>`（`commands/nightmare_session.md`）是 server 侧
  canonical 开关命令：调用 `nightmare_session_control`，`off` 时**恢复用户原始配置**
  （不注入人设、不用 Mirror 专用模型、丢弃 run 台账与待注入提示），等同原生 OpenCode；
  不写任何配置文件，denylist 仍强制。
  - `nightmare.runflow` 仅命令面板入口、无 slash，避免遮蔽 canonical `/run_nightmare`。
- `/run_nightmare` 仍是 Markdown 命令文件 `commands/run_nightmare.md` 的定义
  （frontmatter `description` + 正文接收提示，与 `docs/RUN_NIGHTMARE.md §4 buildAcceptPrompt`
  同语义）。安装（不装包、不起实例，幂等可重跑）：

```bash
node scripts/install.mjs                    # 跨平台（推荐）：链接 commands/agents + 注册插件到 opencode.json
node scripts/install.mjs --no-register      # 只装命令/agent，不改 opencode.json
node scripts/install.mjs --project          # 项目级 → 当前目录 .opencode/ + 项目根 opencode.json
node scripts/install.mjs --dry-run          # 只预览不写盘
powershell -ExecutionPolicy Bypass -File scripts\install.ps1   # Windows 包装
ls -la ~/.config/opencode/{commands,agents} # 只读核对宿主发现（不启动进程）
```

安装器会先备份 `opencode.json`（`opencode.json.bak.<timestamp>`），保留已有插件和注释；只替换自己的软链/同内容副本，用户或 OMO 拥有的同名文件默认跳过，`--force` 才覆盖。`install-commands.sh` 是仅链接文件的旧入口，不注册插件。

## 终端 TUI 侧栏实现（`src/tui.tsx`，独立 `./tui` 部分）

- server 工具仍是 `.`（`src/index.ts`）；TUI 侧栏是独立 `./tui` 部分
  （`src/tui.tsx`，`import { Plugin } from "@opencode/plugin/tui"`）。OpenCode v2.0.26
  经**无 package exports 的 `src` 目录**发现 `index.ts` 与 `tui.tsx`（`exports` 映射
  仅作说明，宿主不解析它）；`tsc --noEmit` 覆盖 `src/**/*.tsx`。
- 侧栏数据只来自 server RPC：`status.get`（budget/usage/context/clock/todo/mirror/disabled）、
  `settings.get`（`{sessionID, scope}` 快照）、`settings.set`（`scope:"session"|"global"` 写入）、
  `session.set`（本会话插件开关）、`clock.clear`（清除 deadline）、`quota.get`（只读余额/配额缓存）。
  `quota.get {json:true}` 返回结构化 `{ ok, state }`，侧栏渲染为 `QUOTA / BALANCE` 段：
  每 provider 一行（主指标 + 真实缓存年龄，>6h 追加 `stale` 并转警告色），最多 3 行
  （compact 2 行），超出折叠为 `+N more providers`；无缓存/空缓存/无字段分别显示
  `missing · run /quota` / `empty · run /quota` / `no values`，**从不补零**；点击行打开完整文本报告。
  plugin 增量 usage 标 `est.`（compact 为 `~`），host 累计缺失显示 `host —`；没有本地
  默认值，不编造数字。长文本按布局截断；session id 只显示末 4 位；RPC 错误折叠并 redact
  明显凭证；不渲染 transcript、工具输出或完整路径。
- 会话设置：`settings.set` 默认 `scope:"session"`，只写本会话覆盖，持久化到 state 文件
  （`~/.local/state/opencode/nightmare/sessions.json`，`NIGHTMARE_SESSION_STATE` 可覆盖；LRU 100 会话），
  **不写配置文件**，其他/新会话不受影响，重启后本会话覆盖仍在。全局设置：`scope:"global"` 先改内存，
  再把变更子集合并写回 `NIGHTMARE_CONFIG`（未设则 `<cwd>/nightmare.config.json`，保留未知键）；
  重连由 `loadConfig` 读回，不再回退出厂值。回包含 `scope`/`sessionID`/`persisted`/`configPath`，
  失败时 `persistError` 如实上报。TUI 仍不直接写 `opencode.json`/配置文件；无法连接 RPC 时，
  设置显示/编辑均为 unavailable。
- Mirror 仍为 server-side 自动运行（`session.execution.succeeded` 后同会话 generate，
  见 `docs/MIRROR.md §5`）；TUI 只展示状态与 target，绝不触发、生成、解析或回写。
- 无定时器/轮询：挂载、切会话、typed `context.data.on` 事件与显式 refresh 触发读取；
  侧栏缓存为 `storage.memory`（≤32 会话），不持久化。

## 验证

```bash
cd opencode-nightmare && npm run typecheck     # 覆盖 src/**/*.ts 与 src/**/*.tsx
node scripts/quota-regression.test.mjs          # 只读 quota 缓存解析
node scripts/session-state-regression.test.mjs  # 会话覆盖/开关/baseline 持久化
node scripts/install-regression.test.mjs        # 安装器注册/备份/幂等/项目级
node -e "import('./src/index.ts')"             # 由 opencode 侧 ts-loader 加载（裸 node 不直接跑 ts）
```
实际以宿主加载为准：在 OpenCode 中打开项目，确认 7+1 个 `nightmare_*` 工具可见、超预算/禁用行为符合 DESIGN.md 矩阵。

- TUI 侧栏的真实终端视觉未在本环境验证（Node 无 OpenTUI native FFI、无 Bun，未启动宿主）；已完成 `npm run typecheck` + mocked lifecycle/设置确认检查。建议在 OpenCode 内人工核对 42 列侧栏布局、窄终端（<106 列）隐藏、以及 `/nightmare-status` fallback。
