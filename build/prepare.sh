#!/usr/bin/env bash
# 把三个上游源码目录切到补丁对应的基线提交，并应用 patches/ 下的补丁。
# 上游目录需先自行克隆: herdr-cli（Herdr TUI）、herdr-app、herdr-core。
set -eu

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

prepare() {
  local name=$1 dir=$2 base=$3 patch=$4
  if [ ! -d "$dir/.git" ]; then
    echo "缺少 $name 源码目录: $dir" >&2
    exit 1
  fi
  if [ -n "$(git -C "$dir" status --porcelain)" ]; then
    echo "$dir 有未提交改动，先处理干净" >&2
    exit 1
  fi
  git -C "$dir" rev-parse --verify --quiet "$base^{commit}" >/dev/null || {
    echo "$dir 缺少提交 $base，先 git fetch" >&2
    exit 1
  }
  if [ -f "$dir/.gitmodules" ]; then
    git -C "$dir" submodule update --init --depth 1
    if git -C "$dir" submodule status | grep -q '^-'; then
      echo "$dir 的子模块未就绪" >&2
      exit 1
    fi
  fi
  git -C "$dir" checkout --quiet --detach "$base"
  git -C "$dir" apply --check "$repo_root/patches/$patch"
  git -C "$dir" apply "$repo_root/patches/$patch"
  echo "$name: $base + $patch"
}

prepare "Herdr TUI" "${UPSTREAM_TUI:-$repo_root/herdr-cli}" \
  2ecf19a92fc3a7fff75b6ce3655ef04f4625ec01 herdr-0.9.5.patch
prepare "Herdr App" "${UPSTREAM_APP:-$repo_root/herdr-app}" \
  9a9ae13d998e6ed74c76e8eb13bdeb2e1420f50c herdr-app-0.1.18.patch
prepare "Herdr Core" "${UPSTREAM_CORE:-$repo_root/herdr-core}" \
  6e2984629fcd600b0165f69b2e5b0bda5985ec1c herdr-core-0.1.22.patch
