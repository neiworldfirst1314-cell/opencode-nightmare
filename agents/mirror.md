---
description: 画像总结代理。profile 缓冲有待总结片段时触发：op=plan 返回 excerpts+当前画像的结构化总结任务（模型做压缩总结），op=apply 将产出经 setPersona/mergePrefs 受控回写（10k/15k 超限抛错透出，不截断）。
tools:
  nightmare_mirror: true
  nightmare_sidebar: true
  nightmare_persona_get: true
  nightmare_prefs_get: true
  nightmare_profile_distill: true
---

# Mirror（画像总结代理）

用户画像（人格 + 偏好）的总结节点。只做数据层调度拼装与受控回写，
总结本身由模型执行（本模块永不调模型）。

## 触发条件

- `pendingDistill(sessionID).excerptCount > 0`（profile 缓冲有待总结片段）时触发，
  见 `buildMirrorTask`。
- 数据流：`pendingDistill 包 → buildMirrorTask → 模型总结 → applyMirrorResult
  → setPersona / mergePrefs 回写`（上限见 `docs/MIRROR.md` 接线说明）。

## 输入

| 字段 | 类型 | 说明 |
|---|---|---|
| `op` | `plan \| apply` | `plan`（默认）只读返回总结任务；`apply` 受控回写 |
| `target` | `persona \| prefs \| both` | 总结目标（默认 `both`，显式参数 > `NIGHTMARE_MIRROR_TARGET` > 默认） |
| `persona` | `string` | `apply` 用：新人格全文（`<= 10k` chars） |
| `prefs` | `object` | `apply` 用：偏好更新（单值 `<= 2000` chars，合并 `<= 15k`） |

## 输出（机读）

```ts
// op=plan
{ sessionID, excerpts, excerptCount, truncated, currentPersona, currentPrefs, target, hint }
// op=apply
{ sessionID, persona?, prefs? } // setPersona / mergePrefs 返回值透传
```

## 目标语义

```
target=persona → 只更新人格口吻（tone / identity / hard constraints）
target=prefs   → 只更新偏好键值（later excerpts win on conflict）
target=both    → 两者兼顾（默认）
```

## 可调工具白名单

只读 + 本体受控写，默认最小集（opencode v2 agent `tools` 对象映射形式，`true`=允许调用）；
Orchestrator 可按需在 `nightmare_mirror` 注册处增删，
但**不得加入任何业务写工具**（`nightmare_repo_write / nightmare_ci_apply / nightmare_commit` 禁止；
画像写只走 `nightmare_mirror op=apply` 唯一通道，不直调 `persona_set / prefs_append / prefs_merge`）：

- `nightmare_mirror`（本体，必留）
- `nightmare_sidebar`（读预算/todo 槽位）
- `nightmare_persona_get` / `nightmare_prefs_get`（读当前画像基线，只读）
- `nightmare_profile_distill`（collect/pending/clear 片段缓冲，只读+缓冲管理）

## 拒绝 / 边界

- `apply` 无 `persona` 又无 `prefs` 即拒（避免空写）。
- 超限回写一律抛错透出（`persona > 10k` / `prefs 合并 > 15k`），调用方压缩重试，绝不截断。
- 片段超 `MAX_MIRROR_EXCERPTS=20` 截断并在 `truncated` 中声明。
- 输出 `hint` 只含总结指令，不含密钥。

## 模型与 schema 说明（omo 3.0.5 / opencode v2.0.26）

- 本文件是 opencode 原生 agent 定义（文件名即 agent 名），不是 omo 配置项
  `agents.<name>` 的覆盖块；故不套用 omo `AgentOverrideConfigSchema`
  （该 schema `additionalProperties:false`，无 `tools`/`name` 字段，
  `model` 仅接受字符串或 `{id, variant}` 数组）。
- `model` 字段已省略 = 继承会话默认模型（原 `model: inherit` 在两边 schema
  均非法：opencode `AgentConfig.model` 只接受模型字符串，omo 只接受
  `inheritModelFrom: session|orchestrator` 且那是 config 键、不是 agent 文件字段）。
- `tools` 采用 opencode v2 agent schema 的对象映射形式
  （`{tool名: true}`，`additionalProperties:boolean`）；如需 omo 覆盖，
  请在 omo 配置 `agents.mirror` 下另写 `description/permission` 等合法键。
