use anyhow::{bail, ensure, Context, Result};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use qrcode::{render::unicode::Dense1x2, QrCode};
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[test]
fn automatic_qr_without_a_parent_does_not_prompt() {
    let output = Command::new(env!("CARGO_BIN_EXE_my-cc"))
        .args(["--qr", "auto"])
        .env_remove("MCC_QR_SESSION")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains("企业终端"), "{error}");
    assert!(!error.contains("选择终端编号"));
}

#[test]
fn autostart_in_a_managed_shell_returns_before_loading_config() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let invalid = dir.path().join("gateway.toml");
    std::fs::write(&invalid, "[")?;
    for policy in [None, Some("always"), Some("never"), Some("first")] {
        let output = Command::new(env!("CARGO_BIN_EXE_my-cc"))
            .arg("--autostart")
            .args(policy)
            .arg("--config")
            .arg(&invalid)
            .env("MCC_QR_SESSION", "unavailable")
            .output()?;
        assert!(output.status.success());
        assert!(output.stdout.is_empty() && output.stderr.is_empty());
    }
    Ok(())
}

// The Node fixture starts a private gateway and checks the actual browser protocol.
#[test]
#[ignore = "requires Node and pnpm --dir enterprise/gateway install && run build"]
fn real_terminal_and_scan() -> Result<()> {
    for (cols, rows, shell_lines) in [(150, 64, 4), (32, 70, 6), (32, 24, 12), (80, 30, 0)] {
        check_terminal(cols, rows, shell_lines, false, None).with_context(|| {
            format!("terminal {cols}x{rows}, {shell_lines} preceding shell lines")
        })?;
    }
    check_terminal(100, 40, 0, true, None)
        .context("gateway unavailable until after the child paints")?;
    check_terminal(100, 40, 0, false, Some("never")).context("manual QR after a quiet startup")
}

fn terminal_output(mut cmd: CommandBuilder) -> Result<String> {
    cmd.env_remove("MCC_QR_SESSION");
    let pair = native_pty_system().openpty(PtySize {
        rows: 80,
        cols: 150,
        pixel_width: 0,
        pixel_height: 0,
    })?;
    let mut child = pair.slave.spawn_command(cmd)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let mut chunk = [0; 4096];
        while let Ok(n) = reader.read(&mut chunk) {
            if n == 0 {
                break;
            }
            if chunk[..n].windows(4).any(|s| s == b"\x1b[6n") {
                let _ = writer.write_all(b"\x1b[1;1R");
                let _ = writer.flush();
            }
            bytes.extend_from_slice(&chunk[..n]);
        }
        let _ = tx.send(bytes);
    });
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            ensure!(status.success(), "terminal command failed");
            break;
        }
        if start.elapsed() > Duration::from_secs(10) {
            let _ = child.kill();
            let _ = child.wait();
            bail!("terminal command timed out");
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    drop(pair.master);
    let bytes = rx.recv_timeout(Duration::from_secs(3))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(windows)]
#[test]
fn conpty_line_feed_preserves_column() -> Result<()> {
    use my_cc::terminal::TerminalGuard;
    use windows_sys::Win32::System::Console::{
        GetConsoleMode, GetStdHandle, ReadConsoleOutputCharacterW, SetConsoleMode, COORD,
        DISABLE_NEWLINE_AUTO_RETURN, STD_OUTPUT_HANDLE,
    };

    // Run in a private console so the test can change modes and inspect the screen.
    const PROBE: &str = "MCC_TEST_CONPTY_LF";
    if std::env::var_os(PROBE).is_none() {
        let mut cmd = CommandBuilder::new(std::env::current_exe()?);
        cmd.args(["--exact", "conpty_line_feed_preserves_column"]);
        cmd.env(PROBE, "1");
        let output = terminal_output(cmd)?;
        ensure!(output.contains("screen checked"), "{output}");
        return Ok(());
    }

    let handle = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    let mut mode = 0;
    ensure!(unsafe { GetConsoleMode(handle, &mut mode) } != 0);
    let original = mode & !DISABLE_NEWLINE_AUTO_RETURN;
    ensure!(unsafe { SetConsoleMode(handle, original) } != 0);
    let guard = TerminalGuard::enter_raw_mode()?;
    // ConPTY emits bare LF for a move down at the same column. A later
    // erase from column 6 must leave no text at the left edge.
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(b"\x1b[2J\x1b[H  new\nghost\x1b[2;6H\x1b[K\r\nnext")?;
    stdout.flush()?;
    for (row, expected) in [(0, "  new"), (1, "     "), (2, "next ")] {
        let mut cells = [0; 5];
        let mut read = 0;
        let start = COORD { X: 0, Y: row };
        let ok =
            unsafe { ReadConsoleOutputCharacterW(handle, cells.as_mut_ptr(), 5, start, &mut read) };
        ensure!(ok != 0 && read == 5);
        assert_eq!(String::from_utf16(&cells)?, expected, "row {row}");
    }
    drop(guard);
    ensure!(unsafe { GetConsoleMode(handle, &mut mode) } != 0);
    ensure!(mode == original);
    stdout.write_all(b"screen checked\r\n")?;
    Ok(())
}

fn check_reprinted_qr(config: &str, expected: &str) -> Result<()> {
    let mut cmd = CommandBuilder::new(env!("CARGO_BIN_EXE_my-cc"));
    cmd.args(["--config", config, "--qr"]);
    let text = terminal_output(cmd)?;
    ensure!(
        !text.contains("http://") && !text.contains("/#scan/"),
        "QR command printed the link"
    );
    compare_qr(&text, expected)
}

fn compare_qr(mut text: &str, expected: &str) -> Result<()> {
    for row in expected.lines().map(str::trim).filter(|s| !s.is_empty()) {
        text = text
            .split_once(row)
            .context("QR differs from the running terminal")?
            .1;
    }
    Ok(())
}

fn check_terminal(
    cols: u16,
    rows: u16,
    shell_lines: u16,
    late_gateway: bool,
    startup: Option<&str>,
) -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let fixture = root.join("enterprise/gateway/test/linked.mjs");
    let mut command = Command::new("node");
    command.arg(&fixture);
    if late_gateway {
        command.arg("--late-gateway");
    }
    let manual_qr = late_gateway || startup == Some("never");
    if manual_qr {
        command.arg("--manual-qr");
    }
    let mut node = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let result = (|| -> Result<()> {
        let mut stdout = BufReader::new(node.stdout.take().unwrap());
        let mut path = String::new();
        stdout.read_line(&mut path)?;
        let mut cmd = CommandBuilder::new("node");
        cmd.cwd(fixture.parent().unwrap());
        cmd.env_remove("MCC_QR_SESSION");
        cmd.env("RUST_LOG", "trace");
        cmd.arg(&fixture);
        cmd.arg("--shell");
        cmd.arg(shell_lines.to_string());
        cmd.arg(env!("CARGO_BIN_EXE_my-cc"));
        if let Some(policy) = startup {
            cmd.args(["--autostart", policy]);
        }
        cmd.arg("--config");
        cmd.arg(path.trim());
        cmd.arg("--");
        cmd.arg("node");
        cmd.arg(fixture.to_str().unwrap());
        cmd.arg("--child");
        cmd.arg(env!("CARGO_BIN_EXE_my-cc"));
        let pair = native_pty_system().openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        let mut agent = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);
        let mut output = pair.master.try_clone_reader()?;
        let mut input = pair.master.take_writer()?;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0; 4096];
            let mut lines = Vec::new();
            let mut markers = ["MCC-READY", "confirmed:ONE", "confirmed:THREE"]
                .into_iter()
                .peekable();
            while let Ok(n) = output.read(&mut buf) {
                if n == 0 {
                    break;
                }
                // ConPTY asks before the shell runs. On Unix the launcher asks
                // after the shell has printed its lines and before drawing the QR.
                if buf[..n].windows(4).any(|s| s == b"\x1b[6n") {
                    #[cfg(windows)]
                    let _ = input.write_all(b"\x1b[1;1R");
                    #[cfg(unix)]
                    if shell_lines > 0 {
                        let _ = write!(input, "early-input\r\x1b[{};1R", shell_lines + 1);
                    }
                    let _ = input.flush();
                }
                if markers.peek().is_none() {
                    continue;
                }
                lines.extend_from_slice(&buf[..n]);
                while markers
                    .next_if(|marker| lines.windows(marker.len()).any(|s| s == marker.as_bytes()))
                    .is_some()
                {
                    if tx.send(lines.clone()).is_err() {
                        return;
                    }
                }
                if lines.len() > 256_000 {
                    break;
                }
            }
        });
        let checked = (|| -> Result<()> {
            rx.recv_timeout(Duration::from_secs(10))
                .context("child did not start")?;
            let mut capture_pipe = node.stdin.take().context("fixture stdin")?;
            if late_gateway {
                writeln!(capture_pipe, "local-ready")?;
                capture_pipe.flush()?;
            }
            let mut url = String::new();
            stdout.read_line(&mut url)?;
            let capture = rx
                .recv_timeout(Duration::from_secs(25))
                .context("did not receive the terminal output")?;
            let text = String::from_utf8_lossy(&capture);
            ensure!(
                !text.contains("http://")
                    && !text.contains("/#scan/")
                    && !text.contains("扫码打开当前终端"),
                "launcher printed text alongside the QR"
            );
            let qr = QrCode::new(url.trim())?.render::<Dense1x2>().build();
            ensure!(
                text.contains('█') != manual_qr,
                "unexpected startup QR state"
            );
            #[cfg(unix)]
            if shell_lines > 0 {
                ensure!(
                    text.contains("confirmed:EARLY-INPUT"),
                    "lost input during cursor query"
                );
            }
            if manual_qr {
                check_reprinted_qr(path.trim(), &qr)?;
                // The original launcher is still running, independently of these two terminals.
                for (policy, expect_qr) in [("first", false), ("always", true)] {
                    let mut sibling = CommandBuilder::new(env!("CARGO_BIN_EXE_my-cc"));
                    sibling.args([
                        "--autostart",
                        policy,
                        "--config",
                        path.trim(),
                        "--",
                        "echo",
                        "AUTOSTART-OK",
                    ]);
                    let output = terminal_output(sibling)?;
                    ensure!(
                        output.contains("AUTOSTART-OK") && output.contains('█') == expect_qr,
                        "unexpected QR for {policy}"
                    );
                }
            } else if qr.lines().next().unwrap().chars().count() <= usize::from(cols) {
                compare_qr(&text, &qr)?;
            }
            // Compare the host screen with the browser's xterm buffer in the fixture.
            // Preserve each QR cell's width without passing the credentials on.
            serde_json::to_writer(
                &mut capture_pipe,
                &serde_json::json!({ "cols": cols, "rows": rows, "trace": text.replace(['█', '▀', '▄'], " ") }),
            )?;
            writeln!(capture_pipe)?;
            drop(capture_pipe);
            let mut result = String::new();
            stdout.read_line(&mut result)?;
            if result.trim() != "verified" {
                bail!("gateway fixture failed");
            }
            let capture = rx.recv_timeout(Duration::from_secs(5))?;
            let trace = String::from_utf8_lossy(&capture);
            let (_, running) = trace
                .split_once("MCC-READY")
                .context("missing child output")?;
            ensure!(
                !trace.contains("gateway:") && !trace.contains("后台重试"),
                "gateway printed a diagnostic"
            );
            if manual_qr {
                let (before, request) = running
                    .split_once("confirmed:TWO")
                    .context("missing second reply")?;
                let (reprint, after) = request
                    .split_once("confirmed:AUTO")
                    .context("missing automatic reprint")?;
                compare_qr(reprint, &qr)?;
                ensure!(
                    !before.contains(['█', '▀', '▄']) && !after.contains(['█', '▀', '▄']),
                    "unsolicited QR"
                );
            } else {
                ensure!(
                    !running.contains(['█', '▀', '▄']),
                    "a QR was printed after startup"
                );
            }
            Ok(())
        })();
        let _ = agent.kill();
        let _ = agent.wait();
        checked
    })();
    let _ = node.kill();
    let _ = node.wait();
    result
}
