use std::{
    ffi::OsStr,
    io::{self, IsTerminal},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::Result;
use tokio::sync::{broadcast, oneshot, watch};

use super::{config::Gateway, qr, relay};
use crate::{
    session::TerminalSession,
    terminal::{record_startup_cursor, ConsoleMode},
};

struct Title(watch::Sender<(u64, String)>);
impl vte::Perform for Title {
    fn osc_dispatch(&mut self, params: &[&[u8]], _: bool) {
        if !matches!(params.first(), Some(&b"0" | &b"2")) {
            return;
        }
        let raw = params[1..].join(&b';');
        let text: String = String::from_utf8_lossy(&raw)
            .chars()
            .filter(|c| !c.is_control())
            .take(128)
            .collect();
        self.0.send_if_modified(|(version, value)| {
            if *value == text {
                return false;
            }
            *value = text;
            *version += 1;
            true
        });
    }
}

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
    let (titles, title_rx) = watch::channel((0, String::new()));
    let mut raw = bus.subscribe_output();
    tokio::spawn(async move {
        let mut parser = vte::Parser::new();
        let mut title = Title(titles);
        loop {
            match raw.recv().await {
                Ok(event) => parser.advance(&mut title, &event.data),
                Err(broadcast::error::RecvError::Lagged(_)) => parser = vte::Parser::new(),
                Err(_) => return,
            }
        }
    });
    let (stop, stop_rx) = watch::channel(false);
    let (link_tx, link_rx) = oneshot::channel();
    let uplink = tokio::spawn(relay::run(
        path,
        gateway,
        bus.clone(),
        meta,
        title_rx,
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_osc_and_empty_title() {
        let (tx, rx) = watch::channel((0, String::new()));
        let mut sink = Title(tx);
        let mut parser = vte::Parser::new();
        for part in [b"\x1b]2;work;".as_slice(), b"notes\x1b", b"\\"] {
            parser.advance(&mut sink, part);
        }
        assert_eq!(*rx.borrow(), (1, "work;notes".into()));
        parser.advance(&mut sink, b"\x1b]0;\x07");
        assert_eq!(*rx.borrow(), (2, String::new()));
    }
}
