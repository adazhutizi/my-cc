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
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(err) => {
            if !err.use_stderr() {
                let _ = err.print(); // Explicit --help or --version.
            }
            return ExitCode::from(err.exit_code() as u8);
        }
    };
    let mut args = cli.command.into_iter().peekable();
    let command = args.next_if(|arg| !arg.starts_with('-'));
    match cli.options.run(command, args.collect()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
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
