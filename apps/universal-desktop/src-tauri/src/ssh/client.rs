pub use farink_core::ssh::client::{open_pty, AuthOutcome, ClientHandler, Transport};
use farink_core::ssh::client::{self, Profile};
use crate::{error::AppResult, models::Connection, store};
use std::{collections::HashMap, path::PathBuf};
#[cfg(target_os = "macos")]
pub(crate) fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}


pub(crate) struct DesktopProfile;
impl Profile for DesktopProfile {
    fn home(&self) -> Option<PathBuf> { home_dir() }
    fn require_host_confirmation(&self) -> bool { true }
    async fn known_host(&self, host: &str, port: u16) -> AppResult<Option<String>> {
        Ok(store::known_host(host, port))
    }
    async fn trust_host(&self, host: &str, port: u16, fingerprint: &str) -> AppResult<()> {
        store::save_known_host(host, port, fingerprint)
    }
    async fn secret(&self, id: &str) -> Option<String> {
        crate::commands::read_secret(id).await.ok().flatten()
    }
}

pub async fn connect_and_auth(
    connection: &Connection, secret: Option<&str>, jump_secrets: &HashMap<String, String>, registry: &[Connection],
) -> AppResult<AuthOutcome> {
    client::connect_and_auth(&DesktopProfile, connection, secret, jump_secrets, registry).await
}

pub async fn hop_is_ready(connection: &Connection, inline: bool) -> bool {
    client::hop_is_ready(&DesktopProfile, connection, inline).await
}
