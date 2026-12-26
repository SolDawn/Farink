//! Local persistence.
//!
//! Connections share the user's OpenSSH configuration.
//! Passwords and key passphrases are delegated to the OS keychain and are
//! referenced by id only.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::{AppError, AppResult};
use crate::models::Connection;

pub(crate) mod openssh;

const CONNECTIONS_FILE: &str = "connections.json";
pub const KNOWN_HOSTS_FILE: &str = "known_hosts.json";

/// Resolves the Farink data directory, overridable for tests/portable mode.
fn data_dir() -> AppResult<PathBuf> {
    if let Some(dir) = std::env::var_os("FARINK_DATA_DIR").filter(|dir| !dir.is_empty()) {
        return Ok(PathBuf::from(dir));
    }

    #[cfg(target_os = "macos")]
    {
        dirs::data_dir()
            .map(|dir| dir.join("Farink"))
            .ok_or_else(|| AppError::local_only("找不到 macOS 应用数据目录"))
    }

    #[cfg(not(target_os = "macos"))]
    {
        // A marker beside the executable opts into portable storage.
        if let Ok(exe) = std::env::current_exe() {
            if let Some(parent) = exe.parent() {
                if parent.join("portable").exists() {
                    return Ok(parent.join("data"));
                }
            }
        }
        Ok(std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Farink"))
    }
}

fn load_legacy_connections() -> Vec<Connection> {
    let Ok(dir) = data_dir() else {
        return Vec::new();
    };
    match fs::read_to_string(dir.join(CONNECTIONS_FILE)) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|error| {
            eprintln!("旧版连接配置无法读取：{error}");
            Vec::new()
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => {
            eprintln!("读取旧版连接配置失败：{error}");
            Vec::new()
        }
    }
}

pub(crate) fn load_connections() -> AppResult<(Vec<Connection>, Vec<Connection>)> {
    openssh::load_snapshot()
}

pub(crate) fn load_connection_registry() -> AppResult<Vec<Connection>> {
    openssh::load_registry()
}

fn load_known_hosts(path: &Path) -> HashMap<String, String> {
    let Ok(raw) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn known_host(host: &str, port: u16) -> Option<String> {
    let path = data_dir().ok()?.join(KNOWN_HOSTS_FILE);
    load_known_hosts(&path).get(&format!("{host}:{port}")).cloned()
}

pub fn save_known_host(host: &str, port: u16, fingerprint: &str) -> AppResult<()> {
    let dir = data_dir()?;
    let path = dir.join(KNOWN_HOSTS_FILE);
    let mut hosts = load_known_hosts(&path);
    hosts.insert(format!("{host}:{port}"), fingerprint.to_string());
    fs::create_dir_all(dir).map_err(|error| AppError::local("创建配置目录失败", error))?;
    let raw = serde_json::to_string_pretty(&hosts)
        .map_err(|error| AppError::local("保存主机密钥记录失败", error))?;
    fs::write(path, raw)
        .map_err(|error| AppError::local("写入主机密钥文件失败", error))?;
    Ok(())
}
