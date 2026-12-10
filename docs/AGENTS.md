# AGENTS 车道说明（Assesser 验收 / Testflight 测试 / Pipeline 自动管线）

范围：`src/agents/assesser.ts`、`src/agents/testflight.ts`、`src/agents/pipeline.ts`、
`agents/assesser.md`、`agents/testflight.md`、本文档。
禁区：**不得修改 `src/index.ts` 及其他车道 `src` 文件**（`usage/budget/repoOps/omo/sidebar` 只读对接）；
接线由 Orchestrator 合入 `src/index.ts`（片段见 §6）。

设计约束（与全插件一致）：4G 低内存、无常驻（无定时器/watcher/全局缓存）、
零运行时依赖（仅 Node 内置 + `import type`）；内存 guard：findings ≤ 50、
fail ≤ 50、log ≤ 8KiB、config 快照 ≤ 64KiB、todo 快照 ≤ 200 条。

## 1. 文件清单

| 文件 | 职责 |
|---|---|
| `src/agents/assesser.ts` | 验收判定纯函数 + `nightmare_assess` 工具工厂（`createAssesserTool`） |
| `src/agents/testflight.ts` | 五套件测试执行（`execFile` 数组参数）+ 机读报告 + `nightmare_testflight` 工具工厂（`browser` 为 Playwright 可选套件，需显式点名 + 配置启用，绝不自动跑） |
| `src/agents/pipeline.ts` | fork/回滚快照、任务分类、designer 大纲、自主调度、管线状态机 |
| `agents/assessor.md` | opencode 原生 agent 文件（文件名即 agent 名；`tools` 为对象映射 `{tool: true}`；省略 `model` 即继承会话模型） |
| `agents/testflight.md` | opencode 原生 agent 文件（同上） |

对接面（只读，不改）：`getBudgetState/getUsageStats`（`usage.ts`）、
`NightmareConfig/disabledTools` 门控（`index.ts`）、`sanitizeForLog` 规则（`repoOps.ts`）。

## 2. Assesser 状态机

触发：`shouldTriggerAssess(pendingTodos)` —— pending == 0 即触发。

```
todolist 清空
   │
   ▼
findings.length > 0 ? ──是──┬── 预算充足(verdict==ok)
   │                         │     ├── 已用轮次 < maxFixRounds → pass:false + fix{findings, instruction, maxRounds}
   │                         │     └── 已用轮次 ≥ maxFixRounds → pass:false，无fix（已达上限，如实停止）
   │                         └── 预算不足 → pass:false，无fix（如实上报停止）
   │
   否
   │
   ▼
refineAfterAccept开 && 预算充足 ? ──是──→ pass:true + refined:true（一次polish）
   │
   否
   ▼
pass:true + refined:false（直接通过）
```

机读结论：`{ pass, findings, fixed, refined, fix?, note }`。
`refineAfterAccept` 默认 `false`；解析：显式参数 > `NIGHTMARE_REFINE_AFTER_ACCEPT=1` > 默认。
`maxFixRounds` 默认 `2`（范围 `0..10`，`0` = 有缺陷也不返工）；解析：显式参数 >
`NIGHTMARE_MAX_FIX_ROUNDS` > 默认，越界由 `clampFixRounds` 收敛。用户可通过
`/nightmare-settings` 或 TUI 侧栏 `rework` 行按会话/全局改；全局写入落到
`nightmare.config.json` 的 `maxFixRounds`。
预算充足定义：`getBudgetState(...).verdict === "ok"`（`warn/stop` 均视为不足）。

## 3. Testflight 套件

| suite | 命令（execFile 数组参数） | pass 条件 |
|---|---|---|
| `typecheck` | `npm run typecheck --if-present` | exit 0 |
| `smoke` | `npm test --if-present` | exit 0 |
| `smoke-dryrun` | `npm run <script> -- --dry-run`（脚本名白名单） | exit 0 |
| `security-grep` | `git grep -n -E -i <secret-pattern> -- .` | 无命中（exit 1） |
| `browser`（可选，需显式 `suite=browser` + `testflight.browser.enabled=true`，绝不自动跑） | 先 `npx --no-install playwright --version` 探测，再 `npx -y playwright test [testDir/files]` | exit 0；未启用/无用例/playwright 缺失/浏览器缺失 → `pass:false + skipped:true + reason`（不报错、不装包） |

机读报告：`{ suite, pass, fail, log }`（`browser` 跳过时另带 `skipped/reason`，`fail=[]`；`log` 先脱敏后截断 8KiB）。
只读 + 执行测试命令，不写业务代码；harness 不可用记 `harness-error` fail（`browser` 缺 harness 改记 `skipped`）。
`browser` 目标：用户 `testDir` > 配置 `testflight.browser.testDir` > 自动沿用仓库既有用例（`tests/browser → tests/e2e → e2e → tests → playwright` 首个存在者，无则 skipped）；`files` 选择性执行只跑 preselect 白名单（`testflight.browser.files` 非空时调用方 `files` 必须为其子集，路径禁 `..`、限 `*.(spec|test).(ts|js|mjs|tsx|jsx)`）。

## 4. Pipeline 状态机

每次任务自动含 designer 大纲（`buildOutline` 五节：需求理解/方案/变更清单/测试计划/验收标准）
+ Assesser 验收。

```
outline → work → testflight → assess ─┬─ pass && refined → polish → done
                                      ├─ pass && !refined → done（直接通过）
                                      ├─ !pass && fix && 预算足 && 轮次未尽 → fix(激活fixer) → work…
                                      └─ !pass && (预算不足/超轮) → stopped（如实上报）
终态：done / stopped（nextStage 对终态返回自身）
```

工作前 fork：`forkSession(sessionID, usage, todos, configJson)` 快照到内存对象；
回滚：`restoreFork(fork)` 恢复 todo/配置，usage 计数只增不减（delta 作废声明，不回调）。

自主调度 `planSchedule(kind, budgetSufficient, config)`：

| 条件 | 模式 | 运行位 |
|---|---|---|
| 预算不足（任何任务） | serial | 首位 running，其余 queued（一次跑一位） |
| `simple` + 预算足 | serial | designer → worker → assesser（无并行收益） |
| `standard` + 预算足 | parallel | designer + worker + testflight 同跑，assesser/fixer 排队 |
| `heavy` + 预算足 | parallel | designer + 2×worker + testflight 同跑，assesser/fixer 排队 |

硬上限：运行位总数 ≤ `maxAgents` ≤ `MAX_AGENTS=5`，超限一律进 `queued`（按序释放）。
`fixer` 为按需 reserve：恒排队，仅 `decideAfterAssess` 返回 `fix` 时激活。

## 5. 配置

| 项 | 默认 | 说明 |
|---|---|---|
| `refineAfterAccept` | `false` | 验收通过后做一次 polish；assesser 与 pipeline 共用语义 |
| `testflight.browser.enabled` | `false`（缺省禁用） | `true` 才允许显式 `suite=browser` 执行 Playwright；其他值一律 skipped，绝不自动跑 |
| `testflight.browser.testDir` | 自动探测（见 §3） | browser 缺省测试目录；调用方 `testDir` 优先 |
| `testflight.browser.files` | `[]`（不限） | browser preselect 白名单：非空时只跑其中用例文件 |
| `maxAgents` | `5` | 本管线并发上限，钳制永不大于硬上限 5 |

`resolvePipelineConfig` / `resolveAssesserConfig` 做钳制与 env 回退；
Orchestrator 未来合入 `NightmareConfig` 时以本车道默认对齐。

## 6. 接线片段（Orchestrator 合入 `src/index.ts`，本车道不代劳）

```ts
import { createAssesserTool, resolveAssesserConfig } from "./agents/assesser.js";
import { createTestflightTool } from "./agents/testflight.js";
import { shouldTriggerAssess, assess } from "./agents/assesser.js";
import { getBudgetState } from "./usage.js";

// 1) NightmarePlugin tools 表中追加（门控复用既有 disabledTools/budget）：
const assesserCfg = resolveAssesserConfig(); // 或从 NightmareConfig 透传 refineAfterAccept
tools.nightmare_assess = createAssesserTool(
  (sid) => getBudgetState(cfg.budget, sid),
  assesserCfg,
);
tools.nightmare_testflight = createTestflightTool(
  (ctxDir) => (host as { directory?: string })?.directory ?? ctxDir ?? process.cwd(),
);

// 2) todolist 清空事件 → 触发验收（伪代码，按宿主实际 todo 事件名调整）：
// if (event.type === "todo.updated") {
//   const pending = Number((event.properties as any)?.pending ?? 0);
//   if (shouldTriggerAssess(pending)) {
//     const sid = strArg((event.properties as any)?.sessionID, "default");
//     const verdict = assess({ findings: [], config: assesserCfg,
//       budgetSufficient: getBudgetState(cfg.budget, sid).verdict === "ok" });
//     // verdict.fix → 派发 fixer；verdict.refined → 一次 polish；否则 done/stopped（见 decideAfterAssess）。
//   }
// }
```

工具键名：`nightmare_assess`（判定）、`nightmare_testflight`（测试执行）。
`agents/*.md` 的 `tools:` 白名单与此处注册键名保持一致；写工具一律不得加入两 agent 白名单（对象映射 `{tool: true}` 形式）。注：omo 3.0.5 AgentOverrideConfigSchema 严格模式下无 `tools`/`name` 字段，`model: inherit` 非法（已删除），详见各 agent 文件尾部“模型与 schema 说明”。

## 7. 本车道验证

- `tsc --noEmit -p /path/to/opencode-nightmare/tsconfig.json`：**未执行**——本环境无 TypeScript 编译器（`node_modules` 为空、无全局 tsc），且安装会改动车道外的 `package.json`/`package-lock.json`，故不擅自安装，待 Orchestrator 在验证环境中补跑。
- 已做轻量自检：三模块仅 `import type` 跨模块（运行依赖仅 `node:child_process`），导入目标（`usage.js` 的 `BudgetState`/`UsageStats`、同目录类型）均存在，无运行时循环。
- 未启动任何实例/进程，无 swap 操作（按任务约束）。
- 待 Orchestrator 在具备 root/swap 的验证环境中复跑全量 `tsc` + 冒烟。

## 8. 安装/注册

跨平台入口（Windows 无需 bash）：`node scripts/install.mjs`（`--global` 默认 / `--project` / `--no-register` / `--dry-run` / `--force` / `--help`，零依赖，Node >= 18），或 PowerShell 薄包装 `powershell -ExecutionPolicy Bypass -File scripts\install.ps1`。
安装器会把 `commands/*.md` 与 `agents/assesser.md`、`agents/testflight.md` 链接到宿主目录（全局 `${XDG_CONFIG_HOME:-~/.config}/opencode`，项目 `<cwd>/.opencode`；Windows 无符号链接权限时复制并打印 `copied (no symlink privilege)`；重跑幂等），并默认把本仓 `src/` 以 `file://` 注册进 `opencode.json` 的 `plugins` 数组：先备份 `opencode.json.bak.<timestamp>`，保留已有插件与注释，重复运行不重复添加。`--no-register` 只装文件；`--project` 写项目根 `opencode.json`。`bash scripts/install-commands.sh` 是仅链接文件的旧入口，不注册插件。Windows 路径核对与未验证项见 `docs/WINDOWS.md`。
该步骤只注册 subagent 角色，不改变管线并发：`src/agents/pipeline.ts` 已由 `clampAgents` 钳制 `maxAgents <= MAX_AGENTS=5`。
用户可设的是**同时运行**上限 `subagentConcurrency`（1..5，默认 5，settings/TUI 可改），不是总量：槽位释放后可继续开，任务内总子代理数不封顶。

### OMO 兼容

- 默认 `disabledTools: ["question"]`：无人值守时 question 会等待人工输入，默认拦截；需要在 OMO 交互流程里放行时，在设置/TUI 里清空即可（不再是代码写死）。
- 安装器默认只替换自己的软链/同内容副本；检测到用户或 OMO 拥有的同名 agent 文件时跳过，需 `--force` 才覆盖。
- 子代理并发与 OMO 不叠加：注入文案声明“host/OMO 若限制更低，以更低者为准”。
