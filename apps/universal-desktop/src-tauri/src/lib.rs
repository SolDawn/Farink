mod commands;
mod error;
mod notifications;
mod ssh;
mod state;
mod store;
mod updater;

use farink_core::models;
use tauri::Manager;

#[cfg(windows)]
fn reserve_find_shortcut(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2AcceleratorKeyPressedEventArgs2;
    use webview2_com::AcceleratorKeyPressedEventHandler;
    use windows::core::Interface;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT};

    window.with_webview(|webview| {
        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                unsafe {
                    let mut key = 0;
                    args.VirtualKey(&mut key)?;
                    if key == u32::from(b'F')
                        && GetKeyState(i32::from(VK_CONTROL.0)) < 0
                        && GetKeyState(i32::from(VK_MENU.0)) >= 0
                        && GetKeyState(i32::from(VK_SHIFT.0)) >= 0
                    {
                        // Keep dispatching keydown to the page so the focused pane can find text.
                        if let Ok(args) = args.cast::<ICoreWebView2AcceleratorKeyPressedEventArgs2>() {
                            args.SetIsBrowserAcceleratorKeyEnabled(false)?;
                        }
                    }
                }
            }
            Ok(())
        }));
        let mut token = 0;
        if let Err(error) = unsafe { webview.controller().add_AcceleratorKeyPressed(&handler, &mut token) } {
            eprintln!("无法注册文件查找快捷键：{error}");
        }
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let state = state::AppState::new();
            if let Ok(mut connections) = state.connections.lock() {
                match store::load_connection_registry() {
                    Ok(loaded) => *connections = loaded,
                    Err(error) => eprintln!("读取 OpenSSH 配置失败：{error}"),
                }
            }
            app.manage(state);
            app.manage(updater::PendingUpdate::default());
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                reserve_find_shortcut(&window)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            notifications::request_system_notifications,
            notifications::show_system_notification,
            commands::list_connections,
            commands::save_connection,
            commands::delete_connection,
            commands::list_hidden_connections,
            commands::restore_connection,
            commands::set_connection_favorite,
            commands::preview_ssh_migration,
            commands::migrate_ssh_connections,
            commands::test_connection,
            commands::probe_jump_chain,
            commands::refresh_system,
            commands::trust_host_key,
            commands::create_terminal_workspace,
            commands::workspace_credential_current,
            commands::close_terminal_workspace,
            commands::open_session,
            commands::close_session,
            commands::write_stdin,
            commands::resize_pty,
            commands::list_remote_dir,
            commands::remote_checksum,
            commands::remote_properties,
            commands::read_remote_mode,
            commands::list_local_roots,
            commands::list_local_dir,
            commands::inspect_local_drop,
            commands::upload_file,
            commands::upload_dir,
            commands::begin_transfer,
            commands::cancel_transfer,
            commands::set_transfer_paused,
            commands::finish_transfer,
            commands::discard_transfer_partial,
            commands::compress_path,
            commands::extract_remote,
            commands::download_file,
            commands::download_dir,
            commands::read_local_file,
            commands::read_remote_file,
            commands::read_remote_file_segment,
            commands::read_live_remote_file,
            commands::create_local_dir,
            commands::local_checksum,
            commands::export_draft,
            commands::create_remote_text,
            commands::create_remote_dir,
            commands::rename_local,
            commands::rename_remote,
            commands::delete_local,
            commands::delete_remote,
            commands::save_secret,
            commands::get_secret,
            commands::delete_secret,
            commands::start_monitor,
            commands::stop_monitor,
            commands::list_gpu_processes,
            commands::host_operation,
            commands::list_npu_processes,
            commands::start_tunnel,
            commands::stop_tunnel,
            commands::list_tunnels,
            commands::agent_status,
            commands::list_key_pairs,
            commands::generate_key_pair,
            commands::delete_key_pair,
            commands::manage_public_key,
            commands::open_external,
            commands::window_background,
            commands::exit_app,
            updater::update_enabled,
            updater::check_update,
            updater::download_update,
            updater::install_update,
            commands::write_remote_file,
            commands::chmod_remote,
            commands::search_remote,
            commands::export_config,
            commands::save_terminal_log,
            commands::import_config,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Farink")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            match _event {
                tauri::RunEvent::ExitRequested { code: None, api, .. } => {
                    if !_app.state::<state::AppState>().is_shutting_down()
                        && commands::request_main_exit(_app)
                    {
                        api.prevent_exit();
                    }
                }
                tauri::RunEvent::Exit => {
                    let state = _app.state::<state::AppState>();
                    let _ = tauri::async_runtime::block_on(commands::shutdown_app(&state));
                }
                tauri::RunEvent::Reopen { has_visible_windows: false, .. } => {
                    commands::show_main_window(_app);
                }
                _ => {}
            }
        });
}
