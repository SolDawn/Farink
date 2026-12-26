use tauri::{plugin::PermissionState, AppHandle};
use tauri_plugin_notification::NotificationExt;

#[tauri::command]
pub fn request_system_notifications(app: AppHandle) -> bool {
    matches!(app.notification().request_permission(), Ok(PermissionState::Granted))
}

#[tauri::command]
pub fn show_system_notification(app: AppHandle, text: String) -> bool {
    if text.is_empty() || text.len() > 256 || text.contains(char::is_control) {
        return false;
    }
    let notifications = app.notification();
    if !matches!(notifications.permission_state(), Ok(PermissionState::Granted)) {
        return false;
    }
    notifications.builder().title("Farink").body(text).show().is_ok()
}
