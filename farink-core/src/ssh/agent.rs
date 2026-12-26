//! SSH agent forwarding (`-A`).
//!
//! Once the server accepts the request, it opens an
//! `auth-agent@openssh.com` channel every time a remote program touches
//! `$SSH_AUTH_SOCK`. Such a channel carries the `ssh-agent` socket protocol —
//! a `uint32` length plus a payload — which Farink answers with the
//! identities it can sign for: the private key this connection authenticated
//! with, and the plain keys of a reachable local ssh-agent.
//!
//! The forwarded agent is read-only. Adding, removing or locking identities is
//! refused, because those are Farink's keys to use, not the remote's.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::Mutex as AsyncLock;

use russh::client::{Handle, Msg};
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::agent::AgentIdentity;
use russh::keys::signature::Signer;
use russh::keys::ssh_encoding::Encode;
use russh::keys::{HashAlg, PrivateKey, PublicKey};
use russh::{Channel, ChannelMsg, ChannelStream};

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::models::AgentStatus;
use super::client::ClientHandler;

/// Agent protocol message numbers, as OpenSSH defines them.
const FAILURE: u8 = 5;
const IDENTITIES_ANSWER: u8 = 12;
const SIGN_RESPONSE: u8 = 14;
const REQUEST_IDENTITIES: u8 = 11;
const SIGN_REQUEST: u8 = 13;

/// RSA signature hash the requester asked for, if any.
const RSA_SHA2_256: u32 = 2;
const RSA_SHA2_512: u32 = 4;

/// A frame bigger than any agent request is not worth allocating.
const MAX_FRAME: usize = 256 * 1024;
/// A wedged local agent must not stall a forwarded channel.
const LOCAL_TIMEOUT: Duration = Duration::from_secs(8);

/// The Windows service agent; elsewhere `SSH_AUTH_SOCK`.
#[cfg(windows)]
const LOCAL_AGENT_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";

/// An agent client whose transport differs per platform but not in type.
type LocalAgent = AgentClient<Box<dyn AgentStream + Send + Unpin>>;

/// One identity Farink holds the secret key for.
struct Held {
    blob: Vec<u8>,
    comment: String,
    key: Arc<PrivateKey>,
}

/// What a forwarded agent may sign with.
pub struct Keyring {
    held: Vec<Held>,
    /// Identities whose secret stays in the local agent, if one was reachable.
    /// Signing through it awaits a network round trip, so the lock is held
    /// across that await and must not be a synchronous one.
    local: Option<Arc<AsyncLock<LocalAgent>>>,
}

impl Keyring {
    fn is_empty(&self) -> bool {
        self.held.is_empty() && self.local.is_none()
    }
}

/// Collects everything worth forwarding for one connection.
pub async fn build(secret: Option<Arc<PrivateKey>>) -> Arc<Keyring> {
    Arc::new(Keyring {
        held: secret.as_ref().and_then(held_identity).into_iter().collect(),
        local: connect_local()
            .await
            .map(|agent| Arc::new(AsyncLock::new(agent))),
    })
}

/// Wire blob, label and secret of a key Farink can sign with.
fn held_identity(key: &Arc<PrivateKey>) -> Option<Held> {
    Some(Held {
        blob: blob_of(key.public_key())?,
        comment: comment_of(key.public_key()),
        key: Arc::clone(key),
    })
}

/// The blob a requester addresses a key by.
fn blob_of(key: &PublicKey) -> Option<Vec<u8>> {
    let mut blob = Vec::new();
    key.key_data().encode(&mut blob).ok()?;
    Some(blob)
}

fn comment_of(key: &PublicKey) -> String {
    let comment = key.comment().as_str_lossy().trim();
    if comment.is_empty() {
        key.algorithm().as_str().to_string()
    } else {
        comment.to_string()
    }
}

async fn connect_local() -> Option<LocalAgent> {
    #[cfg(windows)]
    let client = AgentClient::connect_named_pipe(LOCAL_AGENT_PIPE).await.ok()?;
    #[cfg(not(windows))]
    let client = AgentClient::connect_env().await.ok()?;
    Some(client.dynamic())
}

/// What the local agent holds, dropping certificates: signing with one means
/// presenting the certificate itself, which a forwarded channel never does.
async fn local_identities(agent: &Arc<AsyncLock<LocalAgent>>) -> Vec<(Vec<u8>, String)> {
    let listed = match tokio::time::timeout(LOCAL_TIMEOUT, agent.lock()).await {
        Err(_) => return Vec::new(),
        Ok(mut client) => {
            match tokio::time::timeout(LOCAL_TIMEOUT, client.request_identities())
                .await
                .ok()
            {
                Some(Ok(identities)) => identities,
                _ => return Vec::new(),
            }
        }
    };
    listed
        .iter()
        .filter_map(|identity| match identity {
            AgentIdentity::PublicKey { key, comment } => Some((blob_of(key)?, comment.clone())),
            AgentIdentity::Certificate { .. } => None,
        })
        .collect()
}

/// Every identity the requester is told about, without repeating a held key
/// the local agent also carries.
async fn identities(keyring: &Keyring) -> Vec<(Vec<u8>, String)> {
    let mut list: Vec<(Vec<u8>, String)> = keyring
        .held
        .iter()
        .map(|held| (held.blob.clone(), held.comment.clone()))
        .collect();
    if let Some(agent) = &keyring.local {
        for (blob, comment) in local_identities(agent).await {
            if !list.iter().any(|(held, _)| *held == blob) {
                list.push((blob, comment));
            }
        }
    }
    list
}

/// Signs with a key Farink keeps, honouring the hash an RSA requester asks
/// for; other algorithms ignore it.
fn sign_held(key: &PrivateKey, data: &[u8], hash: Option<HashAlg>) -> Option<Vec<u8>> {
    let signature = match key.key_data() {
        russh::keys::ssh_key::private::KeypairData::Rsa(rsa) => (rsa, hash).try_sign(data).ok()?,
        keypair => keypair.try_sign(data).ok()?,
    };
    encode_signature(&signature)
}

fn encode_signature(signature: &russh::keys::ssh_key::Signature) -> Option<Vec<u8>> {
    let mut blob = Vec::new();
    signature.encode(&mut blob).ok()?;
    Some(blob)
}

/// The hash an RSA requester asks for; other algorithms ignore the flags and
/// an absent flag set means the legacy SHA-1 signature.
fn requested_hash(flags: u32) -> Option<HashAlg> {
    if flags & RSA_SHA2_512 != 0 {
        Some(HashAlg::Sha512)
    } else if flags & RSA_SHA2_256 != 0 {
        Some(HashAlg::Sha256)
    } else {
        None
    }
}

async fn sign(keyring: &Keyring, blob: &[u8], data: &[u8], flags: u32) -> Option<Vec<u8>> {
    let hash = requested_hash(flags);

    if let Some(held) = keyring.held.iter().find(|held| held.blob == blob) {
        return sign_held(&held.key, data, hash);
    }

    let agent = keyring.local.as_ref()?;
    // The agent is the authority on what it can sign for, so a blob it does
    // not know comes back as a refusal rather than a guess.
    let public = russh::keys::key::parse_public_key(blob).ok()?;
    let mut client = tokio::time::timeout(LOCAL_TIMEOUT, agent.lock())
        .await
        .ok()?;
    let signature = tokio::time::timeout(
        LOCAL_TIMEOUT,
        client.sign_request_signature(&public, hash, data),
    )
    .await
    .ok()?
    .ok()?;
    encode_signature(&signature)
}

/// One answered request, as the payload of a reply frame.
async fn respond(keyring: &Keyring, request: &[u8]) -> Vec<u8> {
    let Some((&kind, fields)) = request.split_first() else {
        return vec![FAILURE];
    };
    match kind {
        REQUEST_IDENTITIES => {
            let list = identities(keyring).await;
            let mut out = vec![IDENTITIES_ANSWER];
            push_u32(&mut out, list.len() as u32);
            for (blob, comment) in list {
                push_bytes(&mut out, &blob);
                push_bytes(&mut out, comment.as_bytes());
            }
            out
        }
        SIGN_REQUEST => {
            let mut reader = fields;
            let blob = match (take_bytes(&mut reader), take_bytes(&mut reader)) {
                (Some(blob), Some(data)) => (blob, data),
                _ => return vec![FAILURE],
            };
            let flags = take_u32(&mut reader).unwrap_or(0);
            match sign(keyring, &blob.0, &blob.1, flags).await {
                Some(signature) => {
                    let mut out = vec![SIGN_RESPONSE];
                    push_bytes(&mut out, &signature);
                    out
                }
                None => vec![FAILURE],
            }
        }
        // Add, remove, lock, unlock and extensions are refused: this agent is
        // a view of Farink's keys, not a store the remote gets to edit.
        _ => vec![FAILURE],
    }
}

/// How the server took the `-A` request.
#[derive(Clone)]
enum Phase {
    /// The request is with the server.
    Pending,
    /// The server accepted and will open agent channels on demand.
    Accepted,
    /// The server said no, or never answered.
    Refused { reason: String },
}

/// Live `-A` state of one transport, plus the identities to serve.
pub struct Endpoint {
    keyring: OnceLock<Arc<Keyring>>,
    phase: Mutex<Phase>,
    /// Signatures handed out, so a user can see the forward is really used.
    signed: AtomicU64,
}

impl Endpoint {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            keyring: OnceLock::new(),
            phase: Mutex::new(Phase::Pending),
            signed: AtomicU64::new(0),
        })
    }

    fn set(&self, phase: Phase) {
        if let Ok(mut guard) = self.phase.lock() {
            *guard = phase;
        }
    }

    fn refuse(&self, keyring: Arc<Keyring>, reason: impl Into<String>) -> Option<Channel<Msg>> {
        let _ = self.keyring.set(keyring);
        self.set(Phase::Refused {
            reason: reason.into(),
        });
        None
    }

    /// The identities to serve, paired with the endpoint to count on, but only
    /// while the server has the request accepted.
    pub(crate) fn serving(self: &Arc<Self>) -> Option<(Arc<Keyring>, Arc<Self>)> {
        let keyring = self.keyring.get().cloned()?;
        if !self.is_accepted() {
            return None;
        }
        Some((keyring, Arc::clone(self)))
    }

    fn is_accepted(&self) -> bool {
        matches!(self.phase(), Some(Phase::Accepted))
    }

    fn phase(&self) -> Option<Phase> {
        Some(self.phase.lock().ok()?.clone())
    }

    pub fn status(&self) -> AgentStatus {
        let keyring = self.keyring.get();
        let (state, error) = match self.phase() {
            Some(Phase::Pending) | None => ("pending", None),
            Some(Phase::Accepted) => ("on", None),
            Some(Phase::Refused { reason }) => ("refused", Some(reason)),
        };
        AgentStatus {
            state: state.to_string(),
            identities: keyring.map_or(0, |keyring| keyring.held.len() as u32),
            // A reachable local agent adds identities we only learn on request.
            local_agent: keyring.is_some_and(|keyring| keyring.local.is_some()),
            signed: self.signed.load(Ordering::Relaxed),
            error,
        }
    }
}

/// Asks the server to forward, on a channel kept open for the transport:
/// sshd withdraws the agent as soon as the requesting channel closes.
pub async fn request(
    handle: &Handle<ClientHandler>,
    endpoint: &Arc<Endpoint>,
    secret: Option<Arc<PrivateKey>>,
) -> Option<Channel<Msg>> {
    let keyring = build(secret).await;
    if keyring.is_empty() {
        return endpoint.refuse(
            keyring,
            "没有可转发的身份：本连接用密码认证，本机也没有可用的 ssh-agent",
        );
    }

    let mut channel = match handle.channel_open_session().await {
        Ok(channel) => channel,
        Err(_) => {
            return endpoint.refuse(keyring, "打不开用于申请 Agent 转发的通道");
        }
    };

    if channel.agent_forward(true).await.is_err() {
        return endpoint.refuse(keyring, "发送 Agent 转发请求失败");
    }

    let accepted = tokio::time::timeout(LOCAL_TIMEOUT, wait_ack(&mut channel))
        .await
        .ok()
        .flatten();
    match accepted {
        Some(true) => {
            let _ = endpoint.keyring.set(keyring);
            endpoint.set(Phase::Accepted);
            Some(channel)
        }
        Some(false) => endpoint.refuse(
            keyring,
            "服务器拒绝了 Agent 转发请求（sshd 需开启 AllowAgentForwarding）",
        ),
        None => endpoint.refuse(keyring, "服务器没有回应 Agent 转发请求"),
    }
}

/// Reads the server's answer to the forwarding request.
async fn wait_ack(channel: &mut Channel<Msg>) -> Option<bool> {
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Success) => return Some(true),
            Some(ChannelMsg::Failure) => return Some(false),
            Some(ChannelMsg::Close) | None => return None,
            Some(_) => continue,
        }
    }
}

/// Serves one agent channel until the remote closes it.
pub async fn serve(
    mut stream: ChannelStream<Msg>,
    keyring: Arc<Keyring>,
    endpoint: Arc<Endpoint>,
) {
    let mut request = Vec::new();
    loop {
        request.clear();
        let mut header = [0u8; 4];
        if stream.read_exact(&mut header).await.is_err() {
            return;
        }
        let len = u32::from_be_bytes(header) as usize;
        if len > MAX_FRAME {
            return;
        }
        request.resize(len, 0);
        if stream.read_exact(&mut request).await.is_err() {
            return;
        }

        let payload = respond(&keyring, &request).await;
        let mut reply = Vec::with_capacity(payload.len() + 4);
        reply.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        reply.extend_from_slice(&payload);
        if stream.write_all(&reply).await.is_err() || stream.flush().await.is_err() {
            return;
        }
        if payload.first() == Some(&SIGN_RESPONSE) {
            endpoint.signed.fetch_add(1, Ordering::Relaxed);
        }
    }
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_be_bytes());
}

fn push_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    push_u32(out, bytes.len() as u32);
    out.extend_from_slice(bytes);
}

/// A length-prefixed field, capped by whatever is left in the frame.
fn take_bytes(reader: &mut &[u8]) -> Option<Vec<u8>> {
    let len = take_u32(reader)? as usize;
    if len > reader.len() {
        return None;
    }
    let bytes = reader[..len].to_vec();
    *reader = &reader[len..];
    Some(bytes)
}

fn take_u32(reader: &mut &[u8]) -> Option<u32> {
    let bytes = <[u8; 4]>::try_from(reader.get(..4)?).ok()?;
    *reader = &reader[4..];
    Some(u32::from_be_bytes(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    use russh::keys::ssh_encoding::Decode;
    use russh::keys::signature::Verifier;

    /// A second algorithm, so a blob the keyring does not hold is well formed.
    const FOREIGN_PUBLIC: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK2pr+Bfus1hvPof4Wb/plZCzSbqadHH0u+/f4ODtKnE";

    fn key() -> Arc<PrivateKey> {
        static KEY: std::sync::OnceLock<Arc<PrivateKey>> = std::sync::OnceLock::new();
        KEY.get_or_init(|| {
            let pair = russh::keys::ssh_key::private::RsaKeypair::random(&mut rand::rng(), 2048)
                .expect("generate ephemeral RSA test key");
            let mut identity = PrivateKey::from(pair);
            identity.set_comment("ephemeral-test-key");
            Arc::new(identity)
        })
        .clone()
    }

    fn keyring() -> Arc<Keyring> {
        Arc::new(Keyring {
            held: vec![held_identity(&key()).expect("identity")],
            local: None,
        })
    }

    fn held_blob() -> Vec<u8> {
        blob_of(key().public_key()).expect("blob")
    }

    fn sign_request(blob: &[u8], data: &[u8], flags: u32) -> Vec<u8> {
        let mut request = vec![SIGN_REQUEST];
        push_bytes(&mut request, blob);
        push_bytes(&mut request, data);
        push_u32(&mut request, flags);
        request
    }

    /// Pulls the signature out of a reply, failing loudly if it is not one.
    fn signature_of(reply: &[u8]) -> russh::keys::ssh_key::Signature {
        assert_eq!(reply.first(), Some(&SIGN_RESPONSE));
        let mut reader = &reply[1..];
        let bytes = take_bytes(&mut reader).expect("signature field");
        let mut decoder = russh::keys::ssh_encoding::Decoder::new(bytes.as_slice()).expect("signature data");
        russh::keys::ssh_key::Signature::decode(&mut decoder).expect("signature wire")
    }

    #[tokio::test]
    async fn lists_the_identity_it_holds() {
        let reply = respond(&keyring(), &[REQUEST_IDENTITIES]).await;
        assert_eq!(reply.first(), Some(&IDENTITIES_ANSWER));
        let mut reader = &reply[1..];
        assert_eq!(take_u32(&mut reader), Some(1));
        assert_eq!(take_bytes(&mut reader).expect("blob"), held_blob());
        assert_eq!(
            take_bytes(&mut reader).expect("comment"),
            b"ephemeral-test-key".to_vec()
        );
    }

    #[tokio::test]
    async fn an_empty_keyring_lists_nothing_rather_than_failing() {
        let empty = Arc::new(Keyring {
            held: Vec::new(),
            local: None,
        });
        let reply = respond(&empty, &[REQUEST_IDENTITIES]).await;
        assert_eq!(reply.first(), Some(&IDENTITIES_ANSWER));
        assert_eq!(take_u32(&mut &reply[1..]), Some(0));
    }

    #[tokio::test]
    async fn signs_with_the_hash_the_requester_asks_for() {
        let data = b"challenge for the forwarded agent";
        for (flags, algorithm) in [(RSA_SHA2_256, "rsa-sha2-256"), (RSA_SHA2_512, "rsa-sha2-512")] {
            let reply = respond(&keyring(), &sign_request(&held_blob(), data, flags)).await;
            let signature = signature_of(&reply);
            assert_eq!(signature.algorithm().as_str(), algorithm);
            Verifier::verify(key().public_key(), data, &signature)
                .expect("signature verifies");
        }
    }

    #[tokio::test]
    async fn refuses_a_key_it_cannot_sign_for() {
        let foreign = blob_of(
            &PublicKey::from_openssh(FOREIGN_PUBLIC).expect("foreign key"),
        )
        .expect("foreign blob");
        for blob in [foreign, vec![0u8; 32]] {
            let reply = respond(&keyring(), &sign_request(&blob, b"data", 0)).await;
            assert_eq!(reply, vec![FAILURE], "only the held key signs");
        }
    }

    #[tokio::test]
    async fn refuses_requests_that_are_not_whole_frames() {
        for request in [
            Vec::new(),
            vec![SIGN_REQUEST],
            vec![SIGN_REQUEST, 0, 0, 0],
            vec![SIGN_REQUEST, 0, 0, 0, 8, b'a'],
        ] {
            assert_eq!(
                respond(&keyring(), &request).await,
                vec![FAILURE],
                "truncated request {request:?}"
            );
        }
    }

    #[tokio::test]
    async fn refuses_to_change_what_the_agent_holds() {
        // ADD / REMOVE / REMOVE_ALL / LOCK / UNLOCK and the extensions.
        for kind in [17u8, 18, 19, 22, 23, 25, 27] {
            assert_eq!(
                respond(&keyring(), &[kind, 0, 0, 0, 1, b'x']).await,
                vec![FAILURE],
                "message {kind} must not be served"
            );
        }
    }

    #[test]
    fn requested_hash_follows_the_open_ssh_flag_set() {
        assert_eq!(requested_hash(0), None);
        assert_eq!(requested_hash(RSA_SHA2_256), Some(HashAlg::Sha256));
        assert_eq!(requested_hash(RSA_SHA2_512), Some(HashAlg::Sha512));
        assert_eq!(
            requested_hash(RSA_SHA2_256 | RSA_SHA2_512),
            Some(HashAlg::Sha512)
        );
    }

    #[test]
    fn fields_cannot_claim_more_bytes_than_the_frame_has() {
        let mut reader: &[u8] = &[0, 0, 0, 9, b'a'];
        assert_eq!(take_bytes(&mut reader), None);

        let mut short: &[u8] = &[0, 0, 0];
        assert_eq!(take_u32(&mut short), None);

        let mut full: &[u8] = &[0, 0, 1, 0];
        assert_eq!(take_u32(&mut full), Some(256));
        assert!(full.is_empty());
    }

    #[test]
    fn a_refused_forward_reports_why_and_serves_nothing() {
        let endpoint = Endpoint::new();
        assert!(endpoint.serving().is_none());
        assert_eq!(endpoint.status().state, "pending");

        endpoint.refuse(keyring(), "服务器拒绝了 Agent 转发请求");
        let status = endpoint.status();
        assert_eq!(status.state, "refused");
        assert_eq!(status.error.as_deref(), Some("服务器拒绝了 Agent 转发请求"));
        assert_eq!(status.identities, 1);
        assert!(!status.local_agent);
        assert!(endpoint.serving().is_none());
    }

    #[test]
    fn an_accepted_forward_serves_the_keyring() {
        let endpoint = Endpoint::new();
        let keyring = keyring();
        let _ = endpoint.keyring.set(Arc::clone(&keyring));
        endpoint.set(Phase::Accepted);

        assert_eq!(endpoint.status().state, "on");
        let (served, counted) = endpoint.serving().expect("serving while accepted");
        assert!(Arc::ptr_eq(&served, &keyring));
        counted.signed.fetch_add(1, Ordering::Relaxed);
        assert_eq!(endpoint.status().signed, 1);
    }
}
