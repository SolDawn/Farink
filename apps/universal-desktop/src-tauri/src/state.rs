use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use russh::client;
use russh::ChannelWriteHalf;
use russh_sftp::client::SftpSession;
use tauri::ipc::Channel;
pub(crate) use farink_core::transfer_control::TransferState;
use farink_core::transfer_control::TransferJobs;

use crate::models::{Connection, WorkspaceLink};
use crate::ssh::tunnel::Running;
use crate::ssh::Transport;

/// An authenticated transport belongs to the workspace, even between shells.
pub struct TerminalWorkspace {
    pub route: farink_core::ssh::jump::WorkspaceRoute,
    pub closed: tokio::sync::watch::Sender<bool>,
    pub transport: tokio::sync::Mutex<Option<Arc<WorkspaceTransport>>>,
    pub on_transport: Channel<Option<WorkspaceLink>>,
}

/// Services shared by every terminal tab on one authenticated connection.
pub struct WorkspaceTransport {
    pub id: String,
    pub connection_id: String,
    pub handle: Arc<Transport>,
    pub monitor_generation: AtomicU64,
    pub sftp: tokio::sync::Mutex<Option<Arc<SftpSession>>>,
}

/// Runtime handle for one live SSH terminal session.
pub struct SessionHandle {
    pub workspace_id: String,
    pub writer: tokio::sync::Mutex<ChannelWriteHalf<client::Msg>>,
    pub close_requested: Arc<tokio::sync::Notify>,
}

/// Shared app state managed by Tauri (`State<AppState>`).
#[derive(Clone, Default)]
pub struct AppState {
    pub(crate) shutting_down: Arc<AtomicBool>,
    pub(crate) transfers: Arc<TransferJobs>,
    pub key_operations: Arc<tokio::sync::Mutex<()>>,
    pub connections: Arc<Mutex<Vec<Connection>>>,
    pub terminal_workspaces: Arc<Mutex<HashMap<String, Arc<TerminalWorkspace>>>>,
    pub workspace_transports: Arc<Mutex<HashMap<String, Arc<WorkspaceTransport>>>>,
    pub sessions: Arc<Mutex<HashMap<String, Arc<SessionHandle>>>>,
    /// Live port forwards, keyed by `connectionId:tunnelId`.
    pub tunnels: Arc<Mutex<HashMap<String, Arc<Running>>>>,
    /// Transports dialled for background work — a tunnel with no terminal tab,
    /// or a one-off public-key install — for connections with no session open.
    pub background_transports: Arc<Mutex<HashMap<String, Arc<Transport>>>>,
    /// Forwards a dropped connection was carrying, restarted when it returns.
    pub resume_tunnels: Arc<Mutex<HashMap<String, Vec<String>>>>,
}

impl AppState {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::Acquire)
    }
}
