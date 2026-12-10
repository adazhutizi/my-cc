use std::{
    io::{self, IsTerminal, Write},
    sync::Arc,
    time::Duration,
};

use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use qrcode::{render::unicode::Dense1x2, QrCode};
use serde::Deserialize;
use serde_json::json;
use sha2::Sha256;
use url::Url;

use super::config::Gateway;
use crate::bus::EventBus;

pub(super) fn print(link: &Url, bus: Option<&EventBus>) -> Result<()> {
    let image = QrCode::new(link.as_str())?.render::<Dense1x2>().build();
    let mut local = String::from("\r\n");
    let mut remote = String::from("\r\n\x1b[0m");
    for row in image.lines() {
        local.push_str("\x1b[30;107m");
        local.push_str(row);
        local.push_str("\x1b[0m\r\n");
        // Blank cells preserve the local line wraps in browser replay.
        remote.extend(row.chars().map(|_| ' '));
        remote.push_str("\r\n");
    }
    if let Some(bus) = bus.filter(|_| io::stdout().is_terminal()) {
        bus.send_local_notice(local, remote.as_bytes());
    } else {
        io::stderr().lock().write_all(local.as_bytes())?;
    }
    Ok(())
}

#[derive(Deserialize)]
struct Process {
    id: String,
    device: String,
    title: String,
    program: String,
    online: bool,
}

#[derive(Deserialize)]
struct Directory {
    processes: Vec<Process>,
}

fn cookie(response: &ureq::Response) -> Result<&str> {
    response
        .header("Set-Cookie")
        .and_then(|v| v.split(';').next())
        .context("缺少会话凭据")
}

pub(super) fn show(gateway: &Gateway) -> Result<()> {
    ensure!(io::stderr().is_terminal(), "请在本机终端查看二维码");
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(8))
        .tls_connector(Arc::new(native_tls::TlsConnector::new()?))
        .build();
    let origin = gateway.origin.origin().ascii_serialization();
    let key = gateway
        .authorization
        .to_str()?
        .strip_prefix("Bearer ")
        .context("缺少个人密钥")?;
    let session_url = gateway.origin.join("api/session")?;
    let login = agent
        .post(session_url.as_str())
        .set("Origin", &origin)
        .send_json(json!({ "key": key }))?;
    let account_cookie = cookie(&login)?;
    let logout = |value: &str| {
        let _ = agent
            .delete(session_url.as_str())
            .set("Origin", &origin)
            .set("Cookie", value)
            .call();
    };
    let list = agent
        .get(gateway.origin.join("api/processes")?.as_str())
        .set("Cookie", account_cookie)
        .call();
    logout(account_cookie);
    let mut rows = list?.into_json::<Directory>()?.processes;
    rows.retain(|p| p.online && p.id.len() == 64 && p.id.bytes().all(|b| b.is_ascii_hexdigit()));
    rows.sort_by(|a, b| (&a.device, &a.title, &a.id).cmp(&(&b.device, &b.title, &b.id)));
    let process = match rows.as_slice() {
        [] => {
            eprintln!("没有在线终端。");
            return Ok(());
        }
        [only] => only,
        many => {
            for (i, p) in many.iter().enumerate() {
                let title = if p.title.is_empty() {
                    &p.program
                } else {
                    &p.title
                };
                eprintln!("{}. {} · {} · {}", i + 1, title, p.device, &p.id[56..]);
            }
            eprint!("选择终端编号：");
            io::stderr().flush()?;
            let mut line = String::new();
            io::stdin().read_line(&mut line)?;
            let index = line
                .trim()
                .parse::<usize>()?
                .checked_sub(1)
                .context("无效编号")?;
            many.get(index).context("无效编号")?
        }
    };
    // Use the gateway's stable scan ticket format, including for older running launchers.
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes())?;
    mac.update(b"my-cc/scan/v1\0");
    mac.update(process.id.as_bytes());
    let ticket = URL_SAFE_NO_PAD.encode(&mac.finalize().into_bytes()[..24]);
    // Verify the selected terminal's ticket before printing it.
    let scan = agent
        .post(gateway.origin.join("api/scan/redeem")?.as_str())
        .set("Origin", &origin)
        .send_json(json!({ "ticket": ticket }))?;
    let scan_cookie = cookie(&scan)?.to_owned();
    logout(&scan_cookie);
    ensure!(
        scan.into_json::<serde_json::Value>()?["id"].as_str() == Some(&process.id),
        "进程已变更"
    );
    let mut link = gateway.origin.clone();
    link.set_fragment(Some(&format!("scan/{ticket}")));
    crate::session::run_client(super::qr_host::display(&link, None))
}
