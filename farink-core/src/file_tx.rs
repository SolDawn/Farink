use std::path::{Path, PathBuf};

use russh_sftp::client::{error::Error as SftpError, SftpSession};
use russh_sftp::protocol::{FileAttributes, StatusCode};
use serde::Deserialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeek, AsyncSeekExt, SeekFrom};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::remote_fs::join_remote;
use crate::transfer_control::TransferControl;

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Conflict {
    #[default]
    Reject,
    Overwrite,
    KeepBoth,
    Skip,
}

#[derive(Deserialize)]
pub struct FileVersion {
    size: u64,
    modified: Option<u64>,
    pub(crate) sha256: Option<String>,
}

pub fn verify_source(expected: Option<&FileVersion>, size: u64, modified: Option<u64>) -> AppResult<()> {
    if let Some(expected) = expected {
        if expected.size != size || expected.modified.is_none() || expected.modified != modified {
            return Err(AppError::local_only("源文件已变化，请取消此任务并重新选择文件"));
        }
    }
    Ok(())
}

pub fn verify_overwrite(
    expected: Option<&FileVersion>,
    size: u64,
    modified: Option<u64>,
) -> AppResult<()> {
    if expected.is_some_and(|old| old.size == size && old.modified == modified) {
        Ok(())
    } else {
        Err(AppError::local_only(
            "目标文件已改变，请刷新目录并重新确认覆盖",
        ))
    }
}

pub fn part_name(task: Option<&str>) -> AppResult<String> {
    let id = match task {
        Some(id) => Uuid::parse_str(id).map_err(|_| AppError::local_only("无效的传输编号"))?,
        None => Uuid::new_v4(),
    };
    Ok(format!(".farink-{id}.part"))
}

pub fn copy_name(name: &str, number: u32) -> String {
    match name.rsplit_once('.').filter(|(stem, _)| !stem.is_empty()) {
        Some((stem, ext)) => format!("{stem} ({number}).{ext}"),
        None => format!("{name} ({number})"),
    }
}

pub async fn remote_metadata(sftp: &SftpSession, path: &str) -> AppResult<Option<FileAttributes>> {
    match sftp.symlink_metadata(path).await {
        Ok(meta) => Ok(Some(meta)),
        Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => Ok(None),
        Err(error) => Err(AppError::ssh("检查远程目标失败", error)),
    }
}

pub async fn remote_destination(
    sftp: &SftpSession,
    dir: &str,
    name: &str,
    conflict: Conflict,
    directory: bool,
) -> AppResult<Option<(String, Option<FileAttributes>)>> {
    let path = join_remote(dir, name);
    let Some(meta) = remote_metadata(sftp, &path).await? else {
        return Ok(Some((path, None)));
    };
    match conflict {
        Conflict::Skip => Ok(None),
        Conflict::Overwrite
            if !meta.is_symlink()
                && (directory && meta.file_type().is_dir() || !directory && meta.file_type().is_file()) =>
        {
            Ok(Some((path, Some(meta))))
        }
        Conflict::KeepBoth => {
            for number in 2..=1000 {
                let candidate = join_remote(dir, &copy_name(name, number));
                if remote_metadata(sftp, &candidate).await?.is_none() {
                    return Ok(Some((candidate, None)));
                }
            }
            Err(AppError::local_only("无法为副本分配名称"))
        }
        _ => Err(AppError::local_only(
            "目标已存在或类型已改变，请刷新目录后选择处理方式",
        )),
    }
}

pub async fn local_destination(
    dir: &Path,
    name: &str,
    conflict: Conflict,
) -> AppResult<Option<(PathBuf, bool)>> {
    let path = dir.join(name);
    let metadata = match tokio::fs::symlink_metadata(&path).await {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Some((path, false)))
        }
        Err(error) => return Err(AppError::local("检查本机目标失败", error)),
    };
    match conflict {
        Conflict::Skip => Ok(None),
        Conflict::Overwrite if metadata.is_file() && !metadata.file_type().is_symlink() => {
            Ok(Some((path, true)))
        }
        Conflict::KeepBoth => {
            for number in 2..=1000 {
                let candidate = dir.join(copy_name(name, number));
                match tokio::fs::symlink_metadata(&candidate).await {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        return Ok(Some((candidate, false)))
                    }
                    Err(error) => return Err(AppError::local("检查本机副本路径失败", error)),
                    Ok(_) => {}
                }
            }
            Err(AppError::local_only("无法为副本分配名称"))
        }
        _ => Err(AppError::local_only(
            "目标已存在或类型已改变，请刷新目录后选择处理方式",
        )),
    }
}

/// Both paths are siblings. The filesystem must check for collisions in the
/// commit itself, even if the target was free when the download started.
pub async fn commit_new_local(stage: &Path, target: &Path) -> AppResult<()> {
    let stage = stage.to_owned();
    let target = target.to_owned();
    tokio::task::spawn_blocking(move || move_exclusive(&stage, &target))
        .await
        .map_err(|error| AppError::local("本机文件提交任务失败", error))?
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::AlreadyExists => {
                AppError::local_only("下载期间目标已存在，原文件已保留，请刷新目录后重试")
            }
            _ => AppError::local("安全提交本机文件失败", error),
        })
}

#[cfg(windows)]
fn move_exclusive(stage: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    // Match std::fs long path support. Resolve the shared parent only, never
    // the destination itself (it might be a symlink created during download).
    let long_parent = if [stage, target].iter().any(|p| p.as_os_str().encode_wide().count() >= 248) {
        let parent = stage.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
        if target.parent() != Some(parent) {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        Some(parent.canonicalize()?)
    } else {
        None
    };
    let wide = |path: &Path| -> std::io::Result<Vec<u16>> {
        let extended;
        let path = if let Some(parent) = &long_parent {
            extended = parent.join(path.file_name().ok_or(std::io::ErrorKind::InvalidInput)?);
            extended.as_path()
        } else {
            path
        };
        let mut units: Vec<_> = path.as_os_str().encode_wide().collect();
        if units.contains(&0) {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        units.push(0);
        Ok(units)
    };
    let from = wide(stage)?;
    let to = wide(target)?;
    // SAFETY: both buffers are NUL terminated and live through the call.
    // Omitting MOVEFILE_REPLACE_EXISTING also works on FAT/exFAT.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(unix)]
fn move_exclusive(stage: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let from = CString::new(stage.as_os_str().as_bytes())?;
        let to = CString::new(target.as_os_str().as_bytes())?;
        // SAFETY: both C strings are valid for the duration of each call.
        #[cfg(target_os = "macos")]
        let result = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
        #[cfg(target_os = "linux")]
        let result = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD, from.as_ptr(),
                libc::AT_FDCWD, to.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if result == 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if !matches!(error.raw_os_error(), Some(libc::ENOSYS | libc::EINVAL | libc::EOPNOTSUPP)) {
            return Err(error);
        }
    }
    // Older filesystems may only support an exclusive hard link for files.
    // Never fall back to an unconditional rename, including for directories.
    std::fs::hard_link(stage, target)?;
    let _ = std::fs::remove_file(stage);
    Ok(())
}

/// Compare the actual partial content before trusting a resume offset.
pub async fn matching_prefix<S, P>(
    source: &mut S,
    partial: &mut P,
    length: u64,
    control: &TransferControl,
) -> AppResult<bool>
where
    S: AsyncRead + AsyncSeek + Unpin,
    P: AsyncRead + AsyncSeek + Unpin,
{
    let read_error = |error| AppError::ssh("校验续传内容失败", error);
    control
        .run(async {
            source.seek(SeekFrom::Start(0)).await?;
            partial.seek(SeekFrom::Start(0)).await
        })
        .await?
        .map_err(read_error)?;
    let mut remaining = length;
    let mut a = vec![0; 64 * 1024];
    let mut b = vec![0; a.len()];
    while remaining > 0 {
        let count = remaining.min(a.len() as u64) as usize;
        control
            .run(async {
                source.read_exact(&mut a[..count]).await?;
                partial.read_exact(&mut b[..count]).await
            })
            .await?
            .map_err(read_error)?;
        if a[..count] != b[..count] {
            control
                .run(source.seek(SeekFrom::Start(0)))
                .await?
                .map_err(read_error)?;
            return Ok(false);
        }
        remaining -= count as u64;
    }
    Ok(true)
}

pub async fn commit_remote<H: russh::client::Handler>(
    handle: &russh::client::Handle<H>,
    sftp: &SftpSession,
    partial: &str,
    target: &str,
    original: Option<&FileAttributes>,
) -> AppResult<()> {
    crate::remote_fs::commit_remote(handle, sftp, partial, target, original)
        .await
        .map_err(AppError::ssh_only)
}

#[cfg(test)]
mod tests {
    use super::{copy_name, matching_prefix, part_name, verify_overwrite, verify_source, FileVersion};
    use crate::transfer_control::TransferControl;
    use std::io::Cursor;

    #[tokio::test]
    async fn two_downloads_to_the_same_name_have_only_one_winner() {
        let root = std::env::temp_dir().join(format!("farink-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let a = root.join("first.part");
        let b = root.join("second.part");
        let target = root.join("同名.txt");
        std::fs::write(&a, "a").unwrap();
        std::fs::write(&b, "b").unwrap();
        let (first, second) = tokio::join!(
            super::commit_new_local(&a, &target),
            super::commit_new_local(&b, &target),
        );
        assert_ne!(first.is_ok(), second.is_ok());
        let (winner, loser) = if first.is_ok() { ("a", b) } else { ("b", a) };
        assert_eq!(std::fs::read_to_string(target).unwrap(), winner);
        assert!(loser.exists());

        let staged = root.join("folder.part");
        let existing = root.join("folder");
        std::fs::create_dir(&staged).unwrap();
        std::fs::create_dir(&existing).unwrap();
        assert!(super::commit_new_local(&staged, &existing).await.is_err());
        assert!(staged.exists());
        super::commit_new_local(&staged, &root.join("free")).await.unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn exclusive_download_handles_long_windows_paths() {
        let root = std::env::temp_dir().join(format!("farink-{}", uuid::Uuid::new_v4()));
        let parent = root.join("a".repeat(120)).join("b".repeat(120));
        std::fs::create_dir_all(&parent).unwrap();
        let staged = parent.join("download.part");
        let target = parent.join("最终文件.txt");
        std::fs::write(&staged, "first").unwrap();
        super::commit_new_local(&staged, &target).await.unwrap();
        std::fs::write(&staged, "second").unwrap();
        assert!(super::commit_new_local(&staged, &target).await.is_err());
        assert_eq!(std::fs::read_to_string(target).unwrap(), "first");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn persisted_transfer_requires_the_original_size_and_mtime() {
        let original = FileVersion { size: 100, modified: Some(42), sha256: None };
        assert!(verify_source(Some(&original), 100, Some(42)).is_ok());
        assert!(verify_source(Some(&original), 101, Some(42)).is_err());
        assert!(verify_source(Some(&original), 100, Some(43)).is_err());
        assert!(verify_source(Some(&original), 100, None).is_err());
        assert!(verify_source(None, 100, None).is_ok());
    }

    #[tokio::test]
    async fn resume_checks_bytes_and_leaves_source_at_the_right_offset() {
        let mut source = Cursor::new(b"abcdef");
        let mut identical = Cursor::new(b"abc");
        let control = TransferControl::default();
        assert!(matching_prefix(&mut source, &mut identical, 3, &control)
            .await
            .unwrap());
        assert_eq!(source.position(), 3);
        let mut changed = Cursor::new(b"axc");
        assert!(!matching_prefix(&mut source, &mut changed, 3, &control)
            .await
            .unwrap());
        assert_eq!(source.position(), 0);
    }

    #[tokio::test]
    async fn pause_during_resume_verification_stops_at_the_next_chunk() {
        use crate::transfer_control::{TransferJobs, TransferState};
        use std::{
            io,
            pin::Pin,
            task::{Context, Poll},
            time::Instant,
        };
        use tokio::io::{AsyncRead, AsyncSeek, ReadBuf};
        use tokio::sync::watch;

        struct PausingReader {
            data: Cursor<Vec<u8>>,
            pause: Option<watch::Sender<TransferState>>,
        }

        impl AsyncRead for PausingReader {
            fn poll_read(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
                buf: &mut ReadBuf<'_>,
            ) -> Poll<io::Result<()>> {
                if let Some(pause) = self.pause.take() {
                    pause.send_replace(TransferState::Paused);
                }
                Pin::new(&mut self.data).poll_read(cx, buf)
            }
        }

        impl AsyncSeek for PausingReader {
            fn start_seek(mut self: Pin<&mut Self>, pos: io::SeekFrom) -> io::Result<()> {
                Pin::new(&mut self.data).start_seek(pos)
            }
            fn poll_complete(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<io::Result<u64>> {
                Pin::new(&mut self.data).poll_complete(cx)
            }
        }

        let jobs = TransferJobs::default();
        let token = uuid::Uuid::new_v4();
        let (mode, _) = watch::channel(TransferState::Running(Instant::now()));
        jobs.lock().unwrap().insert(token, mode.clone());
        let control = TransferControl::lookup(&jobs, Some(&token.to_string())).unwrap();
        let data = vec![0; 128 * 1024];
        let length = data.len() as u64;
        let mut source = Cursor::new(data.clone());
        let mut staged = PausingReader {
            data: Cursor::new(data),
            pause: Some(mode.clone()),
        };
        let check = matching_prefix(&mut source, &mut staged, length, &control);
        tokio::pin!(check);
        tokio::select! {
            biased;
            _ = &mut check => panic!("verification kept reading while paused"),
            _ = std::future::ready(()) => {}
        }
        mode.send_replace(TransferState::Running(Instant::now()));
        assert!(check.await.unwrap());
    }

    #[test]
    fn temporary_names_are_stable_and_keep_both_preserves_extensions() {
        let id = "f6c5942c-cef0-45d2-b669-ed4271d9789a";
        assert_eq!(part_name(Some(id)).unwrap(), format!(".farink-{id}.part"));
        assert!(part_name(Some("../file")).is_err());
        assert_eq!(copy_name("config.json", 2), "config (2).json");
        assert_eq!(copy_name(".env", 2), ".env (2)");
    }

    #[test]
    fn overwrite_requires_the_version_seen_at_confirmation() {
        let expected = FileVersion {
            size: 20,
            modified: Some(123),
            sha256: None,
        };
        assert!(verify_overwrite(Some(&expected), 20, Some(123)).is_ok());
        assert!(verify_overwrite(Some(&expected), 20, Some(124)).is_err());
        assert!(verify_overwrite(None, 20, Some(123)).is_err());
    }
}
