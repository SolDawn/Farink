use serde::ser::SerializeMap;
use serde::{Serialize, Serializer};

/// The sentence a user reads, plus the raw cause kept for logs.
#[derive(Debug, Clone)]
pub struct Cause {
    pub message: String,
    pub detail: String,
    jump_host: Option<String>,
}

impl std::fmt::Display for Cause {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.detail)
    }
}

impl std::error::Error for Cause {}

fn cause(message: impl Into<String>, source: impl std::fmt::Display) -> Cause {
    let message = message.into();
    let source = source.to_string();
    Cause {
        detail: if source.is_empty() {
            message.clone()
        } else {
            format!("{message}：{source}")
        },
        message,
        jump_host: None,
    }
}

fn plain(message: impl Into<String>) -> Cause {
    let message = message.into();
    Cause {
        detail: message.clone(),
        message,
        jump_host: None,
    }
}

/// Errors surfaced to the frontend through `invoke`.
///
/// `message` is user-facing Chinese copy; `detail` may carry library text and
/// only belongs in logs or the 详情 disclosure.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0}")]
    Ssh(Cause),

    #[error("{0}")]
    Auth(Cause),

    #[error("{0}")]
    Secret(Cause),

    #[error("{0}")]
    Local(Cause),

    #[error("应用内部状态异常，请重启 Farink 后重试")]
    StatePoisoned,

    #[error("该连接已不存在，请返回列表后重试")]
    ConnectionNotFound,

    #[error("会话已结束，请重新连接")]
    SessionNotFound,

    #[error("请确认服务器主机密钥")]
    HostKeyUnknown { host: String, port: u16, actual: String },

    #[error("服务器身份与本机记录的主机密钥不一致")]
    HostKeyChanged {
        host: String,
        port: u16,
        expected: String,
        actual: String,
    },
}

impl AppError {
    pub fn ssh(message: impl Into<String>, source: impl std::fmt::Display) -> Self {
        Self::Ssh(cause(message, source))
    }

    pub fn ssh_only(message: impl Into<String>) -> Self {
        Self::Ssh(plain(message))
    }

    pub fn auth(message: impl Into<String>, source: impl std::fmt::Display) -> Self {
        Self::Auth(cause(message, source))
    }

    pub fn auth_only(message: impl Into<String>) -> Self {
        Self::Auth(plain(message))
    }

    pub fn secret(message: impl Into<String>, source: impl std::fmt::Display) -> Self {
        Self::Secret(cause(message, source))
    }

    pub fn local(message: impl Into<String>, source: impl std::fmt::Display) -> Self {
        Self::Local(cause(message, source))
    }

    pub fn local_only(message: impl Into<String>) -> Self {
        Self::Local(plain(message))
    }

    /// Names the jump host a failure happened behind. The machine-readable code
    /// and the technical detail survive, so the frontend can still branch.
    pub fn behind(self, hop: &str) -> Self {
        let prefix = format!("跳板机 {hop}");
        let rephrase = |mut cause: Cause| {
            if cause.jump_host.is_none() {
                cause.message = format!("{prefix}：{}", cause.message);
                cause.jump_host = Some(hop.to_string());
            }
            cause
        };
        match self {
            Self::Ssh(cause) => Self::Ssh(rephrase(cause)),
            Self::Auth(cause) => Self::Auth(rephrase(cause)),
            Self::Secret(cause) => Self::Secret(rephrase(cause)),
            Self::Local(cause) => Self::Local(rephrase(cause)),
            other => other,
        }
    }

    /// Machine-readable key for frontend branching.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Ssh(_) => "ssh",
            Self::Auth(_) => "auth",
            Self::Secret(_) => "secret",
            Self::Local(_) => "local",
            Self::StatePoisoned => "internal",
            Self::ConnectionNotFound => "connectionNotFound",
            Self::SessionNotFound => "sessionEnded",
            Self::HostKeyUnknown { .. } => "hostKeyUnknown",
            Self::HostKeyChanged { .. } => "hostKeyChanged",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::Ssh(cause)
            | Self::Auth(cause)
            | Self::Secret(cause)
            | Self::Local(cause) => cause.message.clone(),
            other => other.to_string(),
        }
    }

    pub fn detail(&self) -> String {
        match self {
            Self::Ssh(cause)
            | Self::Auth(cause)
            | Self::Secret(cause)
            | Self::Local(cause) => cause.detail.clone(),
            Self::HostKeyChanged {
                host,
                port,
                expected,
                actual,
            } => format!("{host}:{port}\n已记录 {expected}\n本次 {actual}"),
            other => other.to_string(),
        }
    }

    pub fn jump_host(&self) -> Option<&str> {
        match self {
            Self::Ssh(cause) | Self::Auth(cause) | Self::Secret(cause) | Self::Local(cause) =>
                cause.jump_host.as_deref(),
            _ => None,
        }
    }
}

impl From<std::io::Error> for AppError {
    fn from(error: std::io::Error) -> Self {
        Self::Local(cause("本地文件操作失败", error))
    }
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("code", self.code())?;
        map.serialize_entry("message", &self.message())?;
        map.serialize_entry("detail", &self.detail())?;
        if let Some(hop) = self.jump_host() {
            map.serialize_entry("jumpHost", hop)?;
        }
        if let Self::HostKeyUnknown { host, port, actual } = self {
            map.serialize_entry("host", host)?;
            map.serialize_entry("port", port)?;
            map.serialize_entry("actual", actual)?;
        }
        if let Self::HostKeyChanged {
            host,
            port,
            expected,
            actual,
        } = self
        {
            map.serialize_entry("host", host)?;
            map.serialize_entry("port", port)?;
            map.serialize_entry("expected", expected)?;
            map.serialize_entry("actual", actual)?;
        }
        map.end()
    }
}

pub type AppResult<T> = Result<T, AppError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_message_from_technical_detail() {
        let error = AppError::ssh("打开远程文件失败", "Connection reset by peer");
        assert_eq!(error.code(), "ssh");
        assert_eq!(error.message(), "打开远程文件失败");
        assert_eq!(error.detail(), "打开远程文件失败：Connection reset by peer");
    }

    #[test]
    fn message_only_errors_keep_full_copy() {
        let error = AppError::ssh_only("远程路径已存在且不是目录：/etc/passwd");
        assert!(error.message().starts_with("远程路径已存在"));
        assert_eq!(error.message(), error.detail());
    }

    #[test]
    fn forwarding_error_keeps_the_jump_host_that_failed() {
        let error = AppError::ssh("转发失败", "Connection refused")
            .behind("first:22")
            .behind("second:22");
        assert_eq!(error.jump_host(), Some("first:22"));
        assert_eq!(error.message(), "跳板机 first:22：转发失败");
        assert_eq!(error.detail(), "转发失败：Connection refused");
    }

    #[test]
    fn host_key_change_exposes_fingerprints() {
        let error = AppError::HostKeyChanged {
            host: "10.0.0.1".to_string(),
            port: 22,
            expected: "SHA256:aaa".to_string(),
            actual: "SHA256:bbb".to_string(),
        };
        assert_eq!(error.code(), "hostKeyChanged");
        assert_eq!(error.message(), "服务器身份与本机记录的主机密钥不一致");
        assert!(error.detail().contains("10.0.0.1:22"));
        assert!(error.detail().contains("SHA256:bbb"));
    }
}
