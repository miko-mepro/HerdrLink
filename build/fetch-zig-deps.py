#!/usr/bin/env python3
"""按构建日志里失败的 Zig 依赖逐条下载并写入全局缓存。

用法: fetch-zig-deps.py <构建日志>...
环境变量:
  ZIG_REAL   zig 可执行文件
  ZIG_ROOT   依赖与全局缓存所在目录（默认当前目录）
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import re
import subprocess
import sys

ROOT = Path(os.environ.get('ZIG_ROOT', '.')).resolve()
ZIG = os.environ.get('ZIG_REAL') or str(ROOT / 'toolchain' / 'zig-x86_64-linux-0.16.0' / 'zig')


def fetch(package):
    url, expected = package
    match = re.fullmatch(r'https://github.com/(.+)/archive/([a-f0-9]+)\.tar\.gz', url)
    if match:
        owner_repo, revision = match.groups()
        url = f'https://codeload.github.com/{owner_repo}/tar.gz/{revision}'
    archive = ROOT / 'zig-deps' / (expected + '.tar.gz')
    archive.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(['curl', '--fail', '--location', '--connect-timeout', '20', '--max-time', '120',
                    '-sS', url, '-o', str(archive)], check=True)
    actual = subprocess.check_output(['zig', 'fetch', '--global-cache-dir', str(ROOT / 'zig-global-cache'),
                                      str(archive)], text=True, cwd=ROOT).strip()
    if actual != expected:
        raise ValueError(f'{url}: expected {expected}, got {actual}')
    print(f'{expected}: cached', flush=True)


packages = {}
for filename in sys.argv[1:]:
    text = Path(filename).read_text()
    for zon, line in re.findall(r'^\s+(/[^\n]+\.zon):(\d+):\d+: error: [^\n]*HTTP', text, re.MULTILINE):
        contents = Path(zon).read_text().splitlines()[int(line) - 1: int(line) + 1]
        url, expected = [re.search(r'"([^"]+)"', entry)[1] for entry in contents]
        packages[expected] = url

if not packages:
    raise ValueError('No Zig dependencies matched in the build logs')
with ThreadPoolExecutor(max_workers=4) as pool:
    list(pool.map(fetch, [(url, expected) for expected, url in packages.items()]))
