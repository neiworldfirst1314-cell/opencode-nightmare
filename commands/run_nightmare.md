---
description: Start nightmare run ledger (fork backup, bind todo + expectedOutcome to runID, budget gates, assess on clear)
---

# /run_nightmare — 接收提示（与 `docs/RUN_NIGHTMARE.md §4 buildAcceptPrompt` 同语义）

> 宿主说明：本文件即 opencode 终端自定义命令的标准载体：宿主发现
> `~/.config/opencode/commands/`（全局）或 `.opencode/commands/`（项目级）
> 下的同名 `.md` 即注册为 `/run_nightmare`。
> TUI 车道（`src/tui.tsx`）**不**注册 `/run_nightmare` slash（避免遮蔽本文件），
> 只提供 `/nightmare-settings`、`/nightmare-status`、`/nightmare-about`；
> 本文件为 server 侧 canonical 定义，保留不删。
> 注意：本命令只在**被调用的那个会话**建 run 台账（内存态），不会自动套用到新会话。

用户调用 `/run_nightmare` 时，按以下顺序执行（纯数据台账，不调模型、不起 agent）：

> **fork 确认**（`forkConfirm`，默认开启）：手动 `nightmare_run start` 与
> `nightmare_todo_fork` 必须传 `confirm: true`，否则工具直接拒绝。用户主动调用本命令
> **即视为已同意 fork**，因此模型可在调用 `start` 时直接传 `confirm: true`；
> 若用户只是口头提到流程、并未调用命令，则先问清楚再 fork。
> 自动模式（`session.created`）走的是表单确认：用户答“是”才会建好台账，见
> `docs/RUN_NIGHTMARE.md §9`。

> 自动模式（`autoRun`，默认开）下，新会话在用户确认 fork（`forkConfirm` 表单答“是”）
> 后才会自动建好 `forked` 台账，并在随后一条消息注入接收提示；此时可直接从「步骤 2」
> 开始。手动 `nightmare_run start`（传 `confirm: true`）会 **重建** 台账（覆盖同会话
> 旧记录），已有绑定需要重新 accept。

## 1. 已自动 fork 备份（start）

- 先调 `nightmare_run start`（`confirm: true`）fork 备份当前会话（复用 `forkSession`：
  todo 快照 + usage 快照语义，快照点在需求输入之前）。
- 建 `RunRecord{ stage: forked }`，拿到 `runID` 后向用户输出本“接收提示”，
  等待用户输入正式需求（命令后附带的需求文本即需求；若无则向用户索取）。

## 2. 产出 todo list + expectedOutcome 并绑定 runID（accept）

- 把用户需求拆成 todo list（`nightmare_todo_create`）：
  objective 必须以 `[run:<runID>]` 开头，items 为可执行步骤
  （`accept` 会读取真实列表校验：列表须存在、未关闭、objective 与传入值完全一致；
   runID 只是附加断言，不符即抛错）。
- 同时输出“最终期待成果”`expectedOutcome` 文本（验收对照基准），经
  `nightmare_run accept` 登记 `requirement + expectedOutcome + todoObjective`，
  三者绑定同一 `runID` → `stage: working`。
- 内存 guard：`requirement / expectedOutcome ≤ 2000 字`、`gaps ≤ 20 条 × 500 字`、
  `runID ≤ 64 字`。

## 3. 预算 / 上下文门与时钟（可选）

- 工作中 budget（soft 超限仅 `warn` 参考、永不阻断 / hard 超限 `stop` 强制终止）
  与 context 阈值门持续生效（复用宿主既有 `dualProbe / checkContext`，本车道不自造计数）。
- 时钟可选：`nightmare_clock_set / nightmare_clock_get / nightmare_clock_clear`
 （`Date.now()` 存 deadline，查询时现算；覆盖写须 `confirm:true`；
  超时只报告，是否停由 budget/assess 门决定；进程重启清零）。

## 4. 首次清空后 Assesser 对比验收（compare → decide → resume/report）

- todo 全部 `done / skipped`、首次 `isCleared` 即触发 Assesser 对比
 （`shouldTriggerRunAssess → markRunAssessing`）：实际成果 vs `expectedOutcome`。
- `compare` 不能绕过清空检查：管线读取真实 todo 列表，要求
  `cleared === true && pending === 0` 且绑定未失效，否则直接拒绝、不推进 stage。
- 验收时经 `nightmare_run compare` 如实填写 `compare { match, gaps[] }`，
  不得虚报通过（管线只做数据搬运 `cleanRunCompare` + hard 轨充足性判定）。
- 去向（`decideRunAfterCompare`，沿用 `MAX_FIX_ROUNDS=2`）：
  `match=true → done（pass）`；有 gaps + hard 预算充足 + 轮次未尽 → `fixing`，
  经 `nightmare_run resume` 回 `working`；`match=false` 但 gaps 为空 → `stopped`
  （compare 自相矛盾，不计返工，待人工复核）；预算用尽 / 超轮 → `stopped`（如实上报）。
- 终态经 `nightmare_run report` 输出机读 `{ runID, pass, rounds, budgetUsed }`
 （仅 `done / stopped` 可出；`pass` 取自 RunRecord 落子结果，调用方传入的 `pass`
  只用于核对，不一致返回 `mismatch: true` 并以 record 为准）。
