use std::collections::BTreeMap;
use crate::{error::{AppError, AppResult}, models::Connection};
use farink_core::openssh::{self, ConfigProfile};
pub use farink_core::openssh::MigrationEntry;

fn profile() -> AppResult<ConfigProfile> {
    Ok(ConfigProfile {
        home: crate::ssh::client::home_dir().ok_or_else(|| AppError::local_only("找不到用户主目录"))?,
        legacy: super::load_legacy_connections(),
    })
}

pub(super) fn load_registry() -> AppResult<Vec<Connection>> {
    openssh::load_registry(&profile()?)
}

pub(super) fn load_snapshot() -> AppResult<(Vec<Connection>, Vec<Connection>)> {
    openssh::load_snapshot(&profile()?)
}

pub(crate) fn migration_preview() -> AppResult<Vec<MigrationEntry>> {
    openssh::migration_preview(&profile()?)
}

pub(crate) fn migrate(choices: BTreeMap<String, String>) -> AppResult<usize> {
    openssh::migrate(&profile()?, choices)
}

pub(crate) fn import(incoming: Vec<Connection>) -> AppResult<usize> {
    openssh::import(&profile()?, incoming)
}

pub(crate) fn save(connection: Connection, original: Option<&Connection>) -> AppResult<Connection> {
    openssh::save(&profile()?, connection, original)
}

pub(crate) fn update_metadata(connection: &Connection) -> AppResult<()> {
    openssh::update_metadata(&profile()?, connection)
}

pub(crate) fn remove(connection: &Connection) -> AppResult<openssh::Removal> {
    openssh::remove(&profile()?, connection)
}

pub(crate) fn hidden() -> AppResult<Vec<Connection>> {
    openssh::hidden_connections(&profile()?)
}

pub(crate) fn restore(original: &Connection) -> AppResult<()> {
    openssh::restore_hidden(&profile()?, original)
}
