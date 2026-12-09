#[cfg(feature = "client")]
use crate::terminal::signals::{SessionInfo, SessionSignals};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::{broadcast, mpsc, Mutex};

/// 回放日志上限（条数），与 Windows Terminal 默认回滚行数保持一致
const MAX_OUTPUT_LOG: usize = 9001;

#[derive(Debug, Clone)]
pub struct OutputEvent {
    pub seq: u64,
    pub data: Vec<u8>,
}

#[derive(Clone)]
pub(crate) enum ConsoleOutput {
    Stdout(Vec<u8>),
    Stderr(String),
}

impl From<OutputEvent> for ConsoleOutput {
    fn from(event: OutputEvent) -> Self {
        Self::Stdout(event.data)
    }
}

#[derive(Clone)]
pub struct EventBus {
    #[cfg(feature = "client")]
    signals: Arc<std::sync::OnceLock<StdMutex<SessionSignals>>>,
    output_tx: broadcast::Sender<OutputEvent>,
    console_tx: broadcast::Sender<ConsoleOutput>,
    output_log: Arc<StdMutex<Vec<OutputEvent>>>,
    input_tx: mpsc::Sender<Vec<u8>>,
    input_rx: Arc<Mutex<Option<mpsc::Receiver<Vec<u8>>>>>,
    resize_tx: broadcast::Sender<(u16, u16)>,
    current_size: Arc<StdMutex<Option<(u16, u16)>>>,
}

impl EventBus {
    pub fn new(buffer: usize) -> Self {
        let (output_tx, _) = broadcast::channel(buffer);
        let (console_tx, _) = broadcast::channel(buffer);
        let (input_tx, input_rx) = mpsc::channel(buffer);
        let (resize_tx, _) = broadcast::channel(16);
        EventBus {
            #[cfg(feature = "client")]
            signals: Arc::default(),
            output_tx,
            console_tx,
            output_log: Arc::new(StdMutex::new(Vec::with_capacity(MAX_OUTPUT_LOG))),
            input_tx,
            input_rx: Arc::new(Mutex::new(Some(input_rx))),
            resize_tx,
            current_size: Arc::new(StdMutex::new(None)),
        }
    }

    pub fn send_output(&self, data: impl AsRef<[u8]>) {
        let data = data.as_ref();
        #[cfg(feature = "client")]
        if let Some(signals) = self.signals.get() {
            signals.lock().unwrap().observe(data);
        }
        self.publish(data, ConsoleOutput::Stdout(data.to_vec()));
    }

    #[cfg(feature = "client")]
    pub(crate) fn track_session(&self) -> tokio::sync::watch::Receiver<SessionInfo> {
        let (signals, rx) = SessionSignals::new();
        assert!(self.signals.set(StdMutex::new(signals)).is_ok());
        rx
    }

    #[cfg(feature = "client")]
    pub(crate) fn try_web_focus(&self, focused: bool) -> Result<(), mpsc::error::TrySendError<()>> {
        if let Some(signals) = self.signals.get() {
            let mut signals = signals.lock().unwrap();
            let permit = self.input_tx.try_reserve()?;
            if let Some(bytes) = signals.web_focus(focused) {
                permit.send(bytes.to_vec());
            }
        }
        Ok(())
    }

    pub(crate) fn send_console_input(
        &self,
        permit: mpsc::Permit<'_, Vec<u8>>,
        bytes: &[u8],
        _interactive: bool,
    ) {
        #[cfg(feature = "client")]
        if _interactive {
            if let Some(signals) = self.signals.get() {
                let mut signals = signals.lock().unwrap();
                permit.send(signals.local_input(bytes));
                return;
            }
        }
        permit.send(bytes.to_vec());
    }

    /// Display a notice on the host's stderr and include only its public representation in the stream.
    pub fn send_local_notice(&self, notice: String, public_output: &[u8]) {
        self.publish(public_output, ConsoleOutput::Stderr(notice));
    }

    fn publish(&self, data: &[u8], local: ConsoleOutput) {
        // PTY reads and gateway registration can finish concurrently. Both displays
        // must receive those writes in the same order as the replay log.
        let mut log = self.output_log.lock().unwrap();
        let event = Self::append(&mut log, data);
        let _ = self.output_tx.send(event);
        let _ = self.console_tx.send(local);
    }

    pub fn output_replay_from(&self, last_seq: u64) -> (bool, Vec<OutputEvent>) {
        let log = self.output_log.lock().unwrap();
        if log.is_empty() {
            return (true, Vec::new());
        }
        let min_seq = log.first().unwrap().seq;
        let full = last_seq < min_seq || last_seq > log.last().unwrap().seq;
        let events: Vec<OutputEvent> = if full {
            log.iter().cloned().collect()
        } else {
            log.iter()
                .filter(|event| event.seq > last_seq)
                .cloned()
                .collect()
        };
        (full, events)
    }

    pub fn record_output(&self, data: &[u8]) -> OutputEvent {
        Self::append(&mut self.output_log.lock().unwrap(), data)
    }

    fn append(log: &mut Vec<OutputEvent>, data: &[u8]) -> OutputEvent {
        let event = OutputEvent {
            seq: log.last().map_or(1, |previous| previous.seq + 1),
            data: data.to_vec(),
        };
        log.push(event.clone());
        if log.len() > MAX_OUTPUT_LOG {
            let excess = log.len() - MAX_OUTPUT_LOG;
            log.drain(0..excess);
        }
        event
    }

    pub(crate) fn subscribe_console(&self) -> broadcast::Receiver<ConsoleOutput> {
        self.console_tx.subscribe()
    }

    pub fn subscribe_output(&self) -> broadcast::Receiver<OutputEvent> {
        self.output_tx.subscribe()
    }

    pub fn input_sender(&self) -> mpsc::Sender<Vec<u8>> {
        self.input_tx.clone()
    }

    pub async fn take_input_receiver(&self) -> Option<mpsc::Receiver<Vec<u8>>> {
        self.input_rx.lock().await.take()
    }

    pub fn send_resize(&self, rows: u16, cols: u16) {
        *self.current_size.lock().unwrap() = Some((rows, cols));
        let _ = self.resize_tx.send((rows, cols));
    }

    pub fn current_size(&self) -> Option<(u16, u16)> {
        *self.current_size.lock().unwrap()
    }

    pub fn subscribe_resize(&self) -> broadcast::Receiver<(u16, u16)> {
        self.resize_tx.subscribe()
    }

    pub fn output_sender_clone(&self) -> broadcast::Sender<OutputEvent> {
        self.output_tx.clone()
    }

    pub fn clone_inner(&self) -> Self {
        self.clone()
    }
}
