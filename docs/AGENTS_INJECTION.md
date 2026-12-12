# AGENTS_INJECTION — 用实时注册表替换 OMO 的子代理清单

范围：`src/agents-injection.ts`（纯函数）、`src/index.ts` 的 `listHostAgents` 与
`attachSessionHooks`、`scripts/agents-quota-subtree.test.mjs`。

## 1. 问题

`oh-my-opencode-slim` 把子代理清单**硬编码**在 orchestrator 的 system prompt 里
（`ROLE_ROUTING_SLIM_LINES` → `<Agents>` 段）。这份清单与宿主实际注册的 agent
会脱节：agent 被禁用、改名、由其他插件新增，模型看到的仍是一份旧清单。

## 2. 做法

请求时读宿主的 **live agent 注册表**，渲染成同形状的 `<Agents>` 段：

- 数据源：`ctx.agent.list()`（`agent` 域，Promise API；60s 缓存）。
- 过滤：`mode === "primary"` 的不是委派目标；`hidden === true` 跳过；
  当前注入对象自身（`self`）不列。
- 渲染：每个可委派 agent 一行 ``- `name` — description``；描述压成单行，
  默认截断 200 字符；最多列 24 个。
- 无可委派 agent → 不注入（不产出空块）。

`injectAgentsSection(system, agents)` 按以下顺序处理 `system` 数组：

1. 找到含委派条目（`- @name` 或 ``- `name` ``）的 `<Agents>…</Agents>` 块 → 原地替换；
2. 没有任何块 → 追加一段独立 system part（保证模型总能看到清单）；
3. 两者都不做时返回 `{ replaced: 0, appended: false }`，prompt 不变。

只替换**真正的清单块**：单纯出现 `<Agents>` 字样的散文不会被误伤。

## 3. 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `agentsInjection` | `true` | `false` 时完全不碰 `<Agents>` 段（OMO 原文保留），也不追加。 |

## 4. 失败与边界

- `agent.list()` 不可用/抛错 → 返回 `[]`，prompt 原样保留，不伪造清单。
- 宿主没有 `<Agents>` 段（未装 OMO）→ 追加 nightmare 自己的段。
- 会话被 `nightmare_session_control` 关闭 → 整个 context hook 提前返回，不注入。

## 5. 验证

```bash
node scripts/agents-quota-subtree.test.mjs
```

覆盖：primary/hidden/self 过滤、数量与描述截断、空注册表、块替换（块外文本不动）、
散文误伤保护、替换优先/追加兜底、空 section 不注入。
