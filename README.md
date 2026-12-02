# HerdrLink

把 Herdr TUI 和 Herdr App 的终端对接起来：同一次会话可以在两个前端操作，窗格、标签、名称和 Agent 状态自动同步，两个前端各自保留滚动位置和窗格布局。

| 方向 | 镜像视图 | 手动入口 |
| --- | --- | --- |
| App → TUI | Core 的 `hc attach --keep-source-size` | TUI 动作 `hc: attach a terminal`，或只读的 `hc: watch a terminal` |
| TUI → App | `plugin/bin/tui-view.js` | App 命令面板的「连接 TUI 终端」 |

## 工作方式

一个本地同步服务（`plugin/bin/sync.js`）读取两端布局、维护共享映射并抑制重复创建。App → TUI 使用 Core 的独立视口，TUI → App 使用 `herdr terminal session observe --live`。两个方向都按前台窗格尺寸渲染，并把输入送回源终端。滚动位置由各视图独立维护。

## 功能

- **自动同步**：两端新开的本地终端出现在对端对应标签；关闭、重命名和 Agent 状态同步。映射记录在 `sync-state.json`，服务重启后沿用。
- **终端身份**：App 镜像标签显示源终端的前台程序名（`bash`、`pi` 等），来自 TUI 的 `pane.process_info`；手动命名的标签和 Agent 名称保持不变。
- **右键转发**：镜像界面右键打开 App 菜单，**Send right-clicks to pane** 开启后，右键按下、拖拽、松开转发给源程序；源程序未开启鼠标上报时该选项不生效。Shift + 右键始终打开 App 菜单。
- **独立滚动**：滚轮、Page Up、Page Down 只改变当前镜像的视口位置，源终端保持原位，回到底部即恢复跟随。左键拖选由显示镜像的前端处理。
- **可见窗格尺寸**：切换到 App 或 TUI 后，该前端的每个可见窗格用自己的行列数调整源终端。拖动分隔线会重新测量尺寸，切换键盘焦点时同一标签下的其他可见窗格继续使用各自的尺寸。
- **Agent 状态**：App 的 Agents 列表使用源终端的 Agent 名称与状态，同步服务订阅 TUI 状态事件并经 `agents.sock` 推送，布局查询在独立线程运行。

## 目录结构

```
plugin/          Herdr TUI 插件（同步服务、镜像视图、App 模块源码）
patches/         三个上游补丁
build/           准备源码、构建、Zig 依赖缓存脚本
install.sh       安装到本机
herdr-cli/       上游 Herdr TUI 源码（不入库）
herdr-app/       上游 Herdr App 源码（不入库）
herdr-core/      上游 Herdr Core 源码（不入库）
```

## 依赖与版本

| 组件 | 版本 | 补丁 | 产物 |
| --- | --- | --- | --- |
| Herdr TUI | `0.9.5` | `patches/herdr-0.9.5.patch` | `herdr` |
| Herdr App | `0.1.18` | `patches/herdr-app-0.1.18.patch` | `herdr-app` |
| Herdr Core | `0.1.22` | `patches/herdr-core-0.1.22.patch` | `herdr-core`（含 `hc`） |

构建工具链：

- Rust `1.96.1`，由各上游仓库的 `rust-toolchain.toml` 固定。
- Zig `0.16.0`，用于 TUI 和 Core 的 Ghostty 绑定。
- LLVM 18 的 `clang` 与 `libclang`，仅构建 App 需要。
- Node.js 22 或更高版本，运行插件。

三个组件必须使用同一批补丁构建：镜像视图与 `--keep-source-size`、`terminal.session.observe`、鼠标上报帧在协议上互相对应，只升级其中一个组件会缺少对应能力。

## 构建

### 1. 准备上游源码

在仓库根目录克隆三个上游仓库，`build/prepare.sh` 会切到补丁对应的基线提交并初始化子模块：

```bash
git clone https://github.com/herdrdev/herdr.git herdr-cli
git clone https://github.com/herdrdev/herdr-app.git herdr-app
git clone https://github.com/herdrdev/herdr-core.git herdr-core
```

App 和 Core 的 Ghostty 绑定来自各自的 `vendor/ghostty` 子模块，脚本通过 `git submodule update --init --depth 1` 拉取，需要一次网络访问。

### 2. 应用补丁

```bash
./build/prepare.sh
```

脚本要求工作区干净，逐个切到基线提交（TUI `2ecf19a`、App `9a9ae13`、Core `6e29846`），初始化 `vendor/ghostty` 子模块，`git apply --check` 通过后再应用补丁。

### 3. 构建

```bash
./build/build.sh tui
./build/build.sh core
./build/build.sh app
```

构建脚本使用的环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BUILD_ROOT` | `<仓库>/.build` | 工具链缓存、Zig 缓存和产物根目录 |
| `BUILD_JOBS` | `3` | 并行任务数 |
| `ZIG_REAL` | 无 | Zig 可执行文件，`build/zig-build` 通过它调用 |
| `SYSROOT` | `$BUILD_ROOT/sysroot/usr` | 提供 LLVM 18 与系统库，仅 App 使用 |
| `UPSTREAM_TUI`、`UPSTREAM_APP`、`UPSTREAM_CORE` | 仓库根目录下同名目录 | 上游源码位置 |

Zig 依赖需要联网下载。构建日志出现 `HTTP` 拉取失败时，按日志补齐缓存后重新构建：

```bash
ZIG_ROOT=$BUILD_ROOT ZIG_REAL=/path/to/zig ./build/fetch-zig-deps.py build.log
```

产物位于 `$BUILD_ROOT/target/{tui,core,app}/release/`。

### 4. 输出

| 组件 | 产物 |
| --- | --- |
| TUI | `target/tui/release/herdr` |
| Core | `target/core/release/herdr-core` |
| App | `target/app/release/herdr-app` |

## 安装到本机

```bash
# 已构建
./install.sh

# 使用现成二进制目录，其中包含 herdr、herdr-core、herdr-app
./install.sh --binaries /path/to/bin
```

脚本依次执行：

1. 备份现有二进制到 `~/.local/share/herdr-tools/backups/<时间戳>/`。
2. 安装 `~/.local/bin/herdr`、`~/.local/bin/herdr-core`，并保持 `~/.local/bin/hc` 指向 `herdr-core`。
3. 安装 `~/.local/share/herdr-app/herdr-app`（沿用 `~/.local/bin/herdr-app` 的软链目标）。
4. 复制 App 模块到 `~/.config/herdr-app/mods/herdr-tui/`，把 `~/.local/share/herdr-tools/herdrlink` 指向 `<仓库>/plugin`，并在 `~/.config/herdr-core/bridge-tui` 登记 TUI 的可执行文件路径。
5. 链接 TUI 插件，命令为 `herdr plugin link <仓库>/plugin --enabled`。

完成后重启使新版本生效：

```bash
herdr server live-handoff --import-exe ~/.local/bin/herdr --expected-protocol 22 --expected-version 0.9.5
herdr-app do app.quit; herdr-app >/dev/null 2>&1 &
hc server restart
```

TUI 的热切换保留现有窗格和程序；Core 重启后 holder 进程继续持有终端，程序不中断。

手工安装时，链接插件、指向仓库插件目录并登记 TUI 的可执行文件路径：

```bash
herdr plugin link "$PWD/plugin" --enabled
core_config=${XDG_CONFIG_HOME:-"$HOME/.config"}/herdr-core
mkdir -p "$core_config"
printf '%s\n' "$(command -v herdr)" > "$core_config/bridge-tui"
share_dir=${XDG_DATA_HOME:-"$HOME/.local/share"}/herdr-tools
mkdir -p "$share_dir"
ln -sfn "$PWD/plugin" "$share_dir/herdrlink"
```

插件 ID 为 `local.herdrlink`。插件状态和映射位于 `~/.local/state/herdr/plugins/local.herdrlink/`，重新链接不会丢失映射。

## 配置

自动同步开关在 `~/.config/herdr/plugins/config/local.herdrlink/sync.json`，两个方向默认开启，服务在下一轮同步时读取：

```json
{
  "appToTui": true,
  "tuiToApp": true
}
```

关闭联动随镜像创建方向启停：关闭一个自动镜像窗格会同时结束配对端。设为 `false` 时，已有窗格仍可交互，两个手动入口照常可用。

## 使用

- **服务启动**：默认 Core 启动时会运行 `herdr server start`，TUI server 启动时由插件启动 Core。后台启动只拉起服务，App 窗口按需打开。
- **开机恢复**：只打开 TUI 时，桥接服务会从 Core 读取 App 保存的工作区和标签，并连接其中仍可用的终端。整机重启后，启用 `keep` 的 Core 终端会用新 shell 恢复。
- **自动镜像**：在任一端新开本地终端，对端对应标签中出现镜像。窗格分割方向和比例由两端各自管理。
- **手动连接**：TUI 用 `hc: attach a terminal` 选终端，App 用命令面板的「连接 TUI 终端」；App 入口支持空窗口。
- **右键**：镜像中右键打开 App 菜单，选择 **Send right-clicks to pane** 后右键事件转发给源程序。设置按终端保存在 `herdr.right-click` 标签。Shift + 右键始终打开 App 菜单。
- **选中与滚动**：左键拖选、滚轮、Page Up、Page Down 作用于当前镜像；源终端不受影响。
- **尺寸**：切到对应前端和标签后，其中所有可见镜像都会调整源终端尺寸。App 的 Agents 页面使用实际显示的窗格尺寸。
- **Agents**：App 的 Agents 列表显示源终端的 Agent 名称与状态，终端在两端之间移动后仍按终端 ID 对应。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 镜像没有随对端出现 | 查看 `~/.local/state/herdr/plugins/local.herdrlink/sync.log`；`bash plugin/scripts/ensure-sync.sh` 重新拉起 watcher |
| 方向开关不生效 | 确认 `sync.json` 是合法 JSON，值为布尔；服务在下一轮同步时读取 |
| 右键没有到达源程序 | 源程序需开启鼠标上报；镜像需处于实时状态（未滚动到历史） |
| 镜像尺寸不对 | 确认 App 和 TUI 都已更新并重启，切到对应标签检查可见窗格 |
| 需要回到旧版本 | 从 `~/.local/share/herdr-tools/backups/<时间戳>/` 复制回对应路径，再按上文重启 |

映射状态在 `sync-state.json`，watcher 停止时不会清理；删除该文件会重新建立映射。

## 许可

插件与构建脚本见 `LICENSE`。App 模块的许可与署名见 `plugin/app/LICENSE` 和 `plugin/app/NOTICE`。
