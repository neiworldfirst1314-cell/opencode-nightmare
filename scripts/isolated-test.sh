#!/usr/bin/env bash
# isolated-test.sh — 隔离验证规范（dry-run 说明脚本，不执行重测试）
#
# 用户决策：扩 1.5G swap + 本机另起独立 OpenCode 实例。
# 当前约束（root 未就绪）：不跑隔离实例、不扩 swap、不起 opencode 进程、
# 不在本机跑插件重测试、不 npm 大安装。本脚本默认只做 dry-run 打印，
# 真正执行需要 --live 且逐项人工确认；无 root 时自动降级说明。
#
# 用法：
#   bash scripts/isolated-test.sh --dry-run   # 默认， ancestry 只打印将要做的事
#   bash scripts/isolated-test.sh --live       # 需 root + 人工确认（当前阶段禁止）
#   bash scripts/isolated-test.sh --help
#
# 产物目录：/tmp/opencode/nightmare-logs/（收集版本信息、冒烟输出、脱敏检查结果）

set -u
MODE="dry-run"
LOGDIR="/tmp/opencode/nightmare-logs"
EMPTY_DATA="/tmp/opencode/isolated-data"      # 隔离实例数据目录（空）
EMPTY_REPO="/tmp/opencode/isolated-repo"      # 隔离实例挂载仓（空）
PLUGIN_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"  # 本仓只读挂载

usage() {
  sed -n '1,20p' "$0"
}

log() { printf '[isolated-test] %s\n' "$*"; }
run() {
  if [[ "$MODE" == "dry-run" ]]; then
    printf '  DRY-RUN$ %s\n' "$*"
  else
    log "EXEC: $*"
    eval "$*"
  fi
}

[[ "${1:-}" == "--help" || "${1:-}" == "-h" ]] && { usage; exit 0; }
[[ "${1:-}" == "--live" ]] && MODE="live"
[[ "${1:-}" == "--dry-run" || $# -eq 0 ]] && MODE="dry-run"

if [[ "$MODE" == "live" ]]; then
  if [[ "$(id -u)" -ne 0 ]]; then
    log "FATAL: --live 需要 root（swap swapon 起实例），当前无 root，已中止。改用 --dry-run。"
    exit 2
  fi
  read -r -p "确认在本机起隔离实例并可能扩 swap？输入 YES 继续: " ans
  [[ "$ans" == "YES" ]] || { log "已取消。"; exit 1; }
fi

log "mode=$MODE plugin_src=$PLUGIN_SRC logdir=$LOGDIR"

# ---- Step 0: 前置检查（dry-run 只打印命令） ----
log "== Step 0 前置检查 =="
run "free -h"
run "df -h / /tmp | head -5"
run "docker --version; opencode --version"
run "node --version; npm --version"
run "ls -la \"$PLUGIN_SRC/src/index.ts\""

# ---- Step 1: swap 扩容 1.5G（需 sudo/root；失败则降级限内存 docker） ----
log "== Step 1 swap 扩容 1.5G（仅 --live 执行） =="
run "SWAPF=/swapfile-nightmare; fallocate -l 1.5G \"\$SWAPF\" || dd if=/dev/zero of=\"\$SWAPF\" bs=1M count=1536; chmod 600 \"\$SWAPF\"; mkswap \"\$SWAPF\"; swapon \"\$SWAPF\"; swapon --show; free -h"
log "降级路径：swapon 失败 → 不再扩 swap，隔离实例改用限内存启动：docker run --memory=2g --memory-swap=2g …（见 Step 2 备注）"

# ---- Step 2: 起隔离实例（空数据目录 + 空挂载仓 + 只读插件挂载） ----
log "== Step 2 隔离实例（仅 --live 执行） =="
run "mkdir -p \"$LOGDIR\" \"$EMPTY_DATA\" \"$EMPTY_REPO\""
run "docker run -d --name opencode-isolated --memory=2g --memory-swap=2g -v \"$EMPTY_DATA:/data\" -v \"$EMPTY_REPO:/repo:rw\" -v \"$PLUGIN_SRC:/plugin:ro\" -e OPENCODE_DATA_DIR=/data opencode-isolated:latest serve --data-dir /data 2>&1 | tee \"$LOGDIR/isolated-up.log\""
log "备注：插件以只读挂载 /plugin:ro；挂载仓为空仓，与日常开发仓隔离；host 数据目录为空目录，不复用 ~/.local/share/opencode。"

# ---- Step 3: 只读冒烟（status/diff/log/file_list/file_read/preview，禁 commit） ----
log "== Step 3 只读冒烟（仅 --live 执行；commit 工具必须不可见/被拒） =="
run "opencode --data-dir \"$EMPTY_DATA\" run --repo \"$EMPTY_REPO\" 'nightmare_git_status' 2>&1 | tee \"$LOGDIR/smoke-status.log\""
run "opencode --data-dir \"$EMPTY_DATA\" run --repo \"$EMPTY_REPO\" 'nightmare_file_list' 2>&1 | tee \"$LOGDIR/smoke-list.log\""
run "opencode --data-dir \"$EMPTY_DATA\" run --repo \"$EMPTY_REPO\" 'nightmare_commit_preview' 2>&1 | tee \"$LOGDIR/smoke-preview.log\""
run "opencode --data-dir \"$EMPTY_DATA\" run --repo \"$EMPTY_REPO\" 'nightmare_commit {\"message\":\"should-fail\"}' 2>&1 | tee \"$LOGDIR/smoke-commit-refused.log\"; echo '期望：commit 被拒或工具不存在'"

# ---- Step 4: 收集 log 到 /tmp/opencode/nightmare-logs/ ----
log "== Step 4 收集日志 =="
run "mkdir -p \"$LOGDIR\"; docker logs opencode-isolated 2>&1 | head -200 > \"$LOGDIR/isolated.log\"; cp -r \"$EMPTY_DATA/logs\" \"$LOGDIR/host-logs\" 2>/dev/null || true; ls -la \"$LOGDIR\""

# ---- Step 5: 脱敏检查（grep 找 token/secret/cookie；命中即失败） ----
log "== Step 5 脱敏检查 =="
run "grep -rEin 'sk-[A-Za-z0-9\\-_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[bpas]-|BEGIN [A-Z ]*PRIVATE KEY|token\\s*[:=]|secret\\s*[:=]|cookie\\s*[:=]' \"$LOGDIR\" && echo 'DESENSITIZE: FAIL（命中）' || echo 'DESENSITIZE: PASS（无命中）'"

log "完成（mode=$MODE）。dry-run 下未执行任何实例启动/swap 操作/重测试。如需真实执行，等 root 就绪后由 Orchestrator 批准再 --live。"
