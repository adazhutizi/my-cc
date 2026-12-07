use tokio::signal::unix::{signal, SignalKind};

use crate::bus::EventBus;

#[cfg(feature = "client")]
pub(super) async fn cursor_position(bus: &EventBus) -> Option<(u16, u16)> {
    let mut input = Vec::new();
    let position = read_cursor_position(&mut input);
    // A keystroke or paste can arrive in the same read as the terminal's reply.
    if !input.is_empty() {
        let _ = bus.input_sender().send(input).await;
    }
    position
}

#[cfg(feature = "client")]
fn read_cursor_position(input: &mut Vec<u8>) -> Option<(u16, u16)> {
    use nix::poll::{poll, PollFd, PollFlags, PollTimeout};
    use std::io::{self, Write};
    use std::os::fd::{AsFd, AsRawFd};
    use std::time::{Duration, Instant};

    let mut stdout = io::stdout().lock();
    stdout.write_all(b"\x1b[6n").ok()?;
    stdout.flush().ok()?;
    drop(stdout);
    let stdin = io::stdin();
    let mut fds = [PollFd::new(stdin.as_fd(), PollFlags::POLLIN)];
    let deadline = Instant::now() + Duration::from_millis(350);
    let mut buf = [0; 256];
    while input.len() < 4096 {
        let remaining = deadline.checked_duration_since(Instant::now())?;
        let wait = PollTimeout::try_from(remaining).ok()?;
        match poll(&mut fds, wait) {
            Err(nix::errno::Errno::EINTR) => continue,
            Ok(1) if fds[0].revents()?.contains(PollFlags::POLLIN) => {}
            _ => break,
        }
        let n = nix::unistd::read(stdin.as_raw_fd(), &mut buf).ok()?;
        if n == 0 {
            break;
        }
        input.extend_from_slice(&buf[..n]);
        if let Some(position) = take_cursor_report(input) {
            return Some(position);
        }
    }
    None
}

#[cfg(feature = "client")]
fn take_cursor_report(input: &mut Vec<u8>) -> Option<(u16, u16)> {
    let (range, position) = input.windows(2).enumerate().find_map(|(start, prefix)| {
        if prefix != b"\x1b[" {
            return None;
        }
        let rest = &input[start + 2..];
        let end = rest
            .iter()
            .position(|b| !b.is_ascii_digit() && *b != b';')?;
        if rest[end] != b'R' {
            return None;
        }
        let (row, col) = std::str::from_utf8(&rest[..end]).ok()?.split_once(';')?;
        let (row, col) = (row.parse::<u16>().ok()?, col.parse::<u16>().ok()?);
        (row > 0 && col > 0).then_some((start..start + 3 + end, (row, col)))
    })?;
    input.drain(range);
    Some(position)
}

pub(super) async fn watch_size(bus: &EventBus) {
    let mut sig = match signal(SignalKind::window_change()) {
        Ok(s) => s,
        Err(e) => {
            log::error!("failed to install SIGWINCH handler: {e}");
            return;
        }
    };
    while sig.recv().await.is_some() {
        let (rows, cols) = super::get_terminal_size();
        bus.send_resize(rows, cols);
    }
}
