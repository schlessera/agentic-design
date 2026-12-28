//! Deliver Studio feedback to the T3 thread that the task was created in. The
//! receipt is the outbox. Only a new reviewer submission enters this path.
use crate::{
    hosts,
    model::{Event, Task},
    origin::{active, profile},
    service::Service,
    status::{EventStatus, OriginStatus},
    store::Store,
};
use anyhow::{Context, Result};
use serde_json::json;
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::{sleep, timeout},
};

fn permitted(t: &Task, e: &Event) -> bool {
    hosts::check_dispatch(t, e).is_ok()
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
            .arg(crate::runtime::worker("adapters/hosts/origin.ts"))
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
