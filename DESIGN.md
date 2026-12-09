# DESIGN — opencode-nightmare (lightweight OpenCode v2 plugin)

## 1. 目标与约束
- 本机 4G RAM：**无常驻服务、无后台定时器、零运行时依赖**（仅 Node 内置 + `import type` peer）。
- 按会话小状态：仅 `Map<sessionID, {tokens,usd}>`，上限 50 会话，LRU 式丢弃最旧。
- 增量统计：`tool.execute.after` 增量累加；未知用量按 `len/4` 估算 token。
- 限定扫描范围：文件列举忽略 `node_modules/.git/dist/build/.next/coverage`，`maxFiles/maxDepth/maxBytes` 三重上限；**不做全量扫描缓存**。

## 2. 结构
```
opencode-nightmare/
  package.json          # peer @opencode-ai/plugin(*,optional)；无 dependencies
  tsconfig.json         # strict + NodeNext，仅 typecheck
  src/index.ts          # 单入口：config/budget/context/gate/只读工具/todo占位/提交策略
  config.example.json   # 配置示例
  DESIGN.md / README.md
```
- 加载：项目 `opencode.json` → `"plugins": ["file:///path/to/opencode-nightmare/src"]`（必须指向含 index.ts 的目录）
  （opencode v2.0.26 现行键为 `plugins`；旧键 `plugin` 已 deprecated 但仍可用）。
  全局生效则加进 `~/.config/opencode/opencode.json` 的 `plugins` 数组
 （当前该数组仅有 omo slim 与 quota，未含 nightmare）；
  **不需要 plugin.json**；不依赖 oh-my-opencode-slim。

## 3. 流程
```
tool.execute.before → denylist? 抛错拒绝（首行，sandbox/full 都执行，full 绕不过）
                    → assertNotKilled（已 kill 直接拒绝一切，含 commit）
                    → hard 超限? 抛错终止任务 / soft 超限? console.warn 参考放行
                    → disabledTools? 拒绝并说明
                    → sandbox 且外部工具? console.warn advisory（full 则静默放行）
                    → contextRatio? force→maybeCompact / warn→提示
tool.execute.after  → recordUsage(sessionID, tokens|estimate, usd) → hard 复查超限则打粘滞标记 + warn
只读工具            → git status/diff/log · file_list/read · session_list/read（限本会话+脱敏） · commit_preview · sidebar（自定义工具返回 JSON 视图：settings/todo/tokens/compacts，非 omo 右侧栏原生渲染；soft 轨 used 只读） · branch_list · repo_read · ci_preview · todo_list
验收/测试            → assess（todolist 清空触发；fix 只记录不自启 agent，上限 2 轮） · testflight（typecheck/smoke/dry-run/security-grep，只读+执行测试）
todo 写工具          → todo_create/add/status/close（fail-closed：done 要 evidence，skipped 要 reason） · todo_fork/rollback（内存快照/回滚，usage 只增不减）
画像工具             → persona_get/set（10k 上限，超限拒绝+精简提示） · prefs_get/append/merge（15k 上限） · profile_distill（collect/pending/clear；after 门自动 collect 可关） · mirror（画像总结 plan/apply，写经 setPersona/mergePrefs 受控回写）
流程台账+时钟        → run（start/accept/compare/resume/report 纯数据台账；todo 清空 run 内走 needs-assess，非 run 沿旧自动验收） · clock_set/get/clear（Date.now 存 deadline，查询现算；覆盖写需 confirm:true，写走全局 before 门；超时只报告不停任务）
写工具               → branch_create / repo_write / ci_apply（一律 confirm:true + 私库 isPrivate 校验 + 审计；凭证只走 env）
提交                → 默认无 commit 工具；autoCommit:true 才注册 nightmare_commit（仅提交已暂存，禁 add -A，拒含密钥暂存），
                      且仍受 before 门（hard kill / disabledTools）约束，工具内不再重复查预算
```

## 4. 配置 schema
```ts
budget:  { soft: { limit, unit: "tokens"|"usd" }, hard: { limit, unit } }  // soft 参考 warn 永不阻断；hard 阻断+粘滞 kill
context: { warnAt: 0..1, forceAt: 0..1 (≥warnAt), action: "ask"|"compact" }
disabledTools: string[]        // 默认 ["question"]，before-hook 抛错拦截
permissions: { mode: "sandbox"|"full" } // 默认 sandbox；full 下普通工具不拦截；denylist 破坏性指令 before 首行强制拒绝、full 绕不过（13 项见 docs/PERMISSIONS.md；env NIGHTMARE_PERMISSIONS_MODE）
autoCommit: boolean             // 默认 false；true 才允许自主提交
refineAfterAccept?: boolean     // 默认 false；验收通过且预算足时做一次 polish
profileAutoCollect: boolean      // 默认 true；after 门自动 recordExcerpt（失败静默跳过），env NIGHTMARE_PROFILE_AUTOCOLLECT=0 可关
repo: { maxFiles, maxBytes, maxDepth }
```
解析顺序：显式参数 > `NIGHTMARE_CONFIG` 文件 > `./nightmare.config.json` > `NIGHTMARE_*` 环境变量 > 默认值。
旧单轨 `{ budget: { unit, limit, onExceeded } }` 仅兼容（非 canonical）：`limit`→soft+hard 同值；`onExceeded:"stop"` 保留 hard 阻断，
其余（warn/confirm/缺失）只走 soft 语义（hard 停放于不可达上限；旧值 `confirm` 等价于 `warn`，只告警永不阻断——宿主无 confirm 交互）。任一来源提供 `soft`/`hard` 对象即按新式解析。

## 5. 决策矩阵
| 场景 | 行为 |
|---|---|
| 会话已被 hard kill | `before` 首行 `assertNotKilled` 抛错，拒绝一切（含 commit） |
| hard 轨超限 | `before` 抛错终止任务 + 打粘滞标记；`after` 累加后复查，超限打标记 + warn（下次 `before` 拒绝） |
| soft 轨超限 | `console.warn` 参考放行，永不阻断 |
| 工具在 `disabledTools` | `before` 抛错 `nightmare: tool "X" is disabled…`，不执行 |
| denylist 破坏性指令（13 项） | `before` 首行抛错 `nightmare: destructive command refused by denylist…`；`sandbox`/`full` 都执行，`full` 绕不过 |
| `sandbox` + 外部非 `nightmare_*` 工具 | `console.warn` advisory 放行（reference only，永不阻断；宿主 sandbox 仍权威） |
| `full` + 普通工具 | 静默放行（沙箱不拦截普通工具；denylist/disabled/budget 照常） |
| context ≥ warnAt | warn 提示收敛范围 |
| context ≥ forceAt + action=compact + 宿主有 `client.session.compact` | 调宿主 compact（成功才计数；失败只记日志，不转人工确认） |
| context ≥ forceAt + action=ask 或宿主无 compact | 降级提示语，不自动动作（提示文本含"请确认"字样仅为建议文案，无宿主 confirm 交互） |
| 写入/提交请求（默认） | 仅 `commit_preview`（status+diffstat），不提交 |
| `autoCommit:true` + 门槛通过 | `nightmare_commit` 允许提交；空 message 拒绝 |

## 6. 内存策略
- 无 `setInterval`、无 watcher、无线全局缓存。
- 唯一状态 `usageBySession` ≤ 50 条目；文件列举流式 walk、命中上限即停；文件读取固定 `Buffer(maxBytes)` 单次读。
- 工具全部按需执行，`execFile("git",…)` 15s 超时 + 4MB 输出上限。

## 7. todo / 验收
- `todoStore: TodoStore { list/add/update }` 为真实现（按调用方 session 逐调用桥接 `defaultTodoStore`，无全局绑定）。
- `setStatus` fail-closed（`done` 要 evidence，`skipped` 要 reason）；清空列表时经 `shouldTriggerAssess→assess→decideAfterAssess` 自动验收，
  fix 结论只记录（上限 2 轮），不自启新 agent。
- `todo_fork/rollback` 接管线 fork：内存快照/恢复 todo+配置，usage 计数只增不减。

## 8. 终端 slash 命令与侧栏说明
- 终端无原生侧栏：`nightmare_sidebar` 是返回 JSON 的工具（settings/todo/tokens/compacts，
  非 omo 右侧栏原生渲染）；桌面 GUI 另有 `gui-experimental` bundle（Solid，本插件不做）。
- slash 命令走 markdown 文件（server 插件 API 无 slash 注册）：`commands/run_nightmare.md`
  即 `/run_nightmare` 定义（与 `docs/RUN_NIGHTMARE.md §4 buildAcceptPrompt` 同语义）；
  安装：`bash scripts/install-commands.sh`（默认全局 `~/.config/opencode/commands/`，
  `--project` 则当前目录 `.opencode/commands/`），幂等可重跑。
