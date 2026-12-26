use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use farink_core::terminal::Utf8Stream;
use russh::{ChannelMsg, Disconnect};
use tauri::ipc::Channel;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::models::{OpenSessionResponse, SessionEvent, SessionInfo, WorkspaceLink};
use crate::ssh;
use crate::state::{AppState, SessionHandle, TerminalWorkspace, WorkspaceTransport};

#[tauri::command]
pub fn create_terminal_workspace(
    state: State<'_, AppState>,
    connection_id: String,
    expected_connection: Option<crate::models::Connection>,
    on_transport: Channel<Option<WorkspaceLink>>,
) -> AppResult<String> {
    create_workspace(&state, connection_id, expected_connection.as_ref(), on_transport)
}

#[tauri::command]
pub fn workspace_credential_current(
    state: State<'_, AppState>, workspace_id: String, connection_id: String,
) -> AppResult<bool> {
    let workspace = state.terminal_workspaces.lock().map_err(|_| AppError::StatePoisoned)?
        .get(&workspace_id).cloned().ok_or(AppError::SessionNotFound)?;
    Ok(workspace.route.credential_current(&connection_id, &crate::store::load_connection_registry()?))
}

fn create_workspace(
    state: &AppState,
    connection_id: String,
    expected: Option<&crate::models::Connection>,
    on_transport: Channel<Option<WorkspaceLink>>,
) -> AppResult<String> {
    let route = {
        let registry = state.connections.lock().map_err(|_| AppError::StatePoisoned)?;
        ssh::jump::WorkspaceRoute::resolve(&connection_id, &registry, expected)?
    };
    let workspace_id = uuid::Uuid::new_v4().to_string();
    let mut workspaces = state
        .terminal_workspaces
        .lock()
        .map_err(|_| AppError::StatePoisoned)?;
    if state.is_shutting_down() {
        return Err(AppError::local_only("Farink 正在退出"));
    }
    workspaces.insert(
        workspace_id.clone(),
        Arc::new(TerminalWorkspace {
            route,
            closed: tokio::sync::watch::channel(false).0,
            transport: tokio::sync::Mutex::new(None),
            on_transport,
        }),
    );
    Ok(workspace_id)
}

pub(crate) async fn shutdown_ssh(state: &AppState) {
    if let Ok(transfers) = state.transfers.lock() {
        for job in transfers.values() {
            job.send_replace(crate::state::TransferState::Interrupted);
        }
    }
    if let Ok(mut workspaces) = state.terminal_workspaces.lock() {
        for (_, workspace) in workspaces.drain() {
            workspace.closed.send_replace(true);
        }
    }
    if let Ok(mut sessions) = state.sessions.lock() {
        for (_, session) in sessions.drain() {
            session.close_requested.notify_one();
        }
    }

    let mut cleanup = tokio::task::JoinSet::new();
    if let Ok(mut tunnels) = state.tunnels.lock() {
        for (_, tunnel) in tunnels.drain() {
            cleanup.spawn(async move { tunnel.stop().await });
        }
    }
    if let Ok(mut transports) = state.workspace_transports.lock() {
        for (_, transport) in transports.drain() {
            transport.monitor_generation.fetch_add(1, Ordering::SeqCst);
            cleanup.spawn(disconnect_on_exit(Arc::clone(&transport.handle)));
        }
    }
    if let Ok(mut transports) = state.background_transports.lock() {
        for (_, transport) in transports.drain() {
            cleanup.spawn(disconnect_on_exit(transport));
        }
    }
    while cleanup.join_next().await.is_some() {}
}

async fn disconnect_on_exit(transport: Arc<ssh::Transport>) {
    if transport.disconnect(Disconnect::ByApplication, "", "en").await.is_ok() {
        transport.closed().await;
    }
}

#[tauri::command]
pub async fn close_terminal_workspace(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<()> {
    close_workspace(&state, &workspace_id).await
}

async fn close_workspace(state: &AppState, workspace_id: &str) -> AppResult<()> {
    let workspace = state
        .terminal_workspaces
        .lock()
        .map_err(|_| AppError::StatePoisoned)?
        .remove(workspace_id);
    let Some(workspace) = workspace else {
        return Ok(());
    };

    workspace.closed.send_replace(true);
    // An in-flight handshake or PTY open releases this lock on cancellation.
    let mut transport = workspace.transport.lock().await;
    // A deliberately closed workspace must not hand its dropped forwards to
    // a new workspace created for a reassigned configuration ID.
    state.resume_tunnels.lock().map_err(|_| AppError::StatePoisoned)?
        .remove(&workspace.route.connection.id);
    state
        .sessions
        .lock()
        .map_err(|_| AppError::StatePoisoned)?
        .retain(|_, session| {
            if session.workspace_id != workspace_id {
                return true;
            }
            session.close_requested.notify_one();
            false
        });

    if let Some(transport) = transport.take() {
        let _ = transport
            .handle
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;
        release_workspace_transport(state, &workspace, transport, false).await;
    }
    Ok(())
}

async fn release_workspace_transport(
    state: &AppState,
    workspace: &TerminalWorkspace,
    transport: Arc<WorkspaceTransport>,
    resume: bool,
) {
    if let Ok(mut transports) = state.workspace_transports.lock() {
        transports.remove(&transport.id);
    }
    transport.monitor_generation.fetch_add(1, Ordering::SeqCst);
    let _ = workspace.on_transport.send(None);
    crate::commands::stop_for_connection(
        state,
        &workspace.route.connection.id,
        Some(Arc::clone(&transport.handle)),
        resume,
    )
    .await;
}

pub(crate) fn get_workspace_transport(
    state: &AppState,
    transport_id: &str,
) -> AppResult<Arc<WorkspaceTransport>> {
    state
        .workspace_transports
        .lock()
        .map_err(|_| AppError::StatePoisoned)?
        .get(transport_id)
        .filter(|transport| !transport.handle.is_closed())
        .cloned()
        .ok_or(AppError::SessionNotFound)
}

async fn sample_workspace_latency(
    workspace: &TerminalWorkspace,
    transport: &Arc<WorkspaceTransport>,
) {
    let mut had_latency = false;
    loop {
        let start = Instant::now();
        let reply = tokio::time::timeout(
            Duration::from_secs(3),
            transport
                .handle
                .send_global_request("keepalive@openssh.com", &[], true),
        )
        .await;
        // Servers that reject an unknown request still completed the SSH round trip.
        let latency_ms = match reply {
            Ok(Ok(_)) | Ok(Err(russh::Error::RequestDenied)) => {
                Some(start.elapsed().as_millis() as u32)
            }
            _ => None,
        };

        if latency_ms.is_some() || had_latency {
            let current = workspace.transport.lock().await;
            if !current
                .as_ref()
                .is_some_and(|active| Arc::ptr_eq(active, transport))
            {
                return;
            }
            let _ = workspace.on_transport.send(Some(WorkspaceLink {
                id: transport.id.clone(),
                latency_ms,
            }));
            had_latency = latency_ms.is_some();
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[tauri::command]
pub async fn open_session(
    state: State<'_, AppState>,
    workspace_id: String,
    secret: Option<String>,
    jump_secrets: Option<HashMap<String, String>>,
    cols: u32,
    rows: u32,
    initial_directory: Option<String>,
    tmux_name: Option<String>,
    on_event: Channel<SessionEvent>,
) -> AppResult<OpenSessionResponse> {
    open_shell(
        &state,
        workspace_id,
        secret,
        jump_secrets,
        cols,
        rows,
        initial_directory.as_deref(),
        tmux_name.as_deref(),
        on_event,
    )
    .await
}

async fn open_shell(
    state: &AppState,
    workspace_id: String,
    secret: Option<String>,
    jump_secrets: Option<HashMap<String, String>>,
    cols: u32,
    rows: u32,
    initial_directory: Option<&str>,
    tmux_name: Option<&str>,
    on_event: Channel<SessionEvent>,
) -> AppResult<OpenSessionResponse> {
    let workspace = state
        .terminal_workspaces
        .lock()
        .map_err(|_| AppError::StatePoisoned)?
        .get(&workspace_id)
        .cloned()
        .ok_or(AppError::SessionNotFound)?;
    // Tabs opened together (including reconnects) share one authentication.
    let mut closed = workspace.closed.subscribe();
    let mut current = workspace.transport.lock().await;
    if state.is_shutting_down() || !state
        .terminal_workspaces
        .lock()
        .map_err(|_| AppError::StatePoisoned)?
        .contains_key(&workspace_id)
    {
        return Err(AppError::SessionNotFound);
    }

    let connection = &workspace.route.connection;

    if current
        .as_ref()
        .is_some_and(|transport| transport.handle.is_closed())
    {
        if let Some(dropped) = current.take() {
            release_workspace_transport(state, &workspace, dropped, true).await;
        }
    }

    let new_transport = current.is_none();
    let transport = match current.as_ref() {
        Some(transport) => Arc::clone(transport),
        None => {
            let jump_secrets = jump_secrets.unwrap_or_default();
            let authenticate = workspace.route.authenticate(
                &ssh::client::DesktopProfile, secret.as_deref(), &jump_secrets,
            );
            let outcome = tokio::select! {
                biased;
                _ = closed.wait_for(|closed| *closed) => return Err(AppError::SessionNotFound),
                result = authenticate => result?,
            };
            match outcome {
                ssh::AuthOutcome::SecretRequired { kind, target } => {
                    return Ok(workspace.route.credential_request(kind, target));
                }
                ssh::AuthOutcome::Connected { transport } => {
                    let transport = Arc::new(WorkspaceTransport {
                        id: uuid::Uuid::new_v4().to_string(),
                        connection_id: connection.id.clone(),
                        handle: Arc::new(transport),
                        monitor_generation: AtomicU64::new(0),
                        sftp: tokio::sync::Mutex::new(None),
                    });
                    let registered = {
                        let mut transports = state.workspace_transports.lock()
                            .map_err(|_| AppError::StatePoisoned)?;
                        if state.is_shutting_down() {
                            false
                        } else {
                            transports.insert(transport.id.clone(), Arc::clone(&transport));
                            true
                        }
                    };
                    if !registered {
                        disconnect_on_exit(Arc::clone(&transport.handle)).await;
                        return Err(AppError::SessionNotFound);
                    }
                    *current = Some(Arc::clone(&transport));
                    let _ = workspace.on_transport.send(Some(WorkspaceLink {
                        id: transport.id.clone(),
                        latency_ms: None,
                    }));

                    let watch_state = state.clone();
                    let watch_workspace = Arc::clone(&workspace);
                    let watch_transport = Arc::clone(&transport);
                    tauri::async_runtime::spawn(async move {
                        tokio::select! {
                            biased;
                            () = watch_transport.handle.closed() => {},
                            () = sample_workspace_latency(&watch_workspace, &watch_transport) => return,
                        }
                        let mut current = watch_workspace.transport.lock().await;
                        if current
                            .as_ref()
                            .is_some_and(|transport| Arc::ptr_eq(transport, &watch_transport))
                        {
                            if let Some(dropped) = current.take() {
                                release_workspace_transport(
                                    &watch_state,
                                    &watch_workspace,
                                    dropped,
                                    true,
                                )
                                .await;
                            }
                        }
                    });
                    transport
                }
            }
        }
    };

    let (mut reader, writer) = tokio::select! {
        biased;
        _ = closed.wait_for(|closed| *closed) => return Err(AppError::SessionNotFound),
        result = ssh::open_pty(&transport.handle, cols, rows, initial_directory, tmux_name) => result?,
    };

    let session_id = uuid::Uuid::new_v4().to_string();
    let info = SessionInfo {
        id: session_id.clone(),
        transport_id: transport.id.clone(),
        connection_id: connection.id.clone(),
        title: connection.name.clone(),
        started_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
    };

    let close_requested = Arc::new(tokio::sync::Notify::new());
    {
        let mut sessions = state.sessions.lock().map_err(|_| AppError::StatePoisoned)?;
        if state.is_shutting_down() {
            return Err(AppError::SessionNotFound);
        }
        sessions.insert(
            session_id.clone(),
            Arc::new(SessionHandle {
                workspace_id,
                writer: tokio::sync::Mutex::new(writer),
                close_requested: Arc::clone(&close_requested),
            }),
        );
    }
    drop(current);

    let event_channel = on_event.clone();
    let cleanup_state = state.clone();
    let cleanup_id = session_id.clone();

    // Forwards that start with the connection — or that a dropped connection
    // was carrying — are launched after the session is registered, so a slow or
    // refused bind never delays the terminal.
    let has_resume = state
        .resume_tunnels
        .lock()
        .map(|pending| pending.contains_key(&connection.id))
        .unwrap_or(false);
    let tunnel_connection = if has_resume || new_transport {
        state.connections.lock().ok().map(|registry| workspace.route.tunnel_connection(&registry))
    } else { None };
    if let Some(tunnel_connection) = tunnel_connection.filter(|c| has_resume || c.tunnels.iter().any(|item| item.auto_start)) {
        let tunnel_state = state.clone();
        let tunnel_transport = Arc::clone(&transport);
        let tunnel_workspace = Arc::clone(&workspace);
        tauri::async_runtime::spawn(async move {
            let current = tunnel_workspace.transport.lock().await;
            if current.as_ref().is_some_and(|transport| {
                Arc::ptr_eq(transport, &tunnel_transport) && !transport.handle.is_closed()
            }) {
                crate::commands::auto_start(
                    &tunnel_state,
                    &tunnel_connection,
                    Arc::clone(&tunnel_transport.handle),
                )
                .await;
            }
        });
    }

    tauri::async_runtime::spawn(async move {
        let mut decoder = Utf8Stream::default();
        // A shell that reports an exit status ended on purpose; a channel that
        // merely vanishes lost its network path.
        let mut exited = false;
        while let Some(message) = tokio::select! {
            _ = close_requested.notified() => None,
            message = reader.wait() => message,
        } {
            match message {
                ChannelMsg::Data { data } => {
                    let text = decoder.push(&data);
                    if !text.is_empty() {
                        let _ = event_channel.send(SessionEvent::Data { data: text });
                    }
                }
                ChannelMsg::ExtendedData { data, .. } => {
                    let text = decoder.push(&data);
                    if !text.is_empty() {
                        let _ = event_channel.send(SessionEvent::Data { data: text });
                    }
                }
                ChannelMsg::ExitStatus { .. } | ChannelMsg::ExitSignal { .. } => exited = true,
                ChannelMsg::Close => {
                    exited = true;
                    break;
                }
                _ => {}
            }
        }
        let session = cleanup_state
            .sessions
            .lock()
            .ok()
            .and_then(|mut sessions| sessions.remove(&cleanup_id));
        if session.is_some() {
            let _ = event_channel.send(SessionEvent::Closed {
                message: if exited {
                    "会话已结束"
                } else {
                    "连接已断开"
                }
                .to_string(),
                dropped: !exited,
            });
        }
    });

    Ok(OpenSessionResponse::Ok { session: info })
}

#[tauri::command]
pub async fn close_session(state: State<'_, AppState>, session_id: String) -> AppResult<()> {
    close_shell(&state, &session_id).await
}

async fn close_shell(state: &AppState, session_id: &str) -> AppResult<()> {
    let session = state
        .sessions
        .lock()
        .map_err(|_| AppError::StatePoisoned)?
        .remove(session_id);
    if let Some(session) = session {
        {
            let writer = session.writer.lock().await;
            // Queue the SSH CLOSE before a replacement can open a channel.
            let _ = writer.close().await;
        }
        // russh does not deliver the peer's CLOSE after a local close.
        session.close_requested.notify_one();
    }

    Ok(())
}

#[tauri::command]
pub async fn write_stdin(
    state: State<'_, AppState>,
    session_id: String,
    data: String,
) -> AppResult<()> {
    let session = get_session(&state, &session_id)?;
    let writer = session.writer.lock().await;
    writer
        .data(data.as_bytes())
        .await
        .map_err(|error| AppError::ssh("写入终端失败", error))
}

#[tauri::command]
pub async fn resize_pty(
    state: State<'_, AppState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> AppResult<()> {
    let session = get_session(&state, &session_id)?;
    let writer = session.writer.lock().await;
    writer
        .window_change(cols.max(20), rows.max(5), 0, 0)
        .await
        .map_err(|error| AppError::ssh("调整终端大小失败", error))
}

fn get_session(state: &AppState, session_id: &str) -> AppResult<Arc<SessionHandle>> {
    let sessions = state.sessions.lock().map_err(|_| AppError::StatePoisoned)?;
    sessions
        .get(session_id)
        .cloned()
        .ok_or_else(|| AppError::SessionNotFound)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{net::TcpListener, time::timeout};

    #[tokio::test]
    async fn cancelling_a_stalled_handshake_releases_the_workspace() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let state = AppState::new();
        let connection = serde_json::from_value(serde_json::json!({
            "id": "cancel-test", "name": "cancel-test", "host": "127.0.0.1",
            "port": listener.local_addr().unwrap().port(), "username": "tester",
            "auth": "password", "group": "", "color": ""
        }))
        .unwrap();
        state.connections.lock().unwrap().push(connection);
        let id = create_workspace(&state, "cancel-test".into(), None, Channel::new(|_| Ok(()))).unwrap();
        let opening = open_shell(
            &state,
            id.clone(),
            Some("fixture".into()),
            None,
            80,
            24,
            None,
            None,
            Channel::new(|_| Ok(())),
        );
        tokio::pin!(opening);
        // Accept TCP and deliberately hold back the SSH server identification.
        let (_peer, _) = tokio::select! {
            _ = &mut opening => panic!("SSH handshake unexpectedly finished"),
            peer = timeout(Duration::from_secs(5), listener.accept()) => peer.unwrap().unwrap(),
        };
        let (closed, opened) = timeout(Duration::from_secs(2), async {
            tokio::join!(close_workspace(&state, &id), opening)
        })
        .await
        .expect("cancel waited for the SSH peer");
        closed.unwrap();
        assert!(matches!(opened, Err(AppError::SessionNotFound)));
        assert!(state.sessions.lock().unwrap().is_empty());
        assert!(state.workspace_transports.lock().unwrap().is_empty());
    }
}
