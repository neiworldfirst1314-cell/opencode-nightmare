#!/usr/bin/env bash
# install-commands.sh — 把本仓 commands/*.md 与 agents/{assesser,testflight}.md
# 软链到 opencode 的终端命令目录与原生 agent 目录。
#
# 背景：server 插件 API（@opencode/plugin 2.x 已核对）无 slash 注册、
# 无终端侧栏 API；opencode 终端自定义命令/agent 的标准机制是 markdown 文件。
# 宿主发现规则（官方文档 https://opencode.ai/docs/commands/ 与 /docs/agents/
# 以及 v1 文档均已核对，2026-12）：
#   命令（复数 commands/）：
#     全局 ~/.config/opencode/commands/*.md（或 $XDG_CONFIG_HOME/opencode/commands/）
#     项目 <cwd>/.opencode/commands/*.md
#     （旧版单数 command/ 仍被发现，新文件一律用 commands/。）
#   agent（复数 agents/）：
#     全局 ~/.config/opencode/agents/<name>.md
#     项目 <cwd>/.opencode/agents/<name>.md
#     （文件名即 agent 名；官方文档未给出单数 agent/ 发现规则。）
#
# 安装范围：commands/ 下全部 *.md；agents/ 下仅 assesser.md、testflight.md。
#
# 用法：
#   bash scripts/install-commands.sh              # 默认全局
#   bash scripts/install-commands.sh --global     # 显式全局
#   bash scripts/install-commands.sh --project    # 链到当前目录 .opencode/
#   bash scripts/install-commands.sh --force      # 覆盖非本安装器创建的同名文件
#   bash scripts/install-commands.sh --help
#
# 幂等可重跑：只替换本安装器自己的软链或内容相同的副本；
# 用户/其他插件（如 OMO）拥有的同名文件默认跳过，需 --force。只处理 *.md；
# 源目录缺失即 FATAL；agents 无 *.md 时跳过；不装包、不起实例、
# 不写上述目标目录之外的任何路径。

set -euo pipefail

MODE="global"
FORCE=0
skipped=0

usage() {
  awk '!/^set -euo pipefail$/{print} /^set -euo pipefail$/{exit}' "$0"
}

for arg in "$@"; do
  case "$arg" in
    --project) MODE="project" ;;
    --global) MODE="global" ;;
    --force) FORCE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $arg（可用 --global/--project/--help）" >&2; exit 1 ;;
  esac
done

PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CMD_SRC="$PLUGIN_ROOT/commands"
AGENT_SRC="$PLUGIN_ROOT/agents"

if [[ "$MODE" == "project" ]]; then
  OPENCODE_DIR="$(pwd)/.opencode"
else
  CONFIG_BASE="${XDG_CONFIG_HOME:-$HOME/.config}"
  OPENCODE_DIR="$CONFIG_BASE/opencode"
fi

CMD_DEST="$OPENCODE_DIR/commands"
AGENT_DEST="$OPENCODE_DIR/agents"

for src_dir in "$CMD_SRC" "$AGENT_SRC"; do
  if [[ ! -d "$src_dir" ]]; then
    echo "FATAL: 源目录不存在: $src_dir" >&2
    exit 1
  fi
done

shopt -s nullglob

# Compatibility guard: replace only our own symlink or an identical copy.
# A file owned by the user or another plugin (e.g. an OMO agent with the same
# name) is skipped unless --force is passed.
link_one() {
  local src="$1" dest="$2"
  LAST_LINKED=1
  if [[ -e "$dest" || -L "$dest" ]]; then
    local same=0
    if [[ -L "$dest" ]]; then
      [[ "$(readlink "$dest" 2>/dev/null || true)" == "$src" ]] && same=1
    elif cmp -s "$src" "$dest"; then
      same=1
    fi
    if [[ "$same" -ne 1 && "$FORCE" -ne 1 ]]; then
      echo "skipped (exists, not ours; use --force to replace): $dest" >&2
      skipped=$((skipped + 1))
      LAST_LINKED=0
      return 0
    fi
  fi
  ln -sfn "$src" "$dest"
  echo "linked: $dest -> $src"
}

# ---- commands: 全部 *.md，至少需要一个 --------------------------------------
cmd_files=("$CMD_SRC"/*.md)
if [[ "${#cmd_files[@]}" -eq 0 ]]; then
  echo "FATAL: $CMD_SRC 下无 *.md（commands 目录至少需要一个文件）" >&2
  exit 1
fi

mkdir -p "$CMD_DEST"
cmd_count=0
for src in "${cmd_files[@]}"; do
  base="$(basename "$src")"
  dest="$CMD_DEST/$base"
  link_one "$src" "$dest"
  if [[ "$LAST_LINKED" -eq 1 ]]; then cmd_count=$((cmd_count + 1)); fi
done

# ---- agents: 仅 assesser + testflight（文件名即 agent 名，不改名） ----------
AGENT_NAMES=(assesser testflight)
agent_md=("$AGENT_SRC"/*.md)
agent_count=0

if [[ "${#agent_md[@]}" -eq 0 ]]; then
  echo "WARN: $AGENT_SRC 下无 *.md，跳过 agent 链接" >&2
else
  for name in "${AGENT_NAMES[@]}"; do
    if [[ ! -f "$AGENT_SRC/$name.md" ]]; then
      echo "FATAL: 缺少 agent 源文件: $AGENT_SRC/$name.md" >&2
      exit 1
    fi
  done
  mkdir -p "$AGENT_DEST"
  for name in "${AGENT_NAMES[@]}"; do
    src="$AGENT_SRC/$name.md"
    dest="$AGENT_DEST/$name.md"
    link_one "$src" "$dest"
    if [[ "$LAST_LINKED" -eq 1 ]]; then agent_count=$((agent_count + 1)); fi
  done
fi

shopt -u nullglob

echo "done ($MODE):"
echo "  commands: $cmd_count file(s) -> $CMD_DEST"
echo "  agents:   $agent_count file(s) -> $AGENT_DEST"
if [[ "$skipped" -gt 0 ]]; then
  echo "  skipped:  $skipped file(s) owned by user/another plugin (re-run with --force to replace)" >&2
fi
echo "验证（只读，不启动宿主）：ls -la \"$CMD_DEST\" \"$AGENT_DEST\"；重跑本脚本应输出相同链接（幂等）。"
