use crate::error::{AppError, AppResult};
use std::{collections::HashMap, sync::Mutex, time::Instant};
use tokio::sync::watch;
use uuid::Uuid;

#[derive(Clone, Copy)]
pub enum TransferState {
    Running(Instant),
    Paused,
    Interrupted,
    Cancelled,
}

pub type TransferJobs = Mutex<HashMap<Uuid, watch::Sender<TransferState>>>;

#[derive(Default)]
pub struct TransferControl(Option<watch::Receiver<TransferState>>);

impl TransferControl {
    pub fn lookup(jobs: &TransferJobs, token: Option<&str>) -> AppResult<Self> {
        let Some(token) = token else {
            return Ok(Self::default());
        };
        let id = parse_token(token)?;
        let jobs = jobs.lock().map_err(|_| AppError::StatePoisoned)?;
        let control = Self(jobs.get(&id).map(watch::Sender::subscribe));
        control.check()?;
        Ok(control)
    }

    pub fn is_cancelled(&self) -> bool {
        self.0
            .as_ref()
            .is_some_and(|state| matches!(*state.borrow(), TransferState::Cancelled | TransferState::Interrupted))
    }

    pub fn is_interrupted(&self) -> bool {
        self.0.as_ref().is_some_and(|state| matches!(*state.borrow(), TransferState::Interrupted))
    }

    pub fn check(&self) -> AppResult<()> {
        if self.is_cancelled() {
            Err(AppError::local_only("传输已取消"))
        } else {
            Ok(())
        }
    }

    pub async fn cancelled(&self) {
        if let Some(mut state) = self.0.clone() {
            if state
                .wait_for(|mode| matches!(mode, TransferState::Cancelled | TransferState::Interrupted))
                .await
                .is_ok()
            {
                return;
            }
        }
        std::future::pending::<()>().await;
    }

    pub async fn run<F: std::future::Future>(&self, future: F) -> AppResult<F::Output> {
        self.wait().await?;
        self.run_until_cancelled(future).await
    }

    pub async fn run_until_cancelled<F: std::future::Future>(
        &self,
        future: F,
    ) -> AppResult<F::Output> {
        tokio::select! {
            biased;
            _ = self.cancelled() => Err(AppError::local_only("传输已取消")),
            result = future => Ok(result),
        }
    }

    pub async fn wait(&self) -> AppResult<()> {
        if let Some(state) = &self.0 {
            if matches!(*state.borrow(), TransferState::Paused) {
                let mut receiver = state.clone();
                let _ = receiver
                    .wait_for(|mode| !matches!(mode, TransferState::Paused))
                    .await;
            }
        }
        self.check()
    }

    pub fn wait_blocking(&self) -> AppResult<()> {
        if self
            .0
            .as_ref()
            .is_some_and(|state| matches!(*state.borrow(), TransferState::Paused))
        {
            return tokio::runtime::Handle::current().block_on(self.wait());
        }
        self.check()
    }

    pub fn running_since(&self) -> Option<Instant> {
        match self.0.as_ref().map(|state| *state.borrow()) {
            Some(TransferState::Running(since)) => Some(since),
            _ => None,
        }
    }
}

pub fn parse_token(token: &str) -> AppResult<Uuid> {
    Uuid::parse_str(token).map_err(|_| AppError::local_only("无效的传输编号"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancelling_interrupts_pending_io_for_only_that_transfer() {
        let (cancel, state) = watch::channel(TransferState::Running(Instant::now()));
        let (_other_job, other_state) = watch::channel(TransferState::Running(Instant::now()));
        let control = TransferControl(Some(state));
        let other = TransferControl(Some(other_state));
        let (_, result) = tokio::join!(
            async {
                tokio::task::yield_now().await;
                cancel.send_replace(TransferState::Cancelled);
            },
            control.run(std::future::pending::<()>()),
        );
        assert!(result.is_err());
        assert!(control.run(async { 1 }).await.is_err());
        assert_eq!(other.run(async { 2 }).await.unwrap(), 2);
    }

    #[tokio::test]
    async fn paused_job_waits_for_resume_and_can_still_be_cancelled() {
        let (mode, state) = watch::channel(TransferState::Paused);
        let control = TransferControl(Some(state));
        let next_chunk = std::cell::Cell::new(false);
        let (_, result) = tokio::join!(
            async {
                tokio::task::yield_now().await;
                assert!(!next_chunk.get());
                mode.send_replace(TransferState::Running(Instant::now()));
            },
            control.run(async { next_chunk.set(true) }),
        );
        result.unwrap();
        assert!(next_chunk.get());
        mode.send_replace(TransferState::Paused);
        let (_, result) = tokio::join!(
            async {
                tokio::task::yield_now().await;
                mode.send_replace(TransferState::Cancelled);
            },
            control.run(std::future::pending::<()>()),
        );
        assert!(result.is_err());
    }
}
