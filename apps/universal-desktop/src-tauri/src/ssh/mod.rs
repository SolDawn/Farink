//! SSH transport boundary.
//!
//! `client` owns connection establishment, host-key verification and auth.
//! `jump` resolves `ProxyJump` chains, `tunnel` runs port forwards, `agent`
//! answers `-A` channels, `keys` covers the local `~/.ssh` keypair, and the
//! session, monitor and SFTP commands build on top of the shared handle.

pub mod client;
pub mod keys;
pub use farink_core::ssh::{jump, tunnel};

pub use client::{
    connect_and_auth, hop_is_ready, open_pty, AuthOutcome, ClientHandler, Transport,
};
