use std::time::Instant;

use tauri::State;
use tokio::sync::watch;

use crate::error::{AppError, AppResult};
use crate::state::AppState;
use farink_core::transfer_control::{parse_token, TransferState};

#[tauri::command]
pub fn begin_transfer(state: State<'_, AppState>, task_token: String) -> AppResult<()> {
    let id = parse_token(&task_token)?;
    let mut jobs = state.transfers.lock().map_err(|_| AppError::StatePoisoned)?;
    if state.is_shutting_down() {
        return Err(AppError::local_only("Farink 正在退出"));
    }
    match jobs.entry(id) {
        std::collections::hash_map::Entry::Vacant(entry) => {
            entry.insert(watch::channel(TransferState::Running(Instant::now())).0);
            Ok(())
        }
        std::collections::hash_map::Entry::Occupied(_) => Err(AppError::local_only("传输已经启动")),
    }
}

#[tauri::command]
pub fn cancel_transfer(state: State<'_, AppState>, task_token: String, preserve: Option<bool>) -> AppResult<()> {
    let id = parse_token(&task_token)?;
    let jobs = state.transfers.lock().map_err(|_| AppError::StatePoisoned)?;
    if let Some(job) = jobs.get(&id) {
        job.send_replace(if preserve == Some(true) { TransferState::Interrupted } else { TransferState::Cancelled });
    }
    Ok(())
}

#[tauri::command]
pub fn set_transfer_paused(
    state: State<'_, AppState>, task_token: String, paused: bool,
) -> AppResult<()> {
    let id = parse_token(&task_token)?;
    let jobs = state.transfers.lock().map_err(|_| AppError::StatePoisoned)?;
    if let Some(job) = jobs.get(&id) {
        job.send_if_modified(|mode| match (*mode, paused) {
            (TransferState::Running(_), true) => {
                *mode = TransferState::Paused;
                true
            }
            (TransferState::Paused, false) => {
                *mode = TransferState::Running(Instant::now());
                true
            }
            _ => false,
        });
    }
    Ok(())
}

#[tauri::command]
pub fn finish_transfer(state: State<'_, AppState>, task_token: String) -> AppResult<()> {
    let id = parse_token(&task_token)?;
    state.transfers.lock().map_err(|_| AppError::StatePoisoned)?.remove(&id);
    Ok(())
}
