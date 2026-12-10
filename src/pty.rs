use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use tokio::sync::{mpsc, oneshot};

use crate::bus::EventBus;

/// Windows ConPTY 的输入状态机会把单独的 ESC(0x1b) 当作未完成的转义序列挂起，
/// 导致 Web/移动端发送的标准 VT 单独 Esc 被吞掉。本地物理键盘经 VT-input 产出的
/// 是 win32-input-mode 完整序列（\x1b[27;...;_，27=VK_ESCAPE），ConPTY 能正确解析。
/// 这里把单独 ESC 改写成与之相同的完整按键序列（keydown + keyup），与本地键盘对齐。
#[cfg(windows)]
pub(crate) fn rewrite_lone_esc(data: &[u8]) -> &[u8] {
    if data == b"\x1b" {
        b"\x1b[27;1;27;1;32;1_\x1b[27;1;27;0;32;1_"
    } else {
        data
    }
}

#[cfg(not(windows))]
pub(crate) fn rewrite_lone_esc(data: &[u8]) -> &[u8] {
    data
}

pub struct PtyProcess {
    child: Mutex<Option<Box<dyn portable_pty::Child + Send>>>,
    killer: Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
}

impl PtyProcess {
    pub fn spawn(command: &str, args: &[String], rows: u16, cols: u16) -> Result<Self> {
        Self::spawn_with_env(command, args, rows, cols, &std::env::current_dir()?, &[])
    }

    pub(crate) fn spawn_with_env(
        command: &str,
        args: &[String],
        rows: u16,
        cols: u16,
        cwd: &Path,
        env: &[(&str, &str)],
    ) -> Result<Self> {
        let pty_system = native_pty_system();
        let pair = pty_system.openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;

        // Windows 上通过 PowerShell -Command 包装命令，
        // 使 .ps1/.cmd/.bat 等非原生可执行文件都能按 PowerShell 的优先级正确解析
        #[cfg(windows)]
        let mut cmd = {
            let mut cmd = CommandBuilder::new("powershell");
            cmd.arg("-NoLogo");
            cmd.arg("-Command");
            cmd.arg(command);
            cmd.args(args);
            cmd
        };

        #[cfg(unix)]
        let mut cmd = {
            let mut cmd = CommandBuilder::new(command);
            cmd.args(args);
            cmd
        };

        cmd.cwd(cwd);
        for (k, v) in std::env::vars_os() {
            cmd.env(&k, &v);
        }
        for &(key, value) in env {
            cmd.env(key, value);
        }

        let child = pair.slave.spawn_command(cmd)?;
        let killer = child.clone_killer();

        Ok(PtyProcess {
            child: Mutex::new(Some(child)),
            killer: Mutex::new(Some(killer)),
            master: Mutex::new(pair.master),
        })
    }

    pub fn start_reader(&self, bus: &EventBus, shutdown: oneshot::Sender<()>) -> Result<()> {
        let mut reader = self.master.lock().unwrap().try_clone_reader()?;
        let bus = bus.clone();

        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        bus.send_output(&buf[..n]);
                    }
                    Err(_) => break,
                }
            }
            let _ = shutdown.send(());
        });

        Ok(())
    }

    pub fn start_exit_watcher(&self, shutdown: oneshot::Sender<()>) -> Result<()> {
        let mut child = self
            .child
            .lock()
            .unwrap()
            .take()
            .context("child exit watcher already started")?;

        std::thread::spawn(move || {
            if let Err(e) = child.wait() {
                log::warn!("child wait failed: {e}");
            }
            let _ = shutdown.send(());
        });

        Ok(())
    }

    pub fn start_writer(&self, input_rx: mpsc::Receiver<Vec<u8>>) -> Result<()> {
        let writer = self.master.lock().unwrap().take_writer()?;
        let writer = Arc::new(Mutex::new(writer));

        std::thread::spawn(move || {
            let mut input_rx = input_rx;
            while let Some(data) = input_rx.blocking_recv() {
                let mut w = writer.lock().unwrap();
                if w.write_all(rewrite_lone_esc(&data)).is_err() {
                    break;
                }
            }
        });
        Ok(())
    }

    pub fn resize(&self, rows: u16, cols: u16) -> Result<()> {
        let master = self.master.lock().unwrap();
        master.resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        Ok(())
    }
}

impl Drop for PtyProcess {
    fn drop(&mut self) {
        if let Some(mut killer) = self.killer.lock().unwrap().take() {
            let _ = killer.kill();
        }
    }
}
