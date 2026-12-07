use clap::Parser;
use my_cc::client::ClientOptions;
use std::process::ExitCode;

#[derive(Parser)]
#[command(about = "在个人或企业模式下运行终端", version)]
struct Cli {
    #[command(flatten)]
    options: ClientOptions,

    /// 要运行的命令及其参数，省略时使用默认 Shell
    #[arg(value_name = "COMMAND", num_args = 0..)]
    command: Vec<String>,
}

fn main() -> ExitCode {
    let mut argv: Vec<_> = std::env::args_os().collect();
    let mut initializing = false;
    for arg in argv.iter_mut().skip(1) {
        if arg == "--" {
            break;
        }
        if let Some(suffix) = arg.to_str().and_then(|s| s.strip_prefix("--init")) {
            initializing = true;
            // Accept --initDOMAIN alongside clap's --init DOMAIN and --init=DOMAIN.
            if !suffix.is_empty() && !suffix.starts_with('=') {
                *arg = format!("--init={suffix}").into();
            }
        }
    }
    let cli = match Cli::try_parse_from(argv) {
        Ok(cli) => cli,
        Err(err) => {
            if !err.use_stderr() {
                let _ = err.print(); // Explicit --help or --version.
            } else if initializing {
                eprintln!("请使用 my-cc --init <网关地址> [--config <文件>]");
            }
            return ExitCode::from(err.exit_code() as u8);
        }
    };
    let mut args = cli.command.into_iter().peekable();
    let command = args.next_if(|arg| !arg.starts_with('-'));
    match cli.options.run(command, args.collect()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            if initializing {
                eprintln!("初始化失败，{err:#}");
            }
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_child_flags_and_literal_separator() {
        let cli = Cli::try_parse_from([
            "my-cc",
            "node",
            "--mode",
            "personal",
            "--",
            "--help",
            "--",
            "--mode",
            "enterprise",
        ])
        .unwrap();
        assert_eq!(
            cli.command,
            ["node", "--help", "--", "--mode", "enterprise"]
        );
    }
}
