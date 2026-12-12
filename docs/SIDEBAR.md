# SIDEBAR — 自定义只读视图工具（非 omo 右侧栏原生渲染）

> 车道边界：本文件 + `src/omo.ts` + `src/sidebar/*` + `omo.sidebar.json`。
> 不修改 `src/index.ts` / `src/usage.ts` / `src/repoOps.ts`。接线由 Orchestrator 统一合入。
>
> **诚实声明**：`nightmare_sidebar` 是一个**自定义只读工具**，调用后返回
> JSON 视图（settings/todo/tokens/compacts 四段，见 `omo.sidebar.json`）。
> 它**不是** omo 右侧栏原生渲染，不挂载 omo TUI 侧栏、不推送、不常驻。
> “侧栏”一词在本插件中仅指该 JSON 视图的数据形状。
>
> 注意区分：**终端里真正渲染的右侧栏**是 `src/tui.tsx`（`slot({append:"sidebar.content"})`），
> 那里的 `QUOTA / BALANCE` 段读 `quota.get {json:true}` 并用 `src/quota-rows.ts` 的纯函数
> 生成行；与本文件的 JSON 视图是两条独立路径，共用同一份 quota 数据但形状不同。
> 详见 `docs/QUOTA.md` §7。

## 1. 四块内容

| # | id | 内容 | 数据来源 |
|---|---|---|---|
| 1 | `settings` | budget / context / disabledTools / autoCommit，只读脱敏展示 | `NightmareConfig`（已加载的 `cfg`） |
| 2 | `todo` | 空列表 + “后续功能”文案，不写任何逻辑 | 无（常量占位） |
| 3 | `tokens` | 已用 token 数（含子代理子会话），只留数据槽 | usage 接口 `checkBudget(cfg, sid).used` |
| 4 | `compacts` | 压缩次数，只留数据槽 | usage/宿主压缩计数（`readCompacts` 注入） |

约束：**无常驻、无定时器、零运行时依赖**（仅 `import type` + 纯函数）。
侧栏不调用 `recordUsage`，不自己累加、不估算 token。

> `tokens` 槽的数值来自 `checkSoft(...).used`，而 `getAuthoritativeUsage` 已叠加
> 子代理子会话的消耗（见 `docs/USAGE.md` §3.2），所以这里的数字是
> “本会话 + 所有委派子会话”的真实总量，不是父会话单独的值。

## 2. 隐私红线

- 不得展示：凭证/密钥/环境变量值、完整文件路径、会话正文（transcript）。
- `sessionRef` 仅显示末 4 位（`maskSessionRef`），完整 `sessionID` 不进 view。
- 路径参数一律不接受：`buildSidebarView` 签名只有 `(cfg, slots)`。
- 只读：`nightmare_sidebar` 的 `execute` 仅返回 view JSON，无 fs/child_process/网络调用。

## 3. 文件一览

- `src/sidebar/types.ts` — `SidebarView` / `SidebarSection` / `SidebarRow` / `SidebarUsageSlots` 纯类型。
- `src/sidebar/panel.ts` — `buildSidebarView(cfg, slots)` 纯函数 + `maskSessionRef`。
- `src/omo.ts` — `OMO_SIDEBAR_ID` / `getSidebarView` / `createSidebarTool`（只读工具工厂）。
- `omo.sidebar.json` — 示例渲染结果（对照 `SidebarView` 形状）。

## 4. 集成接线（由 Orchestrator 合入 `src/index.ts`，本车道不直接改）

```ts
// src/index.ts 接线片段（示意，由 Orchestrator 粘贴合入）：
import { createSidebarTool } from "./omo.js"   // 或 "./omo.ts"（与现有 style 一致）

// compact 计数槽：当前骨架 usage 接口只有 tokens/usd，无压缩计数，
// 先以常零占位，后续压缩特性落地后再把真实计数器接进来。
const compactBySession = new Map<string, number>()
const readCompacts = (sid: string) => compactBySession.get(sid) ?? 0

// 在 tools 表中追加（与 nightmare_session_read 并列，只读工具区）：
tools["nightmare_sidebar"] = createSidebarTool(
  cfg,
  (sid) => checkBudget(cfg, sid).used,  // tokens 槽：走 usage 接口
  readCompacts,                          // 压缩槽：走外部计数，不自增
)
```

要点：`readUsage` 必须调 `checkBudget`（或等价 usage 读接口）；
`readCompacts` 由外部注入；侧栏内部永不写状态。

## 5. 隔离 OpenCode 实例挂载验证（只写文档，不在本机跑重测试）

```bash
# 1) 起隔离实例（空工程 + 最小 opencode.json，不挂载任何其他插件）：
mkdir /tmp/omo-isolated && cd /tmp/omo-isolated
cat > opencode.json <<'EOF'
{
  "plugins": ["file:///path/to/opencode-nightmare/src"]
}
EOF
cp /path/to/opencode-nightmare/config.example.json ./nightmare.config.json

# 2) 启动后检查：
#    - 工具列表出现 nightmare_sidebar（只读），与 7+1 个 nightmare_* 并存；
#    - 调用 nightmare_sidebar({}) 返回四段 sections，与 omo.sidebar.json 同形（纯 JSON 视图，非 omo 右侧栏原生渲染）；
#    - settings 显示脱敏值（无密钥/无完整路径/无正文），todo 为空+占位文案；
#    - tokens 值 == checkBudget().used，compacts == 注入计数（当前为 0）；
#    - 调用前后 git status 干净（证明无写操作）。

# 3) 清理：关闭实例，删除 /tmp/omo-isolated（不污染本机工程）。
```

## 6. 自测

- `npx -y tsc --noEmit`（本车道文件随全工程一起 typecheck，见 Fixer 回复）。
- 人工核对：`omo.sidebar.json` 可被 `SidebarView` 类型容纳（四段顺序 settings→todo→tokens→compacts）。
