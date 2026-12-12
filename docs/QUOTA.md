# QUOTA — 只读余额/配额查询（quota provider cache）

范围：`src/quota.ts`（缓存解析 + 工具工厂）、`src/quota-live.ts`（provider
`/usage` 探测）、`src/quota-rows.ts`（侧栏行纯函数）、
`scripts/quota-regression.test.mjs`、`scripts/agents-quota-subtree.test.mjs`、本文。
缓存解析只读；live 探测只发 `GET {baseURL}/usage`（无写入；8s 超时；60s 缓存）。已接线：
`src/index.ts` 注册 `nightmare_quota` 工具，TUI 通过 RPC `quota.get` + `/nightmare_quota`
展示同一份报告。

## 1. 数据源

- 读取 `@slkiser/opencode-quota`（v5）落盘的 provider 缓存目录
  `quota-provider-state/*.json`，每个文件含 `providerId`、`timestamp`、
  `result.entries`。
- 同一 `providerId` 可能有多个缓存文件（不同 key/配置）：只取 `timestamp`
  最新的一个有效结果。数字与 ISO 字符串 timestamp 均可安全解析。
- 条目字段按真实 schema 归一化：`name/group/kind/value/percentRemaining/right/
  resetTimeIso/accounting.resultType`；v5 的 `kind:"quantity"` 会把
  `quantity.decimal + unit.code` 显示为 `36.04 CNY`。
- 上限：最多扫描 300 个 `*.json`，单文件最多 512KB；不可读、非法 JSON、
  缺 `providerId` 或 `result.entries` 的文件按数量计数后跳过。
- 安全：不输出 `statusDetails`/`diagnostics`/`sourceId` 等字段，缓存本身不含
  凭据；文本仍会对 `sk-…`、`Bearer …`、`api_key=…` 一类字符串做防御性脱敏。

## 2. 新鲜度（不伪造）

- 始终显示真实年龄：`3m ago` / `2h ago`；超过 6 小时追加 `[stale]`，但不隐藏年龄。
- timestamp 缺失/非法 → `age unknown`，不补 0。
- 目录缺失、为空或全部损坏 → 明确提示 “No quota cache … Run /quota once”，
  绝不显示假 0；字段缺失的条目直接省略，不拼接数值。
- 排序：每个 provider 内 `balance > budget > quota > spend > usage > status`，
  其余按原始顺序；provider 按 `providerId` 排序，输出稳定。

## 3. live provider 探测（`src/quota-live.ts`）

缓存为空时侧栏仍要显示真实余额/配额：nightmare 读取 `opencode.json` 的
`provider.*.options.{baseURL, apiKey}`，对每个目标发
`GET {baseURL}/usage`（DaseinAI 兼容网关的余额/配额端点，实测返回
`remaining` / `balance` / `subscription` / `usage.today`）。

- 只读：`GET`、无写入、无凭据落盘；8s 超时；并发查询，最多 12 个 provider。
- 归一化只取余额/配额子集：`remaining` / `balance` / `unit` / `planName` /
  `isValid` / `subscription.{weekly,monthly}_{limit,usage}_usd` /
  `usage.today.{total_tokens,actual_cost,requests}`。
- 缓存 60s（`<state>/quota-live.json`，0600）；TTL 过期由读取方惰性后台刷新，
  无常驻定时器。首次无缓存时等待一次（≤8s）再返回，避免侧栏空白。
- 失败如实标注：`HTTP 401` / `ECONNREFUSED` / `no balance/quota fields in payload`；
  错误串脱敏（`sk-…`、`Bearer …`、长 token）。**不补零、不猜**。
- 无 `baseURL` 或 `apiKey` 的 provider 直接跳过（本地 ollama、`deepseek: {}` 等）。
- 配置开关 `quotaLive`（默认 true）；关掉后只读缓存、不发网络请求。
- 侧栏优先渲染 live 行（`liveQuotaRows`），缓存行仅作兜底；文本报告在缓存段后追加
  `live provider probe (...)` 段。

## 4. 路径与覆盖（Windows 安全）

`resolveQuotaStateDir(env?, platform?)` 优先级：

1. `NIGHTMARE_QUOTA_STATE_DIR`（测试/手动覆盖）；
2. `XDG_CACHE_HOME/opencode/quota-provider-state`；
3. 平台缓存目录：
   - POSIX：`~/.cache/opencode/quota-provider-state`；
   - Windows：`%LOCALAPPDATA%\opencode\quota-provider-state`，回退
     `%APPDATA%`，再回退 `~/.cache`（即 `%USERPROFILE%\.cache`）。

全程使用 `node:path` 拼接，无 shell 调用、无硬编码分隔符。
注意：quota 插件自身在 Windows 也按 `XDG_CACHE_HOME || ~/.cache` 落盘；
若两者位置不一致，显式设置 `NIGHTMARE_QUOTA_STATE_DIR` 指向插件缓存即可。

## 5. 工具参数（`createQuotaTool(deps?)`）

| 参数 | 类型 | 说明 |
|---|---|---|
| `provider` | string | 可选；对 `providerId` 做大小写不敏感的子串过滤 |
| `json` | boolean | `true` 返回稳定 JSON `{ stateDir, providers: [...] }`；默认返回文本 |

`execute` 永不抛错：目录缺失、文件不可读、JSON 损坏等都以文本说明原因。
`deps` 仅供测试注入 `stateDir/env/platform/now`，生产直接调用即可。

## 6. 验证

```bash
npm run -s typecheck
node scripts/quota-regression.test.mjs
```

测试覆盖：路径优先级、最新 timestamp 胜出、坏文件忽略、provider 过滤、
percent/budget/balance 排序与格式、stale 真实年龄、空/缺失目录诚实提示、
`json:true` 形状、缺失字段不补零、真实 v5 quantity/percent schema、脱敏、
侧栏行（provider 上限、主指标优先级、stale 标记、`+N more` 折叠）。

## 7. TUI 侧边栏（右侧栏 QUOTA 段）

TUI 会在右侧栏渲染一个只读的 `QUOTA / BALANCE` 段，数据与文本报告同源：

```
QUOTA / BALANCE                    cache
alpha                         $42.82 · 5m
beta                    100% left · 7h · stale
gamma                             no values
```

- 取数：TUI 调 `quota.get { json: true }`，server 返回结构化
  `{ ok: true, state: { stateDir, exists, providers } }`（不再让 TUI 解析文本）。
- 行构建：`quotaSidebarRows(summary, { max })` 在 `src/quota-rows.ts`，零依赖纯函数，
  server（`src/quota.ts` re-export）和 TUI bundle 共用同一份实现。
- 每个 provider 一行：主指标取优先级最高的可显示 entry（balance > budget > quota >
  spend > usage > status），并附真实缓存年龄；超过 6h 追加 `stale` 并转为警告色。
- 上限 3 行（compact 模式 2 行），超出折叠为 `+N more providers`。
- 有 live 探测结果时优先渲染 live 行（例：`daseinai  $30.78 · wk 69/100`），
  余额保留两位小数；缓存行仅在 live 无数据时兜底，因此“缓存为空”不再等于“没有余额”。
- 无缓存且无 live → `missing · run /quota`；目录存在但无有效条目 → `empty · run /quota`；
  provider 无任何可显示字段 → `no values`。**任何情况下都不补零**。
- 点击任一行打开完整文本报告对话框（与 `/nightmare_quota` 同一份内容）。
- 刷新时机：挂载时读一次 + `refresh` 行 / 点击 quota 行时强制重读。无常驻、无定时器。

