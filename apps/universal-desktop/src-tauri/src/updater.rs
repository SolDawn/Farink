use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};
use tokio::sync::Mutex;

use crate::commands::shutdown_ssh;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

struct Release {
    update: Update,
    package: Option<Vec<u8>>,
}

#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<Release>>);

#[derive(Serialize)]
pub struct UpdateInfo {
    version: String,
    notes: Option<String>,
}

#[derive(Serialize)]
pub struct UpdateProgress {
    received: u64,
    total: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct UpdateError {
    #[serde(flatten)]
    source: AppError,
    retryable: bool,
}

impl From<AppError> for UpdateError {
    fn from(source: AppError) -> Self {
        Self {
            source,
            retryable: false,
        }
    }
}

impl UpdateError {
    fn request(message: &str, error: UpdaterError) -> Self {
        let retryable = match &error {
            // Tauri maps a non-successful manifest HTTP status to ReleaseNotFound.
            UpdaterError::ReleaseNotFound => true,
            UpdaterError::Reqwest(e) => {
                e.is_timeout()
                    || e.is_connect()
                    || e.is_body()
                    || (e.is_request() && !e.is_decode() && !e.is_redirect())
            }
            UpdaterError::Network(detail) => {
                // Download errors contain the HTTP status as text, unlike manifest errors.
                matches!(
                    detail
                        .split_whitespace()
                        .find_map(|word| word.parse::<u16>().ok()),
                    Some(408 | 429 | 500..=599)
                )
            }
            _ => false,
        };
        Self {
            source: AppError::local(message, error),
            retryable,
        }
    }
}

type UpdateResult<T> = Result<T, UpdateError>;

#[tauri::command]
pub fn update_enabled(app: AppHandle) -> bool {
    app.config().plugins.0.get("updater").is_some_and(|config| {
        config["pubkey"]
            .as_str()
            .is_some_and(|key| !key.trim().is_empty())
            && config["endpoints"]
                .as_array()
                .is_some_and(|endpoints| !endpoints.is_empty())
    })
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> UpdateResult<Option<UpdateInfo>> {
    if !update_enabled(app.clone()) {
        return Err(AppError::local_only("无法检查更新").into());
    }
    let mut slot = pending
        .0
        .try_lock()
        .map_err(|_| AppError::local_only("正在处理更新"))?;
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(20))
        .configure_client(|client| {
            client
                .https_only(true)
                .connect_timeout(Duration::from_secs(8))
                .read_timeout(Duration::from_secs(30))
        });
    #[cfg(windows)]
    let updater = {
        let state = app.state::<AppState>().inner().clone();
        updater.on_before_exit(move || {
            tauri::async_runtime::block_on(cleanup(&state));
        })
    };
    let update = updater
        .build()
        .map_err(|error| AppError::local("无法初始化更新", error))?
        .check()
        .await
        .map_err(|error| UpdateError::request("无法检查更新", error))?;
    let Some(mut update) = update else {
        *slot = None;
        return Ok(None);
    };
    if update.download_url.scheme() != "https" {
        return Err(AppError::local_only("更新包下载地址必须使用 HTTPS").into());
    }
    update.timeout = Some(Duration::from_secs(15 * 60));
    let info = UpdateInfo {
        version: update.version.clone(),
        notes: update.body.clone(),
    };
    *slot = Some(Release {
        update,
        package: None,
    });
    Ok(Some(info))
}

#[tauri::command]
pub async fn download_update(
    pending: State<'_, PendingUpdate>,
    version: String,
    on_progress: Channel<UpdateProgress>,
) -> UpdateResult<()> {
    let mut slot = pending
        .0
        .try_lock()
        .map_err(|_| AppError::local_only("正在处理更新"))?;
    let release = slot
        .as_mut()
        .filter(|release| release.update.version == version)
        .ok_or_else(|| AppError::local_only("请重新检查更新"))?;
    if release.package.is_some() {
        return Ok(());
    }
    let mut last_report = Instant::now();
    let mut received = 0u64;
    let bytes = release
        .update
        .download(
            |size, total| {
                let first = received == 0;
                received += size as u64;
                if first
                    || last_report.elapsed() >= Duration::from_millis(120)
                    || total == Some(received)
                {
                    last_report = Instant::now();
                    let _ = on_progress.send(UpdateProgress { received, total });
                }
            },
            || {},
        )
        .await
        .map_err(|error| UpdateError::request("下载或校验更新失败", error))?;
    release.package = Some(bytes);
    Ok(())
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, AppState>,
    pending: State<'_, PendingUpdate>,
    version: String,
) -> AppResult<()> {
    let mut slot = pending
        .0
        .try_lock()
        .map_err(|_| AppError::local_only("正在处理更新"))?;
    if !slot
        .as_ref()
        .is_some_and(|release| release.update.version == version && release.package.is_some())
    {
        return Err(AppError::local_only("请先下载并校验更新包"));
    }
    {
        // begin_transfer uses the same lock while registering a job and checking shutdown.
        let transfers = state
            .transfers
            .lock()
            .map_err(|_| AppError::StatePoisoned)?;
        if !transfers.is_empty() {
            return Err(AppError::local_only(
                "有文件传输尚未结束，请完成或取消后再安装",
            ));
        }
        if state.shutting_down.swap(true, Ordering::AcqRel) {
            return Err(AppError::local_only("Farink 正在退出"));
        }
    }
    let release = slot.take().expect("verified update");
    let installed = tokio::task::spawn_blocking(move || {
        let result = release
            .update
            .install(release.package.as_deref().expect("verified package"));
        (release, result)
    })
    .await;
    match installed {
        // On Windows the updater exits after starting NSIS; macOS replaces the app before restarting.
        Ok((_, Ok(()))) => {
            cleanup(&state).await;
            app.restart();
        }
        Ok((release, Err(error))) => {
            *slot = Some(release);
            state.shutting_down.store(false, Ordering::Release);
            Err(AppError::local("安装更新失败", error))
        }
        Err(error) => {
            state.shutting_down.store(false, Ordering::Release);
            Err(AppError::local("更新进程未完成，请重新检查更新", error))
        }
    }
}

async fn cleanup(state: &AppState) {
    let _ = tokio::time::timeout(Duration::from_secs(3), shutdown_ssh(state)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_hint_preserves_the_ipc_error_fields() {
        let problem = UpdateError::request("无法检查更新", UpdaterError::ReleaseNotFound);
        let detail = problem.source.detail();
        let json = serde_json::to_value(problem).unwrap();
        assert_eq!(json["code"], "local");
        assert_eq!(json["message"], "无法检查更新");
        assert_eq!(json["detail"], detail);
        assert_eq!(json["retryable"], true);
    }

    #[test]
    fn download_status_retries_are_limited_to_temporary_failures() {
        for (status, expected) in [
            (403, false),
            (404, false),
            (408, true),
            (429, true),
            (503, true),
        ] {
            let err =
                UpdaterError::Network(format!("Download request failed with status: {status}"));
            assert_eq!(
                UpdateError::request("下载或校验更新失败", err).retryable,
                expected
            );
        }
    }

    #[test]
    fn signature_manifest_and_local_errors_do_not_trigger_fast_retries() {
        for error in [
            UpdaterError::MissingSignedVersion,
            UpdaterError::SignedVersionMismatch {
                signed: "1.5.0".into(),
                announced: "1.5.1".into(),
            },
            UpdaterError::InsecureTransportProtocol,
            UpdaterError::TargetsNotFound(Vec::new()),
            UpdaterError::Serialization(
                serde_json::from_str::<serde_json::Value>("{").unwrap_err(),
            ),
        ] {
            assert!(!UpdateError::request("下载或校验更新失败", error).retryable);
        }
        assert!(!UpdateError::from(AppError::local_only("正在处理更新")).retryable);
    }
}
