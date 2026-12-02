#!/usr/bin/env bash
# 安装 Herdr 镜像工具: 替换三个二进制、注册 TUI 插件、更新 App 模块。
# 用法:
#   ./install.sh                       # 使用 .build/target 下的构建结果
#   ./install.sh --binaries DIR        # 使用 DIR 下的 herdr、herdr-core、herdr-app
# 安装完成后按输出的步骤重启。
set -eu

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
binaries=''

while [ $# -gt 0 ]; do
  case "$1" in
    --binaries) binaries=${2:?--binaries 需要目录}; shift 2 ;;
    -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

if [ -n "$binaries" ]; then
  tui=$binaries/herdr
  core=$binaries/herdr-core
  app=$binaries/herdr-app
else
  build_root=${BUILD_ROOT:-"$repo_root/.build"}
  tui=$build_root/target/tui/release/herdr
  core=$build_root/target/core/release/herdr-core
  app=$build_root/target/app/release/herdr-app
fi

for file in "$tui" "$core" "$app"; do
  [ -x "$file" ] || { echo "缺少可执行文件: $file" >&2; exit 1; }
done

bin_dir=${HERDR_BIN_DIR:-"$HOME/.local/bin"}
app_target=$HOME/.local/share/herdr-app/herdr-app
if [ -L "$bin_dir/herdr-app" ]; then
  app_target=$(readlink -f "$bin_dir/herdr-app")
fi
mod_dir=${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app/mods/herdr-tui
share_dir=${XDG_DATA_HOME:-$HOME/.local/share}/herdr-tools
backup_dir=${XDG_DATA_HOME:-"$HOME/.local/share"}/herdr-tools/backups/$(date +%Y%m%d-%H%M%S)

install_binary() {
  local source=$1 target=$2
  mkdir -p "$(dirname "$target")"
  if [ -f "$target" ]; then
    mkdir -p "$backup_dir"
    cp -p "$target" "$backup_dir/$(basename "$target")"
  fi
  install -m 0755 "$source" "$target.new"
  mv -f "$target.new" "$target"
  echo "已安装 $target"
}

install_binary "$tui" "$bin_dir/herdr"
install_binary "$core" "$bin_dir/herdr-core"
install_binary "$app" "$app_target"
ln -sfn herdr-core "$bin_dir/hc"

core_config=${XDG_CONFIG_HOME:-"$HOME/.config"}/herdr-core
mkdir -p "$core_config"
printf '%s/herdr\n' "$(cd "$bin_dir" && pwd)" >"$core_config/bridge-tui.new"
mv -f "$core_config/bridge-tui.new" "$core_config/bridge-tui"

mkdir -p "$mod_dir"
install -m 0644 "$repo_root/plugin/app/herdr-tui/main.js" "$mod_dir/main.js"
install -m 0644 "$repo_root/plugin/app/herdr-tui/mod.json" "$mod_dir/mod.json"
ln -sfn "$repo_root/plugin" "$share_dir/herdrlink"
echo "已更新 $mod_dir，App 模块通过 $share_dir/herdrlink 调用仓库插件"

linked=$(herdr plugin list 2>/dev/null | sed -n 's/^.*local\.herdrlink.*\[local:\(.*\)\].*$/\1/p')
if [ "$linked" = "$repo_root/plugin" ]; then
  echo "插件已链接到 $repo_root/plugin"
else
  if [ -n "$linked" ]; then
    herdr plugin unlink local.herdrlink
  fi
  herdr plugin link "$repo_root/plugin" --enabled
fi

cat <<EOF

安装完成，备份位于 $backup_dir

重启使新版本生效:
  herdr server live-handoff --import-exe "$bin_dir/herdr" --expected-protocol 22 --expected-version 0.9.5
  herdr-app do app.quit; herdr-app >/dev/null 2>&1 &
  hc server restart
EOF
