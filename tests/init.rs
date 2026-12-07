#![cfg(feature = "client")]

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
};

fn client(home: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_my-cc"));
    cmd.current_dir(home)
        .env_remove("MCC_CONFIG")
        .env("APPDATA", home)
        .env("XDG_CONFIG_HOME", home);
    cmd
}

fn read(path: &Path) -> toml::Table {
    toml::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn repeated_and_concurrent_init_keep_the_same_private_key() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("my-cc/gateway.toml");
    let children: Vec<_> = [
        vec!["--initGateway.Example.test"],
        vec!["--init", "https://gateway.example.test/"],
        vec!["--init=gateway.example.test"],
    ]
    .into_iter()
    .map(|args| {
        client(home.path())
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    })
    .collect();
    let outputs: Vec<_> = children
        .into_iter()
        .map(|child| child.wait_with_output().unwrap())
        .collect();
    let table = read(&path);
    assert_eq!(table.len(), 3);
    assert_eq!(table["mode"].as_str(), Some("enterprise"));
    assert_eq!(
        table["gateway_url"].as_str(),
        Some("https://gateway.example.test")
    );
    let key = table["personal_key"].as_str().unwrap();
    assert_eq!(URL_SAFE_NO_PAD.decode(key).unwrap().len(), 32);
    for out in outputs {
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(out.stderr.is_empty());
        assert!(String::from_utf8_lossy(&out.stdout).contains("gateway.toml"));
        assert!(!String::from_utf8_lossy(&out.stdout).contains(key));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0);
    }
    let original = fs::read(&path).unwrap();
    let same = client(home.path())
        .args(["--init", "gateway.example.test"])
        .output()
        .unwrap();
    assert!(same.status.success());
    let other = client(home.path())
        .args(["--init", "other.example.test"])
        .output()
        .unwrap();
    assert!(!other.status.success());
    assert!(!String::from_utf8_lossy(&other.stderr).contains(key));
    assert!(fs::read(&path).unwrap() == original);
}

#[test]
fn config_paths_and_independent_keys() {
    let home = tempfile::tempdir().unwrap();
    let env_path = home.path().join("nested/enterprise.toml");
    let explicit = home.path().join("custom.toml");
    let run = |args: &[&str]| {
        let out = client(home.path())
            .env("MCC_CONFIG", &env_path)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["--config", "custom.toml", "--init", "http://127.0.0.1:8080"]);
    assert!(!env_path.exists());
    run(&["--init", "[::1]:8443"]);
    let http = read(&explicit);
    let https = read(&env_path);
    assert_eq!(http["gateway_url"].as_str(), Some("http://127.0.0.1:8080"));
    assert_eq!(https["gateway_url"].as_str(), Some("https://[::1]:8443"));
    assert!(http["personal_key"] != https["personal_key"]);
    assert!(!home.path().join("my-cc").exists());
}

#[cfg(unix)]
#[test]
fn unix_init_and_launch_share_the_home_config_across_working_directories() {
    use std::ffi::OsStr;
    use std::os::unix::{ffi::OsStrExt, fs::PermissionsExt};

    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("user home");
    let work = temp.path().join("project");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&work).unwrap();
    let path = home.join(".config/my-cc/gateway.toml");
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let gateway = format!("http://{}", listener.local_addr().unwrap());

    for xdg in [None, Some(""), Some("relative")] {
        let mut init = client(&work);
        init.env("HOME", &home).env_remove("XDG_CONFIG_HOME");
        if let Some(xdg) = xdg {
            init.env("XDG_CONFIG_HOME", xdg);
        }
        let out = init.arg("--init").arg(&gateway).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(String::from_utf8_lossy(&out.stdout).contains(path.to_string_lossy().as_ref()));
    }
    assert_eq!(fs::read_dir(&work).unwrap().count(), 0);
    assert_eq!(read(&path)["mode"].as_str(), Some("enterprise"));
    let dir_mode = fs::metadata(path.parent().unwrap())
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(dir_mode & 0o077, 0);

    // Unix environment values can contain arbitrary bytes. Pass them intact to the PTY.
    let value = b"unix-\xff-value";
    let out = client(temp.path())
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", "relative")
        .env("MY_CC_TEST_VALUE", OsStr::from_bytes(value))
        .args([
            "--mode",
            "enterprise",
            "--",
            "/bin/sh",
            "-c",
            r#"printf '%s' "$MY_CC_TEST_VALUE""#,
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(out.stdout.windows(value.len()).any(|part| part == value));
}

#[test]
fn invalid_input_and_existing_files_are_left_alone() {
    let home = tempfile::tempdir().unwrap();
    for address in [
        "",
        "ftp://gateway.test",
        "https://",
        "bad host",
        "a.test/path",
        "name@host",
        "a.test?q",
        "a.test#x",
    ] {
        let out = client(home.path())
            .args(["--init", address])
            .output()
            .unwrap();
        assert!(!out.status.success(), "{address}");
    }
    for args in [
        vec!["--init"],
        vec!["--init", "a.test", "--qr"],
        vec!["--init", "a.test", "child"],
    ] {
        assert!(!client(home.path())
            .args(args)
            .output()
            .unwrap()
            .status
            .success());
    }
    assert!(!home.path().join("my-cc").exists());
    let original = "# existing settings\nmode = 'personal'\n";
    let path = home.path().join("existing.toml");
    fs::write(&path, original).unwrap();
    let out = client(home.path())
        .args(["--init", "a.test", "--config"])
        .arg(&path)
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert_eq!(fs::read_to_string(path).unwrap(), original);
}
