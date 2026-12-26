//! Port forward commands: start, stop and report the tunnels of a connection,
//! plus the live state of `-A` on whichever transport carries it.

use std::collections::HashMap;
use std::sync::Arc;

use russh::Disconnect;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::models::{AgentStatus, Connection, Tunnel, TunnelStatus};
use crate::ssh::{self, tunnel, Transport};
use crate::state::{AppState, TerminalWorkspace};

fn key(connection_id: &str, tunnel_id: &str) -> String {
    format!("{connection_id}:{tunnel_id}")
}

fn poisoned<T>(result: Result<T, std::sync::PoisonError<T>>) -> AppResult<T> {
    result.map_err(|_| AppError::StatePoisoned)
}

fn session_transport(state: &AppState, connection_id: &str) -> Option<Arc<Transport>> {
    state
        .workspace_transports
        .lock()
        .ok()?
        .values()
        .find(|transport| transport.connection_id == connection_id && !transport.handle.is_closed())
        .map(|transport| Arc::clone(&transport.handle))
}

fn workspace(state: &AppState, connection_id: &str, id: &str) -> AppResult<Arc<TerminalWorkspace>> {
    poisoned(state.terminal_workspaces.lock())?.get(id)
        .filter(|ws| ws.route.connection.id == connection_id && !*ws.closed.borrow())
        .cloned().ok_or(AppError::SessionNotFound)
}

async fn scoped_carrier(state: &AppState, connection_id: &str, id: Option<&str>) -> AppResult<Option<Arc<Transport>>> {
    let Some(id) = id else { return Ok(None) };
    let ws = workspace(state, connection_id, id)?;
    let live = ws.transport.lock().await;
    let carrier = live.as_ref().filter(|t| !t.handle.is_closed()).ok_or(AppError::SessionNotFound)?;
    Ok(Some(carrier.handle.clone()))
}

fn snapshot(state: &AppState, connection_id: &str) -> AppResult<(Connection, Vec<Connection>)> {
    let connections = poisoned(state.connections.lock())?;
    let connection = connections
        .iter()
        .find(|item| item.id == connection_id)
        .cloned()
        .ok_or(AppError::ConnectionNotFound)?;
    Ok((connection, connections.clone()))
}

/// A tunnel rides the connection's terminal transport when one is open, and a
/// dedicated background transport otherwise, so a proxy keeps working with no
/// terminal tab attached.
pub(crate) async fn acquire_transport(state: &AppState, connection_id: &str) -> AppResult<Arc<Transport>> {
    if state.is_shutting_down() {
        return Err(AppError::SessionNotFound);
    }
    if let Some(transport) = session_transport(state, connection_id) {
        return Ok(transport);
    }
    let cached = poisoned(state.background_transports.lock())?
        .get(connection_id)
        .cloned()
        .filter(|transport| !transport.is_closed());
    if let Some(transport) = cached {
        return Ok(transport);
    }

    let (connection, registry) = snapshot(state, connection_id)?;
    let secret = crate::commands::read_secret(&connection.id).await.ok().flatten();

    let transport = match ssh::connect_and_auth(&connection, secret.as_deref(), &HashMap::new(), &registry)
        .await
    {
        Ok(ssh::AuthOutcome::Connected { transport }) => Arc::new(transport),
        Ok(ssh::AuthOutcome::SecretRequired { kind, target }) => {
            let hop = target
                .as_deref()
                .and_then(|id| registry.iter().find(|item| item.id == id))
                .map(|item| format!("跳板机「{}」", item.name))
                .unwrap_or_else(|| format!("「{}」", connection.name));
            let need = if kind == "passphrase" { "私钥口令" } else { "登录密码" };
            return Err(AppError::auth_only(format!(
                "{hop}需要{need}，请先保存凭据或先打开一个终端会话"
            )));
        }
        Err(error) => return Err(error),
    };

    let mut transports = poisoned(state.background_transports.lock())?;
    if state.is_shutting_down() {
        return Err(AppError::SessionNotFound);
    }
    transports.insert(connection_id.to_string(), transport.clone());
    Ok(transport)
}

/// Drops a transport dialled for background work once nothing needs it.
pub(crate) async fn release_transport(state: &AppState, connection_id: &str) {
    let idle = state
        .tunnels
        .lock()
        .map(|tunnels| {
            tunnels
                .values()
                .filter(|running| {
                    running.connection_id() == connection_id && running.is_running()
                })
                .count()
                == 0
        })
        .unwrap_or(true);
    if !idle {
        return;
    }

    let transport = state
        .background_transports
        .lock()
        .ok()
        .and_then(|mut transports| transports.remove(connection_id));
    if let Some(transport) = transport {
        // A live terminal session keeps its own reference; only release ours.
        if session_transport(state, connection_id).is_none() {
            let _ = transport.disconnect(Disconnect::ByApplication, "", "en").await;
        }
    }
}

fn definition(connection: &Connection, tunnel_id: &str) -> AppResult<Tunnel> {
    connection
        .tunnels
        .iter()
        .find(|item| item.id == tunnel_id)
        .cloned()
        .ok_or_else(|| AppError::local_only("找不到这条隧道定义，请重新保存连接后再试"))
}

#[tauri::command]
pub async fn start_tunnel(
    state: State<'_, AppState>,
    connection_id: String,
    tunnel_id: String,
    workspace_id: Option<String>,
) -> AppResult<TunnelStatus> {
    let workspace = workspace_id.as_ref().map(|id| workspace(&state, &connection_id, id)).transpose()?;
    let live = match &workspace {
        Some(ws) => Some(ws.transport.lock().await),
        None => None,
    };
    let (connection, carrier) = match (&workspace, &live) {
        (Some(ws), Some(live)) => {
            let handle = live.as_ref().filter(|t| !t.handle.is_closed()).ok_or(AppError::SessionNotFound)?.handle.clone();
            (ws.route.tunnel_connection(&*poisoned(state.connections.lock())?), Some(handle))
        }
        _ => (snapshot(&state, &connection_id)?.0, None),
    };
    let tunnel = definition(&connection, &tunnel_id)?;
    let registry_key = key(&connection_id, &tunnel_id);

    let existing = poisoned(state.tunnels.lock())?
        .get(&registry_key)
        .cloned();
    if let Some(running) = existing.filter(|running| running.is_running()) {
        if carrier.as_ref().is_some_and(|handle| !running.dies_with(handle)) {
            return Err(AppError::local_only("同名隧道正在其他 SSH 连接中运行"));
        }
        return running.status_for_start(&tunnel);
    }

    let transport = match carrier {
        Some(handle) => handle,
        None => acquire_transport(&state, &connection_id).await?,
    };
    match tunnel::start(Arc::clone(&transport), &connection_id, &tunnel).await {
        Ok(running) => {
            // Another path (auto-start, a second click) may have bound the same
            // forward while this one dialled; keep the listener that is live.
            let winner = {
                let mut tunnels = poisoned(state.tunnels.lock())?;
                match tunnels.get(&registry_key).filter(|other| other.is_running()) {
                    Some(other) => Some(other.clone()),
                    None => {
                        tunnels.insert(registry_key, running.clone());
                        None
                    }
                }
            };
            match winner {
                Some(winner) => {
                    running.stop().await;
                    if workspace.is_some() && !winner.dies_with(&transport) {
                        Err(AppError::local_only("同名隧道正在其他 SSH 连接中运行"))
                    } else { winner.status_for_start(&tunnel) }
                }
                None => Ok(running.status()),
            }
        }
        Err(error) => {
            // Keep a record so the panel can show the reason, then tell the
            // caller; never overwrite a forward that really came up.
            let running = tunnel::failed(&connection_id, &tunnel, &transport, &error);
            {
                let mut tunnels = poisoned(state.tunnels.lock())?;
                if !tunnels.get(&registry_key).is_some_and(|other| other.is_running()) {
                    tunnels.insert(registry_key, running);
                }
            }
            release_transport(&state, &connection_id).await;
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn stop_tunnel(
    state: State<'_, AppState>,
    connection_id: String,
    tunnel_id: String,
    workspace_id: Option<String>,
) -> AppResult<TunnelStatus> {
    let scope = scoped_carrier(&state, &connection_id, workspace_id.as_deref()).await?;
    let running = {
        let key = key(&connection_id, &tunnel_id);
        let mut tunnels = poisoned(state.tunnels.lock())?;
        if let Some(handle) = scope {
            if !tunnels.get(&key).is_some_and(|entry| entry.dies_with(&handle)) {
                return Err(AppError::local_only("当前工作区没有运行这条隧道"));
            }
        }
        tunnels.remove(&key).ok_or_else(|| AppError::local_only("这条隧道没有运行"))?
    };

    running.stop().await;
    release_transport(&state, &connection_id).await;

    Ok(running.status())
}

/// Every forward of one connection, in the order the editor lists them.
#[tauri::command]
pub async fn list_tunnels(
    state: State<'_, AppState>,
    connection_id: String,
    workspace_id: Option<String>,
) -> AppResult<Vec<TunnelStatus>> {
    if let Some(handle) = scoped_carrier(&state, &connection_id, workspace_id.as_deref()).await? {
        return Ok(poisoned(state.tunnels.lock())?.values()
            .filter(|entry| entry.connection_id() == connection_id && entry.dies_with(&handle))
            .map(|entry| entry.status()).collect());
    }
    Ok(statuses(&state, &connection_id))
}

fn statuses(state: &AppState, connection_id: &str) -> Vec<TunnelStatus> {
    let Ok(connections) = state.connections.lock() else {
        return Vec::new();
    };
    let Ok(tunnels) = state.tunnels.lock() else {
        return Vec::new();
    };
    let Some(connection) = connections.iter().find(|item| item.id == connection_id) else {
        return Vec::new();
    };

    connection
        .tunnels
        .iter()
        .filter_map(|tunnel| {
            tunnels
                .get(&key(connection_id, &tunnel.id))
                .map(|running| running.status())
        })
        .collect()
}

/// `-A` state, read from whichever transport already carries this connection.
/// Reporting never dials: a status poll must not open a session.
#[tauri::command]
pub async fn agent_status(
    state: State<'_, AppState>,
    connection_id: String,
    workspace_id: Option<String>,
) -> AppResult<Option<AgentStatus>> {
    if let Some(handle) = scoped_carrier(&state, &connection_id, workspace_id.as_deref()).await? {
        return Ok(handle.agent_status());
    }
    let transport = match session_transport(&state, &connection_id) {
        Some(transport) => Some(transport),
        None => poisoned(state.background_transports.lock())?
            .get(&connection_id)
            .cloned(),
    };
    Ok(transport.and_then(|transport| transport.agent_status()))
}

/// Launches the forwards marked as start-on-connect, plus the ones a dropped
/// connection was carrying; failures are recorded on the panel rather than
/// interrupting the connection.
pub(crate) async fn auto_start(state: &AppState, connection: &Connection, transport: Arc<Transport>) {
    let resumed: Vec<String> = state
        .resume_tunnels
        .lock()
        .ok()
        .and_then(|mut pending| pending.remove(&connection.id))
        .unwrap_or_default();

    let wanted = |tunnel: &&Tunnel| {
        tunnel.auto_start || resumed.iter().any(|id| *id == tunnel.id)
    };
    for tunnel in connection.tunnels.iter().filter(wanted) {
        let registry_key = key(&connection.id, &tunnel.id);
        let already_running = state
            .tunnels
            .lock()
            .ok()
            .and_then(|tunnels| tunnels.get(&registry_key).cloned())
            .is_some_and(|running| running.is_running());
        if already_running {
            continue;
        }

        match tunnel::start(Arc::clone(&transport), &connection.id, tunnel).await {
            Ok(running) => {
                let winner = state.tunnels.lock().ok().and_then(|mut tunnels| {
                    match tunnels.get(&registry_key).filter(|other| other.is_running()) {
                        Some(other) => Some(other.clone()),
                        None => {
                            tunnels.insert(registry_key.clone(), running.clone());
                            None
                        }
                    }
                });
                // A manual start won the race; ours must not keep a second
                // listener bound to the same port.
                if winner.is_some() {
                    running.stop().await;
                }
            }
            Err(error) => {
                let running = tunnel::failed(&connection.id, tunnel, &transport, &error);
                if let Ok(mut tunnels) = state.tunnels.lock() {
                    if !tunnels
                        .get(&registry_key)
                        .is_some_and(|other| other.is_running())
                    {
                        tunnels.insert(registry_key, running);
                    }
                }
            }
        }
    }
}

/// Stops forwards whose definition no longer exists, so editing a connection
/// cannot leave a listener holding a port.
pub(crate) async fn prune(state: &AppState, connection: &Connection) {
    {
        let Ok(workspaces) = state.terminal_workspaces.lock() else { return };
        let Ok(registry) = state.connections.lock() else { return };
        for ws in workspaces.values().filter(|ws| ws.route.connection.id == connection.id) {
            if !ws.route.credential_current(&connection.id, &registry) {
                // This save describes another destination; its edits cannot retire live forwards here.
                return;
            }
            ws.route.tunnel_connection(&registry);
        }
    }
    let prefix = format!("{}:", connection.id);
    let stale: Vec<String> = {
        let Ok(tunnels) = state.tunnels.lock() else {
            return;
        };
        tunnels
            .keys()
            .filter(|entry| entry.starts_with(&prefix))
            .filter(|entry| {
                !connection
                    .tunnels
                    .iter()
                    .any(|tunnel| **entry == key(&connection.id, &tunnel.id))
            })
            .cloned()
            .collect()
    };

    for key in stale {
        let running = state
            .tunnels
            .lock()
            .ok()
            .and_then(|mut tunnels| tunnels.remove(&key));
        if let Some(running) = running {
            running.stop().await;
        }
    }
}

/// Stops the forwards riding one transport. `dying: None` means the whole
/// connection is going away. A session transport never takes down forwards that
/// ride the independent background transport. `resume` remembers what was
/// running so a reconnect can bring the same forwards back up — a deliberate
/// disconnect passes `false`.
pub(crate) async fn stop_for_connection(
    state: &AppState,
    connection_id: &str,
    dying: Option<Arc<Transport>>,
    resume: bool,
) {
    let stale: Vec<(String, Arc<tunnel::Running>)> = {
        let Ok(mut tunnels) = state.tunnels.lock() else {
            return;
        };
        let doomed: Vec<_> = tunnels
            .iter()
            .filter(|(_, running)| running.connection_id() == connection_id)
            .filter(|(_, running)| match &dying {
                Some(transport) => running.dies_with(transport),
                None => true,
            })
            .map(|(id, running)| (id.clone(), running.clone()))
            .collect();
        for (id, _) in &doomed {
            tunnels.remove(id);
        }
        doomed
    };

    if resume {
        let ids: Vec<String> = stale
            .iter()
            .map(|(_, running)| running.status().id)
            .collect();
        if !ids.is_empty() {
            if let Ok(mut pending) = state.resume_tunnels.lock() {
                pending.insert(connection_id.to_string(), ids);
            }
        }
    }

    for (_, running) in stale {
        running.stop().await;
    }

    let transport = state
        .background_transports
        .lock()
        .ok()
        .and_then(|mut transports| match &dying {
            Some(transport) => match transports.get(connection_id) {
                Some(own) if Arc::ptr_eq(own, transport) => transports.remove(connection_id),
                _ => None,
            },
            None => transports.remove(connection_id),
        });
    if let Some(transport) = transport {
        let _ = transport.disconnect(Disconnect::ByApplication, "", "en").await;
    }
}
