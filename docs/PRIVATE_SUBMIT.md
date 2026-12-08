# PRIVATE_SUBMIT — GitHub 私库提交流程

> 原则：只推 `opencode-nightmare` 子目录；凭证只走环境变量，永不落盘；
> push 前必验 `Visibility:PRIVATE`。

## 1. 前置

```bash
gh auth status            # 确认已登录
export GH_TOKEN="${GH_TOKEN:?use env, never paste}"   # 凭证走环境变量
```

## 2. 新建私库（幂等：已存在则跳过）

```bash
gh repo view <owner>/nightmare-plugin --json visibility -q .visibility 2>/dev/null \
  || gh repo create <owner>/nightmare-plugin --private --description "opencode-nightmare hardened plugin"
```

## 3. 只推子目录（两种方式二选一）

A. `subtree split`（推荐，保留子目录历史）：

```bash
git subtree split --prefix opencode-nightmare -b submit/nightmare
```

B. 临时裸仓 `filter-repo`（重写历史，谨慎）：

```bash
# git filter-repo --subdirectory-filter opencode-nightmare
```

推送：

```bash
git push "https://x-access-token:${GH_TOKEN}@github.com/<owner>/nightmare-plugin.git" submit/nightmare:main
```

## 4. push 前必做：私库校验（非 PRIVATE 直接中止）

```bash
vis=$(gh repo view <owner>/nightmare-plugin --json visibility -q .visibility)
echo "Visibility=$vis"
[ "$vis" = PRIVATE ] || { echo "FATAL: not private, abort push"; exit 1; }
```

## 5. 禁止事项

- 禁止 `git add -A` / 全仓 push（只推 `opencode-nightmare` 子目录分支）。
- 禁止把 `GH_TOKEN` 写进脚本/文档/日志；`LOG_CHECKLIST` 第 1 项必须 PASS。
- 公库 remote 一律拒绝：`git remote -v` 出现非私库地址即停。
