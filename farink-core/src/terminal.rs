use std::sync::Arc;
use std::time::Duration;

use russh::{client, Channel, ChannelMsg, ChannelReadHalf, ChannelWriteHalf, Error};

pub fn client_config(keepalive: u32) -> Arc<client::Config> {
    let mut config = client::Config::default();
    config.inactivity_timeout = None;
    config.keepalive_interval = Some(Duration::from_secs(u64::from(keepalive.max(5))));
    Arc::new(config)
}

fn startup_script(directory: Option<&str>, tmux_name: Option<&str>) -> Option<String> {
    if directory.is_none() && tmux_name.is_none() {
        return None;
    }
    let mut script = directory.map(|dir| format!("cd -- {}; ", shell_quote(dir))).unwrap_or_default();
    if let Some(name) = tmux_name {
        // Only attach to generated Farink session names. Never inject keystrokes into a live shell.
        let id = name.strip_prefix("farink-")?;
        if id.len() != 32 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        script.push_str(&format!(
            r#"if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s {}; fi; printf '%s\n' 'tmux unavailable / 未安装 tmux，使用普通终端'; "#,
            shell_quote(name)
        ));
    }
    script.push_str(r#"exec "${SHELL:-/bin/sh}" -l"#);
    Some(script)
}

#[test]
fn tmux_uses_an_isolated_validated_session_name() {
    assert!(startup_script(None, None).is_none());
    assert!(startup_script(None, Some("farink-abc;false")).is_none());
    let name = "farink-0123456789abcdef0123456789abcdef";
    let script = startup_script(Some("a'b"), Some(name)).unwrap();
    assert!(script.starts_with(r#"cd -- 'a'\''b'; "#));
    assert!(script.contains(&format!("exec tmux new-session -A -s '{name}'")));
    assert!(script.ends_with(r#"exec "${SHELL:-/bin/sh}" -l"#));
}

pub async fn open_pty<H: client::Handler>(
    handle: &client::Handle<H>,
    cols: u32,
    rows: u32,
    initial_directory: Option<&str>,
    tmux_name: Option<&str>,
) -> Result<(ChannelReadHalf, ChannelWriteHalf<client::Msg>), (&'static str, russh::Error)> {
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|error| ("打开 SSH 通道失败", error))?;
    channel
        .request_pty(true, "xterm-256color", cols.max(20), rows.max(5), 0, 0, &[])
        .await
        .map_err(|error| ("申请 PTY 失败", error))?;
    let _ = channel.set_env(false, "COLORTERM", "truecolor").await;
    if let Some(script) = startup_script(initial_directory, tmux_name) {
        let startup = async {
            wait_for_request(&mut channel).await?;
            channel.exec(true, format!("/bin/sh -c {}", shell_quote(&script))).await?;
            wait_for_request(&mut channel).await
        };
        let result = tokio::time::timeout(Duration::from_secs(8), startup)
            .await
            .unwrap_or(Err(Error::ConnectionTimeout));
        if let Err(error) = result {
            let _ = channel.close().await;
            let action = if tmux_name.is_some() {
                "启动 tmux 终端失败"
            } else {
                "在指定目录启动 shell 失败"
            };
            return Err((action, error));
        }
    } else {
        channel
            .request_shell(true)
            .await
            .map_err(|error| ("启动 shell 失败", error))?;
    }
    Ok(channel.split())
}

async fn wait_for_request(channel: &mut Channel<client::Msg>) -> Result<(), Error> {
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Success) => return Ok(()),
            Some(ChannelMsg::Failure) => return Err(Error::RequestDenied),
            Some(ChannelMsg::Close | ChannelMsg::Eof) | None => return Err(Error::SendError),
            _ => {}
        }
    }
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Incremental UTF-8 decoder. An SSH packet can end halfway through a character.
#[derive(Default)]
pub struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, data: &[u8]) -> String {
        self.pending.extend_from_slice(data);
        let mut output = String::new();

        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    output.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    if let Ok(text) = std::str::from_utf8(&self.pending[..valid]) {
                        output.push_str(text);
                    }
                    self.pending.drain(..valid);
                    match error.error_len() {
                        Some(len) => {
                            output.push('\u{FFFD}');
                            self.pending.drain(..len);
                        }
                        None => break,
                    }
                }
            }
        }
        output
    }
}
