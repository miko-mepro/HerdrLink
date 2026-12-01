#!/usr/bin/env bash
# 构建打补丁后的 Herdr 组件。
# 用法: build.sh <tui|core|app> [cargo 参数...]
# 依赖: cargo 1.96.1、Zig 0.16.0、构建 App 时还需要 LLVM 18 的 clang/libclang。
set -eu

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
build_root=${BUILD_ROOT:-"$repo_root/.build"}
component=${1:?用法: build.sh <tui|core|app> [cargo 参数...]}
shift

case "$component" in
  tui) source_root=${UPSTREAM_TUI:-"$repo_root/herdr-cli"}; package=herdr ;;
  core) source_root=${UPSTREAM_CORE:-"$repo_root/herdr-core"}; package=herdr-core ;;
  app) source_root=${UPSTREAM_APP:-"$repo_root/herdr-app"}; package=herdr-app ;;
  *) echo "未知组件: $component" >&2; exit 2 ;;
esac

export CARGO_HOME=${CARGO_HOME:-"$build_root/toolchain/cargo"}
export RUSTUP_HOME=${RUSTUP_HOME:-"$build_root/toolchain/rustup"}
export ZIG_GLOBAL_CACHE_DIR=${ZIG_GLOBAL_CACHE_DIR:-"$build_root/zig-global-cache"}
export CARGO_NET_GIT_FETCH_WITH_CLI=true
export CARGO_TERM_COLOR=never
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$build_root/target/$component"}
export PATH="$CARGO_HOME/bin:$build_root/bin:$PATH"
export ZIG=${ZIG:-"$build_root/zig-build"}

if [ "$component" = app ]; then
  sysroot=${SYSROOT:-"$build_root/sysroot/usr"}
  export PATH="$sysroot/lib/llvm-18/bin:$PATH"
  export LIBCLANG_PATH="$sysroot/lib/llvm-18/lib"
  export LD_LIBRARY_PATH="$sysroot/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  export LIBRARY_PATH="$sysroot/lib/x86_64-linux-gnu${LIBRARY_PATH:+:$LIBRARY_PATH}"
  export PKG_CONFIG_PATH="$sysroot/lib/x86_64-linux-gnu/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  export PKG_CONFIG_ALLOW_SYSTEM_LIBS=1
fi

cd "$source_root"
if [ "${1:-}" = fetch ]; then
  exec cargo +1.96.1 fetch --locked --target x86_64-unknown-linux-gnu
fi
exec cargo +1.96.1 build --release --locked -p "$package" --jobs "${BUILD_JOBS:-3}" "$@"
