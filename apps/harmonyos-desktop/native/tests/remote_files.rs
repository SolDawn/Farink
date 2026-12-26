use std::collections::HashMap;
use std::fs::Metadata;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use farink_native::TerminalService;
use russh::keys::{Algorithm, PrivateKey};
use russh::server::{self, Server as _, Session};
use russh::{Channel, ChannelId};
use russh_sftp::protocol::{Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, Packet, Status, StatusCode, Version};
use russh_sftp::server::{Handler, StatusReply};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const PASSWORD: &str = "ephemeral-password";

async fn request(service: &TerminalService, command: &str, args: Value) -> Value {
    let payload = json!({ "command": command, "args": args });
    let reply = tokio::time::timeout(Duration::from_secs(10), service.request(payload.to_string()))
        .await
        .unwrap_or_else(|_| panic!("Timed out in {command}"));
    serde_json::from_str(&reply).expect("JSON bridge response")
}

async fn value(service: &TerminalService, command: &str, args: Value) -> Value {
    let reply = request(service, command, args).await;
    assert_eq!(reply["ok"], true, "{command}: {reply}");
    reply["value"].clone()
}

// ---------------------------------------------------------------------------
// SFTP server backed by the real filesystem, enough for the panel and transfers.
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Sftp {
    files: HashMap<String, std::fs::File>,
    directories: HashMap<String, (PathBuf, Vec<File>, bool)>,
    next_handle: u64,
}

impl Sftp {
    fn handle(&mut self) -> String {
        self.next_handle += 1;
        format!("h{}", self.next_handle)
    }
}

fn io_error(error: std::io::Error) -> StatusReply {
    let code = match error.kind() {
        std::io::ErrorKind::NotFound => StatusCode::NoSuchFile,
        std::io::ErrorKind::PermissionDenied => StatusCode::PermissionDenied,
        _ => StatusCode::Failure,
    };
    code.with_message(error.to_string())
}

fn attrs(metadata: &Metadata) -> FileAttributes {
    FileAttributes::from(metadata)
}

// Simulate a socket on Windows too. File type flags must be compared exactly:
// a socket mode contains the regular-file bit as well.
fn path_attrs(path: &Path, metadata: &Metadata) -> FileAttributes {
    let mut attrs = attrs(metadata);
    if path.ends_with("server.sock") { attrs.permissions = Some(0o140600); }
    attrs
}

/// Windows canonical paths use `\\?\C:\...` with backslashes, which breaks the
/// `/` based directory splitting the client does when it builds a temp name.
fn forward_slashes(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    text.strip_prefix(r"\\?\").unwrap_or(&text).replace('\\', "/")
}

fn take_string(data: &[u8], cursor: &mut usize) -> Option<String> {
    let length = data.get(*cursor..*cursor + 4)?;
    let length = u32::from_be_bytes([length[0], length[1], length[2], length[3]]) as usize;
    *cursor += 4;
    let text = data.get(*cursor..*cursor + length)?;
    *cursor += length;
    String::from_utf8(text.to_vec()).ok()
}

impl Handler for Sftp {
    type Error = StatusReply;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported.into()
    }

    async fn init(&mut self, _: u32, _: HashMap<String, String>) -> Result<Version, Self::Error> {
        let mut extensions = HashMap::new();
        extensions.insert(String::from("posix-rename@openssh.com"), String::from("1"));
        Ok(Version { version: 3, extensions })
    }

    async fn extended(&mut self, id: u32, request: String, data: Vec<u8>) -> Result<Packet, Self::Error> {
        if request != "posix-rename@openssh.com" {
            return Err(StatusCode::OpUnsupported.into());
        }
        let mut cursor = 0;
        let from = take_string(&data, &mut cursor).ok_or_else(|| StatusCode::BadMessage.with_message("缺少源路径"))?;
        let to = take_string(&data, &mut cursor).ok_or_else(|| StatusCode::BadMessage.with_message("缺少目标路径"))?;
        std::fs::rename(&from, &to).map_err(io_error)?;
        Ok(Packet::Status(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: "en-US".into(),
        }))
    }

    async fn open(
        &mut self,
        id: u32,
        filename: String,
        pflags: OpenFlags,
        _: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        // Opening the source happens after the client picked its destination.
        // Simulate another workspace finishing a download in that interval.
        if filename.ends_with("/remote/race.txt") && pflags.contains(OpenFlags::READ) {
            let root = Path::new(&filename).parent().unwrap().parent().unwrap();
            std::fs::write(root.join("files/race.txt"), "other download").unwrap();
        }
        if filename.ends_with("/changed/short.txt") && pflags.contains(OpenFlags::READ) {
            std::fs::write(&filename, b"").unwrap();
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(pflags.contains(OpenFlags::READ));
        options.write(pflags.contains(OpenFlags::WRITE));
        options.append(pflags.contains(OpenFlags::APPEND));
        if pflags.contains(OpenFlags::EXCLUDE) {
            options.create_new(true);
        } else {
            options.create(pflags.contains(OpenFlags::CREATE));
        }
        options.truncate(pflags.contains(OpenFlags::TRUNCATE));
        let file = options.open(&filename).map_err(io_error)?;
        let handle = self.handle();
        self.files.insert(handle.clone(), file);
        Ok(Handle { id, handle })
    }

    async fn close(&mut self, id: u32, handle: String) -> Result<Status, Self::Error> {
        self.files.remove(&handle);
        self.directories.remove(&handle);
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: "en-US".into(),
        })
    }

    async fn read(&mut self, id: u32, handle: String, offset: u64, len: u32) -> Result<Data, Self::Error> {
        let file = self.files.get_mut(&handle).ok_or_else(|| StatusCode::Failure.with_message("未知句柄"))?;
        file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        let mut buffer = vec![0u8; len as usize];
        let read = file.read(&mut buffer).map_err(io_error)?;
        if read == 0 {
            return Err(StatusCode::Eof.into());
        }
        buffer.truncate(read);
        Ok(Data { id, data: buffer })
    }

    async fn write(&mut self, id: u32, handle: String, offset: u64, data: Vec<u8>) -> Result<Status, Self::Error> {
        let file = self.files.get_mut(&handle).ok_or_else(|| StatusCode::Failure.with_message("未知句柄"))?;
        file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        file.write_all(&data).map_err(io_error)?;
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: "en-US".into(),
        })
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        let metadata = std::fs::symlink_metadata(&path).map_err(io_error)?;
        Ok(Attrs { id, attrs: path_attrs(Path::new(&path), &metadata) })
    }

    async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        let metadata = std::fs::metadata(&path).map_err(io_error)?;
        Ok(Attrs { id, attrs: path_attrs(Path::new(&path), &metadata) })
    }

    async fn fstat(&mut self, id: u32, handle: String) -> Result<Attrs, Self::Error> {
        let file = self.files.get(&handle).ok_or_else(|| StatusCode::Failure.with_message("未知句柄"))?;
        let metadata = file.metadata().map_err(io_error)?;
        Ok(Attrs { id, attrs: attrs(&metadata) })
    }

    async fn setstat(&mut self, id: u32, path: String, attributes: FileAttributes) -> Result<Status, Self::Error> {
        if let Some(permissions) = attributes.permissions {
            set_mode(Path::new(&path), permissions)?;
        }
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: "en-US".into(),
        })
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, Self::Error> {
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(&path).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            let metadata = entry.metadata().map_err(io_error)?;
            entries.push(File::new(entry.file_name().to_string_lossy().into_owned(), path_attrs(&entry.path(), &metadata)));
        }
        let handle = self.handle();
        self.directories.insert(handle.clone(), (PathBuf::from(path), entries, false));
        Ok(Handle { id, handle })
    }

    async fn readdir(&mut self, id: u32, handle: String) -> Result<Name, Self::Error> {
        let (_, entries, sent) = self
            .directories
            .get_mut(&handle)
            .ok_or_else(|| StatusCode::Failure.with_message("未知句柄"))?;
        if *sent {
            return Err(StatusCode::Eof.into());
        }
        *sent = true;
        Ok(Name { id, files: std::mem::take(entries) })
    }

    async fn remove(&mut self, id: u32, filename: String) -> Result<Status, Self::Error> {
        std::fs::remove_file(&filename).map_err(io_error)?;
        Ok(Status { id, status_code: StatusCode::Ok, error_message: String::new(), language_tag: "en-US".into() })
    }

    async fn mkdir(&mut self, id: u32, path: String, _: FileAttributes) -> Result<Status, Self::Error> {
        std::fs::create_dir(&path).map_err(io_error)?;
        Ok(Status { id, status_code: StatusCode::Ok, error_message: String::new(), language_tag: "en-US".into() })
    }

    async fn rmdir(&mut self, id: u32, path: String) -> Result<Status, Self::Error> {
        std::fs::remove_dir(&path).map_err(io_error)?;
        Ok(Status { id, status_code: StatusCode::Ok, error_message: String::new(), language_tag: "en-US".into() })
    }

    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
        let resolved = std::fs::canonicalize(&path).map_err(io_error)?;
        Ok(Name { id, files: vec![File::dummy(forward_slashes(&resolved))] })
    }

    async fn rename(&mut self, id: u32, oldpath: String, newpath: String) -> Result<Status, Self::Error> {
        std::fs::rename(&oldpath, &newpath).map_err(io_error)?;
        Ok(Status { id, status_code: StatusCode::Ok, error_message: String::new(), language_tag: "en-US".into() })
    }
}

#[cfg(unix)]
fn set_mode(path: &Path, permissions: u32) -> Result<(), StatusReply> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(permissions & 0o777)).map_err(io_error)
}

#[cfg(windows)]
fn set_mode(path: &Path, permissions: u32) -> Result<(), StatusReply> {
    let readonly = permissions & 0o222 == 0;
    let mut current = std::fs::metadata(path).map_err(io_error)?.permissions();
    current.set_readonly(readonly);
    std::fs::set_permissions(path, current).map_err(io_error)
}

// ---------------------------------------------------------------------------
// SSH server
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct TestServer {
    // A workspace opens several SFTP channels at once, including the private
    // one `commit_remote` uses for the atomic overwrite extension.
    sftp_inputs: HashMap<ChannelId, tokio::sync::mpsc::UnboundedSender<Vec<u8>>>,
}

impl server::Server for TestServer {
    type Handler = Self;

    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl server::Handler for TestServer {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<server::Auth, Self::Error> {
        if user == "tester" && password == PASSWORD {
            Ok(server::Auth::Accept)
        } else {
            Ok(server::Auth::Reject { proceed_with_methods: None, partial_success: false })
        }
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
        _: &str,
        _: u32,
        _: u32,
        _: u32,
        _: u32,
        _: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)
    }

    async fn shell_request(&mut self, channel: ChannelId, session: &mut Session) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        session.data(channel, "$ ".as_bytes().to_vec())
    }

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if name != "sftp" {
            return session.channel_failure(channel);
        }
        session.channel_success(channel)?;
        let handle = session.handle();
        let (bridge, server_end) = tokio::io::duplex(256 * 1024);
        let (input, receiver) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        self.sftp_inputs.insert(channel, input);
        tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(bridge);
            tokio::spawn(async move {
                let mut receiver = receiver;
                while let Some(bytes) = receiver.recv().await {
                    if writer.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
            });
            tokio::spawn(async move {
                let mut buffer = vec![0u8; 32 * 1024];
                loop {
                    match reader.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            if handle.data(channel, buffer[..read].to_vec()).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
            russh_sftp::server::run(server_end, Sftp::default()).await;
        });
        Ok(())
    }

    async fn data(&mut self, channel: ChannelId, data: &[u8], session: &mut Session) -> Result<(), Self::Error> {
        if let Some(input) = self.sftp_inputs.get(&channel) {
            let _ = input.send(data.to_vec());
            return Ok(());
        }
        session.data(channel, data.to_vec())
    }
}

#[tokio::test]
async fn remote_files_and_transfers_over_real_sftp() {
    let dir = std::env::temp_dir().join(format!("farink-harmonyos-sftp-{}", uuid::Uuid::new_v4()));
    let remote = dir.join("remote");
    tokio::fs::create_dir_all(remote.join("nested")).await.unwrap();
    tokio::fs::write(remote.join("hello.txt"), b"hello").await.unwrap();
    tokio::fs::write(remote.join("nested").join("inner.txt"), b"inner").await.unwrap();
    let service = TerminalService::new(dir.to_string_lossy().into_owned());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut settings = server::Config::default();
    settings.keys = vec![PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()];
    settings.auth_rejection_time = Duration::ZERO;
    let config = Arc::new(settings);
    let server = tokio::spawn(async move { TestServer::default().run_on_socket(config, &listener).await.unwrap() });

    let connection = json!({
        "id": "sftp", "name": "SFTP", "host": "127.0.0.1", "port": port,
        "username": "tester", "group": "Default", "auth": "password"
    });
    let unknown = request(&service, "test_connection", json!({ "connection": connection, "secret": PASSWORD })).await;
    assert_eq!(unknown["error"]["code"], "hostKeyUnknown");
    value(&service, "trust_host_key", json!({
        "host": "127.0.0.1", "port": port, "fingerprint": unknown["error"]["actual"]
    })).await;
    value(&service, "save_connection", json!({ "connection": connection })).await;
    let workspace = value(&service, "create_terminal_workspace", json!({ "connectionId": "sftp" })).await;
    let opened = value(&service, "open_session", json!({
        "workspaceId": workspace, "secret": PASSWORD, "cols": 80, "rows": 24
    })).await;
    assert_eq!(opened["status"], "ok");
    // The file panel and transfers address the SSH transport, not the terminal.
    let session = opened["session"]["transportId"].clone();
    let session_args = |extra: Value| {
        let mut args = json!({ "sessionId": session });
        for (key, item) in extra.as_object().unwrap() {
            args[key] = item.clone();
        }
        args
    };
    let remote_path = |name: &str| forward_slashes(&remote.join(name));

    let listed = value(&service, "list_remote_dir", session_args(json!({ "path": remote_path("") }))).await;
    let names: Vec<_> = listed["entries"].as_array().unwrap().iter().map(|entry| entry["name"].as_str().unwrap().to_owned()).collect();
    assert!(names.contains(&"hello.txt".to_string()), "{listed}");
    assert!(names.contains(&"nested".to_string()), "{listed}");

    let read = value(&service, "read_remote_file", session_args(json!({ "path": remote_path("hello.txt") }))).await;
    assert_eq!(read["text"], "hello");
    let digest = value(&service, "remote_checksum", session_args(json!({
        "path": remote_path("hello.txt")
    }))).await;
    assert_eq!(digest, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");


    value(&service, "write_remote_file", session_args(json!({
        "path": remote_path("hello.txt"), "content": "hello again", "expectedContent": "hello"
    }))).await;
    assert_eq!(tokio::fs::read_to_string(remote.join("hello.txt")).await.unwrap(), "hello again");

    value(&service, "create_remote_dir", session_args(json!({ "path": remote_path("made") }))).await;
    assert!(remote.join("made").is_dir());

    value(&service, "rename_remote", session_args(json!({
        "path": remote_path("made"), "newPath": remote_path("renamed")
    }))).await;
    assert!(remote.join("renamed").is_dir());

    // 0o400 在 Windows 上映射为只读属性，在 Unix 上是 r--------。
    value(&service, "chmod_remote", session_args(json!({ "path": remote_path("hello.txt"), "mode": 0o400 }))).await;
    #[cfg(windows)]
    assert!(std::fs::metadata(remote.join("hello.txt")).unwrap().permissions().readonly());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(remote.join("hello.txt")).unwrap().permissions().mode() & 0o777, 0o400);
    }
    // 恢复可写，否则 Windows 上清理临时目录会失败。
    value(&service, "chmod_remote", session_args(json!({ "path": remote_path("hello.txt"), "mode": 0o644 }))).await;

    value(&service, "delete_remote", session_args(json!({ "path": remote_path("renamed") }))).await;
    assert!(!remote.join("renamed").exists());

    // 下载到本机授权目录，再上传回另一个远端位置。
    let local_dir = dir.join("files");
    let draft = json!({ "path": remote_path("copy.txt"), "content": "copy" });
    value(&service, "create_remote_text", session_args(draft.clone())).await;
    assert_eq!(request(&service, "create_remote_text", session_args(draft)).await["ok"], false);
    assert_eq!(tokio::fs::read(remote.join("copy.txt")).await.unwrap(), b"copy");
    let exported = value(&service, "export_draft", json!({
        "directory": local_dir, "name": "draft.txt", "content": "hello"
    })).await;
    assert_eq!(value(&service, "local_checksum", json!({ "path": exported })).await, digest);

    // The target was present at preview time, then removed before execution.
    let version = json!({ "size": 5, "modified": 12 });
    let download_missing = request(&service, "download_file", session_args(json!({
        "remotePath": remote_path("copy.txt"), "localDir": local_dir,
        "requestId": 81, "conflict": "overwrite", "expectedTarget": version
    }))).await;
    assert_eq!(download_missing["ok"], false);
    assert!(!local_dir.join("copy.txt").exists());
    let upload_missing = request(&service, "upload_file", session_args(json!({
        "localPath": exported, "remoteDir": remote_path(""),
        "requestId": 82, "conflict": "overwrite", "expectedTarget": version
    }))).await;
    assert_eq!(upload_missing["ok"], false);
    assert!(!remote.join("draft.txt").exists());
    tokio::fs::write(remote.join("server.sock"), b"not a file").await.unwrap();
    let listed = value(&service, "list_remote_dir", session_args(json!({ "path": remote_path("") }))).await;
    assert!(listed["entries"].as_array().unwrap().iter().any(|e|
        e["name"] == "server.sock" && e["kind"] == "special"));
    let special = request(&service, "download_file", session_args(json!({
        "remotePath": remote_path("server.sock"), "localDir": local_dir, "requestId": 85
    }))).await;
    assert_eq!(special["ok"], false);
    assert!(!local_dir.join("server.sock").exists());

    // Same size, same timestamp, different content since the preview.
    tokio::fs::write(remote.join("draft.txt"), b"other").await.unwrap();
    let modified = std::fs::metadata(remote.join("draft.txt")).unwrap().modified().unwrap()
        .duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    let stale_version = json!({ "size": 5, "modified": modified, "sha256": digest });
    let stale_upload = request(&service, "upload_file", session_args(json!({
        "localPath": exported, "remoteDir": remote_path(""),
        "requestId": 86, "conflict": "overwrite", "expectedTarget": stale_version
    }))).await;
    assert_eq!(stale_upload["ok"], false);
    assert_eq!(tokio::fs::read(remote.join("draft.txt")).await.unwrap(), b"other");
    let stale_download = request(&service, "download_file", session_args(json!({
        "remotePath": remote_path("draft.txt"), "localDir": local_dir,
        "requestId": 87, "conflict": "keepBoth", "expectedSource": stale_version
    }))).await;
    assert_eq!(stale_download["ok"], false);
    assert!(!local_dir.join("draft (2).txt").exists());

    // Simulate an interrupted directory transfer with an intact completed
    // child, a short one and a new child. Never publish stale extra entries.
    let token = uuid::Uuid::new_v4().to_string();
    let stage = format!(".farink-{token}.part");
    let staged = local_dir.join(&stage);
    let source = remote.join("resume-tree");
    tokio::fs::create_dir(&source).await.unwrap();
    tokio::fs::create_dir_all(source.join("inner/.farink-cache")).await.unwrap();
    tokio::fs::write(source.join("inner/.farink-cache/ignored"), b"ignored").await.unwrap();
    tokio::fs::write(source.join("inner").join(&stage), b"ignored").await.unwrap();
    tokio::fs::write(source.join("inner/normal.part"), b"keep").await.unwrap();
    tokio::fs::create_dir(&staged).await.unwrap();
    for name in ["done", "short", "new"] {
        tokio::fs::write(source.join(name), b"content").await.unwrap();
    }
    tokio::fs::write(staged.join("done"), b"content").await.unwrap();
    tokio::fs::write(staged.join("short"), b"con").await.unwrap();
    tokio::fs::write(staged.join("stale"), b"extra").await.unwrap();
    value(&service, "begin_transfer", json!({ "taskToken": token })).await;
    let resume = session_args(json!({
        "remotePath": remote_path("resume-tree"), "localDir": local_dir, "taskToken": token,
        "retrying": true, "requestId": 83, "conflict": "reject"
    }));
    assert_eq!(request(&service, "download_dir", resume.clone()).await["ok"], false);
    assert!(!local_dir.join("resume-tree").exists());
    assert!(staged.join("stale").exists());
    tokio::fs::remove_file(staged.join("stale")).await.unwrap();
    value(&service, "download_dir", resume).await;
    assert!(!staged.exists());
    let local_sub = local_dir.join("resume-tree/inner");
    assert!(!local_sub.join(".farink-cache").exists());
    assert!(!local_sub.join(&stage).exists());
    assert!(local_sub.join("normal.part").exists());
    tokio::fs::create_dir(local_sub.join(".farink-cache")).await.unwrap();
    tokio::fs::create_dir(local_sub.join(&stage)).await.unwrap();
    let upload_stage = remote.join("nested").join(&stage);
    tokio::fs::create_dir(&upload_stage).await.unwrap();
    tokio::fs::write(upload_stage.join("done"), b"content").await.unwrap();
    tokio::fs::write(upload_stage.join("short"), b"con").await.unwrap();
    value(&service, "upload_dir", session_args(json!({
        "localPath": local_dir.join("resume-tree"), "remoteDir": remote_path("nested"),
        "taskToken": token, "retrying": true, "requestId": 84, "conflict": "reject"
    }))).await;
    for name in ["done", "short", "new"] {
        assert_eq!(tokio::fs::read(remote.join("nested/resume-tree").join(name)).await.unwrap(), b"content");
    }
    assert!(!upload_stage.exists());
    let remote_sub = remote.join("nested/resume-tree/inner");
    assert!(!remote_sub.join(".farink-cache").exists());
    assert!(!remote_sub.join(&stage).exists());
    assert!(remote_sub.join("normal.part").exists());
    value(&service, "finish_transfer", json!({ "taskToken": token })).await;
    tokio::fs::remove_dir_all(remote.join("nested/resume-tree")).await.unwrap();
    let downloaded = value(&service, "download_file", session_args(json!({
        "remotePath": remote_path("hello.txt"), "localDir": local_dir.to_string_lossy(), "requestId": 1
    }))).await;
    assert_eq!(downloaded.as_str(), Some(local_dir.join("hello.txt").to_string_lossy().as_ref()));
    assert_eq!(tokio::fs::read_to_string(local_dir.join("hello.txt")).await.unwrap(), "hello again");

    // Exercise more files than the bounded listing queue can hold.
    let nested = remote.join("nested/sub");
    tokio::fs::create_dir_all(nested.join("empty"))
        .await
        .unwrap();
    for i in 0..40 {
        tokio::fs::write(nested.join(i.to_string()), vec![i; i as usize])
            .await
            .unwrap();
    }
    let payload = vec![42u8; 300_000];
    tokio::fs::write(nested.join("large"), &payload)
        .await
        .unwrap();
    value(
        &service,
        "download_dir",
        session_args(json!({
            "remotePath": remote_path("nested"), "localDir": local_dir.to_string_lossy(),
            "requestId": 32, "conflict": "reject"
        })),
    )
    .await;
    let copy = local_dir.join("nested/sub");
    assert!(copy.join("empty").is_dir());
    for i in 0..40 {
        assert_eq!(
            tokio::fs::read(copy.join(i.to_string())).await.unwrap(),
            vec![i; i as usize]
        );
    }
    assert_eq!(tokio::fs::read(copy.join("large")).await.unwrap(), payload);
    let sample = value(
        &service,
        "read_transfer_progress",
        json!({ "requestId": 32 }),
    )
    .await;
    assert_eq!(sample["done"], true);
    assert_eq!(
        tokio::fs::read(local_dir.join("nested/inner.txt"))
            .await
            .unwrap(),
        b"inner"
    );
    assert_eq!(sample["transferred"], 300785);
    assert_eq!(
        sample["directory"],
        json!({ "scanned": 42, "completed": 42, "scanning": false })
    );

    // One worker observes a truncated source while other workers are active.
    let changed = remote.join("changed");
    tokio::fs::create_dir(&changed).await.unwrap();
    tokio::fs::write(changed.join("short.txt"), b"before")
        .await
        .unwrap();
    for i in 0..30 {
        tokio::fs::write(changed.join(i.to_string()), &payload)
            .await
            .unwrap();
    }
    let interrupted = request(
        &service,
        "download_dir",
        session_args(json!({
            "remotePath": remote_path("changed"), "localDir": local_dir.to_string_lossy(),
            "requestId": 33, "conflict": "reject"
        })),
    )
    .await;
    assert_eq!(interrupted["ok"], false);
    assert!(!local_dir.join("changed").exists());
    assert!(!std::fs::read_dir(&local_dir).unwrap().any(|entry| entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .ends_with(".part")));

    tokio::fs::write(remote.join("race.txt"), "my download").await.unwrap();
    let conflict = request(&service, "download_file", session_args(json!({
        "remotePath": remote_path("race.txt"), "localDir": local_dir.to_string_lossy(),
        "requestId": 3, "conflict": "reject"
    }))).await;
    assert_eq!(conflict["ok"], false);
    assert_eq!(tokio::fs::read_to_string(local_dir.join("race.txt")).await.unwrap(), "other download");

    let folder = local_dir.join("project");
    tokio::fs::create_dir_all(folder.join("empty")).await.unwrap();
    tokio::fs::create_dir_all(folder.join(".git")).await.unwrap();
    tokio::fs::write(folder.join(".git/config"), b"private").await.unwrap();
    tokio::fs::write(folder.join("debug.log"), b"log").await.unwrap();
    for index in 0..7 {
        tokio::fs::write(folder.join(index.to_string()), vec![index; 1024]).await.unwrap();
    }
    value(&service, "upload_dir", session_args(json!({
        "localPath": folder.to_string_lossy(), "remoteDir": remote_path("nested"),
        "requestId": 34, "exclusions": [".git", "*.log"]
    }))).await;
    let uploaded = remote.join("nested/project");
    assert!(uploaded.join("empty").is_dir());
    assert!(!uploaded.join(".git").exists());
    assert!(!uploaded.join("debug.log").exists());
    for index in 0..7 {
        assert_eq!(tokio::fs::read(uploaded.join(index.to_string())).await.unwrap(), vec![index; 1024]);
    }

    tokio::fs::write(local_dir.join("upload.txt"), b"uploaded").await.unwrap();
    value(&service, "upload_file", session_args(json!({
        "localPath": local_dir.join("upload.txt").to_string_lossy(),
        "remoteDir": remote_path("nested"), "requestId": 2
    }))).await;
    assert_eq!(tokio::fs::read_to_string(remote.join("nested").join("upload.txt")).await.unwrap(), "uploaded");

    value(&service, "close_session", json!({ "sessionId": session })).await;
    value(&service, "shutdown", Value::Null).await;
    server.abort();
    tokio::fs::remove_dir_all(dir).await.ok();
}
