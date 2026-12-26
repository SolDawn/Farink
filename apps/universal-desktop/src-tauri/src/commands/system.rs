//! Small system integrations that do not belong to any one feature.

use std::sync::atomic::Ordering;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
#[cfg(target_os = "windows")]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, WebviewWindow};

use crate::error::{AppError, AppResult};
use crate::state::AppState;

const BACKGROUND_TRAY: &str = "background";
const SHOW_WINDOW: &str = "background-show";
const QUIT_APP: &str = "background-quit";

fn create_background_tray(app: &AppHandle, english: bool) -> tauri::Result<()> {
    let (show_label, quit_label) = if english {
        ("Show Farink", "Quit Farink")
    } else {
        ("显示 Farink", "退出 Farink")
    };
    let show = MenuItem::with_id(app, SHOW_WINDOW, show_label, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT_APP, quit_label, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    if let Some(tray) = app.tray_by_id(BACKGROUND_TRAY) {
        return tray.set_menu(Some(menu));
    }
    let icon = app.default_window_icon().ok_or_else(|| {
        tauri::Error::InvalidIcon(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "Farink application icon missing",
        ))
    })?;
    let tray = TrayIconBuilder::with_id(BACKGROUND_TRAY)
        .icon(icon.clone())
        .menu(&menu)
        .tooltip("Farink")
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            SHOW_WINDOW => show_main_window(app),
            QUIT_APP if !request_main_exit(app) => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = exit_app(app.clone(), app.state()).await;
                });
            }
            _ => {}
        });
    #[cfg(target_os = "windows")]
    let tray = tray.on_tray_icon_event(|tray, event| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = event
        {
            show_main_window(tray.app_handle());
        }
    });
    tray.build(app)?;
    Ok(())
}

pub(crate) fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub(crate) fn request_main_exit(app: &AppHandle) -> bool {
    if app.get_webview_window("main").is_none() {
        return false;
    }
    show_main_window(app);
    if let Err(error) = app.emit_to(EventTarget::window("main"), "farink-request-exit", ()) {
        eprintln!("无法通知主窗口退出：{error}");
    }
    true
}

#[tauri::command]
pub async fn window_background(app: AppHandle, window: WebviewWindow, language: Option<String>) -> AppResult<()> {
    if let Err(error) = create_background_tray(&app, language.as_deref() == Some("en")) {
        eprintln!("无法创建系统托盘入口：{error}");
        window
            .minimize()
            .map_err(|error| AppError::local("最小化窗口失败", error))?;
    } else {
        window
            .hide()
            .map_err(|error| AppError::local("隐藏窗口失败", error))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn exit_app(app: AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    if shutdown_app(&state).await {
        app.exit(0);
    }
    Ok(())
}

pub(crate) async fn shutdown_app(state: &AppState) -> bool {
    if state.shutting_down.swap(true, Ordering::AcqRel) {
        return false;
    }
    // A stalled host must not keep the application open indefinitely. Exiting
    // the process also closes any socket still waiting for a remote reply.
    let _ = tokio::time::timeout(Duration::from_secs(3), super::shutdown_ssh(state)).await;
    true
}

/// Opens an http(s) address in the user's default browser.
///
/// The URL is passed as a single argument (never through a shell), and the
/// scheme is restricted so terminal output cannot launch arbitrary programs.
#[tauri::command]
pub async fn open_external(url: String) -> AppResult<()> {
    let target = url.trim();
    if !(target.starts_with("https://") || target.starts_with("http://")) {
        return Err(AppError::local_only("只允许打开 http 或 https 链接"));
    }

    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = std::process::Command::new("rundll32");
        command.args(["url.dll,FileProtocolHandler", target]);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg(target);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(target);
        command
    };

    command
        .spawn()
        .map_err(|error| AppError::local("打开浏览器失败", error))?;
    Ok(())
}
