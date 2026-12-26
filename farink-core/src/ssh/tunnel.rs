//! Port forwarding engine: `-L` local, `-R` remote and `-D` SOCKS5 proxies.
//!
//! A tunnel is a TCP relay whose far side is an SSH channel. Local and SOCKS
//! forwards own a `TcpListener` on this machine and dial out through
//! `direct-tcpip`; remote forwards ask the server to listen and answer the
//! callbacks that arrive on the transport's [`ForwardHub`].

use std::collections::HashMap;
use std::net::{Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, ChannelOpenHandle};
use russh::{Channel, ChannelOpenFailure};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::error::{AppError, AppResult};
use crate::models::{Tunnel, TunnelKind, TunnelStatus};
use crate::ssh::client::{direct_stream, Transport};

/// Buffer each relay direction allocates once per connection.
const RELAY_CHUNK: usize = 32 * 1024;
/// How long a relay waits for the endpoint behind the tunnel.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// A channel the SSH server opened at us for a `-R` forward.
pub enum Inbound {
    ForwardedTcpIp {
        channel: Channel<client::Msg>,
        connected_port: u32,
        reply: ChannelOpenHandle,
    },
}

/// Byte and connection tallies for one forward.
#[derive(Default)]
struct Counters {
    active: AtomicU32,
    served: AtomicU64,
    failed: AtomicU64,
    /// Bytes carried from whoever initiated the connection.
    up: AtomicU64,
    /// Bytes carried back to the initiator.
    down: AtomicU64,
}

impl Counters {
    fn begin(&self) {
        self.active.fetch_add(1, Ordering::Relaxed);
        self.served.fetch_add(1, Ordering::Relaxed);
    }

    fn end(&self) {
        self.active.fetch_sub(1, Ordering::Relaxed);
    }

    fn fail(&self) {
        self.failed.fetch_add(1, Ordering::Relaxed);
    }
}

/// What the panel reads while a forward runs: the endpoint it holds and the
/// last thing that went wrong. Shared by the accept loop and its connections.
#[derive(Default)]
struct Live {
    bound: Mutex<Option<String>>,
    error: Mutex<Option<String>>,
}

impl Live {
    fn bind(&self, endpoint: String) {
        if let Ok(mut guard) = self.bound.lock() {
            *guard = Some(endpoint);
        }
    }

    fn unbind(&self) {
        if let Ok(mut guard) = self.bound.lock() {
            guard.take();
        }
    }

    fn note(&self, message: impl Into<String>) {
        if let Ok(mut guard) = self.error.lock() {
            *guard = Some(message.into());
        }
    }

    fn clear_error(&self) {
        if let Ok(mut guard) = self.error.lock() {
            guard.take();
        }
    }
}

/// One `-R` binding the server accepted, plus the endpoint it delivers to.
struct Binding {
    port: u32,
    dest_host: String,
    dest_port: u16,
    counters: Arc<Counters>,
}

/// Per-transport registry of remote forwards and their inbound callbacks.
pub struct ForwardHub {
    bindings: Mutex<HashMap<u32, Arc<Binding>>>,
    tasks: Mutex<HashMap<u32, Vec<JoinHandle<()>>>>,
    receiver: Mutex<Option<mpsc::UnboundedReceiver<Inbound>>>,
    router: Mutex<Option<JoinHandle<()>>>,
}

impl ForwardHub {
    pub fn new(receiver: Option<mpsc::UnboundedReceiver<Inbound>>) -> Self {
        Self {
            bindings: Mutex::new(HashMap::new()),
            tasks: Mutex::new(HashMap::new()),
            receiver: Mutex::new(receiver),
            router: Mutex::new(None),
        }
    }

    /// Registers a binding and starts the dispatcher if none is running.
    fn bind(self: &Arc<Self>, binding: Arc<Binding>) {
        if let Ok(mut bindings) = self.bindings.lock() {
            bindings.insert(binding.port, binding);
        }

        let Ok(mut router) = self.router.lock() else {
            return;
        };
        if router.as_ref().is_some_and(|task| !task.is_finished()) {
            return;
        }
        let Some(receiver) = self
            .receiver
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
        else {
            return;
        };
        *router = Some(tokio::spawn(route_inbound(Arc::clone(self), receiver)));
    }

    fn find(&self, port: u32) -> Option<Arc<Binding>> {
        self.bindings.lock().ok().and_then(|map| map.get(&port).cloned())
    }

    fn track(&self, port: u32, task: JoinHandle<()>) {
        if let Ok(mut tasks) = self.tasks.lock() {
            let bucket = tasks.entry(port).or_default();
            bucket.retain(|handle| !handle.is_finished());
            bucket.push(task);
        }
    }

    /// Removes a binding and kills every relay still running for it.
    pub fn unbind(&self, port: u32) {
        if let Ok(mut bindings) = self.bindings.lock() {
            bindings.remove(&port);
        }
        if let Ok(mut tasks) = self.tasks.lock() {
            if let Some(bucket) = tasks.remove(&port) {
                for task in bucket {
                    task.abort();
                }
            }
        }
    }
}

/// Delivers `tcpip-forward` callbacks to the local endpoint they map onto.
async fn route_inbound(hub: Arc<ForwardHub>, mut receiver: mpsc::UnboundedReceiver<Inbound>) {
    while let Some(request) = receiver.recv().await {
        let Inbound::ForwardedTcpIp {
            channel,
            connected_port,
            reply,
        } = request;

        let Some(binding) = hub.find(connected_port) else {
            reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await;
            continue;
        };

        let dialed = tokio::time::timeout(
            CONNECT_TIMEOUT,
            TcpStream::connect((binding.dest_host.as_str(), binding.dest_port)),
        )
        .await;

        let Ok(Ok(socket)) = dialed else {
            binding.counters.fail();
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            continue;
        };

        reply.accept().await;
        binding.counters.begin();
        let counters = Arc::clone(&binding.counters);
        // The requester sits across the SSH link, so channel traffic is upstream.
        let task = tokio::spawn(async move {
            relay(channel.into_stream(), socket, counters.clone()).await;
            counters.end();
        });
        hub.track(connected_port, task);
    }
}

/// A running forward: its tasks, counters and the reason it stopped working.
pub struct Running {
    connection_id: String,
    tunnel: Tunnel,
    /// Absent on a record kept only to explain a forward that never came up;
    /// holding a transport there would keep a dead SSH connection alive.
    transport: Option<Arc<Transport>>,
    owner: std::sync::Weak<Transport>,
    counters: Arc<Counters>,
    live: Arc<Live>,
    tasks: Arc<Mutex<Vec<JoinHandle<()>>>>,
    remote: Mutex<Option<(String, u32)>>,
}

fn track(tasks: &Arc<Mutex<Vec<JoinHandle<()>>>>, task: JoinHandle<()>) {
    if let Ok(mut guard) = tasks.lock() {
        guard.retain(|handle| !handle.is_finished());
        guard.push(task);
    }
}

/// Loopback or wildcard, in the form a local listener wants. An empty field
/// means "this machine": a blank box must not publish an open proxy.
fn local_bind(host: &str) -> String {
    match host {
        "" => "127.0.0.1".to_string(),
        "*" | "0.0.0.0" | "::" => "0.0.0.0".to_string(),
        other => other.to_string(),
    }
}

/// The address an `-R` request sends to the server. OpenSSH reads an empty
/// address as "every interface", which is what the wildcard means here.
fn remote_bind(host: &str) -> String {
    match host {
        "" | "*" | "0.0.0.0" | "::" | "all" => String::new(),
        other => other.to_string(),
    }
}

/// The port the server bound. A fixed-port request is answered without a
/// payload and russh reports that as 0; only an actual `-R …:0` sends the
/// chosen port back.
fn bound_port(reply: u32, asked: u32) -> Option<u32> {
    let port = if reply == 0 { asked } else { reply };
    (port != 0).then_some(port)
}

/// Rejects definitions that cannot work before spending a round trip.
pub fn validate(tunnel: &Tunnel) -> AppResult<()> {
    if tunnel.kind != TunnelKind::Remote && tunnel.listen_port == 0 {
        return Err(AppError::local_only("本地转发需要指定监听端口"));
    }
    if tunnel.kind != TunnelKind::Socks
        && (tunnel.dest_host.trim().is_empty() || tunnel.dest_port == 0)
    {
        return Err(AppError::local_only(format!(
            "{} 转发需要填写目标地址和端口",
            tunnel.kind.flag()
        )));
    }
    if tunnel.kind == TunnelKind::Remote && tunnel.listen_host.trim().is_empty() {
        return Err(AppError::local_only("远程转发缺少监听地址"));
    }
    Ok(())
}

/// Starts one forward. The listener — or the server's reply for `-R` — is
/// confirmed before this returns, so callers report a real endpoint.
pub async fn start(
    transport: Arc<Transport>,
    connection_id: &str,
    tunnel: &Tunnel,
) -> AppResult<Arc<Running>> {
    validate(tunnel)?;

    let running = record(connection_id, tunnel, &transport, true);
    running.clone().serve().await?;
    Ok(running)
}

/// A record for a forward that never came up, so the panel can say why.
pub fn failed(connection_id: &str, tunnel: &Tunnel, transport: &Arc<Transport>, error: &AppError) -> Arc<Running> {
    let running = record(connection_id, tunnel, transport, false);
    running.live.note(error.message());
    running
}

fn record(
    connection_id: &str,
    tunnel: &Tunnel,
    transport: &Arc<Transport>,
    keep_alive: bool,
) -> Arc<Running> {
    Arc::new(Running {
        connection_id: connection_id.to_string(),
        tunnel: tunnel.clone(),
        transport: keep_alive.then(|| transport.clone()),
        owner: Arc::downgrade(transport),
        counters: Arc::new(Counters::default()),
        live: Arc::new(Live::default()),
        tasks: Arc::new(Mutex::new(Vec::new())),
        remote: Mutex::new(None),
    })
}

impl Running {
    /// The transport this forward rides on. Only records that explain a failure
    /// are built without one, and those never serve traffic.
    fn transport(&self) -> &Arc<Transport> {
        self.transport
            .as_ref()
            .expect("a forward that serves traffic has a transport")
    }

    /// True when a forward had a transport and that connection has closed.
    pub fn transport_closed(&self) -> bool {
        self.transport.as_ref().is_some_and(|t| t.is_closed())
    }

    async fn serve(self: Arc<Self>) -> AppResult<()> {
        match self.tunnel.kind {
            TunnelKind::Remote => self.serve_remote().await,
            TunnelKind::Local | TunnelKind::Socks => self.serve_local().await,
        }
    }

    /// `-L` / `-D`: hold a local listener and answer it through the transport.
    async fn serve_local(self: Arc<Self>) -> AppResult<()> {
        let host = local_bind(self.tunnel.listen_host.trim());
        let port = self.tunnel.listen_port;
        let listener = TcpListener::bind((host.as_str(), port))
            .await
            .map_err(|error| bind_failure(&host, port, error))?;
        let endpoint = listener
            .local_addr()
            .map(|addr| addr.to_string())
            .unwrap_or_else(|_| format!("{host}:{port}"));
        self.live.bind(endpoint);

        let running = Arc::clone(&self);
        let task = tokio::spawn(async move {
            let listener = listener;
            loop {
                let accepted = match listener.accept().await {
                    Ok(pair) => pair,
                    Err(error) => {
                        if running.transport_closed() {
                            break;
                        }
                        running.live.note(format!("接受本地连接失败：{error}"));
                        // A transient accept error must not spin.
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        continue;
                    }
                };
                if running.transport_closed() {
                    break;
                }
                let connection = Arc::clone(&running);
                track(
                    &running.tasks,
                    tokio::spawn(async move {
                        serve_connection(connection, accepted).await;
                    }),
                );
            }

            running.counters.active.store(0, Ordering::Relaxed);
            running.live.unbind();
            running.live.note("SSH 连接已断开，隧道已停止");
        });
        track(&self.tasks, task);

        Ok(())
    }

    /// `-R`: ask the server to listen, then let the transport's hub route.
    async fn serve_remote(self: Arc<Self>) -> AppResult<()> {
        let host = remote_bind(self.tunnel.listen_host.trim());
        let asked = u32::from(self.tunnel.listen_port);

        let reply = self
            .transport()
            .tcpip_forward(host.clone(), asked)
            .await
            .map_err(|error| forward_failure(&host, asked, error))?;
        let Some(port) = bound_port(reply, asked) else {
            let _ = self.transport().cancel_tcpip_forward(host, asked).await;
            return Err(AppError::ssh_only("服务器没有回报远程转发的端口"));
        };

        let binding = Arc::new(Binding {
            port,
            dest_host: self.tunnel.dest_host.trim().to_string(),
            dest_port: self.tunnel.dest_port,
            counters: Arc::clone(&self.counters),
        });
        self.transport().hub().bind(binding);

        if let Ok(mut guard) = self.remote.lock() {
            *guard = Some((host.clone(), port));
        }
        let label = if host.is_empty() { "*" } else { &host };
        self.live.bind(format!("{label}:{port}"));

        // Nothing on the channel side notices a dead transport for `-R`, so a
        // slow check clears the record instead of reporting a phantom binding.
        let watch = Arc::clone(&self);
        track(
            &self.tasks,
            tokio::spawn(async move {
                while !watch.transport_closed() {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                watch.counters.active.store(0, Ordering::Relaxed);
                watch.live.unbind();
                watch.live.note("SSH 连接已断开，隧道已停止");
            }),
        );

        Ok(())
    }

    /// Current state, traffic and failures for the tunnel panel.
    pub fn status(&self) -> TunnelStatus {
        let bound = self.live.bound.lock().ok().and_then(|guard| guard.clone());
        let error = self.live.error.lock().ok().and_then(|guard| guard.clone());
        let state = if self.transport_closed() {
            "stopped"
        } else if bound.is_some() {
            "running"
        } else if error.is_some() {
            "error"
        } else {
            "stopped"
        };

        TunnelStatus {
            id: self.tunnel.id.clone(),
            definition: self.tunnel.clone(),
            state: state.to_string(),
            bound,
            active: self.counters.active.load(Ordering::Relaxed),
            served: self.counters.served.load(Ordering::Relaxed),
            failed: self.counters.failed.load(Ordering::Relaxed),
            bytes_up: self.counters.up.load(Ordering::Relaxed),
            bytes_down: self.counters.down.load(Ordering::Relaxed),
            error,
        }
    }

    pub fn status_for_start(&self, requested: &Tunnel) -> AppResult<TunnelStatus> {
        if !self.tunnel.same_endpoints(requested) {
            return Err(AppError::local_only("隧道仍使用旧配置，请停止后重新启动"));
        }
        Ok(self.status())
    }

    pub fn connection_id(&self) -> &str {
        &self.connection_id
    }

    pub fn is_running(&self) -> bool {
        !self.transport_closed()
            && self
                .live
                .bound
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
                .is_some()
    }

    /// Whether this record should be torn down when `dying` disappears.
    /// Failure records track the same owner without keeping the transport alive.
    pub fn dies_with(&self, dying: &Arc<Transport>) -> bool {
        self.owner.ptr_eq(&Arc::downgrade(dying))
    }

    /// Tears the forward down: releases the listener, drops in-flight relays
    /// and, for `-R`, asks the server to cancel its binding.
    pub async fn stop(&self) {
        let tasks = self.tasks.lock().map(|mut tasks| std::mem::take(&mut *tasks)).unwrap_or_default();
        for task in &tasks {
            task.abort();
        }
        // The old accept loop must release its port before a reconnect binds it.
        for task in tasks {
            let _ = task.await;
        }
        self.counters.active.store(0, Ordering::Relaxed);
        self.live.unbind();
        self.live.clear_error();

        if let Some((host, port)) = self
            .remote
            .lock()
            .ok()
            .and_then(|mut guard| guard.take())
        {
            self.transport().hub().unbind(port);
            let _ = self.transport().cancel_tcpip_forward(host, port).await;
        }

    }

    fn report_failure(&self, error: AppError) {
        self.counters.fail();
        if self.transport_closed() {
            self.live.note("SSH 连接已断开，隧道已停止");
        } else {
            self.live.note(error.message());
        }
    }
}

/// One accepted local connection: negotiate, open the channel, then relay.
async fn serve_connection(running: Arc<Running>, accepted: (TcpStream, SocketAddr)) {
    let (socket, peer) = accepted;
    forward_traffic(&running, socket, peer.port()).await;
}

async fn forward_traffic(running: &Arc<Running>, mut socket: TcpStream, peer_port: u16) {
    let socks = running.tunnel.kind == TunnelKind::Socks;
    let target = if socks {
        // A peer that connects and then says nothing must not hold a task and
        // an fd for the lifetime of the tunnel.
        match tokio::time::timeout(CONNECT_TIMEOUT, socks_handshake(&mut socket)).await {
            Ok(Ok(target)) => target,
            Ok(Err(error)) => {
                running.report_failure(error);
                return;
            }
            Err(_) => {
                running.report_failure(AppError::ssh_only("SOCKS 握手超时"));
                return;
            }
        }
    } else {
        (running.tunnel.dest_host.clone(), running.tunnel.dest_port)
    };

    let channel = match direct_stream(
        running.transport(),
        target.0.trim(),
        target.1,
        "127.0.0.1",
        u32::from(peer_port),
    )
    .await
    {
        Ok(channel) => channel,
        Err(error) => {
            if socks {
                socks_reply(&mut socket, 0x01).await;
            }
            running.report_failure(error);
            return;
        }
    };

    if socks {
        if let Err(error) = socks_ok(&mut socket).await {
            running.report_failure(error);
            return;
        }
    }

    running.counters.begin();
    relay(socket, channel, Arc::clone(&running.counters)).await;
    running.counters.end();
}

fn bind_failure(host: &str, port: u16, error: std::io::Error) -> AppError {
    if error.kind() == std::io::ErrorKind::AddrInUse {
        return AppError::local_only(format!("本地端口 {host}:{port} 已被占用，请换一个端口"));
    }
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        return AppError::local_only(format!(
            "本机不允许监听 {host}:{port}，1024 以下的端口需要管理员权限"
        ));
    }
    AppError::local(format!("监听 {host}:{port} 失败"), error)
}

fn forward_failure(host: &str, port: u32, error: russh::Error) -> AppError {
    let label = if host.is_empty() { "*" } else { host };
    let message = match &error {
        russh::Error::RequestDenied => format!(
            "服务器拒绝在 {label}:{port} 上监听，请确认 sshd 的 AllowTcpForwarding 与 GatewayPorts 设置"
        ),
        _ => format!("向服务器申请远程转发 {label}:{port} 失败"),
    };
    AppError::ssh(message, error)
}

/// Copies both directions until either side ends; a half-close is forwarded as
/// EOF so well-behaved peers finish cleanly.
async fn relay<C, S>(client: C, service: S, counters: Arc<Counters>)
where
    C: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut client_read, mut client_write) = tokio::io::split(client);
    let (mut service_read, mut service_write) = tokio::io::split(service);

    tokio::join!(
        pump(&mut client_read, &mut service_write, &counters.up),
        pump(&mut service_read, &mut client_write, &counters.down)
    );
}

async fn pump<R, W>(reader: R, writer: W, counter: &AtomicU64)
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buffer = vec![0u8; RELAY_CHUNK];
    pump_into(reader, writer, counter, &mut buffer).await
}

async fn pump_into<R, W>(mut reader: R, mut writer: W, counter: &AtomicU64, buffer: &mut [u8])
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    loop {
        let read = match reader.read(buffer).await {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        if writer.write_all(&buffer[..read]).await.is_err() {
            break;
        }
        counter.fetch_add(read as u64, Ordering::Relaxed);
    }
    let _ = writer.shutdown().await;
}

/// SOCKS5 greeting, then the request; the caller bounds the whole exchange.
async fn socks_handshake(socket: &mut TcpStream) -> AppResult<(String, u16)> {
    socks_greet(socket).await?;
    socks_request(socket).await
}

/// SOCKS5 greeting: no-auth only, which is all a tunnel proxy can offer.
async fn socks_greet(socket: &mut TcpStream) -> AppResult<()> {
    let mut header = [0u8; 2];
    if socket.read_exact(&mut header).await.is_err() {
        return Err(AppError::local_only("读取 SOCKS 握手失败"));
    }
    if header[0] != 5 {
        let _ = socket.write_all(&[5, 0x01]).await;
        // Close cleanly: a drop with the client's remaining bytes unread resets
        // the connection and loses the refusal just written.
        let _ = socket.shutdown().await;
        return Err(AppError::local_only("该客户端使用 SOCKS4，请把代理设置为 SOCKS5"));
    }

    let mut methods = vec![0u8; usize::from(header[1])];
    if !methods.is_empty() && socket.read_exact(&mut methods).await.is_err() {
        return Err(AppError::local_only("读取 SOCKS 认证方式失败"));
    }
    if !methods.contains(&0) {
        let _ = socket.write_all(&[5, 0xFF]).await;
        let _ = socket.shutdown().await;
        return Err(AppError::local_only("SOCKS 客户端要求认证，隧道只支持无认证"));
    }

    socket
        .write_all(&[5, 0])
        .await
        .map_err(|_| AppError::local_only("回运 SOCKS 认证方式失败"))
}

/// Reads a SOCKS5 request. Only CONNECT is served; the reply is written once
/// the channel is known to be up, so failures report the right code.
async fn socks_request(socket: &mut TcpStream) -> AppResult<(String, u16)> {
    let mut header = [0u8; 4];
    if socket.read_exact(&mut header).await.is_err() {
        return Err(AppError::local_only("读取 SOCKS 请求失败"));
    }
    if header[0] != 5 {
        socks_reply(socket, 0x01).await;
        return Err(AppError::local_only("SOCKS 请求版本无效"));
    }

    let target = match read_socks_address(socket, header[3]).await {
        Ok(target) => target,
        Err(error) => {
            socks_reply(socket, 0x08).await;
            return Err(AppError::local("SOCKS 请求的地址格式不受支持", error));
        }
    };

    if header[1] != 1 {
        socks_reply(socket, 0x07).await;
        return Err(AppError::local_only(
            "SOCKS 隧道只转发 TCP 连接，不支持端口绑定与 UDP",
        ));
    }

    Ok(target)
}

async fn read_socks_address(socket: &mut TcpStream, atyp: u8) -> Result<(String, u16), std::io::Error> {
    let host = match atyp {
        1 => {
            let mut octets = [0u8; 4];
            socket.read_exact(&mut octets).await?;
            format!("{}.{}.{}.{}", octets[0], octets[1], octets[2], octets[3])
        }
        3 => {
            let mut length = [0u8; 1];
            socket.read_exact(&mut length).await?;
            let size = usize::from(length[0]);
            if size == 0 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "empty hostname",
                ));
            }
            let mut name = vec![0u8; size];
            socket.read_exact(&mut name).await?;
            String::from_utf8_lossy(&name).into_owned()
        }
        4 => {
            let mut octets = [0u8; 16];
            socket.read_exact(&mut octets).await?;
            Ipv6Addr::from(octets).to_string()
        }
        other => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("unknown address type {other}"),
            ))
        }
    };

    let mut port = [0u8; 2];
    socket.read_exact(&mut port).await?;
    Ok((host, u16::from_be_bytes(port)))
}

async fn socks_reply(socket: &mut TcpStream, code: u8) {
    let _ = socket.write_all(&[5, code, 0, 1, 0, 0, 0, 0, 0, 0]).await;
    let _ = socket.shutdown().await;
}

async fn socks_ok(socket: &mut TcpStream) -> AppResult<()> {
    socket
        .write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
        .await
        .map_err(|_| AppError::local_only("回运 SOCKS 连接结果失败"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tunnel(kind: TunnelKind, listen_port: u16, dest_host: &str, dest_port: u16) -> Tunnel {
        Tunnel {
            id: "tk-1".to_string(),
            name: "测试".to_string(),
            kind,
            listen_host: "127.0.0.1".to_string(),
            listen_port,
            dest_host: dest_host.to_string(),
            dest_port,
            auto_start: false,
        }
    }

    #[test]
    fn endpoint_changes_require_a_restart_but_labels_do_not() {
        let current = tunnel(TunnelKind::Local, 8000, "first", 443);
        let mut edited = current.clone();
        edited.name = "renamed".into();
        edited.auto_start = true;
        assert!(current.same_endpoints(&edited));
        edited.dest_host = "second".into();
        assert!(!current.same_endpoints(&edited));
        assert!(!current.same_endpoints(&tunnel(TunnelKind::Local, 8000, "first", 80)));
        assert!(!current.same_endpoints(&tunnel(TunnelKind::Remote, 8000, "first", 443)));
    }

    #[test]
    fn a_fixed_port_reply_without_payload_still_counts() {
        // `-R 8080:…` succeeds with an empty reply.
        assert_eq!(bound_port(0, 8080), Some(8080));
        // `-R 0:…` succeeds with the port the server picked.
        assert_eq!(bound_port(54321, 0), Some(54321));
        assert_eq!(bound_port(0, 0), None);
    }

    #[test]
    fn maps_listen_hosts_per_direction() {
        assert_eq!(local_bind("*"), "0.0.0.0");
        // An empty local field stays on this machine: a blank SOCKS listener
        // must never be reachable from the network.
        assert_eq!(local_bind(""), "127.0.0.1");
        assert_eq!(local_bind("localhost"), "localhost");
        assert_eq!(remote_bind("*"), "");
        assert_eq!(remote_bind("0.0.0.0"), "");
        assert_eq!(remote_bind("localhost"), "localhost");
    }

    #[test]
    fn rejects_definitions_that_cannot_work() {
        assert!(validate(&tunnel(TunnelKind::Local, 0, "127.0.0.1", 80)).is_err());
        assert!(validate(&tunnel(TunnelKind::Socks, 0, "", 0)).is_err());
        assert!(validate(&tunnel(TunnelKind::Local, 8080, "", 80)).is_err());
        assert!(validate(&tunnel(TunnelKind::Remote, 8080, "127.0.0.1", 0)).is_err());
        assert!(validate(&tunnel(TunnelKind::Socks, 1080, "", 0)).is_ok());
        // `-R host:0` lets the server choose a port, so it is the one valid zero.
        assert!(validate(&tunnel(TunnelKind::Remote, 0, "127.0.0.1", 80)).is_ok());
    }

    #[tokio::test]
    async fn relay_moves_and_counts_both_directions() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 5];
            socket.read_exact(&mut request).await.unwrap();
            socket.write_all(&request).await.unwrap();
            let _ = socket.flush().await;
            let mut rest = Vec::new();
            let _ = socket.read_to_end(&mut rest).await;
        });

        let (mut app, relayed) = tokio::io::duplex(4096);
        let counters = Arc::new(Counters::default());
        let counted = Arc::clone(&counters);
        let service = TcpStream::connect(endpoint).await.unwrap();
        let task = tokio::spawn(async move { relay(relayed, service, counted).await });

        app.write_all(b"hello").await.unwrap();
        let mut reply = [0u8; 5];
        app.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"hello");

        app.shutdown().await.unwrap();
        task.await.unwrap();

        assert_eq!(counters.up.load(Ordering::Relaxed), 5);
        assert_eq!(counters.down.load(Ordering::Relaxed), 5);
        assert_eq!(counters.active.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn socks_greeting_selects_no_auth() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            (socks_greet(&mut socket).await, socket)
        });

        let mut client = TcpStream::connect(endpoint).await.unwrap();
        client.write_all(&[5, 2, 0, 2]).await.unwrap();
        let mut chosen = [0u8; 2];
        client.read_exact(&mut chosen).await.unwrap();
        assert_eq!(chosen, [5, 0]);
        server.await.unwrap().0.unwrap();
    }

    #[tokio::test]
    async fn socks_greeting_rejects_socks4() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socks_greet(&mut socket).await
        });

        let mut client = TcpStream::connect(endpoint).await.unwrap();
        client.write_all(&[4, 1]).await.unwrap();
        let mut reply = [0u8; 2];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply, [5, 1]);
        assert!(server.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn socks_request_parses_domain_ipv4_and_ipv6() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let first = socks_request(&mut socket).await.unwrap();
            let second = socks_request(&mut socket).await.unwrap();
            let third = socks_request(&mut socket).await.unwrap();
            let fourth = socks_request(&mut socket).await;
            (first, second, third, fourth)
        });

        let mut client = TcpStream::connect(endpoint).await.unwrap();
        // CONNECT example.com:8080
        client
            .write_all(&[5, 1, 0, 3, 11, b'e', b'x', b'a', b'm', b'p', b'l', b'e', b'.',
                        b'c', b'o', b'm', 0x1F, 0x90])
            .await
            .unwrap();
        // CONNECT 10.0.0.1:22
        client
            .write_all(&[5, 1, 0, 1, 10, 0, 0, 1, 0x00, 0x16])
            .await
            .unwrap();
        // CONNECT [::1]:443
        let mut v6 = vec![5u8, 1, 0, 4];
        v6.extend_from_slice(&Ipv6Addr::LOCALHOST.octets());
        v6.extend_from_slice(&443u16.to_be_bytes());
        client.write_all(&v6).await.unwrap();
        // UDP ASSOCIATE, which is refused
        client.write_all(&[5, 3, 0, 1, 127, 0, 0, 1, 0, 0]).await.unwrap();

        let (first, second, third, fourth) = server.await.unwrap();
        assert_eq!(first, ("example.com".to_string(), 8080));
        assert_eq!(second, ("10.0.0.1".to_string(), 22));
        assert_eq!(third, ("::1".to_string(), 443));
        assert!(fourth.is_err());

        let mut replies = [0u8; 10];
        client.read_exact(&mut replies).await.unwrap();
        assert_eq!(replies[1], 0x07, "UDP 请求应回运不支持该命令");
    }

    #[tokio::test]
    async fn occupied_ports_report_actionable_copy() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = listener.local_addr().unwrap();
        let error = TcpListener::bind((endpoint.ip().to_string().as_str(), endpoint.port()))
            .await
            .unwrap_err();
        let message = bind_failure(&endpoint.ip().to_string(), endpoint.port(), error).message();
        assert!(message.contains("已被占用"), "{message}");
    }
}
