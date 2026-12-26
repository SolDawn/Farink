use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Weak};
use std::time::Duration;

use farink_core::key_authorization::{self, KeyAction, KeyTarget};
use farink_core::models::{Connection, JumpHop, JumpPlan, KeyKind, Tunnel, TunnelStatus};
use farink_core::ssh::{
    client::{self, AuthOutcome, Transport},
    jump, keys, tunnel,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::{Failure, Result, TerminalService, SSH_CONNECT_TIMEOUT};

#[derive(Default)]
pub(crate) struct Tunnels {
    forwards: HashMap<(String, String), Arc<tunnel::Running>>,
    transports: HashMap<String, Arc<Transport>>,
    resume: HashMap<String, HashSet<String>>,
    starting: HashMap<String, Weak<()>>,
}

#[derive(Deserialize)]
#[serde(
    tag = "command",
    content = "args",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Request {
    ListTunnels {
        connection_id: String,
        workspace_id: Option<String>,
    },
    StartTunnel {
        workspace_id: Option<String>,
        connection_id: String,
        tunnel_id: String,
    },
    StopTunnel {
        connection_id: String,
        tunnel_id: String,
        workspace_id: Option<String>,
    },
    AgentStatus {
        connection_id: String,
        workspace_id: Option<String>,
    },
    ProbeJumpChain {
        connection: Box<Connection>,
    },
    ListKeyPairs,
    GenerateKeyPair {
        kind: KeyKind,
        name: String,
        comment: String,
        passphrase: Option<String>,
    },
    DeleteKeyPair {
        name: String,
    },
    ImportPrivateKey {
        name: String,
        content: String,
    },
    ManagePublicKey {
        connection_id: String,
        target: KeyTarget,
        public_key: String,
        fingerprint: String,
        action: KeyAction,
    },
    ExportConfig {
        preferences: Value,
    },
    ImportConfig {
        json: String,
    },
    PreviewSshMigration,
    MigrateSshConnections { choices: BTreeMap<String, String> },
    RefreshSystem {
        session_id: String,
    },
}

impl TerminalService {
    fn tunnel_workspace(&self, connection_id: &str, id: &str) -> Result<Arc<crate::Workspace>> {
        let workspace = self.workspace(id)?;
        if workspace.route.connection.id != connection_id {
            return Err(Failure::new("工作区连接不匹配"));
        }
        Ok(workspace)
    }

    async fn scoped_carrier(&self, connection_id: &str, id: Option<&str>) -> Result<Option<Arc<Transport>>> {
        let Some(id) = id else { return Ok(None) };
        Ok(Some(self.tunnel_workspace(connection_id, id)?.live_transport().await?.handle.clone()))
    }

    async fn active_transport(&self, connection_id: &str) -> Option<Arc<Transport>> {
        let workspaces: Vec<_> = self
            .workspaces
            .lock()
            .unwrap()
            .values()
            .filter(|workspace| workspace.route.connection.id == connection_id)
            .cloned()
            .collect();
        for workspace in workspaces {
            if let Ok(transport) = workspace.live_transport().await {
                return Some(transport.handle.clone());
            }
        }
        None
    }

    async fn connect_background(&self, connection: &Connection) -> Result<Arc<Transport>> {
        let outcome = tokio::time::timeout(
            SSH_CONNECT_TIMEOUT,
            self.authenticate(connection, None, &HashMap::new()),
        )
        .await
        .map_err(|_| Failure::new("SSH 连接超时"))??;
        match outcome {
            AuthOutcome::Connected { transport } => Ok(Arc::new(transport)),
            AuthOutcome::SecretRequired { .. } => {
                Err(Failure::new("请先保存登录凭据或打开终端会话"))
            }
        }
    }

    /// Starts a forward without holding the tunnel lock across the network, so
    /// one slow server cannot freeze every other tunnel operation.
    async fn start_forward(
        tunnels: &Mutex<Tunnels>,
        connection_id: &str,
        definition: &Tunnel,
        transport: Arc<Transport>,
        scoped: bool,
    ) -> Result<TunnelStatus> {
        let key = (connection_id.to_string(), definition.id.clone());
        let stale = {
            let mut state = tunnels.lock().await;
            match state.forwards.get(&key).filter(|running| running.is_running()) {
                Some(running) => return existing_forward(running, &transport, scoped, definition),
                None => state.forwards.remove(&key),
            }
        };
        if let Some(stale) = stale {
            stop(&stale).await;
        }
        let outcome = tokio::time::timeout(
            Duration::from_secs(8),
            tunnel::start(transport.clone(), connection_id, definition),
        )
        .await
        .unwrap_or_else(|_| {
            Err(farink_core::error::AppError::ssh_only(
                "等待 SSH 转发响应超时",
            ))
        });

        let mut state = tunnels.lock().await;
        match outcome {
            Ok(running) => {
                // Another path may have bound the same forward while this one
                // dialled; keep the listener that is live.
                if let Some(winner) = state.forwards.get(&key).filter(|other| other.is_running()).cloned() {
                    drop(state);
                    stop(&running).await;
                    return existing_forward(&winner, &transport, scoped, definition);
                }
                let status = running.status();
                state.forwards.insert(key, running);
                Ok(status)
            }
            Err(error) => {
                if !state.forwards.get(&key).is_some_and(|other| other.is_running()) {
                    state.forwards.insert(key, tunnel::failed(connection_id, definition, &transport, &error));
                }
                Err(error.into())
            }
        }
    }

    /// Dials a background transport outside the tunnel lock, keeping whichever
    /// transport won a concurrent race.
    async fn background_transport(
        &self,
        connection_id: &str,
        connection: &Connection,
    ) -> Result<Arc<Transport>> {
        {
            let mut state = self.tunnels.lock().await;
            if *self.shutdown.borrow() {
                return Err(Failure::new("Farink 正在退出"));
            }
            if let Some(transport) = state.background(connection_id) {
                return Ok(transport);
            }
            state.retire_closed_background(connection_id).await;
        }
        let transport = self.connect_background(connection).await?;
        let mut state = self.tunnels.lock().await;
        if *self.shutdown.borrow() {
            drop(state);
            disconnect(&transport).await;
            return Err(Failure::new("Farink 正在退出"));
        }
        if let Some(existing) = state.background(connection_id) {
            drop(state);
            disconnect(&transport).await;
            return Ok(existing);
        }
        state.transports.insert(connection_id.to_string(), transport.clone());
        drop(state);
        self.watch_background(connection_id.to_string(), transport.clone());
        Ok(transport)
    }

    pub(crate) fn restore_tunnels(&self, transport: Arc<crate::panels::Transport>, workspace: Arc<crate::Workspace>) {
        let tunnels = self.tunnels.clone();
        let store = self.store.clone();
        let shutdown = self.shutdown.subscribe();
        tokio::spawn(async move {
            let connection = workspace.route.tunnel_connection(&store.registry().await.unwrap_or_default());
            {
                let mut state = tunnels.lock().await;
                if *shutdown.borrow() || !transport.is_live() {
                    return;
                }
                state.retire_closed_background(&connection.id).await;
            }
            for definition in &connection.tunnels {
                if *shutdown.borrow() || !transport.is_live() {
                    return;
                }
                let wanted = {
                    let state = tunnels.lock().await;
                    definition.auto_start
                        || state.resume.get(&connection.id).is_some_and(|ids| ids.contains(&definition.id))
                };
                if !wanted {
                    continue;
                }
                let _ = Self::start_forward(
                    &tunnels,
                    &connection.id,
                    definition,
                    transport.handle.clone(),
                    false,
                )
                .await;
                if transport.is_live() {
                    tunnels.lock().await.clear_tunnel_resume(&connection.id, &definition.id);
                }
            }
        });
    }

    fn watch_background(&self, connection_id: String, transport: Arc<Transport>) {
        let tunnels = self.tunnels.clone();
        let shutdown = self.shutdown.subscribe();
        tokio::spawn(async move {
            transport.closed().await;
            let mut state = tunnels.lock().await;
            if state.transports.get(&connection_id).is_some_and(|active| Arc::ptr_eq(active, &transport)) {
                state.transports.remove(&connection_id);
                let resume = !*shutdown.borrow();
                state.stop_transport(&transport, &connection_id, resume).await;
            }
        });
    }

    pub(crate) async fn prune_tunnels(&self, connection: &Connection) {
        let Ok(registry) = self.store.registry().await else { return };
        for ws in self.workspaces.lock().unwrap().values().filter(|ws| ws.route.connection.id == connection.id) {
            if !ws.route.credential_current(&connection.id, &registry) { return; }
            ws.route.tunnel_connection(&registry);
        }
        let mut state = self.tunnels.lock().await;
        if let Some(pending) = state.resume.get_mut(&connection.id) {
            pending.retain(|id| connection.tunnels.iter().any(|definition| &definition.id == id));
        }
        let removed: Vec<_> = state
            .forwards
            .keys()
            .filter(|(id, tunnel)| {
                id == &connection.id
                    && !connection
                        .tunnels
                        .iter()
                        .any(|definition| &definition.id == tunnel)
            })
            .cloned()
            .collect();
        for key in removed {
            if let Some(running) = state.forwards.remove(&key) {
                stop(&running).await;
            }
        }
        state.release_background(&connection.id).await;
    }

    pub(crate) async fn stop_connection_tunnels(&self, connection_id: &str) {
        let mut state = self.tunnels.lock().await;
        state.clear_resume(connection_id);
        let keys: Vec<_> = state
            .forwards
            .keys()
            .filter(|(id, _)| id == connection_id)
            .cloned()
            .collect();
        for key in keys {
            if let Some(running) = state.forwards.remove(&key) {
                stop(&running).await;
            }
        }
        state.release_background(connection_id).await;
    }

    pub(crate) async fn stop_all_tunnels(&self) {
        let mut state = self.tunnels.lock().await;
        state.resume.clear();
        for (_, running) in state.forwards.drain() {
            stop(&running).await;
        }
        for (_, transport) in state.transports.drain() {
            disconnect(&transport).await;
        }
    }

    pub(crate) async fn advanced(&self, request: Request) -> Result<Value> {
        match request {
            Request::ListTunnels { connection_id, workspace_id } => {
                if let Some(handle) = self.scoped_carrier(&connection_id, workspace_id.as_deref()).await? {
                    let state = self.tunnels.lock().await;
                    let statuses: Vec<_> = state.forwards.values()
                        .filter(|entry| entry.connection_id() == connection_id && entry.dies_with(&handle))
                        .map(|entry| entry.status()).collect();
                    return Ok(json!(statuses));
                }
                let connection = self.store.connection(&connection_id).await?;
                let state = self.tunnels.lock().await;
                let statuses: Vec<_> = connection
                    .tunnels
                    .iter()
                    .filter_map(|definition| {
                        state
                            .forwards
                            .get(&(connection_id.clone(), definition.id.clone()))
                            .map(|running| running.status())
                    })
                    .collect();
                Ok(json!(statuses))
            }
            Request::StartTunnel { connection_id, tunnel_id, workspace_id } => {
                let (connection, active) = if let Some(id) = workspace_id.as_deref() {
                    let workspace = self.tunnel_workspace(&connection_id, id)?;
                    let carrier = workspace.live_transport().await?.handle.clone();
                    let registry = self.store.registry().await.unwrap_or_default();
                    (workspace.route.tunnel_connection(&registry), Some(carrier))
                } else {
                    (self.store.connection(&connection_id).await?, self.active_transport(&connection_id).await)
                };
                let definition = connection
                    .tunnels
                    .iter()
                    .find(|item| item.id == tunnel_id)
                    .ok_or_else(|| Failure::new("找不到这条隧道定义，请重新保存连接后再试"))?;
                if *self.shutdown.borrow() {
                    return Err(Failure::new("Farink 正在退出"));
                }
                // Reserve the connection before taking a background transport.
                let starting = self.tunnels.lock().await.reserve_start(&connection_id);
                let result = async {
                    let transport = match active {
                        Some(transport) => transport,
                        None => self.background_transport(&connection_id, &connection).await?,
                    };
                    Self::start_forward(
                        &self.tunnels,
                        &connection_id,
                        definition,
                        transport,
                        workspace_id.is_some(),
                    )
                    .await
                }
                .await;
                let mut state = self.tunnels.lock().await;
                drop(starting);
                state.prune_starts();
                if result.is_err() {
                    state.release_background(&connection_id).await;
                } else {
                    state.clear_tunnel_resume(&connection_id, &tunnel_id);
                }
                Ok(json!(result?))
            }
            Request::StopTunnel {
                connection_id,
                tunnel_id,
                workspace_id,
            } => {
                let scope = self.scoped_carrier(&connection_id, workspace_id.as_deref()).await?;
                let mut state = self.tunnels.lock().await;
                if let Some(handle) = scope {
                    if !state.forwards.get(&(connection_id.clone(), tunnel_id.clone()))
                        .is_some_and(|running| running.dies_with(&handle)) {
                        return Err(Failure::new("当前工作区没有运行这条隧道"));
                    }
                }
                state.clear_tunnel_resume(&connection_id, &tunnel_id);
                let running = state
                    .forwards
                    .remove(&(connection_id.clone(), tunnel_id))
                    .ok_or_else(|| Failure::new("这条隧道没有运行"))?;
                stop(&running).await;
                state.release_background(&connection_id).await;
                Ok(json!(running.status()))
            }
            Request::AgentStatus { connection_id, workspace_id } => {
                if let Some(handle) = self.scoped_carrier(&connection_id, workspace_id.as_deref()).await? {
                    return Ok(json!(handle.agent_status()));
                }
                let active = self.active_transport(&connection_id).await;
                let transport = active.or(self.tunnels.lock().await.background(&connection_id));
                Ok(json!(
                    transport.and_then(|transport| transport.agent_status())
                ))
            }
            Request::ProbeJumpChain { connection } => {
                let registry = self.store.registry().await?;
                let mut plan = JumpPlan {
                    hops: Vec::new(),
                    error: None,
                };
                match jump::chain(&connection, &registry) {
                    Ok(hops) => {
                        for hop in hops {
                            plan.hops.push(JumpHop {
                                name: hop.connection.name.clone(),
                                address: jump::address(&hop.connection),
                                saved: !hop.inline,
                                ready: client::hop_is_ready(self, &hop.connection, hop.inline)
                                    .await,
                            });
                        }
                    }
                    Err(error) => plan.error = Some(error.message()),
                }
                Ok(json!(plan))
            }
            Request::ListKeyPairs => Ok(json!(keys::list(self.home.join(".ssh")).await?)),
            Request::GenerateKeyPair {
                kind,
                name,
                comment,
                passphrase,
            } => Ok(json!(
                keys::generate(self.home.join(".ssh"), kind, name, comment, passphrase).await?
            )),
            Request::DeleteKeyPair { name } => {
                keys::delete(self.home.join(".ssh"), &name).await?;
                Ok(Value::Null)
            }
            Request::ImportPrivateKey { name, content } => {
                let _operation = self.key_operations.lock().await;
                Ok(json!(
                    keys::import(self.home.join(".ssh"), name, content).await?
                ))
            }
            Request::ManagePublicKey {
                connection_id,
                target,
                public_key,
                fingerprint,
                action,
            } => {
                let connection = self.store.connection(&connection_id).await?;
                if connection.host != target.host
                    || connection.port != target.port
                    || connection.username != target.username
                {
                    return Err(Failure::new("目标服务器账号已改变，请重新选择连接"));
                }
                key_authorization::verify_public_key(&public_key, &fingerprint)?;
                let (transport, temporary) = match self.active_transport(&connection_id).await {
                    Some(transport) => (transport, false),
                    None => (self.connect_background(&connection).await?, true),
                };
                let result = {
                    let _operation = self.key_operations.lock().await;
                    if transport.matches_account(&target.host, target.port, &target.username) {
                        tokio::time::timeout(
                            Duration::from_secs(30),
                            key_authorization::change_authorization(&transport, &public_key, action),
                        )
                        .await
                        .map_err(|_| Failure::new("等待服务器响应超时，请稍后重试"))
                        .and_then(|result| result.map_err(Failure::from))
                    } else {
                        Err(Failure::new(
                            "当前 SSH 会话仍连接旧账号，请重新连接后再管理公钥",
                        ))
                    }
                };
                if temporary {
                    disconnect(&transport).await;
                }
                Ok(json!(result?))
            }
            Request::ExportConfig { preferences } => {
                let backup = serde_json::to_string_pretty(&json!({
                    "version": 1, "connections": self.store.connections().await?, "preferences": preferences,
                })).map_err(|_| Failure::new("无法序列化配置备份"))?;
                if backup.len() > 8 * 1024 * 1024 {
                    return Err(Failure::new("备份文件超过 8 MB"));
                }
                Ok(json!(backup))
            }
            Request::ImportConfig { json } => {
                if json.len() > 8 * 1024 * 1024 {
                    return Err(Failure::new("备份文件超过 8 MB"));
                }
                let data: Value = serde_json::from_str(&json)
                    .map_err(|_| Failure::new("备份文件不是有效的 JSON"))?;
                let incoming = if data.is_array() {
                    data
                } else {
                    if data["version"] != 1 || !data["preferences"].is_object() {
                        return Err(Failure::new("不支持此备份版本"));
                    }
                    data["connections"].clone()
                };
                let incoming = serde_json::from_value(incoming)
                    .map_err(|_| Failure::new("备份连接格式无效"))?;
                Ok(json!(self.store.import(incoming).await?))
            }
            Request::PreviewSshMigration => Ok(json!(self.store.preview_migration().await?)),
            Request::MigrateSshConnections { choices } => Ok(json!(self.store.migrate(choices).await?)),
            Request::RefreshSystem { session_id } => {
                let transport = self.transport(&session_id)?;
                let info = farink_core::system_info::probe(&transport.handle).await?;
                Ok(json!(
                    self.store
                        .set_system(&transport.connection_id, &transport.handle, info)
                        .await?
                ))
            }
        }
    }
}

impl Tunnels {
    fn reserve_start(&mut self, connection_id: &str) -> Arc<()> {
        self.prune_starts();
        let slot = self.starting.entry(connection_id.to_string()).or_default();
        if let Some(reservation) = slot.upgrade() {
            return reservation;
        }
        let reservation = Arc::new(());
        *slot = Arc::downgrade(&reservation);
        reservation
    }

    fn prune_starts(&mut self) {
        self.starting.retain(|_, slot| slot.strong_count() > 0);
    }

    async fn retire_closed_background(&mut self, connection_id: &str) {
        if let Some(transport) = self.transports.get(connection_id).filter(|transport| transport.is_closed()).cloned() {
            self.transports.remove(connection_id);
            self.stop_transport(&transport, connection_id, true).await;
        }
    }

    pub(crate) async fn stop_transport(&mut self, transport: &Arc<Transport>, connection_id: &str, resume: bool) {
        let keys: Vec<_> = self.forwards.iter()
            .filter(|((id, _), running)| id == connection_id && running.dies_with(transport))
            .map(|(key, _)| key.clone())
            .collect();
        for key in keys {
            if let Some(running) = self.forwards.remove(&key) {
                if resume && running.transport_closed() {
                    self.resume.entry(connection_id.to_string()).or_default().insert(key.1);
                }
                stop(&running).await;
            }
        }
    }

    pub(crate) fn clear_resume(&mut self, connection_id: &str) {
        self.resume.remove(connection_id);
    }

    fn clear_tunnel_resume(&mut self, connection_id: &str, tunnel_id: &str) {
        if let Some(ids) = self.resume.get_mut(connection_id) {
            ids.remove(tunnel_id);
            if ids.is_empty() {
                self.resume.remove(connection_id);
            }
        }
    }

    fn background(&self, id: &str) -> Option<Arc<Transport>> {
        self.transports
            .get(id)
            .filter(|transport| !transport.is_closed())
            .cloned()
    }

    async fn release_background(&mut self, id: &str) {
        if self.starting.get(id).is_some_and(|slot| slot.strong_count() > 0) {
            return;
        }
        if !self
            .forwards
            .values()
            .any(|running| running.connection_id() == id && running.is_running())
        {
            if let Some(transport) = self.transports.remove(id) {
                disconnect(&transport).await;
            }
        }
    }
}

async fn stop(running: &tunnel::Running) {
    let _ = tokio::time::timeout(Duration::from_secs(2), running.stop()).await;
}

/// A forward that is already up wins; a workspace-scoped start still refuses one
/// that belongs to a different SSH connection.
fn existing_forward(
    running: &tunnel::Running,
    transport: &Arc<Transport>,
    scoped: bool,
    definition: &Tunnel,
) -> Result<TunnelStatus> {
    if scoped && !running.dies_with(transport) {
        return Err(Failure::new("同名隧道正在其他 SSH 连接中运行"));
    }
    Ok(running.status_for_start(definition)?)
}

async fn disconnect(transport: &Transport) {
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        transport.disconnect(russh::Disconnect::ByApplication, "", "en"),
    )
    .await;
}
