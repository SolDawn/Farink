use farink_core::ssh::keys;
use crate::error::{AppError, AppResult};
use crate::models::{KeyInfo, KeyKind};
use std::path::PathBuf;

fn ssh_dir() -> AppResult<PathBuf> {
    super::client::home_dir().map(|home| home.join(".ssh"))
        .ok_or_else(|| AppError::local_only("找不到用户主目录，无法定位 ~/.ssh"))
}

pub async fn list() -> AppResult<Vec<KeyInfo>> { keys::list(ssh_dir()?).await }

pub async fn generate(kind: KeyKind, name: String, comment: String, passphrase: Option<String>) -> AppResult<KeyInfo> {
    keys::generate(ssh_dir()?, kind, name, comment, passphrase).await
}

pub async fn delete(name: &str) -> AppResult<()> { keys::delete(ssh_dir()?, name).await }
