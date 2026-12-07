# my-cc 企业网关

网关运行在 Node.js 24 或更高版本上，使用 pnpm 安装和构建。Rust 客户端 `my-cc` 在每个进程启动时选择一种访问方式，个人模式在本机提供 Web 服务，企业模式通过出站连接注册到网关。

进程注册、终端转发，以及启动器和浏览器各自的心跳机制见[网关设计](architecture.md)。

## 启动网关

在仓库根目录执行以下命令。首次安装 pnpm 后检查 `pnpm --version`，项目锁定的版本见 [package.json](gateway/package.json)。

```sh
pnpm --dir enterprise/gateway install --frozen-lockfile
pnpm --dir enterprise/gateway run build
node enterprise/gateway/server.mjs --issue-key alice
```

将生成的 `personal_key` 交给 Alice。把同一份输出的 `[[credentials]]`、`user_id`、`key_id`、`sha256` 四行追加到管理员的 `server.toml`。文件开头的服务配置如下。

```toml
public_origin = "http://gateway.example.com:8080"
host = "0.0.0.0"
port = 8080
revision = 1
```

```sh
node enterprise/gateway/server.mjs --config /path/to/server.toml
```

网关提供 HTTP 和 WebSocket。`public_origin` 填写手机或电脑实际访问的地址，包含协议和非默认端口。如果前面已有 HTTPS 入口，将 `public_origin` 设为该入口的 HTTPS 地址，并将 HTTP 请求和 WebSocket Upgrade 转发到网关。登录来源按照实际 TCP 对端限速。若代理会覆盖 `X-Real-IP`，可把该代理的 TCP 地址加入顶层 `trusted_proxies` 数组。

默认所有运行状态都保存在内存中。修改凭据时递增 `revision` 并原子替换配置文件，各节点每 5 秒重新读取凭据。可以在单条凭据中设置整数 `expires_at`（Unix 秒）。删除凭据可终止相关启动器和浏览器连接。

## 启动工作终端

在仓库根目录安装客户端 `my-cc`。

```sh
cargo install --locked --path .
```

将以下内容保存到 Windows 的 `%APPDATA%\my-cc\gateway.toml` 或 macOS/Linux 的 `~/.config/my-cc/gateway.toml`，并限制文件只允许当前账户读取。macOS/Linux 优先使用 `XDG_CONFIG_HOME`。`my-cc` 优先读取 `--config FILE` 指定的路径，其次是 `MCC_CONFIG`，最后是系统默认路径。

```toml
mode = "enterprise"
gateway_url = "http://gateway.example.com:8080"
personal_key = "<管理员签发的个人密钥>"
```

```sh
my-cc
my-cc claude
my-cc -- vim -R notes.md
my-cc --mode personal
my-cc --mode enterprise --config gateway.toml
```

将 `--mode` 和 `--config` 放在要运行的程序名前。`--mode` 覆盖配置，只对本次启动生效。无配置文件、旧文件只有地址和密钥，或设置了 `mode = "personal"` 时，都默认启动个人模式。已有配置可以加上 `mode = "enterprise"` 设为默认，或在需要时传入 `--mode enterprise`。选择企业模式时，启动器先校验网关地址和密钥，再创建终端。模式变更在下次启动时生效。

## 在手机上打开或找回终端

启动时，`my-cc` 最多等待一秒获取扫码链接，并在本机终端显示一次二维码。启动时未取得链接会直接进入本地终端，随后在后台静默连接。进程上线后可从网关首页进入。同一终端使用同一把个人密钥时，二维码固定，可在多台手机上重复扫描。网关重启或网络中断后，终端重新上线即可继续使用原码。终端退出或个人密钥被撤销后，原码失效。扫码只打开对应终端，用个人密钥登录网关首页可查看自己的所有终端。

手机扫码后，地址栏保留完整的 `/#scan/…` 链接，可以直接收藏。只要原终端在线、个人密钥有效，即使浏览器清除了站点数据，重新打开这个书签也会进入同一终端。持有完整链接的人也能进入这个终端。

如果手机上只剩旧的进程网址或网关登录页，输入启动该终端的个人密钥，点「找回扫码链接」。网关会打开原二维码里的地址。从首页找回时，若这把密钥有多个在线终端，先选择一个。也可以在电脑上另开普通终端运行 `my-cc --qr`，显示已运行进程的原二维码。指定配置文件时使用 `my-cc --config <文件> --qr`。

## Docker

下面以宿主机局域网地址 `192.168.1.20` 为例，将其 `8717` 端口映射到容器的 `8080`。在 `server.toml` 中设置 `host = "0.0.0.0"`、`port = 8080`。将 `public_origin` 和客户端的 `gateway_url` 都设为 `http://192.168.1.20:8717`。部署时替换为自己的局域网地址。

```sh
docker build -f deploy/gateway/Dockerfile -t my-cc-gateway:local .
docker run -d --name my-cc-gateway --read-only -p 192.168.1.20:8717:8080 \
  --mount type=bind,src=/absolute/path/server.toml,dst=/etc/my-cc-gateway/server.toml,readonly \
  my-cc-gateway:local
```

配置文件需对容器用户 `node`（UID 1000）可读。

## Redis 多实例

设置 `GATEWAY_REDIS_URL` 为受控 Redis 6.2+ 的连接地址。可使用 `rediss://`。需要纯内存 Redis 时关闭 RDB 和 AOF。每个实例配置相同的公开入口、命名空间、凭据和修订号，并配置各自的节点 ID、内部监听地址与证书。

```toml
# 顶层配置，放在 [[credentials]] 或 [cluster] 前
namespace = "company-mcc"

[cluster]
node_id = "node-a"
host = "0.0.0.0"
port = 8443
ca = "cluster-ca.pem"
cert = "node-a.pem"
key = "node-a.key"

[cluster.peers]
node-b = "wss://node-b.internal:8443"
```

节点 B 使用自己的 ID 和证书，并把 A 写入其 peers。每个节点证书由专用集群 CA 签发，可用于 TLS 服务端和客户端认证，SAN 与 peers 中的主机名相符。证书路径相对于 `server.toml`。Redis 保存会话、扫码凭据摘要到进程的索引、进程归属、租约和限速记录。跨节点终端流直接走内部双向 TLS WebSocket。

## 验证

```sh
pnpm --dir enterprise/gateway run build
pnpm --dir enterprise/gateway test
cargo test --locked
cargo test --locked --test linked -- --ignored
```

最后一条命令启动真实 PTY、工作进程和网关，核对终端显示的二维码、双向输入输出、标题和网关重启后的续传。同时提供 `MCC_TEST_REDIS` 和 `MCC_TEST_PEM` 可在 pnpm 测试中运行双节点集成测试。后者是包含 `ca.pem`、`cert.pem` 和 `key.pem` 的测试证书目录，证书须覆盖回环 IP。

已安装 Playwright 和 Chrome 时，可在构建后运行 `node --test enterprise/gateway/test/mobile-keyboard.cjs`。安装 Playwright WebKit 后，可设置 `MCC_TEST_BROWSER=webkit` 运行同一组测试。测试覆盖个人直连和内存网关，检查键盘布局、阅读模式和会话切换，也验证扫码原址、后台重连和从旧登录页找回链接。

验证启动模式可运行 `node enterprise/gateway/test/startup-modes.mjs <my-cc可执行文件路径>`。测试使用临时配置检查本地端口、网关注册和重连。
