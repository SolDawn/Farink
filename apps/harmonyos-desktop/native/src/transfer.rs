use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex as SyncMutex;
use std::time::Instant;

use farink_core::models::{LocalRoot, TransferProgress};
use farink_core::transfer_control::{parse_token, TransferControl, TransferState};
use farink_core::transfers::{self, Conflict, FileVersion, TransferSession};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::watch;

use crate::{Failure, Result, TerminalService};

mod drop_copies;

#[derive(Deserialize)]
#[serde(
    tag = "command",
    content = "args",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Request {
    ListLocalRoots,
    InspectLocalDrop {
        paths: Vec<String>,
    },
    ListLocalDir {
        path: Option<String>,
    },
    ReadLocalFile {
        path: String,
        max_bytes: Option<u64>,
    },
    CreateLocalDir {
        path: String,
    },
    LocalChecksum { path: String },
    ExportDraft { directory: String, name: String, content: String },
    RenameLocal {
        path: String,
        new_path: String,
    },
    DeleteLocal {
        path: String,
    },
    BeginTransfer {
        task_token: String,
    },
    CancelTransfer {
        task_token: String,
        preserve: Option<bool>,
    },
    SetTransferPaused {
        task_token: String,
        paused: bool,
    },
    FinishTransfer {
        task_token: String,
    },
    DiscardTransferPartial {
        session_id: Option<String>,
        task_token: String,
        directory: String,
        remote: bool,
        folder: Option<bool>,
    },
    PruneDropCopies {
        retained_sources: Vec<String>,
    },
    ReleaseDropCopy {
        source_path: String,
    },
    UploadFile {
        session_id: String,
        local_path: String,
        remote_dir: String,
        resume: Option<bool>,
        task_token: Option<String>,
        conflict: Option<Conflict>,
        expected_target: Option<FileVersion>,
        expected_source: Option<FileVersion>,
        request_id: u64,
    },
    UploadDir {
        exclusions: Option<Vec<String>>,
        session_id: String,
        local_path: String,
        remote_dir: String,
        retrying: Option<bool>,
        task_token: Option<String>,
        conflict: Option<Conflict>,
        request_id: u64,
    },
    DownloadFile {
        session_id: String,
        remote_path: String,
        local_dir: String,
        resume: Option<bool>,
        task_token: Option<String>,
        conflict: Option<Conflict>,
        expected_target: Option<FileVersion>,
        expected_source: Option<FileVersion>,
        request_id: u64,
    },
    DownloadDir {
        session_id: String,
        remote_path: String,
        local_dir: String,
        retrying: Option<bool>,
        task_token: Option<String>,
        conflict: Option<Conflict>,
        request_id: u64,
    },
    CompressPath {
        exclusions: Option<Vec<String>>,
        path: String,
        task_token: Option<String>,
        request_id: Option<u64>,
    },
    ExtractRemote {
        session_id: String,
        archive_path: String,
        target_dir: String,
        entry_name: String,
        directory: bool,
        conflict: Option<Conflict>,
        expected_target: Option<FileVersion>,
        retrying: Option<bool>,
        task_token: Option<String>,
    },
    ReadTransferProgress {
        request_id: u64,
    },
}

fn local_error(error: std::io::Error) -> Failure {
    Failure::new(format!("无法访问本机文件：{error}"))
}

// A client that stops polling — a reload, or a request that timed out — never
// takes its entry back, so the table has to drop old samples itself instead of
// growing for the life of the process. Losing one tick of a progress bar is
// cheaper than leaking, and a live entry is rewritten by its next sample.
const PROGRESS_LIMIT: usize = 64;

fn store_progress(
    table: &SyncMutex<HashMap<u64, TransferProgress>>,
    request_id: u64,
    progress: TransferProgress,
) {
    let mut table = table.lock().unwrap();
    if table.len() >= PROGRESS_LIMIT && !table.contains_key(&request_id) {
        table.clear();
    }
    table.insert(request_id, progress);
}

impl TerminalService {
    async fn local_roots(&self) -> Result<Vec<LocalRoot>> {
        tokio::fs::create_dir_all(&self.local_files)
            .await
            .map_err(local_error)?;
        let mut roots = vec![LocalRoot {
            name: "Farink 文件".into(),
            path: self.local_files.to_string_lossy().into_owned(),
            kind: "home".into(),
        }];
        roots.extend(self.public_roots.lock().unwrap().iter().cloned());
        Ok(roots)
    }

    // Resolve the closest existing ancestor as well as existing targets. This
    // keeps paths supplied by the web UI inside the user-authorized roots.
    async fn local_path(&self, requested: Option<String>, allow_missing: bool) -> Result<String> {
        let roots = self.local_roots().await?;
        let path = requested
            .map(PathBuf::from)
            .unwrap_or_else(|| self.local_files.clone());
        if path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
        {
            return Err(Failure::new("请选择已授权的本机目录"));
        }
        for root in roots {
            let base = Path::new(&root.path);
            if !path.starts_with(base) {
                continue;
            }
            let canonical_base = tokio::fs::canonicalize(base).await.map_err(local_error)?;
            let mut ancestor = path.as_path();
            loop {
                match tokio::fs::canonicalize(ancestor).await {
                    Ok(absolute) if absolute.starts_with(&canonical_base) => {
                        return Ok(path.to_string_lossy().into_owned());
                    }
                    Err(error) if allow_missing && error.kind() == std::io::ErrorKind::NotFound => {
                        if tokio::fs::symlink_metadata(ancestor).await.is_ok() {
                            break;
                        }
                        let Some(parent) =
                            ancestor.parent().filter(|parent| parent.starts_with(base))
                        else {
                            break;
                        };
                        ancestor = parent;
                    }
                    _ => break,
                }
            }
        }
        Err(Failure::new("请选择已授权的本机文件或目录"))
    }

    async fn editable_path(&self, path: String, allow_missing: bool) -> Result<String> {
        let path = self.local_path(Some(path), allow_missing).await?;
        if self
            .local_roots()
            .await?
            .iter()
            .any(|root| Path::new(&root.path) == Path::new(&path))
        {
            return Err(Failure::new("无法修改本机根目录"));
        }
        Ok(path)
    }

    pub(crate) async fn transfer(&self, request: Request) -> Result<Value> {
        match request {
            Request::ListLocalRoots => Ok(json!(self.local_roots().await?)),
            Request::InspectLocalDrop { paths } => {
                let mut entries = Vec::new();
                for requested in paths {
                    let Ok(path) = self.local_path(Some(requested), false).await else {
                        continue;
                    };
                    let source = Path::new(&path);
                    let Some(name) = source.file_name().and_then(|name| name.to_str()) else {
                        continue;
                    };
                    let Ok(metadata) = tokio::fs::symlink_metadata(source).await else {
                        continue;
                    };
                    let kind = if metadata.is_file() { "file" } else if metadata.is_dir() { "dir" } else { continue };
                    entries.push(farink_core::models::FsEntry {
                        name: name.to_owned(),
                        path,
                        kind: kind.to_owned(),
                        size: if metadata.is_file() { metadata.len() } else { 0 },
                        modified: metadata.modified().ok()
                            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|time| time.as_secs()),
                    });
                }
                Ok(json!(entries))
            }
            Request::ListLocalDir { path } => {
                let path = self.local_path(path, false).await?;
                let mut listing =
                    transfers::list_local_dir(Some(path.clone()), &self.local_files).await?;
                if Path::new(&path) == self.local_files {
                    listing
                        .entries
                        .retain(|entry| entry.name != ".farink-cache");
                }
                if self
                    .local_roots()
                    .await?
                    .iter()
                    .any(|root| Path::new(&root.path) == Path::new(&path))
                {
                    listing.parent = None;
                }
                Ok(json!(listing))
            }
            Request::ReadLocalFile { path, max_bytes } => Ok(json!(
                transfers::read_local_file(self.local_path(Some(path), false).await?, max_bytes)
                    .await?
            )),
            Request::LocalChecksum { path } => Ok(json!(
                transfers::local_checksum(self.local_path(Some(path), false).await?).await?
            )),
            Request::ExportDraft { directory, name, content } => Ok(json!(
                transfers::export_draft(self.local_path(Some(directory), false).await?, name, content).await?
            )),
            Request::CreateLocalDir { path } => {
                transfers::create_local_dir(self.editable_path(path, true).await?).await?;
                Ok(Value::Null)
            }
            Request::RenameLocal { path, new_path } => {
                transfers::rename_local(
                    self.editable_path(path, false).await?,
                    self.editable_path(new_path, true).await?,
                )
                .await?;
                Ok(Value::Null)
            }
            Request::DeleteLocal { path } => {
                transfers::delete_local(self.editable_path(path, false).await?).await?;
                Ok(Value::Null)
            }
            Request::BeginTransfer { task_token } => {
                let id = parse_token(&task_token)?;
                let mut jobs = self.transfers.lock().unwrap();
                if *self.shutdown.borrow() {
                    return Err(Failure::new("Farink 正在退出"));
                }
                if let std::collections::hash_map::Entry::Vacant(entry) = jobs.entry(id) {
                    entry.insert(watch::channel(TransferState::Running(Instant::now())).0);
                    Ok(Value::Null)
                } else {
                    Err(Failure::new("传输已经启动"))
                }
            }
            Request::CancelTransfer { task_token, preserve } => {
                if let Some(job) = self
                    .transfers
                    .lock()
                    .unwrap()
                    .get(&parse_token(&task_token)?)
                {
                    job.send_replace(if preserve == Some(true) { TransferState::Interrupted } else { TransferState::Cancelled });
                }
                Ok(Value::Null)
            }
            Request::SetTransferPaused { task_token, paused } => {
                if let Some(job) = self
                    .transfers
                    .lock()
                    .unwrap()
                    .get(&parse_token(&task_token)?)
                {
                    job.send_if_modified(|mode| {
                        *mode = match (*mode, paused) {
                            (TransferState::Running(_), true) => TransferState::Paused,
                            (TransferState::Paused, false) => {
                                TransferState::Running(Instant::now())
                            }
                            _ => return false,
                        };
                        true
                    });
                }
                Ok(Value::Null)
            }
            Request::FinishTransfer { task_token } => {
                self.transfers
                    .lock()
                    .unwrap()
                    .remove(&parse_token(&task_token)?);
                Ok(Value::Null)
            }
            Request::ReadTransferProgress { request_id } => Ok(json!(self
                .transfer_progress
                .lock()
                .unwrap()
                .remove(&request_id))),
            Request::DiscardTransferPartial { session_id, task_token, directory, remote, folder } => {
                if remote {
                    let session_id = session_id.ok_or_else(|| Failure::new("重连后可清理远程临时文件"))?;
                    let transport = self.transport(&session_id)?;
                    let session = TransferSession { handle: &transport.handle, sftp: &transport.sftp };
                    let sftp = session.sftp(false).await?;
                    transfers::discard_remote_partial(&sftp, &directory, &task_token, folder.unwrap_or_default()).await?;
                } else {
                    let directory = self.local_path(Some(directory), false).await?;
                    transfers::discard_local_partial(&directory, &task_token, folder.unwrap_or_default()).await?;
                }
                Ok(Value::Null)
            }
            Request::PruneDropCopies { retained_sources } => {
                drop_copies::prune(&self.local_files, &retained_sources)
                    .await
                    .map_err(local_error)?;
                Ok(Value::Null)
            }
            Request::ReleaseDropCopy { source_path } => {
                drop_copies::release(&self.local_files, &source_path)
                    .await
                    .map_err(local_error)?;
                Ok(Value::Null)
            }
            Request::UploadFile {
                session_id,
                local_path,
                remote_dir,
                resume,
                task_token,
                conflict,
                expected_target,
                expected_source,
                request_id,
            } => {
                let path = self.local_path(Some(local_path), false).await?;
                let control = TransferControl::lookup(&self.transfers, task_token.as_deref())?;
                let transport = self.transport(&session_id)?;
                let session = TransferSession {
                    handle: &transport.handle,
                    sftp: &transport.sftp,
                };
                let report = |progress| self.record_progress(request_id, progress);
                Ok(json!(
                    transfers::upload_file(
                        session,
                        control,
                        task_token.as_deref(),
                        path,
                        remote_dir,
                        resume,
                        conflict,
                        expected_target,
                        expected_source,
                        &report
                    )
                    .await?
                ))
            }
            Request::UploadDir {
                exclusions,
                session_id,
                local_path,
                remote_dir,
                retrying,
                task_token,
                conflict,
                request_id,
            } => {
                let path = self.local_path(Some(local_path), false).await?;
                let control = TransferControl::lookup(&self.transfers, task_token.as_deref())?;
                let transport = self.transport(&session_id)?;
                let session = TransferSession {
                    handle: &transport.handle,
                    sftp: &transport.sftp,
                };
                let report = |progress| self.record_progress(request_id, progress);
                transfers::upload_dir(
                    session, control, task_token.as_deref(), path, remote_dir, conflict, retrying, &exclusions.unwrap_or_default(), &report,
                )
                .await?;
                Ok(Value::Null)
            }
            Request::DownloadFile {
                session_id,
                remote_path,
                local_dir,
                resume,
                task_token,
                conflict,
                expected_target,
                expected_source,
                request_id,
            } => {
                let path = self.local_path(Some(local_dir), false).await?;
                let control = TransferControl::lookup(&self.transfers, task_token.as_deref())?;
                let transport = self.transport(&session_id)?;
                let session = TransferSession {
                    handle: &transport.handle,
                    sftp: &transport.sftp,
                };
                let report = |progress| self.record_progress(request_id, progress);
                Ok(json!(
                    transfers::download_file(
                        session,
                        control,
                        task_token.as_deref(),
                        remote_path,
                        path,
                        resume,
                        conflict,
                        expected_target,
                        expected_source,
                        &report
                    )
                    .await?
                ))
            }
            Request::DownloadDir {
                session_id,
                remote_path,
                local_dir,
                retrying,
                task_token,
                conflict,
                request_id,
            } => {
                let path = self.local_path(Some(local_dir), false).await?;
                let control = TransferControl::lookup(&self.transfers, task_token.as_deref())?;
                let transport = self.transport(&session_id)?;
                let session = TransferSession {
                    handle: &transport.handle,
                    sftp: &transport.sftp,
                };
                let report = |progress| self.record_progress(request_id, progress);
                Ok(json!(
                    transfers::download_dir(
                        session,
                        control,
                        task_token.as_deref(),
                        remote_path,
                        path,
                        retrying,
                        conflict,
                        &report
                    )
                    .await?
                ))
            }
            Request::CompressPath { path, task_token, request_id, exclusions } => {
                let path = self.local_path(Some(path), false).await?;
                let control = TransferControl::lookup(&self.transfers, task_token.as_deref())?;
                let cache = self.local_files.join(".farink-cache");
                let progress = self.transfer_progress.clone();
                Ok(json!(tokio::task::spawn_blocking(move || {
                    transfers::compress_path_blocking(&path, &cache, &exclusions.unwrap_or_default(), &control, &|sample| {
                        if let Some(id) = request_id {
                            store_progress(&progress, id, sample);
                        }
                    })
                })
                .await
                .map_err(|error| Failure::new(format!(
                    "压缩任务失败：{error}"
                )))??))
            }
            Request::ExtractRemote {
                session_id,
                archive_path,
                target_dir,
                entry_name,
                directory,
                conflict,
                expected_target,
                retrying,
                task_token,
            } => {
                let control = TransferControl::lookup(&self.transfers, task_token.as_deref())?;
                let transport = self.transport(&session_id)?;
                let session = TransferSession {
                    handle: &transport.handle,
                    sftp: &transport.sftp,
                };
                Ok(json!(
                    transfers::extract_remote(
                        session,
                        control,
                        archive_path,
                        target_dir,
                        entry_name,
                        directory,
                        conflict,
                        expected_target,
                        retrying
                    )
                    .await?
                ))
            }
        }
    }

    fn record_progress(&self, request_id: u64, progress: TransferProgress) {
        store_progress(&self.transfer_progress, request_id, progress);
    }
}
