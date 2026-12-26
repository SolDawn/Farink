pub use farink_core::error::{AppError, AppResult};

pub fn keyring_error(error: keyring::Error) -> AppError {
        let message = match &error {
            keyring::Error::NoEntry => "钥匙串里没有这条凭据".to_string(),
            keyring::Error::NoStorageAccess(_) => "无法访问系统凭据管理器，它可能正被锁定".to_string(),
            keyring::Error::PlatformFailure(_) => "系统凭据管理器调用失败".to_string(),
            keyring::Error::BadEncoding(_) => "凭据管理器里的内容不是有效文本".to_string(),
            keyring::Error::TooLong(_, limit) => format!("凭据内容超过系统上限 {limit} 字节"),
            keyring::Error::Invalid(_, reason) => format!("凭据内容无效：{reason}"),
            keyring::Error::Ambiguous(_) => "凭据管理器里有多个同名条目".to_string(),
            _ => "系统凭据管理器调用失败".to_string(),
        };
    AppError::secret(message, error)
}
