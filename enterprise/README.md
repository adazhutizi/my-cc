# my-cc 企业网关

网关运行在 Node.js 24 或更高版本上，使用 pnpm 安装和构建。Rust 客户端 `my-cc` 在每个进程启动时选择一种访问方式，个人模式在本机提供 Web 服务，企业模式通过出站连接注册到网关。

进程注册、终端转发，以及启动器和浏览器各自的心跳机制见[网关设计](architecture.md)。

## 启动网关

单实例默认监听 `0.0.0.0:8080`，使用内存，直接启动即可。每把个人密钥对应一个用户，任何能访问网关的人都可以用自己的密钥注册终端。多台设备使用同一把密钥就会出现在同一份进程目录中。扫码和密钥登录都按个人密钥隔离目录和终端。

从源码运行时，在仓库根目录执行以下命令。Docker 部署见[容器示例](#docker)。

```sh
pnpm --dir enterprise/gateway install --frozen-lockfile
pnpm --dir enterprise/gateway run build
node enterprise/gateway/server.mjs
```

反向代理部署自动读取转发头。网关从 `X-Forwarded-For`（XFF）首项读取客户端 IP，缺失或无效时依次使用 `X-Real-IP` 和 TCP 对端地址。登录和扫码按得到的客户端 IP 限流。

外部入口取自 `X-Forwarded-Proto`、`X-Forwarded-Host` 和可选的 `X-Forwarded-Port`。直连时使用连接协议和 `Host`。入口代理应覆盖来自公网的转发头，并在 HTTP 和 WebSocket 上传递一致的外部协议、主机和端口。网关按该入口校验浏览器来源，为 HTTPS 会话设置安全 Cookie。

允许哪些来源连接网关由部署层控制，原有部署可移除 `GATEWAY_TRUSTED_PROXIES`。需要固定单一入口时可设置 `GATEWAY_PUBLIC_ORIGIN`，例如 `https://terminal.example.com`。

### 终端注册来源与并发数

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `GATEWAY_REGISTRATION_IP_ALLOWLIST` | 未设置时允许所有来源 | 允许注册终端的 IP 或 CIDR 网段，用英文逗号分隔，支持 IPv4 和 IPv6。显式设为空字符串会拒绝所有终端注册。 |
| `GATEWAY_MAX_SESSIONS_PER_IP` | `20` | 每个来源 IP 可以同时注册的在线终端数，取正整数。同一 IP 上使用不同密钥的终端合并计数。 |

网关按前述代理规则识别来源 IP。同一 NAT 出口的工作机共享名额。名单外的手机仍可登录、扫码和切换终端，浏览器页签不占注册名额。达到上限后，新进程会在后台重试。同一进程重连沿用原名额。终端断开后释放名额，网关异常停止时由最后一次心跳的 45 秒租约回收。

使用 Redis 时，全部网关共同计数。请在各节点部署相同的名单和上限，修改时递增 `GATEWAY_REVISION`。从旧版本升级时，应更新所有节点后再依赖集群限额。已有 TOML 配置也可使用顶层 `registration_ip_allowlist = ["10.20.0.0/16", "192.168.50.0/24"]` 和 `max_sessions_per_ip = 30`。

## 启动工作终端

在仓库根目录安装客户端 `my-cc`。

```sh
cargo install --locked --path .
```

在工作机上用网关域名初始化一次即可生成企业配置和个人密钥。随后运行 `my-cc`，终端会自动注册到该网关。

```sh
my-cc --init gateway.example.com
my-cc
```

裸域名默认使用 HTTPS。直连 HTTP 容器时写完整地址，例如 `my-cc --init http://gateway.example.com:8080`。重复初始化同一网关会复用已有密钥。要在多台工作机上共享身份，可以复制自己的配置或手动填写同一把密钥。

初始化和启动使用相同的路径优先级，依次为 `--config FILE`、`MCC_CONFIG`、系统默认路径。Windows 默认使用 `%APPDATA%\my-cc\gateway.toml`。macOS 和 Linux 默认使用 `~/.config/my-cc/gateway.toml`。如果 `XDG_CONFIG_HOME` 是绝对路径，则使用 `$XDG_CONFIG_HOME/my-cc/gateway.toml`。在这两个系统上，`--init` 创建的目录和密钥文件仅当前用户可访问。

```toml
mode = "enterprise"
gateway_url = "http://gateway.example.com:8080"
personal_key = "<自己生成的随机密钥>"
```

每人自行生成并保存一把 32 至 512 个可打印 ASCII 字符的个人密钥，首尾不要留空格。例如，可在本地运行 `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`。在自己的多台电脑上配置同一把密钥，手机登录后就能看到这些电脑上的终端。网关地址填手机和工作机都能访问的入口，启动二维码也使用这个地址。

```sh
my-cc
my-cc claude
my-cc -- vim -R notes.md
my-cc --mode personal
my-cc --mode enterprise --config gateway.toml
```

将 `--mode` 和 `--config` 放在要运行的程序名前。`--mode` 覆盖配置，只对本次启动生效。无配置文件、旧文件只有地址和密钥，或设置了 `mode = "personal"` 时，都默认启动个人模式。已有配置可以加上 `mode = "enterprise"` 设为默认，或在需要时传入 `--mode enterprise`。选择企业模式时，启动器先校验网关地址和密钥，再创建终端。模式变更在下次启动时生效。

要随终端自动运行，可把 `my-cc --autostart first` 设为工作机的终端启动命令。这样只有启动时本机没有其他 `my-cc` 进程才会显示二维码。也可用 `always` 每次显示，或用 `never` 跳过启动二维码。[随终端自动启动](../README.md#随终端自动启动)

## 在手机上打开或找回终端

默认情况下，`my-cc` 启动时最多等待一秒获取扫码链接，并在本机终端显示一次二维码。启动时未取得链接会直接进入本地终端，随后在后台静默连接。进程上线后可从网关首页进入。同一终端使用同一把个人密钥时，二维码固定，可在多台手机上重复扫描。网关重启或网络中断后，终端重新上线即可继续使用原码。终端退出或个人密钥被撤销后，原码失效。

手机扫码后先进入显示二维码的终端，点底部会话栏可以切换到同一密钥下的其他在线终端。切换时地址栏保留完整的 `/#scan/…` 链接，可以直接收藏。只要原终端在线、个人密钥有效，即使浏览器清除了站点数据，重新打开书签也能进入。持有完整链接的人同样能操作这把密钥下的所有在线终端。

「我的进程」按设备分组，优先显示在线会话。点在线卡片的名称、启动目录、状态或留白处，即可进入对应终端。更新网关和工作机上的 `my-cc` 后，新启动的会话会在名称下方显示「启动目录」。例如，从 `C:\work\api` 或 `/work/api` 启动时，客户端只向网关发送文件夹名 `api`。终端切换目录、离线或重新连接后，列表仍显示这个名称。

网关收到终端正常退出的通知后会立即移除记录。意外断线时，记录从网关最后一次更新起最多保留 24 小时。要提前清理，可在离线会话旁点「删除」，或点「清除全部离线会话」。清除会同步到使用同一把密钥的其他浏览器。原终端重新连接后，会以原会话 ID 再次出现在在线列表中。

在线和离线会话都有独立的「重命名」按钮，点它可在列表中编辑名称。保存后，使用同一把密钥的浏览器会在进程列表、会话菜单和页签中显示自定义名称。终端修改标题或断线重连时，该名称仍然保留。要恢复跟随终端标题，再次点「重命名」，清空名称并保存。会话记录被清除或到期时，自定义名称也会一并移除。

网关和工作机客户端都更新后，后台会话收到终端提醒时会在会话栏显示红点，包括本次还没打开过的在线会话。点进会话即可清除红点。[终端焦点与任务提醒](../README.md#终端焦点与任务提醒)

在网关首页输入个人密钥登录，有效期从登录时起算 24 小时。如果密钥本身更早到期，会话随之到期。扫码登录由入口终端的心跳续期，手机锁屏期间也可以续期。

手机解锁或切回浏览器时，页面会自动检查登录状态。扫码进入后，切换终端仍保留原扫码地址，旧凭据失效时会用这个地址重新登录并回到所选终端。密钥登录的页面在短暂收到未登录响应时会保留当前视图并自动重试，无需手动刷新。

在企业终端或其子 Shell 中运行 `my-cc --qr auto`，本机直接显示该会话的原二维码。自动识别适用于新版客户端启动的会话，使用启动时指定的网关配置。也可以另开普通终端运行 `my-cc --qr`，按编号选择在线终端，包括旧版客户端启动的终端。指定配置文件时使用 `my-cc --config <文件> --qr`。

如果手机上只剩旧的进程网址或网关登录页，输入启动该终端的个人密钥，点「找回扫码链接」。网关会打开原二维码里的地址。从首页找回时，若这把密钥有多个在线终端，先选择一个。

## Docker

容器内的 HTTP 和 WebSocket 共用 `8080/tcp`。对外端口用 Docker 的 `-p` 指定。例如，对外使用 `8717` 时，直接运行以下命令。

```sh
IMAGE=swr.cn-south-1.myhuaweicloud.com/anjoyfood/my-cc-gateway:latest
docker pull "$IMAGE"
docker run -d --name my-cc-gateway --read-only -p 8717:8080 "$IMAGE"
```

若只允许三个办公网段注册，并将每个来源 IP 的上限设为 30，可将上面的 `docker run` 换成以下命令。

```sh
docker run -d --name my-cc-gateway --read-only -p 8717:8080 \
  -e GATEWAY_REGISTRATION_IP_ALLOWLIST='10.20.0.0/16,192.168.50.0/24,2001:db8:1234::/48' \
  -e GATEWAY_MAX_SESSIONS_PER_IP=30 \
  "$IMAGE"
```

**密钥名单。** 默认允许自助注册。已使用 `GATEWAY_CREDENTIALS` 限制接入的部署，名单中每项只需 `sha256`，可选 `expires_at`。运行 `node enterprise/gateway/server.mjs --issue-key --env` 可在本地生成随机个人密钥及其名单配置。已有名单可用 `GATEWAY_REGISTRATION=open` 同时允许自助注册。

**旧链接。** 旧配置可直接升级。网关从旧配置或 Redis 中仍保留的进程记录识别历史终端网址和二维码。对于已清空状态的纯内存网关，如果同时移除了原名单中的名称，可在终端重新上线后从手机打开网关首页，用原密钥点「找回扫码链接」。自助注册终端的地址保持稳定。

从源码构建镜像可运行 `docker build -f deploy/gateway/Dockerfile -t my-cc-gateway:local .`。

## Redis 多实例

各实例连接同一 Redis，使用相同的注册策略和集群 CA。每个网关启动后会把自己的内部 WSS 地址登记到 Redis，每 5 秒续租，正常退出时删除记录。异常退出后，记录自最后一次续租起最多保留 45 秒。添加实例无需更新其他节点。

网关通过 Redis 查询终端所在实例的地址，再用双向 TLS WebSocket 直连，容器内使用 `8443/tcp`。默认登记集群监听的 IP 和端口，监听所有接口时取连接 Redis 所用的本机 IP。各节点需要能访问登记的地址，节点证书的 SAN 需要覆盖该 IP 或 DNS 名。如果 Redis 走回环接口而网关分布在不同主机，或部署使用端口映射、专用网卡或证书域名，可通过 `GATEWAY_ADVERTISE_URL` 指定本节点供其他网关连接的地址。

| 环境变量 | 用途 |
| --- | --- |
| `GATEWAY_REDIS_URL` | 共享 Redis 6.2+ 的 `redis://` 或 `rediss://` 地址。纯内存 Redis 可关闭 RDB 和 AOF。 |
| `GATEWAY_CLUSTER_CA`、`GATEWAY_CLUSTER_CERT`、`GATEWAY_CLUSTER_KEY` | 集群 CA、本节点证书和私钥的 PEM 内容。节点证书需支持 TLS 服务端和客户端认证。 |
| `GATEWAY_ADVERTISE_URL` | 可选，本节点供其他网关直连的 WSS 地址，例如 `wss://node-a.internal:9443`。 |
| `GATEWAY_NODE_ID` | 可选，节点名称。默认自动生成实例标识。 |
| `GATEWAY_NAMESPACE` | 可选，同一组网关使用相同 Redis 命名空间，默认 `my-cc`。 |
| `GATEWAY_REVISION` | 注册策略和旧版凭据清单的修订号，初始默认 `1`。切换策略或更改清单时递增，并在各节点部署同一修订。 |

滚动升级时，保留原 `GATEWAY_NODE_ID` 和 `GATEWAY_PEERS`，以便仍在运行的旧版网关和新版相互连接。全部升级后可移除节点清单。旧 TOML 部署可用 `[cluster]` 下的 `advertise_url` 指定本节点地址。

已有 Redis 名单部署沿用原配置首次升级时，网关会自动转换策略指纹并按密钥重建进程目录。如果首次升级时已经删改旧名称，请递增现有 `GATEWAY_REVISION` 以发布这份名单。新网关就绪后将流量切到新版，使用旧名单指纹的实例会对受保护请求返回 503。默认自助注册部署可正常滚动升级。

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
