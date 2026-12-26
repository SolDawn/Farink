//! Local keypair commands: create a keypair, list `~/.ssh`, install a public
//! key onto a host.

use farink_core::key_authorization::{change_authorization, verify_public_key, KeyAction, KeyAuthorization, KeyTarget};
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::models::{KeyInfo, KeyKind};
use crate::ssh::keys;
use crate::state::AppState;

#[tauri::command]
pub async fn generate_key_pair(
    kind: KeyKind,
    name: String,
    comment: String,
    passphrase: Option<String>,
) -> AppResult<KeyInfo> {
    keys::generate(kind, name, comment, passphrase).await
}

#[tauri::command]
pub async fn list_key_pairs() -> AppResult<Vec<KeyInfo>> {
    keys::list().await
}

#[tauri::command]
pub async fn delete_key_pair(name: String) -> AppResult<()> {
    keys::delete(&name).await
}

#[tauri::command]
pub async fn manage_public_key(
    state: State<'_, AppState>,
    connection_id: String,
    target: KeyTarget,
    public_key: String,
    fingerprint: String,
    action: KeyAction,
) -> AppResult<KeyAuthorization> {
    let _operation = state.key_operations.lock().await;
    let matches_target = state
        .connections
        .lock()
        .map_err(|_| AppError::StatePoisoned)?
        .iter()
        .any(|item| {
            item.id == connection_id
                && item.host == target.host
                && item.port == target.port
                && item.username == target.username
        });
    if !matches_target {
        return Err(AppError::local_only("目标服务器账号已改变，请重新选择连接"));
    }
    verify_public_key(&public_key, &fingerprint)?;
    let transport = super::tunnels::acquire_transport(&state, &connection_id).await?;
    let result = if transport.matches_account(&target.host, target.port, &target.username) {
        change_authorization(&transport, &public_key, action).await
    } else {
        Err(AppError::local_only(
            "当前 SSH 会话仍连接旧账号，请重新连接后再管理公钥",
        ))
    };
    super::tunnels::release_transport(&state, &connection_id).await;
    result
}
