use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use farink_core::{
    models::SessionEvent,
    terminal::{self, Utf8Stream},
};
use farink_core::ssh::client::ClientHandler;
use russh::{client, ChannelMsg, ChannelReadHalf, ChannelWriteHalf};
use tokio::sync::{watch, Mutex};

use crate::{Failure, Result};

pub async fn open_shell(
    handle: &client::Handle<ClientHandler>,
    cols: u32,
    rows: u32,
    initial_directory: Option<&str>,
    tmux_name: Option<&str>,
) -> Result<(ChannelReadHalf, ChannelWriteHalf<client::Msg>)> {
    // Keep the desktop's PTY negotiation and TERM/COLORTERM settings.
    terminal::open_pty(handle, cols.clamp(20, 1000), rows.clamp(5, 500), initial_directory, tmux_name)
        .await
        .map_err(|(message, error)| Failure::new(format!("{message}：{error}")))
}

/// Events stay in the backlog until the page acknowledges them, so a bridge
/// reply lost while ArkWeb was suspended does not swallow terminal output.
const BACKLOG_EVENTS: usize = 512;
const BACKLOG_BYTES: usize = 4 * 1024 * 1024;

fn event_size(event: &SessionEvent) -> usize {
    match event {
        SessionEvent::Data { data } => data.len(),
        SessionEvent::Closed { message, .. } | SessionEvent::Error { message } => message.len(),
    }
}

struct Output {
    reader: ChannelReadHalf,
    decoder: Utf8Stream,
    exited: bool,
    finished: bool,
    backlog: VecDeque<(u64, SessionEvent)>,
    sequence: u64,
    bytes: usize,
}

impl Output {
    fn push(&mut self, event: SessionEvent) {
        self.sequence += 1;
        self.bytes += event_size(&event);
        self.backlog.push_back((self.sequence, event));
        // A page that never acknowledges must not grow the buffer without end.
        while self.backlog.len() > BACKLOG_EVENTS || self.bytes > BACKLOG_BYTES {
            let Some((_, dropped)) = self.backlog.pop_front() else { break };
            self.bytes -= event_size(&dropped);
        }
    }

    fn acknowledge(&mut self, acknowledged: u64) {
        while let Some((sequence, _)) = self.backlog.front() {
            if *sequence > acknowledged {
                break;
            }
            let Some((_, event)) = self.backlog.pop_front() else { break };
            self.bytes -= event_size(&event);
        }
    }
}

pub struct Session {
    pub workspace_id: String,
    output: Mutex<Output>,
    writer: Mutex<ChannelWriteHalf<client::Msg>>,
    closed: watch::Sender<bool>,
    read_epoch: watch::Sender<u64>,
}

impl Session {
    pub fn new(
        workspace_id: String,
        reader: ChannelReadHalf,
        writer: ChannelWriteHalf<client::Msg>,
    ) -> Arc<Self> {
        Arc::new(Self {
            workspace_id,
            output: Mutex::new(Output {
                reader,
                decoder: Utf8Stream::default(),
                exited: false,
                finished: false,
                backlog: VecDeque::new(),
                sequence: 0,
                bytes: 0,
            }),
            writer: Mutex::new(writer),
            closed: watch::channel(false).0,
            read_epoch: watch::channel(0).0,
        })
    }

    /// Returns every event newer than `acknowledged`, each tagged with the
    /// sequence number the page echoes back on its next call.
    pub async fn read_events(&self, acknowledged: Option<u64>) -> (Vec<(u64, SessionEvent)>, bool) {
        // A foreground request replaces a poll whose bridge reply may be lost.
        // End that poll instead of holding the next reader behind its timeout.
        let mut epoch = 0;
        self.read_epoch.send_modify(|current| {
            *current = current.wrapping_add(1);
            epoch = *current;
        });
        let mut read_epoch = self.read_epoch.subscribe();
        let mut closed = self.closed.subscribe();
        let mut output = self.output.lock().await;
        if *read_epoch.borrow() != epoch {
            return (Vec::new(), false);
        }
        output.acknowledge(acknowledged.unwrap_or(0));

        let mut finished_now = false;
        if !output.finished && output.backlog.is_empty() {
            // A single long poll provides backpressure. Batch bursts into one bridge reply.
            let mut timeout = Duration::from_secs(15);
            let mut batch = Vec::new();
            for _ in 0..32 {
                let next = tokio::select! {
                    biased;
                    _ = closed.wait_for(|closed| *closed) => {
                        batch.push(SessionEvent::Closed { message: "会话已断开".into(), dropped: false });
                        break;
                    }
                    _ = read_epoch.wait_for(|current| *current != epoch) => break,
                    next = tokio::time::timeout(timeout, output.reader.wait()) => next,
                };
                match next {
                    Ok(Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. })) => {
                        let data = output.decoder.push(&data);
                        if !data.is_empty() {
                            if let Some(SessionEvent::Data { data: previous }) = batch.last_mut() {
                                previous.push_str(&data);
                            } else {
                                batch.push(SessionEvent::Data { data });
                            }
                            if matches!(batch.last(), Some(SessionEvent::Data { data }) if data.len() >= 32 * 1024)
                            {
                                break;
                            }
                            timeout = Duration::from_millis(8);
                        }
                    }
                    Ok(Some(ChannelMsg::ExitStatus { .. } | ChannelMsg::ExitSignal { .. })) => {
                        output.exited = true
                    }
                    Ok(Some(ChannelMsg::Failure)) => {
                        batch.push(SessionEvent::Closed {
                            message: "服务器拒绝了 PTY 或 Shell 请求".into(),
                            dropped: false,
                        });
                        break;
                    }
                    Ok(Some(ChannelMsg::Close)) | Ok(None) => {
                        let exited = output.exited || matches!(next, Ok(Some(ChannelMsg::Close)));
                        batch.push(SessionEvent::Closed {
                            message: if exited {
                                "会话已结束"
                            } else {
                                "连接已断开"
                            }
                            .into(),
                            dropped: !exited,
                        });
                        break;
                    }
                    Ok(Some(_)) => {}
                    Err(_) => break,
                }
            }
            finished_now = matches!(batch.last(), Some(SessionEvent::Closed { .. }));
            output.finished = finished_now;
            for event in batch {
                output.push(event);
            }
        }

        (output.backlog.iter().cloned().collect(), finished_now)
    }

    pub async fn write(&self, data: String) -> Result<()> {
        let mut closed = self.closed.subscribe();
        tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => Err(Failure::new("终端会话已结束")),
            result = async { self.writer.lock().await.data_bytes(data).await } => {
                result.map_err(|error| Failure::new(format!("写入终端失败：{error}")))
            }
        }
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        self.writer
            .lock()
            .await
            .window_change(cols.clamp(20, 1000), rows.clamp(5, 500), 0, 0)
            .await
            .map_err(|error| Failure::new(format!("调整终端大小失败：{error}")))
    }

    pub fn cancel(&self) {
        self.closed.send_replace(true);
    }

    pub async fn close(&self) {
        self.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            self.writer.lock().await.close().await
        })
        .await;
    }
}
