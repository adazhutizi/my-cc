use std::{
    env, fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

use anyhow::{anyhow, ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use clap::ValueEnum;
use rand::{rngs::OsRng, TryRngCore};
use serde::Deserialize;
use tempfile::NamedTempFile;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use url::Url;

#[derive(Clone, Copy, PartialEq, Eq, ValueEnum, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    Personal,
    Enterprise,
}

pub(super) enum Launch {
    Personal,
    Enterprise { path: PathBuf, gateway: Gateway },
}

pub(super) struct Gateway {
    pub origin: Url,
    pub authorization: HeaderValue,
}

pub(super) fn config_path() -> Option<PathBuf> {
    if let Some(path) = env::var_os("MCC_CONFIG") {
        return Some(path.into());
    }
    #[cfg(windows)]
    let base = env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(unix)]
    let base = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| {
            env::home_dir()
                .filter(|path| path.is_absolute())
                .map(|path| path.join(".config"))
        });
    base.map(|dir| dir.join("my-cc").join("gateway.toml"))
}

fn read_config(path: &Path) -> Result<Option<toml::Table>> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err).with_context(|| format!("无法读取配置 {}", path.display())),
    };
    // TOML's error display includes the source line, which can contain the personal key.
    let table = toml::from_str(&text)
        .map_err(|_| anyhow!("配置文件 {} 的 TOML 格式无效", path.display()))?;
    Ok(Some(table))
}

fn gateway_origin(address: &str) -> Result<Url> {
    let origin = Url::parse(address).map_err(|_| anyhow!("gateway_url 格式无效"))?;
    ensure!(
        origin.username().is_empty()
            && origin.password().is_none()
            && origin.query().is_none()
            && origin.fragment().is_none()
            && origin.path() == "/"
            && matches!(origin.scheme(), "http" | "https"),
        "网关地址必须是 HTTP 或 HTTPS 源"
    );
    Ok(origin)
}

fn already_initialized(path: &Path, origin: &Url) -> Result<bool> {
    let Some(table) = read_config(path)? else {
        return Ok(false);
    };
    ensure!(
        table.get("mode").and_then(|v| v.as_str()) == Some("enterprise")
            && Gateway::from_table(table).is_ok_and(|gateway| gateway.origin == *origin),
        "配置文件 {} 已存在，如需更改请编辑该文件",
        path.display()
    );
    Ok(true)
}

pub(super) fn initialize(path: &Path, address: &str) -> Result<()> {
    let (scheme, host) = address.split_once("://").unwrap_or(("https", address));
    let authority = host.strip_suffix('/').unwrap_or(host);
    ensure!(
        !authority.is_empty()
            && !authority.contains(['/', '\\', '?', '#', '@'])
            && !address.chars().any(|c| c.is_whitespace() || c.is_control()),
        "请输入网关域名或完整的 HTTP(S) 网关地址"
    );
    let origin = gateway_origin(&format!("{scheme}://{authority}"))?;
    if already_initialized(path, &origin)? {
        return Ok(());
    }

    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut dirs = fs::DirBuilder::new();
    dirs.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut dirs, 0o700);
    dirs.create(parent)
        .with_context(|| format!("无法创建配置目录 {}", parent.display()))?;

    let mut key = [0u8; 32];
    OsRng.try_fill_bytes(&mut key).context("无法生成个人密钥")?;
    let table = toml::Table::from_iter([
        ("mode".into(), "enterprise".into()),
        (
            "gateway_url".into(),
            origin.origin().ascii_serialization().into(),
        ),
        ("personal_key".into(), URL_SAFE_NO_PAD.encode(key).into()),
    ]);
    let contents = toml::to_string(&table)?;
    // Publish the complete private file once, even if two initializations race.
    let mut file = NamedTempFile::new_in(parent)?;
    file.write_all(contents.as_bytes())?;
    file.as_file().sync_all()?;
    match file.persist_noclobber(path) {
        Ok(_) => Ok(()),
        Err(err)
            if err.error.kind() == ErrorKind::AlreadyExists
                && already_initialized(path, &origin)? =>
        {
            Ok(())
        }
        Err(err) => Err(err.error).with_context(|| format!("无法创建配置文件 {}", path.display())),
    }
}

pub(super) fn select(mode: Option<Mode>, path: Option<PathBuf>) -> Result<Launch> {
    if mode == Some(Mode::Personal) {
        return Ok(Launch::Personal);
    }
    let Some(path) = path else {
        ensure!(
            mode.is_none(),
            "企业模式需要网关配置，请通过 --config 指定文件"
        );
        return Ok(Launch::Personal);
    };
    let Some(table) = read_config(&path)? else {
        ensure!(mode.is_none(), "企业模式找不到网关配置 {}", path.display());
        return Ok(Launch::Personal);
    };
    let selected = match (mode, table.get("mode")) {
        (Some(mode), _) => mode,
        (None, None) => Mode::Personal,
        (None, Some(value)) => value
            .clone()
            .try_into::<Mode>()
            .map_err(|_| anyhow!("{} 中的 mode 必须为 personal 或 enterprise", path.display()))?,
    };
    match selected {
        Mode::Personal => Ok(Launch::Personal),
        Mode::Enterprise => {
            let gateway = Gateway::from_table(table)
                .with_context(|| format!("企业配置无效（{}）", path.display()))?;
            Ok(Launch::Enterprise { path, gateway })
        }
    }
}

impl Gateway {
    pub fn reload(path: &Path) -> Result<Self> {
        let table = read_config(path)?.context("找不到网关配置")?;
        Self::from_table(table)
    }

    fn from_table(table: toml::Table) -> Result<Self> {
        let address = table
            .get("gateway_url")
            .and_then(|v| v.as_str())
            .context("缺少 gateway_url")?;
        let origin = gateway_origin(address)?;
        let key = table
            .get("personal_key")
            .and_then(|v| v.as_str())
            .context("缺少 personal_key")?;
        ensure!(
            (32..=512).contains(&key.len())
                && key.trim() == key
                && key.bytes().all(|b| (b' '..=b'~').contains(&b)),
            "personal_key 需为 32 至 512 个可打印 ASCII 字符，首尾不能有空格"
        );
        let mut authorization = HeaderValue::from_str(&format!("Bearer {key}"))
            .map_err(|_| anyhow!("personal_key 格式无效"))?;
        authorization.set_sensitive(true);
        Ok(Self {
            origin,
            authorization,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_file(text: &str, mode: Option<Mode>) -> Result<Launch> {
        let path = env::temp_dir().join(format!("my-cc-mode-{:032x}.toml", rand::random::<u128>()));
        fs::write(&path, text)?;
        let result = select(mode, Some(path.clone()));
        fs::remove_file(path)?;
        result
    }

    #[test]
    fn gateway_credentials_alone_do_not_select_enterprise() {
        let legacy = "gateway_url='http://gateway.example.test:8080'\npersonal_key='0123456789abcdef0123456789abcdef'";
        assert!(matches!(with_file(legacy, None).unwrap(), Launch::Personal));
        assert!(matches!(
            with_file(legacy, Some(Mode::Enterprise)).unwrap(),
            Launch::Enterprise { .. }
        ));
        assert!(matches!(select(None, None).unwrap(), Launch::Personal));
        assert!(select(Some(Mode::Enterprise), None).is_err());
    }

    #[test]
    fn invalid_defaults_and_incomplete_enterprise_configs_fail_before_launch() {
        for config in [
            "mode='other'",
            "mode='enterprise'",
            "mode='enterprise'\ngateway_url='http://127.0.0.1'\npersonal_key=''",
            "mode='enterprise'\ngateway_url='http://127.0.0.1'\npersonal_key='short'",
        ] {
            assert!(with_file(config, None).is_err());
        }
        let invalid = "personal_key = 'test-secret";
        let error = with_file(invalid, None).err().unwrap().to_string();
        assert!(!error.contains("test-secret"));
        assert!(matches!(
            with_file(invalid, Some(Mode::Personal)).unwrap(),
            Launch::Personal
        ));
    }
}
