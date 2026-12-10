use std::io::{self, IsTerminal};
use std::net::Ipv4Addr;
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use futures_util::{stream, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::time::timeout;
use url::Url;

use crate::bus::EventBus;

pub(super) const SESSION_ENV: &str = "MCC_QR_SESSION";
const TIMEOUT: Duration = Duration::from_secs(3);

// Each PTY inherits its own launcher's address. The two random halves let both
// ends identify each other before a nested launcher forwards a private link.
pub(super) struct Host {
    listener: TcpListener,
    token: String,
}

impl Host {
    pub async fn bind() -> io::Result<Self> {
        Ok(Self {
            listener: TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?,
            token: format!(
                "{:032x}{:032x}",
                rand::random::<u128>(),
                rand::random::<u128>()
            ),
        })
    }

    pub fn address(&self) -> io::Result<String> {
        Ok(format!(
            "{}:{}",
            self.listener.local_addr()?.port(),
            self.token
        ))
    }

    pub async fn serve(self, bus: EventBus, current: watch::Receiver<Option<Url>>) {
        let connections = stream::unfold(self.listener, |listener| async {
            let (socket, _) = listener.accept().await.ok()?;
            Some((socket, listener))
        });
        connections
            .for_each_concurrent(8, |socket| {
                let request = handle(socket, &self.token, &bus, current.clone());
                async move {
                    let _ = timeout(TIMEOUT, request).await;
                }
            })
            .await;
    }
}

async fn handle(
    mut socket: TcpStream,
    token: &str,
    bus: &EventBus,
    mut current: watch::Receiver<Option<Url>>,
) -> Result<()> {
    let (client, host) = token.as_bytes().split_at(32);
    let mut proof = [0; 32];
    socket.read_exact(&mut proof).await?;
    ensure!(proof == client, "无效会话");
    socket.write_all(host).await?;
    let len = socket.read_u16().await? as usize;
    ensure!(len <= 4096, "无效扫码链接");
    let link = if len == 0 {
        // A child can request its QR as soon as it starts, before registration.
        match timeout(Duration::from_secs(1), current.wait_for(Option::is_some)).await {
            Ok(Ok(link)) => link.clone(),
            _ => None,
        }
    } else {
        let mut bytes = vec![0; len];
        socket.read_exact(&mut bytes).await?;
        Some(Url::parse(std::str::from_utf8(&bytes)?)?)
    };
    let displayed = match link {
        Some(link) => display(&link, Some(bus)).await.is_ok(),
        None => false,
    };
    socket.write_u8(u8::from(displayed)).await?;
    Ok(())
}

async fn request(address: &str, link: Option<&Url>) -> Result<()> {
    let (port, token) = address.split_once(':').context("当前终端无法显示二维码")?;
    ensure!(
        token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()),
        "无效会话"
    );
    let port = port.parse::<u16>()?;
    timeout(TIMEOUT, async {
        let mut socket = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .context("无法连接到启动此会话的 my-cc")?;
        let (client, host) = token.as_bytes().split_at(32);
        socket.write_all(client).await?;
        let mut proof = [0; 32];
        socket.read_exact(&mut proof).await?;
        ensure!(proof == host, "终端会话已失效");
        let bytes = link.map_or("", Url::as_str).as_bytes();
        socket.write_u16(bytes.len().try_into()?).await?;
        socket.write_all(bytes).await?;
        ensure!(
            socket.read_u8().await? == 1,
            "当前终端没有可显示的企业会话二维码，请确认已连接网关"
        );
        Ok(())
    })
    .await
    .context("启动当前终端的 my-cc 未响应")?
}

pub(super) async fn show_current() -> Result<()> {
    let address = std::env::var(SESSION_ENV).context(
        "请在新版 my-cc 启动的企业终端中运行 --qr auto。在独立终端可用 my-cc --qr 选择会话",
    )?;
    request(&address, None).await
}

pub(super) async fn display(link: &Url, bus: Option<&EventBus>) -> Result<()> {
    if let Some(address) = std::env::var_os(SESSION_ENV) {
        // A nested PTY's stderr is itself captured by its parent.
        return request(address.to_str().context("无效会话")?, Some(link)).await;
    }
    ensure!(io::stderr().is_terminal(), "请在本机终端查看二维码");
    super::qr::print(link, bus)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_reused_port_does_not_receive_the_forwarded_scan_link() -> Result<()> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let address = format!("{}:{}", listener.local_addr()?.port(), "a".repeat(64));
        let link = Url::parse("https://gateway.example/#scan/test")?;
        let other_host = async {
            let (mut socket, _) = listener.accept().await?;
            let mut proof = [0; 32];
            socket.read_exact(&mut proof).await?;
            socket.write_all(&[b'b'; 32]).await?;
            let mut rest = Vec::new();
            socket.read_to_end(&mut rest).await?;
            io::Result::Ok(rest)
        };
        let (result, rest) = tokio::join!(request(&address, Some(&link)), other_host);
        assert!(result.is_err());
        assert!(rest?.is_empty());
        Ok(())
    }
}
