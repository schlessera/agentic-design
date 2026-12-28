//! Turning a locked design into code in the checkout.
use super::{Operation, Request};
use crate::{delivery, dispatch, implementation, model::Task, status::OriginStatus};
use anyhow::Result;
use serde_json::Value;

const EDITING: &str = "Implementation editing requires the checkout agent";

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::task("implementation.request", request).workspace(),
    Operation::task("implementation.inspect", |r, task| {
        implementation::inspect_request(r.store(), task, r.input, r.private)
    })
    .workspace(),
    Operation::task("implementation.reserve", |r, task| {
        implementation::reserve(r.store(), task, r.input, false)
    })
    .otherwise(EDITING),
    Operation::task("implementation.repair", |r, task| {
        implementation::reserve(r.store(), task, r.input, true)
    })
    .otherwise(EDITING),
    Operation::task("implementation.review", review)
        .workspace()
        .confirmable(),
    Operation::task("implementation.resume", resume).workspace(),
    Operation::task("implementation.cancel", cancel).workspace(),
];

// Tell the original conversation about work that the reviewer queued.
fn announce(r: &Request, task: &Task) {
    if !r.private
        && task
            .events
            .iter()
            .any(|e| e.kind == "implement" && e.origin_status == Some(OriginStatus::Pending))
    {
        dispatch::wake(r.service, &task.id);
    }
}

fn request(r: &mut Request, task: &Task) -> Result<Value> {
    let updated = implementation::request(r.store(), task, r.input, r.private)?;
    announce(r, &updated);
    implementation::inspect(r.store(), &updated, r.private)
}

fn resume(r: &mut Request, task: &Task) -> Result<Value> {
    let updated = implementation::resume(r.store(), task, r.input, r.private)?;
    announce(r, &updated);
    implementation::inspect(r.store(), &updated, r.private)
}

fn review(r: &mut Request, task: &Task) -> Result<Value> {
    let store = r.store();
    let mut updated = implementation::review(store, task, r.input, r.private)?;
    announce(r, &updated);
    if r.input["passed"] == true {
        delivery::refresh_readiness(store, &updated)?;
        updated = store.get(&task.id)?;
    }
    implementation::inspect(store, &updated, r.private)
}

fn cancel(r: &mut Request, task: &Task) -> Result<Value> {
    let updated = implementation::cancel(r.store(), task, r.input, r.private)?;
    if let Some(rid) = task.implementation["candidateId"].as_str()
        && let Some(attempt) = task.revision(rid)?.attempt.as_deref()
    {
        r.service.jobs.stop_attempt(attempt);
    }
    announce(r, &updated);
    implementation::inspect(r.store(), &updated, r.private)
}
