use std::collections::{BTreeMap, HashMap};
use std::time::Instant;

use russh::Disconnect;
use tauri::State;

use crate::commands::session::get_workspace_transport;
use crate::error::{AppError, AppResult};
use crate::models::{Connection, JumpHop, JumpPlan, ProbeResult};
use crate::ssh::{self, jump};
use crate::state::AppState;
use crate::store;

#[tauri::command]
pub fn list_connections(state: State<'_, AppState>) -> AppResult<Vec<Connection>> {
    let mut connections = state
        .connections
        .lock()
        .map_err(|_| AppError::StatePoisoned)?;
    let (visible, registry) = store::load_connections()?;
    *connections = registry;
    Ok(visible)
}

#[tauri::command]
pub async fn save_connection(
    state: State<'_, AppState>,
    connection: Connection,
    original: Option<Connection>,
) -> AppResult<Connection> {
    let connection = {
        let mut connections = state
            .connections
            .lock()
            .map_err(|_| AppError::StatePoisoned)?;

        let updated = store::openssh::save(connection, original.as_ref())?;
        *connections = store::load_connection_registry()?;
        updated
    };

    crate::commands::prune(&state, &connection).await;
    Ok(connection)
}

#[tauri::command]
pub async fn delete_connection(
    state: State<'_, AppState>,
    original: Connection,
) -> AppResult<farink_core::openssh::Removal> {
    let outcome = {
        let mut connections = state
            .connections
            .lock()
            .map_err(|_| AppError::StatePoisoned)?;
        let outcome = store::openssh::remove(&original)?;
        *connections = store::load_connection_registry()?;
        outcome
    };
    crate::commands::stop_for_connection(&state, &original.id, None, false).await;
    Ok(outcome)
}

#[tauri::command]
pub fn list_hidden_connections() -> AppResult<Vec<Connection>> {
    store::openssh::hidden()
}

#[tauri::command]
pub fn restore_connection(state: State<'_, AppState>, original: Connection) -> AppResult<()> {
    let mut connections = state
        .connections
        .lock()
        .map_err(|_| AppError::StatePoisoned)?;
    store::openssh::restore(&original)?;
    *connections = store::load_connection_registry()?;
    Ok(())
}

#[tauri::command]
pub fn set_connection_favorite(state: State<'_, AppState>, id: String, favorite: bool) -> AppResult<Connection> {
    let mut connections = state.connections.lock().map_err(|_| AppError::StatePoisoned)?;
    *connections = store::load_connection_registry()?;
    let connection = connections.iter_mut().find(|item| item.id == id).ok_or(AppError::ConnectionNotFound)?;
    let mut updated = connection.clone();
    updated.favorite = favorite;
    if updated.ssh_alias.is_none() {
        return Err(AppError::local_only("迁移旧连接后即可更新收藏"));
    }
    store::openssh::update_metadata(&updated)?;
    *connection = updated.clone();
    Ok(updated)
}

#[tauri::command]
pub fn preview_ssh_migration(state: State<'_, AppState>) -> AppResult<Vec<store::openssh::MigrationEntry>> {
    let _guard = state.connections.lock().map_err(|_| AppError::StatePoisoned)?;
    store::openssh::migration_preview()
}

#[tauri::command]
pub fn migrate_ssh_connections(state: State<'_, AppState>, choices: BTreeMap<String, String>) -> AppResult<usize> {
    let mut connections = state.connections.lock().map_err(|_| AppError::StatePoisoned)?;
    let count = store::openssh::migrate(choices)?;
    *connections = store::load_connection_registry()?;
    Ok(count)
}

/// Probes the remote host identity over an live session, caches it on the
/// stored connection and returns the updated record. Failure to probe never
/// blocks the terminal — the caller treats it as best-effort.
#[tauri::command]
pub async fn refresh_system(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<Connection> {
    let transport = get_workspace_transport(&state, &session_id)?;
    let info = farink_core::system_info::probe(&transport.handle).await?;

    let mut connections = state
        .connections
        .lock()
        .map_err(|_| AppError::StatePoisoned)?;
    *connections = store::load_connection_registry()?;
    let updated = {
        let connection = connections
            .iter_mut()
            .find(|item| item.id == transport.connection_id && transport.handle.matches_account(&item.host, item.port, &item.username))
            .ok_or_else(|| AppError::ConnectionNotFound)?;
        connection.system = Some(info);
        connection.clone()
    };
    store::openssh::update_metadata(&updated)?;
    Ok(updated)
}

/// Performs a full TCP + SSH handshake and reports the outcome without keeping
/// the connection open. Used by the home page to verify credentials before
/// entering the workspace.
#[tauri::command]
pub async fn test_connection(
    state: State<'_, AppState>,
    connection: Connection,
    secret: Option<String>,
    jump_secrets: Option<HashMap<String, String>>,
) -> AppResult<ProbeResult> {
    let started = Instant::now();
    let registry = state
        .connections
        .lock()
        .map(|connections| connections.clone())
        .unwrap_or_default();
    match ssh::connect_and_auth(
        &connection,
        secret.as_deref(),
        &jump_secrets.unwrap_or_default(),
        &registry,
    )
    .await
    {
        Ok(ssh::AuthOutcome::Connected { transport }) => {
            let latency = started.elapsed().as_millis() as u64;
            let _ = transport
                .disconnect(Disconnect::ByApplication, "", "en")
                .await;
            Ok(ProbeResult {
                ok: true,
                secret_kind: None,
                latency: Some(latency),
                error: None,
                error_detail: None,
                hops: Some(transport.hop_count() as u32),
            })
        }
        Ok(ssh::AuthOutcome::SecretRequired { kind, target }) => Ok(ProbeResult {
            ok: false,
            secret_kind: Some(kind.to_string()),
            latency: None,
            error: target.map(|id| {
                let hop = registry
                    .iter()
                    .find(|item| item.id == id)
                    .map(|item| jump::address(item))
                    .unwrap_or(id);
                format!("跳板机 {hop} 需要先保存凭据")
            }),
            error_detail: None,
            hops: None,
        }),
        Err(error) => Ok(ProbeResult {
            ok: false,
            secret_kind: None,
            latency: None,
            error: Some(error.message()),
            error_detail: Some(error.detail()),
            hops: None,
        }),
    }
}

/// Resolves a connection's jump chain without dialling anything, so the editor
/// can show the dial order and flag a hop that still has no credential.
#[tauri::command]
pub async fn probe_jump_chain(
    state: State<'_, AppState>,
    connection: Connection,
) -> AppResult<JumpPlan> {
    let registry = {
        let connections = state
            .connections
            .lock()
            .map_err(|_| AppError::StatePoisoned)?;
        connections.clone()
    };

    let hops = match jump::chain(&connection, &registry) {
        Ok(hops) => hops,
        Err(error) => {
            return Ok(JumpPlan {
                hops: Vec::new(),
                error: Some(error.message()),
            })
        }
    };

    let mut planned = Vec::with_capacity(hops.len());
    for hop in hops {
        let ready = ssh::hop_is_ready(&hop.connection, hop.inline).await;
        planned.push(JumpHop {
            name: hop.connection.name.clone(),
            address: jump::address(&hop.connection),
            saved: !hop.inline,
            ready,
        });
    }
    Ok(JumpPlan {
        hops: planned,
        error: None,
    })
}

/// Replaces the pinned fingerprint once the user has confirmed a changed host
/// key. Refuses anything that is not a SHA-256 fingerprint.
#[tauri::command]
pub fn trust_host_key(host: String, port: u16, fingerprint: String) -> AppResult<()> {
    if !is_valid_fingerprint(&host, &fingerprint) {
        return Err(AppError::local_only("指纹格式无效，未更改主机密钥记录"));
    }
    store::save_known_host(host.trim(), port, fingerprint.trim())
}

fn is_valid_fingerprint(host: &str, fingerprint: &str) -> bool {
    let host = host.trim();
    let fingerprint = fingerprint.trim();
    let Some(body) = fingerprint.strip_prefix("SHA256:") else {
        return false;
    };
    !host.is_empty()
        && body.len() >= 20
        && body
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || "+/=_-".contains(char))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_malformed_fingerprints() {
        let valid = "SHA256:uGkF9pXkq0Z3tM9rQ2mV7wLbYcDhEfGhIjKlMnOpQrS";
        for fingerprint in ["", "SHA256:", "MD5:abcdef0123456789abcdef01", "SHA256:short", "SHA256:../../evil"] {
            assert!(
                !is_valid_fingerprint("10.0.0.1", fingerprint),
                "should reject {fingerprint:?}"
            );
        }
        assert!(!is_valid_fingerprint("", valid));
    }

    #[test]
    fn accepts_sha256_fingerprints() {
        assert!(is_valid_fingerprint(
            "10.0.0.1",
            "SHA256:uGkF9pXkq0Z3tM9rQ2mV7wLbYcDhEfGhIjKlMnOpQrS"
        ));
    }
}
