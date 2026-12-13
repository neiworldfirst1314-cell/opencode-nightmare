# /run_nightmare 标准工作流（run 台账车道）

范围：`src/agents/pipeline.ts`（本节状态机函数 + `createRunNightmareTool`）与本文档。
禁区：**不得修改 `src/index.ts` 及其他 `src` 文件**（`todo/usage/budget` 只读对齐）；
接线由 Orchestrator 合入 `src/index.ts`（片段见 §7）。

设计约束（与全插件一致）：4G 低内存、无常驻（无定时器/watcher/全局缓存）、
零运行时依赖（仅 `import type`，无新增运行时 import）；内存 guard：
requirement / expectedOutcome ≤ 2000 字、gaps ≤ 20 条 × 500 字、runID ≤ 64 字。

## 1. 流程（用户已确认）

> `forkConfirm`（默认开启）对手动路径的要求：`nightmare_run start` / `nightmare_todo_fork`
> 必须传 `confirm: true`。`/run_nightmare` 由用户主动调用，**调用本身即视为同意**，模型可
> 直接传 `confirm: true`（详见 §9）。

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

验收诚信（全部 fail-closed，不静默放行）：`compare` 必须先证明该会话 todo
**真实已清空**且 run 绑定仍有效，否则拒绝且不推进 stage；`report` 的 `pass`
只取自 `RunRecord`（compare 落子时持久化），调用方传入的 `pass` 仅用于核对，
不一致会标 `mismatch`。

## 2. 状态机函数（`src/agents/pipeline.ts`）

| 函数 | 输入 → 输出 |
|---|---|
| `createRunID()` | 生成 `run_…`（内存计数 + 时间 + 随机，零依赖） |
| `startRun(sessionID, usage, todos, configJson, runID?)` | 直接快照版建 run（`forkSession` 复用 todo/usage 快照语义） |
| `openRun(sessionID, fork, runID?)` | 注入版建 run（接线用：`fork` 传 `forkTodoSession(cfg, sid)` 产物） |
| `buildAcceptPrompt(runID)` | “接收提示”系统提示词模板（§4） |
| `acceptRequirement(run, requirement, expectedOutcome, todoObjective, todoRevision?, todoState?)` | `forked → working`；三件套非空 + **真实 todo 列表存在/未关闭/objective 完全相等** + runID 附加断言（fail-closed） |
| `shouldTriggerRunAssess(cleared, run)` | 首次 cleared 才 true（`assessed` 防重入；仅 working/fixing） |
| `markRunAssessing(run)` | `working/fixing → assessing`（`assessed=true`） |
| `cleanRunCompare({ match, gaps })` | 搬运清洗：`match` 严格 `=== true`；`match=true` 时 gaps 强制清空 |
| `isRunBudgetSufficient(probe)` | hard 轨 only：仅 `verdict === "stop"` 视为用尽；`warn`（soft 超限）不阻断返工 |
| `decideRunAfterCompare(compare, budgetSufficientHard, roundsUsed)` | 去向决策（沿用 `MAX_FIX_ROUNDS=2`） |
| `applyRunDecision(run, decision)` | `assessing → fixing（rounds+1）/ done / stopped` |
| `resumeRunWork(run)` | `fixing → working` 并重置 `assessed`（下次 cleared 可再触发） |
| `isRunBindingStale(run, list)` | 绑定失效判定：list 缺失 / `closed` / objective 被替换 / revision 回退才 true；普通 `setStatus` 递增不算过期 |
| `isRunConclusionStale(run, listOrRevision)` | 兼容导出：传 `RunTodoState\|null` 等价新函数；传裸 number 只检测 lineage 回退（`current < intakeRevision`） |
| `buildRunReport(run, callerPass?, budgetUsed?)` | 终态机读报告（仅 done/stopped；`pass` 只读 `run.pass`，调用方 pass 仅核对，不一致标 `mismatch`） |
| `nextRunStage(stage)` | 推进表（`assessing` 须经 `decideRunAfterCompare` 分叉，不得直走；终态返回自身） |
| `createRunNightmareTool({ fork, probe, todos?, revision? })` | `nightmare_run` 工具工厂（ops 见 §6，本模块不自注册；`todos` 缺失时 accept/compare fail-closed） |

阶段推进：`forked → working → assessing → fixing → working … → done / stopped`。

## 3. runID 绑定约定（todo list 元数据）

`src/todo.ts` 的 `TodoList` **无 metadata 字段**（且本任务禁改该文件），
故绑定改为**真实列表校验 + 文本约定**：

- (a) **真实列表强校验**：`accept` 必须读到该会话真实 todo 列表（经 `deps.todos`
  注入 `RunTodoState{ objective, total, pending, cleared, closed, revision }`），
  要求列表存在、`closed === false`、且 `objective` 与传入 `todoObjective`
  trim 后**完全相等**；否则抛错、stage 保持 `forked`；
- (b) **runID 附加断言**：`todoObjective` 仍须含 `runID`（`[run:<runID>]` 前缀），
  但只是附加约束，**不再**是唯一绑定证据；
- (c) **RunRecord 侧存**：`requirement / expectedOutcome / intakeRevision` 存于
  `RunRecord`（调用方持久化，见 §7），`expectedOutcome` 即验收对照基准。

Stale 语义（修正后）：**`revision` 递增本身不再代表结论过期**——正常
`accept → 多次 setStatus → compare` 全程 `stale === false`。只有以下情况
`isRunBindingStale()` 返回 `true`：列表缺失、`closed`、objective 被替换
（不再等于 `run.todoObjective`）、或 revision 回退（lineage 被回滚/重建）。
即 stale 表示“验收结论所依据的绑定已失效”，而非“列表动过”。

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

`run` 可省略。插件始终读取当前会话台账，显式传入的 `run` 只用于核对身份，不能用旧对象覆盖新阶段或恢复失效的验收报告。关闭清单、实际回滚或在终态追加事项后，需重新 `start`。仅未接入台账的独立调用方可用完整 `RunRecord` 传递状态。

| op | 参数 | 返回 |
|---|---|---|
| `start` | `confirm?: boolean`（`forkConfirm` 开启时必须为 `true`） | `{ run, acceptPrompt }`（未确认即抛错，不建 run） |
| `accept` | `run?, requirement, expectedOutcome, todoObjective` | `{ run }`（stage:working；真实列表校验失败即抛错） |
| `compare` | `run?, match, gaps` | `{ run, compare, decision, budget, stale:false }`（先验真实列表已清空且绑定有效，落子已执行） |
| `resume` | `run?` | `{ run }`（fixing→working） |
| `report` | `run?, pass?` | `{ report: { runID, pass, rounds, budgetUsed }, mismatch?, note? }`（仅终态；`pass` 取自 RunRecord，调用方 pass 仅核对） |

`compare` 前置条件（任一不满足即抛错，且**不推进 stage**）：
run 已 `accept`（`todoObjective` 非空）、stage ∈ working/fixing/assessing、
注入的真实列表 `cleared === true && total > 0 && pending === 0`、绑定未失效。
`applyRunDecision` 落子时把 `decision` 与 `pass` 写入 `RunRecord`
（`done ⇒ pass=true`；`fixing/stopped ⇒ pass=false`），`report` 只读该字段；
record 无 `pass`（从未 compare）时 report fail-closed 抛错。

跨会话防护：`run.sessionID` 与 ctx 会话不一致一律拒绝。
台账回退：`run` 省略时用 `getRun(sid)` 取该会话当前记录（`compare` 的 `{match, gaps[]}` 因此可直接调用）；新 `todo_create` 只丢弃已定局（stage≠forked）的 run，保留 `start → todo_create → accept` 的 intake 句柄；`todo_close` 仍清空台账。

## 7. 接线片段（Orchestrator 合入 `src/index.ts`，本车道不代劳）

```ts
import {
  createRunNightmareTool,
  shouldTriggerRunAssess,
  isRunBindingStale,
  RUN_NIGHTMARE_WIRING_NOTE, // 常量备查，可选导入
} from "./agents/pipeline.js";
import type { RunRecord, RunTodoState } from "./agents/pipeline.js";

// 1) RunRecord 持久化（与既有 forkBySession / fixRoundsBySession 同模式，≤50 会话 LRU）：
const runBySession = new Map<string, RunRecord>();

// 2) 真实 todo 状态读取（accept/compare 完整性校验的唯一来源）：
const runTodoState = (sid: string): RunTodoState | null => {
  const l = defaultTodoStore.getList(sid);
  if (!l) return null;
  return {
    objective: l.objective,
    total: l.items.length,
    pending: l.items.filter((i) => i.status !== "done" && i.status !== "skipped").length,
    cleared: defaultTodoStore.isCleared(sid),
    closed: l.closed,
    revision: l.revision,
  };
};

// 3) NightmarePlugin tools 表中追加（门控复用既有 disabledTools/budget，不另起）：
tools.nightmare_run = createRunNightmareTool({
  fork: (sid) => forkTodoSession(cfg, sid),      // 复用既有 todo/usage/配置快照
  probe: (sid) => dualProbeVerdict(cfg, sid),    // 复用既有 dualProbe（hard→stop 才阻断）
  todos: runTodoState,                           // 必需：缺失则 accept/compare fail-closed
  revision: (sid) => defaultTodoStore.revision(sid),
  getRun: (sid) => runBySession.get(sid) ?? null, // 可选：run 省略时回退会话台账
});

// 4) todo 清空事件处（已有 autoAssessIfCleared 分流旁，按宿主实际 todo 事件名调整）：
// const run = runBySession.get(sid);
// if (run && shouldTriggerRunAssess(cleared, run)) {
//   // 标记 assessing 并持久化回 runBySession；模型随后经 nightmare_run compare
//   // 填 { match, gaps[] }，管线只做搬运 + hard 轨判定；fix 轮回 working 时调 resume。
// }
// 结论有效性检查改用 isRunBindingStale(run, runTodoState(sid))，
// 不要再用裸 revision !== intakeRevision（那会对正常 run 恒真）。
```

工具键名：`nightmare_run`（台账 ops）。`nightmare_assess`（判定）与
`nightmare_testflight`（测试执行）保持既有注册不变；三者键名均不得加入
`agents/*.md` 的写工具白名单（对象映射 `{tool: true}` 形式）。

## 8. 本车道验证

- `node_modules/.bin/tsc --noEmit -p tsconfig.json`：**已执行，通过**（含 `src/tui.tsx`）。
- 聚焦测试：编译真实 `pipeline.ts + todo.ts` 到 /tmp 后跑，覆盖「未清空 compare 被拒且 stage 不变 / 清空后 compare 正常 / report 不能凭调用方 pass 伪造 / record 与调用方不一致被标记 / accept objective 不符或列表缺失被拒 / 正常 run 全程 stale=false、objective 替换后 stale=true」；临时产物已删。
- fork 确认门：`node scripts/fork-confirm-regression.test.mjs`（纯逻辑 + `buildNightmare` 接线），
  覆盖「默认开启 / env+配置关闭 / pending→yes 建 run / no+cancel 不建 / 无表单 API 不静默 fork /
  `start` 无 confirm 被拒、有 confirm 通过」。
- 未启动任何实例/进程，无 swap 操作（按任务约束）。

## 9. 自动模式与会话级开关（`src/index.ts` 接线，已完成）

**自动模式**（`autoRun`，默认 `true`；`NIGHTMARE_AUTO_RUN=0` 或配置 `"autoRun": false` 关闭）
只对**新 root 会话**生效，接线点全在 `src/index.ts`：

1. `session.created` 事件且 `data.parentID` 为空 → `requestAutoRunFork(sid)`：
   - `forkConfirm` 关闭（`"forkConfirm": false` 或 `NIGHTMARE_FORK_CONFIRM=0/false/no/off`）→
     直接 `beginAutoRun`：`openRun(sid, forkTodoSession(cfg, sid))` 建 `forked` 台账，并把
     `sid` 放入 `autoRunPending`（≤50 上限，FIFO 淘汰）。子会话（subagent）一律跳过。
   - `forkConfirm` 开启（默认）→ 只创建一次布尔确认表单（标题
     `Nightmare: 是否为本会话 fork？`，字段 key `fork`，`default: true`），把
     `formID → sessionID` 记进 ≤50 条 LRU；**此时不建 run**。
     表单 ID 是确定性的（`frm_fork_<sessionID>`）：宿主可能为同一请求加载多个
     插件实例，所有实例都会收到 `session.created`；固定 ID 让宿主的重复校验成为
     跨实例锁（首个 create 成功，其余 409 视为“已在询问”），不会弹多张确认框。
2. `form.replied` 且 `answer.fork === true`、且事件 `sessionID` 与该表单登记的会话一致 →
   才 `beginAutoRun` 建台账；`false` / `form.cancelled` / 会话不一致 → 丢弃登记、不 fork。
3. 宿主没有 `session.form.create`、或 `create` 抛错/返回空 id → **不静默 fork**：把该会话
   标记为 “prompted”，`takeAutoRunPrompt` 返回一条一次性 in-band 指令
   （“先向用户确认是否 fork，用户明确同意后才 fork”），模型据此征得同意后再调
   `nightmare_run start` / `nightmare_todo_fork`（`confirm: true`）。
4. `ctx.session.hook("context")` → `takeAutoRunPrompt(sid)` 一次性消费：把
   `buildAcceptPrompt(runID)` 追加到**出站 system prompt**（`system.push`），用户可见的
   `prompt.text` 保持原样（不刷屏）。**只要 run 仍为 `forked`，每条新的用户消息都会经
   `rearmAutoRunPrompt` 重新挂起**一次，所以首条问候不会把提示烧掉；`accept` 后（`working`）
   自动停止。仅当宿主没有 `context` hook 时，才降级为 `prompt.text` 末尾追加。宿主两者都无时
   只给 in-band 指令（表单也不可用时）或只保留已建的台账。
5. 台账仍是内存态：重启清零、超 50 会话 LRU 淘汰；`autoRun` 关闭时 `session.created`
   不产生任何副作用。
6. `nightmare_session_control` 的 `disable` 会清掉该会话的 run 台账、待注入提示和待确认
   表单/fallback 标记（并尽力 `form.cancel`）；`enable` 至少清掉待确认状态，旧表单的回复
   到达时按 unknown 丢弃、不会 fork。

**手动路径的硬门**（`forkConfirm` 开启时）：

- `nightmare_run start`：必须 `confirm === true`，否则抛错并说明“需要用户确认”，不建 run；
- `nightmare_todo_fork`：同样必须 `confirm === true`；
- `/run_nightmare` 是用户主动触发的命令，**用户调用即视为同意**，模型可以在确认后传
  `confirm: true`（见 `commands/run_nightmare.md`）。
- **子代理会话永不 fork**：`nightmare_todo_fork` / `nightmare_run start` 在子会话直接拒绝；
  `nightmare_todo_create` 仍可建 todo 列表，但不拍快照（`forked:false`）。子会话判定优先用
  `session.created` 的 parentID 表，未命中时以宿主 `session.get` 的 parentID 兜底并缓存。
- **隐式快照也要用户同意**：`nightmare_todo_create` 只在 `forkConfirm` 关闭、本会话已被用户
  确认（表单 yes / 手动 `confirm:true`）、或本次显式传 `confirm:true` 时才拍 pre-create 快照；
  否则只建列表并返回 `forked:false`。

## 10. 给用户看的 fork 结构（只读）

- TUI 侧栏新增 **Fork** 区块（`src/tui.tsx`）：显示 fork 快照（时间、todo done/total、tokens/usd）、
  run stage/runID、会话树节点数；点 `view` 弹出完整结构（父/子/原生 fork 来源，当前会话标记）。
- 同一份数据有两个入口：
  - RPC `fork.view { sessionID } → { ok:true, view: ForkView }`（TUI 用）；
  - 只读工具 `nightmare_fork_view`（模型/脚本用，只看当前会话）。
- `ForkView` 字段：`sessionID/isSubagent/parentID/fork{hasFork,runID,stage,takenAt,todoTotal,todoDone,tokens,usd,truncated}/tree[{id,short,title,parentID,forkSessionID,depth,current,subagent}]/truncated/note`。
- 纯逻辑在 `src/fork-view.ts`：树按 `parentID` + 原生 `fork.sessionID` 两种边构建，防环、≤50 节点、诚实 note。

**会话级开关**：`nightmare_session_control { op: "disable" | "enable" | "status" }`
（TUI 走 RPC `session.set { sessionID, disabled }`，状态来自 `status.get` 的 `disabled`）。

- disabled 时跳过：预算/上下文/`disabledTools` 门、Mirror 触发、画像自动收集、
  自动注入、宿主用量被动刷新；其余 `nightmare_*` 工具一律拒绝
  （`nightmare_session_control` 本身除外，否则无法重新开启）。
- **破坏性指令 denylist 在 disabled 下仍然强制**（它是安全保证，不是可关的行为）。
- 开关是内存态，≤50 会话，重启清零；状态只影响该 `sessionID`，不写全局配置。
- `status.get` 的 `disabled` 与 trust 边界一致：TUI 只在 server 回包确认后才翻转显示。
