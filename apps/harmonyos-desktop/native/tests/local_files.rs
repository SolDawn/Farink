use std::time::Duration;

use farink_native::TerminalService;
use serde_json::{json, Value};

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

async fn rejected(service: &TerminalService, command: &str, args: Value) {
    let reply = request(service, command, args).await;
    assert_eq!(reply["ok"], false, "{command} should be refused: {reply}");
}

#[tokio::test]
async fn local_edits_stay_inside_the_authorized_roots() {
    let dir = std::env::temp_dir().join(format!("farink-local-files-{}", uuid::Uuid::new_v4()));
    let service = TerminalService::new(dir.to_string_lossy().into_owned());
    let files = dir.join("files");
    tokio::fs::create_dir_all(&files).await.unwrap();
    let outside = dir.join("private");
    tokio::fs::create_dir_all(&outside).await.unwrap();
    tokio::fs::write(outside.join("secret.txt"), b"secret").await.unwrap();

    let roots = value(&service, "list_local_roots", Value::Null).await;
    assert_eq!(roots.as_array().unwrap().len(), 1);
    assert_eq!(roots[0]["kind"], "home");

    // `..` never resolves to a path the user authorized, and neither does a
    // path that merely sits next to the root.
    for path in [
        files.join("..").join("private"),
        outside.clone(),
        dir.clone(),
        outside.join("secret.txt"),
    ] {
        let path = path.to_string_lossy().into_owned();
        rejected(&service, "list_local_dir", json!({ "path": path })).await;
        rejected(&service, "read_local_file", json!({ "path": path })).await;
        rejected(&service, "create_local_dir", json!({ "path": path })).await;
        rejected(&service, "delete_local", json!({ "path": path })).await;
        rejected(&service, "rename_local", json!({ "path": path, "newPath": files.join("moved") }))
            .await;
    }
    assert_eq!(tokio::fs::read(outside.join("secret.txt")).await.unwrap(), b"secret");

    // The root itself is readable but never editable.
    value(&service, "list_local_dir", json!({ "path": files })).await;
    rejected(&service, "delete_local", json!({ "path": files })).await;
    rejected(&service, "rename_local", json!({ "path": files, "newPath": dir.join("renamed") }))
        .await;

    value(&service, "create_local_dir", json!({ "path": files.join("logs") })).await;
    tokio::fs::write(files.join("logs").join("a.txt"), b"hello").await.unwrap();
    let listing = value(&service, "list_local_dir", json!({ "path": files.join("logs") })).await;
    assert_eq!(listing["entries"][0]["name"], "a.txt");
    assert_eq!(
        value(&service, "read_local_file", json!({ "path": files.join("logs").join("a.txt") }))
            .await["text"],
        "hello"
    );
    value(
        &service,
        "rename_local",
        json!({ "path": files.join("logs"), "newPath": files.join("journal") }),
    )
    .await;
    assert!(files.join("journal").join("a.txt").exists());
    value(&service, "delete_local", json!({ "path": files.join("journal") })).await;
    assert!(!files.join("journal").exists());

    value(&service, "shutdown", Value::Null).await;
    tokio::fs::remove_dir_all(dir).await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn a_symlink_cannot_walk_out_of_the_authorized_roots() {
    let dir = std::env::temp_dir().join(format!("farink-local-link-{}", uuid::Uuid::new_v4()));
    let service = TerminalService::new(dir.to_string_lossy().into_owned());
    let files = dir.join("files");
    tokio::fs::create_dir_all(&files).await.unwrap();
    let outside = dir.join("private");
    tokio::fs::create_dir_all(&outside).await.unwrap();
    tokio::fs::write(outside.join("secret.txt"), b"secret").await.unwrap();
    tokio::fs::symlink(&outside, files.join("escape")).await.unwrap();

    rejected(&service, "list_local_dir", json!({ "path": files.join("escape") })).await;
    rejected(&service, "read_local_file", json!({ "path": files.join("escape/secret.txt") })).await;

    value(&service, "shutdown", Value::Null).await;
    tokio::fs::remove_dir_all(dir).await.unwrap();
}

#[tokio::test]
async fn an_authorized_public_root_is_readable_but_still_protected() {
    let dir = std::env::temp_dir().join(format!("farink-local-public-{}", uuid::Uuid::new_v4()));
    let service = TerminalService::new(dir.to_string_lossy().into_owned());
    let shared = dir.join("shared");
    tokio::fs::create_dir_all(&shared).await.unwrap();
    tokio::fs::write(shared.join("note.txt"), b"note").await.unwrap();
    service.set_local_roots(
        json!([{ "name": "共享", "path": shared, "kind": "public" }]).to_string(),
    );

    let roots = value(&service, "list_local_roots", Value::Null).await;
    assert_eq!(roots.as_array().unwrap().len(), 2);
    let listing = value(&service, "list_local_dir", json!({ "path": shared })).await;
    assert_eq!(listing["entries"][0]["name"], "note.txt");
    // A public root is still a root: the panel must not be able to rename or
    // delete the whole directory the user granted.
    assert_eq!(listing["parent"], Value::Null);
    rejected(&service, "delete_local", json!({ "path": shared })).await;

    value(&service, "shutdown", Value::Null).await;
    tokio::fs::remove_dir_all(dir).await.unwrap();
}
