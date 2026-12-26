use std::time::Duration;
use russh::{client, ChannelMsg};
use crate::{error::{AppError, AppResult}, models::SystemInfo};

const SYSTEM_PROBE: &str = r#"
if [ -r /etc/os-release ]; then . /etc/os-release; fi
printf '%s' "${PRETTY_NAME:-${NAME:-}}"; printf '\n__PSEP__\n'
uname -s 2>/dev/null; printf '\n__PSEP__\n'
uname -r 2>/dev/null; printf '\n__PSEP__\n'
uname -m 2>/dev/null; printf '\n__PSEP__\n'
uname -n 2>/dev/null
"#;

pub async fn probe<H: client::Handler>(handle: &client::Handle<H>) -> AppResult<SystemInfo> {
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|error| AppError::ssh("打开系统信息通道失败", error))?;
    channel
        .exec(true, SYSTEM_PROBE)
        .await
        .map_err(|error| AppError::ssh("读取系统信息失败", error))?;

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
    let raw = tokio::time::timeout(Duration::from_secs(6), read)
        .await
        .map_err(|_| AppError::ssh_only("读取系统信息超时"))?;

    let parts: Vec<&str> = raw.split("__PSEP__").collect();
    let field = |index: usize| {
        parts
            .get(index)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .unwrap_or("")
    };
    let pretty = field(0);
    let os = if pretty.is_empty() { field(1) } else { pretty };
    Ok(SystemInfo {
        os: os.to_string(),
        kernel: field(2).to_string(),
        arch: field(3).to_string(),
        hostname: field(4).to_string(),
    })
}
