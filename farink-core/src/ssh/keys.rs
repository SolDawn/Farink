//! Local keypairs and inventory in the user SSH directory.
//!
//! Generated private keys never enter the keyring: a passphrase given here
//! protects the file on disk, while per-connection credentials stay in
//! `commands::secret`.

use std::path::{Path, PathBuf};

use russh::keys::ssh_key::{private::RsaKeypair, LineEnding};
use russh::keys::{Algorithm, EcdsaCurve, HashAlg, PrivateKey, PublicKey};

use crate::error::{AppError, AppResult};
use crate::models::{KeyInfo, KeyKind};

/// Longest accepted file stem, matching what a terminal can show without
/// wrapping.
const MAX_NAME_LEN: usize = 64;

/// RSA gets a size of its own: strong enough for the next decade, fast enough
/// to generate while a dialog spins.
const RSA_BITS: usize = 3072;

/// OpenSSH's own default comment shape, so a generated key is recognisable
/// later without Farink-specific metadata.
pub fn default_comment() -> String {
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "farink".to_string());
    let host = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_default();
    if host.is_empty() {
        user
    } else {
        format!("{user}@{host}")
    }
}

/// A key file name is one path segment and nothing else; the same rule OpenSSH
/// applies to its own defaults.
fn checked_name(name: &str) -> AppResult<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::local_only("密钥名称不能为空"));
    }
    if trimmed.chars().count() > MAX_NAME_LEN {
        return Err(AppError::local_only(format!(
            "密钥名称最长 {MAX_NAME_LEN} 个字符"
        )));
    }
    if trimmed.starts_with('.') || trimmed.contains(['/', '\\']) {
        return Err(AppError::local_only("密钥名称不能包含路径分隔符或以 . 开头"));
    }
    if trimmed.ends_with(".pub") {
        return Err(AppError::local_only("密钥名称不用带 .pub 后缀"));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(AppError::local_only("密钥名称只能使用字母、数字、点、下划线和短横线"));
    }
    Ok(trimmed.to_string())
}

/// Comments land in a shell variable and in the key file, so control characters
/// would corrupt both.
fn checked_comment(comment: &str) -> AppResult<String> {
    let trimmed = comment.trim();
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(AppError::local_only("备注不能包含换行等控制字符"));
    }
    Ok(trimmed.to_string())
}

fn key_error(
    message: impl Into<String>,
) -> impl FnOnce(russh::keys::ssh_key::Error) -> AppError {
    move |error| AppError::ssh(message, error)
}

/// Returns the private key plus its public half: encrypting a key rebuilds the
/// public part without the comment, so the comment has to be kept aside.
fn build(
    kind: KeyKind,
    comment: &str,
    passphrase: Option<&str>,
) -> AppResult<(PrivateKey, PublicKey)> {
    let mut rng = rand::rng();
    let mut key = match kind {
        KeyKind::Ed25519 => PrivateKey::random(&mut rng, Algorithm::Ed25519)
            .map_err(key_error("生成 Ed25519 密钥失败"))?,
        KeyKind::EcdsaP384 => PrivateKey::random(&mut rng, Algorithm::Ecdsa { curve: EcdsaCurve::NistP384 })
            .map_err(key_error("生成 ECDSA 密钥失败"))?,
        // `PrivateKey::random` fixes RSA at 4096 bits, which takes tens of
        // seconds; the keypair type lets us pick the size ourselves.
        KeyKind::Rsa3072 => {
            PrivateKey::from(RsaKeypair::random(&mut rng, RSA_BITS).map_err(key_error("生成 RSA 密钥失败"))?)
        }
    };
    key.set_comment(comment);
    let public = key.public_key().clone();

    let private = match passphrase.filter(|value| !value.is_empty()) {
        Some(password) => key
            .encrypt(&mut rng, password.as_bytes())
            .map_err(key_error("保护私钥失败"))?,
        None => key,
    };
    Ok((private, public))
}

fn info_of(public: &PublicKey, protected: bool) -> KeyInfo {
    let public_key = public
        .to_openssh()
        .unwrap_or_else(|_| String::new())
        .lines()
        .next()
        .unwrap_or_default()
        .to_string();
    KeyInfo {
        name: String::new(),
        algorithm: public.algorithm().as_str().to_string(),
        comment: public.comment().as_str_lossy().trim().to_string(),
        fingerprint: public.fingerprint(HashAlg::Sha256).to_string(),
        public_key,
        path: String::new(),
        protected,
    }
}

fn placed(dir: &Path, name: &str, mut info: KeyInfo) -> KeyInfo {
    let path = dir.join(name);
    info.name = name.to_string();
    info.path = path.display().to_string();
    info
}

/// Creates `<name>` and `<name>.pub` in `~/.ssh`, refusing to touch an existing
/// file so a stray click cannot destroy a working key.
async fn create(
    dir: PathBuf,
    kind: KeyKind,
    name: &str,
    comment: &str,
    passphrase: Option<&str>,
) -> AppResult<KeyInfo> {
    let name = checked_name(name)?;
    let comment = checked_comment(comment)?;
    let comment = if comment.is_empty() {
        default_comment()
    } else {
        comment
    };
    let passphrase = passphrase
        .map(str::to_string)
        .filter(|value| !value.is_empty());

    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|error| {
            AppError::ssh(format!("创建 {} 失败", dir.display()), error)
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // OpenSSH refuses a group-readable key directory.
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|error| AppError::ssh("设置 ~/.ssh 权限失败", error))?;
        }

        let private_path = dir.join(&name);
        let public_path = public_path_of(&dir, &name);
        if private_path.exists() || public_path.exists() {
            return Err(AppError::local_only(format!(
                "已存在名为「{name}」的密钥，请换一个名称"
            )));
        }

        let (private, public) = build(kind, &comment, passphrase.as_deref())?;
        private
            .write_openssh_file(&private_path, LineEnding::LF)
            .map_err(key_error("写入私钥失败"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&private_path, std::fs::Permissions::from_mode(0o600))
                .map_err(|error| AppError::ssh("设置私钥权限失败", error))?;
        }
        if let Err(error) = public.write_openssh_file(&public_path) {
            // A private half the inventory cannot describe would also block a
            // retry with the same name.
            let _ = std::fs::remove_file(&private_path);
            return Err(key_error("写入公钥失败")(error));
        }

        Ok(placed(&dir, &name, info_of(&public, private.is_encrypted())))
    })
    .await
    .map_err(|error| AppError::local_only(format!("密钥生成任务中断：{error}")))?
}

fn public_path_of(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.pub"))
}

/// One `~/.ssh` entry described by its public half, with the private sibling
/// only consulted for the lock flag.
fn read_pair(dir: &Path, name: &str) -> Option<KeyInfo> {
    let public = PublicKey::read_openssh_file(public_path_of(dir, name)).ok()?;
    let private_path = dir.join(name);
    let protected = match PrivateKey::read_openssh_file(&private_path) {
        Ok(key) => key.is_encrypted(),
        // No readable private sibling, or a format this build cannot parse:
        // the public half is still worth listing.
        Err(_) => false,
    };
    Some(placed(dir, name, info_of(&public, protected)))
}

fn scan(dir: &Path) -> Vec<KeyInfo> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut list: Vec<KeyInfo> = entries
        .flatten()
        .filter_map(|entry| {
            let file_name = entry.file_name().to_string_lossy().to_string();
            let name = file_name.strip_suffix(".pub")?;
            if name.is_empty() {
                return None;
            }
            read_pair(dir, name)
        })
        .collect();
    list.sort_by(|a, b| a.name.cmp(&b.name));
    list
}

/// Every keypair Farink can read from `~/.ssh`.
pub async fn list(dir: PathBuf) -> AppResult<Vec<KeyInfo>> {
    tokio::task::spawn_blocking(move || scan(&dir))
        .await
        .map_err(|error| AppError::local_only(format!("读取密钥列表失败：{error}")))
}

pub async fn import(dir: PathBuf, name: String, content: String) -> AppResult<String> {
    let name = checked_name(&name)?;
    if content.len() > 128 * 1024 {
        return Err(AppError::local_only("私钥文件过大"));
    }
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let key = PrivateKey::from_openssh(content.trim()).map_err(key_error("无法读取 OpenSSH 私钥"))?;
        let public_text = key.public_key().to_openssh().map_err(key_error("无法读取对应公钥"))?;
        std::fs::create_dir_all(&dir)?;
        let private_path = dir.join(&name);
        let public_path = public_path_of(&dir, &name);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
            options.mode(0o600);
        }
        let mut private = options.open(&private_path)
            .map_err(|error| AppError::local("无法导入私钥，请检查文件名是否已存在", error))?;
        let result = (|| -> AppResult<()> {
            private.write_all(content.as_bytes())?;
            private.sync_all()?;
            let mut public = options.open(&public_path)?;
            if let Err(error) = public.write_all(public_text.as_bytes()).and_then(|()| public.sync_all()) {
                drop(public);
                let _ = std::fs::remove_file(&public_path);
                return Err(error.into());
            }
            Ok(())
        })();
        drop(private);
        if result.is_err() {
            let _ = std::fs::remove_file(private_path);
        }
        result.map(|()| name)
    }).await.map_err(|error| AppError::local("导入私钥任务中断", error))?
}

/// Generates a key and returns it, so the caller can deploy it in the same
/// gesture.
pub async fn generate(
    dir: PathBuf,
    kind: KeyKind,
    name: String,
    comment: String,
    passphrase: Option<String>,
) -> AppResult<KeyInfo> {
    create(dir, kind, &name, &comment, passphrase.as_deref()).await
}

/// Deletes one listed keypair from `~/.ssh`, including its public file.
pub async fn delete(dir: PathBuf, name: &str) -> AppResult<()> {
    let name = checked_name(name)?;
    tokio::task::spawn_blocking(move || {
        let private_path = dir.join(&name);
        let public_path = public_path_of(&dir, &name);
        if !private_path.exists() && !public_path.exists() {
            return Err(AppError::local_only(format!("本机密钥「{name}」已不存在")));
        }
        if private_path.exists() {
            std::fs::remove_file(&private_path).map_err(|error| {
                AppError::ssh(format!("删除私钥失败（{}）", private_path.display()), error)
            })?;
        }
        if public_path.exists() {
            std::fs::remove_file(&public_path).map_err(|error| {
                AppError::ssh(format!("删除公钥失败（{}）", public_path.display()), error)
            })?;
        }
        Ok(())
    })
    .await
    .map_err(|error| AppError::local_only(format!("删除密钥任务中断：{error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_one_safe_path_segment() {
        assert_eq!(checked_name(" deploy_key ").unwrap(), "deploy_key");
        for bad in ["", ".", "..", "../evil", "a/b", "a\\b", ".hidden", "密钥", "id_x.pub"] {
            assert!(
                checked_name(bad).is_err(),
                "accepted {bad:?} as a key name"
            );
        }
    }

    #[test]
    fn comments_cannot_break_out_of_a_line() {
        assert!(checked_comment("笔记本\nevil").is_err());
        assert_eq!(checked_comment(" laptop ").unwrap(), "laptop");
    }

    #[test]
    fn a_generated_ed25519_key_describes_itself() {
        let (private, public) = build(KeyKind::Ed25519, "test@example", None).unwrap();
        let info = info_of(&public, private.is_encrypted());
        assert_eq!(info.algorithm, "ssh-ed25519");
        assert_eq!(info.comment, "test@example");
        assert!(info.fingerprint.starts_with("SHA256:"));
        assert!(info.public_key.starts_with("ssh-ed25519 "));
        assert!(!info.protected);
    }

    #[test]
    fn a_passphrase_protected_key_keeps_its_comment() {
        let (private, public) = build(KeyKind::EcdsaP384, "p", Some("hunter2")).unwrap();
        let info = info_of(&public, private.is_encrypted());
        assert_eq!(info.algorithm, "ecdsa-sha2-nistp384");
        assert_eq!(info.comment, "p");
        assert!(info.protected);
    }

    #[test]
    fn files_reach_the_disk_and_the_lock_flag_survives_a_reload() {
        let dir = std::env::temp_dir().join(format!("farink-keys-{}", uuid::Uuid::new_v4()));
        let (private, public) = build(KeyKind::Ed25519, "round-trip", Some("s3cret")).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        private
            .write_openssh_file(dir.join("id_test"), LineEnding::LF)
            .unwrap();
        public
            .write_openssh_file(public_path_of(&dir, "id_test"))
            .unwrap();

        let listed = scan(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "id_test");
        assert_eq!(listed[0].comment, "round-trip");
        assert!(listed[0].protected);
        assert!(listed[0].path.ends_with("id_test"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_stray_public_key_without_a_private_half_still_lists() {
        let dir = std::env::temp_dir().join(format!("farink-keys-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            public_path_of(&dir, "vendor"),
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK2pr+Bfus1hvPof4Wb/plZCzSbqadHH0u+/f4ODtKnE vendor\n",
        )
        .unwrap();

        let listed = scan(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "vendor");
        assert!(!listed[0].protected);
        std::fs::remove_dir_all(&dir).ok();
    }
}
