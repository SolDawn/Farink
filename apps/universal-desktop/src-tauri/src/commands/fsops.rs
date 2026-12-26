//! Remote file operations beyond transfer: editing, mode, links and search.

use russh::{client, ChannelMsg};
use tauri::State;

use crate::commands::session::get_workspace_transport;
use crate::commands::sftp::{sftp_for, shell_quote, transfer_sftp};
use crate::error::{AppError, AppResult};
use crate::models::{DirectoryFilter, DirectorySearchResult, SearchHit};
use crate::ssh::ClientHandler;
use crate::state::AppState;
use farink_core::remote_fs::{SEARCH_MAX_DEPTH, SEARCH_MAX_HITS};

/// 写回编辑后的文本。整文件覆盖，保留原有权限位。
#[tauri::command]
pub async fn write_remote_file(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    content: String,
    expected_content: String,
) -> AppResult<()> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = transfer_sftp(&session, true).await?;
    farink_core::remote_fs::write_file(&session.handle, &sftp, path, content, expected_content)
        .await
        .map_err(AppError::ssh_only)
}

#[tauri::command]
pub async fn create_remote_text(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    content: String,
) -> AppResult<()> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = transfer_sftp(&session, true).await?;
    farink_core::remote_fs::create_text_file(&session.handle, &sftp, path, content)
        .await
        .map_err(AppError::ssh_only)
}

#[tauri::command]
pub async fn read_remote_mode(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> AppResult<u32> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    farink_core::remote_fs::read_mode(&sftp, path)
        .await
        .map_err(AppError::ssh_only)
}

/// 修改权限位（只传低 12 位，避免误改文件类型）。
#[tauri::command]
pub async fn chmod_remote(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    mode: u32,
) -> AppResult<()> {
    let session = get_workspace_transport(&state, &session_id)?;
    let sftp = sftp_for(&session).await?;
    farink_core::remote_fs::chmod(&sftp, path, mode)
        .await
        .map_err(AppError::ssh_only)
}

/// Searches for a literal substring of a remote file or directory name.
#[tauri::command]
pub async fn search_remote(
    state: State<'_, AppState>,
    session_id: String,
    root: String,
    query: String,
    filter: Option<DirectoryFilter>,
) -> AppResult<DirectorySearchResult> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(DirectorySearchResult::default());
    }
    if query.chars().count() > 200 {
        return Err(AppError::local_only("搜索词太长"));
    }
    let session = get_workspace_transport(&state, &session_id)?;
    let added_prefix =
        !root.starts_with('/') && !root.starts_with("./") && !root.starts_with("../");
    let search_root = if added_prefix {
        format!("./{root}")
    } else {
        root
    };
    let script = search_script(&search_root, query, &filter.unwrap_or_default());
    let mut channel = open_exec(&session.handle, &script).await?;
    let mut result = DirectorySearchResult::default();
    let read = async {
        let mut record = Vec::new();
        let mut status = None;
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => {
                    for part in data.split_inclusive(|byte| *byte == 0) {
                        let complete = part.ends_with(&[0]);
                        record.extend_from_slice(if complete {
                            &part[..part.len() - 1]
                        } else {
                            part
                        });
                        if record.len() > 1024 * 1024 {
                            return Err(AppError::ssh_only("远程搜索返回了过长的路径"));
                        }
                        if !complete {
                            continue;
                        }
                        match record.split_first() {
                            Some((b'L', _)) => result.partial = true,
                            Some((kind @ (b'd' | b'f'), path)) => {
                                if result.hits.len() == SEARCH_MAX_HITS {
                                    result.partial = true;
                                    return Ok(());
                                }
                                let path = String::from_utf8_lossy(path);
                                let path = if added_prefix {
                                    path.strip_prefix("./").unwrap_or(&path)
                                } else {
                                    &path
                                };
                                result.hits.push(SearchHit {
                                    path: path.to_string(),
                                    kind: if *kind == b'd' { "dir" } else { "file" }.into(),
                                });
                            }
                            _ => {}
                        }
                        record.clear();
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                ChannelMsg::Failure => return Err(AppError::ssh_only("服务器拒绝执行搜索")),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        match status {
            Some(0) => Ok(()),
            Some(1) => {
                result.partial = true;
                Ok(())
            } // find skipped an unreadable entry
            Some(66) => Err(AppError::ssh_only("搜索目录不存在或没有读取权限")),
            Some(code) => Err(AppError::ssh_only(format!("远程搜索失败（退出码 {code}）"))),
            None => Err(AppError::ssh_only("远程搜索已中断")),
        }
    };
    let completed = tokio::time::timeout(std::time::Duration::from_secs(20), read).await;
    let _ = channel.close().await;
    match completed {
        Ok(outcome) => outcome?,
        Err(_) => result.partial = true,
    }
    Ok(result)
}

// The UI treats prefixes literally. Only the final '*' of an allowlist rule is a wildcard.
fn literal_glob(value: &str) -> String {
    let mut pattern = String::new();
    for ch in value.chars() {
        if matches!(ch, '*' | '?' | '[' | ']' | '\\') {
            pattern.push('\\');
        }
        pattern.push(ch);
    }
    pattern
}

fn name_test(value: &str, prefix: bool) -> String {
    let mut pattern = literal_glob(value);
    if prefix {
        pattern.push('*');
    }
    format!("-name {}", shell_quote(&pattern))
}

fn search_script(root: &str, query: &str, filter: &DirectoryFilter) -> String {
    let root = root.trim_end_matches('/');
    let root = if root.is_empty() { "/" } else { root };
    let mut prune = String::new();
    if filter.enabled && !filter.prefixes.is_empty() {
        let hidden = filter
            .prefixes
            .iter()
            .map(|p| name_test(p, true))
            .collect::<Vec<_>>()
            .join(" -o ");
        prune = format!(r"\( \( {hidden} \)");
        if !filter.allowlist.is_empty() {
            let allowed = filter
                .allowlist
                .iter()
                .map(|rule| match rule.strip_suffix('*') {
                    Some(prefix) => name_test(prefix, true),
                    None => name_test(rule, false),
                })
                .collect::<Vec<_>>()
                .join(" -o ");
            prune.push_str(&format!(r" ! \( {allowed} \)"));
        }
        prune.push_str(r" -prune \) -o ");
    }
    let pattern = shell_quote(&format!("*{}*", literal_glob(query)));
    let boundary =
        shell_quote(&(literal_glob(root.trim_end_matches('/')) + &"/*".repeat(SEARCH_MAX_DEPTH)));
    let root = shell_quote(root);
    // At the last level, batch one marker for directories whose children aren't visited.
    // NUL-separated records keep newlines in filenames intact.
    format!(
        r#"[ -d {root} ] && [ -r {root} ] && [ -x {root} ] || exit 66
find -H {root} -mindepth 1 -maxdepth {SEARCH_MAX_DEPTH} {prune}\( ! -type d -o ! -path {boundary} -o -exec sh -c 'printf "L\000"' sh {{}} + \) -iname {pattern} \( -type d -exec printf 'd%s\000' {{}} + -o \( -type f -o -type l \) -exec printf 'f%s\000' {{}} + \)"#
    )
}

async fn open_exec(
    handle: &client::Handle<ClientHandler>,
    script: &str,
) -> AppResult<russh::Channel<client::Msg>> {
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|error| AppError::ssh("打开搜索通道失败", error))?;
    channel
        .exec(true, script)
        .await
        .map_err(|error| AppError::ssh("启动远程搜索失败", error))?;
    Ok(channel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf, process::Command};

    #[test]
    fn remote_find_prunes_hidden_trees_and_preserves_literal_names() {
        // The command runs on the SSH host. Git for Windows supplies a POSIX
        // shell and find for exercising the same command on a Windows builder.
        #[cfg(windows)]
        let shell = {
            let Ok(git) = Command::new("git").arg("--exec-path").output() else {
                return;
            };
            let exec = PathBuf::from(String::from_utf8_lossy(&git.stdout).trim());
            let Some(shell) = exec.ancestors().nth(3).map(|p| p.join("bin/bash.exe")) else {
                return;
            };
            if !shell.is_file() {
                return;
            }
            shell
        };
        #[cfg(not(windows))]
        let shell = PathBuf::from("sh");

        let temp = std::env::temp_dir().join(format!("farink-find-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&temp).unwrap();
        let root = ".root'[1]";
        let dir = temp.join(root);
        fs::create_dir_all(dir.join(".cache")).unwrap();
        for n in 0..205 {
            fs::write(dir.join(".cache").join(format!("item[1]-{n}")), []).unwrap();
        }
        fs::create_dir_all(dir.join(".allowed")).unwrap();
        for path in ["item[1]", "item1", ".allowed/ITEM[1]"] {
            fs::write(dir.join(path), []).unwrap();
        }
        fs::create_dir_all(dir.join("a/b/c/d/e/f/g/h/i")).unwrap();
        let filter = DirectoryFilter {
            enabled: true,
            prefixes: vec![".".into()],
            allowlist: vec![".allow*".into()],
        };
        let script = search_script(root, "[1]", &filter);
        let output = Command::new(&shell)
            .args(["-c", &script])
            .current_dir(&temp)
            .output()
            .unwrap();
        let missing = Command::new(&shell)
            .args(["-c", &search_script("./missing", "item", &filter)])
            .current_dir(&temp)
            .output()
            .unwrap();
        fs::remove_dir_all(&temp).unwrap();
        assert_eq!(missing.status.code(), Some(66));
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let mut records: Vec<_> = std::str::from_utf8(&output.stdout)
            .unwrap()
            .split_terminator('\0')
            .collect();
        records.sort_unstable();
        assert_eq!(
            records,
            ["L", "f.root'[1]/.allowed/ITEM[1]", "f.root'[1]/item[1]"]
        );
    }
}
