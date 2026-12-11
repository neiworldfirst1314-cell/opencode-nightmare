# COMPAT — omo / opencode 版本兼容（实地核对，不虚构宿主能力）

核对方式：只读本机 `~/.config/opencode` 与 npm 缓存
`oh-my-opencode-slim@3.0.5` 的 `dist/index.js`（`dist/config/*` 另有 `.d.ts`），
未安装任何包、未启动任何实例。

## 1. 版本矩阵（本机实测）

| 组件 | 版本 | 核对点 |
|---|---|---|
| `opencode` | `v2.0.26`（`opencode --version`） | 插件键为 `plugins`（旧键 `plugin` deprecated 但仍可用）；agent 文件 `tools` 为对象映射 `{tool: true}`；v2 会话字段为 `sessionID` |
| `oh-my-opencode-slim` | `3.0.5`（`~/.cache/opencode/npm/oh-my-opencode-slim@3.0.5/…/node_modules/oh-my-opencode-slim/dist/index.js`） | `AgentOverrideConfigSchema` 为 `.strict()`：合法键仅 `model/inheritModelFrom/temperature/variant/skills*/mcps/prompt/orchestratorPrompt/options/displayName/color/description/permission`，无 `tools`/`name`；`model` 仅字符串或 `{id, variant}` 数组；v2 方言 `subagent/agent/sessionID`（`delegationVocabulary("v2")` + `controlParamName("v2")="sessionID"`；v1 为 `task/subagent_type/task_id`） |
| `opencode-nightmare` | `0.1.0`（本仓 `package.json`） | 单入口 `src/index.ts`，零运行时依赖 |

## 2. 本仓 omo 兼容结论

- `src/omo.ts`：**兼容**。零运行时依赖、`import type` -only，不导入 omo，
  故不受 `AgentOverrideConfigSchema.strict()` 约束；`createSidebarTool` 返回的是
  普通 opencode 工具定义（`description/args/execute`），由 `src/index.ts` 注册为
  `nightmare_sidebar`。`description` 已如实写为 JSON 视图（非 TUI 原生侧栏；原生侧栏见 `src/tui.tsx`）。
- `agents/assesser.md` / `agents/testflight.md`：**兼容**。两者是 opencode 原生
  agent 文件（文件名即 agent 名），`tools` 用 v2 对象映射、`model` 省略（= 继承
  会话默认；原 `model: inherit` 在两边 schema 均非法，已删除）。文件尾部
  “模型与 schema 说明”节与 3.0.5 实测一致，无需改动（本车道禁区：未改）。
- `orchestratorPrompt`：本仓**未发货任何** `agents.<name>.orchestratorPrompt`
  覆盖。如需自定义路由词，必须用 **v2 方言**（`subagent` + `agent` + `sessionID`；
  旧 v1 词 `task/subagent_type/task_id` 在 v2 宿主下不生效）。理由：3.0.5
  `buildOrchestratorPrompt({hostFlavor:"v2"})` 的 `delegateTool="subagent"`、
  `continueSession` 均走 `subagent … by exact id`。

## 3. Assesser ↔ orchestrator 协作路径（已实现部分 + 回写链）

```
orchestrator（omo 3.0.5 primary agent）
  │  v2 `subagent` 调度（tool=`subagent`, agent=`assesser|testflight|…`, sessionID 续跑）
  ▼
nightmare_assess / nightmare_testflight（本插件 tools 表注册的工具）
  │  只判定 / 只跑测试，返回机读结论（assess: {pass,findings,fixed,refined,fix?,note}；
  │  testflight: {suite,pass,fail,log,skipped?,reason?}），不自启新 agent
  ▼
调用方（orchestrator 或管线）读取工具结果 → decideAfterAssess 分叉
  pass+refined→polish→done ｜ pass→done ｜ fix+预算足+轮次未尽→fix→work…
  ｜ 预算不足/超轮→stopped（如实上报）
```

- 调度：orchestrator 用宿主原生 `subagent` 工具按 `agent` 名点名 assesser/testflight；
  本插件不持有 orchestrator 引用、不反向调度（`src/index.ts` 只注册工具表 + 事件门）。
- 结论回写：工具 `execute()` 的返回值即结论（JSON/字符串），随宿主 tool-result
  回到 orchestrator 上下文；`todo_status` 清空列表时的 `autoAssessIfCleared` 只记录
  `needs-assess`（无 findings 不判 pass），真正 verdict 必须另调 `nightmare_assess`。
- Assesser 预算输入：`dualProbeVerdict(cfg, sid)`（hard→`stop`，soft→`warn`， else `ok`；
  仅 `ok` 视为充足），见 `src/index.ts` 接线。

## 4. 已知限制（缺口只记此处，不虚构宿主能力）

- server 侧 `context.action` 达阈值无人工 confirm 弹窗；但提示不再只写日志——
  `warn`/`force` 档的说明会经 `session.hook("context")` 注入模型可见的 system
  context（`action:"compact"` 成功时则直接调宿主 compact，不注入）。缺失 compact
  API 或调用失败时降级为“请让用户 `/compact`”的模型提示。旧 `confirm`
  语义等价 `warn`（见 `docs/USAGE.md`）。TUI 的 `/nightmare-settings` 使用
  `dialog.confirm` 做设置变更确认，那是 TUI 设置流程，不等于 server context 的确认弹窗。
- `nightmare_sidebar` 是**自定义只读工具返回的 JSON 视图**（settings/todo/tokens/
  compacts），**不是** TUI 原生侧栏，不挂载 TUI、不推送、不常驻（见
  `docs/SIDEBAR.md`）。TUI 原生侧栏已由 `src/tui.tsx` 提供（`ui.slot({ append:
  "sidebar.content" })`）；JSON 工具与原生侧栏是两个独立能力，不要把“侧栏”只指 JSON 形状。
- Usage/compacts 为进程内内存计数（≤50 会话 LRU），重启清零；非工具消耗不可见
  （见 `docs/USAGE.md`、`docs/BUDGET.md` §5）。
- Denylist 为载荷文本启发式（`docs/PERMISSIONS.md`），可被编码/间接执行绕过；
  最终权威仍是宿主 sandbox/permission 系统。本插件不承诺阻止一切破坏。
- `browser` suite 需显式点名 + `testflight.browser.enabled=true`，绝不自动跑；
  缺 harness/用例时记 `skipped`（见 `agents/testflight.md`）。

## 6. TUI 车道（`src/tui.tsx`，终端原生侧栏；server 仍是 `.`）

- 核对方式：只读本仓 `node_modules/@opencode/plugin@2.0.26` 实包类型
  （`dist/tui/context.d.ts` + `dist/tui/plugin.d.ts`），并核对 host bundle 的 sidebar
  宽度常量 42、`sidebar.content` 输入仅 `sessionID`、插件主题键
  （`theme.text.base/muted`、`theme.text.feedback.*`、`theme.background.raised.*`）。
  `@opentui/solid@0.9.13` / `solid-js@1.9.17` 仅 dev（类型）+ peer（optional，运行时宿主提供）。
- 发现机制：宿主经**无 package exports 的 `src` 目录**发现 `index.ts` 与 `tui.tsx`；
  `exports` 的 `"./tui"` 仅作说明，宿主不解析它；`tsc --noEmit` 覆盖 `src/**/*.tsx`。
- TUI API（均按 2.0.26 实包核对；除 panel 外均在用）：
  `Plugin.define({ id, setup })`；
  `context.ui.slot({ append: "sidebar.content", render: (input) => <Sidebar sessionID={input.sessionID} /> })`
  （不解构 input，保留响应式 sessionID）；
  `context.storage.memory`（侧栏快照缓存，≤32 会话，不持久化）；
  `context.ui.dialog.select/prompt/confirm/alert` + `context.ui.toast.show`；
  `context.keymap.layer`（slash + palette）；`context.data.on` typed 事件
  （`session.usage.updated` / `session.status` / `session.idle` /
  `session.execution.succeeded|failed` / `session.compaction.ended` / `server.connected`）；
  `context.renderer.getSelection()` 做点击前文本选择保护；
  `context.client.rpc`（status/settings/session/clock；不发起会话创建、模型提示或生成）。
  `panel.open/close` 已核对存在但本车道未用（侧栏走 slot 即可）。
- 服务端钩子（均按 2.0.26 实包 `@opencode/plugin/dist/promise/session.d.ts` 与
  `@opencode/protocol` 事件类型核对）：`ctx.session.hook("prompt", (ev) => void)`
  （`ev.prompt` 为 DeepMutable，可追加文本）用于自动模式的一次性接收提示注入；
  `session.created` 事件 `data.parentID` 用于区分 root/子会话；`ctx.session.get`
  返回 `SessionInfo.{tokens,cost}` 累积快照，是预算/侧栏的唯一权威用量来源；
  `session.hook("context", (ev) => ...)` 暴露 `agent` / `system` / `messages`，
  用于只对 `orchestrator` 注入人设（`ev.system.push({ type: "text", text })`，只影响出站请求）；
  `session.context({sessionID})` 的 assistant 消息带 `model` + `tokens`/`cost`，
  用于按模型统计；`session.create({ parentID, model })` 是 v2 唯一可指定模型的路径
  （Mirror 专用模型会因此产生一个嵌套子会话）。
- 数据/确认语义：server RPC `status.get` / `settings.get` / `settings.set` /
  `session.set` / `clock.clear` / `tools.list` / `budget.reset` / `quota.get`。
  侧栏无本地默认值；budget/usage/context/clock/todo/mirror/disabled 都来自 `status.get`。
  设置必须由服务器返回 `applied` 且返回/重读快照确认后才报告成功；服务器把两条 budget
  合并报告为 `applied: ["budget"]`（TUI 已适配）；clamp 显示服务器最终值；RPC 缺失、
  方法缺失、快照不可读一律显示 `unavailable`，不假装成功。`session.set` 同理：
  只有回包 `disabled` 与请求严格一致才翻转侧栏开关。
- 设置分层：`settings.get` 接受 `{sessionID, scope}`；`settings.set` 默认
  `scope:"session"`，只覆盖当前会话，持久化到 state 文件
  （`~/.local/state/opencode/nightmare/sessions.json`，`NIGHTMARE_SESSION_STATE` 可覆盖，
  LRU 100 会话），**不写 `nightmare.config.json`**，其他/新会话继续用全局值，重启后覆盖仍在；
  `scope:"global"` 才把**本次变更子集**写入 `NIGHTMARE_CONFIG`
  （未设则 `<cwd>/nightmare.config.json`），保留未知键，重连/重启由 `loadConfig` 读回。
  回包带 `scope` / `sessionID` / `persisted` / `configPath`（global 失败时 `persistError`，
  内存已生效但如实报告未落盘）。TUI 仍不直接写 `opencode.json` 或配置文件。
- `/budget-refresh` → RPC `budget.reset`：清当前会话消耗 baseline + 粘性 hard kill 标记，
  soft/hard 设定不变；baseline 持久化到同一 state 文件。RPC 不经过预算门，hard 被锁时仍可用。
- Mirror：server-side 自动运行（`session.execution.succeeded` 后同会话 generate，见
  `docs/MIRROR.md §5`）；TUI 只展示状态与 target，**不触发、不生成、不解析、不回写**；
  失败/运行中按 warning 展示，不阻断主任务。
- 窄终端：host 在约 <106 列时隐藏 42 列侧栏；`/nightmare-status` 提供同一份只读文本快照
  作为 fallback。真实终端视觉渲染未在本环境验证（Node 无 OpenTUI native FFI、无 Bun，
  未启动 host）；已完成 `npm run typecheck` + mocked lifecycle/设置确认检查，建议在
  OpenCode 内人工核对布局、窄终端隐藏与 fallback。
- `config.example.json` 无需改动：TUI 设置走 server RPC；server `settings.set`
  负责把变更子集持久化到 `NIGHTMARE_CONFIG` / `<cwd>/nightmare.config.json`。

## 7. 终端 slash 命令与侧栏（server 侧说明 + TUI 侧栏区分）

- TUI 原生侧栏已存在（`src/tui.tsx`，`ui.slot({ append: "sidebar.content" })`）；宿主在
  约 <106 列时隐藏 42 列侧栏，此时 `/nightmare-status` 作为 fallback。
- `nightmare_sidebar` **仍是** server 侧自定义只读工具，返回 settings/todo/tokens/compacts
  JSON 视图；它不是 TUI 原生侧栏、不挂载 TUI、不推送、不常驻（见 `docs/SIDEBAR.md`）。
  原生侧栏与 JSON 工具是两个独立能力，文档中不要再把“侧栏”只指 JSON 形状。
- TUI slash（`context.keymap.layer` + server `ctx.command.transform`）：`/nightmare-settings`（本会话）、
  `/nightmare_settings_global`（全局默认值，持久化）、`/nightmare_stop`（本会话停止）、
  `/budget-refresh`（清本会话消耗 + kill 标记，设定值不变）、`/nightmare-status`、
  `/nightmare_quota`、`/nightmare-about`；`nightmare.runflow` 仅命令面板、无 slash。
  server 命令负责 `/` 菜单发现，TUI 拦截回车打开原生弹窗/开关；
  `/nightmare_settings_global` 的全局改动不影响已有会话的 session 覆盖值；
  `/nightmare_stop` 只调 `session.set`，不调模型、不写配置。
- `/run_nightmare` **不是** TUI slash；canonical 定义仍是 Markdown
  `commands/run_nightmare.md`（frontmatter `description` + 正文接收提示，与
  `docs/RUN_NIGHTMARE.md §4 buildAcceptPrompt` 同语义）。server 插件 API 2.0.26 的
  `ctx.command.transform` 可注册 `/` 命令；TUI 的 keymap slash 是另一条宿主 TUI API，
  二者不要混写。
- 安装（不装包、不起实例，幂等可重跑）：
  `node scripts/install.mjs`（默认全局：链接 `commands/`+`agents/` 并注册
  `file:///abs/.../src` 到 `~/.config/opencode/opencode.json` 的 `plugins`；
  `--project` 则当前目录 `.opencode/` + 项目根 `opencode.json`；`--no-register` 跳过配置）。
  `scripts/install-commands.sh` 是只链接文件的旧入口，不注册插件。
  宿主发现只读核对：`ls -la ~/.config/opencode/commands/` /
  `ls -la .opencode/commands/` 确认软链存在即可，不启动重进程。

## OMO（oh-my-opencode-slim）兼容

- **工具拦截可配**：`disabledTools` 默认 `["question"]`（无人值守时它会等待人工输入，影响全自动流程）；用户可在 settings/TUI 里增删，清空即全部放行。默认值不再写死在代码里，
  通过设置持久化。
- **安装不接管**：`scripts/install.mjs` / `install-commands.sh` 只替换本安装器自己的
  软链或内容相同的副本；发现用户/OMO 拥有的同名 agent 文件默认跳过并提示，`--force`
  才覆盖。现有 OMO agent（`astra-analyst` / `flash-worker` / `opus-designer` 等）与
  本插件的 `assesser` / `testflight` 无同名冲突。
- **并发不叠加**：`subagentConcurrency`（1..5，同时运行）通过 orchestrator system
  prompt 注入，并明确“host/OMO 若限制更低，以更低者为准”，不与 OMO 的
  `backgroundJobs.concurrency` 双重计数。
- 插件只读宿主 API；OMO 的 preset/model 路由不受影响。安装后重启宿主再验证 agent
  列表（`~/.config/opencode/agents/`）。

## Windows

- 运行时：Node.js >= 18 即可（与安装器要求一致）；插件本体零运行时依赖，未做
  Windows 专属运行时改动。
- 安装：`node scripts/install.mjs`（`--global` 默认 / `--project` / `--dry-run`），
  或 PowerShell 薄包装 `powershell -ExecutionPolicy Bypass -File scripts\install.ps1`
  （路径与权限细节见 `docs/WINDOWS.md`）。旧 `bash scripts/install-commands.sh` 仍可用于
  Git Bash / WSL。
- 测试 harness：回归脚本在 `%TEMP%\opencode\...` 下 tsc 编译，并软链仓库
  `node_modules` 以便按真实插件加载方式解析裸导入。Windows 上目录符号链接需
  “开发者模式”或管理员；harness 优先建 junction（无需该权限），失败时回退另一种链接
  类型，两者都失败会给出明确提示（开启开发者模式或用 WSL），**不复制** node_modules。
  清理用带 `maxRetries/retryDelay` 的 `fs.rmSync`，规避 Windows 文件占用。
  `repo-ops` 的 symlink 逃逸用例在系统拒绝创建文件符号链接时明确记 `skip`，
  不降级为硬链接/复制（那会改变断言语义）。
- 路径：仓库工具以 `isWithinPath` 做 root 边界判定，Windows 默认大小写不敏感
  （`process.platform === "win32"`，可显式覆盖）；测试断言用 `path.join` /
  `path.normalize` 比较，不硬编码 `/`。分支名中的 `/` 是 git 规范，不属于文件路径。
- 未验证项：编写环境为 Linux，`scripts/install.ps1` 未在 Windows PowerShell 5.1
  实机执行；Windows 宿主的实际行为需按 `docs/WINDOWS.md §4` 复核。
- 行尾：根目录 `.gitattributes` 统一 `* text=auto`，`*.sh` / `*.mjs` / `*.md` 强制
  LF，`*.ps1` 强制 CRLF，避免 Windows checkout 破坏 shebang 或脚本解析。
