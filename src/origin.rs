//! Opt-in routing for Studio feedback on CLI tasks created inside T3. The
//! receipt is the outbox. Only a new reviewer submission enters this path.
use crate::status::{EventStatus, OriginStatus};
use crate::{
    model::{Event, Task},
    service::Service,
    store::Store,
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::Path,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{Semaphore, watch},
    time::{sleep, timeout},
};

#[derive(Serialize, Deserialize, Clone)]
pub struct Binding {
    thread: String,
    grant: String,
    // The latest message just before the active delivery. Stop history reads
    // here, even when a long-running T3 turn keeps the message queued.
    cursor: Option<(String, i64)>,
}

fn profile(home: &Path, task: &Task) -> Option<Value> {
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

fn permitted(t: &Task, e: &Event) -> bool {
    crate::policy::can_dispatch(&t.automation).is_ok() && crate::hosts::check_dispatch(t, e).is_ok()
}

pub struct Dispatcher {
    running: Mutex<HashSet<String>>,
    shutdown: watch::Sender<bool>,
    permits: Semaphore,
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

// One ordered queue per task. An idle task has no listener, timer or child.
// Check the inbox and release the running marker under the same lock so an
// event committed at the end of a dispatch cannot miss its wake-up.
pub fn wake(service: &Arc<Service>, task_id: &str) {
    if !service
        .origins
        .running
        .lock()
        .unwrap()
        .insert(task_id.into())
    {
        return;
    }
    let task_id = task_id.to_string();
    let service = service.clone();
    let mut stop = service.origins.shutdown.subscribe();
    tokio::spawn(async move {
        let mut seconds = 2;
        loop {
            let (task, event) = {
                let mut running = service.origins.running.lock().unwrap();
                let pending = service.store.get(&task_id).ok().and_then(|task| {
                    if !active(&service.store.home, &task) {
                        return None;
                    }
                    let event = task
                        .events
                        .iter()
                        .find(|e| {
                            e.status == EventStatus::Saved
                                && e.origin_status.is_some()
                                && e.origin_status != Some(OriginStatus::Disconnected)
                        })?
                        .clone();
                    Some((task, event))
                });
                let Some(next) = pending else {
                    running.remove(&task_id);
                    return;
                };
                next
            };
            if *stop.borrow() {
                return;
            }
            let Ok(permit) = service.origins.permits.acquire().await else {
                return;
            };
            let result = if !permitted(&task, &event) {
                OriginStatus::Paused
            } else if let Some(_guard) = service.delivery_slot() {
                tokio::select! {
                    _=stop.changed()=>return,
                    result=timeout(Duration::from_secs(40), deliver(&service.store,&task,&event)) =>
                        result.ok().and_then(Result::ok).unwrap_or(OriginStatus::Retrying),
                }
            } else {
                OriginStatus::Retrying
            };
            drop(permit);
            if event.origin_status.as_ref() != Some(&result)
                && let Ok(true) = record(&service.store, &task, &event, result)
            {
                seconds = 2;
                continue;
            }
            tokio::select! {
                _=stop.changed()=>return,
                _=sleep(Duration::from_secs(seconds))=>seconds=(seconds*2).min(60),
            }
        }
    });
}

fn record(store: &Store, task: &Task, event: &Event, status: OriginStatus) -> Result<bool> {
    store.update(&task.id, |t| {
        if t.marker != task.marker || !active(&store.home, t) {
            return Ok(true);
        }
        let Some(e) = t
            .events
            .iter_mut()
            .find(|e| e.id == event.id && e.status == EventStatus::Saved)
        else {
            return Ok(true);
        };
        if status == OriginStatus::Received {
            t.received(&event.id, None)?;
            return Ok(true);
        }
        if status == OriginStatus::Disconnected {
            t.auto_origin = None;
        }
        // Never re-send an acknowledged queue entry, even after restart.
        if e.origin_status != Some(OriginStatus::Queued) || status == OriginStatus::Disconnected {
            e.origin_status = Some(status.clone());
        }
        Ok(status == OriginStatus::Disconnected)
    })
}

struct Process(tokio::process::Child);
impl Drop for Process {
    fn drop(&mut self) {
        if let Some(id) = self.0.id() {
            // Stop the owned transport as well as the Node adapter.
            unsafe {
                libc::killpg(id as i32, libc::SIGKILL);
            }
        }
    }
}

async fn deliver(store: &Store, task: &Task, event: &Event) -> Result<OriginStatus> {
    let profile = profile(&store.home, task).context("Delivery approval revoked")?;
    let binding = task.auto_origin.as_ref().context("No original T3 thread")?;
    let checkout = task.origin_checkout.as_ref().unwrap_or(&task.checkout);
    let cursor = binding
        .cursor
        .as_ref()
        .filter(|(id, _)| id == &event.id)
        .map(|(_, pos)| pos);
    let request = json!({
        "profile":profile,
        "task":{"id":task.id,"marker":task.marker,"sessionId":binding.thread,"host":"t3","checkout":checkout},
        "event":{"id":event.id,"kind":event.kind},
        "cursor":cursor,
        "queued":event.origin_status==Some(OriginStatus::Queued)
    });
    let mut child = Process(
        Command::new("node")
            .arg("--experimental-strip-types")
            .arg(crate::worker("adapters/hosts/origin.ts"))
            .env("DESIGN_HOME", &store.home)
            .current_dir(&store.home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()?,
    );
    let mut input = child.0.stdin.take().unwrap();
    input.write_all(format!("{request}\n").as_bytes()).await?;
    let mut lines = BufReader::new(child.0.stdout.take().unwrap()).lines();
    let mut result = OriginStatus::Retrying;
    while let Some(line) = lines.next_line().await? {
        match line.as_str() {
            line if line.starts_with("ready ") => {
                // Recheck the live grant and budget after MCP authentication.
                let position = line["ready ".len()..].parse()?;
                let allowed = store.update(&task.id, |t| {
                    if t.marker != task.marker
                        || !active(&store.home, t)
                        || !t.events.iter().any(|e| {
                            e.id == event.id && e.status == EventStatus::Saved && permitted(t, e)
                        })
                    {
                        return Ok(false);
                    }
                    t.auto_origin.as_mut().unwrap().cursor = Some((event.id.clone(), position));
                    Ok(true)
                })?;
                if !allowed {
                    return Ok(OriginStatus::Paused);
                }
                input.write_all(b"send\n").await?;
            }
            "queued" => {
                if result != OriginStatus::Queued
                    && event.origin_status != Some(OriginStatus::Queued)
                {
                    record(store, task, event, OriginStatus::Queued)?;
                }
                result = OriginStatus::Queued;
            }
            "received" => result = OriginStatus::Received,
            "waiting" => result = OriginStatus::Waiting,
            "disconnected" => result = OriginStatus::Disconnected,
            _ => {}
        }
    }
    child.0.wait().await?;
    Ok(result)
}
