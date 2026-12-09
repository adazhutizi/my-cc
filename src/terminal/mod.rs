#[cfg(feature = "client")]
pub(crate) mod signals;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

use anyhow::Result;
use crossterm::terminal;
use std::future::Future;
use std::io::IsTerminal;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::broadcast;

use crate::bus::{ConsoleOutput, EventBus};

#[cfg(unix)]
use unix::watch_size;
#[cfg(windows)]
use windows::watch_size;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ConsoleMode {
    Interactive,
    Piped,
}

impl ConsoleMode {
    pub fn detect() -> Self {
        if std::io::stdin().is_terminal() && std::io::stdout().is_terminal() {
            Self::Interactive
        } else {
            Self::Piped
        }
    }

    pub(crate) fn enter(self) -> Result<Option<TerminalGuard>> {
        (self == Self::Interactive)
            .then(TerminalGuard::enter_raw_mode)
            .transpose()
    }
}

pub struct TerminalGuard {
    #[cfg(windows)]
    input_mode: Option<windows::InputModeGuard>,
}

impl TerminalGuard {
    pub fn enter_raw_mode() -> Result<Self> {
        terminal::enable_raw_mode()?;
        #[cfg(windows)]
        let input_mode = match windows::enable_virtual_terminal_input() {
            Ok(mode) => Some(mode),
            Err(err) => {
                let _ = terminal::disable_raw_mode();
                return Err(err.into());
            }
        };

        Ok(TerminalGuard {
            #[cfg(windows)]
            input_mode,
        })
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Some(input_mode) = self.input_mode.take() {
            input_mode.restore();
        }

        let _ = terminal::disable_raw_mode();
    }
}

pub fn get_terminal_size() -> (u16, u16) {
    terminal::size()
        .map(|(cols, rows)| (rows, cols))
        .unwrap_or((24, 80))
}

#[cfg(feature = "client")]
pub(crate) async fn record_startup_cursor(bus: &EventBus) {
    #[cfg(windows)]
    let position = windows::cursor_position();
    #[cfg(unix)]
    let position = unix::cursor_position(bus).await;

    if let Some((row, col)) = position {
        // Only the browser starts on an empty screen. The host cursor is already here.
        bus.record_output(format!("\x1b[{row};{col}H").as_bytes());
    }
}

pub async fn run_local_terminal(bus: EventBus) -> Result<()> {
    forward_console(
        &bus,
        bus.subscribe_output(),
        ConsoleMode::Interactive,
        std::future::pending(),
    )
    .await
}

impl ConsoleOutput {
    async fn write(self, stdout: &mut tokio::io::Stdout) -> std::io::Result<()> {
        match self {
            Self::Stdout(bytes) => {
                stdout.write_all(&bytes).await?;
                stdout.flush().await
            }
            Self::Stderr(text) => {
                let mut stderr = tokio::io::stderr();
                stderr.write_all(text.as_bytes()).await?;
                stderr.flush().await
            }
        }
    }
}

pub(crate) async fn forward_console<T: Clone + Into<ConsoleOutput>>(
    bus: &EventBus,
    mut output: broadcast::Receiver<T>,
    mode: ConsoleMode,
    finished: impl Future<Output = ()>,
) -> Result<()> {
    let resize = watch_size(bus);
    let input = read_stdin(bus, mode);
    let display = async {
        let mut stdout = tokio::io::stdout();
        tokio::pin!(finished);
        loop {
            let event = tokio::select! {
                biased;
                _ = &mut finished => break,
                event = output.recv() => match event {
                    Ok(event) => event,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            };
            event.into().write(&mut stdout).await?;
        }
        // Flush the queued tail, even if a descendant continues writing to the PTY.
        for _ in 0..output.len() {
            match output.try_recv() {
                Ok(event) => event.into().write(&mut stdout).await?,
                Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
        Ok(())
    };
    tokio::pin!(display, input, resize);
    let mut reading = true;
    let mut watching = mode == ConsoleMode::Interactive;
    loop {
        tokio::select! {
            result = &mut display => return result,
            _ = &mut input, if reading => {
                if mode == ConsoleMode::Interactive { return Ok(()); }
                // A redirected stdin may close while remote users are still typing.
                reading = false;
            }
            _ = &mut resize, if watching => watching = false,
        }
    }
}

async fn read_stdin(bus: &EventBus, mode: ConsoleMode) {
    let sender = bus.input_sender();
    let mut stdin = tokio::io::stdin();
    let mut buf = [0; 256];
    while let Ok(n) = stdin.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let Ok(permit) = sender.reserve().await else {
            break;
        };
        bus.send_console_input(permit, &buf[..n], mode == ConsoleMode::Interactive);
    }
}
