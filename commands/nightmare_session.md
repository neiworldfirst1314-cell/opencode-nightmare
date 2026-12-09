---
description: Toggle the nightmare plugin for THIS session (off restores stock behaviour; denylist stays on)
---

# /nightmare_session — 本会话插件开关

`$ARGUMENTS` 取值：`off`（默认）| `on` | `status`。

用户调用本命令时，**只做一件事**：调用工具
`nightmare_session_control { "op": "disable" | "enable" | "status" }`
（`off` → `disable`，`on` → `enable`，空参或 `status` → `status`），
然后把工具返回值如实转述，不要执行其他任务、不要建 todo、不要跑验收。

## 语义（必须对齐，不得夸大）

- `off` / `disable`：**本会话**暂时关闭插件。
  - 停用：预算门、context 阈值门、`disabledTools` 门、Mirror、画像自动收集、
    自动模式注入、以及除 `nightmare_session_control` 外的全部 `nightmare_*` 工具。
  - 恢复为用户原始配置：本会话不再注入 orchestrator 人设、不再使用 Mirror 专用模型、
    插件建立的 run 台账与待注入提示被丢弃，等同原生 OpenCode 行为。
  - **不写任何配置文件**（全局 `opencode.json`、`nightmare.config.json` 都不改）；
    不改其他会话；不改变已选模型。
  - **破坏性指令 denylist 仍然强制**（递归删除根目录、格式化块设备、写系统目录等），
    这是安全保证，不会随开关关闭。
- `on` / `enable`：恢复本会话的插件行为。不会自动重建 run 台账；
  需要流程时再次 `/run_nightmare`（或新开一个会话，自动模式会建）。
- `status`：只读，返回 `{ disabled, autoRun, run }`。

## 边界

- 开关是**内存态**：进程重启后恢复为开；只影响当前 `sessionID`。
- 若工具返回 `disabled` 与请求不一致，如实说明未生效，不要声称已关闭。
- 关闭后仍可再次调用本命令（`nightmare_session_control` 不被自身开关拦截）。
