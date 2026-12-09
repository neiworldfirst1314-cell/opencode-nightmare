# MIRROR 车道说明（Mirror 画像总结代理）

范围：`src/agents/mirror.ts`（lane 原语）、`src/index.ts`（server 接线：工具注册 +
RPC + 事件 drain）、`src/settings-rpc.ts`（`runMirrorNow` 自动 worker）、
`agents/mirror.md`、本文档。
禁区：**不得修改画像模块之外的其他车道 `src` 文件**（`persona/preferences` 只读对接 +
受控写；`tui.tsx`/package/lock/其他文档不在本 lane 改动）；
`src/index.ts` 的 Mirror 接线已由本 lane 直接合入（见 §6）。

设计约束（与全插件一致）：4G 低内存、无常驻（无定时器/watcher/全局缓存）、
零运行时依赖（仅内部模块 + `import type`，无 npm 包）；内存 guard：任务片段 ≤ 20 条、
单条 ≤ 500 chars。

## 1. 文件清单

| 文件 | 职责 |
|---|---|
| `src/agents/mirror.ts` | 总结任务拼装纯函数 + 受控回写 + `nightmare_mirror` 工具工厂（`createMirrorTool`）；自动路径复用的两个原语：`buildMirrorTask`（片段整形）、`applyMirrorResult`（父 session 直接回写） |
| `src/settings-rpc.ts`（跨 lane 共享，不在本节改动） | 自动 worker `runMirrorNow`：singleflight/证据去重/硬预算门/安全摘要/同 session generate/失败不写不清 |
| `src/index.ts`（本 lane 已接线） | `mirror.trigger` RPC、`triggerMirror`、`refreshDynamicTools`、server 事件 drain（`execution.succeeded`→Mirror，`usage.updated`→累计用量） |
| `agents/mirror.md` | opencode 原生 agent 文件（文件名即 agent 名；`tools` 为对象映射 `{tool: true}`；省略 `model` 即继承会话模型） |
| `docs/MIRROR.md` | 本车道说明（本文档） |

对接面（只读 + 受控写，不改）：`pendingDistill/mergePrefs`（`preferences.ts`）、
`getPersona/setPersona`（`persona.ts`）、`NightmareConfig/disabledTools` 门控（`index.ts`）。

## 2. 数据流

```
pendingDistill(sessionID) 包（excerpts + 当前画像）
   │ buildMirrorTask（纯拼接，不调模型）
   ▼
MirrorTask { sessionID, excerpts, currentPersona, currentPrefs, target } ──▶ 模型压缩总结
   │ applyMirrorResult（校验回写）
   ▼
setPersona（persona ≤ 10k）/ mergePrefs（合并 ≤ 15k）
超限抛错透出（调用方压缩重试），绝不截断
```

## 3. 目标语义

| target | 总结对象 | 回写通道 |
|---|---|---|
| `persona` | 人格口吻（tone / identity / hard constraints） | `setPersona` 无 sid → **全局共享层**（所有会话一致，≤ 10k chars） |
| `prefs` | 偏好键值（later excerpts win on conflict） | `mergePrefs` 按 session（单值 ≤ 2000 chars，合并 ≤ 15k） |
| `both`（默认） | 两者兼顾 | 两者 |

`resolveMirrorConfig` 解析：显式参数 > `NIGHTMARE_MIRROR_TARGET=persona|prefs|both` > 默认 `both`。

证据口径：mirror 只把**真实用户消息**（`type:"user"`）作为证据，assistant 文本/工具输出都不算；`profileAutoCollect` 默认 **false**，避免工具日志混入偏好缓冲。

## 4. 工具行为（`nightmare_mirror`）

| `op` | 读写 | 说明 |
|---|---|---|
| `plan`（默认） | 只读 | 返回 `MirrorTask` 供模型总结（`target` 未传走 `defaultTarget`） |
| `apply` | 受控写 | 唯一画像写通道：`{ persona?, prefs? }` 经注入的 `applyResult` 回写；两项全缺即拒（避免空写） |

工厂形状与 `createAssesserTool` / `createTestflightTool` 同构：
`createMirrorTool(readDistill, applyResult, config?)` → `{ description, args, execute }`。

## 5. 自动 Mirror（server-side，同会话 generate，无子会话）

手动 `plan/apply` 之外，插件在 server 侧自动运行 Mirror（`src/settings-rpc.ts`
`runMirrorNow`，由 `src/index.ts` 接线）：

```
session.execution.succeeded（server 事件 drain；TUI mirror.trigger RPC 为后备触发）
   │  子会话（subagent，session.created 带 parentID）一律跳过：委派任务不是用户偏好
   │  singleflight（同 session 一次在途；generate 期间的新 succeeded 直接跳过，不递归）
   ▼
硬预算门：checkHard(hard) 超限即 skipped（失败不写、不清缓冲）
   ▼
证据收集（≤4000 chars，从不发完整 transcript）：
  buildMirrorTask(pendingDistill(sid)) excerpts（lane 内截断 ≤20 条/≤500 chars）+
  session.context(sid) 真实用户消息（user.text + assistant text 部分；工具输出/reasoning
  一律排除，不做偏好证据）→ Secret 正则脱敏 → 单条 ≤200 chars
   │  无证据即 skipped（不调模型）
   ▼
生成（见 §5.1 模型选择）：
  默认 ctx.session.generate({ sessionID: sid, prompt })（v2.0.26 同会话辅助生成：
  不进 inbox/agent loop、无聊天污染、token 归父 session）
   │  去 fences → JSON.parse；非对象/双键全缺即 failed（不写、缓冲保留）
   ▼
applyMirrorResult(parentSID, result) 直接写父会话（禁止 TUI create/prompt 子会话
  方案：子会话拿不到父画像、还会把总结写错地方）
   │  成功后才 clearExcerpts(sid)；失败永不写、永不清
   ▼
状态记 mirrorStatusBySession（idle/running/ok/skipped/failed + note），经
status.get RPC 供 TUI 侧栏显示；同证据重复触发以 evidence-hash 去重跳过。

约束：解析/网络/模型失败一律 swallowed 为 failed 状态，不抛入主流程；
server 重启清零（纯内存，与 usage/budget 同边界）。

### 5.1 Mirror 专用模型（可选，默认继承会话模型）

v2.0.26 的 `session.generate` **没有 model 字段**（`SessionGenerateInput` 只有
`sessionID`/`prompt`），所以"给 Mirror 换模型"的唯一准确路径是**子会话**：

- 配置 `mirror.model = "providerID/modelID"`（TUI 设置对话框的 `mirror model`，
  或 `nightmare.config.json`）。
- 触发时 `session.create({ parentID: sid, model: { providerID, id } })` → 在该子会话
  `generate` → `session.remove(childID)` 清理；生成内容仍只回写父会话。
- 代价：**会产生一个嵌套子会话**（title `nightmare-mirror`），在会话树里可见。
  不配置 `mirror.model` 时行为完全不变：同会话 generate，**不创建任何子会话**。
- 失败降级：host 缺 `session.create/remove`、创建/生成失败 → 回落同会话 generate，
  并打一次 warning（不静默、不重复刷屏）。
- 递归防护：Mirror 子会话自身的 `session.execution.succeeded` 由
  `isMirrorChildSession(sid)` 直接跳过，绝不触发下一轮 Mirror（否则会递归/双计）。

## 6. 接线（已合入 `src/index.ts`，不再是片段）

- 工具注册：`nightmare_mirror = createMirrorTool(readDistill, applyResult, mirrorCfg)`，
  其中 `readDistill = (sid) => pendingDistill(sid, getPersona(sid))`，
  `applyResult = (sid, r) => applyMirrorResult(sid, r)`；settings.set 后经
  `refreshDynamicTools` 按名发现重建（editor.update/add + reload），结果如实上报。
- 自动触发：server 事件 drain 消费 `session.execution.succeeded` → `triggerMirror(sid)` →
  `runMirrorNow`（同上 singleflight/去重/预算门）；`ctx.event.subscribe` 不可用时
  TUI 侧 `mirror.trigger` RPC 为后备触发（同函数去重）。
- 递归保护：worker 运行期 `isMirrorRunning(sid)` 为真，drain 直接跳过同 session
  的 succeeded（generate 本身不进 agent loop，双保险）。
- 累计用量：drain 同时消费 `session.usage.updated` → `recordCumulativeUsage`
 （展示专用，不与增量计数相加，无双计）。

工具键名：`nightmare_mirror`（总结任务 + 受控回写）。
`agents/mirror.md` 的 `tools:` 白名单与此处注册键名保持一致；业务写工具一律不得加入
该 agent 白名单（对象映射 `{tool: true}` 形式）；画像写只走 `nightmare_mirror op=apply`
唯一通道，不直调 `nightmare_persona_set / nightmare_prefs_append / nightmare_prefs_merge`。
注：omo 3.0.5 AgentOverrideConfigSchema 严格模式下无 `tools`/`name` 字段，`model: inherit`
非法（已删除），详见 agent 文件尾部“模型与 schema 说明”。

## 7. 本车道验证（已执行，非待补跑）

- `npm run typecheck`（`tsc --noEmit`，覆盖 `src/**/*.ts(x)`）：通过。
- 聚焦测试（临时文件，跑后即删，不进仓库）：编译真实源码后直测 `runMirrorNow`
  ——硬预算超限 skipped 且缓冲保留；无证据不调模型；非 JSON 回复 failed 且不写不清；
  合法 JSON 回写：**persona 写全局共享层**（所有会话可见）、prefs 写父 session；
  成功后清缓冲；工具输出/reasoning 不入 prompt、secret 被脱敏；并发 singleflight（generate 恰一次，in-flight 期可见）；
  同证据二次触发跳过；fenced JSON 可解析；cumulative 不污染计数器、snapshot 无
  transcript/标题泄露；patch 校验与 context 钳制。10/10 通过。
- 未启动任何 OpenCode 实例/进程，未改全局配置，无 commit（`git status` 仅 lane 内文件）。
