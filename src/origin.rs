//! Whether Studio feedback on a task may go to the T3 thread that created it.
//! The user grants this for each checkout. `dispatch` delivers the feedback.
use crate::model::{Binding, Task};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs, path::Path, sync::Mutex};
use tokio::sync::{Semaphore, watch};

pub fn profile(home: &Path, task: &Task) -> Option<Value> {
    if task.host != "cli" || task.handoff.is_some() || task.workspace_pi {
        return None;
    }
    let checkout = task.origin_checkout.as_ref().unwrap_or(&task.checkout);
    let key = Sha256::digest(checkout.to_str()?.as_bytes());
    let dir = home.join("t3");
    let path = dir.join(format!("{key:x}.json"));
    if !dir.symlink_metadata().ok()?.is_dir()
        || !path.symlink_metadata().ok()?.is_file()
        || !checkout.is_dir()
        || checkout.canonicalize().ok()? != *checkout
    {
        return None;
    }
    let entry: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (entry["checkout"].as_str()? == checkout.to_str()?
        && entry["id"].is_string()
        && task
            .auto_origin
            .as_ref()
            .is_none_or(|b| entry["id"] == b.grant))
    .then_some(entry)
}

pub fn active(home: &Path, task: &Task) -> bool {
    task.auto_origin.is_some() && profile(home, task).is_some()
}

pub fn binding(home: &Path, task: &Task, thread: &str) -> Option<Binding> {
    if thread.is_empty() || thread.len() > 512 || thread.chars().any(char::is_control) {
        return None;
    }
    Some(Binding {
        thread: thread.into(),
        grant: profile(home, task)?["id"].as_str()?.into(),
        cursor: None,
    })
}

pub struct Dispatcher {
    pub running: Mutex<HashSet<String>>,
    pub shutdown: watch::Sender<bool>,
    pub permits: Semaphore,
}

impl Default for Dispatcher {
    fn default() -> Self {
        Self {
            running: Mutex::default(),
            shutdown: watch::Sender::default(),
            permits: Semaphore::new(2),
        }
    }
}

impl Dispatcher {
    pub fn shutdown(&self) {
        self.permits.close();
        self.shutdown.send_replace(true);
    }
}
