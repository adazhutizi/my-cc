

# my-cc

[中文](README.md)

`my-cc` runs programs such as Claude Code, vim, and htop in a PTY. The local terminal and browser share the same live session. In personal mode, the browser connects directly to the host. In enterprise mode, multiple workstations connect to one gateway.

## Features

- **Local + Web Dual-End Sync** — Operations on either end are visible in real-time on the other
- **Multi-Client** — Supports simultaneous connections from multiple browsers
- **Output Replay** — Restores the terminal screen for new clients via raw PTY output logs upon connection
- **Resumable Transfer** — Resumes from the last received position upon reconnection, avoiding redundant replays (e.g., iOS background switching scenarios)
- **Adaptive Resizing** — Automatically syncs resize events from either the local terminal or Web end
- **Proportional Scaling** — Web client scales the terminal display proportionally to the actual browser width, ensuring consistency across desktop and mobile
- **Mobile Shortcuts** — Web client displays common shortcut buttons like Esc, Tab, Shift+Tab, arrow keys, and `/` on mobile devices
- **Keyboard Avoidance** — The terminal and shortcuts fit the space above the mobile keyboard
- **Token Authentication** — Optional WebSocket connection authentication
- **Auto-Reconnection** — Exponential backoff retry for Web clients upon disconnection

![Demo](docs/imgs/demo.png)

## Quick Start

Run `cargo install --locked --path .` from the repository root to install the `my-cc` client.

```bash
# Build
cargo build --release

# Proxy run shell (default command)
my-cc

# Proxy run Claude Code
my-cc claude

# Specify port and authentication
my-cc --port 9090 --token mysecret

# Run with arguments
my-cc -- vim /path/to/file
```

In personal mode, open `http://localhost:8080` in a browser to view the synchronized terminal.

When using a token, include it as a query parameter: `http://localhost:8080?token=mysecret`

### Linux AMD64 packages

On x86-64 Linux, including Linux distributions running under WSL, choose a package based on the libraries available on the host.

| Archive | When to use it |
|---|---|
| `my-cc-linux-amd64.tar.gz` | The smaller standard build uses system libraries including glibc and OpenSSL 3. |
| `my-cc-linux-amd64-static.tar.gz` | Use the static build if those libraries are missing or difficult to install. |

Run these commands in the directory containing the archive. For the standard build, omit `-static` from the filename.

```sh
tar -xzf my-cc-linux-amd64-static.tar.gz
./my-cc claude
```

### Stray text at the left edge when scrolling on Windows

If Claude Code or another terminal program leaves old text at the start of a line after scrolling or a partial redraw, update `my-cc.exe` and restart the session. The fix applies only to the local Windows terminal. You can leave the gateway and web client unchanged.

If you launch WSL with `my-cc wsl` on Windows, update the Windows client. The Linux build running inside WSL uses a Unix PTY, as do native Linux and macOS clients. These clients need no update for this issue.

## Startup mode

`my-cc` selects one mode per process. The `--mode` flag takes precedence over the top-level TOML field `mode`. A missing file or omitted field defaults to `personal`, including files containing saved gateway credentials.

```sh
my-cc --mode personal
my-cc --mode enterprise --config gateway.toml
```

Personal mode starts a local web server. To make enterprise mode the default, initialize the client once with your gateway's domain, then start a terminal.

```sh
my-cc --init gateway.example.com
my-cc
```

`--init` creates `gateway.toml` with the enterprise mode, gateway address, and a random personal key, then exits. A bare domain uses HTTPS. For a direct HTTP connection, use `my-cc --init http://gateway.example.com:8080`. Running initialization again for the same gateway preserves your key. If a different configuration already exists, the command prints its path so you can edit it. You can also configure the same personal key manually on multiple devices.

```toml
mode = "enterprise"
gateway_url = "http://gateway.example.com:8080"
personal_key = "<your own random key, 32 to 512 printable ASCII characters>"
```

On macOS and Linux, initialization and startup both use `~/.config/my-cc/gateway.toml` by default. When `XDG_CONFIG_HOME` is an absolute path, both use `$XDG_CONFIG_HOME/my-cc/gateway.toml`. Only the owner can access the newly created configuration directory and key file. Windows uses `%APPDATA%\my-cc\gateway.toml` by default. On all platforms, `--config` takes precedence over `MCC_CONFIG`, which overrides the default.

### Start my-cc with your terminal

Set `my-cc --autostart first` as your terminal profile’s startup command (for example, **Command line** in a Windows Terminal profile), or invoke it directly from your interactive shell’s startup file. When the shell started by `my-cc` runs the command again, it returns silently so the shell can finish loading its configuration.

| Startup command | Enterprise terminal QR code |
|---|---|
| `my-cc --autostart always` | Wait up to one second for the scan link at startup and display its code when available. This is also the default for bare `--autostart`. |
| `my-cc --autostart never` | Skip the startup code. Run `my-cc --qr auto` to display it later. |
| `my-cc --autostart first` | Show the code if no other `my-cc` process is running locally. After all such processes exit, the next launch qualifies again. |

Only `first` checks local processes, and only when the terminal can display a startup code. The client configuration or `--mode` still selects personal or enterprise mode.

### Mobile access and session switching

- **Open and bookmark a terminal.** Scanning a QR code opens the terminal that displayed it. Anyone with the complete link can view and operate all online terminals registered with the same personal key. The browser keeps the original `/#scan/…` address when you switch terminals. The bookmark works while the original terminal is online and its key is valid.
- **Show the QR code again.** Run `my-cc --qr auto` inside the enterprise terminal or one of its child shells to display that session’s original QR code on the workstation. From a separate terminal, run `my-cc --qr` to choose an online session by number.
- **Recover the original link on your phone.** If the phone only has an older process URL or the login page, enter the personal key used to start the terminal and tap **找回扫码链接** (Recover scan link). Choose a terminal if prompted.
- **Open and switch terminals.** In **我的进程** (My processes), tap an online session’s name, starting folder, status, or the empty space on its card to open that terminal. Once inside, tap a session name above the bottom status bar to switch terminals. The strip hides while the keyboard is open or reading mode is active.
- **Find a session by its starting folder.** After updating the gateway and workstation client, open **我的进程** (My processes) to see the starting folder beneath each new session’s name. If you launch `my-cc` from `/work/api`, the client sends only `api` to the gateway. The list still shows `api` after you change directories or reconnect.
- **Tell sessions with the same title apart.** Tap **重命名** (Rename) on the card to edit the name from the list. Once you save, browsers signed in with the same key show the custom name even when the terminal changes its title or reconnects. Clear the name and save to follow the current terminal title again.
- **Clear offline sessions.** My processes lists online sessions first and groups sessions by device. Offline records are kept for up to 24 hours. Tap **删除** (Delete) beside one session or **清除全部离线会话** (Clear all offline sessions). Clearing a record also clears its custom name. The terminal reappears in the list when it reconnects.

Administrators can run the gateway with Node.js 24+ and pnpm or start a single HTTP container with its defaults. The in-memory gateway groups terminals by personal key. Behind a reverse proxy, it reads the client IP and public address from forwarding headers automatically. Multiple instances can share state through Redis. [Gateway setup guide](enterprise/README.md) · [Docker deployment](enterprise/README.md#docker)

By default, any source IP can register up to 20 online terminals at a time. Set `GATEWAY_REGISTRATION_IP_ALLOWLIST` to restrict registration to specific IPv4 or IPv6 networks, and `GATEWAY_MAX_SESSIONS_PER_IP` to change the limit. Terminals behind the same public IP share the limit across personal keys. Phones can still scan a QR code from outside the allowlist, and browser tabs do not count toward the limit. [Registration settings and example](enterprise/README.md#终端注册来源与并发数)

## Terminal focus and task notifications

Programs such as Claude Code and Codex can send a terminal bell (BEL) or an OSC notification when a task finishes or needs input. If you are viewing that session, its terminal page briefly shows **终端需要关注** (Terminal needs attention). After a reconnect, only new alerts appear.

`my-cc` respects Claude Code's notification channel and timing. With the default `auto` channel, Claude Code decides whether to send an alert based on the terminal it detects. Even after a turn finishes, a background enterprise tab shows a red dot only when it receives a bell or an OSC notification. [Claude Code notification settings](https://code.claude.com/docs/en/settings-reference#preferrednotifchannel)

- **Personal mode.** The program follows the focus of the terminal window on your computer. It uses that window's focus state to decide when to notify you even while you view or operate the session in a browser.
- **Enterprise mode.** When you switch from session A to B in the gateway, programs that enabled focus reporting receive a focus-out event in A and a focus-in event in B, even if A is still the frontmost window on your computer. An alert from A puts a red dot on its session tab. Viewing A clears the dot. If you return to A on your computer, your first keystroke restores focus before the program receives the key.

To receive system notifications when the page is in the background or its window loses focus, open it over HTTPS or on `localhost` in a browser that supports notifications. Click **启用通知** (Enable notifications) in the terminal status bar and grant permission. In-page alerts and session dots work without notification permission.

## CLI Arguments

| Argument | Default | Description |
|------|--------|------|
| `command` | `$SHELL` (`powershell` on Windows) | Command to proxy and run |
| `args...` | None | Command arguments (passed after `--`) |
| `--mode` | Configured `mode`, otherwise `personal` | Select `personal` or `enterprise` for this run |
| `--config` | `MCC_CONFIG` or `my-cc/gateway.toml` in the user config directory | Client configuration file |
| `--init <gateway>` | Off | Create an enterprise config and personal key. Can be used with `--config`. |
| `--qr` | Off | Display the QR code for an online enterprise terminal. Can be used with `--config`. |
| `--qr auto` | Off | Display the enclosing enterprise session’s QR code using its existing gateway connection. |
| `--autostart [always\|never\|first]` | Off | Start with the terminal, return immediately inside a managed session, and select a startup QR policy. |
| `--port` | `8080` | Personal web server port |
| `--token` | None | Personal WebSocket authentication token |

## Architecture

The diagram shows personal mode. Enterprise mode shares the same PTY and browser terminal page and forwards the terminal stream through the gateway. [Gateway architecture and protocol](enterprise/architecture.md)

```
                    ┌──────────────────┐
                    │   my-cc (Rust)   │
                    │                  │
                    │  ┌─── PTY ────┐  │
                    │  │  Reader    │  │
                    │  │  Writer    │  │
                    │  └─────┬──────┘  │
                    │        │         │
                    │  ┌─ Event Bus ─┐  │
                    │  │ broadcast   │  │
                    │  │   output    │  │
                    │  │   resize    │  │
                    │  │ mpsc input  │  │
                    │  └──┬───┬───┬──┘  │
                    │     │   │   │     │
                    │  ┌──┘     ┌─┘┐   │
                    │  │        │  │   │
                    │  Local   Web │
                    │  Terminal  Server│
                    └──────────────────┘
                         ↕        ↕
                    Local Terminal  Web Client
```

- **PTY Manager** — `portable-pty` creates the pseudo-terminal, with a dedicated thread handling blocking I/O; on Windows, non-native executables (`.ps1`, `.cmd`, `.bat`) are wrapped with `powershell -NoLogo -Command` for execution, ensuring command parsing follows PowerShell precedence
- **Event Bus** — Tokio channels: `broadcast` distributes output, `mpsc` merges input, and retains recent PTY output for Web client replay
- **Network Server** — `hyper` serves static HTTP pages + `hyper-tungstenite` handles WebSocket connections
- **Web Frontend** — `xterm.js` renders the terminal, communicating via a binary WebSocket protocol; maintains the server PTY's rows/cols while proportionally scaling the display to available browser width, and provides shortcut buttons on mobile
- **Terminal** — Unix listens for window changes via `SIGWINCH`. Windows polls for window changes and enables VT input and output during interactive sessions. VT input preserves key sequences such as Esc and Shift+Tab. With `DISABLE_NEWLINE_AUTO_RETURN` enabled, a bare line feed (LF) from ConPTY moves the cursor down in the same column. This keeps text within the area that subsequent partial erases clear. The client restores the original output mode on exit.

### Binary WebSocket Protocol

The server and Web client communicate using a binary protocol with the format `[1-byte type][payload]`:

| Type | Value | Direction | Payload | Description |
|------|----|------|---------|------|
| Output | `0x01` | S→C | `[seq u64 BE][data]` | PTY output, carries a sequence number for resumable transfer |
| Input | `0x02` | C→S | `[data]` | User input |
| Resize | `0x03` | Bidirectional | `[rows u16 BE][cols u16 BE]` | Window size change |
| Mouse | `0x05` | C→S | — | Mouse events (reserved) |
| FeatureToggle | `0x06` | C→S | — | Feature toggle (reserved) |
| Ping | `0x07` | C→S | — | Heartbeat |
| Pong | `0x08` | S→C | — | Heartbeat reply |
| ReplayEnd | `0x09` | S→C | — | Replay complete, client can resume input |
| ReplayMode | `0x0A` | S→C | `[mode u8]` | Replay mode: `0`=incremental resume, `1`=full replay |
| Focus | `0x0B` | C→S | `[focused u8]` | Explicit enterprise session switch, 0 for blur and 1 for focus |
| Attention | `0x0C` | S→C | `[seq u64 BE]` | Live enterprise notification with a per-session sequence number |

### Web Recovery & Scaling

When a new Web client connects, the server first sends the current PTY dimensions, then replays the recent raw PTY output log. The browser parses the same terminal output stream via `xterm.js`, minimizing character ghosting or layout discrepancies.

**Resumable Transfer**: The client maintains the sequence number (`seq`) of the last received output. Upon reconnection, it informs the server via the `lastSeq` URL parameter. The server only replays new data after that `seq`, avoiding full duplicates. If the cached log has been evicted (making continuation from that `seq` impossible), it automatically falls back to a full replay. This mechanism is particularly effective for iOS background switching, brief network interruptions, etc.

The Web client does not change the PTY's logical columns based on browser width. Instead, it maintains the server PTY's `rows/cols` and applies CSS proportional scaling to `xterm`'s actual rendering area:

- Width adjusts to fit the available browser width, allowing both zooming in and out
- Desktop and mobile use the same scaling logic

### Mobile Operations

In a regular shell, the browser and the terminal on your computer receive the same output and keep independent scroll positions. You can swipe up or down with one finger to read earlier output on your phone while the computer continues to show new output. Scroll back to the bottom on your phone to catch up. This works the same way in personal and enterprise modes.

When a full-screen program handles the mouse wheel, swiping vertically on your phone sends wheel input to the running program. If the program changes pages or redraws the screen, both terminals show the result.

Tap **阅读模式** (Reading mode) at the far right of the status bar to enlarge the live terminal while preserving the server grid. Swipe horizontally to pan the local viewport. A slow vertical drag takes at least 40 pixels to trigger a scroll step. Fast swipes send a limited number of wheel events per touch update. Tap **返回终端** (Return to terminal) to restore the fitted view.

Tap the Web terminal to bring up the keyboard, then start dictation from the keyboard. When iOS revises part of a longer phrase, the terminal removes the old text and inserts the correction.

The mobile Web client displays a shortcut bar below the terminal to compensate for the soft keyboard's lack of terminal control keys. It currently includes:

- `Esc`, `Tab`, `Shift+Tab`
- `Ctrl+C`, `Ctrl+D`, `Ctrl+O`
- `Enter`
- `Shift`, `Ctrl`, and `Opt` modifiers
- `!`, `@`, `#`, `/`, `,`, and `.` (`/` is useful for slash commands)
- Up, Down, Left, Right arrow keys
- A toggle for half-width and full-width punctuation

These buttons send input bytes or terminal control sequences to the PTY over WebSocket. When the keyboard opens, the terminal layout follows the visible viewport to keep the shortcuts accessible.

## Project Structure

```
src/
├── main.rs        # CLI entry point, component wiring
├── lib.rs         # Module re-exports, for integration tests
├── protocol.rs    # Binary message protocol encoding/decoding
├── bus.rs         # Event bus
├── pty.rs         # PTY management
├── session.rs     # Terminal session and replay shared by both modes
├── client/        # Mode selection, gateway connection, and QR codes
├── terminal/      # Local terminal control
│   ├── mod.rs     # raw mode, local terminal forwarding
│   ├── signals.rs # Enterprise session titles, focus reports, and alerts
│   ├── unix.rs    # SIGWINCH window change listening
│   └── windows.rs # Window size polling and Windows VT input and output modes
└── server.rs      # HTTP + WebSocket server
static/
├── index.html     # xterm.js page shared by both modes
├── terminal-viewport.js  # Mobile keyboard and viewport layout
├── terminal-notifications.js  # Browser notification permission and background alerts
└── notification-worker.js     # Show notifications and handle clicks via a service worker
enterprise/gateway/       # Node.js gateway and process directory UI
deploy/gateway/           # Gateway Dockerfile
tests/
├── ime_input.html # Browser input method regression tests
├── linked.rs      # End-to-end PTY and gateway test
├── test_protocol.rs
└── test_bus.rs
```

## Development

```bash
# Run tests only
cargo test

# Run in development mode
cargo run -- /bin/sh
```

To run the browser input method regression tests, run `python -m http.server 8000 --bind 127.0.0.1` from the repository root and open `http://127.0.0.1:8000/tests/ime_input.html`. The page shows `PASS` when the dictation, text replacement, backspace, and composition tests pass.

## Dependencies

- [tokio](https://tokio.rs) — Async runtime
- [portable-pty](https://docs.rs/portable-pty) — Cross-platform PTY
- [hyper](https://hyper.rs) + [hyper-tungstenite](https://docs.rs/hyper-tungstenite) — HTTP/WebSocket server
- [xterm.js](https://xtermjs.org) — Browser terminal rendering
- [clap](https://docs.rs/clap) — CLI argument parsing
- [windows-sys](https://docs.rs/windows-sys) — Windows console VT input and output modes

## License

MIT
