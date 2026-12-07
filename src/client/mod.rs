mod config;
mod enterprise;
mod qr;
mod relay;

use std::path::PathBuf;

use anyhow::{Context, Result};
use clap::Args;

use crate::server::run_server;
use crate::session::{default_command, run_client, TerminalSession};
use crate::terminal::ConsoleMode;
use config::{Launch, Mode};

#[derive(Args)]
pub struct ClientOptions {
    /// 初始化企业配置并生成个人密钥，省略协议时使用 HTTPS
    #[arg(long, value_name = "GATEWAY", conflicts_with_all = ["qr", "mode", "port", "token", "command"])]
    init: Option<String>,
    /// 在独立终端查看已运行的企业会话二维码
    #[arg(long, conflicts_with_all = ["mode", "port", "token", "command"])]
    qr: bool,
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
        let config_path = self.config.or_else(config::config_path);
        if let Some(address) = self.init {
            let path = config_path.context("无法确定配置路径，请使用 --config 指定文件")?;
            config::initialize(&path, &address)?;
            println!("企业配置已就绪，保存在 {}", path.display());
            return Ok(());
        }
        if self.qr {
            let path = config_path.ok_or_else(|| anyhow::anyhow!("缺少网关配置"))?;
            return qr::show(&config::Gateway::reload(&path)?);
        }
        let launch = config::select(self.mode, config_path)?;
        let command = command.unwrap_or_else(default_command);
        run_client(async move {
            let session = TerminalSession::spawn(&command, &args)?;
            let console = ConsoleMode::detect();
            match launch {
                Launch::Personal => {
                    let bus = session.bus().clone();
                    tokio::spawn(async move {
                        if let Err(err) = run_server(self.port, bus, self.token).await {
                            log::error!("server error: {err}");
                        }
                    });
                    session.run(console).await
                }
                Launch::Enterprise { path, gateway } => {
                    enterprise::run(session, &command, console, path, gateway).await
                }
            }
        })
    }
}
