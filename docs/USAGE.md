# USAGE — 用量来源与预算门（`src/usage.ts` / `src/budget.ts`）

纯内存数据层：无定时器、无 IO、无网络、零运行时依赖。宿主调用由
`src/index.ts` 注入（`session.get` hydration、事件流、工具门）。

## 1. 权威来源（OpenCode v2.0.26）

| 来源 | 形态 | 处理 |
|---|---|---|
| `ctx.session.get({ sessionID })` → `SessionInfo.tokens` / `SessionInfo.cost` | **累计快照** | 权威值，`recordHostUsage` **替换**（不累加） |
| `session.usage.updated` 事件 `data.tokens` / `data.cost` | **累计快照**（重复投递） | 同上，替换；重复投递天然幂等 |
| `tool.execute.after` 事件 | **没有 token 字段**（已核对 `@opencode/plugin/dist/promise/tool.d.ts`） | host 具备 `session.get` 时**完全不用**；仅旧宿主回退 `~est.` |

token 桶：`input / output / reasoning / cache.read / cache.write`；
`total = 五桶之和`，与 `@slkiser/opencode-quota` 的 `TokenUsage.total` 同口径。

## 2. 状态与内存上限

- `hostUsageBySession: Map<sessionID, { cost, tokens }>`（累计快照）
- `usageBySession: Map<sessionID, { tokens, usd }>`（旧宿主估算回退）
- `compactBySession: Map<sessionID, number>`（**仅宿主 compact 成功后** `incCompact`）
- 每个 Map **≤ 50 会话**，写入超限淘汰最旧；读取刷新 LRU，只读 getter
  **不创建**未知会话条目（侧栏轮询不会污染 Map）。
- **进程重启清零**，无持久化。宿主 `session.get` 会在下次 TUI 打开 / before-gate 时补回。
- 会话级开关（`nightmare_session_control` / TUI `plugin` 行）关闭时，被动 hydration
  与统一暂停；重新打开后由 `status.get` 或下一次 before-gate 重新读取。

## 3. 未知 ≠ 0

- host 返回**没有** token 对象 → 不落库，`getHostUsage` 仍是 `null`。
- `getAuthoritativeUsage(sid)` 返回 `{ tokens, usd, source, known }`：
  - `source: "host"` / `known: true` — 宿主累计；
  - `source: "estimate"` / `known: true` — 旧宿主工具输出估算（显示 `est.`）；
  - `source: "none"` / `known: false` — 未知（显示 `—`，**不是** 0）。
- 侧栏：host 优先 `host <total> tok · $cost · compacts`；缺失 `host —`；估算标 `est.`。
- `status.get` 的 `cumulative` 在未知时为 `null`。

## 3.1 按模型用量（仿 quota）

`SessionInfo` 只有会话总计；按模型的数字来自会话历史：每条 `assistant` 消息都带
`model: { providerID, id }` 与 `tokens`/`cost`。`aggregateModelUsage(messages)`（纯函数）
按 `providerID/modelID` 分组合计五桶、cost 与消息数，按 total 降序返回。

- 采集：`status.get` 读 `ctx.session.context({ sessionID })`，TTL 4s + 每次
  `session.execution.succeeded` 强制刷新；失败保留上次成功结果。
- 输出：`status.get` 新增 `models[]` / `modelsSource`（`host`|`none`）/ `modelsAt`；
  TUI 侧栏 `MODELS` 分组逐行显示 `modelID · total tok · $usd`。
- 未知：`modelsSource === "none"` 时显示 `no model data`，不显示 0。
- 边界：只统计 `assistant` 消息；`user`/`tool` 消息不计；缺 `model` 或 provider 的消息跳过。

## 3.2 子代理（子会话）消耗

`subagent` 委派出的子代理是**独立 session**（带 `parentID`），父会话的
`SessionInfo.tokens` 不包含它。只读父会话会把大规模 fan-out 的消耗算成 0。

- `listHostSessions(host)` 读 `session.list`（上限 500），`subtreeUsage(rootID, sessions)`
  （`src/subtree-usage.ts`，纯函数）沿 `parentID` 汇总 root + 全部后代；
  环/重复 id 安全，未连通的会话忽略。
- 汇总值通过 `setSubtreeUsage(sid, tokens, usd)` 写入 `usage.ts`；`getAuthoritativeUsage`
  返回 `self + subtree`（baseline 只作用于 self），所以预算门与侧栏自动含子代理消耗。
- 刷新时机：`tool.execute.before` 门内节流 15s；`session.execution.succeeded`
  强制刷新一次。`session.list` 不可用 → 子树为 0，门退回只看父会话（不阻断）。
- `status.get` 新增 `subtree: { tokens, usd }`；`cumulative` 仍保持宿主自身的快照语义，
  TUI usage 行显示 `host <total+subtree> tok (+N sub) · $cost`。
- 未知 ≠ 0：子树没测到就是 0/0，不显示假数字。

## 4. 预算门（`src/budget.ts`）

`getBudgetState(track, sid)` / `checkSoft` / `checkHard` 统一走 `getAuthoritativeUsage`：

- **host 已知**：按累计总数判定；`hard` 超限抛错并粘滞 kill（含 commit），`soft` 只 `warn`。
- **estimate（旧宿主）**：同样判定，但文案标 `est.`，明确非精确值。
- **unknown（无测量）**：**门保持开放**，文案 `used unknown — no host usage data yet;
  unmeasured, gate stays open (not a measured 0)`。没有测量证据就不杀任务。
- 状态里始终带 `source` / `known`，侧栏与报告据此选择措辞，不把未知写成 0。

## 5. 工具事件的角色变化

- `extractUsageFromEvent` / `recordUsage` / `estimateTokens` 保留为**旧宿主兼容路径**：
  仅在 `ctx.session.get` 不存在时启用，并在 `execute.after` 只打一次
  `host session.get unavailable — budget uses tool-output ~estimates` 警告。
- 有 host 能力时，`execute.after` **不记录任何用量**（工具输出文本不是 token 计数），
  避免"文本长度 ≈ token"造成的低估/双计。
- `recordUsage` 只累加、从不减；`incCompact` 只在宿主 compact resolve 成功后调用。

## 6. 回归测试

```bash
node scripts/usage-regression.test.mjs
```

19 条 fixture：历史 hydration、live 累计替换、重复投递幂等、缺数据 vs 0、
budget soft/hard 文案与门、estimate 回退、无 `session.get` 宿主、tool 输出不计入。
当前结果：`19 passed, 0 failed`。

## 7. 未验证

真实 OpenCode 宿主内的端到端读数（事件到达顺序、`session.get` 实际返回、TUI 数字刷新）
尚未实测；以上基于 2.0.26 实包类型、`@slkiser/opencode-quota` 5.0.3 口径与
`scripts/usage-regression.test.mjs` 的 fixture。
