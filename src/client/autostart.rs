use std::{io, process};

use clap::ValueEnum;

#[derive(Clone, Copy, ValueEnum)]
pub(super) enum StartupQr {
    Always,
    Never,
    First,
}

impl StartupQr {
    pub(super) fn should_print(self) -> bool {
        match self {
            Self::Always => true,
            Self::Never => false,
            // A failed lookup should not prevent the shell from starting.
            Self::First => matches!(has_other_my_cc(), Ok(false)),
        }
    }
}

#[cfg(windows)]
fn has_other_my_cc() -> io::Result<bool> {
    use std::ffi::CStr;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{ERROR_NO_MORE_FILES, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32First, Process32Next, PROCESSENTRY32, TH32CS_SNAPPROCESS,
    };

    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut entry = PROCESSENTRY32 {
        dwSize: size_of::<PROCESSENTRY32>() as u32,
        ..Default::default()
    };
    let own_pid = process::id();
    let mut found = unsafe { Process32First(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
        // Toolhelp returns a null-terminated executable name without opening each process.
        let name = unsafe { CStr::from_ptr(entry.szExeFile.as_ptr()) };
        if entry.th32ProcessID != own_pid && name.to_bytes().eq_ignore_ascii_case(b"my-cc.exe") {
            return Ok(true);
        }
        found = unsafe { Process32Next(snapshot.as_raw_handle(), &mut entry) };
    }
    let err = io::Error::last_os_error();
    if err.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
        Ok(false)
    } else {
        Err(err)
    }
}

#[cfg(target_os = "linux")]
fn has_other_my_cc() -> io::Result<bool> {
    use std::fs;

    let own_pid = process::id();
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<u32>().ok())
        else {
            continue;
        };
        if pid == own_pid {
            continue;
        }
        // A process can exit between reading the directory and reading its status.
        let Ok(stat) = fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        let fields = stat
            .split_once('(')
            .and_then(|(_, rest)| rest.rsplit_once(") "));
        if let Some(("my-cc", state)) = fields {
            if !state.starts_with('Z') {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[cfg(all(unix, not(target_os = "linux")))]
fn has_other_my_cc() -> io::Result<bool> {
    let result = process::Command::new("pgrep")
        .args(["-x", "my-cc"])
        .output()?;
    match result.status.code() {
        Some(0) => Ok(String::from_utf8_lossy(&result.stdout)
            .split_whitespace()
            .filter_map(|pid| pid.parse::<u32>().ok())
            .any(|pid| pid != process::id())),
        Some(1) => Ok(false),
        _ => Err(io::Error::other("无法查询本机 my-cc 进程")),
    }
}
