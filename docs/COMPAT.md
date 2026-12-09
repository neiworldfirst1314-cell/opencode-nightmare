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
  `nightmare_sidebar`。`description` 已如实写为 JSON 视图（非原生右栏渲染）。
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

- 宿主无 confirm 交互：`context.action` 缺失 API 时只降级提示；旧 `confirm` 语义
  等价 `warn`（见 `docs/USAGE.md`）。不声称存在人工确认弹窗。
- `nightmare_sidebar` 是**自定义只读工具返回的 JSON 视图**（settings/todo/tokens/
  compacts），**不是** omo 右侧栏原生渲染，不挂载 TUI、不推送、不常驻（见
  `docs/SIDEBAR.md`）。任何“侧栏”文案均指该 JSON 形状。
- Usage/compacts 为进程内内存计数（≤50 会话 LRU），重启清零；非工具消耗不可见
  （见 `docs/USAGE.md`、`docs/BUDGET.md` §5）。
- Denylist 为载荷文本启发式（`docs/PERMISSIONS.md`），可被编码/间接执行绕过；
  最终权威仍是宿主 sandbox/permission 系统。本插件不承诺阻止一切破坏。
- `browser` suite 需显式点名 + `testflight.browser.enabled=true`，绝不自动跑；
  缺 harness/用例时记 `skipped`（见 `agents/testflight.md`）。

## 5. 终端 slash 命令与侧栏（本节增补）

- 终端无原生侧栏：`nightmare_sidebar` 是返回 JSON 的工具（settings/todo/tokens/compacts），
  不是 omo 右侧栏原生渲染，不挂载 TUI、不推送、不常驻；桌面 GUI 另有 `gui-experimental`
  bundle（Solid，本插件不做）。
- server 插件 API（`@opencode/plugin 2.4.6` 实包已核对）无 slash 注册、无终端侧栏 API；
  终端自定义命令的标准机制是 markdown 文件：本仓 `commands/run_nightmare.md`
  （frontmatter 含 `description`）即 `/run_nightmare` 定义，正文接收提示与
  `docs/RUN_NIGHTMARE.md §4 buildAcceptPrompt` 同语义。
- 安装（不装包、不起实例，幂等可重跑）：
  `bash scripts/install-commands.sh`（默认全局 `~/.config/opencode/commands/`；
  `--project` 则当前目录 `.opencode/commands/`）。
  宿主发现只读核对：`ls -la ~/.config/opencode/commands/` /
  `ls -la .opencode/commands/` 确认软链存在即可，不启动重进程。
