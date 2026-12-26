use russh::keys::{HashAlg, PublicKey};
use russh::{client, ChannelMsg};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::error::{AppError, AppResult};
use crate::file_tx::{commit_remote, part_name, remote_metadata};
use crate::remote_fs::join_remote;
use crate::ssh::client::ClientHandler;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyAction {
    Inspect,
    Deploy,
    Revoke,
}

#[derive(serde::Deserialize)]
pub struct KeyTarget {
    pub host: String,
    pub username: String,
    pub port: u16,
}

#[derive(serde::Serialize)]
pub struct KeyAuthorization {
    present: bool,
    path: String,
}

const AUTHORIZED_KEYS_LIMIT: u64 = 2 * 1024 * 1024;

async fn read_authorizations(sftp: &SftpSession, path: &str) -> AppResult<Vec<u8>> {
    let mut data = Vec::new();
    sftp.open(path)
        .await
        .map_err(|error| AppError::ssh("打开服务器授权文件失败", error))?
        .take(AUTHORIZED_KEYS_LIMIT + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|error| AppError::ssh("读取服务器授权文件失败", error))?;
    if data.len() as u64 > AUTHORIZED_KEYS_LIMIT {
        return Err(AppError::local_only("服务器授权文件过大，请在终端管理"));
    }
    Ok(data)
}

/// OpenSSH permits quoted options in the first field of authorized_keys.
fn matches_key(line: &[u8], algorithm: &[u8], material: &[u8]) -> bool {
    let mut fields: [&[u8]; 3] = [&[]; 3];
    let mut cursor = 0;
    for field in &mut fields {
        while line.get(cursor).is_some_and(u8::is_ascii_whitespace) {
            cursor += 1;
        }
        let start = cursor;
        let mut quoted = false;
        while let Some(&byte) = line.get(cursor) {
            if byte.is_ascii_whitespace() && !quoted {
                break;
            }
            cursor += 1;
            if byte == b'\\' && quoted && cursor < line.len() {
                cursor += 1;
            } else if byte == b'"' {
                quoted = !quoted;
            }
        }
        *field = &line[start..cursor];
    }
    !fields[0].starts_with(b"#")
        && ((fields[0] == algorithm && fields[1] == material)
            || (fields[1] == algorithm && fields[2] == material))
}

pub async fn change_authorization(
    transport: &crate::ssh::client::Transport,
    public_key: &str,
    action: KeyAction,
) -> AppResult<KeyAuthorization> {
    let timeout = std::time::Duration::from_secs(8);
    let output = tokio::time::timeout(
        timeout,
        exec_collect(
            transport,
            r#"printf '__FARINK_HOME__%s\n' "$HOME""#,
            timeout,
        ),
    )
    .await
    .map_err(|_| AppError::ssh_only("获取远程主目录超时"))??;
    let home = output
        .lines()
        .find_map(|line| line.strip_prefix("__FARINK_HOME__"))
        .filter(|path| path.starts_with('/'))
        .ok_or_else(|| AppError::ssh_only("无法确定服务器账号的主目录"))?;
    let sftp = crate::remote_fs::open(transport)
        .await
        .map_err(AppError::ssh_only)?;
    let home = sftp
        .canonicalize(home)
        .await
        .map_err(|error| AppError::ssh("获取远程主目录失败", error))?;
    let dir = join_remote(&home, ".ssh");
    let path = join_remote(&dir, "authorized_keys");
    let directory = remote_metadata(&sftp, &dir).await?;
    if let Some(metadata) = &directory {
        if metadata.is_symlink() || !metadata.is_dir() {
            return Err(AppError::local_only("远程 .ssh 不是普通目录，请在终端管理"));
        }
    }
    let original = if directory.is_some() {
        remote_metadata(&sftp, &path).await?
    } else {
        None
    };
    let before = match &original {
        Some(metadata) if metadata.is_regular() && !metadata.is_symlink() => {
            read_authorizations(&sftp, &path).await?
        }
        Some(_) => {
            return Err(AppError::local_only(
                "服务器授权文件不是普通文件，请在终端管理",
            ))
        }
        None => Vec::new(),
    };
    let mut words = public_key.split_ascii_whitespace();
    let algorithm = words
        .next()
        .ok_or_else(|| AppError::local_only("缺少公钥算法"))?
        .as_bytes();
    let material = words
        .next()
        .ok_or_else(|| AppError::local_only("缺少公钥内容"))?
        .as_bytes();
    let matches = |line: &[u8]| matches_key(line, algorithm, material);
    let present = before.split(|byte| *byte == b'\n').any(matches);
    let desired = match action {
        KeyAction::Inspect => return Ok(KeyAuthorization { present, path }),
        KeyAction::Deploy => true,
        KeyAction::Revoke => false,
    };
    if present == desired {
        return Ok(KeyAuthorization { present, path });
    }
    let after = if desired {
        let mut next = before.clone();
        if !next.is_empty() && !next.ends_with(b"\n") {
            next.push(b'\n');
        }
        next.extend_from_slice(public_key.as_bytes());
        next.push(b'\n');
        next
    } else {
        before
            .split_inclusive(|byte| *byte == b'\n')
            .filter(|line| !matches(line))
            .flatten()
            .copied()
            .collect()
    };
    if directory.is_none() {
        sftp.create_dir(&dir)
            .await
            .map_err(|error| AppError::ssh("创建远程 .ssh 失败", error))?;
        sftp.set_metadata(
            &dir,
            FileAttributes {
                permissions: Some(0o700),
                ..Default::default()
            },
        )
        .await
        .map_err(|error| AppError::ssh("设置远程 .ssh 权限失败", error))?;
    }
    let partial = join_remote(&dir, &part_name(None)?);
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
        .map_err(|error| AppError::ssh("创建临时授权文件失败", error))?;
    let result = async {
        file.write_all(&after)
            .await
            .map_err(|error| AppError::ssh("写入临时授权文件失败", error))?;
        file.flush()
            .await
            .map_err(|error| AppError::ssh("刷新临时授权文件失败", error))?;
        file.shutdown()
            .await
            .map_err(|error| AppError::ssh("关闭临时授权文件失败", error))?;
        if original.is_some() && read_authorizations(&sftp, &path).await? != before {
            return Err(AppError::local_only(
                "服务器授权文件已被其他程序修改，请重新检查后再操作",
            ));
        }
        commit_remote(transport, &sftp, &partial, &path, original.as_ref()).await
    }
    .await;
    if result.is_err() {
        drop(file);
        let _ = sftp.remove_file(&partial).await;
    }
    result?;
    Ok(KeyAuthorization {
        present: desired,
        path,
    })
}

#[cfg(test)]
mod tests {
    use super::matches_key;

    #[test]
    fn matches_material_with_options_or_an_edited_comment() {
        let matches = |line: &[u8]| matches_key(line, b"ssh-ed25519", b"AAAA");
        assert!(matches(b"  ssh-ed25519 AAAA new comment\r\n"));
        assert!(matches(
            br#"restrict,command="echo \"quoted\" text" ssh-ed25519 AAAA comment"#
        ));
        assert!(!matches(b"# ssh-ed25519 AAAA comment"));
        assert!(!matches(b"ssh-ed25519 BBBB ssh-ed25519 AAAA"));
    }
}

pub fn verify_public_key(public_key: &str, fingerprint: &str) -> AppResult<()> {
    if public_key.len() > 16 * 1024 || public_key.contains(['\n', '\r']) {
        return Err(AppError::local_only("公钥格式无效"));
    }
    let parsed = PublicKey::from_openssh(public_key)
        .map_err(|error| AppError::local("无法读取公钥", error))?;
    if parsed.fingerprint(HashAlg::Sha256).to_string() != fingerprint {
        return Err(AppError::local_only("公钥与指纹不一致"));
    }
    Ok(())
}

async fn exec_collect(
    handle: &client::Handle<ClientHandler>,
    command: &str,
    timeout: Duration,
) -> AppResult<String> {
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|error| AppError::ssh("打开查询通道失败", error))?;
    channel
        .exec(true, command)
        .await
        .map_err(|error| AppError::ssh("执行查询失败", error))?;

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
        .map_err(|_| AppError::ssh_only("查询超时"))
}
