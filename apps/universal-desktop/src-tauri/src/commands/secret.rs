use crate::error::{keyring_error, AppError, AppResult};

const SERVICE: &str = "Farink";

fn entry(connection_id: &str) -> AppResult<keyring::Entry> {
    keyring::Entry::new(SERVICE, connection_id).map_err(keyring_error)
}

#[tauri::command]
pub async fn save_secret(connection_id: String, secret: String) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || -> AppResult<()> {
        entry(&connection_id)?.set_password(&secret).map_err(keyring_error)?;
        Ok(())
    })
    .await
    .map_err(|error| AppError::local("凭据写入任务中断", error))?
}

#[tauri::command]
pub async fn get_secret(connection_id: String) -> AppResult<Option<String>> {
    read_secret(&connection_id).await
}

/// Keychain read shared by the frontend command and jump-host authentication.
pub async fn read_secret(connection_id: &str) -> AppResult<Option<String>> {
    let connection_id = connection_id.to_string();
    tauri::async_runtime::spawn_blocking(move || -> AppResult<Option<String>> {
        let secret = match entry(&connection_id)?.get_password() {
            Ok(secret) => Some(secret),
            Err(keyring::Error::NoEntry) => None,
            Err(error) => return Err(keyring_error(error)),
        };
        Ok(secret)
    })
    .await
    .map_err(|error| AppError::local("凭据读取任务中断", error))?
}

#[tauri::command]
pub async fn delete_secret(connection_id: String) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || -> AppResult<()> {
        match entry(&connection_id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(keyring_error(error)),
        }
    })
    .await
    .map_err(|error| AppError::local("凭据删除任务中断", error))?
}
