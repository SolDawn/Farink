//! SFTP operations used by the remote directory panel.
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::SeekFrom;
use std::time::Duration;

use russh::{client, ChannelMsg};
use russh_sftp::client::{error::Error as SftpError, RawSftpSession, SftpSession};
use russh_sftp::protocol::{FileAttributes, OpenFlags, Packet, Status, StatusCode};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::models::{
    DirListing, DirectoryFilter, DirectorySearchResult, FileContent, FileSegment, FsEntry, LiveFileChunk,
    LiveFileCursor, RemoteProperties, SearchHit,
};

const MAX_PREVIEW_BYTES: u64 = 512 * 1024;
const MAX_EDIT_BYTES: usize = 4 * 1024 * 1024;
const LIVE_TAIL_BYTES: u64 = 64 * 1024;
const LIVE_ANCHOR_BYTES: u64 = 64;

pub async fn read_dir(
    sftp: &SftpSession,
    path: Option<&str>,
    resolve: bool,
) -> Result<DirListing, SftpError> {
    let current = match path.filter(|value| !value.is_empty()) {
        Some(path) if resolve => sftp.canonicalize(path).await?,
        Some(path) => path.to_string(),
        None => sftp.canonicalize(".").await?,
    };

    let mut entries = Vec::new();
    let read_dir = sftp.read_dir(current.clone()).await?;

    for entry in read_dir {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let file_type = entry.file_type();
        let metadata = entry.metadata();
        let kind = if file_type.is_dir() {
            "dir"
        } else if file_type.is_symlink() {
            "link"
        } else if file_type.is_file() {
            "file"
        } else {
            "special"
        };
        entries.push(FsEntry {
            name,
            path: entry.path(),
            kind: kind.to_string(),
            size: metadata.size.unwrap_or(0),
            modified: metadata.mtime.map(|value| value as u64),
        });
    }

    sort_entries(&mut entries);
    let parent = if current == "/" {
        None
    } else {
        current.rsplit_once('/').map(|(parent, _)| {
            if parent.is_empty() {
                "/".to_string()
            } else {
                parent.to_string()
            }
        })
    };

    Ok(DirListing {
        path: current,
        parent,
        entries,
    })
}

/// Compute only on request, over SFTP, with bounded memory and no local copy.
pub async fn checksum(sftp: &SftpSession, path: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let read = async {
        let before = sftp
            .symlink_metadata(path)
            .await
            .map_err(|e| e.to_string())?;
        if !before.file_type().is_file() {
            return Err("只能校验普通文件".to_owned());
        }
        let size = before
            .size
            .ok_or_else(|| "服务器未返回文件大小".to_owned())?;
        let mut file = sftp.open(path).await.map_err(|e| e.to_string())?;
        let mut hash = Sha256::new();
        let mut buf = vec![0; 64 * 1024];
        let mut total = 0u64;
        loop {
            let n = file.read(&mut buf).await.map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            total += n as u64;
            if total > size {
                return Err("文件大小与读取内容不符，请刷新后重试".to_owned());
            }
            hash.update(&buf[..n]);
        }
        let after = sftp
            .symlink_metadata(path)
            .await
            .map_err(|e| e.to_string())?;
        if total != size
            || !after.file_type().is_file()
            || after.size != before.size
            || after.mtime != before.mtime
        {
            return Err("校验期间文件发生变化，请重试".to_owned());
        }
        let mut digest = String::with_capacity(64);
        for byte in hash.finalize() {
            use std::fmt::Write;
            write!(&mut digest, "{byte:02x}").expect("writing to a String");
        }
        Ok(digest)
    };
    tokio::time::timeout(Duration::from_secs(25), read)
        .await
        .map_err(|_| "校验超时，建议在服务器上计算大文件的校验值".to_owned())?
}

pub async fn properties<H: client::Handler>(
    handle: &client::Handle<H>,
    sftp: &SftpSession,
    path: String,
) -> Result<RemoteProperties, String> {
    let attrs = sftp
        .symlink_metadata(&path)
        .await
        .map_err(|error| format!("读取远程文件信息失败：{}", error))?;
    let kind = if attrs.is_symlink() {
        "link"
    } else if attrs.is_dir() {
        "dir"
    } else {
        "file"
    };

    let mut size = attrs.size.unwrap_or(0);
    let mut files = 0u64;
    let mut dirs = 0u64;
    let mut link_target = None;

    if kind == "link" {
        link_target = sftp.read_link(&path).await.ok();
    } else if kind == "dir" {
        size = 0;
        let mut stack = vec![path.clone()];
        while let Some(current) = stack.pop() {
            let entries = sftp
                .read_dir(&current)
                .await
                .map_err(|error| format!("读取远程目录失败：{}", error))?;
            for entry in entries {
                let name = entry.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                let metadata = entry.metadata();
                if metadata.is_symlink() {
                    continue;
                }
                if metadata.is_dir() {
                    dirs += 1;
                    stack.push(join_remote(&current, &name));
                } else {
                    files += 1;
                    size += metadata.size.unwrap_or(0);
                }
            }
        }
    }

    let (owner, group) = resolve_owner_names(
        handle,
        attrs.uid,
        attrs.gid,
        attrs.user.as_deref(),
        attrs.group.as_deref(),
    )
    .await;

    Ok(RemoteProperties {
        kind: kind.to_string(),
        size,
        files,
        dirs,
        permissions: attrs.permissions.map(permission_label),
        owner,
        group,
        modified: attrs.mtime.map(|value| value as u64),
        accessed: attrs.atime.map(|value| value as u64),
        link_target,
    })
}

fn permission_label(mode: u32) -> String {
    let bits = mode & 0o777;
    let mut label = String::new();
    for shift in [6, 3, 0] {
        for (bit, character) in [(4u32, 'r'), (2, 'w'), (1, 'x')] {
            label.push(if bits & (bit << shift) != 0 {
                character
            } else {
                '-'
            });
        }
    }
    format!("{label} ({:04o})", mode & 0o7777)
}

/// SFTP commonly reports the numeric uid/gid (sometimes as the owner string).
/// Resolve real names with one remote lookup; fall back to the number on any
/// failure so the dialog always has something to show.
async fn resolve_owner_names<H: client::Handler>(
    handle: &client::Handle<H>,
    uid: Option<u32>,
    gid: Option<u32>,
    user: Option<&str>,
    group: Option<&str>,
) -> (Option<String>, Option<String>) {
    let numeric = |value: &str| !value.is_empty() && value.chars().all(|c| c.is_ascii_digit());
    let mut user_name = user.filter(|value| !numeric(value)).map(str::to_string);
    let mut group_name = group.filter(|value| !numeric(value)).map(str::to_string);

    let uid_num = uid.or_else(|| user.and_then(|value| value.parse().ok()));
    let gid_num = gid.or_else(|| group.and_then(|value| value.parse().ok()));
    let need_user = user_name.is_none() && uid_num.is_some();
    let need_group = group_name.is_none() && gid_num.is_some();

    if need_user || need_group {
        let user_lookup = uid_num
            .filter(|_| need_user)
            .map(|id| {
                format!(
                    "u=$(getent passwd {id} 2>/dev/null | cut -d: -f1); [ -z \"$u\" ] && u=$(awk -F: '$3=={id} {{print $1; exit}}' /etc/passwd 2>/dev/null); printf '%s' \"$u\""
                )
            })
            .unwrap_or_else(|| "printf ''".to_string());
        let group_lookup = gid_num
            .filter(|_| need_group)
            .map(|id| {
                format!(
                    "g=$(getent group {id} 2>/dev/null | cut -d: -f1); [ -z \"$g\" ] && g=$(awk -F: '$3=={id} {{print $1; exit}}' /etc/group 2>/dev/null); printf '%s' \"$g\""
                )
            })
            .unwrap_or_else(|| "printf ''".to_string());
        let command =
            format!("{{ {user_lookup}; }}; printf '\\n__PSEP__\\n'; {{ {group_lookup}; }}");

        if let Ok(output) = exec_collect(handle, &command, Duration::from_secs(4)).await {
            let mut parts = output.split("__PSEP__");
            let resolved_user = parts
                .next()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            let resolved_group = parts
                .next()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            if user_name.is_none() {
                user_name = resolved_user;
            }
            if group_name.is_none() {
                group_name = resolved_group;
            }
        }
    }

    (
        user_name
            .or_else(|| uid_num.map(|value| value.to_string()))
            .or_else(|| user.map(str::to_string)),
        group_name
            .or_else(|| gid_num.map(|value| value.to_string()))
            .or_else(|| group.map(str::to_string)),
    )
}

async fn exec_collect<H: client::Handler>(
    handle: &client::Handle<H>,
    command: &str,
    timeout: Duration,
) -> Result<String, String> {
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("打开查询通道失败：{}", error))?;
    channel
        .exec(true, command)
        .await
        .map_err(|error| format!("执行查询失败：{}", error))?;

    let read = async move {
        let mut output = String::new();
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    output.push_str(&String::from_utf8_lossy(&data));
                }
                ChannelMsg::ExitStatus { .. } | ChannelMsg::Close => break,
                _ => {}
            }
        }
        output
    };
    tokio::time::timeout(timeout, read)
        .await
        .map_err(|_| "查询超时".to_string())
}

pub async fn preview(sftp: &SftpSession, path: &str, limit: u64) -> Result<FileContent, SftpError> {
    let attrs = sftp.metadata(path).await?;
    if attrs.permissions.is_some() && !attrs.file_type().is_file() {
        return Err(preview_error("仅支持预览普通文件"));
    }
    let size = attrs.size.unwrap_or(0);
    let file = sftp.open_with_flags(path, OpenFlags::READ).await?;

    let mut buffer = Vec::new();
    file.take(limit + 1).read_to_end(&mut buffer).await?;
    let observed = buffer.len() as u64;
    let truncated = observed > limit;
    buffer.truncate(limit as usize);
    let reported_size = if truncated { size.max(observed) } else { observed };
    Ok(build_content(path.to_string(), reported_size, buffer, truncated))
}

pub async fn preview_segment(
    sftp: &SftpSession,
    path: &str,
    start_byte: Option<u64>,
    end_byte: Option<u64>,
) -> Result<FileSegment, SftpError> {
    let attrs = sftp.metadata(path).await?;
    if attrs.permissions.is_some() && !attrs.file_type().is_file() {
        return Err(preview_error("分段预览仅适用于普通文本文件"));
    }
    let mut file = sftp.open(path).await?;
    let size = file.metadata().await?.size
        .ok_or_else(|| preview_error("服务器未返回文件大小"))?;
    let (start, end) = if let Some(start) = start_byte {
        let start = start.min(size);
        (start, start.saturating_add(MAX_PREVIEW_BYTES).min(size))
    } else {
        let end = end_byte.unwrap_or(size).min(size);
        (end.saturating_sub(MAX_PREVIEW_BYTES), end)
    };
    let read_start = start.saturating_sub(4);
    let read_end = end.saturating_add(1).min(size);
    let mut bytes = Vec::new();
    file.seek(SeekFrom::Start(read_start)).await?;
    file.take(read_end - read_start).read_to_end(&mut bytes).await?;
    if (bytes.len() as u64) < end - read_start {
        return Err(preview_error("读取时文件已缩短，请重新查看文件末尾"));
    }
    let (from, to) = segment_bounds(&bytes, (start - read_start) as usize, (end - read_start) as usize);
    let starts_mid_line = from > 0 && bytes[from - 1] != b'\n';
    let start = read_start + from as u64;
    let end = read_start + to as u64;
    let content = build_content(path.to_string(), size, bytes[from..to].to_vec(), end < size);
    Ok(FileSegment { content, start, end, starts_mid_line })
}

fn segment_bounds(bytes: &[u8], from: usize, to: usize) -> (usize, usize) {
    // Move both boundaries back to the start of their UTF-8 character.
    let align = |mut index: usize| {
        let floor = index.saturating_sub(3);
        while index > floor && bytes.get(index).is_some_and(|byte| byte & 0xc0 == 0x80) {
            index -= 1;
        }
        index
    };
    (align(from), align(to))
}

fn live_anchor(bytes: &[u8]) -> String {
    let mut hash = DefaultHasher::new();
    bytes[bytes.len().saturating_sub(LIVE_ANCHOR_BYTES as usize)..].hash(&mut hash);
    format!("{:016x}", hash.finish())
}

fn live_utf8_end(bytes: &[u8]) -> usize {
    // Wait for the next read when a writer has stopped in the middle of a character.
    let last_start = (bytes.len().saturating_sub(4)..bytes.len())
        .rev()
        .find(|&i| bytes[i] & 0b1100_0000 != 0b1000_0000);
    last_start
        .filter(|&i| std::str::from_utf8(&bytes[i..]).is_err_and(|error| error.error_len().is_none()))
        .unwrap_or(bytes.len())
}

fn preview_error(message: &str) -> SftpError {
    SftpError::Status(Status {
        id: 0,
        status_code: StatusCode::OpUnsupported,
        error_message: message.into(),
        language_tag: String::new(),
    })
}

pub async fn read_live_file(
    sftp: &SftpSession,
    path: &str,
    cursor: Option<&LiveFileCursor>,
) -> Result<LiveFileChunk, SftpError> {
    // Reopen by name each time so a replaced log does not keep us on the old inode.
    let attrs = sftp.metadata(path).await?;
    if attrs.permissions.is_some() && !attrs.file_type().is_file() {
        return Err(preview_error("实时更新仅适用于普通文本文件"));
    }
    let mut file = sftp.open(path).await?;
    let attrs = file.metadata().await?;
    let size = attrs
        .size
        .ok_or_else(|| preview_error("服务器未返回文件大小"))?;
    let mut bytes = Vec::new();
    let mut start = size.saturating_sub(LIVE_TAIL_BYTES);
    let mut skip = 0;
    let mut reset = true;
    let skipped = cursor.is_some_and(|cursor| size.saturating_sub(cursor.offset) > LIVE_TAIL_BYTES);
    if let Some(cursor) = cursor.filter(|cursor| {
        size >= cursor.offset && !skipped && (size != cursor.offset || attrs.mtime == cursor.modified)
    }) {
        let overlap_start = cursor.offset.saturating_sub(LIVE_ANCHOR_BYTES);
        file.seek(SeekFrom::Start(overlap_start)).await?;
        (&mut file)
            .take(size - overlap_start)
            .read_to_end(&mut bytes)
            .await?;
        let overlap = (cursor.offset - overlap_start) as usize;
        if bytes.get(..overlap).is_some_and(|old| live_anchor(old) == cursor.anchor) {
            reset = false;
            start = overlap_start;
            skip = overlap;
        }
    }
    if reset {
        bytes.clear();
        file.seek(SeekFrom::Start(start)).await?;
        file.take(size - start).read_to_end(&mut bytes).await?;
        if start > 0 {
            skip = bytes
                .iter()
                .take(3)
                .take_while(|byte| **byte & 0b1100_0000 == 0b1000_0000)
                .count();
        }
    }
    if bytes.contains(&0) {
        return Err(preview_error("实时更新仅适用于普通文本文件"));
    }
    let end = skip + live_utf8_end(&bytes[skip..]);
    Ok(LiveFileChunk {
        cursor: LiveFileCursor {
            offset: start + end as u64,
            anchor: live_anchor(&bytes[..end]),
            modified: attrs.mtime,
        },
        text: String::from_utf8_lossy(&bytes[skip..end]).into_owned(),
        reset,
        skipped,
    })
}

pub async fn remove_tree(sftp: &SftpSession, path: &str) -> Result<(), String> {
    let mut stack = vec![path.to_string()];
    let mut dirs: Vec<String> = Vec::new();

    while let Some(current) = stack.pop() {
        let metadata = sftp
            .symlink_metadata(&current)
            .await
            .map_err(|error| format!("读取远程文件信息失败：{}", error))?;
        if metadata.is_dir() && !metadata.is_symlink() {
            let entries = sftp
                .read_dir(&current)
                .await
                .map_err(|error| format!("读取远程目录失败：{}", error))?;
            for entry in entries {
                let name = entry.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                stack.push(join_remote(&current, &name));
            }
            dirs.push(current);
        } else {
            sftp.remove_file(&current)
                .await
                .map_err(|error| format!("删除远程文件失败：{}", error))?;
        }
    }

    for dir in dirs.iter().rev() {
        sftp.remove_dir(dir)
            .await
            .map_err(|error| format!("删除远程目录失败：{}", error))?;
    }
    Ok(())
}

pub fn preview_limit(max_bytes: Option<u64>) -> u64 {
    max_bytes
        .unwrap_or(MAX_PREVIEW_BYTES)
        .min(MAX_EDIT_BYTES as u64)
}

pub fn build_content(path: String, size: u64, data: Vec<u8>, truncated: bool) -> FileContent {
    let binary = data.contains(&0);
    let (text, lossy) = if binary {
        (String::new(), false)
    } else {
        match String::from_utf8(data) {
            Ok(text) => (text, false),
            Err(error) => {
                let invalid = error.utf8_error();
                let mut bytes = error.into_bytes();
                if truncated && invalid.error_len().is_none() {
                    // A preview boundary can bisect a valid UTF-8 character.
                    bytes.truncate(invalid.valid_up_to());
                    (String::from_utf8_lossy(&bytes).into_owned(), false)
                } else {
                    (String::from_utf8_lossy(&bytes).into_owned(), true)
                }
            }
        }
    };
    FileContent {
        path,
        size,
        truncated,
        binary,
        lossy,
        text,
    }
}

pub async fn open<H: client::Handler>(handle: &client::Handle<H>) -> Result<SftpSession, String> {
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("打开 SFTP 通道失败：{}", error))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("启动 SFTP 子系统失败：{}", error))?;
    SftpSession::new(channel.into_stream())
        .await
        .map_err(|error| format!("初始化 SFTP 失败：{}", error))
}

pub fn join_remote(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

pub use crate::terminal::shell_quote;

pub fn sort_entries(entries: &mut [FsEntry]) {
    entries.sort_by_cached_key(|entry| (entry.kind != "dir", entry.name.to_lowercase()));
}

async fn remote_metadata(sftp: &SftpSession, path: &str) -> Result<Option<FileAttributes>, String> {
    match sftp.symlink_metadata(path).await {
        Ok(meta) => Ok(Some(meta)),
        Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => Ok(None),
        Err(error) => Err(format!("检查远程目标失败：{}", error)),
    }
}

pub async fn commit_remote<H: client::Handler>(
    handle: &client::Handle<H>,
    sftp: &SftpSession,
    partial: &str,
    target: &str,
    original: Option<&FileAttributes>,
) -> Result<(), String> {
    let current = remote_metadata(sftp, target).await?;
    match (original, current.as_ref()) {
        (None, None) => {
            return sftp
                .rename(partial, target)
                .await
                .map_err(|error| format!("提交远程文件失败：{}", error))
        }
        (Some(before), Some(now))
            if !now.is_symlink()
                && now.file_type().is_file()
                && before.size == now.size
                && before.mtime == now.mtime
                && before.permissions == now.permissions
                && before.uid == now.uid
                && before.gid == now.gid => {}
        _ => return Err(String::from("目标文件在写入期间发生变化，原文件已保留")),
    }
    if let Some(before) = original {
        let attributes = FileAttributes {
            permissions: before.permissions,
            uid: before.uid,
            gid: before.gid,
            ..Default::default()
        };
        sftp.set_metadata(partial, attributes)
            .await
            .map_err(|error| format!("保留原文件权限失败：{}", error))?;
    }

    // SFTP v3 RENAME rejects existing files. Use the server's atomic overwrite
    // extension and leave the original untouched if it is unavailable.
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("打开远程文件提交通道失败：{}", error))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("启动远程文件提交通道失败：{}", error))?;
    let raw = RawSftpSession::new(channel.into_stream());
    let version = raw
        .init()
        .await
        .map_err(|error| format!("初始化远程文件提交通道失败：{}", error))?;
    let extension = "posix-rename@openssh.com";
    if version.extensions.get(extension).map(String::as_str) != Some("1") {
        return Err(String::from("服务器不支持安全覆盖，原文件已保留"));
    }
    let mut payload = Vec::new();
    for path in [partial, target] {
        payload.extend_from_slice(&(path.len() as u32).to_be_bytes());
        payload.extend_from_slice(path.as_bytes());
    }
    match raw.extended(extension, payload).await {
        Ok(Packet::Status(status)) if status.status_code == StatusCode::Ok => Ok(()),
        Ok(Packet::Status(status)) => Err(format!("替换远程文件失败：{}", status.error_message)),
        Ok(_) => Err(String::from("服务器未确认远程文件替换")),
        Err(error) => Err(format!("远程文件替换结果未确认，请刷新目录：{}", error)),
    }
}

pub async fn write_file<H: client::Handler>(
    handle: &client::Handle<H>,
    sftp: &SftpSession,
    path: String,
    content: String,
    expected_content: String,
) -> Result<(), String> {
    save_text(handle, sftp, path, content, Some(expected_content)).await
}

/// Save a draft separately, even when the original disappeared or its
/// attributes cannot be preserved. Never canonicalize through a target link.
pub async fn create_text_file<H: client::Handler>(
    handle: &client::Handle<H>,
    sftp: &SftpSession,
    path: String,
    content: String,
) -> Result<(), String> {
    save_text(handle, sftp, path, content, None).await
}

async fn save_text<H: client::Handler>(
    handle: &client::Handle<H>,
    sftp: &SftpSession,
    path: String,
    content: String,
    expected_content: Option<String>,
) -> Result<(), String> {
    if content.len() > MAX_EDIT_BYTES {
        return Err(String::from("文件超过 4 MB，请下载后修改再上传"));
    }
    let (path, original) = if expected_content.is_some() {
        let path = sftp
            .canonicalize(path)
            .await
            .map_err(|error| format!("解析远程文件失败：{}", error))?;
        let original = remote_metadata(sftp, &path)
            .await?
            .filter(|meta| meta.file_type().is_file())
            .ok_or_else(|| String::from("原文件已不存在或不是普通文件"))?;
        (path, Some(original))
    } else {
        if remote_metadata(sftp, &path).await?.is_some() {
            return Err("目标已存在，请使用其他文件名".to_owned());
        }
        (path, None)
    };
    let verify_original = || async {
        let Some(expected_content) = &expected_content else { return Ok(()); };
        let mut current = Vec::new();
        sftp.open(&path)
            .await
            .map_err(|error| format!("读取原文件失败：{}", error))?
            .take(expected_content.len() as u64 + 1)
            .read_to_end(&mut current)
            .await
            .map_err(|error| format!("校对原文件失败：{}", error))?;
        if current != expected_content.as_bytes() {
            return Err(String::from("文件已被修改，请重新打开预览后再编辑"));
        }
        Ok(())
    };
    verify_original().await?;
    let dir = path.rsplit_once('/').map(|(dir, _)| dir).unwrap_or(".");
    let partial = join_remote(dir, &format!(".farink-{}.part", uuid::Uuid::new_v4()));
    let mut file = sftp
        .open_with_flags_and_attributes(
            &partial,
            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            FileAttributes {
                permissions: Some(0o600),
                ..Default::default()
            },
        )
        .await
        .map_err(|error| format!("创建远程临时文件失败：{}", error))?;
    let result = async {
        file.write_all(content.as_bytes())
            .await
            .map_err(|error| format!("写入远程临时文件失败：{}", error))?;
        file.flush()
            .await
            .map_err(|error| format!("刷新远程临时文件失败：{}", error))?;
        file.shutdown()
            .await
            .map_err(|error| format!("关闭远程临时文件失败：{}", error))?;
        verify_original().await?;
        commit_remote(handle, sftp, &partial, &path, original.as_ref()).await
    }
    .await;
    if result.is_err() {
        drop(file);
        let _ = sftp.remove_file(&partial).await;
    }
    result
}

pub const SEARCH_MAX_HITS: usize = 200;
pub const SEARCH_MAX_DEPTH: usize = 8;

impl DirectoryFilter {
    fn visible(&self, name: &str) -> bool {
        !self.enabled
            || !self.prefixes.iter().any(|prefix| name.starts_with(prefix))
            || self
                .allowlist
                .iter()
                .any(|rule| match rule.strip_suffix('*') {
                    Some(prefix) => name.starts_with(prefix),
                    None => name == rule,
                })
    }
}

pub async fn search(
    sftp: &SftpSession,
    root: &str,
    query: &str,
    filter: &DirectoryFilter,
) -> Result<DirectorySearchResult, String> {
    let query = query.trim();
    let mut result = DirectorySearchResult::default();
    if query.is_empty() {
        return Ok(result);
    }
    if query.chars().count() > 200 {
        return Err("搜索词太长".into());
    }
    let needle = query.to_lowercase();
    let mut pending = vec![(root.to_string(), 0)];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while let Some((path, depth)) = pending.pop() {
        let entries = match tokio::time::timeout_at(deadline, sftp.read_dir(&path)).await {
            Ok(Ok(entries)) => entries,
            Err(_) | Ok(Err(SftpError::Timeout)) => {
                result.partial = true;
                break;
            }
            Ok(Err(error)) if depth == 0 => return Err(format!("读取搜索目录失败：{error}")),
            Ok(Err(error)) if interrupted(&error) => {
                return Err(format!("读取搜索目录中断：{error}"))
            }
            Ok(Err(_)) => {
                result.partial = true;
                continue;
            }
        };
        for entry in entries {
            let name = entry.file_name();
            if name == "." || name == ".." || !filter.visible(&name) {
                continue;
            }
            let dir = entry.file_type().is_dir();
            if name.to_lowercase().contains(&needle) {
                if result.hits.len() == SEARCH_MAX_HITS {
                    result.partial = true;
                    return Ok(result);
                }
                result.hits.push(SearchHit {
                    path: entry.path(),
                    kind: if dir { "dir" } else { "file" }.into(),
                });
            }
            if dir {
                if depth + 1 < SEARCH_MAX_DEPTH {
                    pending.push((entry.path(), depth + 1));
                } else {
                    result.partial = true;
                }
            }
        }
    }
    Ok(result)
}

pub async fn read_mode(sftp: &SftpSession, path: String) -> Result<u32, String> {
    // STAT follows links, matching the target of SETSTAT in chmod.
    sftp.metadata(path)
        .await
        .map_err(|error| format!("读取权限失败：{error}"))?
        .permissions
        .map(|mode| mode & 0o7777)
        .ok_or_else(|| "服务器没有返回权限信息".to_string())
}

pub async fn chmod(sftp: &SftpSession, path: String, mode: u32) -> Result<(), String> {
    let metadata = FileAttributes {
        permissions: Some(mode & 0o7777),
        ..Default::default()
    };
    sftp.set_metadata(path, metadata)
        .await
        .map_err(|error| format!("修改权限失败：{error}"))
}

pub fn interrupted(error: &SftpError) -> bool {
    match error {
        SftpError::Timeout | SftpError::IO(_) | SftpError::UnexpectedBehavior(_) => true,
        SftpError::Status(status) => matches!(
            status.status_code,
            StatusCode::NoConnection | StatusCode::ConnectionLost
        ),
        _ => false,
    }
}

#[cfg(test)]
mod document_tests {
    use super::*;
    use russh_sftp::protocol::{Attrs, Data, Handle};
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct LogContents {
        bytes: Vec<u8>,
        reads: Vec<u64>,
    }

    struct LogFile(Arc<Mutex<LogContents>>);

    impl russh_sftp::server::Handler for LogFile {
        type Error = StatusCode;

        fn unimplemented(&self) -> StatusCode {
            StatusCode::OpUnsupported
        }

        async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
            self.fstat(id, path).await
        }

        async fn fstat(&mut self, id: u32, _: String) -> Result<Attrs, StatusCode> {
            Ok(Attrs {
                id,
                attrs: FileAttributes {
                    size: Some(self.0.lock().unwrap().bytes.len() as u64),
                    permissions: Some(0o100644),
                    mtime: Some(1),
                    ..Default::default()
                },
            })
        }

        async fn open(&mut self, id: u32, handle: String, _: OpenFlags, _: FileAttributes) -> Result<Handle, StatusCode> {
            Ok(Handle { id, handle })
        }

        async fn close(&mut self, id: u32, _: String) -> Result<Status, StatusCode> {
            Ok(Status { id, status_code: StatusCode::Ok, error_message: String::new(), language_tag: String::new() })
        }

        async fn read(&mut self, id: u32, _: String, offset: u64, len: u32) -> Result<Data, StatusCode> {
            let mut log = self.0.lock().unwrap();
            log.reads.push(offset);
            let start = offset as usize;
            if start >= log.bytes.len() {
                return Err(StatusCode::Eof);
            }
            let end = (start + len as usize).min(log.bytes.len());
            Ok(Data { id, data: log.bytes[start..end].to_vec() })
        }
    }

    #[tokio::test]
    async fn segment_preview_pages_in_both_directions_without_splitting_utf8() {
        let limit = MAX_PREVIEW_BYTES as usize;
        let mut bytes = vec![b'x'; limit - 1];
        bytes.extend_from_slice("文\n".as_bytes());
        bytes.resize(2 * limit - 1, b'y');
        bytes.extend_from_slice("字\nlatest\n".as_bytes());
        let size = bytes.len() as u64;
        let contents = Arc::new(Mutex::new(LogContents { bytes, reads: Vec::new() }));
        let (client, server) = tokio::io::duplex(128 * 1024);
        russh_sftp::server::run(server, LogFile(contents.clone())).await;
        let sftp = SftpSession::new(client).await.unwrap();

        let first = preview_segment(&sftp, "/log", Some(0), None).await.unwrap();
        let second = preview_segment(&sftp, "/log", Some(first.end), None).await.unwrap();
        let third = preview_segment(&sftp, "/log", Some(second.end), None).await.unwrap();
        assert!(!first.content.lossy && !second.content.lossy && !third.content.lossy);
        assert_eq!(first.end, second.start);
        assert_eq!(second.end, third.start);
        assert!(second.content.text.starts_with("文\n"));
        assert!(second.starts_mid_line);
        assert!(third.content.text.contains("字\nlatest\n"));
        assert_eq!(third.end, size);

        contents.lock().unwrap().reads.clear();
        let tail = preview_segment(&sftp, "/log", None, None).await.unwrap();
        assert!(tail.content.text.ends_with("字\nlatest\n"));
        assert!(contents.lock().unwrap().reads[0] > 0);
        let previous = preview_segment(&sftp, "/log", None, Some(tail.start)).await.unwrap();
        assert_eq!(previous.end, tail.start);
        assert!(previous.content.truncated);
    }

    #[tokio::test]
    async fn live_preview_seeks_to_tail_appends_complete_utf8_and_recovers_rotation() {
        let contents = Arc::new(Mutex::new(LogContents::default()));
        {
            let mut file = contents.lock().unwrap();
            file.bytes = vec![b'x'; 2 * LIVE_TAIL_BYTES as usize];
            file.bytes.extend_from_slice(b"\nold log\n");
        }
        let (client, server) = tokio::io::duplex(131072);
        russh_sftp::server::run(server, LogFile(contents.clone())).await;
        let sftp = SftpSession::new(client).await.unwrap();
        let initial = read_live_file(&sftp, "/app.log", None).await.unwrap();
        assert!(initial.reset);
        assert!(initial.text.ends_with("old log\n"));
        assert_eq!(initial.text.len(), LIVE_TAIL_BYTES as usize);
        {
            let mut file = contents.lock().unwrap();
            assert!(file.reads.iter().all(|&offset| offset >= LIVE_TAIL_BYTES));
            file.reads.clear();
            file.bytes.extend_from_slice(&[b'A', 0xe4, 0xbd]);
        }
        let partial = read_live_file(&sftp, "/app.log", Some(&initial.cursor)).await.unwrap();
        assert!(!partial.reset);
        assert_eq!(partial.text, "A");
        {
            let mut file = contents.lock().unwrap();
            assert!(file.reads.iter().all(|&offset| offset >= initial.cursor.offset - LIVE_ANCHOR_BYTES));
            file.bytes.extend_from_slice(&[0xa0, b'\n']);
        }
        let next = read_live_file(&sftp, "/app.log", Some(&partial.cursor)).await.unwrap();
        assert_eq!(next.text, "你\n");
        contents.lock().unwrap().bytes = vec![b'y'; next.cursor.offset as usize];
        let rotated = read_live_file(&sftp, "/app.log", Some(&next.cursor)).await.unwrap();
        assert!(rotated.reset);
        assert!(rotated.text.ends_with("yyyy"));
        contents.lock().unwrap().bytes = b"new log\n".to_vec();
        let truncated = read_live_file(&sftp, "/app.log", Some(&rotated.cursor)).await.unwrap();
        assert!(truncated.reset);
        assert_eq!(truncated.text, "new log\n");
    }

    #[test]
    fn quick_preview_and_full_edit_have_separate_bounds() {
        assert_eq!(preview_limit(None), 512 * 1024);
        assert_eq!(preview_limit(Some(1024 * 1024)), 1024 * 1024);
        assert_eq!(preview_limit(Some(u64::MAX)), 4 * 1024 * 1024);
    }

    #[test]
    fn detects_lossy_text_and_a_split_preview_character() {
        let decode = |data: &[u8], truncated| {
            build_content("example".into(), data.len() as u64, data.to_vec(), truncated)
        };
        assert!(decode(&[0xc4, 0xe3, 0xba, 0xc3], false).lossy);
        let partial = decode(&[b'A', 0xe4, 0xbd], true);
        assert!(!partial.lossy);
        assert_eq!(partial.text, "A");
        assert!(decode(&[0xe4, 0xbd], false).lossy);
        assert!(decode(&[0], false).binary);
        let original = "\u{feff}端\r\n";
        let utf8 = decode(original.as_bytes(), false);
        assert!(!utf8.lossy);
        assert_eq!(utf8.text, original);
    }
}

#[cfg(test)]
mod search_tests {
    use super::*;
    use russh_sftp::{
        protocol::{File, Handle, Name, Status},
        server,
    };
    use std::collections::HashMap;

    struct Directories(HashMap<String, Vec<File>>);

    impl server::Handler for Directories {
        type Error = StatusCode;

        fn unimplemented(&self) -> StatusCode {
            StatusCode::OpUnsupported
        }

        async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, StatusCode> {
            if !self.0.contains_key(&path) {
                return Err(StatusCode::PermissionDenied);
            }
            Ok(Handle { id, handle: path })
        }

        async fn readdir(&mut self, id: u32, handle: String) -> Result<Name, StatusCode> {
            let files = self.0.remove(&handle).ok_or(StatusCode::Eof)?;
            Ok(Name { id, files })
        }

        async fn close(&mut self, id: u32, _handle: String) -> Result<Status, StatusCode> {
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: String::new(),
                language_tag: String::new(),
            })
        }
    }

    fn entry(name: &str, directory: bool) -> File {
        File::new(
            name,
            FileAttributes {
                permissions: Some(if directory { 0o040755 } else { 0o100644 }),
                ..Default::default()
            },
        )
    }

    async fn session(entries: HashMap<String, Vec<File>>) -> SftpSession {
        let (client, server) = tokio::io::duplex(65536);
        server::run(server, Directories(entries)).await;
        SftpSession::new(client).await.unwrap()
    }

    #[tokio::test]
    async fn hidden_names_do_not_consume_results_or_trigger_directory_reads() {
        let mut root: Vec<_> = (0..205)
            .map(|n| entry(&format!(".hit{n}"), false))
            .collect();
        root.extend([
            entry("_private", true),
            entry(".hit.env", false),
            entry("VisibleHit", false),
        ]);
        let sftp = session(HashMap::from([("/".into(), root)])).await;
        let filter = DirectoryFilter {
            enabled: true,
            prefixes: vec![".".into(), "_".into()],
            allowlist: vec![".hit.env*".into()],
        };
        let result = search(&sftp, "/", "hit", &filter).await.unwrap();
        assert!(!result.partial);
        assert_eq!(
            result
                .hits
                .iter()
                .map(|h| h.path.as_str())
                .collect::<Vec<_>>(),
            ["/.hit.env", "/VisibleHit"]
        );
    }

    #[tokio::test]
    async fn unreadable_subdirectories_and_excess_matches_report_partial_results() {
        for (count, unreadable, partial) in
            [(200, false, false), (201, false, true), (1, true, true)]
        {
            let mut root: Vec<_> = (0..count)
                .map(|n| entry(&format!("hit{n}"), false))
                .collect();
            if unreadable {
                root.push(entry("restricted", true));
            }
            let sftp = session(HashMap::from([("/".into(), root)])).await;
            let result = search(&sftp, "/", "hit", &DirectoryFilter::default())
                .await
                .unwrap();
            assert_eq!(result.partial, partial);
            assert_eq!(result.hits.len(), count.min(SEARCH_MAX_HITS));
        }
    }
}
