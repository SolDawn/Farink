mod panels;
mod ssh;
mod store;
mod transfer;
mod advanced;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as SyncMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(target_env = "ohos")]
use napi_derive_ohos::napi;
use farink_core::models::{Connection, LocalRoot, OpenSessionResponse, ProbeResult, SessionInfo, TransferProgress, WorkspaceLink};
use farink_core::transfer_control::TransferJobs;
use russh::Disconnect;
use farink_core::ssh::client::{self, AuthOutcome, Profile};
use farink_core::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

use ssh::Session;
use store::{endpoint, Store};

#[derive(Debug, Serialize)]
struct Failure {
    code: &'static str,
    message: String,
    #[serde(flatten)]
    fields: Value,
}

impl Failure {
    fn new(message: impl Into<String>) -> Self {
        Self {
            code: "ssh",
            message: message.into(),
            fields: Value::Null,
        }
    }
}

impl From<farink_core::error::AppError> for Failure {
    fn from(error: farink_core::error::AppError) -> Self {
        let fields = match &error {
            AppError::HostKeyUnknown { host, port, actual } =>
                json!({ "host": host, "port": port, "actual": actual }),
            AppError::HostKeyChanged { host, port, actual, expected } =>
                json!({ "host": host, "port": port, "actual": actual, "expected": expected }),
            _ => match error.jump_host() {
                Some(hop) => json!({ "detail": error.detail(), "jumpHost": hop }),
                None => json!({ "detail": error.detail() }),
            },
        };
        Self { code: error.code(), message: error.message(), fields }
    }
}

type Result<T> = std::result::Result<T, Failure>;
const SSH_CONNECT_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Deserialize)]
#[serde(
    tag = "command",
    content = "args",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Request {
    ListConnections,
    SaveConnection {
        connection: Box<Connection>,
        original: Option<Box<Connection>>,
    },
    ConnectionCredentialIds {
        connection: Option<Box<Connection>>,
        connection_id: Option<String>,
    },
    TestConnection {
        connection: Box<Connection>,
        secret: Option<String>,
        #[serde(default)]
        jump_secrets: HashMap<String, String>,
    },
    DeleteConnection { original: Box<Connection> },
    ListHiddenConnections,
    RestoreConnection { original: Box<Connection> },
    SetConnectionFavorite {
        id: String,
        favorite: bool,
    },
    CreateTerminalWorkspace {
        connection_id: String,
        expected_connection: Option<Box<Connection>>,
    },
    WorkspaceCredentialCurrent { workspace_id: String, connection_id: String },
    WorkspaceCredentialIds { workspace_id: String },
    CloseTerminalWorkspace {
        workspace_id: String,
    },
    ReadWorkspaceLink {
        workspace_id: String,
        sequence: u64,
    },
    OpenSession {
        workspace_id: String,
        secret: Option<String>,
        #[serde(default)]
        jump_secrets: HashMap<String, String>,
        cols: u32,
        rows: u32,
        initial_directory: Option<String>,
        tmux_name: Option<String>,
    },
    ReadTerminalEvents {
        session_id: String,
        /// Last sequence the page applied, so a lost reply is replayed.
        #[serde(default)]
        acknowledged: Option<u64>,
    },
    WriteStdin {
        session_id: String,
        data: String,
    },
    ResizePty {
        session_id: String,
        cols: u32,
        rows: u32,
    },
    CloseSession {
        session_id: String,
    },
    ListRemoteDir {
        session_id: String,
        path: Option<String>,
        resolve_path: Option<bool>,
    },
    ReadRemoteFile {
        session_id: String,
        path: String,
        max_bytes: Option<u64>,
    },
    ReadRemoteFileSegment {
        session_id: String,
        path: String,
        start_byte: Option<u64>,
        end_byte: Option<u64>,
    },
    ReadLiveRemoteFile {
        session_id: String,
        path: String,
        cursor: Option<farink_core::models::LiveFileCursor>,
    },
    RemoteChecksum { session_id: String, path: String },
    RemoteProperties {
        session_id: String,
        path: String,
    },
    ReadRemoteMode {
        session_id: String,
        path: String,
    },
    SearchRemote {
        session_id: String,
        root: String,
        query: String,
        #[serde(default)]
        filter: farink_core::models::DirectoryFilter,
    },
    CreateRemoteDir {
        session_id: String,
        path: String,
    },
    RenameRemote {
        session_id: String,
        path: String,
        new_path: String,
    },
    DeleteRemote {
        session_id: String,
        path: String,
    },
    ChmodRemote {
        session_id: String,
        path: String,
        mode: u32,
    },
    CreateRemoteText { session_id: String, path: String, content: String },
    WriteRemoteFile {
        session_id: String,
        path: String,
        content: String,
        expected_content: String,
    },
    StartMonitor {
        session_id: String,
        generation: u64,
        metrics: Vec<String>,
        background: bool,
        interval_seconds: Option<u64>,
    },
    ReadMonitor {
        session_id: String,
        generation: u64,
        sequence: u64,
    },
    StopMonitor {
        session_id: String,
        generation: u64,
    },
    ListGpuProcesses {
        session_id: String,
    },
    HostOperation {
        session_id: String,
        action: String,
        target: String,
        query: String,
    },
    ListNpuProcesses {
        session_id: String,
    },
    TrustHostKey {
        host: String,
        port: u16,
        fingerprint: String,
    },
    Shutdown,
}

struct Workspace {
    route: farink_core::ssh::jump::WorkspaceRoute,
    transport: Mutex<Option<Arc<panels::Transport>>>,
    link: watch::Sender<LinkUpdate>,
    closed: watch::Sender<bool>,
}

#[derive(Clone, Default, Serialize)]
struct LinkUpdate {
    sequence: u64,
    link: Option<WorkspaceLink>,
}

type WorkspaceTransports = Arc<SyncMutex<HashMap<String, Arc<panels::Transport>>>>;

#[cfg_attr(target_env = "ohos", napi)]
pub struct TerminalService {
    store: Arc<Store>,
    workspaces: SyncMutex<HashMap<String, Arc<Workspace>>>,
    transports: WorkspaceTransports,
    sessions: Arc<SyncMutex<HashMap<String, Arc<Session>>>>,
    pending_host_keys: SyncMutex<HashMap<String, String>>,
    transfers: TransferJobs,
    local_files: PathBuf,
    public_roots: SyncMutex<Vec<LocalRoot>>,
    transfer_progress: Arc<SyncMutex<HashMap<u64, TransferProgress>>>,
    home: PathBuf,
    tunnels: Arc<Mutex<advanced::Tunnels>>,
    key_operations: Mutex<()>,
    credentials: SyncMutex<HashMap<String, String>>,
    shutdown: watch::Sender<bool>,
}

#[cfg_attr(target_env = "ohos", napi)]
impl TerminalService {
    #[cfg_attr(target_env = "ohos", napi(constructor))]
    pub fn new(files_dir: String) -> Self {
        let files_dir = PathBuf::from(files_dir);
        Self {
            store: Arc::new(Store::new(files_dir.clone())),
            workspaces: SyncMutex::default(),
            transports: Arc::default(),
            sessions: Arc::default(),
            pending_host_keys: SyncMutex::default(),
            transfers: TransferJobs::default(),
            local_files: files_dir.join("files"),
            public_roots: SyncMutex::default(),
            transfer_progress: Arc::default(),
            home: files_dir,
            tunnels: Arc::default(),
            key_operations: Mutex::default(),
            credentials: SyncMutex::default(),
            shutdown: watch::channel(false).0,
        }
    }

    #[cfg_attr(target_env = "ohos", napi)]
    pub fn set_local_roots(&self, roots: String) {
        if let Ok(roots) = serde_json::from_str(&roots) {
            *self.public_roots.lock().unwrap() = roots;
        }
    }

    #[cfg_attr(target_env = "ohos", napi)]
    pub fn set_credential(&self, id: String, secret: Option<String>) {
        let mut credentials = self.credentials.lock().unwrap();
        match secret {
            Some(secret) => { credentials.insert(id, secret); }
            None => { credentials.remove(&id); }
        }
    }

    #[cfg_attr(target_env = "ohos", napi)]
    pub async fn request(&self, request: String) -> String {
        let result = match serde_json::from_str::<Request>(&request) {
            Ok(request) => self.dispatch(request).await,
            Err(_) => match serde_json::from_str::<transfer::Request>(&request) {
                Ok(request) if !*self.shutdown.borrow() => Box::pin(self.transfer(request)).await,
                _ => match serde_json::from_str::<advanced::Request>(&request) {
                    Ok(request) if !*self.shutdown.borrow() => self.advanced(request).await,
                    _ => Err(Failure::new("无法识别鸿蒙终端请求")),
                },
            },
        };
        match result {
            Ok(value) => json!({ "ok": true, "value": value }),
            Err(error) => json!({ "ok": false, "error": error }),
        }
        .to_string()
    }
}

impl TerminalService {
    async fn dispatch(&self, request: Request) -> Result<Value> {
        if *self.shutdown.borrow() && !matches!(request, Request::Shutdown) {
            return Err(Failure::new("工作区已关闭"));
        }
        match request {
            Request::ListConnections => Ok(json!(self.store.connections().await?)),
            Request::SaveConnection { connection, original } => {
                let connection = self.store.save(*connection, original.as_deref()).await?;
                self.prune_tunnels(&connection).await;
                Ok(json!(connection))
            }
            Request::ConnectionCredentialIds { connection, connection_id } => {
                let registry = self.store.registry().await?;
                let target = connection.as_deref().or_else(|| {
                    registry.iter().find(|saved| Some(&saved.id) == connection_id.as_ref())
                }).ok_or_else(|| Failure::new("该连接已不存在"))?;
                let mut ids = Vec::new();
                // Leave invalid routes to the original operation, which reports structured errors.
                if let Ok(hops) = farink_core::ssh::jump::chain(target, &registry) {
                    ids.extend(hops.into_iter().filter(|hop| !hop.inline).map(|hop| hop.connection.id));
                }
                if registry.iter().any(|saved| saved.id == target.id && saved.host == target.host
                    && saved.username == target.username && saved.port == target.port) {
                    ids.push(target.id.clone());
                }
                Ok(json!(ids))
            }
            Request::TestConnection { connection, secret, jump_secrets } => {
                let connection = store::normalize_connection(*connection)?;
                let mut shutdown = self.shutdown.subscribe();
                tokio::select! {
                    biased;
                    _ = shutdown.wait_for(|closed| *closed) => Err(Failure::new("工作区已关闭")),
                    result = tokio::time::timeout(SSH_CONNECT_TIMEOUT, self.test_connection(&connection, secret, &jump_secrets)) => {
                        Ok(json!(result.map_err(|_| Failure::new("SSH 连接超时"))??))
                    }
                }
            }
            Request::DeleteConnection { original } => {
                let outcome = self.store.delete(&original).await?;
                self.stop_connection_tunnels(&original.id).await;
                Ok(json!(outcome))
            }
            Request::ListHiddenConnections => Ok(json!(self.store.hidden().await?)),
            Request::RestoreConnection { original } => {
                self.store.restore(&original).await?;
                Ok(Value::Null)
            }
            Request::SetConnectionFavorite { id, favorite } => {
                self.store.set_favorite(&id, favorite).await?;
                Ok(Value::Null)
            }
            Request::CreateTerminalWorkspace { connection_id, expected_connection } => {
                let registry = self.store.registry().await?;
                let route = farink_core::ssh::jump::WorkspaceRoute::resolve(&connection_id, &registry, expected_connection.as_deref())?;
                let id = Uuid::new_v4().to_string();
                let mut workspaces = self.workspaces.lock().unwrap();
                if *self.shutdown.borrow() {
                    return Err(Failure::new("工作区已关闭"));
                }
                workspaces.insert(
                    id.clone(),
                    Arc::new(Workspace {
                        route,
                        transport: Mutex::default(),
                        link: watch::channel(LinkUpdate::default()).0,
                        closed: watch::channel(false).0,
                    }),
                );
                Ok(json!(id))
            }
            Request::WorkspaceCredentialIds { workspace_id } => {
                let workspace = self.workspace(&workspace_id)?;
                let ids: Vec<_> = std::iter::once(&workspace.route.connection.id)
                    .chain(workspace.route.hops.iter().map(|h| &h.connection.id)).collect();
                Ok(json!(ids))
            }
            Request::WorkspaceCredentialCurrent { workspace_id, connection_id } => {
                let workspace = self.workspace(&workspace_id)?;
                Ok(json!(workspace.route.credential_current(&connection_id, &self.store.registry().await?)))
            }
            Request::CloseTerminalWorkspace { workspace_id } => {
                self.close_workspace(&workspace_id).await;
                Ok(Value::Null)
            }
            Request::ReadWorkspaceLink { workspace_id, sequence } => {
                let Ok(workspace) = self.workspace(&workspace_id) else {
                    return Ok(Value::Null);
                };
                let mut link = workspace.link.subscribe();
                let mut closed = workspace.closed.subscribe();
                let open = tokio::select! {
                    biased;
                    _ = closed.wait_for(|closed| *closed) => false,
                    _ = tokio::time::timeout(Duration::from_secs(20), link.wait_for(|link| link.sequence > sequence)) => true,
                };
                if !open {
                    return Ok(Value::Null);
                }
                let update = json!(&*link.borrow());
                Ok(update)
            }
            Request::OpenSession {
                workspace_id,
                secret,
                jump_secrets,
                cols,
                rows,
                initial_directory,
                tmux_name,
            } => {
                let workspace = self
                    .workspace(&workspace_id)?;
                let mut closed = workspace.closed.subscribe();
                tokio::select! {
                    biased;
                    _ = closed.wait_for(|closed| *closed) => Err(Failure::new("工作区已关闭")),
                    result = tokio::time::timeout(SSH_CONNECT_TIMEOUT,
                        self.open_session(&workspace_id, workspace, secret, &jump_secrets, cols, rows,
                            initial_directory.as_deref(), tmux_name.as_deref())) => {
                        Ok(json!(result.map_err(|_| Failure::new("SSH 连接超时"))??))
                    }
                }
            }
            Request::ReadTerminalEvents { session_id, acknowledged } => {
                let session = self.session(&session_id)?;
                let (events, finished_now) = session.read_events(acknowledged).await;
                if finished_now {
                    session.cancel();
                    let sessions = Arc::downgrade(&self.sessions);
                    // The page releases the session after delivering its final batch.
                    // Keep an expiry for readers that never return.
                    tokio::spawn(async move {
                        session.close().await;
                        drop(session);
                        tokio::time::sleep(Duration::from_secs(5 * 60)).await;
                        if let Some(sessions) = sessions.upgrade() {
                            sessions.lock().unwrap().remove(&session_id);
                        }
                    });
                }
                Ok(json!({
                    "events": events
                        .into_iter()
                        .map(|(sequence, event)| json!({ "sequence": sequence, "event": event }))
                        .collect::<Vec<_>>(),
                }))
            }
            Request::WriteStdin { session_id, data } => {
                self.session(&session_id)?.write(data).await?;
                Ok(Value::Null)
            }
            Request::ResizePty {
                session_id,
                cols,
                rows,
            } => {
                self.session(&session_id)?.resize(cols, rows).await?;
                Ok(Value::Null)
            }
            Request::CloseSession { session_id } => {
                let session = self.sessions.lock().unwrap().remove(&session_id);
                if let Some(session) = session {
                    session.close().await;
                }
                Ok(Value::Null)
            }
            Request::ListRemoteDir {
                session_id,
                path,
                resolve_path,
            } => {
                self.files(
                    &session_id,
                    panels::FileOp::List(path, resolve_path.unwrap_or_default()),
                )
                .await
            }
            Request::ReadRemoteFile {
                session_id,
                path,
                max_bytes,
            } => {
                self.files(&session_id, panels::FileOp::Preview(path, max_bytes))
                    .await
            }
            Request::ReadRemoteFileSegment { session_id, path, start_byte, end_byte } => {
                self.files(&session_id, panels::FileOp::Segment(path, start_byte, end_byte)).await
            }
            Request::ReadLiveRemoteFile { session_id, path, cursor } => {
                self.files(&session_id, panels::FileOp::LivePreview(path, cursor)).await
            }
            Request::RemoteChecksum { session_id, path } => {
                self.files(&session_id, panels::FileOp::Checksum(path)).await
            }
            Request::RemoteProperties { session_id, path } => {
                self.files(&session_id, panels::FileOp::Properties(path))
                    .await
            }
            Request::ReadRemoteMode { session_id, path } => {
                self.files(&session_id, panels::FileOp::ReadMode(path)).await
            }
            Request::SearchRemote {
                session_id,
                root,
                query,
                filter,
            } => {
                self.files(&session_id, panels::FileOp::Search(root, query, filter))
                    .await
            }
            Request::CreateRemoteDir { session_id, path } => {
                self.files(&session_id, panels::FileOp::CreateDir(path))
                    .await
            }
            Request::RenameRemote {
                session_id,
                path,
                new_path,
            } => {
                self.files(&session_id, panels::FileOp::Rename(path, new_path))
                    .await
            }
            Request::DeleteRemote { session_id, path } => {
                self.files(&session_id, panels::FileOp::Delete(path)).await
            }
            Request::ChmodRemote {
                session_id,
                path,
                mode,
            } => {
                self.files(&session_id, panels::FileOp::Chmod(path, mode))
                    .await
            }
            Request::CreateRemoteText { session_id, path, content } => {
                self.files(&session_id, panels::FileOp::CreateText(path, content)).await
            }
            Request::WriteRemoteFile {
                session_id,
                path,
                content,
                expected_content,
            } => {
                self.files(
                    &session_id,
                    panels::FileOp::Write(path, content, expected_content),
                )
                .await
            }
            Request::StartMonitor {
                session_id,
                generation,
                metrics,
                background,
                interval_seconds,
            } => {
                let transport = self.transport(&session_id)?;
                let mut monitor = transport.monitor.lock().unwrap();
                if !transport.is_live() {
                    // Reporting success would leave the page waiting for samples
                    // that can never arrive.
                    return Err(Failure::new("SSH 连接已断开，无法启动监控"));
                }
                monitor.start(transport.clone(), generation, metrics, background, interval_seconds);
                Ok(Value::Null)
            }
            Request::ReadMonitor {
                session_id,
                generation,
                sequence,
            } => {
                let subscription = self.transport(&session_id).ok().and_then(|transport| {
                    transport.monitor.lock().unwrap().subscribe(generation)
                });
                Ok(json!(panels::read_sample(subscription, sequence).await))
            }
            Request::StopMonitor {
                session_id,
                generation,
            } => {
                if let Ok(transport) = self.transport(&session_id) {
                    transport.monitor.lock().unwrap().stop(generation);
                }
                Ok(Value::Null)
            }
            Request::ListGpuProcesses { session_id } => {
                let transport = self.transport(&session_id)?;
                let processes = farink_core::monitor::list_gpu_processes(&transport.handle)
                    .await
                    .map_err(Failure::new)?;
                Ok(json!(processes))
            }
            Request::HostOperation { session_id, action, target, query } => {
                let transport = self.transport(&session_id)?;
                let result = farink_core::operations::run(&transport.handle, &action, &target, &query)
                    .await.map_err(Failure::new)?;
                Ok(Value::String(result))
            }
            Request::ListNpuProcesses { session_id } => {
                let transport = self.transport(&session_id)?;
                let processes = farink_core::monitor::list_npu_processes(&transport.handle)
                    .await
                    .map_err(Failure::new)?;
                Ok(json!(processes))
            }
            Request::TrustHostKey {
                host,
                port,
                fingerprint,
            } => {
                let key = endpoint(&host, port);
                if self.pending_host_keys.lock().unwrap().get(&key) != Some(&fingerprint) {
                    return Err(Failure::new("请重新连接并核对服务器指纹"));
                }
                self.store.trust(key.clone(), fingerprint.clone()).await?;
                let mut pending = self.pending_host_keys.lock().unwrap();
                if pending.get(&key) == Some(&fingerprint) {
                    pending.remove(&key);
                }
                Ok(Value::Null)
            }
            Request::Shutdown => {
                self.shutdown.send_replace(true);
                for job in self.transfers.lock().unwrap().values() {
                    job.send_replace(farink_core::transfer_control::TransferState::Interrupted);
                }
                // The host tears the process down right after this reply, so a
                // server that never answers must not keep the window open.
                let closed = tokio::time::timeout(Duration::from_secs(3), async {
                    self.stop_all_tunnels().await;
                    let ids: Vec<_> = self.workspaces.lock().unwrap().keys().cloned().collect();
                    for id in ids {
                        self.close_workspace(&id).await;
                    }
                })
                .await;
                if closed.is_err() {
                    eprintln!("Farink：退出时清理连接超时，剩余连接随进程退出关闭");
                }
                Ok(Value::Null)
            }
        }
    }

    async fn authenticate(
        &self,
        connection: &Connection,
        secret: Option<&str>,
        jump_secrets: &HashMap<String, String>,
    ) -> Result<AuthOutcome> {
        let registry = self.store.registry().await?;
        let stored = if secret.is_none() && registry.iter().any(|saved| saved.id == connection.id &&
            saved.username == connection.username && saved.host == connection.host && saved.port == connection.port) {
            self.secret(&connection.id).await
        } else { None };
        let result = client::connect_and_auth(self, connection, secret.or(stored.as_deref()), jump_secrets, &registry).await;
        self.record_host_key(result)
    }

    fn record_host_key(&self, result: std::result::Result<AuthOutcome, AppError>) -> Result<AuthOutcome> {
        if let Err(AppError::HostKeyUnknown { host, port, actual } | AppError::HostKeyChanged { host, port, actual, .. }) = &result {
            self.pending_host_keys.lock().unwrap().insert(endpoint(host, *port), actual.clone());
        }
        Ok(result?)
    }

    async fn test_connection(
        &self, connection: &Connection, secret: Option<String>, jump_secrets: &HashMap<String, String>,
    ) -> Result<ProbeResult> {
        let started = Instant::now();
        let mut probe = ProbeResult { ok: false, secret_kind: None, latency: None, hops: None, error: None, error_detail: None };
        match self.authenticate(connection, secret.as_deref(), jump_secrets).await {
            Ok(AuthOutcome::Connected { transport }) => {
                probe.ok = true;
                probe.latency = Some(started.elapsed().as_millis() as u64);
                probe.hops = Some(transport.hop_count() as u32);
                let _ = transport.disconnect(Disconnect::ByApplication, "", "en").await;
            }
            Ok(AuthOutcome::SecretRequired { kind, target }) => {
                probe.secret_kind = Some(kind.into());
                probe.error = Some(match target {
                    Some(id) => format!("跳板机需要先保存凭据：{id}"),
                    None if kind == "password" => "请输入密码后再测试连接".into(),
                    None => "请输入私钥口令后再测试连接".into(),
                });
            }
            Err(error) if error.code == "auth" => { probe.error = Some(error.message); }
            Err(error) => return Err(error),
        }
        Ok(probe)
    }

    async fn open_session(
        &self,
        workspace_id: &str,
        workspace: Arc<Workspace>,
        secret: Option<String>,
        jump_secrets: &HashMap<String, String>,
        cols: u32,
        rows: u32,
        initial_directory: Option<&str>,
        tmux_name: Option<&str>,
    ) -> Result<OpenSessionResponse> {
        let mut current = workspace.transport.lock().await;
        let connection = &workspace.route.connection;
        if let Some(dropped) = current.as_ref().filter(|transport| transport.handle.is_closed()) {
            self.tunnels.lock().await.stop_transport(&dropped.handle, &connection.id, true).await;
            Self::remove_transport(&self.transports, &workspace, dropped);
            *current = None;
        }
        let opening = current.is_none();
        if opening {
            match self.record_host_key(workspace.route.authenticate(self, secret.as_deref(), jump_secrets).await) {
                Ok(AuthOutcome::Connected { transport }) => {
                    let transport = Arc::new(panels::Transport::new(
                        Uuid::new_v4().to_string(), connection.id.clone(), Arc::new(transport),
                        workspace.closed.subscribe(),
                    ));
                    self.transports.lock().unwrap().insert(transport.id.clone(), transport.clone());
                    *current = Some(transport.clone());
                    workspace.publish_link(Some(WorkspaceLink { id: transport.id.clone(), latency_ms: None }));
                    self.watch_transport(workspace.clone(), transport);
                }
                Ok(AuthOutcome::SecretRequired { kind, target }) => {
                    return Ok(workspace.route.credential_request(kind, target));
                }
                Err(error) => return Err(error),
            }
        }

        let transport = current.as_ref().unwrap().clone();
        let (reader, writer) = ssh::open_shell(&transport.handle, cols, rows, initial_directory, tmux_name).await?;
        let id = Uuid::new_v4().to_string();
        let session = Session::new(workspace_id.to_string(), reader, writer);
        self.sessions.lock().unwrap().insert(id.clone(), session);
        drop(current);
        if opening {
            self.restore_tunnels(transport.clone(), workspace.clone());
        }
        Ok(OpenSessionResponse::Ok {
            session: SessionInfo {
                id,
                transport_id: transport.id.clone(),
                connection_id: connection.id.clone(),
                title: connection.name.clone(),
                started_at: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs(),
            },
        })
    }

    fn session(&self, id: &str) -> Result<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| Failure::new("终端会话已结束"))
    }

    fn workspace(&self, id: &str) -> Result<Arc<Workspace>> {
        self.workspaces
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| Failure::new("SSH 工作区已关闭"))
    }

    fn transport(&self, id: &str) -> Result<Arc<panels::Transport>> {
        self.transports.lock().unwrap().get(id)
            .filter(|transport| transport.is_live())
            .cloned()
            .ok_or_else(|| AppError::SessionNotFound.into())
    }

    async fn files(&self, id: &str, operation: panels::FileOp) -> Result<Value> {
        let transport = self.transport(id)?;
        let mut closed = transport.workspace_closed.clone();
        tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => Err(Failure::new("SSH 工作区已关闭")),
            result = transport.files(operation) => result,
        }
    }

    fn watch_transport(&self, workspace: Arc<Workspace>, transport: Arc<panels::Transport>) {
        let transports = self.transports.clone();
        let tunnels = self.tunnels.clone();
        let shutdown = self.shutdown.subscribe();
        tokio::spawn(async move {
            let mut closed = workspace.closed.subscribe();
            tokio::select! {
                biased;
                _ = closed.wait_for(|closed| *closed) => return,
                _ = transport.handle.closed() => {},
                _ = workspace.sample_latency(&transport) => {},
            }
            let mut current = workspace.transport.lock().await;
            if current.as_ref().is_some_and(|active| Arc::ptr_eq(active, &transport)) {
                let mut tunnels = tunnels.lock().await;
                let resume = !*closed.borrow() && !*shutdown.borrow();
                tunnels.stop_transport(&transport.handle, &transport.connection_id, resume).await;
                Self::remove_transport(&transports, &workspace, &transport);
                *current = None;
            }
        });
    }

    fn remove_transport(transports: &WorkspaceTransports, workspace: &Workspace, transport: &panels::Transport) {
        transports.lock().unwrap().remove(&transport.id);
        transport.monitor.lock().unwrap().clear();
        workspace.publish_link(None);
    }

    async fn close_workspace(&self, id: &str) {
        let workspace = self.workspaces.lock().unwrap().remove(id);
        let Some(workspace) = workspace else {
            return;
        };
        workspace.closed.send_replace(true);
        let transport = workspace.transport.lock().await.take();
        self.sessions.lock().unwrap().retain(|_, session| {
            if session.workspace_id != id {
                return true;
            }
            session.cancel();
            false
        });
        let mut tunnels = self.tunnels.lock().await;
        tunnels.clear_resume(&workspace.route.connection.id);
        if let Some(transport) = transport {
            tunnels.stop_transport(&transport.handle, &transport.connection_id, false).await;
            drop(tunnels);
            Self::remove_transport(&self.transports, &workspace, &transport);
            let _ = tokio::time::timeout(Duration::from_secs(2), async {
                transport
                    .handle
                    .disconnect(Disconnect::ByApplication, "Farink disconnected", "")
                    .await
            })
            .await;
        }
    }
}

impl Workspace {
    async fn live_transport(&self) -> Result<Arc<panels::Transport>> {
        self.transport
            .lock()
            .await
            .as_ref()
            .filter(|transport| !transport.handle.is_closed() && !*self.closed.borrow())
            .cloned()
            .ok_or_else(|| Failure::new("SSH 连接已断开"))
    }

    fn publish_link(&self, link: Option<WorkspaceLink>) {
        self.link.send_modify(|update| {
            update.sequence += 1;
            update.link = link;
        });
    }

    async fn sample_latency(&self, transport: &Arc<panels::Transport>) {
        let mut had_latency = false;
        loop {
            let latency_ms = transport.latency().await;
            if latency_ms.is_some() || had_latency {
                // Keep publication ordered with transport replacement.
                let current = self.transport.lock().await;
                if !transport.is_live() || !current.as_ref().is_some_and(|active| Arc::ptr_eq(active, transport)) {
                    return;
                }
                self.publish_link(Some(WorkspaceLink { id: transport.id.clone(), latency_ms }));
                had_latency = latency_ms.is_some();
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    }
}


impl Profile for TerminalService {
    fn home(&self) -> Option<PathBuf> { Some(self.home.clone()) }

    fn require_host_confirmation(&self) -> bool { true }

    async fn known_host(&self, host: &str, port: u16) -> AppResult<Option<String>> {
        self.store.fingerprint(&endpoint(host, port)).await.map_err(|error| AppError::local_only(error.message))
    }

    async fn trust_host(&self, host: &str, port: u16, fingerprint: &str) -> AppResult<()> {
        self.store.trust(endpoint(host, port), fingerprint.into()).await.map_err(|error| AppError::local_only(error.message))
    }

    async fn secret(&self, id: &str) -> Option<String> {
        self.credentials.lock().unwrap().get(id).cloned()
    }
}
