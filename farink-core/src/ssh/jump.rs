//! Jump-host (`ProxyJump`) chain resolution.
//!
//! `Connection.proxy_jump` is a comma or newline separated list, so `a,b` means
//! "through a, then through b". A token may name a saved connection (id, name or
//! `user@host[:port]`) or be a bare address; a bare address authenticates with
//! the local ssh-agent and falls back to the default private keys.

use crate::error::{AppError, AppResult};
use crate::models::{AuthMethod, Connection, OpenSessionResponse};

/// Nested jump definitions are followed, but a chain this long is a mistake.
const MAX_HOPS: usize = 8;

/// A hop plus whether it came from a saved connection.
pub struct Hop {
    pub connection: Connection,
    /// A bare address has no stored credentials, so it must authenticate from
    /// the agent or the default keys.
    pub inline: bool,
}

/// Authentication follows the route selected when the workspace was opened.
pub struct WorkspaceRoute {
    pub connection: Connection,
    pub hops: Vec<Hop>,
    tunnels: std::sync::Mutex<Vec<crate::models::Tunnel>>,
    pub(super) stored: tokio::sync::OnceCell<std::collections::HashMap<String, String>>,
}

impl WorkspaceRoute {
    pub fn resolve(
        id: &str,
        registry: &[Connection],
        expected: Option<&Connection>,
    ) -> AppResult<Self> {
        let connection = registry.iter().find(|c| c.id == id).ok_or(AppError::ConnectionNotFound)?;
        if expected.is_some_and(|c| c.host != connection.host || c.port != connection.port
            || c.username != connection.username || c.proxy_jump != connection.proxy_jump)
        {
            return Err(AppError::local_only("连接目标已更改，请刷新连接列表后重试"));
        }
        Ok(Self {
            connection: connection.clone(),
            hops: chain(connection, registry)?,
            tunnels: std::sync::Mutex::new(connection.tunnels.clone()),
            stored: Default::default(),
        })
    }

    pub fn credential_current(&self, id: &str, registry: &[Connection]) -> bool {
        let Ok(current) = Self::resolve(&self.connection.id, registry, Some(&self.connection)) else {
            return false;
        };
        let matches = |a: &Connection, b: &Connection| {
            a.id == b.id && a.username == b.username && a.host == b.host && a.port == b.port
        };
        (id == self.connection.id || self.hops.iter().any(|h| h.connection.id == id))
            && self.hops.len() == current.hops.len()
            && self.hops.iter().zip(&current.hops).all(|(a, b)| matches(&a.connection, &b.connection))
    }

    /// Keep edits made for this route, even if its saved ID is later reassigned.
    pub fn tunnel_connection(&self, registry: &[Connection]) -> Connection {
        let mut pinned = self.connection.clone();
        let mut tunnels = self.tunnels.lock().unwrap_or_else(|error| error.into_inner());
        if self.credential_current(&pinned.id, registry) {
            if let Some(current) = registry.iter().find(|item| item.id == pinned.id) {
                tunnels.clone_from(&current.tunnels);
            }
        }
        pinned.tunnels.clone_from(&tunnels);
        pinned
    }

    pub fn credential_request(&self, kind: &str, target: Option<String>) -> OpenSessionResponse {
        let host = target.as_ref()
            .and_then(|id| self.hops.iter().find(|hop| hop.connection.id == *id))
            .map(|hop| &hop.connection)
            .unwrap_or(&self.connection);
        let address = if host.host.contains(':') && !host.host.starts_with('[') {
            format!("{}@[{}]:{}", host.username, host.host, host.port)
        } else {
            format!("{}@{}:{}", host.username, host.host, host.port)
        };
        OpenSessionResponse::SecretRequired { kind: kind.into(), target, address: Some(address) }
    }
}

pub fn split(spec: &str) -> Vec<&str> {
    spec.split(['\n', ','])
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .collect()
}

pub fn alias_override(token: &str) -> (&str, Option<&str>, Option<u16>) {
    let address = token.trim().trim_start_matches("ssh://");
    let (user, endpoint) = address.rsplit_once('@').map_or((None, address), |(user, endpoint)| (Some(user), endpoint));
    match endpoint.rsplit_once(':') {
        Some((alias, port)) if !alias.contains(':') => match port.parse::<u16>() {
            Ok(port) if port != 0 => (alias, user, Some(port)),
            _ => (endpoint, user, None),
        },
        _ => (endpoint, user, None),
    }
}

/// The `user@host:port` identity used for cycle detection and display.
pub fn address(connection: &Connection) -> String {
    if connection.port == 22 {
        format!("{}@{}", connection.username, connection.host)
    } else {
        format!("{}@{}:{}", connection.username, connection.host, connection.port)
    }
}

fn same_address(connection: &Connection, token: &str) -> bool {
    let token = token.trim().trim_start_matches("ssh://").to_ascii_lowercase();
    let full = address(connection).to_ascii_lowercase();
    let host = if connection.port == 22 {
        connection.host.to_ascii_lowercase()
    } else {
        format!("{}:{}", connection.host, connection.port).to_ascii_lowercase()
    };
    token == full || token == host || token == connection.host.to_ascii_lowercase()
}

fn default_username() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "root".to_string())
}

/// `[[user@]host][:port]`, tolerating bracketed IPv6 literals.
fn parse_inline(token: &str) -> (String, String, u16) {
    let text = token.trim().trim_start_matches("ssh://");
    let (username, rest) = match text.split_once('@') {
        Some((username, rest)) => (username.to_string(), rest),
        None => (default_username(), text),
    };

    let (host, port) = if let Some(stripped) = rest.strip_prefix('[') {
        match stripped.split_once(']') {
            Some((inner, tail)) => {
                let port = tail
                    .trim_start_matches(':')
                    .parse()
                    .unwrap_or(22u16);
                (inner.to_string(), port)
            }
            None => (rest.trim_end_matches(']').to_string(), 22),
        }
    } else if rest.matches(':').count() > 1 {
        // Unbracketed IPv6 — the colons belong to the address.
        (rest.to_string(), 22)
    } else if let Some((host, tail)) = rest.rsplit_once(':') {
        match tail.parse::<u16>() {
            Ok(port) => (host.to_string(), port),
            Err(_) => (rest.to_string(), 22),
        }
    } else {
        (rest.to_string(), 22)
    };

    let username = if username.is_empty() {
        default_username()
    } else {
        username
    };
    (username, host, port)
}

fn inline_connection(token: &str) -> Hop {
    let (username, host, port) = parse_inline(token);
    Hop {
        connection: Connection {
            id: format!("inline:{username}@{host}:{port}"),
            ssh_alias: None,
            name: format!("{username}@{host}"),
            host,
            port,
            username,
            auth: AuthMethod::Agent,
            key_name: None,
            identity_files: Vec::new(),
            ssh_password_allowed: true,
            ssh_agent_allowed: true,
            ssh_default_keys: true,
            ssh_config_issue: None,
            group: String::new(),
            color: String::new(),
            favorite: false,
            keepalive: 30,
            status: String::new(),
            last_used: String::new(),
            note: None,
            proxy_jump: None,
            tunnels: Vec::new(),
            agent_forward: false,
            system: None,
        },
        inline: true,
    }
}

fn resolve(token: &str, registry: &[Connection]) -> Hop {
    let trimmed = token.trim();
    let (alias, user, port) = alias_override(trimmed);
    if let Some(found) = registry.iter().find(|item| {
        item.ssh_alias.as_deref().is_some_and(|name| name.eq_ignore_ascii_case(alias))
    }) {
        let mut connection = found.clone();
        if let Some(user) = user {
            if user != connection.username {
                connection.id = format!("{}@{user}", connection.id);
            }
            connection.username = user.to_string();
        }
        if let Some(port) = port {
            if port != connection.port { connection.id = format!("{}:{port}", connection.id); }
            connection.port = port;
        }
        return Hop { connection, inline: false };
    }
    if let Some(found) = registry
        .iter()
        .find(|item| item.id == trimmed || item.name == trimmed || same_address(item, trimmed))
    {
        return Hop {
            connection: found.clone(),
            inline: false,
        };
    }
    inline_connection(trimmed)
}

/// Hops in dial order, outermost first.
pub fn chain(target: &Connection, registry: &[Connection]) -> AppResult<Vec<Hop>> {
    let mut visiting = vec![address(target).to_ascii_lowercase()];
    let mut hops = Vec::new();
    build(target, registry, &mut visiting, &mut hops)?;
    Ok(hops)
}

fn build(
    connection: &Connection,
    registry: &[Connection],
    visiting: &mut Vec<String>,
    hops: &mut Vec<Hop>,
) -> AppResult<()> {
    for token in split(connection.proxy_jump.as_deref().unwrap_or_default()) {
        let hop = resolve(token, registry);
        let identity = address(&hop.connection).to_ascii_lowercase();
        if visiting.contains(&identity) {
            return Err(AppError::local_only(format!(
                "跳板链中出现循环或重复的跳板机：{}",
                address(&hop.connection)
            )));
        }
        if visiting.len() > MAX_HOPS {
            return Err(AppError::local_only(format!(
                "跳板链最多支持 {MAX_HOPS} 级，请在跳板机上单独建立连接"
            )));
        }
        visiting.push(identity);
        build(&hop.connection, registry, visiting, hops)?;
        hops.push(hop);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection(id: &str, name: &str, host: &str, port: u16, user: &str) -> Connection {
        Connection {
            id: id.to_string(),
            ssh_alias: None,
            name: name.to_string(),
            host: host.to_string(),
            port,
            username: user.to_string(),
            auth: AuthMethod::PrivateKey,
            key_name: None,
            identity_files: Vec::new(),
            ssh_password_allowed: true,
            ssh_agent_allowed: true,
            ssh_default_keys: true,
            ssh_config_issue: None,
            group: String::new(),
            color: String::new(),
            favorite: false,
            keepalive: 30,
            status: String::new(),
            last_used: String::new(),
            note: None,
            proxy_jump: None,
            tunnels: Vec::new(),
            agent_forward: false,
            system: None,
        }
    }

    fn registry() -> Vec<Connection> {
        vec![
            connection("jump1", "边缘跳板", "203.0.113.1", 22, "ops"),
            connection("jump2", "内网网关", "10.0.0.9", 2222, "root"),
        ]
    }

    #[test]
    fn resolves_by_id_name_and_address() {
        let registry = registry();
        let mut target = connection("web", "业务机", "192.168.1.10", 22, "app");
        target.proxy_jump = Some("jump1,内网网关".to_string());
        let hops = chain(&target, &registry).unwrap();
        assert_eq!(hops.len(), 2);
        assert!(!hops[0].inline);
        assert_eq!(hops[0].connection.id, "jump1");
        assert_eq!(hops[1].connection.id, "jump2");

        let mut target = connection("web", "业务机", "192.168.1.10", 22, "app");
        target.proxy_jump = Some("ops@203.0.113.1,10.0.0.9:2222".to_string());
        let hops = chain(&target, &registry).unwrap();
        assert_eq!(hops.len(), 2);
        assert!(hops.iter().all(|hop| !hop.inline));
    }

    #[test]
    fn orders_hops_outermost_first() {
        let mut registry = registry();
        registry[0].proxy_jump = Some("jump2".to_string());
        let mut target = connection("web", "业务机", "192.168.1.10", 22, "app");
        target.proxy_jump = Some("jump1".to_string());
        let hops = chain(&target, &registry).unwrap();
        assert_eq!(hops.len(), 2);
        assert_eq!(hops[0].connection.id, "jump2");
        assert_eq!(hops[1].connection.id, "jump1");
    }

    #[test]
    fn workspace_keeps_nested_jump_accounts_and_scopes_credentials_to_their_endpoint() {
        let mut registry = registry();
        registry[0].ssh_alias = Some("edge".into());
        registry[0].proxy_jump = Some("jump2".into());
        let mut target = connection("web", "web", "2001:db8::9", 22, "app");
        target.proxy_jump = Some("ops@edge:2200".into());
        registry.push(target.clone());
        let route = WorkspaceRoute::resolve("web", &registry, Some(&target)).unwrap();
        assert_eq!(route.hops[0].connection.id, "jump2");
        assert_eq!(route.hops[1].connection.id, "jump1:2200");
        assert!(route.credential_current("jump1:2200", &registry));
        assert!(!route.credential_current("jump1", &registry));
        let prompt = serde_json::to_value(route.credential_request("password", None)).unwrap();
        assert_eq!(prompt["address"], "app@[2001:db8::9]:22");

        registry[1].host = "different-gateway".into();
        assert!(!route.credential_current("web", &registry));
        assert!(!route.credential_current("jump2", &registry));
        assert_eq!(route.hops[0].connection.host, "10.0.0.9");
    }

    #[test]
    fn rejects_cycles_and_self_jumps() {
        let mut registry = registry();
        registry[0].proxy_jump = Some("jump2".to_string());
        registry[1].proxy_jump = Some("jump1".to_string());
        let mut target = connection("web", "业务机", "192.168.1.10", 22, "app");
        target.proxy_jump = Some("jump1".to_string());
        assert!(chain(&target, &registry).is_err());

        let mut looped = connection("web", "业务机", "192.168.1.10", 22, "app");
        looped.proxy_jump = Some("app@192.168.1.10".to_string());
        assert!(chain(&looped, &registry).is_err());
    }

    #[test]
    fn parses_inline_addresses() {
        let registry = registry();
        let mut target = connection("web", "业务机", "192.168.1.10", 22, "app");
        target.proxy_jump = Some("bob@10.1.1.1:2201".to_string());
        let hops = chain(&target, &registry).unwrap();
        assert_eq!(hops.len(), 1);
        assert!(hops[0].inline);
        assert_eq!(hops[0].connection.username, "bob");
        assert_eq!(hops[0].connection.host, "10.1.1.1");
        assert_eq!(hops[0].connection.port, 2201);
    }

    #[test]
    fn keeps_unbracketed_ipv6_as_a_host() {
        let hop = inline_connection("deploy@fe80::1%eth0");
        assert_eq!(hop.connection.host, "fe80::1%eth0");
        assert_eq!(hop.connection.port, 22);

        let hop = inline_connection("[::1]:2222");
        assert_eq!(hop.connection.host, "::1");
        assert_eq!(hop.connection.port, 2222);
    }

    #[test]
    fn empty_definition_has_no_hops() {
        let registry = registry();
        let target = connection("web", "业务机", "192.168.1.10", 22, "app");
        assert!(chain(&target, &registry).unwrap().is_empty());
    }
}
