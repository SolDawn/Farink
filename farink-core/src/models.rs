use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthMethod {
    Auto,
    Password,
    PrivateKey,
    Agent,
}

impl Default for AuthMethod {
    fn default() -> Self {
        Self::PrivateKey
    }
}

fn default_keepalive() -> u32 {
    30
}

fn enabled_by_default() -> bool { true }

/// Mirrors the `Connection` type used by the frontend.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_alias: Option<String>,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub auth: AuthMethod,
    #[serde(default)]
    pub key_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub identity_files: Vec<String>,
    #[serde(default = "enabled_by_default")]
    pub ssh_password_allowed: bool,
    #[serde(default = "enabled_by_default")]
    pub ssh_agent_allowed: bool,
    #[serde(default = "enabled_by_default")]
    pub ssh_default_keys: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_config_issue: Option<String>,
    pub group: String,
    /// 环境色标：green 开发、blue 测试、amber 预发、red 生产，空为无。
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default = "default_keepalive")]
    pub keepalive: u32,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub last_used: String,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub proxy_jump: Option<String>,
    #[serde(default)]
    pub system: Option<SystemInfo>,
    #[serde(default)]
    pub tunnels: Vec<Tunnel>,
    /// `-A`: let programs on the host authenticate onward with the identities
    /// Farink can sign for.
    #[serde(default)]
    pub agent_forward: bool,
}

/// Which direction a port forward runs in, named after the OpenSSH flag.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TunnelKind {
    /// `-L`: listen locally, reach a remote address through the SSH server.
    Local,
    /// `-R`: listen on the SSH server, reach a local address.
    Remote,
    /// `-D`: a local SOCKS5 proxy that routes arbitrary addresses.
    Socks,
}

/// A port forward definition stored on the connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tunnel {
    pub id: String,
    pub name: String,
    #[serde(default = "TunnelKind::default")]
    pub kind: TunnelKind,
    /// Where to listen: loopback, every interface, or the SSH server itself.
    #[serde(default = "default_listen_host")]
    pub listen_host: String,
    pub listen_port: u16,
    /// Empty for a SOCKS proxy, which takes its destination per request.
    #[serde(default)]
    pub dest_host: String,
    #[serde(default)]
    pub dest_port: u16,
    #[serde(default)]
    pub auto_start: bool,
}

impl Tunnel {
    /// Changing a label or the next launch policy does not change a live listener.
    pub fn same_endpoints(&self, other: &Self) -> bool {
        self.kind == other.kind
            && self.listen_host == other.listen_host
            && self.listen_port == other.listen_port
            && (self.kind == TunnelKind::Socks
                || (self.dest_host == other.dest_host && self.dest_port == other.dest_port))
    }
}

impl TunnelKind {
    const fn default() -> Self {
        Self::Local
    }

    /// `ssh`-style short form used in the editor's previews.
    pub fn flag(self) -> &'static str {
        match self {
            Self::Local => "-L",
            Self::Remote => "-R",
            Self::Socks => "-D",
        }
    }
}

fn default_listen_host() -> String {
    "127.0.0.1".to_string()
}

/// Runtime state of one forward, reported to the tunnel panel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub id: String,
    /// The definition used to start this listener, independent of later edits.
    pub definition: Tunnel,
    /// `stopped` | `running` | `error`.
    pub state: String,
    /// Actual listening endpoint, e.g. `127.0.0.1:1080`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound: Option<String>,
    pub active: u32,
    pub served: u64,
    /// Connections that could not be established through this forward.
    pub failed: u64,
    /// Bytes carried from the requesting side to the serving side.
    pub bytes_up: u64,
    pub bytes_down: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Live state of `-A` on one connection's transport.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    /// `pending` | `on` | `refused`.
    pub state: String,
    /// Keys Farink holds the secret half of.
    pub identities: u32,
    /// Whether a local ssh-agent also serves its keys through this channel.
    pub local_agent: bool,
    /// Signatures handed to the host so far.
    pub signed: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Which keypair to create, named after the file OpenSSH would give it.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum KeyKind {
    Ed25519,
    EcdsaP384,
    Rsa3072,
}

/// One keypair in `~/.ssh`, described by its public half.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyInfo {
    /// File stem, e.g. `id_ed25519`; what a connection's 私钥 field takes.
    pub name: String,
    /// Wire algorithm name, e.g. `ssh-ed25519`.
    pub algorithm: String,
    pub comment: String,
    pub fingerprint: String,
    /// The line a server needs in `authorized_keys`.
    pub public_key: String,
    pub path: String,
    /// Whether the private file itself asks for a passphrase.
    pub protected: bool,
}

/// Remote host identity gathered once after connecting and cached on the
/// connection so the home card can show it without reconnecting.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub os: String,
    pub kernel: String,
    pub arch: String,
    pub hostname: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub id: String,
    pub transport_id: String,
    pub connection_id: String,
    pub title: String,
    pub started_at: u64,
}

/// Streaming events forwarded to the frontend terminal.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SessionEvent {
    Data { data: String },
    /// `dropped` 为真表示不是正常退出而是连接断了，前端据此决定要不要自动重连。
    Closed { message: String, dropped: bool },
    Error { message: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLink {
    pub id: String,
    pub latency_ms: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum OpenSessionResponse {
    Ok { session: SessionInfo },
    SecretRequired {
        kind: String,
        /// Saved connection id of the jump host needing the credential; absent
        /// when the target itself is asking.
        #[serde(skip_serializing_if = "Option::is_none")]
        target: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        address: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size: u64,
    pub modified: Option<u64>,
}

/// A fixed local starting point shown in the transfer view: a drive on
/// Windows, `/` elsewhere, or a well-known user folder.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRoot {
    pub name: String,
    pub path: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    pub path: String,
    pub parent: Option<String>,
    pub entries: Vec<FsEntry>,
}

/// stat-like detail for the directory tree's "properties" dialog. Directory
/// size is the recursive total of regular files; symlinks are not followed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProperties {
    pub kind: String,
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub permissions: Option<String>,
    pub owner: Option<String>,
    pub group: Option<String>,
    pub modified: Option<u64>,
    pub accessed: Option<u64>,
    pub link_target: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<DirectoryProgress>,
    pub transferred: u64,
    pub total: u64,
    pub bytes_per_second: u64,
    pub done: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryProgress {
    pub scanned: u64,
    pub completed: u64,
    pub scanning: bool,
}

/// A locally compressed archive awaiting upload; the temp file is removed once
/// the transfer finishes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressedArchive {
    pub path: String,
    pub name: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    pub size: u64,
    pub truncated: bool,
    pub binary: bool,
    #[serde(default)]
    pub lossy: bool,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSegment {
    pub content: FileContent,
    pub start: u64,
    pub end: u64,
    pub starts_mid_line: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveFileCursor {
    pub offset: u64,
    pub anchor: String,
    pub modified: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveFileChunk {
    pub cursor: LiveFileCursor,
    pub text: String,
    pub reset: bool,
    pub skipped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency: Option<u64>,
    /// Jump hosts the probe dialled through.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hops: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
}

/// One hop of a resolved `ProxyJump` chain, in dial order.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpHop {
    pub name: String,
    pub address: String,
    /// Whether the token matched a saved connection rather than a bare address.
    pub saved: bool,
    /// Whether this hop already has a usable credential.
    pub ready: bool,
}

/// Dry-run answer for the editor's jump chain preview.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpPlan {
    pub hops: Vec<JumpHop>,
    /// Set when the definition cannot be dialled (cycle, too deep, …).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub index: u32,
    pub name: String,
    pub util: f32,
    pub vram_used: Option<f32>,
    pub vram_total: f32,
    pub temp: f32,
    /// 功耗（W）、风扇（%）、编码/解码占用，只有 nvidia-smi 支持时才给。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub power: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fan: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mem_temp: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enc: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dec: Option<f32>,
}

/// One Ascend chip. Missing driver metrics stay unknown, not zero.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NpuInfo {
    #[serde(default)]
    pub hbm: bool,
    pub id: String,
    pub name: String,
    pub health: String,
    pub util: Option<f32>,
    pub memory_used: Option<f32>,
    pub memory_total: Option<f32>,
    pub temp: Option<f32>,
    pub power: Option<f32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NpuProcess {
    pub chip_id: String,
    pub pid: u32,
    pub name: String,
    pub memory_mb: Option<u64>,
}

/// A compute process currently occupying a GPU, with its owner and command.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuProcess {
    pub gpu_index: u32,
    pub gpu_name: String,
    pub pid: u32,
    pub user: String,
    pub command: String,
    pub used_memory: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskInfo {
    pub mount: String,
    pub used: u64,
    pub total: u64,
    pub percent: f32,
}

/// 内存拆分：缓存不计入"已用"，所以单列出来。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDetail {
    pub used: u64,
    pub cached: u64,
    pub buffers: u64,
    pub available: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapInfo {
    pub used: u64,
    pub total: u64,
}

/// 一块磁盘在采样间隔内的读写速度与忙碌比例。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskIo {
    pub device: String,
    pub read_kbps: f32,
    pub write_kbps: f32,
    pub util: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    pub user: String,
    pub cpu: f32,
    pub mem: f32,
    pub command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connections {
    pub established: u32,
    pub time_wait: u32,
    pub listen: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TcpErrors {
    pub retrans: u64,
    pub in_errs: u64,
    pub out_rsts: u64,
}

/// PSI 的 some（有任务被阻塞）与 full（所有任务都被阻塞）十分钟均值。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PressureInfo {
    pub some: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pressures {
    pub cpu: PressureInfo,
    pub memory: PressureInfo,
    pub io: PressureInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetInterface {
    pub name: String,
    pub down_kbps: f32,
    pub up_kbps: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InodeInfo {
    pub mount: String,
    pub used: u64,
    pub total: u64,
    pub percent: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThermalZone {
    pub name: String,
    pub temp: f32,
}

/// 远程搜索命中的一条结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub kind: String,
}

#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DirectoryFilter {
    pub enabled: bool,
    pub prefixes: Vec<String>,
    pub allowlist: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectorySearchResult {
    pub hits: Vec<SearchHit>,
    pub partial: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorSnapshot {
    pub cpu: f32,
    pub cpu_temp: Option<f32>,
    pub cores: Vec<f32>,
    pub memory: f32,
    pub memory_used: u64,
    pub memory_total: u64,
    pub net_down: f32,
    pub net_up: f32,
    pub load: [f32; 3],
    pub gpus: Vec<GpuInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub npus: Vec<NpuInfo>,
    pub disks: Vec<DiskInfo>,
    // 以下默认关闭，只有开启对应指标时才采集并下发。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_detail: Option<MemoryDetail>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swap: Option<SwapInfo>,
    #[serde(default)]
    pub disk_io: Vec<DiskIo>,
    #[serde(default)]
    pub processes: Vec<ProcessInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connections: Option<Connections>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tcp_errors: Option<TcpErrors>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressures: Option<Pressures>,
    #[serde(default)]
    pub interfaces: Vec<NetInterface>,
    #[serde(default)]
    pub inodes: Vec<InodeInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iowait: Option<f32>,
    #[serde(default)]
    pub hot_zones: Vec<ThermalZone>,
}
