#!/usr/bin/env bash
# rollback-opencode-config.sh — restore opencode configs from a backup dir.
# Usage: ./rollback-opencode-config.sh [/tmp/opencode/config-backup-YYYYMMDD]
set -euo pipefail
BK="${1:-/tmp/opencode/config-backup-20261209}"
DST="$HOME/.config/opencode"
echo "backup dir: $BK"
[ -d "$BK" ] || { echo "backup dir missing: $BK"; exit 1; }
for f in opencode.json oh-my-opencode-slim.json opencode.json.bak oh-my-opencode-slim.json.bak; do
  if [ -f "$BK/$f" ]; then
    TS=$(date +%Y%m%d%H%M%S)
    [ -f "$DST/$f" ] && cp -v "$DST/$f" "$DST/$f.pre-rollback-$TS"
    cp -v "$BK/$f" "$DST/$f"
  fi
done
echo "--- validate JSON ---"
for f in "$DST"/opencode.json "$DST"/oh-my-opencode-slim.json; do
  [ -f "$f" ] && python3 -c "import json;json.load(open('$f'));print('OK: $f')"
done
echo "rollback done. restart opencode to take effect."
