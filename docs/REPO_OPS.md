# REPO_OPS 车道说明（仓库分支 / 读写 / CI + 凭证门）

范围：`src/repoOps.ts`、`config/ci-templates/*`、本文档。
禁区：不得修改 `src/index.ts`、`src/usage.ts`、`src/omo.ts`、`src/sidebar/*`。
接线由 Orchestrator 合入 `src/index.ts` 的工具注册表（片段见 `src/repoOps.ts` 尾部注释）。

## 1. 鉴权流程

1. 凭证只从环境变量来：`NIGHTMARE_GIT_TOKEN`（优先）或 `GH_TOKEN`，`getGitTokenFromEnv()` 内存短时读取。
2. 铁律：不硬编码、不落盘、不进日志（`sanitizeForLog` 脱敏）、不拼进命令行参数。
3. git/gh 认证走 env 通道：
   - git：`GIT_CONFIG_COUNT / GIT_CONFIG_KEY_0=http.extraHeader / GIT_CONFIG_VALUE_0=Authorization: Bearer ***`
     经 `execFile("git", argsArray, { env })` 注入，等价于 `-c http.extraHeader` 但避开 argv/ps 可见面；
   - gh：透传 `GH_TOKEN` env，不拼进 argv。或改用 `GIT_ASKPASS`  helper（行为等价，见下）。
4. 命令执行一律 `execFile` 数组参数 + `"--"` 分隔可变 ref/分支名（防 option-injection）。
5. 写前双门：`verifyTargetRepo()`（已绑定仓库根 + `gh repo view --json isPrivate == true`）
   与显式授权 `auth: { confirm: true }` 缺一不可；成功后 `recordAudit()` 记一条无秘密审计行。

`GIT_ASKPASS` 备选（dry-run 规范，不在本车道执行）：

```sh
# 规范说明（勿直接执行）：helper 从 env 读 token 并输出到 stdout，git 经 stdin 取用。
# export GIT_ASKPASS="/path/to/askpass.sh"   # 脚本内容：#!/bin/sh\nexec echo "$NIGHTMARE_GIT_TOKEN"
# git ls-remote origin
```

## 2. 分支

- 白名单 `isValidBranchName`：`^[A-Za-z0-9/_.-]+$`，且禁止子串 `--`、`..`，禁首 `/`、禁尾 `/`、禁 `//`、禁 `.lock` 结尾，长度 ≤ 128。
- 只读：`listBranches(root)` → `git branch -- <list> --all`（数组参数），清洗后最多 200 条。
- 写：`createBranch(root, name, { baseRef?, auth: { confirm: true } })`；`baseRef` 同走白名单；失败信息经脱敏后抛出。

## 3. 文件读写

- 路径门：词法 `resolve(root, rel)` 必须落在 root 内 → `realpath` 解析父目录与文件自身 → 二次校验（防 symlink 越界）。
- 双上限（可配，`RepoOpsLimits`）：`maxReadBytes` / `maxWriteBytes`（默认各 65536，对齐 `repo.maxBytes`），`chunkSize`（默认 64KiB，上限 256KiB）。
- 读 `readFileScoped`：`stat` 确认普通文件 → `fh.read` 分块循环 → `{ bytes, truncated, content }`。
- 写 `writeFileScoped`：`confirm:true` → 写上限 → `verifyTargetRepo`（可 `skipRepoVerify` 仅供单测）→ `mkdir -p` → 分块 `fh.write` → 审计行。

## 4. CI 受限模板

- allowlist：`ALLOWED_CI_TEMPLATES = { "node-ci": "node-ci.yml" }`，不接受任意路径/任意内容。
- 固定落盘路径：`.github/workflows/nightmare-ci.yml`（`CI_TARGET_PATH`），改路径即拒绝。
- 两步走：`previewCiWrite(root, "node-ci", { nodeVersion })` 只读渲染 + 行级 diff 预览（不写盘）
  → `applyCiConfig(root, { template, auth: { confirm: true } })` 经 `writeFileScoped` 落盘 + 审计。
- 受限变量：`nodeVersion ∈ {18, 20, 22}`，默认 20。模板源 `config/ci-templates/node-ci.yml`，
  `src/repoOps.ts` 内嵌同源渲染保证离线 preview 可用。

## 5. 拒绝案例（行为契约）

| # | 输入 | 结果 |
|---|------|------|
| R1 | `createBranch(root, "feat--x", { auth: { confirm: true } })` | 拒绝：分支名含 `--` |
| R2 | `createBranch(root, "../escape", { auth: { confirm: true } })` | 拒绝：非法字符/含 `..` |
| R3 | `writeFileScoped(root, "../../etc/passwd", ...)` | 拒绝：路径越界 |
| R4 | symlink `root/link → /etc` 下写 `link/pwn` | 拒绝：realpath 落在 root 外 |
| R5 | 读/写超 `maxReadBytes`/`maxWriteBytes` | 拒绝或截断标记（读截断 `truncated:true`，写直接拒绝） |
| R6 | 写操作 `auth` 缺失或 `confirm !== true` | 拒绝：缺少显式授权 |
| R7 | 未 `bindRepoRoot` 即写 | 拒绝：未绑定目标仓库根 |
| R8 | `gh repo view` 显示公库/认证失败 | 拒绝：非 private 或校验失败，提示提供私库 URL |
| R9 | `previewCiWrite(root, "evil.yml")` / 落盘路径改写 | 拒绝：模板不在 allowlist / 路径非固定 |
| R10 | `applyCiConfig` 未先 preview、直接 `confirm` 缺失 | 拒绝：缺少显式授权 |

## 6. 接线（Orchestrator 合入）

`src/repoOps.ts` 尾部注释给出 6 个工具定义的粘贴片段，键名：

- `nightmare_branch_list`（只读）
- `nightmare_branch_create`（写）
- `nightmare_repo_read`（只读）
- `nightmare_repo_write`（写）
- `nightmare_ci_preview`（只读）
- `nightmare_ci_apply`（写，固定路径）

门控复用 `src/index.ts` 既有 `disabledTools` / budget，不在本模块另起。

## 7. 本车道验证

- `tsc --noEmit`：依用户更新（swap 需 root，先不跑隔离实例、不扩 swap、不起 opencode 进程；
  本车道只写文件/文档，不执行任何实例启动、swap 操作、重测试），**本次未执行**，待 Orchestrator
  在具备 root/swap 后的验证环境中补跑。dry-run 规范：
  `tsc --noEmit -p /path/to/opencode-nightmare/tsconfig.json`（说明用，未执行）。

## Windows

- 边界判定统一走导出纯函数 `isWithinPath(child, parent, opts?)`：默认
  `caseInsensitive = process.platform === "win32"`、`sep = path.sep`；两侧去尾部多余分隔符
  （保留 lone root `/`、`C:\` 形态），相等或以 `parent + sep` 开头即在内；`sep = "\\"` 时同时把
  `/` 当分隔符（Windows API 两者等价）。
- `joinLexical` 的词法门与 `resolveInRoot` 的两处 realpath 门均改用该 helper；错误文案与
  fail-closed 行为不变。`C:\Repo` 与 `c:\repo\src` 视为内，`C:\Repo2` 视为外。
- 任一侧含 `..` 段一律判外（fail-closed）：调用方必须先 `path.resolve` 成绝对路径再传入。
- 单测：`node scripts/windows-path.test.mjs`（win32 风格字符串在 Linux 也可跑）。
- 未覆盖：8.3 短名、UNC 共享别名、`\\?\` 扩展前缀的等价换算，以及非 ASCII 大小写折叠与
  Windows 不变量表差异；这类路径先 `realpath` 归一，无法归一即按“外”拒绝（宁可误拒）。

