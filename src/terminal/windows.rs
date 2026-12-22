use tokio::time::{Duration, MissedTickBehavior};
use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Console::{
    GetConsoleMode, GetStdHandle, SetConsoleMode, DISABLE_NEWLINE_AUTO_RETURN,
    ENABLE_PROCESSED_OUTPUT, ENABLE_VIRTUAL_TERMINAL_INPUT, ENABLE_VIRTUAL_TERMINAL_PROCESSING,
    STD_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};

use crate::bus::EventBus;

const POLL_INTERVAL: Duration = Duration::from_millis(250);

#[cfg(feature = "client")]
pub(super) fn cursor_position() -> Option<(u16, u16)> {
    use windows_sys::Win32::System::Console::{
        GetConsoleScreenBufferInfo, CONSOLE_SCREEN_BUFFER_INFO,
    };
    let mut screen = CONSOLE_SCREEN_BUFFER_INFO::default();
    if unsafe { GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), &mut screen) } == 0 {
        return None;
    }
    // The Windows coordinates include scrollback. VT addresses the visible window, from 1.
    let window = screen.srWindow;
    let cursor = screen.dwCursorPosition;
    let row = cursor.Y.clamp(window.Top, window.Bottom) - window.Top;
    let col = cursor.X.clamp(window.Left, window.Right) - window.Left;
    Some((row as u16 + 1, col as u16 + 1))
}

pub(super) async fn watch_size(bus: &EventBus) {
    let mut interval = tokio::time::interval(POLL_INTERVAL);
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);

    let mut last = super::get_terminal_size();
    loop {
        interval.tick().await;
        let cur = super::get_terminal_size();
        if cur != last {
            last = cur;
            let (rows, cols) = cur;
            bus.send_resize(rows, cols);
        }
    }
}

pub(super) struct ModeGuard {
    handle: HANDLE,
    original_mode: u32,
}

impl Drop for ModeGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = SetConsoleMode(self.handle, self.original_mode);
        }
    }
}

pub(super) fn enable_virtual_terminal() -> std::io::Result<[ModeGuard; 2]> {
    let input = enable_mode(STD_INPUT_HANDLE, ENABLE_VIRTUAL_TERMINAL_INPUT)?;
    // ConPTY uses bare LF to move down without changing columns. An implicit
    // CR would put text at the left edge, outside subsequent partial erases.
    let output = enable_mode(
        STD_OUTPUT_HANDLE,
        ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING | DISABLE_NEWLINE_AUTO_RETURN,
    )?;
    Ok([input, output])
}

fn enable_mode(stream: STD_HANDLE, flags: u32) -> std::io::Result<ModeGuard> {
    unsafe {
        let handle = GetStdHandle(stream);
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }

        let mut original_mode = 0;
        if GetConsoleMode(handle, &mut original_mode) == 0 {
            return Err(std::io::Error::last_os_error());
        }

        let new_mode = original_mode | flags;
        if SetConsoleMode(handle, new_mode) == 0 {
            return Err(std::io::Error::last_os_error());
        }

        Ok(ModeGuard {
            handle,
            original_mode,
        })
    }
}
