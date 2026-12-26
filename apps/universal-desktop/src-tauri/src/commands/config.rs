//! Configuration backup and restore.

use std::time::{SystemTime, UNIX_EPOCH};

use tauri::State;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::models::Connection;
use crate::ssh::client::home_dir;
use crate::state::AppState;
use crate::store;

#[derive(Serialize, Deserialize)]
struct ConfigBackup {
    version: u32,
    connections: Vec<Connection>,
    preferences: serde_json::Value,
}

const MAX_BACKUP_BYTES: usize = 8 * 1024 * 1024;

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// User-initiated export. Never accept a path or host-derived filename from the webview.
#[tauri::command]
pub async fn save_terminal_log(text: String) -> AppResult<String> {
    use std::io::Write;
    if text.is_empty() || text.len() > 4 * 1024 * 1024 {
        return Err(AppError::local_only("无效的终端日志"));
    }
    tokio::task::spawn_blocking(move || {
        let base = home_dir()
            .ok_or_else(|| AppError::local_only("找不到用户主目录"))?
            .join("Documents")
            .join("Farink");
        std::fs::create_dir_all(&base)
            .map_err(|error| AppError::local("创建导出目录失败", error))?;
        let path = base.join(format!("farink-terminal-{}-{}.txt", now_seconds(), uuid::Uuid::new_v4()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path).map_err(|error| AppError::local("新建日志失败", error))?;
        if let Err(error) = file.write_all(text.as_bytes()).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = std::fs::remove_file(&path);
            return Err(AppError::local("写入日志失败", error));
        }
        Ok(path.display().to_string())
    })
    .await
    .map_err(|error| AppError::local_only(format!("导出任务中断：{error}")))?
}

/// 导出连接和应用偏好。密码及私钥文件由各自的存储管理。
#[tauri::command]
pub async fn export_config(
    state: State<'_, AppState>,
    preferences: serde_json::Value,
) -> AppResult<String> {
    let connections = {
        let mut connections = state.connections.lock().map_err(|_| AppError::StatePoisoned)?;
        let (visible, registry) = store::load_connections()?;
        *connections = registry;
        visible
    };
    tokio::task::spawn_blocking(move || {
        let backup = ConfigBackup { version: 1, connections, preferences };
        let json = serde_json::to_string_pretty(&backup)
            .map_err(|error| AppError::local("序列化配置失败", error))?;
        if json.len() > MAX_BACKUP_BYTES {
            return Err(AppError::local_only("备份文件超过 8 MB"));
        }
        let base = home_dir()
            .ok_or_else(|| AppError::local_only("找不到用户主目录"))?
            .join("Documents")
            .join("Farink");
        std::fs::create_dir_all(&base)
            .map_err(|error| AppError::local("创建导出目录失败", error))?;
        let path = base.join(format!("farink-backup-{}-{}.json", now_seconds(), uuid::Uuid::new_v4()));
        std::fs::write(&path, json).map_err(|error| AppError::local("写入导出文件失败", error))?;
        Ok(path.display().to_string())
    })
    .await
    .map_err(|error| AppError::local_only(format!("导出任务中断：{error}")))?
}

/// 合并导入：同 id 的连接以现有配置为准，返回新增条数。
#[tauri::command]
pub async fn import_config(
    state: State<'_, AppState>,
    json: String,
) -> AppResult<usize> {
    if json.len() > MAX_BACKUP_BYTES {
        return Err(AppError::local_only("备份文件超过 8 MB"));
    }
    let value: serde_json::Value = serde_json::from_str(&json)
        .map_err(|error| AppError::local("备份文件不是有效的 JSON", error))?;
    let incoming: Vec<Connection> = if value.is_array() {
        serde_json::from_value(value).map_err(|error| AppError::local("读取旧版连接备份失败", error))?
    } else {
        let backup: ConfigBackup = serde_json::from_value(value)
            .map_err(|error| AppError::local("读取配置备份失败", error))?;
        if backup.version != 1 || !backup.preferences.is_object() {
            return Err(AppError::local_only("不支持此备份版本"));
        }
        backup.connections
    };
    let mut connections = state.connections.lock().map_err(|_| AppError::StatePoisoned)?;
    let added = store::openssh::import(incoming)?;
    *connections = store::load_connection_registry()?;
    Ok(added)
}
