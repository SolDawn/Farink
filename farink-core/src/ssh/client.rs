use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, Handle};
use russh::keys::{
    load_secret_key, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate,
};
use russh::{Channel, ChannelOpenFailure, ChannelReadHalf, ChannelStream, ChannelWriteHalf};
use tokio::sync::{mpsc, watch};

use crate::error::{AppError, AppResult};
use crate::models::{AgentStatus, AuthMethod, Connection};
use crate::ssh::{agent, jump};
use crate::ssh::tunnel::{ForwardHub, Inbound};
use std::future::Future;
pub trait Profile: Sync {
    fn home(&self) -> Option<PathBuf>;
    fn require_host_confirmation(&self) -> bool { false }
    fn known_host(&self, host: &str, port: u16) -> impl Future<Output = AppResult<Option<String>>> + Send;
    fn trust_host(&self, host: &str, port: u16, fingerprint: &str) -> impl Future<Output = AppResult<()>> + Send;
    fn secret(&self, id: &str) -> impl Future<Output = Option<String>> + Send;
}

/// Verifies the server key against the locally pinned fingerprint (TOFU).
pub struct ClientHandler {
    expected: Option<String>,
    require_host_confirmation: bool,
    seen: Arc<Mutex<Option<String>>>,
    /// Channels the server opens at us (`-R` callbacks); a jump hop has
    /// nothing listening and rejects them.
    inbound: Option<mpsc::UnboundedSender<Inbound>>,
    /// `-A`: only the target has identities to serve, so hops reject the
    /// agent channels their own servers never open anyway.
    agent: Option<Arc<agent::Endpoint>>,
    // Dropping the handler signals that the SSH driver has finished.
    _lifetime: watch::Sender<()>,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let fingerprint = server_public_key
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string();
        if let Ok(mut guard) = self.seen.lock() {
            *guard = Some(fingerprint.clone());
        }
        Ok(match &self.expected {
            Some(expected) => expected == &fingerprint,
            None => !self.require_host_confirmation,
        })
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        originator_address: &str,
        originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let _ = (connected_address, originator_address, originator_port);
        let request = Inbound::ForwardedTcpIp {
            channel,
            connected_port,
            reply,
        };
        // A dropped `reply` rejects the channel, so not handing it off is a rejection.
        if let Some(sender) = &self.inbound {
            let _ = sender.send(request);
        }
        Ok(())
    }

    /// A remote program touched `$SSH_AUTH_SOCK`. Serve the agent protocol on
    /// the channel, or say plainly that there is nothing behind it.
    async fn server_channel_open_agent_forward(
        &mut self,
        channel: Channel<client::Msg>,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let serving = self
            .agent
            .as_ref()
            .and_then(|endpoint| endpoint.serving());
        match serving {
            Some((keyring, endpoint)) => {
                reply.accept().await;
                tokio::spawn(async move {
                    agent::serve(channel.into_stream(), keyring, endpoint).await;
                });
            }
            None => {
                reply
                    .reject(ChannelOpenFailure::AdministrativelyProhibited)
                    .await;
            }
        }
        Ok(())
    }
}

/// An authenticated transport plus the jump connections it was dialled through.
///
/// Every hop owns the driver task of its own SSH session; dropping a hop handle
/// closes the channel the next hop is multiplexed over, so the whole chain has
/// to outlive the terminal.
pub struct Transport {
    account: (String, u16, String),
    handle: Handle<ClientHandler>,
    lifetime: watch::Receiver<()>,
    hops: Vec<Arc<Handle<ClientHandler>>>,
    hub: Arc<ForwardHub>,
    /// `-A`: what to serve, and how the server took the request.
    agent: Option<Arc<agent::Endpoint>>,
    /// The channel `-A` was requested on. sshd withdraws the agent as soon as
    /// it closes, so nothing reads it; it only has to stay alive.
    #[allow(dead_code)]
    anchor: Option<Channel<client::Msg>>,
}

impl std::ops::Deref for Transport {
    type Target = Handle<ClientHandler>;

    fn deref(&self) -> &Self::Target {
        &self.handle
    }
}

impl Transport {
    pub fn matches_account(&self, host: &str, port: u16, username: &str) -> bool {
        self.account.0 == host && self.account.1 == port && self.account.2 == username
    }

    pub async fn closed(&self) {
        let _ = self.lifetime.clone().changed().await;
    }

    /// How many jump hosts sit between this machine and the target.
    pub fn hop_count(&self) -> usize {
        self.hops.len()
    }

    /// Registry of `-R` bindings and the task that dispatches their callbacks.
    pub fn hub(&self) -> &Arc<ForwardHub> {
        &self.hub
    }

    /// Live `-A` state, absent when the connection does not forward an agent.
    pub fn agent_status(&self) -> Option<AgentStatus> {
        self.agent.as_ref().map(|endpoint| endpoint.status())
    }
}

pub enum AuthOutcome {
    Connected { transport: Transport },
    SecretRequired {
        kind: &'static str,
        /// Saved connection id of the hop needing the credential; `None` when
        /// it is the target itself.
        target: Option<String>,
    },
}

/// One dial + authenticate step. The receiver only carries data on the target
/// transport; hop receivers are dropped so inbound requests at a jump get
/// rejected by russh's default handling.
enum Step {
    Connected {
        handle: Handle<ClientHandler>,
        lifetime: watch::Receiver<()>,
        inbound: Option<mpsc::UnboundedReceiver<Inbound>>,
        /// Channel holding `-A` open, target only.
        anchor: Option<Channel<client::Msg>>,
    },
    Secret(&'static str),
}

fn resolve_key_path(profile: &impl Profile, name: &str) -> PathBuf {
    if let Some(rest) = name.strip_prefix("~/") {
        if let Some(home) = profile.home() {
            return home.join(rest);
        }
    }
    let path = PathBuf::from(name);
    if path.is_absolute() {
        path
    } else if let Some(home) = profile.home() {
        home.join(".ssh").join(path)
    } else {
        path
    }
}

/// Keys the OpenSSH client would offer for a bare jump address.
const DEFAULT_KEYS: [&str; 3] = ["id_ed25519", "id_ecdsa", "id_rsa"];

fn load_key(path: &Path, passphrase: Option<&str>) -> AppResult<PrivateKey> {
    match load_secret_key(path, passphrase) {
        Ok(key) => Ok(key),
        Err(first_error) => {
            // A passphrase was supplied for an unencrypted key; retry without it.
            if passphrase.is_some() {
                if let Ok(key) = load_secret_key(path, None) {
                    return Ok(key);
                }
            }
            Err(AppError::auth(
                format!("读取私钥失败（{}）", path.display()),
                first_error,
            ))
        }
    }
}

fn looks_encrypted(error: &russh::keys::Error) -> bool {
    let message = error.to_string().to_lowercase();
    message.contains("encrypted")
        || message.contains("passphrase")
        || message.contains("password")
}

/// Turns a transport failure into copy that says what to check next.
fn connect_failure(error: russh::Error) -> AppError {
    AppError::ssh(connect_hint(&error), error)
}

fn connect_hint(error: &russh::Error) -> &'static str {
    match error {
        russh::Error::IO(io) => {
            let text = io.to_string();
            if text.contains("No such host")
                || text.contains("name resolution")
                || text.contains("Name or service not known")
            {
                "地址解析失败，请检查 IP 或域名是否正确"
            } else {
                match io.kind() {
                    std::io::ErrorKind::ConnectionRefused => {
                        "端口没有接受连接，请确认端口、sshd 状态和防火墙"
                    }
                    std::io::ErrorKind::TimedOut => "连接超时，请确认主机可达",
                    std::io::ErrorKind::NetworkUnreachable
                    | std::io::ErrorKind::HostUnreachable => "网络不可达，请检查本机网络",
                    std::io::ErrorKind::PermissionDenied => {
                        "本机不允许发起该连接，请检查安全软件设置"
                    }
                    _ => "网络连接失败",
                }
            }
        }
        russh::Error::ConnectionTimeout => "连接超时，请确认主机可达",
        russh::Error::ChannelOpenFailure(_) | russh::Error::RequestDenied => {
            "跳板机无法连通目标地址，请确认目标的主机、端口与网络"
        }
        russh::Error::Kex
        | russh::Error::KexInit
        | russh::Error::NoCommonAlgo { .. }
        | russh::Error::UnknownAlgo => "密钥交换算法协商失败，服务器 SSH 版本可能过旧",
        russh::Error::Version => "服务器返回的 SSH 版本标识无效",
        russh::Error::PacketAuth | russh::Error::DecryptionError => {
            "数据包校验失败，链路可能被中间设备干扰"
        }
        russh::Error::Disconnect | russh::Error::HUP => "服务器主动断开连接，请稍后重试",
        _ => "SSH 握手失败",
    }
}

fn client_config(connection: &Connection) -> Arc<client::Config> {
    crate::terminal::client_config(connection.keepalive)
}

/// Dials the whole `ProxyJump` chain from this machine and authenticates each
/// hop with its own credential, exactly like `ssh -J hop1,hop2 target`.
pub async fn connect_and_auth(
    profile: &impl Profile,
    connection: &Connection,
    secret: Option<&str>,
    jump_secrets: &HashMap<String, String>,
    registry: &[Connection],
) -> AppResult<AuthOutcome> {
    let hops = jump::chain(connection, registry)?;
    connect_via(profile, connection, secret, jump_secrets, &hops, None).await
}

impl jump::WorkspaceRoute {
    pub async fn authenticate(
        &self, profile: &impl Profile, secret: Option<&str>, jumps: &HashMap<String, String>,
    ) -> AppResult<AuthOutcome> {
        // An open workspace can outlive edits to the same profile ID. Its
        // reconnect must never send the replacement host's keychain entries.
        let stored = self.stored.get_or_init(|| async {
            let mut values = HashMap::new();
            for connection in std::iter::once(&self.connection)
                .chain(self.hops.iter().map(|hop| &hop.connection)) {
                if needs_stored_secret(profile, connection) {
                    if let Some(value) = profile.secret(&connection.id).await {
                        values.insert(connection.id.clone(), value);
                    }
                }
            }
            values
        }).await;
        let secret = secret.or_else(|| stored.get(&self.connection.id).map(String::as_str));
        connect_via(profile, &self.connection, secret, jumps, &self.hops, Some(stored)).await
    }
}

async fn connect_via(
    profile: &impl Profile,
    connection: &Connection,
    secret: Option<&str>,
    jump_secrets: &HashMap<String, String>,
    hops: &[jump::Hop],
    stored: Option<&HashMap<String, String>>,
) -> AppResult<AuthOutcome> {
    for item in std::iter::once(connection).chain(hops.iter().map(|hop| &hop.connection)) {
        if let Some(issue) = &item.ssh_config_issue {
            return Err(AppError::local_only(format!("{} 使用了 Farink 尚不支持的 OpenSSH 选项：{issue}", item.name)));
        }
    }

    let mut carried: Vec<Arc<Handle<ClientHandler>>> = Vec::with_capacity(hops.len());
    let mut via: Option<(Arc<Handle<ClientHandler>>, &Connection)> = None;

    for hop in hops {
        let hop_connection = &hop.connection;
        let hop_secret = match stored {
            Some(stored) => jump_secrets.get(&hop_connection.id).or_else(|| stored.get(&hop_connection.id)).cloned(),
            None => hop_secret(profile, hop_connection, jump_secrets).await,
        };
        let step = connect_one(
            profile,
            hop_connection,
            hop_secret.as_deref(),
            via.as_ref().map(|(handle, hop)| (handle.as_ref(), *hop)),
            hop.inline,
            None,
        )
        .await;
        match step {
            Ok(Step::Connected { handle, .. }) => {
                let handle = Arc::new(handle);
                carried.push(handle.clone());
                via = Some((handle, hop_connection));
            }
            Ok(Step::Secret(kind)) => {
                return Ok(AuthOutcome::SecretRequired {
                    kind,
                    target: Some(hop_connection.id.clone()),
                })
            }
            Err(error) => return Err(error.behind(&jump::address(hop_connection))),
        }
    }

    // Only the target has something worth forwarding.
    let endpoint = connection.agent_forward.then(agent::Endpoint::new);

    let via = via.as_ref().map(|(handle, hop)| (handle.as_ref(), *hop));
    match connect_one(profile, connection, secret, via, false, endpoint.clone()).await? {
        Step::Secret(kind) => Ok(AuthOutcome::SecretRequired { kind, target: None }),
        Step::Connected {
            handle,
            lifetime,
            inbound,
            anchor,
        } => Ok(AuthOutcome::Connected {
            transport: Transport {
                account: (connection.host.clone(), connection.port, connection.username.clone()),
                handle,
                lifetime,
                hops: carried,
                hub: Arc::new(ForwardHub::new(inbound)),
                agent: endpoint,
                anchor,
            },
        }),
    }
}

/// A hop must authenticate before the next address can be dialled, so its
/// credential is taken from the one-shot map or the keychain up front.
async fn hop_secret(profile: &impl Profile, hop: &Connection, provided: &HashMap<String, String>) -> Option<String> {
    if let Some(secret) = provided.get(&hop.id) {
        return Some(secret.clone());
    }
    if !needs_stored_secret(profile, hop) {
        return None;
    }
    profile.secret(&hop.id).await
}

fn needs_stored_secret(profile: &impl Profile, hop: &Connection) -> bool {
    match hop.auth {
        AuthMethod::Password | AuthMethod::Auto => true,
        AuthMethod::PrivateKey => {
            let path = resolve_key_path(profile, hop.key_name.as_deref().unwrap_or("id_ed25519"));
            path.exists()
                && matches!(load_secret_key(&path, None), Err(error) if looks_encrypted(&error))
        }
        AuthMethod::Agent => false,
    }
}

/// Whether this hop can authenticate without asking for anything first. Used by
/// the editor to warn about a jump host that still has no stored credential.
pub async fn hop_is_ready(profile: &impl Profile, connection: &Connection, inline: bool) -> bool {
    // A bare address can only use the agent, whose availability is not knowable
    // without touching it.
    if inline {
        return true;
    }
    match connection.auth {
        AuthMethod::Agent | AuthMethod::Auto => true,
        AuthMethod::Password => matches!(
            profile.secret(&connection.id).await,
            Some(_)
        ),
        AuthMethod::PrivateKey => {
            let path = resolve_key_path(profile, connection.key_name.as_deref().unwrap_or("id_ed25519"));
            if !path.exists() {
                return false;
            }
            match load_secret_key(&path, None) {
                Ok(_) => true,
                Err(error) => {
                    !looks_encrypted(&error)
                        || matches!(
                            profile.secret(&connection.id).await,
                            Some(_)
                        )
                }
            }
        }
    }
}

async fn connect_one(
    profile: &impl Profile,
    connection: &Connection,
    secret: Option<&str>,
    via: Option<(&Handle<ClientHandler>, &Connection)>,
    inline: bool,
    endpoint: Option<Arc<agent::Endpoint>>,
) -> AppResult<Step> {
    let mut key_path: Option<PathBuf> = None;

    match connection.auth {
        AuthMethod::Password => {
            if secret.is_none() {
                return Ok(Step::Secret("password"));
            }
        }
        AuthMethod::PrivateKey => {
            let name = connection.key_name.as_deref().unwrap_or("id_ed25519");
            let path = resolve_key_path(profile, name);
            if !path.exists() {
                return Err(AppError::auth_only(format!(
                    "私钥文件不存在：{}",
                    path.display()
                )));
            }
            if secret.is_none() {
                if let Err(error) = load_secret_key(&path, None) {
                    if looks_encrypted(&error) {
                        return Ok(Step::Secret("passphrase"));
                    }
                    return Err(AppError::auth(
                        format!("读取私钥失败（{}）", path.display()),
                        error,
                    ));
                }
            }
            key_path = Some(path);
        }
        AuthMethod::Agent | AuthMethod::Auto => {
            // Agent availability is checked once the transport is up, so the
            // error can mention the actual agent socket.
        }
    }

    let expected = profile.known_host(&connection.host, connection.port).await?;
    let require_host_confirmation = profile.require_host_confirmation();
    let seen = Arc::new(Mutex::new(None));
    let (inbound_tx, inbound_rx) = mpsc::unbounded_channel();
    let (lifetime_sender, lifetime) = watch::channel(());
    let handler = ClientHandler {
        expected: expected.clone(),
        require_host_confirmation,
        seen: seen.clone(),
        inbound: Some(inbound_tx),
        agent: endpoint.clone(),
        _lifetime: lifetime_sender,
    };
    let config = client_config(connection);
    let host = connection.host.clone();
    let port = connection.port;

    let host_for_error = host.clone();
    let expected_for_error = expected.clone();
    let seen_for_error = Arc::clone(&seen);
    let map_error = move |error: russh::Error| -> AppError {
        let actual = seen_for_error.lock().ok().and_then(|guard| guard.clone());
        if let (Some(expected), Some(actual)) = (expected_for_error.as_ref(), actual) {
            if expected != &actual {
                return AppError::HostKeyChanged {
                    host: host_for_error.clone(),
                    port,
                    expected: expected.clone(),
                    actual,
                };
            }
        }
        if require_host_confirmation && expected_for_error.is_none() {
            if let Some(actual) = seen_for_error.lock().ok().and_then(|seen| seen.clone()) {
                return AppError::HostKeyUnknown { host: host_for_error.clone(), port, actual };
            }
        }
        connect_failure(error)
    };

    let dialed = tokio::time::timeout(
        Duration::from_secs(20),
        async {
            match via {
                // Keep the large handshake future off the stack of the native
                // request dispatcher, including in debug and emulator builds.
                None => Box::pin(client::connect(config, (host, port), handler))
                    .await
                    .map_err(map_error),
                Some((handle, hop)) => {
                    let stream = forward(handle, &host, port)
                        .await
                        .map_err(|error| error.behind(&jump::address(hop)))?;
                    Box::pin(client::connect_stream(config, stream, handler))
                        .await
                        .map_err(map_error)
                }
            }
        },
    )
    .await;

    let mut handle = match dialed {
        Err(_) => return Err(AppError::ssh_only("连接超时")),
        Ok(Ok(handle)) => handle,
        Ok(Err(error)) => return Err(error),
    };

    let mut held_key: Option<Arc<PrivateKey>> = None;
    let authenticated = match connection.auth {
        AuthMethod::Password => {
            let accepted = handle.authenticate_password(
                connection.username.clone(),
                secret.unwrap_or_default().to_string(),
            )
            .await
            .map_err(|error| AppError::ssh("认证请求失败", error))?
            .success();
            if !accepted { return Ok(Step::Secret("password")); }
            true
        }
        AuthMethod::PrivateKey => {
            let path = key_path.expect("private key path checked above");
            let key = match load_key(&path, secret) {
                Ok(key) => Arc::new(key),
                Err(_) if matches!(load_secret_key(&path, None), Err(err) if looks_encrypted(&err)) => {
                    return Ok(Step::Secret("passphrase"));
                }
                Err(error) => return Err(error),
            };
            let hash_alg = handle
                .best_supported_rsa_hash()
                .await
                .map_err(|error| AppError::ssh("协商签名算法失败", error))?
                .flatten();
            let result = handle
                .authenticate_publickey(
                    connection.username.clone(),
                    PrivateKeyWithHashAlg::new(Arc::clone(&key), hash_alg),
                )
                .await
                .map_err(|error| AppError::ssh("认证请求失败", error))?;
            held_key = Some(key);
            result.success()
        }
        AuthMethod::Agent => {
            if inline {
                authenticate_from_local_identity(profile, &mut handle, &connection.username, &[], None).await?
            } else {
                authenticate_agent(&mut handle, &connection.username).await?
            }
        }
        AuthMethod::Auto => {
            let mut authenticated = connection.ssh_agent_allowed
                && authenticate_agent(&mut handle, &connection.username).await.unwrap_or(false);
            let mut encrypted = false;
            let mut decrypted = false;
            let default_keys = DEFAULT_KEYS.map(str::to_string);
            let identities = if connection.identity_files.is_empty() && connection.ssh_default_keys {
                default_keys.as_slice()
            } else {
                &connection.identity_files
            };
            if !authenticated {
                for name in identities {
                    let path = resolve_key_path(profile, name);
                    if !path.is_file() { continue; }
                    let key = match load_secret_key(&path, None) {
                        Ok(key) => key,
                        Err(error) if looks_encrypted(&error) => {
                            encrypted = true;
                            let Some(secret) = secret else { continue };
                            let Ok(key) = load_secret_key(&path, Some(secret)) else { continue };
                            decrypted = true;
                            key
                        }
                        Err(_) => continue,
                    };
                    let key = Arc::new(key);
                    let hash = handle.best_supported_rsa_hash().await
                        .map_err(|error| AppError::ssh("协商签名算法失败", error))?.flatten();
                    if handle.authenticate_publickey(
                        connection.username.clone(), PrivateKeyWithHashAlg::new(key.clone(), hash),
                    ).await.map_err(|error| AppError::ssh("认证请求失败", error))?.success() {
                        held_key = Some(key);
                        authenticated = true;
                        break;
                    }
                }
            }
            if !authenticated && encrypted && !decrypted {
                return Ok(Step::Secret("passphrase"));
            }
            if !authenticated && !encrypted && connection.ssh_password_allowed {
                let Some(secret) = secret else { return Ok(Step::Secret("password")) };
                authenticated = handle.authenticate_password(connection.username.clone(), secret.to_string())
                    .await.map_err(|error| AppError::ssh("认证请求失败", error))?.success();
                if !authenticated { return Ok(Step::Secret("password")); }
            }
            authenticated
        }
    };

    if !authenticated {
        return Err(AppError::auth_only("认证失败，请检查用户名、密码或私钥"));
    }

    if expected.is_none() {
        if let Some(actual) = seen.lock().ok().and_then(|guard| guard.clone()) {
            let _ = profile.trust_host(&connection.host, connection.port, &actual).await;
        }
    }

    // Asked for last: a server that will not take the agent shortens what the
    // session can do, it does not fail the connection.
    let anchor = match &endpoint {
        Some(endpoint) => agent::request(&handle, endpoint, held_key).await,
        None => None,
    };

    Ok(Step::Connected {
        handle,
        lifetime,
        inbound: Some(inbound_rx),
        anchor,
    })
}

/// Asks a live connection to open a channel towards `host:port`, which the
/// server resolves and dials. Shared by `ProxyJump` and the tunnel engine.
pub async fn direct_stream(
    handle: &Handle<ClientHandler>,
    host: &str,
    port: u16,
    origin_address: &str,
    origin_port: u32,
) -> AppResult<ChannelStream<client::Msg>> {
    let channel = handle
        .channel_open_direct_tcpip(
            host.to_string(),
            u32::from(port),
            origin_address.to_string(),
            origin_port,
        )
        .await
        .map_err(|error| AppError::ssh(open_failure_hint(&error), error))?;
    Ok(channel.into_stream())
}

fn open_failure_hint(error: &russh::Error) -> &'static str {
    match error {
        russh::Error::ChannelOpenFailure(_) => {
            "SSH 服务器连不上目标地址，请确认主机、端口与服务器防火墙"
        }
        russh::Error::RequestDenied => "SSH 服务器禁止了本次转发，请确认 AllowTcpForwarding=yes",
        _ => "建立转发通道失败",
    }
}

/// Asks a live jump connection to open a channel towards the next address.
async fn forward(
    hop: &Handle<ClientHandler>,
    host: &str,
    port: u16,
) -> AppResult<ChannelStream<client::Msg>> {
    direct_stream(hop, host, port, "127.0.0.1", 0).await
}

/// Tries every identity held by the local ssh-agent. On Windows the standard
/// OpenSSH agent named pipe is used; elsewhere `SSH_AUTH_SOCK`.
async fn authenticate_agent(handle: &mut Handle<ClientHandler>, username: &str) -> AppResult<bool> {
    use russh::keys::agent::client::AgentClient;

    #[cfg(windows)]
    let mut agent = AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent")
        .await
        .map_err(|error| {
            AppError::auth(
                "连接 ssh-agent 失败，请确认“OpenSSH Authentication Agent”服务已启动",
                error,
            )
        })?;

    #[cfg(not(windows))]
    let mut agent = AgentClient::connect_env().await.map_err(|error| {
        AppError::auth("连接 ssh-agent 失败，请确认 SSH_AUTH_SOCK 已设置", error)
    })?;

    let identities = agent
        .request_identities()
        .await
        .map_err(|error| AppError::auth("读取 ssh-agent 身份失败", error))?;

    if identities.is_empty() {
        return Err(AppError::auth_only("ssh-agent 中没有已加载的身份，请先执行 ssh-add"));
    }

    let mut last_error: Option<String> = None;
    for identity in identities {
        let key = identity.public_key().into_owned();
        let hash_alg = match key.algorithm() {
            russh::keys::Algorithm::Rsa { .. } => handle
                .best_supported_rsa_hash()
                .await
                .map_err(|error| AppError::ssh("协商签名算法失败", error))?
                .flatten(),
            _ => None,
        };

        match handle
            .authenticate_publickey_with(username.to_string(), key, hash_alg, &mut agent)
            .await
        {
            Ok(result) if result.success() => return Ok(true),
            Ok(_) => continue,
            Err(error) => last_error = Some(error.to_string()),
        }
    }

    Err(match last_error {
        Some(error) => AppError::auth("ssh-agent 中的身份未通过服务器认证", error),
        None => AppError::auth_only("ssh-agent 中没有身份通过服务器认证"),
    })
}

/// A bare jump address carries no stored credential, so it authenticates the way
/// the `ssh` command line does: the agent first, then the default private keys.
async fn authenticate_from_local_identity(
    profile: &impl Profile,
    handle: &mut Handle<ClientHandler>,
    username: &str,
    identities: &[String],
    secret: Option<&str>,
) -> AppResult<bool> {
    let mut last = match authenticate_agent(handle, username).await {
        Ok(true) => return Ok(true),
        Ok(false) => None,
        Err(error) => Some(error.behind("本地身份")),
    };
    let names = if identities.is_empty() {
        DEFAULT_KEYS.to_vec()
    } else {
        identities.iter().map(String::as_str).collect()
    };

    for name in names {
        let path = resolve_key_path(profile, name);
        if !path.exists() {
            continue;
        }
        let key = match load_secret_key(&path, secret) {
            Ok(key) => key,
            Err(error) if looks_encrypted(&error) => {
                last = Some(AppError::auth_only(format!("私钥 {name} 受口令保护")));
                continue;
            }
            Err(error) if secret.is_some() => match load_secret_key(&path, None) {
                Ok(key) => key,
                Err(_) => { last = Some(AppError::auth("读取私钥失败", error)); continue; }
            },
            Err(error) => { last = Some(AppError::auth("读取私钥失败", error)); continue; }
        };
        let hash_alg = handle
            .best_supported_rsa_hash()
            .await
            .map_err(|error| AppError::ssh("协商签名算法失败", error))?
            .flatten();
        match handle
            .authenticate_publickey(
                username.to_string(),
                PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg),
            )
            .await
        {
            Ok(result) if result.success() => return Ok(true),
            Ok(_) => continue,
            Err(error) => last = Some(AppError::ssh("认证请求失败", error)),
        }
    }

    Err(last.unwrap_or_else(|| {
        AppError::auth_only("跳板机认证失败，请启动 ssh-agent 或把它保存为一条连接")
    }))
}

/// Opens an interactive shell with a PTY and returns the channel halves.
pub async fn open_pty(
    handle: &Handle<ClientHandler>,
    cols: u32,
    rows: u32,
    initial_directory: Option<&str>,
    tmux_name: Option<&str>,
) -> AppResult<(ChannelReadHalf, ChannelWriteHalf<client::Msg>)> {
    crate::terminal::open_pty(handle, cols, rows, initial_directory, tmux_name)
        .await
        .map_err(|(message, error)| AppError::ssh(message, error))
}
