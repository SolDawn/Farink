use std::time::Duration;

use farink_native::TerminalService;
use serde_json::{json, Value};
use tokio::net::TcpListener;

async fn request(service: &TerminalService, command: &str, args: Value) -> Value {
    let payload = json!({ "command": command, "args": args });
    let reply = tokio::time::timeout(Duration::from_secs(6), service.request(payload.to_string()))
        .await
        .unwrap_or_else(|_| panic!("Timed out in {command}"));
    serde_json::from_str(&reply).expect("JSON bridge response")
}

fn free_port() -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

/// A peer that accepts TCP but never sends its SSH identification stalls the
/// dial for the whole connect timeout. Every other tunnel command must stay
/// usable while that happens.
#[tokio::test]
async fn a_stalled_tunnel_handshake_does_not_freeze_other_tunnel_commands() {
    let dir = std::env::temp_dir().join(format!("farink-tunnel-{}", uuid::Uuid::new_v4()));
    let service = TerminalService::new(dir.to_string_lossy().into_owned());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    let saved = request(
        &service,
        "save_connection",
        json!({
            "connection": {
                "id": "stalled", "name": "stalled", "host": "127.0.0.1", "port": port,
                "username": "tester", "auth": "agent", "group": "", "color": "",
                "tunnels": [{
                    "id": "t1", "name": "T1", "kind": "local", "listenHost": "127.0.0.1",
                    "listenPort": free_port(), "destHost": "127.0.0.1", "destPort": 80,
                    "autoStart": false
                }]
            },
            "original": Value::Null
        }),
    )
    .await;
    assert_eq!(saved["ok"], true, "{saved}");

    let dialing = service.request(
        json!({
            "command": "start_tunnel",
            "args": { "connectionId": "stalled", "tunnelId": "t1" }
        })
        .to_string(),
    );
    tokio::pin!(dialing);
    let (_peer, _) = tokio::select! {
        reply = &mut dialing => panic!("SSH 握手不该这么快结束：{reply}"),
        peer = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => {
            peer.expect("没有连上来").unwrap()
        }
    };

    let listed = tokio::time::timeout(
        Duration::from_secs(3),
        request(&service, "list_tunnels", json!({ "connectionId": "stalled" })),
    )
    .await
    .expect("list_tunnels 被卡住的握手冻住");
    assert_eq!(listed["ok"], true, "{listed}");
    assert_eq!(listed["value"].as_array().unwrap().len(), 0);

    tokio::fs::remove_dir_all(dir).await.ok();
}
