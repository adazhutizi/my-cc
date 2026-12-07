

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

## Startup mode

`my-cc` selects one mode per process. The `--mode` flag takes precedence over the top-level TOML field `mode`. A missing file or omitted field defaults to `personal`, including files containing saved gateway credentials.

```sh
my-cc --mode personal
my-cc --mode enterprise --config gateway.toml
```

Personal mode starts a local web server. In enterprise mode, the workstation connects out to the gateway, where phones and browsers can reach the terminal. To make enterprise mode the default, save the following as the client's `gateway.toml`, using the address and personal key from your gateway administrator.

```toml
mode = "enterprise"
gateway_url = "http://gateway.example.com:8080"
personal_key = "<personal key issued by your administrator>"
```

The default path on Windows is `%APPDATA%\my-cc\gateway.toml`. On macOS and Linux it is `~/.config/my-cc/gateway.toml`, or `$XDG_CONFIG_HOME/my-cc/gateway.toml` when set. To override the path, use `--config` or the `MCC_CONFIG` environment variable. The flag takes precedence.

### Mobile access and session switching

- **Open and bookmark a terminal.** Scan the QR code displayed on the workstation at startup. The browser keeps the full `/#scan/…` address. Opening that bookmark works even after the browser loses its login, as long as the original process is online and the key is valid. Anyone with the complete link can operate that terminal.
- **Recover the original link.** If the phone only has an older process URL or the login page, enter the personal key used to start the terminal and tap **找回扫码链接** (Recover scan link). Choose a terminal if prompted. On the workstation, you can also run `my-cc --qr` in a separate terminal to display the same QR code again.
- **Switch terminals.** Sign in with your personal key at the gateway home page to see your processes across devices. On mobile, tap a terminal title in the tab strip above the bottom status bar. The strip hides while the keyboard is open or reading mode is active.

Administrators can run the gateway with Node.js 24+ and pnpm, or use the included Dockerfile to deploy a single HTTP gateway container. A standalone gateway keeps its state in memory. Multiple instances can share state through Redis. [Gateway setup guide](enterprise/README.md) · [Docker deployment](enterprise/README.md#docker)

## CLI Arguments

| Argument | Default | Description |
|------|--------|------|
| `command` | `$SHELL` (`powershell` on Windows) | Command to proxy and run |
| `args...` | None | Command arguments (passed after `--`) |
| `--mode` | Configured `mode`, otherwise `personal` | Select `personal` or `enterprise` for this run |
| `--config` | `MCC_CONFIG` or `my-cc/gateway.toml` in the user config directory | Client configuration file |
| `--qr` | Off | Display the QR code for an online enterprise terminal. Can be used with `--config`. |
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
- **Terminal** — Cross-platform terminal control: Unix listens for window changes via `SIGWINCH`; Windows polls for window changes and enables VT input to preserve terminal key sequences like Esc and Shift+Tab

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
│   ├── unix.rs    # SIGWINCH window change listening
│   └── windows.rs # Polling for window changes, enables Windows VT input
└── server.rs      # HTTP + WebSocket server
static/
├── index.html     # xterm.js page shared by both modes
└── terminal-viewport.js  # Mobile keyboard and viewport layout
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
- [windows-sys](https://docs.rs/windows-sys) — Windows console VT input mode

## License

MIT
