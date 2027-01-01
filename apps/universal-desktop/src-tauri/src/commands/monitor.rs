//! Desktop adapter for the shared SSH telemetry sampler.
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use farink_core::monitor::{self, collect, collect_script, Cursor, Plan, FIRST_SAMPLE_DELAY};
use tauri::ipc::Channel;
use tauri::State;

use crate::commands::session::get_workspace_transport;
use crate::error::{AppError, AppResult};
use crate::models::{GpuProcess, MonitorSnapshot};
use crate::state::AppState;

#[tauri::command]
pub async fn start_monitor(
    state: State<'_, AppState>,
    session_id: String,
    metrics: Vec<String>,
    generation: u64,
    background: bool,
    interval_seconds: Option<u64>,
    on_sample: Channel<Option<MonitorSnapshot>>,
) -> AppResult<()> {
    let transport = get_workspace_transport(&state, &session_id)?;

    if transport.monitor_generation.fetch_max(generation, Ordering::SeqCst) >= generation {
        return Ok(());
    }
    let plan = Plan { metrics };
    if plan.metrics.is_empty() {
        return Ok(());
    }

    tauri::async_runtime::spawn(async move {
        let handle = &transport.handle;
        let script = collect_script(&plan);
        let interval = monitor::sample_interval(background, interval_seconds);
        let mut cursor = Cursor::default();
        let mut primed = false;
        let mut retry = Duration::from_secs(2);

        loop {
            if transport.monitor_generation.load(Ordering::SeqCst) != generation {
                break;
            }

            let result = collect(handle, &script).await;
            if transport.monitor_generation.load(Ordering::SeqCst) != generation {
                break;
            }
            let delay = match result {
                Ok(raw) if !primed => {
                    cursor.prime(&raw, &plan);
                    primed = true;
                    FIRST_SAMPLE_DELAY
                }
                Ok(raw) => {
                    let snapshot = cursor.build(&raw, Instant::now(), &plan);
                    if on_sample.send(Some(snapshot)).is_err() { break; }
                    retry = Duration::from_secs(2);
                    interval
                }
                Err(_) => {
                    primed = false;
                    cursor = Cursor::default();
                    if on_sample.send(None).is_err() { break; }
                    let delay = retry;
                    retry = (retry * 2).min(Duration::from_secs(30));
                    delay
                }
            };
            tokio::time::sleep(delay).await;
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn stop_monitor(state: State<'_, AppState>, session_id: String, generation: u64) -> AppResult<()> {
    match get_workspace_transport(&state, &session_id) {
        Ok(transport) => {
            transport.monitor_generation.fetch_max(generation, Ordering::SeqCst);
        }
        Err(AppError::SessionNotFound) => {}
        Err(error) => return Err(error),
    }
    Ok(())
}

#[tauri::command]
pub async fn list_gpu_processes(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<Vec<GpuProcess>> {
    let transport = get_workspace_transport(&state, &session_id)?;
    monitor::list_gpu_processes(&transport.handle).await.map_err(AppError::ssh_only)
}

#[tauri::command]
pub async fn list_npu_processes(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<Vec<farink_core::models::NpuProcess>> {
    let transport = get_workspace_transport(&state, &session_id)?;
    monitor::list_npu_processes(&transport.handle).await.map_err(AppError::ssh_only)
}

#[tauri::command]
pub async fn host_operation(
    state: State<'_, AppState>, session_id: String, action: String, target: String, query: String,
) -> AppResult<String> {
    let transport = get_workspace_transport(&state, &session_id)?;
    farink_core::operations::run(&transport.handle, &action, &target, &query)
        .await.map_err(AppError::ssh_only)
}
