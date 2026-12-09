#!/usr/bin/env bash
# install-commands.sh — 把本仓 commands/*.md 软链到 opencode 终端命令目录。
#
# 背景：server 插件 API（@opencode/plugin 2.4.6 已核对）无 slash 注册、
# 无终端侧栏 API；opencode 终端自定义命令的标准机制是 markdown 文件。
# 宿主发现规则（只读核对，不启动重进程）：
#   全局：~/.config/opencode/commands/*.md（或 $XDG_CONFIG_HOME/opencode/commands/）
#   项目：<repo>/.opencode/commands/*.md
# 同名 .md 即注册为同名 /slash 命令。
#
# 用法：
#   bash scripts/install-commands.sh              # 默认全局
#   bash scripts/install-commands.sh --global     # 显式全局
#   bash scripts/install-commands.sh --project    # 链到当前目录 .opencode/commands/
#   bash scripts/install-commands.sh --help
#
# 幂等可重跑：mkdir -p + ln -sfn 覆盖同名旧链；只处理 *.md；不装包、不起实例。

set -euo pipefail

MODE="global"

usage() {
  sed -n '1,25p' "$0"
}

for arg in "$@"; do
  case "$arg" in
    --project) MODE="project" ;;
    --global) MODE="global" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $arg（可用 --global/--project/--help）" >&2; exit 1 ;;
  esac
done

PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$PLUGIN_ROOT/commands"

if [[ ! -d "$SRC_DIR" ]]; then
  echo "FATAL: 命令源目录不存在: $SRC_DIR" >&2
  exit 1
fi

if [[ "$MODE" == "project" ]]; then
  DEST_DIR="$(pwd)/.opencode/commands"
else
  CONFIG_BASE="${XDG_CONFIG_HOME:-$HOME/.config}"
  DEST_DIR="$CONFIG_BASE/opencode/commands"
fi

mkdir -p "$DEST_DIR"

count=0
shopt -s nullglob
for src in "$SRC_DIR"/*.md; do
  base="$(basename "$src")"
  dest="$DEST_DIR/$base"
  ln -sfn "$src" "$dest"
  echo "linked: $dest -> $src"
  count=$((count + 1))
done
shopt -u nullglob

if [[ "$count" -eq 0 ]]; then
  echo "WARN: $SRC_DIR 下无 *.md，未链接任何文件" >&2
  exit 1
fi

echo "done ($MODE): $count file(s) -> $DEST_DIR"
echo "验证（只读，不启动宿主）：ls -la \"$DEST_DIR\"；重跑本脚本应输出相同链接（幂等）。"
