//! Shared local file browsing and SFTP transfers.
mod sync;
pub use sync::{export_draft, local_checksum};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use russh::{client, ChannelMsg};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};
use tokio::sync::Mutex;

use super::file_tx::{
    commit_new_local, commit_remote, local_destination, matching_prefix, part_name, remote_destination,
    remote_metadata, verify_overwrite, verify_source,
};
pub use super::file_tx::{Conflict, FileVersion};
use super::transfer_control::TransferControl;
use crate::error::{AppError, AppResult};
use crate::models::{
    CompressedArchive, DirListing, DirectoryProgress, FileContent, FsEntry, TransferProgress,
};
use crate::remote_fs::{
    self, build_content, join_remote, preview_limit, shell_quote, sort_entries,
};

pub struct TransferSession<'a, H: client::Handler> {
    pub handle: &'a client::Handle<H>,
    pub sftp: &'a Mutex<Option<Arc<SftpSession>>>,
}

impl<H: client::Handler> TransferSession<'_, H> {
    pub async fn sftp(&self, retrying: bool) -> AppResult<Arc<SftpSession>> {
        let mut active = self.sftp.lock().await;
        if let Some(sftp) = active.as_ref() {
            if !retrying
                || !matches!(sftp.metadata(".").await, Err(error) if remote_fs::interrupted(&error))
            {
                return Ok(sftp.clone());
            }
        }
        let sftp = Arc::new(
            remote_fs::open(self.handle)
                .await
                .map_err(AppError::ssh_only)?,
        );
        *active = Some(sftp.clone());
        Ok(sftp)
    }
}

/// An approved overwrite is bound to the target seen in the preview. A
/// subsequent deletion is a change too, not permission to recreate the file.
fn verify_target_presence(
    conflict: Option<Conflict>,
    expected: Option<&FileVersion>,
    exists: bool,
) -> AppResult<()> {
    if !exists && expected.is_some() && conflict == Some(Conflict::Overwrite) {
        return Err(AppError::local_only("目标文件已改变，请刷新目录并重新确认覆盖"));
    }
    Ok(())
}

pub async fn upload_file<H: client::Handler>(
    session: TransferSession<'_, H>,
    control: TransferControl,
    task_token: Option<&str>,
    local_path: String,
    remote_dir: String,
    resume: Option<bool>,
    conflict: Option<Conflict>,
    expected_target: Option<FileVersion>,
    expected_source: Option<FileVersion>,
    on_progress: &(dyn Fn(TransferProgress) + Send + Sync),
) -> AppResult<String> {
    let sftp = session.sftp(resume.unwrap_or(false)).await?;
    let source = PathBuf::from(&local_path);
    let name = source
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| AppError::local_only("无效的文件名"))?;
    let Some((target, original)) = remote_destination(
        &sftp,
        &remote_dir,
        name,
        conflict.unwrap_or_default(),
        false,
    )
    .await?
    else {
        return Ok(String::new());
    };
    verify_target_presence(conflict, expected_target.as_ref(), original.is_some())?;
    if let Some(metadata) = &original {
        verify_overwrite(
            expected_target.as_ref(),
            metadata.size.unwrap_or(0),
            metadata.mtime.map(u64::from),
        )?;
    }
    let partial = join_remote(&remote_dir, &part_name(task_token)?);
    if resume == Some(true) && expected_source.is_some() && conflict == Some(Conflict::KeepBoth)
        && remote_metadata(&sftp, &partial).await?.is_none()
    {
        return Err(AppError::local_only("未找到续传的临时文件，请先核对目标是否已经完成"));
    }
    let metadata = if expected_source.is_some() {
        tokio::fs::symlink_metadata(&source).await
    } else {
        tokio::fs::metadata(&source).await
    }.map_err(|error| AppError::local("读取本机文件失败", error))?;
    if !metadata.is_file() {
        return Err(AppError::local_only("仅支持传输普通文件"));
    }
    sync::verify_hashes(&sftp, &source, &target, expected_source.as_ref(), expected_target.as_ref(), &control).await?;
    let size = metadata.len();
    let progress = std::sync::Mutex::new(Progress::new(on_progress, size, &control));
    let result = send_file(
        &session,
        &sftp,
        &source,
        Some(&target),
        &partial,
        original.as_ref(),
        resume.unwrap_or(false),
        expected_source.as_ref(),
        &progress,
    )
    .await;
    if result.is_err() && (task_token.is_none() ||
        control.is_cancelled() && (expected_source.is_none() || !control.is_interrupted())) {
        let _ = sftp.remove_file(&partial).await;
    }
    result?;
    progress.into_inner().unwrap_or_else(|e| e.into_inner()).done();
    Ok(target)
}

pub async fn upload_dir<H: client::Handler>(
    session: TransferSession<'_, H>,
    control: TransferControl,
    task_token: Option<&str>,
    local_path: String,
    remote_dir: String,
    conflict: Option<Conflict>,
    retrying: Option<bool>,
    exclusions: &[String],
    on_progress: &(dyn Fn(TransferProgress) + Send + Sync),
) -> AppResult<()> {
    let sftp = session.sftp(retrying.unwrap_or(false)).await?;

    let source = PathBuf::from(&local_path);
    let folder_name = source
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| AppError::ssh_only("无效的文件夹名"))?;
    if !tokio::fs::symlink_metadata(&source)
        .await
        .map_err(|error| AppError::ssh("读取本地文件夹失败", error))?
        .is_dir()
    {
        return Err(AppError::ssh_only("所选路径不是文件夹"));
    }

    let mut progress = Progress::new(on_progress, 0, &control);
    progress.directory = Some(DirectoryProgress {
        scanning: true,
        ..Default::default()
    });
    progress.baseline(0);
    let shared = std::sync::Mutex::new(progress);
    let policy = conflict.unwrap_or_default();
    let Some((remote_root, original)) =
        remote_destination(&sftp, &remote_dir, folder_name, policy, true).await?
    else {
        return Ok(());
    };
    let policy = if original.is_some() {
        policy
    } else {
        Conflict::Reject
    };
    let (working_root, resuming) = if original.is_some() {
        (remote_root.clone(), false)
    } else {
        let stage = join_remote(&remote_dir, &part_name(task_token)?);
        let resume = retrying == Some(true) && task_token.is_some();
        let exists = resume && remote_metadata(&sftp, &stage).await?
            .is_some_and(|m| m.file_type().is_dir());
        if !exists {
            if resume && conflict == Some(Conflict::KeepBoth) {
                return Err(AppError::local_only("未找到续传目录，请先核对目标是否已经完成"));
            }
            sftp.create_dir(&stage)
                .await
                .map_err(|error| AppError::ssh("创建远程临时目录失败", error))?;
        }
        (stage, exists)
    };
    let result: AppResult<()> = async {
        // Only parallelize independent writes into our own private staging tree.
        let limit = if original.is_none() { 3 } else { 1 };
        let mut batch = Vec::with_capacity(limit);
        let mut stack = vec![(source, working_root.clone())];
        while let Some((local_dir, remote_path)) = stack.pop() {
            control.wait().await?;
            // A changed source must never publish stale files from a checkpoint.
            let mut remaining = std::collections::HashSet::new();
            if resuming {
                for entry in control.run(sftp.read_dir(&remote_path)).await?
                    .map_err(|e| AppError::ssh("检查远程续传目录失败", e))? {
                    let name = entry.file_name();
                    if name != "." && name != ".." { remaining.insert(name); }
                }
            }
            let mut reader = tokio::fs::read_dir(&local_dir)
                .await
                .map_err(|error| AppError::ssh("读取本地目录失败", error))?;
            while let Some(entry) = reader
                .next_entry()
                .await
                .map_err(|error| AppError::ssh("读取本地目录失败", error))?
            {
                control.wait().await?;
                let name = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| AppError::local_only("无法上传非 UTF-8 文件名"))?;
                if internal_transfer_entry(&name) || excluded(&name, exclusions) {
                    continue;
                }
                let metadata = tokio::fs::symlink_metadata(entry.path())
                    .await
                    .map_err(|error| AppError::local("读取本地文件信息失败", error))?;
                if metadata.is_dir() {
                    remaining.remove(&name);
                    let child = join_remote(&remote_path, &name);
                    ensure_remote_dir(&sftp, &child).await?;
                    stack.push((entry.path(), child));
                } else if metadata.is_file() {
                    let resume = remaining.remove(&name);
                    {
                        let mut progress = shared.lock().unwrap_or_else(|e| e.into_inner());
                        progress.total = progress.total.saturating_add(metadata.len());
                        if let Some(dir) = &mut progress.directory {
                            dir.scanned += 1;
                        }
                        progress.record(0);
                    }
                    batch.push(UploadItem {
                        staged: original.is_none(),
                        resume,
                        path: entry.path(),
                        parent: remote_path.clone(),
                        name,
                        size: metadata.len(),
                        modified: metadata.modified().ok(),
                    });
                    if batch.len() == limit {
                        send_upload_batch(&session, &sftp, &shared, policy, &mut batch).await?;
                    }
                }
            }
            if !remaining.is_empty() {
                return Err(sync::stale_folder());
            }
        }
        {
            let mut progress = shared.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(dir) = &mut progress.directory {
                dir.scanning = false;
            }
            progress.report(false);
        }
        send_upload_batch(&session, &sftp, &shared, policy, &mut batch).await?;
        control.wait().await?;
        if original.is_none() {
            if remote_metadata(&sftp, &remote_root).await?.is_some() {
                return Err(AppError::local_only("目标目录已存在，原目录已保留"));
            }
            control.wait().await?;
            sftp.rename(&working_root, &remote_root)
                .await
                .map_err(|error| AppError::ssh("提交远程目录失败", error))?;
        }
        Ok(())
    }
    .await;
    if result.is_err() && original.is_none() && (task_token.is_none() ||
        control.is_cancelled() && !control.is_interrupted()) {
        let _ = remove_remote_tree(&sftp, &working_root).await;
    }
    result?;
    shared
        .into_inner()
        .unwrap_or_else(|e| e.into_inner())
        .done();
    Ok(())
}

pub async fn extract_remote<H: client::Handler>(
    session: TransferSession<'_, H>,
    control: TransferControl,
    archive_path: String,
    target_dir: String,
    entry_name: String,
    directory: bool,
    conflict: Option<Conflict>,
    expected_target: Option<FileVersion>,
    retrying: Option<bool>,
) -> AppResult<bool> {
    let sftp = session.sftp(retrying.unwrap_or(false)).await?;
    if entry_name.is_empty() || entry_name == "." || entry_name == ".." || entry_name.contains('/')
    {
        return Err(AppError::local_only("无效的解压目标名称"));
    }
    let target_dir = sftp
        .canonicalize(target_dir)
        .await
        .map_err(|error| AppError::ssh("定位解压目录失败", error))?;
    let (archive_parent, archive_name) = archive_path
        .rsplit_once('/')
        .ok_or_else(|| AppError::local_only("无效的远程压缩包路径"))?;
    let archive_parent = sftp
        .canonicalize(if archive_parent.is_empty() {
            "/"
        } else {
            archive_parent
        })
        .await
        .map_err(|error| AppError::ssh("定位远程压缩包失败", error))?;
    if archive_parent != target_dir || archive_name.is_empty() || !archive_name.ends_with(".zip") {
        return Err(AppError::local_only("压缩包必须位于目标目录中"));
    }
    let archive_path = join_remote(&archive_parent, archive_name);
    let archive = remote_metadata(&sftp, &archive_path)
        .await?
        .filter(|meta| meta.file_type().is_file())
        .ok_or_else(|| AppError::local_only("找不到普通 ZIP 文件"))?;
    let Some((target, original)) = remote_destination(
        &sftp,
        &target_dir,
        &entry_name,
        conflict.unwrap_or_default(),
        directory,
    )
    .await?
    else {
        return Ok(false);
    };
    verify_target_presence(conflict, expected_target.as_ref(), original.is_some())?;
    if directory && original.is_some() {
        return Err(AppError::local_only(
            "不能安全替换现有目录，压缩包已保留。请选择保留两份",
        ));
    }
    if let Some(metadata) = &original {
        verify_overwrite(
            expected_target.as_ref(),
            metadata.size.unwrap_or(0),
            metadata.mtime.map(u64::from),
        )?;
    }
    let stage = join_remote(&target_dir, &part_name(None)?);
    sftp.create_dir(&stage)
        .await
        .map_err(|error| AppError::ssh("创建临时解压目录失败", error))?;
    let result: AppResult<()> = async {
        extract_archive(session.handle, &archive_path, &stage, &control).await?;
        let source = join_remote(&stage, &entry_name);
        let metadata = remote_metadata(&sftp, &source)
            .await?
            .ok_or_else(|| AppError::local_only("压缩包未生成预期文件，压缩包已保留"))?;
        if metadata.is_symlink()
            || directory && !metadata.is_dir()
            || !directory && !metadata.is_regular()
        {
            return Err(AppError::local_only("解压结果类型不符，压缩包已保留"));
        }
        control.wait().await?;
        if directory {
            if remote_metadata(&sftp, &target).await?.is_some() {
                return Err(AppError::local_only("目标目录已存在，压缩包已保留"));
            }
            sftp.rename(&source, &target)
                .await
                .map_err(|error| AppError::ssh("提交解压目录失败，压缩包已保留", error))?;
        } else {
            commit_remote(session.handle, &sftp, &source, &target, original.as_ref()).await?;
        }
        Ok(())
    }
    .await;
    let _ = remove_remote_tree(&sftp, &stage).await;
    result?;
    let current = remote_metadata(&sftp, &archive_path).await.ok().flatten();
    let unchanged = current.is_some_and(|meta| {
        !meta.is_symlink()
            && meta.is_regular()
            && meta.size == archive.size
            && meta.mtime == archive.mtime
    });
    Ok(unchanged && sftp.remove_file(&archive_path).await.is_ok())
}

pub async fn download_file<H: client::Handler>(
    session: TransferSession<'_, H>,
    control: TransferControl,
    task_token: Option<&str>,
    remote_path: String,
    local_dir: String,
    resume: Option<bool>,
    conflict: Option<Conflict>,
    expected_target: Option<FileVersion>,
    expected_source: Option<FileVersion>,
    on_progress: &(dyn Fn(TransferProgress) + Send + Sync),
) -> AppResult<String> {
    let sftp = session.sftp(resume.unwrap_or(false)).await?;
    let name = checked_local_name(remote_path.rsplit('/').next().unwrap_or_default())?;
    let dir = Path::new(&local_dir);
    let Some((target, overwrite)) =
        local_destination(dir, name, conflict.unwrap_or_default()).await?
    else {
        return Ok(String::new());
    };
    verify_target_presence(conflict, expected_target.as_ref(), overwrite)?;
    let original = if overwrite {
        let metadata = tokio::fs::symlink_metadata(&target)
            .await
            .map_err(|error| AppError::local("检查本机文件失败", error))?;
        if !metadata.is_file() { return Err(AppError::local_only("仅支持传输普通文件")); }
        let modified = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs());
        verify_overwrite(expected_target.as_ref(), metadata.len(), modified)?;
        Some(metadata)
    } else {
        None
    };
    let partial = dir.join(part_name(task_token)?);
    if resume == Some(true) && expected_source.is_some() && conflict == Some(Conflict::KeepBoth) {
        if let Err(error) = tokio::fs::symlink_metadata(&partial).await {
            if error.kind() == std::io::ErrorKind::NotFound {
                return Err(AppError::local_only("未找到续传的临时文件，请先核对目标是否已经完成"));
            }
            return Err(AppError::local("检查本机续传文件失败", error));
        }
    }
    let result: AppResult<()> = async {
        let source = if expected_source.is_some() {
            sftp.symlink_metadata(&remote_path).await
        } else {
            sftp.metadata(&remote_path).await
        }.map_err(|e| AppError::ssh("读取远程文件信息失败", e))?;
        if !source.file_type().is_file() {
            return Err(AppError::local_only("仅支持传输普通文件"));
        }
        sync::verify_hashes(&sftp, &target, &remote_path, expected_target.as_ref(), expected_source.as_ref(), &control).await?;
        let mut remote = sftp
            .open(&remote_path)
            .await
            .map_err(|error| AppError::ssh("打开远程文件失败", error))?;
        let before = remote
            .metadata()
            .await
            .map_err(|error| AppError::ssh("读取远程文件信息失败", error))?;
        let size = before
            .size
            .ok_or_else(|| AppError::local_only("服务器未返回源文件大小"))?;
        verify_source(expected_source.as_ref(), size, before.mtime.map(u64::from))?;
        let mut start = 0;
        if resume.unwrap_or(false) {
            match tokio::fs::symlink_metadata(&partial).await {
                Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {
                    let length = meta.len();
                    let mut staged = tokio::fs::File::open(&partial)
                        .await
                        .map_err(|error| AppError::local("打开本机续传文件失败", error))?;
                    if length <= size
                        && matching_prefix(&mut remote, &mut staged, length, &control).await?
                    {
                        start = length;
                    }
                    drop(staged);
                    if start == 0 {
                        tokio::fs::remove_file(&partial)
                            .await
                            .map_err(|error| AppError::local("重置本机临时文件失败", error))?;
                    }
                }
                Ok(_) => return Err(AppError::local_only("传输临时路径不是普通文件")),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(AppError::local("检查本机续传文件失败", error)),
            }
        }
        let mut local = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(start == 0)
            .open(&partial)
            .await
            .map_err(|error| AppError::local("打开本机临时文件失败", error))?;
        if start > 0 {
            local
                .seek(SeekFrom::Start(start))
                .await
                .map_err(|error| AppError::local("定位本机临时文件失败", error))?;
        }
        let mut progress = Progress::new(on_progress, size, &control);
        progress.baseline(start);
        stream_file(&mut remote, &mut local, size - start, &control, |n| {
            progress.record(n);
        })
        .await?;
        if let Some(original) = &original {
            local
                .set_permissions(original.permissions())
                .await
                .map_err(|error| AppError::local("保留本机文件权限失败", error))?;
        }
        local
            .sync_all()
            .await
            .map_err(|error| AppError::local("保存本机临时文件失败", error))?;
        drop(local);
        let after = remote
            .metadata()
            .await
            .map_err(|error| AppError::ssh("核对远程文件失败", error))?;
        if before.size != after.size || before.mtime != after.mtime {
            return Err(AppError::local_only("源文件在下载期间发生变化，请重试"));
        }
        control.wait().await?;
        if let Some(original) = original {
            let current = tokio::fs::symlink_metadata(&target)
                .await
                .map_err(|error| AppError::local("核对本机文件失败", error))?;
            if current.file_type().is_symlink()
                || !current.is_file()
                || current.len() != original.len()
                || current.modified().ok() != original.modified().ok()
            {
                return Err(AppError::local_only(
                    "本机目标在下载期间发生变化，原文件已保留",
                ));
            }
            tokio::fs::rename(&partial, &target)
                .await
                .map_err(|error| AppError::local("替换本机文件失败", error))?;
        } else {
            commit_new_local(&partial, &target).await?;
        }
        progress.done();
        Ok(())
    }
    .await;
    if result.is_err() && (task_token.is_none() ||
        control.is_cancelled() && (expected_source.is_none() || !control.is_interrupted())) {
        let _ = tokio::fs::remove_file(&partial).await;
    }
    result?;
    Ok(target.display().to_string())
}

pub async fn download_dir<H: client::Handler>(
    session: TransferSession<'_, H>,
    control: TransferControl,
    task_token: Option<&str>,
    remote_path: String,
    local_dir: String,
    retrying: Option<bool>,
    conflict: Option<Conflict>,
    on_progress: &(dyn Fn(TransferProgress) + Send + Sync),
) -> AppResult<String> {
    let sftp = session.sftp(retrying.unwrap_or(false)).await?;
    let name = checked_local_name(remote_path.rsplit('/').next().unwrap_or_default())?;
    let dir = Path::new(&local_dir);
    let conflict = conflict.unwrap_or_default();
    if conflict == Conflict::Overwrite {
        return Err(AppError::local_only("下载文件夹时请选择保留两份或跳过"));
    }
    let Some((target, _)) = local_destination(dir, name, conflict).await? else {
        return Ok(String::new());
    };
    if !remote_metadata(&sftp, &remote_path)
        .await?
        .is_some_and(|meta| meta.file_type().is_dir())
    {
        return Err(AppError::local_only("远程路径不是普通目录"));
    }
    control.wait().await?;
    let stage = dir.join(part_name(task_token)?);
    let resume = retrying == Some(true) && task_token.is_some();
    let resuming = resume && tokio::fs::symlink_metadata(&stage).await.is_ok_and(|m| m.is_dir());
    if !resuming {
        if resume && conflict == Conflict::KeepBoth {
            return Err(AppError::local_only("未找到续传目录，请先核对目标是否已经完成"));
        }
        tokio::fs::create_dir(&stage)
            .await
            .map_err(|error| AppError::local("创建本机临时目录失败", error))?;
    }
    // Bound the listing backlog. All workers share one SFTP session, cancel
    // signal and progress clock. No detached task can outlive the staging dir.
    let mut progress = Progress::new(on_progress, 0, &control);
    progress.directory = Some(DirectoryProgress {
        scanning: true,
        ..Default::default()
    });
    progress.baseline(0);
    let shared = std::sync::Mutex::new(progress);
    let (tx, rx) = tokio::sync::mpsc::channel(24);
    let queue = Mutex::new(rx);
    let scan = async {
        let mut folders = vec![(remote_path, stage.clone())];
        while let Some((remote_dir, local_dir)) = folders.pop() {
            let mut remaining = std::collections::HashSet::new();
            if resuming {
                let err = |e| AppError::local("检查本机续传目录失败", e);
                let mut listing = tokio::fs::read_dir(&local_dir).await.map_err(err)?;
                while let Some(entry) = listing.next_entry().await.map_err(err)? {
                    control.wait().await?;
                    remaining.insert(entry.file_name().into_string().map_err(|_| sync::stale_folder())?);
                }
            }
            let entries = control
                .run(sftp.read_dir(&remote_dir))
                .await?
                .map_err(|error| AppError::ssh("读取远程目录失败", error))?;
            for entry in entries {
                control.wait().await?;
                let name = entry.file_name();
                let kind = entry.file_type();
                if name == "." || name == ".." || internal_transfer_entry(&name)
                    || !kind.is_dir() && !kind.is_file() {
                    continue;
                }
                let name = checked_local_name(&name)?;
                let local_child = local_dir.join(name);
                let remote_child = join_remote(&remote_dir, name);
                let exists = remaining.remove(name);
                if kind.is_dir() {
                    if exists {
                        if !tokio::fs::symlink_metadata(&local_child).await.is_ok_and(|m| m.is_dir()) {
                            return Err(sync::stale_folder());
                        }
                    } else {
                        tokio::fs::create_dir(&local_child)
                            .await
                            .map_err(|error| AppError::local("创建本机子目录失败", error))?;
                    }
                    folders.push((remote_child, local_child));
                } else {
                    let metadata = entry.metadata();
                    let size = metadata
                        .size
                        .ok_or_else(|| AppError::local_only("服务器未返回源文件大小"))?;
                    {
                        let mut progress = shared.lock().unwrap_or_else(|err| err.into_inner());
                        progress.total = progress.total.saturating_add(size);
                        if let Some(dir) = &mut progress.directory {
                            dir.scanned += 1;
                        }
                        progress.record(0);
                    }
                    tx.send((remote_child, local_child, size, metadata.mtime, exists))
                        .await
                        .map_err(|_| AppError::local_only("文件下载已停止"))?;
                }
            }
            if !remaining.is_empty() { return Err(sync::stale_folder()); }
        }
        drop(tx);
        let mut progress = shared.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(dir) = &mut progress.directory {
            dir.scanning = false;
        }
        progress.report(false);
        Ok::<(), AppError>(())
    };
    let worker = || async {
        loop {
            let item = { queue.lock().await.recv().await };
            let Some((remote_path, local_path, size, modified, exists)) = item else {
                break;
            };
            if !control.run(sftp.symlink_metadata(&remote_path)).await?
                .map_err(|e| AppError::ssh("读取远程文件信息失败", e))?.file_type().is_file() {
                return Err(sync::stale_folder());
            }
            let mut remote = control
                .run(sftp.open(&remote_path))
                .await?
                .map_err(|error| AppError::ssh("打开远程文件失败", error))?;
            if exists && sync::verified_download(&mut remote, &local_path, size, &control).await? {
                shared.lock().unwrap_or_else(|err| err.into_inner()).record(size);
            } else {
                let mut local = tokio::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&local_path)
                    .await
                    .map_err(|error| AppError::local("创建本机文件失败", error))?;
                stream_file(&mut remote, &mut local, size, &control, |n| {
                    shared.lock().unwrap_or_else(|err| err.into_inner()).record(n);
                }).await?;
                local.sync_all().await
                    .map_err(|error| AppError::local("保存本机文件失败", error))?;
            }
            let after = control
                .run(remote.metadata())
                .await?
                .map_err(|error| AppError::ssh("核对远程文件失败", error))?;
            if after.size != Some(size) || after.mtime != modified {
                return Err(AppError::local_only(format!(
                    "源文件在下载期间发生变化：{remote_path}"
                )));
            }
            let mut progress = shared.lock().unwrap_or_else(|err| err.into_inner());
            if let Some(dir) = &mut progress.directory {
                dir.completed += 1;
            }
            progress.record(0);
        }
        Ok::<(), AppError>(())
    };
    let result: AppResult<()> = async {
        // Keep worker state off the stack shared with the native request dispatcher.
        tokio::try_join!(
            scan,
            Box::pin(worker()),
            Box::pin(worker()),
            Box::pin(worker())
        )?;
        control.wait().await?;
        commit_new_local(&stage, &target).await
    }
    .await;
    if let Err(error) = result {
        if task_token.is_some() && (!control.is_cancelled() || control.is_interrupted()) {
            return Err(error);
        }
        // A cancelled worker may still have a filesystem operation finishing
        // on Tokio's blocking pool. Retry cleanup only for our private stage.
        for delay in [0, 50, 150, 300] {
            if delay > 0 {
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
            match tokio::fs::remove_dir_all(&stage).await {
                Ok(()) => break,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
                Err(err) if delay == 300 => {
                    return Err(AppError::local(
                        format!("下载中断，未能清理本机临时目录 {}", stage.display()),
                        err,
                    ))
                }
                Err(_) => continue,
            }
        }
        return Err(error);
    }
    shared.lock().unwrap_or_else(|err| err.into_inner()).done();
    Ok(target.display().to_string())
}

struct Progress<'a> {
    directory: Option<DirectoryProgress>,
    channel: &'a (dyn Fn(TransferProgress) + Send + Sync),
    control: &'a TransferControl,
    transferred: u64,
    total: u64,
    last_report: Instant,
    reported_bytes: u64,
    bytes_per_second: u64,
}

impl<'a> Progress<'a> {
    fn new(
        channel: &'a (dyn Fn(TransferProgress) + Send + Sync),
        total: u64,
        control: &'a TransferControl,
    ) -> Self {
        Self {
            channel,
            directory: None,
            control,
            transferred: 0,
            total,
            last_report: Instant::now(),
            reported_bytes: 0,
            bytes_per_second: 0,
        }
    }

    fn baseline(&mut self, existing_bytes: u64) {
        self.transferred += existing_bytes;
        self.reported_bytes = self.transferred;
        self.last_report = Instant::now();
        self.bytes_per_second = 0;
        self.report(false);
    }

    fn record(&mut self, bytes: u64) {
        if let Some(since) = self
            .control
            .running_since()
            .filter(|since| *since > self.last_report)
        {
            self.last_report = since;
            self.reported_bytes = self.transferred;
            self.bytes_per_second = 0;
        }
        self.transferred += bytes;
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_report);
        if elapsed < Duration::from_millis(120) {
            return;
        }
        let instantaneous = (self.transferred - self.reported_bytes) as f64 / elapsed.as_secs_f64();
        self.bytes_per_second = if self.bytes_per_second == 0 || elapsed >= Duration::from_secs(2) {
            instantaneous.round() as u64
        } else {
            (self.bytes_per_second as f64 * 0.65 + instantaneous * 0.35).round() as u64
        };
        self.last_report = now;
        self.reported_bytes = self.transferred;
        self.report(false);
    }

    fn report(&self, done: bool) {
        (self.channel)(TransferProgress {
            directory: self.directory,
            transferred: self.transferred,
            total: self.total,
            bytes_per_second: if done { 0 } else { self.bytes_per_second },
            done,
        });
    }

    fn done(&self) {
        self.report(true);
    }
}

async fn stream_file(
    source: &mut (impl tokio::io::AsyncRead + Unpin),
    target: &mut (impl tokio::io::AsyncWrite + Unpin),
    expected: u64,
    control: &TransferControl,
    mut report: impl FnMut(u64),
) -> AppResult<()> {
    // Avoid allocating a full window for every tiny file.
    let capacity = if expected >= 8 * 1024 * 1024 {
        256 * 1024
    } else {
        64 * 1024
    };
    let mut buffer = vec![0; expected.min(capacity) as usize];
    let mut remaining = expected;
    while remaining > 0 {
        let count = remaining.min(buffer.len() as u64) as usize;
        let read = control
            .run(source.read(&mut buffer[..count]))
            .await?
            .map_err(|error| AppError::ssh("读取源文件失败", error))?;
        if read == 0 {
            return Err(AppError::local_only("源文件在传输期间被截短"));
        }
        control
            .run(target.write_all(&buffer[..read]))
            .await?
            .map_err(|error| AppError::ssh("写入临时文件失败", error))?;
        remaining -= read as u64;
        report(read as u64);
    }
    control
        .run(target.flush())
        .await?
        .map_err(|error| AppError::ssh("刷新临时文件失败", error))
}

async fn send_file<H: client::Handler>(
    session: &TransferSession<'_, H>,
    sftp: &SftpSession,
    source: &Path,
    target: Option<&str>,
    partial: &str,
    original: Option<&FileAttributes>,
    resume: bool,
    expected_source: Option<&FileVersion>,
    progress: &std::sync::Mutex<Progress<'_>>,
) -> AppResult<()> {
    let control = progress.lock().unwrap_or_else(|e| e.into_inner()).control;
    control.wait().await?;
    let mut local = tokio::fs::File::open(source)
        .await
        .map_err(|error| AppError::local("打开本机文件失败", error))?;
    let before = local
        .metadata()
        .await
        .map_err(|error| AppError::local("读取本机文件失败", error))?;
    let size = before.len();
    let modified = before
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|time| time.as_secs());
    verify_source(expected_source, size, modified)?;
    let mut start = 0;
    if resume {
        if let Some(meta) = remote_metadata(sftp, partial).await? {
            if !meta.file_type().is_file() {
                return Err(AppError::local_only("传输临时路径不是普通文件"));
            }
            let length = meta.size.ok_or_else(sync::stale_folder)?;
            let mut staged = sftp
                .open(partial)
                .await
                .map_err(|error| AppError::ssh("打开远程续传文件失败", error))?;
            if length <= size && matching_prefix(&mut local, &mut staged, length, control).await? {
                start = length;
            } else if target.is_none() {
                return Err(sync::stale_folder());
            }
            drop(staged);
            if target.is_none() && size == 0 { return Ok(()); }
            if start == 0 {
                sftp.remove_file(partial)
                    .await
                    .map_err(|error| AppError::ssh("重置远程临时文件失败", error))?;
            }
        }
    }
    if start > 0 {
        let mut progress = progress.lock().unwrap_or_else(|e| e.into_inner());
        if target.is_none() { progress.record(start); } else { progress.baseline(start); }
    }
    if start < size || start == 0 {
        let flags = if start > 0 {
            OpenFlags::WRITE
        } else {
            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE
        };
        let attributes = FileAttributes {
            permissions: original.map(|_| 0o600),
            ..Default::default()
        };
        let mut remote = sftp
            .open_with_flags_and_attributes(partial, flags, attributes)
            .await
            .map_err(|error| AppError::ssh("创建远程临时文件失败", error))?;
        if start > 0 {
            remote
                .seek(SeekFrom::Start(start))
                .await
                .map_err(|error| AppError::ssh("定位远程临时文件失败", error))?;
        }
        stream_file(&mut local, &mut remote, size - start, control, |n| {
            progress.lock().unwrap_or_else(|e| e.into_inner()).record(n);
        })
        .await?;
        remote
            .shutdown()
            .await
            .map_err(|error| AppError::ssh("关闭远程临时文件失败", error))?;
    }
    let after = local
        .metadata()
        .await
        .map_err(|error| AppError::local("核对本机文件失败", error))?;
    if after.len() != size || after.modified().ok() != before.modified().ok() {
        return Err(AppError::local_only("源文件在上传期间发生变化，请重试"));
    }
    control.wait().await?;
    if let Some(target) = target {
        commit_remote(session.handle, sftp, partial, target, original).await?;
    }
    Ok(())
}

pub async fn discard_local_partial(directory: &str, token: &str, folder: bool) -> AppResult<()> {
    let path = Path::new(directory).join(part_name(Some(token))?);
    match tokio::fs::symlink_metadata(&path).await {
        Ok(metadata) if folder && metadata.is_dir() => {
            tokio::fs::remove_dir_all(path).await.map_err(|error| AppError::local("删除本机续传目录失败", error))
        }
        Ok(metadata) if !folder && metadata.is_file() && !metadata.file_type().is_symlink() => {
            tokio::fs::remove_file(path).await.map_err(|error| AppError::local("删除本机临时文件失败", error))
        }
        Ok(_) => Err(AppError::local_only("传输临时路径不是普通文件")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(AppError::local("检查本机临时文件失败", error)),
    }
}

pub async fn discard_remote_partial(sftp: &SftpSession, directory: &str, token: &str, folder: bool) -> AppResult<()> {
    let path = join_remote(directory, &part_name(Some(token))?);
    let Some(metadata) = remote_metadata(sftp, &path).await? else { return Ok(()); };
    if folder && metadata.file_type().is_dir() {
        return remove_remote_tree(sftp, &path).await;
    }
    if folder || !metadata.file_type().is_file() {
        return Err(AppError::local_only("传输临时路径不是普通文件"));
    }
    sftp.remove_file(path).await.map_err(|error| AppError::ssh("删除远程临时文件失败", error))
}

pub fn compress_path_blocking(
    path: &str,
    temp_root: &Path,
    exclusions: &[String],
    control: &TransferControl,
    on_progress: &(dyn Fn(TransferProgress) + Send + Sync),
) -> AppResult<CompressedArchive> {
    control.wait_blocking()?;
    let source = PathBuf::from(path);
    let name = source
        .file_name()
        .and_then(|value| value.to_str())
        .map(str::to_owned)
        .ok_or_else(|| AppError::ssh_only("无效的文件名"))?;
    let archive_name = format!("{name}.zip");
    let (entries, total) = collect_archive_entries(source, name, exclusions, control)?;
    let mut progress = Progress::new(on_progress, total, control);

    let temp_dir = temp_root.join(format!("farink-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&temp_dir).map_err(|error| AppError::ssh("创建临时目录失败", error))?;

    let archive_path = temp_dir.join(&archive_name);
    match write_archive(entries, &archive_path, &mut progress) {
        Ok(size) => {
            progress.done();
            Ok(CompressedArchive {
                path: archive_path.to_string_lossy().to_string(),
                name: archive_name,
                size,
            })
        }
        Err(error) => {
            // Never leave a partial archive behind on failure.
            let _ = std::fs::remove_dir_all(&temp_dir);
            Err(error)
        }
    }
}

struct ArchiveEntry {
    source: PathBuf,
    name: String,
    size: Option<u64>,
}

fn collect_archive_entries(
    source: PathBuf,
    name: String,
    exclusions: &[String],
    control: &TransferControl,
) -> AppResult<(Vec<ArchiveEntry>, u64)> {
    let mut entries = Vec::new();
    let mut pending = vec![(source, name)];
    let mut total = 0u64;
    while let Some((source, name)) = pending.pop() {
        control.wait_blocking()?;
        let metadata = std::fs::symlink_metadata(&source)
            .map_err(|error| AppError::local("读取文件信息失败", error))?;
        if metadata.is_dir() {
            let children = std::fs::read_dir(&source)
                .map_err(|error| AppError::local("读取目录失败", error))?;
            for child in children {
                control.wait_blocking()?;
                let child = child.map_err(|error| AppError::local("读取目录失败", error))?;
                let filename = child.file_name().into_string()
                    .map_err(|_| AppError::local_only("无法压缩非 UTF-8 文件名"))?;
                if !excluded(&filename, exclusions) {
                    pending.push((child.path(), format!("{name}/{filename}")));
                }
            }
            entries.push(ArchiveEntry { source, name, size: None });
        } else if metadata.is_file() {
            let size = metadata.len();
            total = total.saturating_add(size);
            entries.push(ArchiveEntry { source, name, size: Some(size) });
        }
    }
    if entries.is_empty() {
        return Err(AppError::local_only("仅支持压缩普通文件或文件夹"));
    }
    Ok((entries, total))
}

fn write_archive(
    entries: Vec<ArchiveEntry>,
    archive_path: &Path,
    progress: &mut Progress<'_>,
) -> AppResult<u64> {
    let file = std::fs::File::create(archive_path)
        .map_err(|error| AppError::local("创建压缩包失败", error))?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    progress.report(false);
    for entry in entries {
        progress.control.wait_blocking()?;
        if let Some(size) = entry.size {
            zip.start_file(entry.name, options.large_file(size >= 2 * 1024 * 1024 * 1024))
                .map_err(|error| AppError::local("压缩失败", error))?;
            let mut input = std::fs::File::open(entry.source)
                .map_err(|error| AppError::local("读取文件失败", error))?;
            copy_into_archive(&mut input, &mut zip, size, progress)?;
        } else {
            zip.add_directory(entry.name, options)
                .map_err(|error| AppError::local("压缩失败", error))?;
        }
    }
    progress.control.wait_blocking()?;
    zip.finish()
        .map_err(|error| AppError::local("完成压缩失败", error))?;

    Ok(std::fs::metadata(archive_path)
        .map_err(|error| AppError::local("读取压缩包失败", error))?
        .len())
}

fn copy_into_archive(
    input: &mut impl std::io::Read,
    archive: &mut impl std::io::Write,
    mut remaining: u64,
    progress: &mut Progress<'_>,
) -> AppResult<()> {
    let mut buffer = [0; 64 * 1024];
    loop {
        progress.control.wait_blocking()?;
        let read = input
            .read(&mut buffer)
            .map_err(|error| AppError::local("读取文件失败", error))?;
        if read == 0 {
            if remaining == 0 {
                return Ok(());
            }
            return Err(AppError::local_only("源文件在压缩期间发生变化，请重试"));
        }
        if read as u64 > remaining {
            return Err(AppError::local_only("源文件在压缩期间发生变化，请重试"));
        }
        archive
            .write_all(&buffer[..read])
            .map_err(|error| AppError::local("压缩失败", error))?;
        remaining -= read as u64;
        progress.record(read as u64);
    }
}

#[cfg(test)]
mod compression_tests {
    use super::*;

    #[test]
    fn compression_reports_source_bytes_before_returning_archive_size() {
        struct TempDir(PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let temp = TempDir(std::env::temp_dir().join(format!("farink-test-{}", uuid::Uuid::new_v4())));
        let source = temp.0.join("source");
        std::fs::create_dir_all(source.join("empty")).unwrap();
        std::fs::create_dir_all(source.join(".git")).unwrap();
        std::fs::write(source.join(".git/config"), b"ignored").unwrap();
        std::fs::write(source.join("test.log"), b"ignored").unwrap();
        let contents = vec![b'a'; 128 * 1024];
        std::fs::write(source.join("data.txt"), &contents).unwrap();

        let samples = std::sync::Mutex::new(Vec::new());
        let archive = compress_path_blocking(
            source.to_str().unwrap(),
            &temp.0,
            &["*.log".into(), ".git".into()],
            &TransferControl::default(),
            &|sample| {
                let mut samples = samples.lock().unwrap();
                if samples.is_empty() {
                    // Advance past the progress throttle before the first chunk.
                    std::thread::sleep(Duration::from_millis(130));
                }
                samples.push(sample);
            },
        )
        .unwrap();

        let samples = samples.into_inner().unwrap();
        let total = contents.len() as u64;
        assert!(samples.iter().all(|sample| sample.total == total));
        assert_eq!(samples[0].transferred, 0);
        assert!(samples.iter().any(|sample| !sample.done && sample.transferred > 0 && sample.transferred < total));
        assert!(samples.last().unwrap().done);
        assert_eq!(samples.last().unwrap().transferred, total);
        assert!(archive.size < total);
        let mut zip = zip::ZipArchive::new(std::fs::File::open(&archive.path).unwrap()).unwrap();
        assert!(zip.by_name("source/empty/").unwrap().is_dir());
        assert_eq!(zip.by_name("source/data.txt").unwrap().size(), total);
    }
}

async fn extract_archive<H: client::Handler>(
    handle: &client::Handle<H>,
    archive_path: &str,
    target_dir: &str,
    control: &TransferControl,
) -> AppResult<()> {
    control.wait().await?;
    let archive = shell_quote(archive_path);
    let command = format!(
        "cd {dir} && if command -v unzip >/dev/null 2>&1; then unzip -n {archive} >/dev/null; \
         elif command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e {archive} .; \
         elif command -v busybox >/dev/null 2>&1; then busybox unzip -n {archive} >/dev/null; \
         else echo __FARINK_NO_UNZIP__; exit 127; fi",
        dir = shell_quote(target_dir),
    );

    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|error| AppError::ssh("打开解压通道失败", error))?;
    control.wait().await?;
    channel
        .exec(true, command)
        .await
        .map_err(|error| AppError::ssh("启动远程解压失败", error))?;

    let read = async {
        let mut output = String::new();
        let mut exit = None;
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    output.push_str(&String::from_utf8_lossy(&data));
                }
                ChannelMsg::ExitStatus { exit_status } => exit = Some(exit_status),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        (output, exit)
    };
    let outcome = control
        .run_until_cancelled(tokio::time::timeout(Duration::from_secs(300), read))
        .await;
    if outcome.is_err() {
        let _ = channel.signal(russh::Sig::TERM).await;
        let _ = channel.close().await;
    }
    let (output, exit) = outcome?.map_err(|_| AppError::ssh_only("远程解压超时；压缩包已保留"))?;

    if output.contains("__FARINK_NO_UNZIP__") {
        return Err(AppError::ssh_only(
            "服务器没有 unzip / python3 / busybox，无法解压；压缩包已保留",
        ));
    }
    if exit != Some(0) {
        return Err(AppError::ssh("远程解压失败；压缩包已保留", output.trim()));
    }
    Ok(())
}

fn internal_transfer_entry(name: &str) -> bool {
    name == ".farink-cache"
        || name.len() == 49
            && name.get(..8).is_some_and(|p| p.eq_ignore_ascii_case(".farink-"))
            && name.get(44..).is_some_and(|p| p.eq_ignore_ascii_case(".part"))
            && uuid::Uuid::parse_str(&name[8..44]).is_ok()
}

fn excluded(name: &str, rules: &[String]) -> bool {
    rules.iter().any(|rule| match rule.strip_prefix("*.") {
        Some(suffix) => name
            .strip_suffix(suffix)
            .is_some_and(|stem| stem.ends_with('.')),
        None => name == rule,
    })
}

struct UploadItem {
    staged: bool,
    resume: bool,
    path: PathBuf,
    parent: String,
    name: String,
    size: u64,
    modified: Option<std::time::SystemTime>,
}

async fn send_upload_batch<H: client::Handler>(
    session: &TransferSession<'_, H>,
    sftp: &SftpSession,
    shared: &std::sync::Mutex<Progress<'_>>,
    policy: Conflict,
    batch: &mut Vec<UploadItem>,
) -> AppResult<()> {
    let send = |item: Option<UploadItem>| async move {
        let Some(item) = item else {
            return Ok::<(), AppError>(());
        };
        let control = shared.lock().unwrap_or_else(|e| e.into_inner()).control;
        control.wait().await?;
        let (target, original) = if item.staged {
            (None, None)
        } else {
            let Some((target, original)) =
                remote_destination(sftp, &item.parent, &item.name, policy, false).await?
            else { return Ok(()); };
            (Some(target), original)
        };
        let metadata = tokio::fs::symlink_metadata(&item.path)
            .await
            .map_err(|error| AppError::local("检查上传文件失败", error))?;
        if !metadata.is_file()
            || metadata.len() != item.size
            || metadata.modified().ok() != item.modified
        {
            return Err(AppError::local_only("上传期间本地文件发生变化，请重试"));
        }
        // A private staging directory is itself committed atomically. Writing
        // its children directly gives every retry the same checkpoint path.
        let partial = if item.staged { join_remote(&item.parent, &item.name) }
            else { join_remote(&item.parent, &part_name(None)?) };
        if let Err(error) = send_file(
            session,
            sftp,
            &item.path,
            target.as_deref(),
            &partial,
            original.as_ref(),
            item.resume,
            None,
            shared,
        )
        .await
        {
            if !item.staged { let _ = sftp.remove_file(&partial).await; }
            return Err(error);
        }
        let mut progress = shared.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = &mut progress.directory {
            dir.completed += 1;
        }
        progress.record(0);
        Ok(())
    };
    // Finish all in-flight writers before removing the staging directory on error.
    debug_assert!(batch.len() <= 3);
    let (a, b, c) = tokio::join!(send(batch.pop()), send(batch.pop()), send(batch.pop()));
    a.and(b).and(c)
}

/// Creates a remote directory, tolerating an existing one. The parent must
/// already exist (folders are created top-down during upload).
async fn ensure_remote_dir(sftp: &SftpSession, path: &str) -> AppResult<()> {
    match sftp.create_dir(path.to_string()).await {
        Ok(_) => Ok(()),
        Err(_) => {
            let metadata = sftp
                .symlink_metadata(path)
                .await
                .map_err(|error| AppError::ssh("创建远程目录失败", error))?;
            if metadata.file_type().is_dir() {
                Ok(())
            } else {
                Err(AppError::ssh("远程路径已存在且不是目录", path))
            }
        }
    }
}

fn checked_local_name(name: &str) -> AppResult<&str> {
    let invalid = name.is_empty() || name == "." || name == ".." || name.contains(['/', '\0']);
    let windows_invalid = if cfg!(windows) {
        let stem = name
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end()
            .to_ascii_uppercase();
        let reserved = matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        });
        reserved
            || name.ends_with(['.', ' '])
            || name
                .chars()
                .any(|character| character <= '\u{1f}' || "\\:\"<>|?*".contains(character))
    } else {
        false
    };
    if invalid || windows_invalid {
        return Err(AppError::local_only(format!(
            "此名称无法保存到本机：{name}"
        )));
    }
    Ok(name)
}

#[cfg(test)]
mod download_tests {
    use super::checked_local_name;

    #[test]
    fn download_names_are_single_safe_path_segments() {
        for name in ["", ".", "..", "nested/file", "name\0suffix"] {
            assert!(checked_local_name(name).is_err(), "{name:?}");
        }
        if cfg!(windows) {
            for name in [
                "x\\child",
                "C:child",
                "CoN.txt",
                "LPT¹.csv",
                "name. ",
                "name?",
            ] {
                assert!(checked_local_name(name).is_err(), "{name:?}");
            }
        }
        for name in [".env", "文件夹", "archive.tar.gz", "COM12.txt"] {
            assert_eq!(checked_local_name(name).unwrap(), name);
        }
    }
}

pub async fn list_local_dir(path: Option<String>, home: &Path) -> AppResult<DirListing> {
    let target = path
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.to_path_buf());

    tokio::task::spawn_blocking(move || list_local_entries(&target))
        .await
        .map_err(|error| AppError::local("读取本机目录失败", error))?
}

fn list_local_entries(target: &Path) -> AppResult<DirListing> {
    let reader = std::fs::read_dir(target).map_err(|error| {
        AppError::local(format!("读取本机目录失败（{}）", target.display()), error)
    })?;

    let mut entries = Vec::new();
    for entry in reader {
        let entry = entry.map_err(|error| AppError::local("读取本机目录失败", error))?;
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        let file_type = metadata.file_type();
        let kind = if file_type.is_symlink() {
            "link"
        } else if file_type.is_dir() {
            "dir"
        } else if file_type.is_file() {
            "file"
        } else {
            "special"
        };
        entries.push(FsEntry {
            name: entry.file_name().to_string_lossy().to_string(),
            path: entry.path().to_string_lossy().to_string(),
            kind: kind.to_string(),
            size: if file_type.is_file() {
                metadata.len()
            } else {
                0
            },
            modified: metadata
                .modified()
                .ok()
                .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
                .map(|value| value.as_secs()),
        });
    }

    sort_entries(&mut entries);
    let parent = target
        .parent()
        .filter(|value| !value.as_os_str().is_empty())
        .map(|value| value.to_string_lossy().to_string());

    Ok(DirListing {
        path: target.to_string_lossy().to_string(),
        parent,
        entries,
    })
}

pub async fn read_local_file(path: String, max_bytes: Option<u64>) -> AppResult<FileContent> {
    let limit = preview_limit(max_bytes);
    let target = PathBuf::from(&path);
    let size = tokio::fs::metadata(&target)
        .await
        .map_err(|error| AppError::ssh("读取本机文件失败", error))?
        .len();
    let file = tokio::fs::File::open(&target)
        .await
        .map_err(|error| AppError::ssh("打开本机文件失败", error))?;

    let mut buffer = Vec::new();
    file.take(limit)
        .read_to_end(&mut buffer)
        .await
        .map_err(|error| AppError::ssh("读取本机文件失败", error))?;

    Ok(build_content(path, size, buffer, size > limit))
}

pub async fn create_local_dir(path: String) -> AppResult<()> {
    tokio::fs::create_dir_all(&path)
        .await
        .map_err(|error| AppError::ssh("创建本机目录失败", error))
}

pub async fn rename_local(path: String, new_path: String) -> AppResult<()> {
    tokio::fs::rename(&path, &new_path)
        .await
        .map_err(|error| AppError::ssh("重命名失败", error))
}

pub async fn delete_local(path: String) -> AppResult<()> {
    let metadata = tokio::fs::symlink_metadata(&path)
        .await
        .map_err(|error| AppError::ssh("读取本机文件信息失败", error))?;
    if metadata.file_type().is_dir() {
        tokio::fs::remove_dir_all(&path)
            .await
            .map_err(|error| AppError::ssh("删除目录失败", error))
    } else {
        tokio::fs::remove_file(&path)
            .await
            .map_err(|error| AppError::ssh("删除文件失败", error))
    }
}

async fn remove_remote_tree(sftp: &SftpSession, path: &str) -> AppResult<()> {
    remote_fs::remove_tree(sftp, path)
        .await
        .map_err(AppError::ssh_only)
}
