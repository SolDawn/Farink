use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use farink_core::{remote_fs, transfers};
use farink_core::transfers::{Conflict, FileVersion};
use russh::client;
use russh_sftp::client::{error::Error as SftpError, SftpSession};
use russh_sftp::protocol::StatusCode;
use tauri::ipc::Channel;
use tauri::State;

use crate::commands::session::get_workspace_transport;
use crate::error::{AppError, AppResult};
use crate::models::{
    CompressedArchive, DirListing, FileContent, FileSegment, FsEntry, LiveFileChunk, LiveFileCursor, LocalRoot,
    RemoteProperties, TransferProgress,
};
use crate::ssh::ClientHandler;
use crate::state::{AppState, WorkspaceTransport};
use farink_core::transfer_control::TransferControl;

/// Fixed local locations for the transfer view (drives / home / common folders).
#[tauri::command]
pub fn list_local_roots() -> AppResult<Vec<LocalRoot>> {
    let mut roots: Vec<LocalRoot> = Vec::new();

    #[cfg(windows)]
    {
        for letter in b'A'..=b'Z' {
            let path = format!("{}:\\", letter as char);
            if Path::new(&path).exists() {
                roots.push(LocalRoot {
                    name: format!("{}:", letter as char),
                    path,
                    kind: "drive".to_string(),
                });
            }
        }
    }

    #[cfg(not(windows))]
    {
        roots.push(LocalRoot {
            name: "根目录".to_string(),
            path: "/".to_string(),
            kind: "root".to_string(),
        });
    }

    let home = home_dir();
    if home.is_dir() {
        roots.push(LocalRoot {
            name: "主目录".to_string(),
            path: home.to_string_lossy().to_string(),
            kind: "home".to_string(),
        });

        for (label, folder, kind) in [
            ("桌面", "Desktop", "desktop"),
            ("下载", "Downloads", "downloads"),
            ("文档", "Documents", "documents"),
        ] {
            let path = home.join(folder);
            if path.is_dir() {
                roots.push(LocalRoot {
                    name: label.to_string(),
                    path: path.to_string_lossy().to_string(),
                    kind: kind.to_string(),
                });
            }
        }
    }

    Ok(roots)
}

#[tauri::command]
pub async fn list_local_dir(path: Option<String>) -> AppResult<DirListing> {
    transfers::list_local_dir(path, &home_dir()).await
}

#[tauri::command]
pub async fn inspect_local_drop(paths: Vec<String>) -> Vec<FsEntry> {
    let mut entries = Vec::with_capacity(paths.len());
    for path in paths {
        let source = Path::new(&path);
        if !source.is_absolute() {
            continue;
        }
        let Some(name) = source.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Ok(metadata) = tokio::fs::symlink_metadata(source).await else {
            continue;
        };
        let kind = if metadata.is_file() {
            "file"
        } else if metadata.is_dir() {
            "dir"
        } else {
            continue;
        };
        entries.push(FsEntry {
            name: name.to_owned(),
            path,
            kind: kind.to_owned(),
            size: if metadata.is_file() { metadata.len() } else { 0 },
            modified: metadata.modified().ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|time| time.as_secs()),
        });
    }
    entries
}

#[tauri::command]
pub async fn list_remote_dir(
    state: State<'_, AppState>,
    session_id: String,
    path: Option<String>,
    resolve_path: Option<bool>,
) -> AppResult<DirListing> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    let resolve = resolve_path.unwrap_or(false);
    let listing = remote_fs::read_dir(&sftp, path.as_deref(), resolve).await;
    match listing {
        Err(error) if sftp_interrupted(&error) => {
            let replacement = replace_sftp(&session, &sftp).await?;
            remote_fs::read_dir(&replacement, path.as_deref(), resolve).await
                .map_err(|error| AppError::ssh("恢复 SFTP 后读取目录失败", error))
        }
        result => result.map_err(|error| AppError::ssh("读取远程目录失败", error)),
    }
}

#[tauri::command]
pub async fn remote_checksum(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> AppResult<String> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    remote_fs::checksum(&sftp, &path)
        .await
        .map_err(AppError::ssh_only)
}

#[tauri::command]
pub async fn remote_properties(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> AppResult<RemoteProperties> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;

    remote_fs::properties(&session.handle, &sftp, path).await.map_err(AppError::ssh_only)
}

#[tauri::command]
pub async fn upload_file(
    state: State<'_, AppState>,
    session_id: String,
    local_path: String,
    remote_dir: String,
    resume: Option<bool>,
    task_token: Option<String>,
    conflict: Option<Conflict>,
    expected_target: Option<FileVersion>,
    expected_source: Option<FileVersion>,
    on_progress: Channel<TransferProgress>,
) -> AppResult<String> {
    let control = TransferControl::lookup(&state.transfers, task_token.as_deref())?;
    let transport = get_workspace_transport(&state, &session_id)?;
    let session = transfers::TransferSession { handle: &transport.handle, sftp: &transport.sftp };
    transfers::upload_file(session, control, task_token.as_deref(), local_path, remote_dir, resume, conflict, expected_target, expected_source, &|sample| { let _ = on_progress.send(sample); }).await
}
/// Recursively uploads a local folder and reports aggregate progress.
#[tauri::command]
pub async fn upload_dir(
    exclusions: Option<Vec<String>>,
    state: State<'_, AppState>,
    session_id: String,
    local_path: String,
    remote_dir: String,
    conflict: Option<Conflict>,
    retrying: Option<bool>,
    task_token: Option<String>,
    on_progress: Channel<TransferProgress>,
) -> AppResult<()> {
    let control = TransferControl::lookup(&state.transfers, task_token.as_deref())?;
    let transport = get_workspace_transport(&state, &session_id)?;
    let session = transfers::TransferSession {
        handle: &transport.handle,
        sftp: &transport.sftp,
    };
    transfers::upload_dir(
        session,
        control,
        task_token.as_deref(),
        local_path,
        remote_dir,
        conflict,
        retrying,
        &exclusions.unwrap_or_default(),
        &|sample| {
            let _ = on_progress.send(sample);
        },
    )
    .await
}

/// Compresses a local file or folder into a temporary zip archive and returns
/// its location for uploading.
#[tauri::command]
pub async fn compress_path(
    exclusions: Option<Vec<String>>,
    state: State<'_, AppState>, path: String, task_token: Option<String>,
    on_progress: Channel<TransferProgress>,
) -> AppResult<CompressedArchive> {
    let control = TransferControl::lookup(&state.transfers, task_token.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        transfers::compress_path_blocking(&path, &std::env::temp_dir(), &exclusions.unwrap_or_default(), &control, &|sample| {
            let _ = on_progress.send(sample);
        })
    })
    .await
    .map_err(|error| AppError::local("压缩任务失败", error))?
}

/// Extracts the archive on the SSH server and retains it on failure.
#[tauri::command]
pub async fn extract_remote(
    state: State<'_, AppState>,
    session_id: String,
    archive_path: String,
    target_dir: String,
    entry_name: String,
    directory: bool,
    conflict: Option<Conflict>,
    expected_target: Option<FileVersion>,
    retrying: Option<bool>,
    task_token: Option<String>,
) -> AppResult<bool> {
    let control = TransferControl::lookup(&state.transfers, task_token.as_deref())?;
    let transport = get_workspace_transport(&state, &session_id)?;
    let session = transfers::TransferSession { handle: &transport.handle, sftp: &transport.sftp };
    transfers::extract_remote(session, control, archive_path, target_dir, entry_name, directory, conflict, expected_target, retrying).await
}

pub(crate) use farink_core::remote_fs::shell_quote;

#[tauri::command]
pub async fn download_file(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
    local_dir: String,
    resume: Option<bool>,
    task_token: Option<String>,
    conflict: Option<Conflict>,
    expected_target: Option<FileVersion>,
    expected_source: Option<FileVersion>,
    on_progress: Channel<TransferProgress>,
) -> AppResult<String> {
    let control = TransferControl::lookup(&state.transfers, task_token.as_deref())?;
    let transport = get_workspace_transport(&state, &session_id)?;
    let session = transfers::TransferSession { handle: &transport.handle, sftp: &transport.sftp };
    transfers::download_file(session, control, task_token.as_deref(), remote_path, local_dir, resume, conflict, expected_target, expected_source, &|sample| { let _ = on_progress.send(sample); }).await
}

#[tauri::command]
pub async fn discard_transfer_partial(
    state: State<'_, AppState>,
    session_id: Option<String>,
    task_token: String,
    directory: String,
    remote: bool,
    folder: Option<bool>,
) -> AppResult<()> {
    if remote {
        let session_id = session_id.ok_or_else(|| AppError::local_only("重连后可清理远程临时文件"))?;
        let transport = get_workspace_transport(&state, &session_id)?;
        let sftp = sftp_for(&transport).await?;
        transfers::discard_remote_partial(&sftp, &directory, &task_token, folder.unwrap_or_default()).await
    } else {
        transfers::discard_local_partial(&directory, &task_token, folder.unwrap_or_default()).await
    }
}

#[tauri::command]
pub async fn download_dir(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
    local_dir: String,
    retrying: Option<bool>,
    task_token: Option<String>,
    conflict: Option<Conflict>,
    on_progress: Channel<TransferProgress>,
) -> AppResult<String> {
    let control = TransferControl::lookup(&state.transfers, task_token.as_deref())?;
    let transport = get_workspace_transport(&state, &session_id)?;
    let session = transfers::TransferSession { handle: &transport.handle, sftp: &transport.sftp };
    transfers::download_dir(session, control, task_token.as_deref(), remote_path, local_dir, retrying, conflict, &|sample| { let _ = on_progress.send(sample); }).await
}

#[tauri::command]
pub async fn read_local_file(path: String, max_bytes: Option<u64>) -> AppResult<FileContent> {
    transfers::read_local_file(path, max_bytes).await
}

#[tauri::command]
pub async fn read_remote_file(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    max_bytes: Option<u64>,
) -> AppResult<FileContent> {
    let limit = remote_fs::preview_limit(max_bytes);
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    match remote_fs::preview(&sftp, &path, limit).await {
        Err(error) if sftp_interrupted(&error) => {
            let replacement = replace_sftp(&session, &sftp).await?;
            remote_fs::preview(&replacement, &path, limit).await
                .map_err(|error| AppError::ssh("恢复 SFTP 后读取文件失败", error))
        }
        result => result.map_err(|error| AppError::ssh("读取远程文件失败", error)),
    }
}

#[tauri::command]
pub async fn read_remote_file_segment(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    start_byte: Option<u64>,
    end_byte: Option<u64>,
) -> AppResult<FileSegment> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    let result = match remote_fs::preview_segment(&sftp, &path, start_byte, end_byte).await {
        Err(error) if sftp_interrupted(&error) => {
            let replacement = replace_sftp(&session, &sftp).await?;
            remote_fs::preview_segment(&replacement, &path, start_byte, end_byte).await
        }
        result => result,
    };
    result.map_err(|error| AppError::ssh("读取文件片段失败", error))
}

#[tauri::command]
pub async fn read_live_remote_file(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    cursor: Option<LiveFileCursor>,
) -> AppResult<LiveFileChunk> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    let result = match remote_fs::read_live_file(&sftp, &path, cursor.as_ref()).await {
        Err(error) if sftp_interrupted(&error) => {
            let replacement = replace_sftp(&session, &sftp).await?;
            remote_fs::read_live_file(&replacement, &path, cursor.as_ref()).await
        }
        result => result,
    };
    result.map_err(|error| AppError::ssh("读取实时预览失败", error))
}

#[tauri::command]
pub async fn create_local_dir(path: String) -> AppResult<()> {
    transfers::create_local_dir(path).await
}
#[tauri::command]
pub async fn local_checksum(path: String) -> AppResult<String> {
    transfers::local_checksum(path).await
}
#[tauri::command]
pub async fn export_draft(directory: String, name: String, content: String) -> AppResult<String> {
    transfers::export_draft(directory, name, content).await
}
#[tauri::command]
pub async fn create_remote_dir(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> AppResult<()> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    sftp.create_dir(path)
        .await
        .map_err(|error| AppError::ssh("创建远程目录失败", error))
}

#[tauri::command]
pub async fn rename_local(path: String, new_path: String) -> AppResult<()> {
    transfers::rename_local(path, new_path).await
}
#[tauri::command]
pub async fn rename_remote(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    new_path: String,
) -> AppResult<()> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    sftp.rename(path, new_path)
        .await
        .map_err(|error| AppError::ssh("重命名失败", error))
}

#[tauri::command]
pub async fn delete_local(path: String) -> AppResult<()> {
    transfers::delete_local(path).await
}

#[tauri::command]
pub async fn delete_remote(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> AppResult<()> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    remove_remote_tree(&sftp, &path).await
}

async fn remove_remote_tree(sftp: &SftpSession, path: &str) -> AppResult<()> {
    remote_fs::remove_tree(sftp, path).await.map_err(AppError::ssh_only)
}
/// Returns the shared SFTP subsystem for this SSH connection.
pub(crate) async fn sftp_for(session: &WorkspaceTransport) -> AppResult<Arc<SftpSession>> {
    let mut guard = session.sftp.lock().await;
    if let Some(existing) = guard.as_ref() {
        return Ok(existing.clone());
    }
    let sftp = Arc::new(open_sftp(&session.handle).await?);
    *guard = Some(sftp.clone());
    Ok(sftp)
}

fn sftp_interrupted(error: &SftpError) -> bool {
    match error {
        SftpError::Timeout | SftpError::IO(_) | SftpError::UnexpectedBehavior(_) => true,
        SftpError::Status(status) => matches!(status.status_code, StatusCode::NoConnection | StatusCode::ConnectionLost),
        _ => false,
    }
}

pub(super) async fn transfer_sftp(session: &WorkspaceTransport, retrying: bool) -> AppResult<Arc<SftpSession>> {
    let sftp = sftp_for(session).await?;
    if retrying {
        if let Err(error) = sftp.metadata(".").await {
            if sftp_interrupted(&error) {
                return replace_sftp(session, &sftp).await;
            }
        }
    }
    Ok(sftp)
}

async fn replace_sftp(
    session: &WorkspaceTransport, failed: &Arc<SftpSession>,
) -> AppResult<Arc<SftpSession>> {
    let mut guard = session.sftp.lock().await;
    if let Some(current) = guard.as_ref().filter(|current| !Arc::ptr_eq(current, failed)) {
        return Ok(current.clone());
    }
    *guard = None;
    let replacement = Arc::new(open_sftp(&session.handle).await?);
    *guard = Some(replacement.clone());
    Ok(replacement)
}

pub(super) async fn open_sftp(handle: &client::Handle<ClientHandler>) -> AppResult<SftpSession> {
    remote_fs::open(handle).await.map_err(AppError::ssh_only)
}

fn home_dir() -> PathBuf {
    crate::ssh::client::home_dir().unwrap_or_else(|| PathBuf::from("."))
}
