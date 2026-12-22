# my-cc

[English](README.en-US.md)

`my-cc` 通过 PTY 运行 Claude Code、vim、htop 等终端程序，让本机和浏览器实时操作同一会话。个人模式可以从浏览器直连本机，企业模式让多台工作机通过同一个网关提供终端访问。

## 功能

- **本地 + Web 双端同步** — 任一端操作，另一端实时可见
- **多客户端** — 支持多个浏览器同时连接
- **输出回放** — 新客户端连接时通过 PTY 原始输出日志恢复画面
- **断点续传** — 重连时从上次接收位置继续，避免重复回放（如 iOS 后台切换场景）
- **窗口自适应** — 本地或 Web 端 resize 自动同步
- **等比缩放** — Web 端按实际浏览器宽度缩放终端画面，桌面和移动端一致
- **移动端快捷键** — Web 端在移动设备显示 Esc、Tab、Shift+Tab、方向键、`/` 等常用操作按钮
- **软键盘避让** — 移动端输入法弹出时，终端和快捷键栏适应键盘上方的可用空间
- **Token 认证** — 可选的 WebSocket 连接认证
- **自动重连** — Web 客户端断线后指数退避重试

![实机演示](docs/imgs/demo.png)

## 快速开始

在仓库根目录运行 `cargo install --locked --path .` 安装客户端 `my-cc`。

```bash
# 构建
cargo build --release

# 代理运行 shell（默认命令）
my-cc

# 代理运行 Claude Code
my-cc claude

# 指定端口和认证
my-cc --port 9090 --token mysecret

# 带参数运行
my-cc -- vim /path/to/file
```

个人模式下，浏览器打开 `http://localhost:8080` 即可看到同步的终端画面。

使用 token 时需带上查询参数：`http://localhost:8080?token=mysecret`

### Linux AMD64 预编译包

在 x86-64 Linux 或 WSL 的 Linux 环境中，按系统依赖选择一个压缩包。

| 压缩包 | 适用环境 |
|---|---|
| `my-cc-linux-amd64.tar.gz` | 标准版，依赖 glibc、OpenSSL 3 等系统动态库，包体较小 |
| `my-cc-linux-amd64-static.tar.gz` | 静态版，适合缺少上述动态库或不便安装依赖的机器 |

在压缩包所在目录运行以下命令。使用标准版时，把文件名中的 `-static` 去掉。

```sh
tar -xzf my-cc-linux-amd64-static.tar.gz
./my-cc claude
```

### Windows 滚动时行首出现残留文字

如果 Claude Code 等程序滚动或局部刷新后，行首仍有旧文字，请更新 `my-cc.exe` 并重新启动会话。修复只涉及 Windows 本地终端，无需重新部署网关或网页。

在 Windows 中运行 `my-cc wsl` 时，更新 Windows 客户端即可。在 WSL 内直接运行 Linux 版 `my-cc` 时，和原生 Linux、macOS 一样使用 Unix PTY，无需为此问题更新。

## 启动模式

`my-cc` 每次启动只选择一种模式。命令行 `--mode` 优先，其次读取客户端 TOML 顶层的 `mode`。没有配置文件或省略 `mode` 时使用个人模式，即使文件中已保存网关地址和密钥。

```sh
my-cc --mode personal
my-cc --mode enterprise --config gateway.toml
```

个人模式启动本机 Web 服务。要让工作机默认连接企业网关，先用自己的网关域名初始化一次，再启动终端。

```sh
my-cc --init gateway.example.com
my-cc
```

`--init` 创建 `gateway.toml`，写入企业模式、网关地址和一把随机个人密钥，然后退出。裸域名默认使用 HTTPS，直连 HTTP 网关可写 `my-cc --init http://gateway.example.com:8080`。重复初始化同一网关会保留原密钥。如果已有其他配置，命令会提示文件位置，供你编辑。也可手动填写配置，在多台设备上使用同一把密钥。

```toml
mode = "enterprise"
gateway_url = "http://gateway.example.com:8080"
personal_key = "<自己生成的随机密钥，32 至 512 个可打印 ASCII 字符>"
```

macOS 和 Linux 上，`--init` 和后续启动默认使用 `~/.config/my-cc/gateway.toml`。如果 `XDG_CONFIG_HOME` 是绝对路径，则使用 `$XDG_CONFIG_HOME/my-cc/gateway.toml`。新建的配置目录和密钥文件仅当前用户可访问。Windows 默认使用 `%APPDATA%\my-cc\gateway.toml`。所有平台都可用 `--config` 或 `MCC_CONFIG` 指定文件，命令行优先。

### 随终端自动启动

可以把 `my-cc --autostart first` 设为终端配置的启动命令（例如 Windows Terminal 配置文件中的「命令行」），也可以直接在交互式 Shell 的启动脚本中调用它。`my-cc` 启动的 Shell 再次执行这条命令时会静默返回，继续加载自己的配置。

| 启动命令 | 企业终端的启动二维码 |
|---|---|
| `my-cc --autostart always` | 每次启动最多等一秒，取得扫码链接后显示。省略 `always` 时也使用此策略。 |
| `my-cc --autostart never` | 跳过启动二维码，之后可用 `my-cc --qr auto` 调出。 |
| `my-cc --autostart first` | 启动时本机没有其他 `my-cc` 进程才显示。本机最后一个 `my-cc` 退出后，下次启动可再次显示。 |

只有 `first` 在需要显示启动二维码时才检查本机进程。个人模式和企业模式仍由 `--mode` 或客户端配置选择。

### 手机扫码和会话切换

- **打开和收藏。** 扫描二维码会先打开显示它的终端。持有完整扫码链接的人可以查看并操作同一把个人密钥下的所有在线终端。切换终端时地址栏保留原来的 `/#scan/…` 链接。只要原终端在线且密钥有效，打开收藏的链接就能重新进入。
- **重新显示二维码。** 在企业终端或其子 Shell 中运行 `my-cc --qr auto`，本机直接显示当前会话的原码。在另开的普通终端中运行 `my-cc --qr`，可按编号选择在线会话。
- **从手机找回原链接。** 如果手机只剩旧的进程地址或网关登录页，输入启动该终端的个人密钥，点「找回扫码链接」。有多个在线终端时按提示选择。
- **进入和切换终端。** 在「我的进程」中，点在线会话的名称、启动目录、状态或卡片留白都能进入该终端。进入后，点底部状态栏上方的会话名称可切换终端。弹出键盘或进入阅读模式时，会话栏自动隐藏。
- **查看启动目录。** 更新网关和工作机客户端后，在「我的进程」中可以看到每个新会话的启动文件夹名。比如从 `/work/api` 启动 `my-cc`，客户端只向网关发送 `api`。之后切换目录或断线重连，列表仍显示 `api`。
- **区分同名会话。** 点卡片上的「重命名」会在列表中打开编辑框。保存后，同一把密钥下的浏览器都会显示自定义名称，终端改标题或断线重连后仍会保留。要恢复跟随最新的终端标题，清空名称并保存即可。
- **清理离线会话。** 「我的进程」优先列出在线会话，并按设备分组。离线记录最多保留 24 小时，可逐个点「删除」，也可点「清除全部离线会话」。清除记录会一并移除自定义名称。原终端重新连接后会再次出现在列表中。

管理员可以用 Node.js 24+ 和 pnpm 运行网关，也可以直接启动一个 HTTP 网关容器。单实例零配置运行，按个人密钥隔离终端，运行状态保存在内存中。使用反向代理时，网关自动从转发头读取客户端 IP 和外部访问地址。多实例可接入 Redis。[企业网关运行指南](enterprise/README.md) · [Docker 部署](enterprise/README.md#docker)

网关默认允许所有来源 IP 注册终端，每个 IP 最多同时注册 20 个在线终端。可用 `GATEWAY_REGISTRATION_IP_ALLOWLIST` 指定允许注册的 IPv4 或 IPv6 网段，用 `GATEWAY_MAX_SESSIONS_PER_IP` 调整上限。同一出口 IP 下的不同密钥共享名额。手机可从名单外扫码访问，浏览器页签不占名额。[注册限制与配置示例](enterprise/README.md#终端注册来源与并发数)

## 终端焦点与任务提醒

Claude Code、Codex 等程序可以在任务完成或需要输入时发出终端响铃（BEL）或 OSC 通知。收到这类信号时，正在查看的终端页面会短暂显示「终端需要关注」。历史输出回放时会跳过其中的提醒。

`my-cc` 沿用 Claude Code 自身的通知通道和提醒时机。Claude Code 默认使用 `auto`，根据识别到的终端决定是否发送提醒。即使一轮回复已经结束，企业版后台页签也只有在收到实际的响铃或 OSC 通知时才显示红点。[Claude Code 通知设置](https://code.claude.com/docs/en/settings-reference#preferrednotifchannel)

- **个人模式。** 程序的焦点跟随本机终端窗口。在浏览器中查看或操作同一会话时，程序仍按本机窗口的焦点状态决定何时提醒。
- **企业模式。** 在网关页面从会话 A 切到 B 时，即使电脑上的 A 窗口仍在前台，已开启焦点报告的 A 程序也会收到失焦事件，B 程序则会收到获焦事件。此后 A 发出提醒时，A 的会话标签会出现红点，切回查看即可清除。如果回电脑操作 A，`my-cc` 会先恢复 A 的焦点，再把第一个按键交给程序。

要在网页切到后台或浏览器窗口失焦时接收系统通知，请使用支持通知的浏览器，通过 HTTPS 或本机的 `localhost` 打开页面。在终端状态栏点「启用通知」，然后允许浏览器发送通知。页面内的提示和会话红点无需通知权限。

## CLI 参数

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `command` | `$SHELL`（Windows 为 `powershell`） | 要代理运行的命令 |
| `args...` | 无 | 命令参数（`--` 后传入） |
| `--mode` | 配置中的 `mode`，缺省为 `personal` | 本次使用 `personal` 或 `enterprise` |
| `--config` | `MCC_CONFIG` 或用户配置目录下的 `my-cc/gateway.toml` | 客户端配置文件路径 |
| `--init <网关地址>` | 关闭 | 创建企业配置和个人密钥，可与 `--config` 一起使用 |
| `--qr` | 关闭 | 显示已在线企业终端的二维码，可与 `--config` 一起使用 |
| `--qr auto` | 关闭 | 在企业终端内直接显示当前会话的二维码，使用启动器已连接的网关 |
| `--autostart [always\|never\|first]` | 关闭 | 随终端启动并选择二维码策略。在已有 my-cc 会话中直接返回。 |
| `--port` | `8080` | 个人模式的 Web 服务端口 |
| `--token` | 无 | 个人模式的 WebSocket 连接认证 token |

## 架构

个人模式的连接方式如下。企业模式复用同一套 PTY 和浏览器终端页面，通过网关转发终端流。[网关架构与通信协议](enterprise/architecture.md)

```
                    ┌──────────────────┐
                    │   my-cc (Rust)   │
                    │                  │
                    │  ┌─── PTY ────┐  │
                    │  │  Reader    │  │
                    │  │  Writer    │  │
                    │  └─────┬──────┘  │
                    │        │         │
                    │  ┌─ Event Bus ─┐  │
                    │  │ broadcast   │  │
                    │  │   output    │  │
                    │  │   resize    │  │
                    │  │ mpsc input  │  │
                    │  └──┬───┬───┬──┘  │
                    │     │   │   │     │
                    │  ┌──┘     ┌─┘┐   │
                    │  │        │  │   │
                    │  本地     Web │
                    │  终端     服务│
                    └──────────────────┘
                         ↕        ↕
                    本地终端    Web 客户端
```

- **PTY Manager** — `portable-pty` 创建伪终端，独立线程处理阻塞 I/O；Windows 上非原生可执行文件（`.ps1`、`.cmd`、`.bat`）通过 `powershell -NoLogo -Command` 包装执行，使命令解析遵循 PowerShell 的优先级
- **Event Bus** — tokio channels：broadcast 分发输出，mpsc 合并输入，并保留最近 PTY 输出用于 Web 端回放
- **Network Server** — hyper 提供 HTTP 静态页面 + hyper-tungstenite 处理 WebSocket
- **Web Frontend** — xterm.js 渲染终端，二进制 WebSocket 协议通信；保持服务端 PTY 行列数不变，按浏览器可用宽度等比缩放显示，并在移动端提供快捷操作按钮
- **Terminal** — Unix 通过 `SIGWINCH` 监听窗口变化。Windows 轮询窗口大小，并在交互会话中启用 VT 输入和输出，保留 Esc、Shift+Tab 等按键序列。输出端启用 `DISABLE_NEWLINE_AUTO_RETURN`，使 ConPTY 发出的单独换行符（LF）下移光标时保留当前列，避免后续局部清行遗漏行首文字。会话退出时恢复原有输出模式。

### 二进制 WebSocket 协议

服务端与 Web 客户端之间使用二进制协议通信，格式为 `[1字节类型][payload]`：

| 类型 | 值 | 方向 | Payload | 说明 |
|------|----|------|---------|------|
| Output | `0x01` | S→C | `[seq u64 BE][data]` | PTY 输出，携带序列号用于断点续传 |
| Input | `0x02` | C→S | `[data]` | 用户输入 |
| Resize | `0x03` | 双向 | `[rows u16 BE][cols u16 BE]` | 窗口大小变更 |
| Mouse | `0x05` | C→S | — | 鼠标事件（保留） |
| FeatureToggle | `0x06` | C→S | — | 功能切换（保留） |
| Ping | `0x07` | C→S | — | 心跳 |
| Pong | `0x08` | S→C | — | 心跳回复 |
| ReplayEnd | `0x09` | S→C | — | 回放结束，客户端可恢复输入 |
| ReplayMode | `0x0A` | S→C | `[mode u8]` | 回放模式：`0`=增量续传，`1`=全量回放 |
| Focus | `0x0B` | C→S | `[focused u8]` | 企业版主动切换会话，0 失焦、1 获焦 |
| Attention | `0x0C` | S→C | `[seq u64 BE]` | 企业版实时提醒，同一会话按序号去重 |

### Web 端恢复与缩放

新 Web 客户端连接时，服务端会先发送当前 PTY 尺寸，再回放最近的原始 PTY 输出日志。浏览器端由 xterm.js 解析同一份终端输出流，减少字符残影或布局偏差。

**断点续传**：客户端维护已接收的最后一条输出序列号（seq），重连时通过 URL 参数 `lastSeq` 告知服务端。服务端只回放 seq 之后的新数据，避免全量重复。当缓存日志已被淘汰（无法从该 seq 继续）时，自动降级为全量回放。这一机制对 iOS 后台切换、网络短暂中断等场景特别有效。

Web 端不会根据浏览器宽度改变 PTY 的逻辑列数，而是保持服务端 PTY 的 `rows/cols`，再对 xterm 的实际渲染区域做 CSS 等比缩放：

- 宽度按浏览器可用宽度贴合，可放大也可缩小
- 桌面端和移动端使用同一套缩放逻辑

### 移动端操作

在普通 shell 中，Web 端和电脑上的终端接收同一份输出，各自保留滚动位置。你可以在手机上用单指上下滑动翻看历史，同时让电脑继续显示最新输出。手机滚回底部就能看到最新内容。个人模式和企业模式都采用这一行为。

如果全屏程序接管了鼠标滚轮，手机上下滑动会向正在运行的程序发送滚轮输入。程序翻页或重绘后，两端都会看到更新后的内容。

点状态栏最右侧的 **阅读模式** 可放大实时终端，保留服务端的行列布局。左右滑动可平移本地视口。上下慢拖至少 40 像素才会触发一次滚动，方便逐段查看历史；快滑时也会限制发送给程序的滚轮事件数量。点 **返回终端** 可恢复适宽显示。

在手机上轻点 Web 终端，调出键盘后即可使用输入法的听写功能。iOS 听写长句时可能回头修订几个词，终端会同步删除旧字并写入修订后的文字。

移动端 Web 客户端会在终端下方显示快捷键栏，用于弥补软键盘缺少终端控制键的问题。当前包含：

- `Esc`、`Tab`、`Shift+Tab`
- `Ctrl+C`、`Ctrl+D`、`Ctrl+O`
- `Enter`
- `Shift`、`Ctrl`、`Opt` 修饰键
- `!`、`@`、`#`、`/`、`,`、`.` 常用符号（`/` 便于快速调用支持斜杠指令的程序）
- 上下左右方向键
- 半角/全角切换，符号键提供全角变体（`／`、`！`、`＠`、`＃`、`。`、`，`）

这些按钮通过 WebSocket 向 PTY 发送普通输入字节或终端控制序列。输入法弹出时，前端根据浏览器可视区域调整布局，使快捷键栏保持可用。

## 项目结构

```
src/
├── main.rs        # CLI 入口，组件串联
├── lib.rs         # 模块重导出，供集成测试使用
├── protocol.rs    # 二进制消息协议编解码
├── bus.rs         # 事件总线
├── pty.rs         # PTY 管理
├── session.rs     # 两种模式共用的终端会话和回放
├── client/        # 启动模式、网关连接和二维码
├── terminal/      # 本地终端控制
│   ├── mod.rs     # raw mode、本地终端转发
│   ├── signals.rs # 解析企业会话标题、焦点报告和提醒
│   ├── unix.rs    # SIGWINCH 监听窗口变化
│   └── windows.rs # 轮询检测窗口变化，管理 Windows VT 输入和输出模式
└── server.rs      # HTTP + WebSocket 服务
static/
├── index.html     # 两种模式共用的 xterm.js 页面
├── terminal-viewport.js  # 移动端键盘和视口布局
├── terminal-notifications.js  # 浏览器通知权限与后台提醒
└── notification-worker.js     # 通过 Service Worker 显示和打开通知
enterprise/gateway/       # Node.js 网关和进程列表页面
deploy/gateway/           # 网关 Dockerfile
tests/
├── ime_input.html # 浏览器输入法回归测试
├── linked.rs      # 真实 PTY 与网关联调
├── test_protocol.rs
└── test_bus.rs
```

## 开发

```bash
# 只运行测试
cargo test

# 开发模式运行
cargo run -- /bin/sh
```

要运行浏览器输入法回归测试，在仓库根目录执行 `python -m http.server 8000 --bind 127.0.0.1`，然后打开 `http://127.0.0.1:8000/tests/ime_input.html`。页面显示 `PASS` 表示听写、改词、退格和组字用例全部通过。

## 依赖

- [tokio](https://tokio.rs) — 异步运行时
- [portable-pty](https://docs.rs/portable-pty) — 跨平台 PTY
- [hyper](https://hyper.rs) + [hyper-tungstenite](https://docs.rs/hyper-tungstenite) — HTTP/WebSocket 服务
- [xterm.js](https://xtermjs.org) — 浏览器终端渲染
- [clap](https://docs.rs/clap) — CLI 参数解析
- [windows-sys](https://docs.rs/windows-sys) — Windows 控制台 VT 输入和输出模式

## License

MIT
