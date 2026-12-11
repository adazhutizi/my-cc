use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::Result;
use tokio::sync::watch;
use url::Url;

use super::{config::Gateway, qr_host, relay};
use crate::{
    session::TerminalSession,
    terminal::{record_startup_cursor, ConsoleMode},
};

pub(super) async fn run(
    session: TerminalSession,
    command: &str,
    cwd: &Path,
    path: PathBuf,
    gateway: Gateway,
    scan_link: Option<watch::Sender<Option<Url>>>,
    print_qr: bool,
) -> Result<()> {
    let meta = relay::Metadata {
        instance: format!("{:032x}", rand::random::<u128>()),
        device: hostname::get()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        program: Path::new(command)
            .file_name()
            .unwrap_or(OsStr::new("shell"))
            .to_string_lossy()
            .into_owned(),
        start_folder: cwd
            .file_name()
            .unwrap_or(OsStr::new("根目录"))
            .to_string_lossy()
            .into_owned(),
        started: SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs(),
    };
    let bus = session.bus();
    let mode = ConsoleMode::detect();
    let console = mode.enter()?;
    if mode == ConsoleMode::Interactive && scan_link.is_some() {
        // Seed the replay before either the gateway or the child can publish output.
        record_startup_cursor(bus).await;
    }
    let info = bus.track_session();
    let (stop, stop_rx) = watch::channel(false);
    let startup_link = scan_link
        .as_ref()
        .filter(|_| print_qr)
        .map(watch::Sender::subscribe);
    let uplink = tokio::spawn(relay::run(
        path,
        gateway,
        bus.clone(),
        meta,
        info,
        stop_rx,
        scan_link,
    ));
    if let Some(mut link_rx) = startup_link {
        // Later registrations update the link for explicit reprints only.
        if let Ok(Ok(())) = tokio::time::timeout(Duration::from_secs(1), link_rx.changed()).await {
            let link = link_rx.borrow().clone();
            if let Some(link) = link {
                let _ = qr_host::display(&link, Some(bus)).await;
            }
        }
    }
    let result = session.run_in_console(mode, console).await;
    stop.send_replace(true);
    let _ = tokio::time::timeout(Duration::from_secs(2), uplink).await;
    result
}
