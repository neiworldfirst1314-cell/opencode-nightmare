# MIRROR 车道说明（Mirror 画像总结代理）

范围：`src/agents/mirror.ts`、`agents/mirror.md`、本文档。
禁区：**不得修改 `src/index.ts` 及其他车道 `src` 文件**（`persona/preferences` 只读对接 + 受控写）；
接线由 Orchestrator 合入 `src/index.ts`（片段见 §5）。

设计约束（与全插件一致）：4G 低内存、无常驻（无定时器/watcher/全局缓存）、
零运行时依赖（仅内部模块 + `import type`，无 npm 包）；内存 guard：任务片段 ≤ 20 条、
单条 ≤ 500 chars。

## 1. 文件清单

| 文件 | 职责 |
|---|---|
| `src/agents/mirror.ts` | 总结任务拼装纯函数 + 受控回写 + `nightmare_mirror` 工具工厂（`createMirrorTool`） |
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
| `persona` | 人格口吻（tone / identity / hard constraints） | `setPersona`（≤ 10k chars） |
| `prefs` | 偏好键值（later excerpts win on conflict） | `mergePrefs`（单值 ≤ 2000 chars，合并 ≤ 15k） |
| `both`（默认） | 两者兼顾 | 两者 |

`resolveMirrorConfig` 解析：显式参数 > `NIGHTMARE_MIRROR_TARGET=persona|prefs|both` > 默认 `both`。

## 4. 工具行为（`nightmare_mirror`）

| `op` | 读写 | 说明 |
|---|---|---|
| `plan`（默认） | 只读 | 返回 `MirrorTask` 供模型总结（`target` 未传走 `defaultTarget`） |
| `apply` | 受控写 | 唯一画像写通道：`{ persona?, prefs? }` 经注入的 `applyResult` 回写；两项全缺即拒（避免空写） |

工厂形状与 `createAssesserTool` / `createTestflightTool` 同构：
`createMirrorTool(readDistill, applyResult, config?)` → `{ description, args, execute }`。

## 5. 接线片段（Orchestrator 合入 `src/index.ts`，本车道不代劳）

```ts
import { createMirrorTool, resolveMirrorConfig, applyMirrorResult } from "./agents/mirror.js";
import { getPersona } from "./persona.js";
import { pendingDistill } from "./preferences.js";

// NightmarePlugin tools 表中追加（门控复用既有 disabledTools/budget）：
const mirrorCfg = resolveMirrorConfig(); // 或从 NightmareConfig 透传 defaultTarget
tools.nightmare_mirror = createMirrorTool(
  (sid) => pendingDistill(sid, getPersona(sid)),
  (sid, r) => applyMirrorResult(sid, r),
  mirrorCfg,
);
```

工具键名：`nightmare_mirror`（总结任务 + 受控回写）。
`agents/mirror.md` 的 `tools:` 白名单与此处注册键名保持一致；业务写工具一律不得加入
该 agent 白名单（对象映射 `{tool: true}` 形式）；画像写只走 `nightmare_mirror op=apply`
唯一通道，不直调 `nightmare_persona_set / nightmare_prefs_append / nightmare_prefs_merge`。
注：omo 3.0.5 AgentOverrideConfigSchema 严格模式下无 `tools`/`name` 字段，`model: inherit`
非法（已删除），详见 agent 文件尾部“模型与 schema 说明”。

## 6. 本车道验证

- `npx -p typescript tsc --noEmit -p /path/to/opencode-nightmare/tsconfig.json`：
  待补跑（见 Orchestrator 验证；不改 `package.json`，`npx -p` 仅走缓存）。
- 已做轻量自检：跨模块仅 `import type`（`PendingDistill`）+ 画像模块
  （`persona.js` 的 `setPersona`、`preferences.js` 的 `mergePrefs`，两模块均不回引本车道，无运行时循环）；
  写仅经两模块 caps（10k/15k 超限抛错透出）。
- 未启动任何实例/进程，无 swap 操作（按任务约束）。
- 待 Orchestrator 在验证环境中复跑全量 `tsc` + 冒烟。
