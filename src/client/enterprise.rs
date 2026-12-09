use std::{
    ffi::OsStr,
    io::{self, IsTerminal},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::Result;
use tokio::sync::{oneshot, watch};

use super::{config::Gateway, qr, relay};
use crate::{
    session::TerminalSession,
    terminal::{record_startup_cursor, ConsoleMode},
};

pub(super) async fn run(
    session: TerminalSession,
    command: &str,
    mode: ConsoleMode,
    path: PathBuf,
    gateway: Gateway,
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
        started: SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs(),
    };
    let bus = session.bus();
    let console = mode.enter()?;
    let show_qr = io::stderr().is_terminal();
    if mode == ConsoleMode::Interactive && show_qr {
        // Seed the replay before either the gateway or the child can publish output.
        record_startup_cursor(bus).await;
    }
    let info = bus.track_session();
    let (stop, stop_rx) = watch::channel(false);
    let (link_tx, link_rx) = oneshot::channel();
    let uplink = tokio::spawn(relay::run(
        path,
        gateway,
        bus.clone(),
        meta,
        info,
        stop_rx,
        show_qr.then_some(link_tx),
    ));
    if show_qr {
        // Only startup owns the display. A late registration must not paint over the child's screen.
        if let Ok(Ok(link)) = tokio::time::timeout(Duration::from_secs(1), link_rx).await {
            let _ = qr::print(&link, Some(bus));
        }
    }
    let result = session.run_in_console(mode, console).await;
    stop.send_replace(true);
    let _ = tokio::time::timeout(Duration::from_secs(2), uplink).await;
    result
}
