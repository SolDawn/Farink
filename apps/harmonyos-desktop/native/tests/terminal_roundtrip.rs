use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
use std::time::Duration;

use farink_native::TerminalService;
use russh::keys::{Algorithm, PrivateKey, PublicKey};
use russh::server::{self, Server as _, Session};
use russh::{Channel, ChannelId, Pty};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::Notify;

const START_DIRECTORY: &str = "/srv/Team O'Brien";

#[tokio::test]
async fn dropped_files_stay_inside_authorized_roots() {
    let dir = std::env::temp_dir().join(format!("farink-drop-test-{}", uuid::Uuid::new_v4()));
    let service = TerminalService::new(dir.to_string_lossy().into_owned());
    let file = dir.join("files").join("Team O'Brien.txt");
    let folder = dir.join("files").join("folder");
    tokio::fs::create_dir_all(&folder).await.unwrap();
    tokio::fs::write(&file, b"hello").await.unwrap();
    let outside = dir.join("private.txt");
    tokio::fs::write(&outside, b"private").await.unwrap();
    let entries = value(&service, "inspect_local_drop", json!({ "paths": [
        file, folder, outside, dir.join("files/../private.txt"), dir.join("files/missing")
    ] })).await;
    assert_eq!(entries.as_array().unwrap().len(), 2);
    assert_eq!(entries[0]["name"], "Team O'Brien.txt");
    assert_eq!(entries[0]["size"], 5);
    assert_eq!(entries[0]["kind"], "file");
    assert_eq!(entries[1]["kind"], "dir");
    value(&service, "shutdown", Value::Null).await;
    tokio::fs::remove_dir_all(dir).await.unwrap();
}

#[derive(Clone, Default)]
struct TestServer {
    password_attempts: Arc<AtomicUsize>,
    size: (u32, u32),
    authorized_key: Option<PublicKey>,
    forward_port: Option<u16>,
    forwarding: Option<ChannelId>,
    forward_gate: Option<(Arc<Notify>, Arc<Notify>)>,
}

impl server::Server for TestServer {
    type Handler = Self;

    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        Self { size: (0, 0), ..self.clone() }
    }
}

impl server::Handler for TestServer {
    type Error = russh::Error;

    async fn tcpip_forward(
        &mut self,
        _: &str,
        _: &mut u32,
        _: &mut Session,
    ) -> Result<bool, Self::Error> {
        let Some((entered, release)) = &self.forward_gate else { return Ok(false) };
        entered.notify_one();
        release.notified().await;
        Ok(true)
    }

    async fn auth_password(
        &mut self,
        user: &str,
        password: &str,
    ) -> Result<server::Auth, Self::Error> {
        self.password_attempts.fetch_add(1, Ordering::SeqCst);
        Ok(if user == "tester" && password == "ephemeral-password" {
            server::Auth::Accept
        } else {
            server::Auth::reject()
        })
    }

    async fn auth_publickey(&mut self, user: &str, key: server::VerifiedPublicKey<'_>) -> Result<server::Auth, Self::Error> {
        Ok(if user == "tester" && self.authorized_key.as_ref().is_some_and(|allowed| allowed.key_data() == key.public_key.key_data()) {
            server::Auth::Accept
        } else {
            server::Auth::reject()
        })
    }

    async fn channel_open_direct_tcpip(
        &mut self, channel: Channel<server::Msg>, host: &str, port: u32, _: &str, _: u32,
        reply: server::ChannelOpenHandle, _: &mut Session,
    ) -> Result<(), Self::Error> {
        if host == "127.0.0.1" && self.forward_port.map(u32::from) == Some(port) {
            let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port as u16)).await?;
            self.forwarding = Some(channel.id());
            reply.accept().await;
            tokio::spawn(async move {
                let _ = tokio::io::copy_bidirectional(&mut socket, &mut channel.into_stream()).await;
            });
        }
        Ok(())
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        term: &str,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(term, "xterm-256color");
        self.size = (cols, rows);
        session.channel_success(channel)
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        session.data(channel, "欢迎\r\n$ ".as_bytes().to_vec())
    }

    async fn window_change_request(
        &mut self,
        _: ChannelId,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        self.size = (cols, rows);
        Ok(())
    }

    async fn exec_request(
        &mut self, channel: ChannelId, command: &[u8], session: &mut Session,
    ) -> Result<(), Self::Error> {
        use farink_core::terminal::shell_quote;
        let script = format!(r#"cd -- {}; exec "${{SHELL:-/bin/sh}}" -l"#, shell_quote(START_DIRECTORY));
        let expected = format!("/bin/sh -c {}", shell_quote(&script));
        if command == expected.as_bytes() {
            session.channel_success(channel)?;
            session.data(channel, format!("{START_DIRECTORY}\r\n$ ").into_bytes())
        } else {
            session.channel_failure(channel)
        }
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.forwarding == Some(channel) {
            return Ok(());
        }
        let output = match data {
            b"printf test\r" => "test\r\n$ ".to_string(),
            b"stty size\r" => format!("{} {}\r\n$ ", self.size.1, self.size.0),
            b"exit\r" => {
                session.data(channel, b"final output\r\n".to_vec())?;
                session.exit_status_request(channel, 0)?;
                return session.close(channel);
            }
            b"drop\r" => return session.disconnect(russh::Disconnect::ConnectionLost, "test link loss", "en"),
            _ => panic!("Unexpected terminal input: {data:?}"),
        };
        session.data(channel, output.into_bytes())
    }
}

async fn request(service: &TerminalService, command: &str, args: Value) -> Value {
    let payload = json!({ "command": command, "args": args });
    let reply = tokio::time::timeout(Duration::from_secs(6), service.request(payload.to_string()))
        .await
        .unwrap_or_else(|_| panic!("Timed out in {command}"));
    serde_json::from_str(&reply).expect("JSON bridge response")
}

async fn value(service: &TerminalService, command: &str, args: Value) -> Value {
    let reply = request(service, command, args).await;
    assert_eq!(reply["ok"], true, "{command}: {reply}");
    reply["value"].clone()
}

/// Reads terminal events the way the page does: every reply carries sequence
/// numbers, and the next call acknowledges what was applied.
async fn events(service: &TerminalService, session: &Value, acknowledged: Option<u64>) -> Value {
    value(
        service,
        "read_terminal_events",
        json!({ "sessionId": session, "acknowledged": acknowledged }),
    )
    .await["events"]
        .clone()
}

fn last_sequence(events: &Value) -> u64 {
    events
        .as_array()
        .and_then(|items| items.last())
        .map(|item| item["sequence"].as_u64().expect("sequence number"))
        .unwrap_or(0)
}

fn launch_server(mut server: TestServer, listener: TcpListener) -> tokio::task::JoinHandle<()> {
    let mut settings = server::Config::default();
    settings.keys = vec![PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()];
    settings.auth_rejection_time = Duration::ZERO;
    let config = Arc::new(settings);
    tokio::spawn(async move { server.run_on_socket(config, &listener).await.unwrap(); })
}

#[tokio::test]
async fn a_failed_tunnel_keeps_a_concurrent_background_start_connected() {
    let dir = std::env::temp_dir().join(format!("farink-harmonyos-tunnel-{}", uuid::Uuid::new_v4()));
    let service = TerminalService::new(dir.to_string_lossy().into_owned());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let server = launch_server(TestServer {
        forward_gate: Some((entered.clone(), release.clone())), ..Default::default()
    }, listener);
    let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let connection = json!({
        "id": "test", "name": "Test", "host": "127.0.0.1", "port": port,
        "username": "tester", "group": "Default", "auth": "password", "tunnels": [
            { "id": "pending", "name": "Pending remote", "kind": "remote",
              "listenHost": "127.0.0.1", "listenPort": 12345, "destHost": "127.0.0.1",
              "destPort": 80, "autoStart": false },
            { "id": "occupied", "name": "Occupied local", "kind": "local",
              "listenHost": "127.0.0.1", "listenPort": occupied.local_addr().unwrap().port(),
              "destHost": "127.0.0.1", "destPort": 80, "autoStart": false }
        ]
    });
    let probe = request(&service, "test_connection", json!({
        "connection": connection, "secret": "ephemeral-password"
    })).await;
    assert_eq!(probe["error"]["code"], "hostKeyUnknown", "{probe}");
    value(&service, "trust_host_key", json!({
        "host": "127.0.0.1", "port": port, "fingerprint": probe["error"]["actual"]
    })).await;
    value(&service, "save_connection", json!({ "connection": connection })).await;
    service.set_credential("test".into(), Some("ephemeral-password".into()));

    let slow = request(&service, "start_tunnel", json!({ "connectionId": "test", "tunnelId": "pending" }));
    tokio::pin!(slow);
    tokio::select! {
        reply = &mut slow => panic!("remote forward replied before being released: {reply}"),
        result = tokio::time::timeout(Duration::from_secs(3), entered.notified()) => result.unwrap(),
    }
    let failed = request(&service, "start_tunnel", json!({ "connectionId": "test", "tunnelId": "occupied" })).await;
    assert_eq!(failed["ok"], false, "{failed}");
    release.notify_one();
    let started = slow.await;
    assert_eq!(started["value"]["state"], "running", "{started}");
    let tunnels = value(&service, "list_tunnels", json!({ "connectionId": "test" })).await;
    assert!(tunnels.as_array().unwrap().iter().any(|tunnel| tunnel["state"] == "running"));

    value(&service, "shutdown", Value::Null).await;
    server.abort();
    tokio::fs::remove_dir_all(dir).await.unwrap();
}

#[tokio::test]
async fn private_key_with_saved_password_jump_and_migrated_connections() {
    let dir = std::env::temp_dir().join(format!("farink-harmonyos-advanced-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&dir).await.unwrap();
    let service = TerminalService::new(dir.to_string_lossy().into_owned());
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let name = value(&service, "import_private_key", json!({
        "name": "qa_key", "content": key.to_openssh(russh::keys::ssh_key::LineEnding::LF).unwrap().as_str()
    })).await;
    assert_eq!(name, "qa_key");
    assert_eq!(value(&service, "list_key_pairs", Value::Null).await[0]["name"], "qa_key");
    let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target_port = target_listener.local_addr().unwrap().port();
    let target = launch_server(TestServer {
        authorized_key: Some(key.public_key().clone()), ..Default::default()
    }, target_listener);
    let jump_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let jump_port = jump_listener.local_addr().unwrap().port();
    let jump = launch_server(TestServer {
        forward_port: Some(target_port), ..Default::default()
    }, jump_listener);
    let jump_connection = json!({
        "id": "hop", "name": "Hop", "host": "127.0.0.1", "port": jump_port,
        "username": "tester", "group": "Default", "auth": "password"
    });
    tokio::fs::write(dir.join("ssh.json"), json!({
        "connections": [jump_connection], "knownHosts": {}
    }).to_string()).await.unwrap();
    let plan = value(&service, "preview_ssh_migration", Value::Null).await;
    assert_eq!(plan[0]["id"], "hop");
    assert_eq!(value(&service, "migrate_ssh_connections", json!({ "choices": {"hop": "jump-host"} })).await, 1);
    assert_eq!(value(&service, "list_connections", Value::Null).await[0]["sshAlias"], "jump-host");
    let hop = value(&service, "list_connections", Value::Null).await[0].clone();
    let connection = value(&service, "save_connection", json!({ "connection": {
        "id": "target", "name": "Destination", "host": "127.0.0.1", "port": target_port,
        "username": "tester", "group": "Default", "auth": "privateKey", "keyName": "qa_key",
        "proxyJump": "jump-host"
    } })).await;
    value(&service, "delete_connection", json!({ "original": hop })).await;
    assert_eq!(value(&service, "list_connections", Value::Null).await.as_array().unwrap().len(), 1);
    for args in [json!({"connection": connection}), json!({"connectionId": "target"})] {
        let ids = value(&service, "connection_credential_ids", args).await;
        assert_eq!(ids, json!(["hop", "target"]));
    }
    service.set_credential("hop".into(), Some("ephemeral-password".into()));
    let planned = value(&service, "probe_jump_chain", json!({ "connection": connection })).await;
    assert_eq!(planned["hops"][0]["ready"], true);
    let probe = json!({ "connection": connection });
    for port in [jump_port, target_port] {
        let reply = request(&service, "test_connection", probe.clone()).await;
        assert_eq!(reply["error"]["code"], "hostKeyUnknown");
        assert_eq!(reply["error"]["port"], port);
        value(&service, "trust_host_key", json!({
            "host": "127.0.0.1", "port": port, "fingerprint": reply["error"]["actual"]
        })).await;
    }
    let verified = value(&service, "test_connection", probe).await;
    assert_eq!(verified["ok"], true);
    assert_eq!(verified["hops"], 1);
    // A rejected jump credential must prompt for the hop again, even when the
    // target uses a different authentication method. A retry carries each
    // secret to the account that requested it.
    service.set_credential("hop".into(), None);
    let workspace = value(&service, "create_terminal_workspace", json!({ "connectionId": "target" })).await;
    let args = |secret: &str| json!({ "workspaceId": workspace, "cols": 80, "rows": 24, "jumpSecrets": { "hop": secret } });
    let challenge = value(&service, "open_session", args("incorrect")).await;
    assert_eq!(challenge["target"], "hop");
    assert_eq!(challenge["address"], format!("tester@127.0.0.1:{jump_port}"));
    assert_eq!(value(&service, "open_session", args("ephemeral-password")).await["status"], "ok");
    value(&service, "shutdown", Value::Null).await;
    jump.abort();
    target.abort();
    tokio::fs::remove_dir_all(dir).await.unwrap();
}

#[tokio::test]
async fn password_terminal_over_real_ssh() {
    let dir = std::env::temp_dir().join(format!("farink-harmonyos-test-{}", uuid::Uuid::new_v4()));
    let service = TerminalService::new(dir.to_string_lossy().into_owned());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut settings = server::Config::default();
    settings.keys = vec![PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()];
    settings.auth_rejection_time = Duration::ZERO;
    let server_config = Arc::new(settings);
    let mut fixture = TestServer::default();
    let password_attempts = fixture.password_attempts.clone();
    let server = tokio::spawn(async move {
        fixture.run_on_socket(server_config, &listener)
            .await
            .unwrap();
    });

    let tunnel_socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tunnel_port = tunnel_socket.local_addr().unwrap().port();
    let connection = json!({
        "id": "test", "name": "Test", "host": "127.0.0.1", "port": port,
        "username": "tester", "group": "Default", "auth": "password",
        "tunnels": [{ "id": "manual", "name": "Manual SOCKS", "kind": "socks",
            "listenPort": tunnel_port, "autoStart": false }]
    });
    let test = |secret: Option<&str>| json!({ "connection": connection, "secret": secret });
    assert_eq!(
        value(&service, "test_connection", test(None)).await["secretKind"],
        "password"
    );
    let unknown = request(&service, "test_connection", test(Some("ephemeral-password"))).await;
    assert_eq!(unknown["error"]["code"], "hostKeyUnknown");
    let fingerprint = &unknown["error"]["actual"];
    assert!(fingerprint.as_str().unwrap().starts_with("SHA256:"));
    value(
        &service,
        "trust_host_key",
        json!({ "host": "127.0.0.1", "port": port, "fingerprint": fingerprint }),
    )
    .await;
    let rejected = value(&service, "test_connection", test(Some("incorrect"))).await;
    assert_eq!(rejected["ok"], false);
    assert!(rejected["error"].is_string());
    let accepted = value(&service, "test_connection", test(Some("ephemeral-password"))).await;
    assert_eq!(accepted["ok"], true);
    assert!(accepted["latency"].is_u64());
    assert_eq!(value(&service, "list_connections", Value::Null).await, json!([]));

    value(
        &service,
        "save_connection",
        json!({ "connection": connection }),
    )
    .await;
    let workspace = value(
        &service,
        "create_terminal_workspace",
        json!({ "connectionId": "test" }),
    )
    .await;
    let open = |secret: Option<&str>| json!({ "workspaceId": workspace, "cols": 100, "rows": 30, "secret": secret });
    assert_eq!(
        value(&service, "open_session", open(None)).await["status"],
        "secretRequired"
    );

    assert_eq!(
        value(&service, "open_session", open(Some("incorrect"))).await["status"],
        "secretRequired"
    );

    let opened = value(&service, "open_session", open(Some("ephemeral-password"))).await;
    assert_eq!(opened["status"], "ok");
    let session = &opened["session"]["id"];
    let greeting = events(&service, session, None).await;
    assert_eq!(greeting[0]["event"]["data"], "欢迎\r\n$ ");
    // A reply the page never acknowledged is replayed, not lost.
    let replay = events(&service, session, None).await;
    assert_eq!(replay[0]["sequence"], greeting[0]["sequence"]);
    assert_eq!(replay[0]["event"]["data"], "欢迎\r\n$ ");
    let mut seen = last_sequence(&greeting);

    let open_at = |directory| json!({
        "workspaceId": workspace, "cols": 100, "rows": 30, "initialDirectory": directory,
    });
    let opened_at = value(&service, "open_session", open_at(START_DIRECTORY)).await;
    let at_session = &opened_at["session"]["id"];
    assert_ne!(at_session, session);
    assert_eq!(opened_at["session"]["transportId"], opened["session"]["transportId"]);
    let at_output = events(&service, at_session, None).await;
    assert_eq!(at_output[0]["event"]["data"], format!("{START_DIRECTORY}\r\n$ "));
    value(&service, "close_session", json!({ "sessionId": at_session })).await;

    let denied = request(&service, "open_session", open_at("/denied")).await;
    assert_eq!(denied["ok"], false);
    assert!(denied["error"]["message"].as_str().unwrap().contains("在指定目录启动 shell 失败"));

    value(
        &service,
        "write_stdin",
        json!({ "sessionId": session, "data": "printf test\r" }),
    )
    .await;
    let output = events(&service, session, Some(seen)).await;
    // Acknowledged events are never repeated.
    assert!(output[0]["sequence"].as_u64().unwrap() > seen);
    assert_eq!(output[0]["event"]["data"], "test\r\n$ ");
    seen = last_sequence(&output);

    value(
        &service,
        "resize_pty",
        json!({ "sessionId": session, "cols": 132, "rows": 41 }),
    )
    .await;
    value(
        &service,
        "write_stdin",
        json!({ "sessionId": session, "data": "stty size\r" }),
    )
    .await;
    let resized = events(&service, session, Some(seen)).await;
    assert_eq!(resized[0]["event"]["data"], "41 132\r\n$ ");
    seen = last_sequence(&resized);

    value(
        &service,
        "write_stdin",
        json!({ "sessionId": session, "data": "exit\r" }),
    )
    .await;
    let mut final_output = String::new();
    loop {
        let batch = events(&service, session, Some(seen)).await;
        // Simulate a bridge reply lost before being applied by the page.
        assert_eq!(events(&service, session, Some(seen)).await, batch);
        seen = last_sequence(&batch);
        for event in batch.as_array().unwrap() {
            if let Some(data) = event["event"]["data"].as_str() {
                final_output.push_str(data);
            }
        }
        let last = &batch[batch.as_array().unwrap().len() - 1]["event"];
        if last["type"] == "closed" {
            assert_eq!(last["dropped"], false);
            break;
        }
    }
    assert_eq!(final_output, "final output\r\n");
    value(&service, "close_session", json!({ "sessionId": session })).await;
    let released = request(&service, "read_terminal_events", json!({ "sessionId": session })).await;
    assert_eq!(released["ok"], false);

    let reused = value(&service, "open_session", open(None)).await;
    assert_eq!(reused["status"], "ok");
    let reused_id = &reused["session"]["id"];
    let transport = &opened["session"]["transportId"];
    assert_eq!(reused["session"]["transportId"], *transport);
    let link_args = |sequence: u64| json!({ "workspaceId": workspace, "sequence": sequence });
    let monitor_args = json!({ "sessionId": transport, "generation": 1, "sequence": 0 });
    value(&service, "start_monitor", json!({
        "sessionId": transport, "generation": 1, "metrics": ["cpu"], "background": false
    })).await;
    assert_eq!(value(&service, "read_monitor", monitor_args.clone()).await["status"], "sample");

    let before_close = value(&service, "read_workspace_link", link_args(0)).await;
    assert_eq!(before_close["link"]["id"], *transport);
    value(&service, "close_session", json!({ "sessionId": reused_id })).await;
    let after_close = value(&service, "read_workspace_link", link_args(0)).await;
    assert_eq!(after_close["link"]["id"], *transport);
    assert_eq!(value(&service, "read_monitor", monitor_args.clone()).await["status"], "sample");

    let replacement = value(&service, "open_session", open(None)).await;
    assert_eq!(replacement["session"]["transportId"], *transport);
    let replacement_id = &replacement["session"]["id"];
    let drained = events(&service, replacement_id, None).await;

    let edited_socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let edited_port = edited_socket.local_addr().unwrap().port();
    let saved = value(&service, "list_connections", Value::Null).await[0].clone();
    let mut updated = saved.clone();
    updated["tunnels"][0]["listenPort"] = json!(edited_port);
    value(&service, "save_connection", json!({ "connection": updated, "original": saved })).await;
    drop(edited_socket);
    let tunnel = json!({ "workspaceId": workspace, "connectionId": "test", "tunnelId": "manual" });
    let started = value(&service, "start_tunnel", tunnel.clone()).await;
    assert_eq!(started["state"], "running");
    assert_eq!(started["bound"], format!("127.0.0.1:{edited_port}"));
    let scope = json!({ "workspaceId": workspace, "connectionId": "test" });
    // Edits must not interrupt live clients or report the new port as active.
    let before = value(&service, "list_connections", Value::Null).await[0].clone();
    let mut change = before.clone();
    let another = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let new_port = another.local_addr().unwrap().port();
    change["tunnels"][0]["listenPort"] = json!(new_port);
    let saved = value(&service, "save_connection", json!({ "connection": change, "original": before })).await;
    let live = value(&service, "list_tunnels", scope.clone()).await;
    assert_eq!(live[0]["definition"]["listenPort"], edited_port);
    assert_eq!(live[0]["state"], "running");
    assert_eq!(request(&service, "start_tunnel", tunnel.clone()).await["ok"], false);
    value(&service, "stop_tunnel", tunnel.clone()).await;
    drop(another);
    let restarted = value(&service, "start_tunnel", tunnel.clone()).await;
    assert_eq!(restarted["bound"], format!("127.0.0.1:{new_port}"));
    assert_eq!(restarted["definition"]["listenPort"], new_port);
    value(&service, "stop_tunnel", tunnel.clone()).await;
    value(&service, "save_connection", json!({ "connection": before, "original": saved })).await;
    value(&service, "start_tunnel", tunnel.clone()).await;
    let original = value(&service, "list_connections", Value::Null).await[0].clone();
    let mut edited = original.clone();
    edited["username"] = json!("different-user");
    edited["tunnels"][0]["id"] = json!("only-b");
    edited["tunnels"][0]["listenPort"] = json!(tunnel_port);
    value(&service, "save_connection", json!({ "connection": edited, "original": original })).await;
    let only_b = json!({ "workspaceId": workspace, "connectionId": "test", "tunnelId": "only-b" });
    assert_eq!(request(&service, "start_tunnel", only_b.clone()).await["ok"], false);
    assert_eq!(value(&service, "list_tunnels", scope.clone()).await[0]["state"], "running");
    value(&service, "stop_tunnel", tunnel.clone()).await;
    assert_eq!(value(&service, "start_tunnel", tunnel.clone()).await["bound"], started["bound"]);
    drop(tunnel_socket);
    value(&service, "write_stdin", json!({ "sessionId": replacement_id, "data": "drop\r" })).await;
    let events = events(&service, replacement_id, Some(last_sequence(&drained))).await;
    assert_eq!(events.as_array().unwrap().last().unwrap()["event"]["dropped"], true);
    let mut sequence = after_close["sequence"].as_u64().unwrap();
    loop {
        let update = value(&service, "read_workspace_link", link_args(sequence)).await;
        sequence = update["sequence"].as_u64().unwrap();
        if update["link"].is_null() { break; }
    }
    assert_eq!(value(&service, "read_monitor", monitor_args).await["status"], "stopped");

    // Editing the same saved ID must neither redirect the reconnect nor
    // allow the old workspace to overwrite the new account's saved secret.
    let offline = request(&service, "start_tunnel", only_b).await;
    assert_eq!(offline["ok"], false);
    assert!(offline["error"]["message"].as_str().unwrap().contains("已断开"), "{offline}");
    let credential_scope = json!({ "workspaceId": workspace, "connectionId": "test" });
    assert_eq!(value(&service, "workspace_credential_current", credential_scope).await, false);
    let stale = request(&service, "create_terminal_workspace",
        json!({ "connectionId": "test", "expectedConnection": original })).await;
    assert_eq!(stale["ok"], false);
    service.set_credential("test".into(), Some("different-account-password".into()));
    let attempts_before = password_attempts.load(Ordering::SeqCst);
    let old_challenge = value(&service, "open_session", open(None)).await;
    assert_eq!(password_attempts.load(Ordering::SeqCst), attempts_before, "old workspace sent replacement credentials");
    assert_eq!(old_challenge["address"], format!("tester@127.0.0.1:{port}"));
    let reconnected = value(&service, "open_session", open(Some("ephemeral-password"))).await;
    assert_eq!(reconnected["status"], "ok");
    let reconnected_id = &reconnected["session"]["id"];
    let reconnected_link = value(&service, "read_workspace_link", link_args(sequence)).await;
    assert_eq!(reconnected_link["link"]["id"], reconnected["session"]["transportId"]);
    assert_ne!(reconnected_link["link"]["id"], *transport);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let statuses = value(&service, "list_tunnels", scope.clone()).await;
            if statuses[0]["state"] == "running" {
                assert_eq!(statuses[0]["bound"], started["bound"]);
                break;
            }
            assert_ne!(statuses[0]["state"], "error", "{statuses}");
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }).await.expect("manual tunnel did not recover");
    value(&service, "stop_tunnel", tunnel).await;

    value(
        &service,
        "close_terminal_workspace",
        json!({ "workspaceId": workspace }),
    )
    .await;
    let stopped = request(
        &service,
        "write_stdin",
        json!({ "sessionId": reconnected_id, "data": "stty size\r" }),
    )
    .await;
    assert_eq!(stopped["ok"], false);

    let settings = tokio::fs::read_to_string(dir.join("ssh.json"))
        .await
        .unwrap();
    assert!(!settings.contains("ephemeral-password"));
    assert!(settings.contains(fingerprint.as_str().unwrap()));
    value(&service, "shutdown", Value::Null).await;
    server.abort();
    tokio::fs::remove_dir_all(dir).await.unwrap();
}
