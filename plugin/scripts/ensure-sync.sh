#!/usr/bin/env bash
# 服务启动时拉起 Core。窗格聚焦也会检查同步服务是否仍在运行。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="${HERDR_PLUGIN_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/herdr/plugins/local.herdr-bridge}"
if [[ ${1:-} == --startup ]]; then
  mkdir -p "$DIR" || exit 1
  if ! "${HC_BIN_PATH:-hc}" server start >>"$DIR/sync.log" 2>&1; then
    printf '%s\n' 'Herdr 启动钩子无法拉起 Core' >>"$DIR/sync.log"
  fi
fi
pid="$(cat "$DIR/sync.pid" 2>/dev/null)"
case "$pid" in ''|*[!0-9]*) ;; *) kill -0 "$pid" 2>/dev/null && ps -p "$pid" -o command= | grep -qF "$ROOT/bin/sync.js" && exit 0 ;; esac
mkdir -p "$DIR" || exit 0
nohup node "$ROOT/bin/sync.js" >>"$DIR/sync.log" 2>&1 &
