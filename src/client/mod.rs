mod autostart;
mod config;
mod enterprise;
mod qr;
mod qr_host;
mod relay;

use std::io::{self, IsTerminal};
use std::path::PathBuf;

use anyhow::{Context, Result};
use clap::{Args, ValueEnum};
use tokio::sync::watch;

use crate::server::run_server;
use crate::session::{default_command, run_client, TerminalSession};
use crate::terminal::ConsoleMode;
use autostart::StartupQr;
use config::{Launch, Mode};

#[derive(Clone, Copy, ValueEnum)]
enum QrMode {
    Select,
    Auto,
}

#[derive(Args)]
pub struct ClientOptions {
    /// 初始化企业配置并生成个人密钥，省略协议时使用 HTTPS
    #[arg(long, value_name = "GATEWAY", conflicts_with_all = ["qr", "mode", "port", "token", "command"])]
    init: Option<String>,
    /// 查看在线企业终端的二维码，使用 --qr auto 直接显示所在会话
    #[arg(long, value_enum, num_args = 0..=1, default_missing_value = "select", conflicts_with_all = ["mode", "port", "token", "command"])]
    qr: Option<QrMode>,
    /// 随终端启动并选择二维码策略。在已有 my-cc 会话内直接返回。
    #[arg(long, value_enum, num_args = 0..=1, default_missing_value = "always", value_name = "QR", conflicts_with_all = ["init", "qr"])]
    autostart: Option<StartupQr>,
    /// 覆盖配置文件中的 mode，两处均未设置时使用 personal
    #[arg(long, value_enum)]
    mode: Option<Mode>,
    /// 客户端 TOML 配置文件
    #[arg(long, value_name = "FILE")]
    config: Option<PathBuf>,
    /// 个人模式的 Web 服务端口
    #[arg(long, default_value_t = 8080)]
    port: u16,
    /// 个人模式的 WebSocket 访问令牌
    #[arg(long)]
    token: Option<String>,
}

impl ClientOptions {
    pub fn run(self, command: Option<String>, args: Vec<String>) -> Result<()> {
        if self.autostart.is_some() && std::env::var_os(qr_host::SESSION_ENV).is_some() {
            return Ok(());
        }
        let config_path = self.config.or_else(config::config_path);
        if let Some(address) = self.init {
            let path = config_path.context("无法确定配置路径，请使用 --config 指定文件")?;
            config::initialize(&path, &address)?;
            println!("企业配置已就绪，保存在 {}", path.display());
            return Ok(());
        }
        if let Some(mode) = self.qr {
            if matches!(mode, QrMode::Auto) {
                return run_client(qr_host::show_current())
                    .inspect_err(|err| eprintln!("无法显示二维码，{err}"));
            }
            let path = config_path.ok_or_else(|| anyhow::anyhow!("缺少网关配置"))?;
            return qr::show(&config::Gateway::reload(&path)?);
        }
        let launch = config::select(self.mode, config_path)?;
        let command = command.unwrap_or_else(default_command);
        let local_qr = io::stderr().is_terminal();
        // Decide before spawning the shell: its startup file may invoke my-cc again.
        let print_qr = matches!(launch, Launch::Enterprise { .. })
            && local_qr
            && self.autostart.unwrap_or(StartupQr::Always).should_print();
        run_client(async move {
            let host = if local_qr {
                qr_host::Host::bind().await.ok()
            } else {
                None
            };
            let address = host
                .as_ref()
                .and_then(|h| h.address().ok())
                .unwrap_or_else(|| "unavailable".into());
            let cwd = std::env::current_dir()?;
            let session = TerminalSession::spawn_with_env(
                &command,
                &args,
                &cwd,
                &[(qr_host::SESSION_ENV, &address)],
            )?;
            let (link_tx, link_rx) = watch::channel(None);
            if let Some(host) = host {
                tokio::spawn(host.serve(session.bus().clone(), link_rx));
            }
            match launch {
                Launch::Personal => {
                    drop(link_tx);
                    let bus = session.bus().clone();
                    tokio::spawn(async move {
                        if let Err(err) = run_server(self.port, bus, self.token).await {
                            log::error!("server error: {err}");
                        }
                    });
                    session.run(ConsoleMode::detect()).await
                }
                Launch::Enterprise { path, gateway } => {
                    enterprise::run(
                        session,
                        &command,
                        &cwd,
                        path,
                        gateway,
                        local_qr.then_some(link_tx),
                        print_qr,
                    )
                    .await
                }
            }
        })
    }
}
