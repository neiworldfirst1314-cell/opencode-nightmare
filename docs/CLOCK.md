# CLOCK — 单调时钟限时工具（`src/clock.ts`）

用户提需求时接收 AI 可设定时器（若需求要求限时完成）；工作 AI 能实时查剩余。
纯内存、零运行时依赖、无定时器（查询时现算，4G 友好）。

## 1. 语义

| 操作 | 函数 | 说明 |
|---|---|---|
| 设定 | `setDeadline(sessionID, { afterMs } \| { atEpochMs })` | 存 `{ deadlineAt, label?, runID? }`；单调时钟 `Date.now()`；覆盖写须 `confirm:true`（防误覆盖，否则 throw） |
| 查询 | `remaining(sessionID)` | 返回 `{ remainingMs, overdue, human }` 机读 + 人读；不存在返回 `exists:false`（不抛） |
| 清除 | `clearDeadline(sessionID)` | 幂等；不存在返回 `cleared:false`（不抛） |
| 列出 | `listDeadlines()` | 只读快照：**仅 `sessionID + label + 剩余`**（`remainingMs/overdue/human`），不泄漏 `deadlineAt/runID` |

- `afterMs` 与 `atEpochMs` 二选一；同时给以 **`atEpochMs` 为准**。
- `afterMs` 须 `>0` 且 `≤30 天`（`MAX_AFTER_MS`），超限 throw（请拆阶段设 timer）。
- `atEpochMs` 须有限数；允许过去时刻（= 立即超时，`overdue:true`）。
- `remainingMs` 为 **signed 差值**（`deadlineAt - now`）：负值 = 已超时，幅度即超时时长。
- `human` 示例：`还剩12分30秒` / `还剩45秒` / `还剩1小时5分` / `已超时3分钟` / `已超时2小时`。

## 2. Interface signatures（quick ref）

```ts
interface DeadlineRecord { deadlineAt: number; label?: string; runID?: string }
interface SetDeadlineInput { afterMs?: unknown; atEpochMs?: unknown; label?: unknown; runID?: unknown; confirm?: unknown }
interface SetDeadlineResult { sessionID: string; deadlineAt: number; overwritten: boolean; remainingMs: number; overdue: boolean; human: string; label?: string; runID?: string }
interface RemainingResult { sessionID: string; exists: boolean; deadlineAt: number | null; remainingMs: number; overdue: boolean; human: string; label?: string; runID?: string }
interface ClockListItem { sessionID: string; label?: string; remainingMs: number; overdue: boolean; human: string }

setDeadline(sessionID: string, input: SetDeadlineInput): SetDeadlineResult // 覆盖无 confirm:true 即 throw；无定时器
remaining(sessionID: string): RemainingResult        // 现算差值；不存在 exists:false
clearDeadline(sessionID: string): { sessionID: string; cleared: boolean } // 幂等
listDeadlines(): ClockListItem[]                    // 仅 sessionID+label+剩余；不刷新 LRU
formatClockHuman(remainingMs: number): string
clockCount(): number                                 // diagnostics only
createClockTools(): Record<"nightmare_clock_set" | "nightmare_clock_get" | "nightmare_clock_clear", ClockToolDef>
```

## 3. Wiring snippet（Orchestrator 合入 `src/index.ts`，本车道不代劳）

```ts
import { createClockTools } from "./clock.js";

// NightmarePlugin tools 表中追加（门控复用既有 disabledTools/budget，不另起）：
Object.assign(tools, createClockTools());

// 工具键名：
// - nightmare_clock_set  ：设定（afterMs | atEpochMs + 可选 label/runID；覆盖写须 confirm:true）
// - nightmare_clock_get   ：查询（sessionID 给定 → remaining；省略/空或 all:true → list）
// - nightmare_clock_clear ：清除（幂等）
```

门控说明：三工具复用 `tool.execute.before` 既有 `disabledTools` + `budget` 门，
本模块不另起门控、不自注册。

## 4. 超时语义（诚实声明）

- **超时不自动杀任务**：`remaining` 只报告（`overdue:true` + 负 `remainingMs` + `已超时X`），
  不抛错、不阻断、不调度任何动作（无 `setTimeout/setInterval`，无回调）。
- 是否停止由 **`budget` / `assessor` 门决定**：超时后的继续 / 收敛 / 停止，
  看 hard 预算门与验收结论，clock 只提供时间事实。

## 5. Boundaries（honest limits）

- **进程重启清零**：`deadlineBySession` 为单进程内存 `Map`，无持久化；
  重启后全部限时消失（`remaining` 回 `exists:false`），需重设。
- **LRU 淘汰**：上限 `50` 会话（`MAX_CLOCK_SESSIONS`），超限淘汰最久未访问；
  `set/remaining` 刷新 recency，`list` 不刷新（只读快照）。
- **时钟源**：`Date.now()` 挂钟读取；系统时间回拨/跳变会直接影响差值
  （单调性不保证，NTP 大跳变下 human 可能跳动；机读以 `remainingMs` 为准）。
- **精度**：ms 存、秒级显示（`human` 向下取整到秒）；`remainingMs` 本身为 ms 精度。
- **无效输入 throw**：两字段缺失/非法、`afterMs ≤0` 或 `>30 天`、
  覆盖写无 `confirm:true` 均 throw（fail-closed，防误覆盖/误设 absurd 值）。
- **`list` 最小泄漏**：仅 `sessionID + label + 剩余`（`remainingMs/overdue/human`）；
  `deadlineAt/runID` 不出现在 list 输出中（单查 `remaining` 才带回）。
