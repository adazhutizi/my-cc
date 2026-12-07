use std::{
    env, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use anyhow::{anyhow, bail, ensure, Context, Result};
use clap::ValueEnum;
use serde::Deserialize;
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
        .or_else(|| env::var_os("HOME").map(|d| PathBuf::from(d).join(".config")));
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
        let key = table
            .get("personal_key")
            .and_then(|v| v.as_str())
            .context("缺少 personal_key")?;
        if key.trim().is_empty() {
            bail!("personal_key 不能为空");
        }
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
        let legacy = "gateway_url='http://gateway.example.test:8080'\npersonal_key='test'";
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
