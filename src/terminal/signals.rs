use tokio::sync::watch;
use vte::{Params, Parser, Perform};

const FOCUS_IN: &[u8] = b"\x1b[I";
const FOCUS_OUT: &[u8] = b"\x1b[O";

#[derive(Clone, Default)]
pub(crate) struct SessionInfo {
    pub version: u64,
    pub title: String,
    pub attention: u64,
}

pub(crate) struct SessionSignals {
    parser: Parser,
    state: State,
}

struct State {
    info: watch::Sender<SessionInfo>,
    focus_reporting: bool,
    restore_on_key: bool,
    attention: bool,
}

impl SessionSignals {
    pub fn new() -> (Self, watch::Receiver<SessionInfo>) {
        let (info, rx) = watch::channel(SessionInfo::default());
        let state = State {
            info,
            focus_reporting: false,
            restore_on_key: false,
            attention: false,
        };
        (
            Self {
                parser: Parser::new(),
                state,
            },
            rx,
        )
    }

    pub fn observe(&mut self, bytes: &[u8]) {
        self.parser.advance(&mut self.state, bytes);
        if std::mem::take(&mut self.state.attention) {
            self.state.info.send_modify(|info| {
                info.attention += 1;
                info.version += 1;
            });
        }
    }

    pub fn web_focus(&mut self, focused: bool) -> Option<&'static [u8]> {
        if !self.state.focus_reporting {
            return None;
        }
        self.state.restore_on_key = !focused;
        Some(if focused { FOCUS_IN } else { FOCUS_OUT })
    }

    pub fn local_input(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut offset = 0;
        while self.state.restore_on_key && offset < bytes.len() {
            let rest = &bytes[offset..];
            if rest.starts_with(FOCUS_IN) {
                self.state.restore_on_key = false;
            } else if rest.starts_with(FOCUS_OUT) {
                offset += FOCUS_OUT.len();
            } else if let Some(len) = terminal_reply_len(rest) {
                offset += len;
            } else {
                self.state.restore_on_key = false;
                return [
                    &bytes[..offset],
                    FOCUS_IN,
                    crate::pty::rewrite_lone_esc(rest),
                ]
                .concat();
            }
        }
        bytes.to_vec()
    }
}

fn terminal_reply_len(bytes: &[u8]) -> Option<usize> {
    if bytes.starts_with(b"\x1b]") || bytes.starts_with(b"\x1bP") {
        return bytes.iter().enumerate().find_map(|(i, &b)| {
            (b == 7 || (b == b'\\' && i > 0 && bytes[i - 1] == 0x1b)).then_some(i + 1)
        });
    }
    let csi = bytes.strip_prefix(b"\x1b[")?;
    let end = csi.iter().position(|b| (0x40..=0x7e).contains(b))?;
    matches!(csi[end], b'R' | b'c' | b'n' | b'y').then_some(3 + end)
}

impl Perform for State {
    fn execute(&mut self, byte: u8) {
        if byte == 7 {
            self.attention = true;
        }
    }

    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], ignore: bool, action: char) {
        if !ignore && intermediates == b"!" && action == 'p' {
            self.focus_reporting = false;
            self.restore_on_key = false;
        }
        if !ignore
            && intermediates == b"?"
            && matches!(action, 'h' | 'l')
            && params.iter().any(|p| p == [1004])
        {
            self.focus_reporting = action == 'h';
            if !self.focus_reporting {
                self.restore_on_key = false;
            }
        }
    }

    fn esc_dispatch(&mut self, intermediates: &[u8], ignore: bool, byte: u8) {
        if !ignore && intermediates.is_empty() && byte == b'c' {
            self.focus_reporting = false;
            self.restore_on_key = false;
        }
    }

    fn osc_dispatch(&mut self, params: &[&[u8]], _: bool) {
        match params {
            [b"0" | b"2", rest @ ..] => {
                let raw = rest.join(&b';');
                let title: String = String::from_utf8_lossy(&raw)
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(128)
                    .collect();
                self.info.send_if_modified(|info| {
                    if info.title == title {
                        return false;
                    }
                    info.title = title;
                    info.version += 1;
                    true
                });
            }
            // Numeric OSC 9 subcommands include ConEmu progress updates.
            [b"9", first, ..] if !first.is_empty() && !first.iter().all(u8::is_ascii_digit) => {
                self.attention = true
            }
            [b"777", b"notify", ..] => self.attention = true,
            [b"99", metadata, ..]
                if metadata.split(|b| *b == b':').all(|p| {
                    p != b"d=0" && (!p.starts_with(b"p=") || matches!(p, b"p=title" | b"p=body"))
                }) =>
            {
                self.attention = true
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_and_notification_terminators_are_not_bells() {
        let (mut s, rx) = SessionSignals::new();
        for part in [b"\x1b]2;work;".as_slice(), b"notes\x1b", b"\\"] {
            s.observe(part);
        }
        assert_eq!(rx.borrow().title, "work;notes");
        s.observe(b"\x1b]0;\x07\x1b]9;4;1;50\x07\x1b]99;i=1:d=0;partial\x07");
        assert_eq!(rx.borrow().title, "");
        assert_eq!(rx.borrow().attention, 0);
        for (i, message) in [
            b"\x07".as_slice(),
            b"\x1b]9;done\x07",
            b"\x1b]777;notify;t;b\x07",
            b"\x1b]99;i=1:p=body;done\x1b\\",
        ]
        .iter()
        .enumerate()
        {
            for byte in message.iter() {
                s.observe(std::slice::from_ref(byte));
            }
            assert_eq!(rx.borrow().attention, i as u64 + 1);
        }
    }

    #[test]
    fn only_opted_in_programs_receive_focus_and_first_local_key_reclaims_it() {
        let (mut s, _) = SessionSignals::new();
        assert_eq!(s.web_focus(false), None);
        s.observe(b"\x1b[?1;10");
        s.observe(b"04h");
        assert_eq!(s.web_focus(false), Some(FOCUS_OUT));
        assert_eq!(s.local_input(b"\x1b[2;3R"), b"\x1b[2;3R");
        assert_eq!(
            s.local_input(b"\x1b[O\x1b[2;3Rx"),
            b"\x1b[O\x1b[2;3R\x1b[Ix"
        );
        assert_eq!(s.local_input(b"y"), b"y");
        s.web_focus(false);
        assert_eq!(s.local_input(b"\x1b[Ia"), b"\x1b[Ia");
        assert_eq!(s.local_input(b"b"), b"b");
        s.web_focus(false);
        s.observe(b"\x1b[?1004l");
        assert_eq!(s.local_input(b"a"), b"a");
        assert_eq!(s.web_focus(true), None);
        s.observe(b"\x1b[?1004h\x1b[!p");
        assert_eq!(s.web_focus(true), None);
    }
}
