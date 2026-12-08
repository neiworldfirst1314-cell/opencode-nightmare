# /run_nightmare 标准工作流（run 台账车道）

范围：`src/agents/pipeline.ts`（本节状态机函数 + `createRunNightmareTool`）与本文档。
禁区：**不得修改 `src/index.ts` 及其他 `src` 文件**（`todo/usage/budget` 只读对齐）；
接线由 Orchestrator 合入 `src/index.ts`（片段见 §7）。

设计约束（与全插件一致）：4G 低内存、无常驻（无定时器/watcher/全局缓存）、
零运行时依赖（仅 `import type`，无新增运行时 import）；内存 guard：
requirement / expectedOutcome ≤ 2000 字、gaps ≤ 20 条 × 500 字、runID ≤ 64 字。

## 1. 流程（用户已确认）

```
用户输入 /run_nightmare
   │ ① start：先 fork 备份当前会话（复用 forkSession：todo 快照 + usage 快照语义，
   │    快照点在需求输入之前）→ RunRecord{ stage:forked } + 输出“接收提示”
   ▼
用户输入需求
   │ ② accept：登记 requirement + expectedOutcome + todoObjective，
   │    三者绑定同一 runID（todo objective 前缀约定见 §3）→ stage:working
   ▼
AI 正常工作（todo 推进；setStatus fail-closed 语义不变）
   │ ③ budget（soft 参考 / hard 强制）+ context 阈值门持续生效
   │    （复用 index.ts 既有 dualProbe / checkContext，本模块不自造计数）
   ▼
todo 首次 isCleared
   │ ④ 触发 Assesser 对比（shouldTriggerRunAssess → markRunAssessing）：
   │    实际成果 vs expectedOutcome；compare { match, gaps[] } 由模型填写，
   │    管线只做数据搬运（cleanRunCompare）+ budget 充足性判定（hard 轨）
   ▼
decideRunAfterCompare ─┬─ match=true → done（pass）
                       ├─ 有 gaps + hard 预算充足 + 轮次未尽 → fixing → resumeRunWork 回 working（沿用 MAX_FIX_ROUNDS=2）
                       ├─ match=false 但 gaps 为空 → stopped（compare 自相矛盾，不计返工，待人工复核）
                       └─ 预算用尽 / 超轮 → stopped（如实上报）
终态报告 { runID, pass, rounds, budgetUsed } 机读（buildRunReport，仅 done/stopped 可出）。
```

全程纯数据层：不调模型、不起 agent。`compare` 的 `match/gaps` 由模型在
`nightmare_run compare` / `nightmare_assess` 参数中如实填写，管线只清洗、
搬运、判定去向。

## 2. 状态机函数（`src/agents/pipeline.ts`）

| 函数 | 输入 → 输出 |
|---|---|
| `createRunID()` | 生成 `run_…`（内存计数 + 时间 + 随机，零依赖） |
| `startRun(sessionID, usage, todos, configJson, runID?)` | 直接快照版建 run（`forkSession` 复用 todo/usage 快照语义） |
| `openRun(sessionID, fork, runID?)` | 注入版建 run（接线用：`fork` 传 `forkTodoSession(cfg, sid)` 产物） |
| `buildAcceptPrompt(runID)` | “接收提示”系统提示词模板（§4） |
| `acceptRequirement(run, requirement, expectedOutcome, todoObjective, todoRevision?)` | `forked → working`；三件套非空 + objective 含 runID（fail-closed） |
| `shouldTriggerRunAssess(cleared, run)` | 首次 cleared 才 true（`assessed` 防重入；仅 working/fixing） |
| `markRunAssessing(run)` | `working/fixing → assessing`（`assessed=true`） |
| `cleanRunCompare({ match, gaps })` | 搬运清洗：`match` 严格 `=== true`；`match=true` 时 gaps 强制清空 |
| `isRunBudgetSufficient(probe)` | hard 轨 only：仅 `verdict === "stop"` 视为用尽；`warn`（soft 超限）不阻断返工 |
| `decideRunAfterCompare(compare, budgetSufficientHard, roundsUsed)` | 去向决策（沿用 `MAX_FIX_ROUNDS=2`） |
| `applyRunDecision(run, decision)` | `assessing → fixing（rounds+1）/ done / stopped` |
| `resumeRunWork(run)` | `fixing → working` 并重置 `assessed`（下次 cleared 可再触发） |
| `isRunConclusionStale(run, currentRevision)` | `current !== intakeRevision` 即过期（复用 todo.ts revision 语义） |
| `buildRunReport(run, pass, budgetUsed)` | 终态机读报告（仅 done/stopped；`budgetUsed` 由调用方从 dualProbe 注入） |
| `nextRunStage(stage)` | 推进表（`assessing` 须经 `decideRunAfterCompare` 分叉，不得直走；终态返回自身） |
| `createRunNightmareTool({ fork, probe, revision? })` | `nightmare_run` 工具工厂（ops 见 §6，本模块不自注册） |

阶段推进：`forked → working → assessing → fixing → working … → done / stopped`。

## 3. runID 绑定约定（todo list 元数据）

`src/todo.ts` 的 `TodoList` **无 metadata 字段**（且本任务禁改该文件），故绑定走双轨：

- (a) **objective 前缀约定**：todo 的 objective 必须以 `[run:<runID>]` 开头
  （`acceptRequirement` 强制校验 `todoObjective.includes(runID)`，不含即抛错）；
- (b) **RunRecord 侧存**：`requirement / expectedOutcome / intakeRevision` 存于
  `RunRecord`（调用方持久化，见 §7），`expectedOutcome` 即验收对照基准。

Stale 防护：`accept` 时建议传入 `defaultTodoStore.revision(sid)` 记为
`intakeRevision`；之后任何 mutation（`addItem/update/setStatus/close/restore`
都会 bump revision，见 `todo.ts`）都会使 `isRunConclusionStale()` 返回 true，
调用方应把过期结论视为无效（与现有 `revision` 语义一致）。

## 4. “接收提示”模板（`buildAcceptPrompt` 产物，要点）

1. 把用户需求拆成 todo list（`nightmare_todo_create`）：objective 以
   `[run:<runID>]` 开头，items 为可执行步骤；
2. 同时输出“最终期待成果”`expectedOutcome` 文本（验收对照基准），经
   `nightmare_run accept` 登记，绑定同一 runID；
3. 工作中 budget（soft 参考不阻断 / hard 强制终止）与 context 阈值门持续生效；
   todo 全部 `done/skipped` 后自动触发验收对比；
4. 验收时如实填写 `compare { match, gaps[] }`，不得虚报通过。

## 5. Budget / Context 门复用（不自造计数）

| 门 | 复用点（`index.ts` 既有） | run 车道语义 |
|---|---|---|
| soft 预算 | `checkSoft` → `dualProbeVerdict` 的 `warn` | 参考 only：`console.warn`，永不阻断（含返工） |
| hard 预算 | `checkHard` → `verdict === "stop"` + 粘滞 kill | 强制：`isRunBudgetSufficient` 仅 `stop` 判用尽；kill 生效后 before-gate 拒绝一切工具（含 commit） |
| context 阈值 | `checkContext` + `maybeCompact` | 由既有事件门持续执行，本模块不重复判定 |
| usage 计数 | `getUsageStats` / `recordUsage` | 本模块不读不写；`budgetUsed` 由调用方从 `dualProbeVerdict(cfg, sid).used` 注入 `buildRunReport` |

Assesser 车道口径差异注意：`assesser.ts` 的 `isBudgetSufficientForAssess`
要求 `verdict === "ok"`（`warn` 亦视为不足）；而 run 车道 fix/细化看的是
**hard 轨**（`index.ts` 既有 `isHardBudgetOk` 语义：soft 超限不阻断返工）。
两者分工不同，互不矛盾。

## 6. `nightmare_run` 工具 ops（`createRunNightmareTool`）

状态经 args 进出（`run` 对象透传），调用方持持久化 Map；闭包内无全局缓存。

| op | 参数 | 返回 |
|---|---|---|
| `start` | （无，`sessionID` 取 ctx） | `{ run, acceptPrompt }` |
| `accept` | `run, requirement, expectedOutcome, todoObjective` | `{ run }`（stage:working） |
| `compare` | `run, match, gaps` | `{ run, compare, decision, budget, stale }`（落子已执行） |
| `resume` | `run` | `{ run }`（fixing→working） |
| `report` | `run, pass` | `{ report: { runID, pass, rounds, budgetUsed } }`（仅终态） |

跨会话防护：`run.sessionID` 与 ctx 会话不一致一律拒绝。

## 7. 接线片段（Orchestrator 合入 `src/index.ts`，本车道不代劳）

```ts
import {
  createRunNightmareTool,
  shouldTriggerRunAssess,
  RUN_NIGHTMARE_WIRING_NOTE, // 常量备查，可选导入
} from "./agents/pipeline.js";
import type { RunRecord } from "./agents/pipeline.js";

// 1) RunRecord 持久化（与既有 forkBySession / fixRoundsBySession 同模式，≤50 会话 LRU）：
const runBySession = new Map<string, RunRecord>();

// 2) NightmarePlugin tools 表中追加（门控复用既有 disabledTools/budget，不另起）：
tools.nightmare_run = createRunNightmareTool({
  fork: (sid) => forkTodoSession(cfg, sid),      // 复用既有 todo/usage/配置快照
  probe: (sid) => dualProbeVerdict(cfg, sid),    // 复用既有 dualProbe（hard→stop 才阻断）
  revision: (sid) => defaultTodoStore.revision(sid),
});

// 3) todo 清空事件处（已有 autoAssessIfCleared 分流旁，按宿主实际 todo 事件名调整）：
// const run = runBySession.get(sid);
// if (run && shouldTriggerRunAssess(cleared, run)) {
//   // 标记 assessing 并持久化回 runBySession；模型随后经 nightmare_run compare
//   // 填 { match, gaps[] }，管线只做搬运 + hard 轨判定；fix 轮回 working 时调 resume。
// }
```

工具键名：`nightmare_run`（台账 ops）。`nightmare_assess`（判定）与
`nightmare_testflight`（测试执行）保持既有注册不变；三者键名均不得加入
`agents/*.md` 的写工具白名单（对象映射 `{tool: true}` 形式）。

## 8. 本车道验证

- `node_modules/.bin/tsc --noEmit -p tsconfig.json`：待补跑（结果见任务回复）。
- 轻量自检：本节仅 `import type`（沿用文件既有三项），无新增运行时依赖、无循环；
  `startRun/openRun` 复用 `forkSession`，`decideRunAfterCompare` 复用 `MAX_FIX_ROUNDS`。
- 未启动任何实例/进程，无 swap 操作（按任务约束）。
