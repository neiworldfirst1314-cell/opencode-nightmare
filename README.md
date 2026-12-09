# opencode-nightmare

轻量 OpenCode v2 插件：会话预算、自判上下文阈值、禁用工具门、只读仓库最小集。零运行时依赖，无常驻服务，适合 4G 小机器。

## 安装

```bash
# 1. 插件本体（本仓库），无需 npm install（零依赖）
# 2. 在项目 opencode.json 的 plugins 数组中注册（opencode v2.0.26 现行键为
#    "plugins"；旧键 "plugin" 已 deprecated 但仍可用）：
{
  "plugins": ["file:///path/to/opencode-nightmare/src"]
}
```

> 需要 opencode ≥ 2.4：插件用 `Plugin.define({ id, setup })` 注册（旧函数式写法在 2.4 不再被加载）。
> `file://` 必须指向含 `index.ts` 的目录（即 `.../opencode-nightmare/src`）；v2.0.26 只在该目录下找
> `server` 或 `index`，不解析包根 `exports`（配包根会报 entrypoint not found），直接配单文件会被警告跳过。

> 不需要 `plugin.json`；不需要 oh-my-opencode-slim。
>
> 注册位置二选一（本机全局配置 `~/.config/opencode/opencode.json` 的
> `plugins` 数组当前仅有 `oh-my-opencode-slim@3.0.5` 与
> `@slkiser/opencode-quota@5.0.3`，**未含 nightmare**——如需全局生效，
> 把上行 `file:///.../opencode-nightmare/src` 加进该数组；如仅本项目生效，
> 加进项目根 `opencode.json` 的 `plugins` 数组即可）。

## 配置

复制示例并改名：

```bash
cp opencode-nightmare/config.example.json ./nightmare.config.json
```

或用环境变量：`NIGHTMARE_CONFIG=/path/to/json`，
`NIGHTMARE_BUDGET_LIMIT=100000`，`NIGHTMARE_BUDGET_UNIT=tokens|usd`，
`NIGHTMARE_DISABLED_TOOLS=question,webfetch`，
`NIGHTMARE_PERMISSIONS_MODE=sandbox|full`（默认 `sandbox`，非法值回落 `sandbox`）。

| 键 | 默认 | 说明 |
|---|---|---|
| `budget.soft/hard.{limit,unit}` | `soft 100000 tokens / hard 200000 tokens` | soft 超限仅 `warn` 参考（永不阻断）；hard 超限抛错终止一切（含 commit）；`hard>=soft` 同单位时自动钳制 |
| `refineAfterAccept` | `false` | 验收无不足且预算充足时做一次 polish，否则直接通过 |
| `context.warnAt/forceAt/action` | `0.7/0.9/ask` | 接近阈值自判提示；达强制值 `action:compact` 且宿主有 `client.session.compact` 才调宿主 compact，缺失/失败时只记日志降级提示（**不转人工确认**，宿主无 confirm 交互） |
| `disabledTools` | `["question"]` | 执行前拦截并说明原因 |
| `permissions.mode` | `sandbox` | 全局权限开关：`sandbox`（默认，外部工具 advisory warn）/`full`（普通工具不拦截）；denylist 破坏性指令（`rm -rf /`、`mkfs`、`dd`、fork 炸弹、包管理器装/更、`/etc /boot /sys /proc` 写、`chmod -R 777 /` 等 13 项，见 `docs/PERMISSIONS.md`）在 `before` 门首行强制拒绝，`full` 也绕不过 |
| `autoCommit` | `false` | 默认不提交；`true` 才注册自主提交工具，且不绕过预算/禁用 |
| `profileAutoCollect` | `true` | 工具结果文本自动记入偏好片段缓冲（`NIGHTMARE_PROFILE_AUTOCOLLECT=0` 可关） |
| `repo.maxFiles/maxBytes/maxDepth` | `200/65536/5` | 扫描范围上限 |

## 使用

- 只读工具（开箱即用）：`nightmare_git_status` / `nightmare_git_diff` / `nightmare_git_log` / `nightmare_file_list` / `nightmare_file_read` / `nightmare_session_list` / `nightmare_session_read` / `nightmare_sidebar`（自定义工具返回 JSON 视图：settings/todo/tokens/compacts 四段，**不是** omo 右侧栏原生渲染） / `nightmare_branch_list` / `nightmare_repo_read` / `nightmare_ci_preview` / `nightmare_todo_list`；验收与测试：`nightmare_assess` / `nightmare_testflight`；todo 写工具：`nightmare_todo_create` / `nightmare_todo_add` / `nightmare_todo_status` / `nightmare_todo_close` / `nightmare_todo_fork` / `nightmare_todo_rollback`；画像工具：`nightmare_persona_get/set` / `nightmare_prefs_get/append/merge` / `nightmare_profile_distill`（collect/pending/clear，超限拒绝+精简提示） / `nightmare_mirror`（画像总结 plan/apply，写经 setPersona/mergePrefs 受控回写）；写工具（需 `confirm:true` 显式授权 + 私库校验）：`nightmare_branch_create` / `nightmare_repo_write` / `nightmare_ci_apply`。
- 流程台账与时钟：`nightmare_run`（start/accept/compare/resume/report，纯数据台账；todo 清空时 run 内走 needs-assess，非 run 沿旧自动验收） / `nightmare_clock_set` / `nightmare_clock_get` / `nightmare_clock_clear`（`Date.now()` 存 deadline，查询时现算；覆盖写须 `confirm:true`；超时只报告，是否停由 budget/assess 门决定；进程重启清零）。
- 提交策略：默认只有 `nightmare_commit_preview`（展示 `status`+`diffstat` 供人批准，不提交）；`autoCommit:true` 才出现 `nightmare_commit`。
- `todoStore`（`list/add/update`，按调用方 session 桥接）为真实现；`setStatus` 清空列表时自动跑验收链（结论只记录，最多 fix 2 轮，不自启新 agent）。
- 旧单轨配置 `{ budget: { unit, limit, onExceeded } }` 仅作兼容（非 canonical）：`limit`→soft+hard 同值；`onExceeded:"stop"` 保留 hard 阻断；其余值（含旧值 `confirm`，等价于 `warn`，只告警永不阻断——宿主无 confirm 交互）只走 soft 语义（hard 停放于不可达上限）。新配置请直接写双轨 `soft`/`hard`。
- 禁用示例：`"disabledTools": ["question"]` 后调用 question 会直接返回 `nightmare: tool "question" is disabled…`。
- 权限示例：`"permissions": { "mode": "full" }` 下普通工具静默放行，但 `rm -rf /` 等 denylist 仍抛错 `nightmare: destructive command refused by denylist…`（`full` 绕不过；完整 13 项见 `docs/PERMISSIONS.md`）。
- 兼容：opencode v2.0.26 + omo 3.0.5 实地核对结论与协作路径见 `docs/COMPAT.md`；`nightmare_sidebar` 为自定义只读 JSON 视图（非 omo 原生右栏渲染）。

## 终端 slash 命令与侧栏说明

- 终端无原生侧栏：`nightmare_sidebar` 是返回 JSON 的工具（settings/todo/tokens/compacts 四段，
  供模型/人读 JSON，不挂载 TUI、不推送、不常驻）；桌面 GUI 另有 `gui-experimental` bundle
  （Solid，本插件不做）。
- 终端 slash 命令标准机制是 markdown 文件（server 插件 API 无 slash 注册，已按
  `@opencode/plugin 2.4.6` 实包核对）：本仓 `commands/run_nightmare.md` 即 `/run_nightmare`
  定义（frontmatter `description` + 正文接收提示，与 `docs/RUN_NIGHTMARE.md §4 buildAcceptPrompt` 同语义）。
  安装（不装包、不起实例，幂等可重跑）：

```bash
bash scripts/install-commands.sh           # 默认全局 → ~/.config/opencode/commands/
bash scripts/install-commands.sh --project # 项目级 → 当前目录 .opencode/commands/
ls -la ~/.config/opencode/commands/        # 只读核对宿主发现（重进程不启动）
```

## 验证

```bash
cd opencode-nightmare && npx -y tsc --noEmit   # 通过即骨架可用
node -e "import('./src/index.ts')"             # 由 opencode 侧 ts-loader 加载（裸 node 不直接跑 ts）
```
实际以宿主加载为准：在 OpenCode 中打开项目，确认 7+1 个 `nightmare_*` 工具可见、超预算/禁用行为符合 DESIGN.md 矩阵。
