use super::{checked_local_name, commit_new_local, part_name};
use crate::error::{AppError, AppResult};
use crate::transfer_control::TransferControl;
use russh_sftp::client::SftpSession;
use sha2::{Digest, Sha256};
use std::path::Path;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeek, AsyncSeekExt, AsyncWriteExt};

/// Size and modification time are not enough when an edit and a sync both
/// happen within a second. Recheck preview digests before touching any bytes.
pub(super) async fn verify_hashes(
    sftp: &SftpSession,
    local: &Path,
    remote: &str,
    local_version: Option<&super::FileVersion>,
    remote_version: Option<&super::FileVersion>,
    control: &TransferControl,
) -> AppResult<()> {
    let changed = || AppError::local_only("文件内容在比较后发生变化，请重新比较文件夹");
    if let Some(hash) = local_version.and_then(|v| v.sha256.as_deref()) {
        let digest = control
            .run(local_checksum(local.display().to_string()))
            .await??;
        if !hash.eq_ignore_ascii_case(&digest) {
            return Err(changed());
        }
    }
    if let Some(hash) = remote_version.and_then(|v| v.sha256.as_deref()) {
        let digest = control
            .run(crate::remote_fs::checksum(sftp, remote))
            .await?
            .map_err(AppError::ssh_only)?;
        if !hash.eq_ignore_ascii_case(&digest) {
            return Err(changed());
        }
    }
    Ok(())
}

pub(super) fn stale_folder() -> AppError {
    AppError::local_only("源目录或续传内容已变化，请取消任务后重新选择目录")
}

/// Only publish a prior staged file if it still matches the source byte for
/// byte. Restart incomplete children exclusively instead of mutating them in
/// place, so a link to a different file can never turn into a write target.
pub(super) async fn verified_download(
    source: &mut (impl AsyncRead + AsyncSeek + Unpin),
    path: &Path,
    size: u64,
    control: &TransferControl,
) -> AppResult<bool> {
    let err = |e| AppError::local("检查本机续传文件失败", e);
    let metadata = tokio::fs::symlink_metadata(path).await.map_err(err)?;
    if !metadata.is_file() || metadata.len() > size {
        return Err(stale_folder());
    }
    let mut file = tokio::fs::File::open(path).await.map_err(err)?;
    if !super::matching_prefix(source, &mut file, metadata.len(), control).await? {
        return Err(stale_folder());
    }
    if metadata.len() == size {
        return Ok(true);
    }
    drop(file);
    source.rewind().await.map_err(err)?;
    tokio::fs::remove_file(path).await.map_err(err)?;
    Ok(false)
}

/// Both the temporary file and the destination are in the chosen directory.
/// A concurrent file creation must never turn a draft export into an overwrite.
pub async fn export_draft(directory: String, name: String, content: String) -> AppResult<String> {
    // Leave headroom to export a draft that outgrew the remote editor limit.
    if content.len() > 16 * 1024 * 1024 {
        return Err(AppError::local_only("草稿超过 16 MB"));
    }
    let directory = Path::new(&directory);
    let target = directory.join(checked_local_name(&name)?);
    let stage = directory.join(part_name(None)?);
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .open(&stage)
        .await
        .map_err(|e| AppError::local("创建草稿失败", e))?;
    let write = async {
        file.write_all(content.as_bytes()).await?;
        file.sync_all().await
    }
    .await;
    drop(file);
    let result = match write {
        Ok(()) => commit_new_local(&stage, &target).await,
        Err(e) => Err(AppError::local("保存本机草稿失败", e)),
    };
    if result.is_err() {
        let _ = tokio::fs::remove_file(&stage).await;
    }
    result.map(|_| target.display().to_string())
}

pub async fn local_checksum(path: String) -> AppResult<String> {
    let err = |e| AppError::local("校验本机文件失败", e);
    let before = tokio::fs::symlink_metadata(&path).await.map_err(err)?;
    if !before.is_file() {
        return Err(AppError::local_only("只能校验普通文件"));
    }
    let mut file = tokio::fs::File::open(&path).await.map_err(err)?;
    let mut buffer = vec![0; 64 * 1024];
    let mut hash = Sha256::new();
    let mut read = 0u64;
    while read <= before.len() {
        let n = file.read(&mut buffer).await.map_err(err)?;
        if n == 0 {
            break;
        }
        read += n as u64;
        hash.update(&buffer[..n]);
    }
    let after = tokio::fs::symlink_metadata(&path).await.map_err(err)?;
    if !after.is_file()
        || read != before.len()
        || after.len() != read
        || after.modified().ok() != before.modified().ok()
    {
        return Err(AppError::local_only("校验期间文件发生变化，请重试"));
    }
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in hash.finalize() {
        write!(&mut hex, "{byte:02x}").expect("writing to a String");
    }
    Ok(hex)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn only_reuse_verified_full_files() {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let control = TransferControl::default();
        let mut source = std::io::Cursor::new(b"hello");
        tokio::fs::write(&path, b"hello").await.unwrap();
        assert!(verified_download(&mut source, &path, 5, &control)
            .await
            .unwrap());
        tokio::fs::write(&path, b"other").await.unwrap();
        assert!(verified_download(&mut source, &path, 5, &control)
            .await
            .is_err());
        assert_eq!(tokio::fs::read(&path).await.unwrap(), b"other");
        tokio::fs::write(&path, b"he").await.unwrap();
        assert!(!verified_download(&mut source, &path, 5, &control)
            .await
            .unwrap());
        assert!(!path.exists());
        assert_eq!(source.position(), 0);
    }
    #[tokio::test]
    async fn export_is_exclusive_and_hashes_exact_bytes() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir(&dir).await.unwrap();
        let export =
            |name: &str| export_draft(dir.display().to_string(), name.into(), "abc".into());
        let path = export("draft.txt").await.unwrap();
        assert!(export("draft.txt").await.is_err());
        assert!(export("../bad").await.is_err());
        assert_eq!(
            local_checksum(path).await.unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }
}
