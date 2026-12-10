use std::future::Future;
use std::iter::once;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use futures_util::{stream, Stream, StreamExt};
use tokio::sync::{broadcast, oneshot};

use crate::bus::{ConsoleOutput, EventBus};
use crate::protocol::{Message, MessageType};
use crate::pty::PtyProcess;
use crate::terminal::{forward_console, get_terminal_size, ConsoleMode, TerminalGuard};

pub fn default_command() -> String {
    #[cfg(unix)]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())
    }
    #[cfg(windows)]
    {
        "powershell".into()
    }
}

pub fn run_client(client: impl Future<Output = Result<()>>) -> Result<()> {
    let runtime = tokio::runtime::Runtime::new()?;
    let result = runtime.block_on(client);
    // A console read can stay blocked until the next keystroke after the child exits.
    runtime.shutdown_timeout(Duration::from_millis(200));
    result
}

pub struct TerminalSession {
    pty: Arc<PtyProcess>,
    bus: EventBus,
    console_output: broadcast::Receiver<ConsoleOutput>,
}

impl TerminalSession {
    /// The child starts here. Attach transport and title listeners before calling run.
    pub fn spawn(command: &str, args: &[String]) -> Result<Self> {
        Self::spawn_with_env(command, args, &std::env::current_dir()?, &[])
    }

    pub(crate) fn spawn_with_env(
        command: &str,
        args: &[String],
        cwd: &Path,
        env: &[(&str, &str)],
    ) -> Result<Self> {
        let (rows, cols) = get_terminal_size();
        let pty = Arc::new(PtyProcess::spawn_with_env(
            command, args, rows, cols, cwd, env,
        )?);
        let bus = EventBus::new(16384);
        bus.send_resize(rows, cols);
        let mut sizes = bus.subscribe_resize();
        let resize_pty = Arc::downgrade(&pty);
        std::thread::spawn(move || loop {
            let (rows, cols) = match sizes.blocking_recv() {
                Ok(size) => size,
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            };
            let Some(pty) = resize_pty.upgrade() else {
                break;
            };
            if let Err(err) = pty.resize(rows, cols) {
                log::warn!("resize failed: {err}");
            }
        });

        // Registration can queue the QR before the PTY reader starts.
        let console_output = bus.subscribe_console();
        Ok(Self {
            pty,
            bus,
            console_output,
        })
    }

    pub fn bus(&self) -> &EventBus {
        &self.bus
    }

    pub async fn run(self, mode: ConsoleMode) -> Result<()> {
        self.run_in_console(mode, mode.enter()?).await
    }

    pub(crate) async fn run_in_console(
        self,
        mode: ConsoleMode,
        _guard: Option<TerminalGuard>,
    ) -> Result<()> {
        let (reader_tx, mut reader_done) = oneshot::channel();
        let (exit_tx, child_done) = oneshot::channel();
        self.pty.start_writer(
            self.bus
                .take_input_receiver()
                .await
                .context("PTY input receiver already in use")?,
        )?;
        self.pty.start_exit_watcher(exit_tx)?;
        self.pty.start_reader(&self.bus, reader_tx)?;
        let finished = async {
            tokio::select! {
                _ = &mut reader_done => {}
                _ = child_done => {
                    // Drain trailing output, even if a descendant keeps the PTY open.
                    let _ = tokio::time::timeout(Duration::from_millis(200), reader_done).await;
                }
            }
        };
        forward_console(&self.bus, self.console_output, mode, finished).await
    }
}

/// Subscribe before taking the snapshot so output arriving during replay is queued.
pub fn terminal_frames(
    bus: &EventBus,
    last_seq: u64,
) -> impl Stream<Item = Result<Message, broadcast::error::RecvError>> + '_ {
    let output = bus.subscribe_output();
    let sizes = bus.subscribe_resize();
    let size = bus.current_size();
    let (full, replay) = bus.output_replay_from(last_seq);
    let sent = replay
        .last()
        .map_or(if full { 0 } else { last_seq }, |event| event.seq);
    let initial = size
        .into_iter()
        .map(|(rows, cols)| Message::resize(rows, cols))
        .chain(once(Message::replay_mode(full)))
        .chain(
            replay
                .into_iter()
                .map(|event| Message::output(event.seq, event.data)),
        )
        .chain(once(Message {
            msg_type: MessageType::ReplayEnd,
            payload: Vec::new(),
        }));

    let live = stream::try_unfold(
        (output, sizes, sent),
        move |(mut output, mut sizes, mut sent)| async move {
            let frame = loop {
                tokio::select! {
                    event = output.recv() => {
                        let event = event?;
                        if event.seq > sent {
                            sent = event.seq;
                            break Message::output(event.seq, event.data);
                        }
                    }
                    size = sizes.recv() => {
                        let size = match size {
                            Ok(size) => Some(size),
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                sizes = sizes.resubscribe();
                                bus.current_size()
                            }
                            Err(err) => return Err(err),
                        };
                        if let Some((rows, cols)) = size { break Message::resize(rows, cols); }
                    }
                }
            };
            Ok(Some((frame, (output, sizes, sent))))
        },
    );
    stream::iter(initial.map(Ok)).chain(live)
}
