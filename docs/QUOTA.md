# QUOTA — 只读余额/配额查询（quota provider cache）

范围：`src/quota.ts`（纯函数 + 工具工厂）、`scripts/quota-regression.test.mjs`、本文。
只读模块：不 import provider HTTP 适配器、不发网络请求、不写缓存。已接线：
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

## 3. 路径与覆盖（Windows 安全）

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

## 4. 工具参数（`createQuotaTool(deps?)`）

| 参数 | 类型 | 说明 |
|---|---|---|
| `provider` | string | 可选；对 `providerId` 做大小写不敏感的子串过滤 |
| `json` | boolean | `true` 返回稳定 JSON `{ stateDir, providers: [...] }`；默认返回文本 |

`execute` 永不抛错：目录缺失、文件不可读、JSON 损坏等都以文本说明原因。
`deps` 仅供测试注入 `stateDir/env/platform/now`，生产直接调用即可。

## 5. 验证

```bash
npm run -s typecheck
node scripts/quota-regression.test.mjs
```

测试覆盖：路径优先级、最新 timestamp 胜出、坏文件忽略、provider 过滤、
percent/budget/balance 排序与格式、stale 真实年龄、空/缺失目录诚实提示、
`json:true` 形状、缺失字段不补零、真实 v5 quantity/percent schema、脱敏。
