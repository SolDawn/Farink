use std::sync::{Arc, Mutex as SyncMutex};
use std::time::{Duration, Instant};

use farink_core::models::{DirectoryFilter, LiveFileCursor, MonitorSnapshot};
use farink_core::monitor::{self, Cursor, Plan, FIRST_SAMPLE_DELAY, SAMPLE_INTERVAL};
use farink_core::remote_fs;
use farink_core::ssh::client::Transport as SshTransport;
use russh_sftp::client::SftpSession;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch, Mutex};
use tokio::time::{sleep, timeout};

use crate::{Failure, Result};

pub struct Transport {
    pub id: String,
    pub connection_id: String,
    pub handle: Arc<SshTransport>,
    pub workspace_closed: watch::Receiver<bool>,
    pub monitor: SyncMutex<Subscriptions>,
    pub(crate) sftp: Mutex<Option<Arc<SftpSession>>>,
}

pub enum FileOp {
    List(Option<String>, bool),
    Preview(String, Option<u64>),
    Segment(String, Option<u64>, Option<u64>),
    LivePreview(String, Option<LiveFileCursor>),
    Checksum(String),
    Properties(String),
    ReadMode(String),
    Search(String, String, DirectoryFilter),
    CreateDir(String),
    CreateText(String, String),
    Rename(String, String),
    Delete(String),
    Chmod(String, u32),
    Write(String, String, String),
}

impl Transport {
    pub fn new(
        id: String,
        connection_id: String,
        handle: Arc<SshTransport>,
        workspace_closed: watch::Receiver<bool>,
    ) -> Self {
        Self {
            id,
            connection_id,
            handle,
            workspace_closed,
            monitor: SyncMutex::default(),
            sftp: Mutex::default(),
        }
    }

    pub fn is_live(&self) -> bool {
        !*self.workspace_closed.borrow() && !self.handle.is_closed()
    }

    async fn sftp(&self, failed: Option<&Arc<SftpSession>>) -> Result<Arc<SftpSession>> {
        let mut current = self.sftp.lock().await;
        if let Some(active) = current.as_ref() {
            if failed.is_none_or(|failed| !Arc::ptr_eq(active, failed)) {
                return Ok(active.clone());
            }
        }
        if let Some(previous) = current.take() {
            let _ = timeout(Duration::from_secs(1), previous.close()).await;
        }
        let session = Arc::new(remote_fs::open(&self.handle).await.map_err(Failure::new)?);
        session.set_timeout(8);
        *current = Some(session.clone());
        Ok(session)
    }

    pub async fn files(&self, operation: FileOp) -> Result<Value> {
        timeout(Duration::from_secs(28), self.run_file_op(operation))
            .await
            .map_err(|_| Failure::new("远程文件操作超时，请刷新后确认结果"))?
    }

    async fn run_file_op(&self, operation: FileOp) -> Result<Value> {
        // A search can time out while READDIR still holds a server handle. Its
        // own SFTP channel releases that handle without disturbing the file tree.
        let sftp = if matches!(operation, FileOp::Search(..)) {
            Arc::new(remote_fs::open(&self.handle).await.map_err(Failure::new)?)
        } else {
            self.sftp(None).await?
        };
        match operation {
            FileOp::List(path, resolve) => {
                let result = match remote_fs::read_dir(&sftp, path.as_deref(), resolve).await {
                    Err(error) if remote_fs::interrupted(&error) => {
                        let replacement = self.sftp(Some(&sftp)).await?;
                        remote_fs::read_dir(&replacement, path.as_deref(), resolve).await
                    }
                    result => result,
                };
                Ok(json!(result.map_err(|error| Failure::new(format!(
                    "读取远程目录失败：{error}"
                )))?))
            }
            FileOp::Preview(path, limit) => {
                let limit = remote_fs::preview_limit(limit);
                let result = match remote_fs::preview(&sftp, &path, limit).await {
                    Err(error) if remote_fs::interrupted(&error) => {
                        let replacement = self.sftp(Some(&sftp)).await?;
                        remote_fs::preview(&replacement, &path, limit).await
                    }
                    result => result,
                };
                Ok(json!(result.map_err(|error| Failure::new(format!(
                    "读取远程文件失败：{error}"
                )))?))
            }
            FileOp::Segment(path, start, end) => {
                let result = match remote_fs::preview_segment(&sftp, &path, start, end).await {
                    Err(error) if remote_fs::interrupted(&error) => {
                        let replacement = self.sftp(Some(&sftp)).await?;
                        remote_fs::preview_segment(&replacement, &path, start, end).await
                    }
                    result => result,
                };
                Ok(json!(result.map_err(|error| Failure::new(format!("读取文件片段失败：{error}")))?))
            }
            FileOp::LivePreview(path, cursor) => {
                let result = match remote_fs::read_live_file(&sftp, &path, cursor.as_ref()).await {
                    Err(error) if remote_fs::interrupted(&error) => {
                        let replacement = self.sftp(Some(&sftp)).await?;
                        remote_fs::read_live_file(&replacement, &path, cursor.as_ref()).await
                    }
                    result => result,
                };
                Ok(json!(result.map_err(|error| Failure::new(format!("读取实时预览失败：{error}")))?))
            }
            FileOp::Checksum(path) => Ok(json!(remote_fs::checksum(&sftp, &path)
                .await
                .map_err(Failure::new)?)),
            FileOp::Properties(path) => Ok(json!(remote_fs::properties(&self.handle, &sftp, path)
                .await
                .map_err(Failure::new)?)),
            FileOp::ReadMode(path) => Ok(json!(remote_fs::read_mode(&sftp, path)
                .await
                .map_err(Failure::new)?)),
            FileOp::Search(root, query, filter) => {
                let result = remote_fs::search(&sftp, &root, &query, &filter).await;
                let _ = sftp.close().await;
                Ok(json!(result.map_err(Failure::new)?))
            }
            FileOp::CreateDir(path) => {
                sftp.create_dir(path)
                    .await
                    .map_err(|error| Failure::new(format!("创建远程目录失败：{error}")))?;
                Ok(Value::Null)
            }
            FileOp::Rename(path, new_path) => {
                sftp.rename(path, new_path)
                    .await
                    .map_err(|error| Failure::new(format!("重命名失败：{error}")))?;
                Ok(Value::Null)
            }
            FileOp::Delete(path) => remote_fs::remove_tree(&sftp, &path)
                .await
                .map(|()| Value::Null)
                .map_err(Failure::new),
            FileOp::Chmod(path, mode) => remote_fs::chmod(&sftp, path, mode)
                .await
                .map(|()| Value::Null)
                .map_err(Failure::new),
            FileOp::CreateText(path, content) => {
                remote_fs::create_text_file(&self.handle, &sftp, path, content)
                    .await
                    .map(|()| Value::Null)
                    .map_err(Failure::new)
            }
            FileOp::Write(path, content, expected) => {
                remote_fs::write_file(&self.handle, &sftp, path, content, expected)
                    .await
                    .map(|()| Value::Null)
                    .map_err(Failure::new)
            }
        }
    }

    pub async fn latency(&self) -> Option<u32> {
        let start = Instant::now();
        match timeout(
            Duration::from_secs(3),
            self.handle
                .send_global_request("keepalive@openssh.com", &[], true),
        )
        .await
        {
            Ok(Ok(_)) | Ok(Err(russh::Error::RequestDenied)) => {
                Some(start.elapsed().as_millis() as u32)
            }
            _ => None,
        }
    }
}

#[derive(Clone, Serialize)]
pub struct Sample {
    sequence: u64,
    value: Option<MonitorSnapshot>,
}

struct MonitorSubscription {
    _stop: oneshot::Sender<()>,
    sample: watch::Receiver<Option<Arc<Sample>>>,
}

#[derive(Default)]
pub struct Subscriptions {
    generation: u64,
    active: Option<MonitorSubscription>,
}

impl Subscriptions {
    pub fn clear(&mut self) {
        self.active = None;
    }

    pub fn stop(&mut self, generation: u64) {
        if generation >= self.generation {
            self.generation = generation;
            self.clear();
        }
    }

    pub fn start(
        &mut self,
        transport: Arc<Transport>,
        generation: u64,
        metrics: Vec<String>,
        background: bool,
        interval_seconds: Option<u64>,
    ) {
        if generation <= self.generation {
            return;
        }
        self.stop(generation);
        if metrics.is_empty() {
            return;
        }
        let (updates, sample) = watch::channel(None);
        let (stop, stopped) = oneshot::channel();
        tokio::spawn(sample_monitor(
            transport,
            Plan { metrics },
            updates,
            monitor::sample_interval(background, interval_seconds),
            stopped,
        ));
        self.active = Some(MonitorSubscription {
            _stop: stop,
            sample,
        });
    }

    pub fn subscribe(&self, generation: u64) -> Option<watch::Receiver<Option<Arc<Sample>>>> {
        if generation != self.generation {
            return None;
        }
        self.active.as_ref().map(|active| active.sample.clone())
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SampleReply {
    Sample { sample: Sample },
    Waiting,
    Stopped,
}

pub async fn read_sample(
    subscription: Option<watch::Receiver<Option<Arc<Sample>>>>,
    sequence: u64,
) -> SampleReply {
    let Some(mut subscription) = subscription else {
        return SampleReply::Stopped;
    };
    let response = match timeout(
        Duration::from_secs(20),
        subscription.wait_for(|value| {
            value
                .as_ref()
                .is_some_and(|sample| sample.sequence > sequence)
        }),
    )
    .await
    {
        Ok(Ok(sample)) => SampleReply::Sample {
            sample: sample.as_ref().unwrap().as_ref().clone(),
        },
        Ok(Err(_)) => SampleReply::Stopped,
        Err(_) => SampleReply::Waiting,
    };
    response
}

async fn sample_monitor(
    transport: Arc<Transport>,
    plan: Plan,
    updates: watch::Sender<Option<Arc<Sample>>>,
    interval: Duration,
    mut stopped: oneshot::Receiver<()>,
) {
    let script = monitor::collect_script(&plan);
    let mut cursor = Cursor::default();
    let mut primed = false;
    let mut sequence = 0;
    let mut retry = SAMPLE_INTERVAL;
    while !transport.handle.is_closed() {
        if !matches!(stopped.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
            break;
        }
        let (delay, sample) = match monitor::collect(&transport.handle, &script).await {
            Ok(raw) if !primed => {
                cursor.prime(&raw, &plan);
                primed = true;
                tokio::select! {
                    _ = &mut stopped => break,
                    _ = sleep(FIRST_SAMPLE_DELAY) => {},
                }
                continue;
            }
            Ok(raw) => {
                retry = SAMPLE_INTERVAL;
                (interval, Some(cursor.build(&raw, Instant::now(), &plan)))
            }
            Err(_) => {
                primed = false;
                cursor = Cursor::default();
                let delay = retry;
                retry = (retry * 2).min(Duration::from_secs(30));
                (delay, None)
            }
        };
        sequence += 1;
        if updates
            .send(Some(Arc::new(Sample {
                sequence,
                value: sample,
            })))
            .is_err()
        {
            break;
        }
        tokio::select! {
            _ = &mut stopped => break,
            _ = sleep(delay) => {},
        }
    }
}
