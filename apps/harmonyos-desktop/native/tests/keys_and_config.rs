use std::time::Duration;

use farink_native::TerminalService;
use serde_json::{json, Value};

async fn request(service: &TerminalService, command: &str, args: Value) -> Value {
    let payload = json!({ "command": command, "args": args });
    let reply = tokio::time::timeout(Duration::from_secs(20), service.request(payload.to_string()))
        .await
        .unwrap_or_else(|_| panic!("Timed out in {command}"));
    serde_json::from_str(&reply).expect("JSON bridge response")
}

async fn value(service: &TerminalService, command: &str, args: Value) -> Value {
    let reply = request(service, command, args).await;
    assert_eq!(reply["ok"], true, "{command}: {reply}");
    reply["value"].clone()
}

fn connection(id: &str) -> Value {
    json!({
        "id": id, "name": id, "host": "127.0.0.1", "port": 22,
        "username": "tester", "group": "Default", "auth": "password"
    })
}

#[tokio::test]
async fn key_pairs_are_generated_listed_imported_and_deleted() {
    let dir = std::env::temp_dir().join(format!("farink-harmonyos-keys-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&dir).await.unwrap();
    let service = TerminalService::new(dir.to_string_lossy().into_owned());
    let ssh = dir.join(".ssh");

    assert_eq!(value(&service, "list_key_pairs", Value::Null).await, json!([]));

    let generated = value(&service, "generate_key_pair", json!({
        "kind": "ed25519", "name": "id_farink", "comment": "farink@test", "passphrase": null
    }))
    .await;
    assert_eq!(generated["name"], "id_farink");
    assert_eq!(generated["algorithm"], "ssh-ed25519");
    assert_eq!(generated["comment"], "farink@test");
    assert_eq!(generated["protected"], false);
    assert!(generated["publicKey"].as_str().unwrap().starts_with("ssh-ed25519 "), "{generated}");
    assert!(generated["fingerprint"].as_str().unwrap().starts_with("SHA256:"), "{generated}");
    assert!(ssh.join("id_farink").is_file());
    assert!(ssh.join("id_farink.pub").is_file());

    let listed = value(&service, "list_key_pairs", Value::Null).await;
    let names: Vec<_> = listed.as_array().unwrap().iter().map(|key| key["name"].as_str().unwrap().to_owned()).collect();
    assert_eq!(names, vec!["id_farink".to_string()], "{listed}");

    // 生成的私钥必须能被同一套导入流程重新读取。
    let private = tokio::fs::read_to_string(ssh.join("id_farink")).await.unwrap();
    let imported = value(&service, "import_private_key", json!({ "name": "id_imported", "content": private })).await;
    assert_eq!(imported, "id_imported");
    let listed = value(&service, "list_key_pairs", Value::Null).await;
    assert_eq!(listed.as_array().unwrap().len(), 2, "{listed}");

    let duplicate = request(&service, "import_private_key", json!({ "name": "id_imported", "content": private })).await;
    assert_eq!(duplicate["ok"], false, "{duplicate}");

    let rejected = request(&service, "import_private_key", json!({ "name": "id_bad", "content": "not a key" })).await;
    assert_eq!(rejected["ok"], false, "{rejected}");
    assert!(!ssh.join("id_bad").exists(), "导入失败不应留下私钥文件");

    value(&service, "delete_key_pair", json!({ "name": "id_imported" })).await;
    assert!(!ssh.join("id_imported").exists());
    assert!(!ssh.join("id_imported.pub").exists());

    let missing = request(&service, "delete_key_pair", json!({ "name": "id_imported" })).await;
    assert_eq!(missing["ok"], false, "{missing}");

    let escaped = request(&service, "delete_key_pair", json!({ "name": "../id_farink" })).await;
    assert_eq!(escaped["ok"], false, "{escaped}");
    assert!(ssh.join("id_farink").is_file(), "越界名称不得删除已有密钥");

    value(&service, "shutdown", Value::Null).await;
    tokio::fs::remove_dir_all(dir).await.ok();
}

#[tokio::test]
async fn config_backup_round_trips_and_rejects_foreign_versions() {
    let dir = std::env::temp_dir().join(format!("farink-harmonyos-config-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&dir).await.unwrap();
    let service = TerminalService::new(dir.to_string_lossy().into_owned());

    value(&service, "save_connection", json!({ "connection": connection("alpha") })).await;
    let beta = value(&service, "save_connection", json!({ "connection": connection("beta") })).await;
    value(&service, "set_connection_favorite", json!({ "id": "alpha", "favorite": true })).await;

    let backup = value(&service, "export_config", json!({ "preferences": { "theme": "dark" } })).await;
    let backup = backup.as_str().expect("备份应是 JSON 文本").to_owned();
    let parsed: Value = serde_json::from_str(&backup).expect("备份应是合法 JSON");
    assert_eq!(parsed["version"], 1);
    assert_eq!(parsed["preferences"]["theme"], "dark");
    assert_eq!(parsed["connections"].as_array().unwrap().len(), 2, "{parsed}");

    // 备份里只应有连接定义，不能夹带密码或私钥内容。
    let text = backup.to_lowercase();
    assert!(!text.contains("password\":"), "{backup}");
    assert!(!text.contains("privatekey"), "{backup}");

    assert_eq!(value(&service, "delete_connection", json!({ "original": beta })).await, "removed");
    let remaining = value(&service, "list_connections", Value::Null).await;
    assert_eq!(remaining.as_array().unwrap().len(), 1, "{remaining}");

    // 导入只补回缺失的连接，已存在的 id 不会重复写入。
    let restored = value(&service, "import_config", json!({ "json": backup })).await;
    assert_eq!(restored, 1);
    let after = value(&service, "list_connections", Value::Null).await;
    let ids: Vec<_> = after.as_array().unwrap().iter().map(|item| item["id"].as_str().unwrap().to_owned()).collect();
    assert!(ids.contains(&"alpha".to_string()) && ids.contains(&"beta".to_string()), "{after}");

    let legacy = value(&service, "import_config", json!({ "json": json!([connection("gamma")]).to_string() })).await;
    assert_eq!(legacy, 1);

    let future = request(&service, "import_config", json!({
        "json": json!({ "version": 2, "connections": [], "preferences": {} }).to_string()
    }))
    .await;
    assert_eq!(future["ok"], false, "{future}");
    assert_eq!(future["error"]["message"], "不支持此备份版本");

    let malformed = request(&service, "import_config", json!({ "json": "{" })).await;
    assert_eq!(malformed["ok"], false, "{malformed}");

    value(&service, "shutdown", Value::Null).await;
    tokio::fs::remove_dir_all(dir).await.ok();
}
