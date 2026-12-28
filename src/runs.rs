//! The verification runs that are active in this process.
use crate::model::id;
use anyhow::{Result, ensure};
use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

struct Active {
    task: String,
    cancelled: Arc<AtomicBool>,
}

static RUNS: LazyLock<Mutex<HashMap<String, Active>>> = LazyLock::new(Mutex::default);

pub fn busy() -> bool {
    !RUNS.lock().unwrap().is_empty()
}

pub fn running(generation: &str) -> bool {
    RUNS.lock()
        .unwrap()
        .get(generation)
        .is_some_and(|r| !r.cancelled.load(Ordering::Acquire))
}

pub fn cancel(generation: &str) {
    if let Some(run) = RUNS.lock().unwrap().get(generation) {
        run.cancelled.store(true, Ordering::Release);
    }
}

pub fn cancel_task(task: &str) {
    for active in RUNS.lock().unwrap().values().filter(|r| r.task == task) {
        active.cancelled.store(true, Ordering::Release);
    }
}

// A persisted generation without its live lease is an interrupted run.
// Process IDs are intentionally never restored from a previous service.
pub struct Lease {
    pub id: String,
    pub task: String,
    pub revision: String,
    pub changed_files: String,
    cancelled: Arc<AtomicBool>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        RUNS.lock().unwrap().remove(&self.id);
    }
}

impl Lease {
    pub fn new(task: &str, revision: &str, changed_files: String) -> Self {
        let run = Self {
            id: id(),
            task: task.to_owned(),
            revision: revision.to_owned(),
            changed_files,
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        RUNS.lock().unwrap().insert(
            run.id.clone(),
            Active {
                task: run.task.clone(),
                cancelled: run.cancelled.clone(),
            },
        );
        run
    }

    pub fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub fn current(&self) -> Result<()> {
        ensure!(!self.cancelled(), "Verification cancelled");
        Ok(())
    }
}
