//! The rules for an implementation request and its current candidate. They only
//! read and change the task, so the store can apply them on each save.
use super::{Event, Task};
use crate::status::{
    CaseStatus, EventStatus, Flow, ImplementationStatus, RefreshStatus, RevisionStatus,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn hash(value: &Value) -> String {
    format!("{:x}", Sha256::digest(value.to_string()))
}

// Pin the definition and accepted design observations, never the transient viewport
// or the candidate's own case verdicts. Thus checking I cannot invalidate D.
pub fn design(task: &Task) -> Result<String> {
    let r = task.revision(task.locked_id.as_deref().context("Choose a design")?)?;
    ensure!(
        !r.superseded && r.role != "implementation",
        "Review the current design"
    );
    Ok(hash(&json!([
        task.revisions[0].id,
        task.head,
        task.index,
        task.branch,
        r.id,
        r.attempt,
        r.review,
        r.screen_review,
        task.options["writeScope"],
        task.story_only(),
        task.options["delivery"],
        task.policy,
        task.part_locks,
        task.cases,
        task.reconciliation["reconciliationId"],
        task.reconciliation.status()
    ])))
}

pub fn active(task: &Task) -> bool {
    task.implementation.is_object()
        && !matches!(
            task.implementation.status(),
            Some(ImplementationStatus::Cancelled | ImplementationStatus::Stale)
        )
}

pub fn current(task: &Task, rid: &str) -> bool {
    active(task) && task.implementation["candidateId"] == rid
}

pub fn event_mut(t: &mut Task) -> Option<&mut Event> {
    t.events
        .iter_mut()
        .find(|e| e.kind == "implement" && t.implementation["eventId"] == e.id)
}

pub fn finish(t: &mut Task, status: ImplementationStatus, note: &str) {
    if status == ImplementationStatus::Verified {
        unpause(t);
    }
    t.implementation.set_status(status);
    t.implementation["updatedAtMs"] = json!(now());
    if let Some(e) = event_mut(t) {
        e.status = EventStatus::Acted;
        e.origin_status = None;
        e.status_note = Some(note.into());
    }
}

pub fn retire(t: &mut Task, status: ImplementationStatus, reason: &str) {
    if let Some(id) = t.implementation["candidateId"].as_str().map(str::to_owned)
        && let Ok(r) = t.edit(&id)
    {
        r.superseded = true;
        if r.status == RevisionStatus::Building {
            r.status = RevisionStatus::Interrupted;
        }
    }
    t.implementation["gaps"] = json!([reason]);
    finish(t, status, reason);
}

/// Retire the request if the design it implements has changed. Returns whether
/// it did, so that the caller can stop its verification.
pub fn invalidate(t: &mut Task) -> bool {
    if active(t) && !design(t).is_ok_and(|digest| t.implementation["designDigest"] == digest) {
        retire(
            t,
            ImplementationStatus::Stale,
            "The approved design, constraints or baseline changed. Request a new implementation.",
        );
        return true;
    }
    false
}

pub fn recover(t: &mut Task) {
    if t.implementation.status() == Some(ImplementationStatus::Verifying) {
        block(t, "Verification interrupted. Rerun the named checks.");
    }
}

pub fn block(t: &mut Task, reason: &str) {
    t.implementation["gaps"] = json!([reason]);
    finish(t, ImplementationStatus::Blocked, reason);
}

pub fn check(t: &Task, request: &str) -> Result<()> {
    ensure!(
        t.implementation["requestId"] == request
            && active(t)
            && t.implementation["designDigest"] == design(t)?,
        "Implementation request changed, cancelled or stale"
    );
    ensure!(
        t.refresh.status() != Some(RefreshStatus::Building),
        "Wait for the current refresh"
    );
    Ok(())
}

/// Whether the agent stopped with a question that nobody has answered yet.
pub fn paused(t: &Task) -> bool {
    t.implementation["pausedAtMs"].is_u64()
}

/// Stop the clock while the agent waits for an answer.
pub fn pause(t: &mut Task) {
    let verified = t.implementation.status() == Some(ImplementationStatus::Verified);
    if !verified && !paused(t) && check_deadline(t).is_ok() {
        t.implementation["pausedAtMs"] = json!(now());
    }
}

/// Run the clock again with the time that was left. The reviewer answered, or
/// the agent went on without an answer.
pub fn unpause(t: &mut Task) {
    let info = &mut t.implementation;
    if let Some(since) = info["pausedAtMs"].as_u64() {
        let end = info["deadlineMs"].as_u64().unwrap_or_default();
        info["deadlineMs"] = json!(end + now().saturating_sub(since));
        info.as_object_mut().unwrap().remove("pausedAtMs");
    }
}

// Expiration pauses host work. Evidence already verified remains usable
// independently of the time the agent was authorized to spend editing.
pub fn expire(t: &mut Task) -> bool {
    if matches!(
        t.implementation.status(),
        Some(
            ImplementationStatus::Queued
                | ImplementationStatus::Implementing
                | ImplementationStatus::Candidate
        )
    ) && t.implementation["deadlineMs"].is_u64()
        && check_deadline(t).is_err()
    {
        block(
            t,
            "Implementation time budget exhausted. Review the saved work or start a new request.",
        );
        return true;
    }
    false
}

pub fn check_deadline(t: &Task) -> Result<()> {
    ensure!(
        paused(t) || now() <= t.implementation["deadlineMs"].as_u64().unwrap_or_default(),
        "Implementation time budget exhausted"
    );
    Ok(())
}

pub fn failed_case(info: &Flow<ImplementationStatus>) -> bool {
    info["cases"].as_array().is_some_and(|rows| {
        rows.iter()
            .any(|c| c["required"] == true && c["status"] == CaseStatus::Failed)
    })
}

pub fn check_repair_budget(t: &Task) -> Result<()> {
    let info = &t.implementation;
    let rejected = info["candidateId"].as_str().is_some_and(|id| {
        t.revision(id)
            .is_ok_and(|r| r.status == RevisionStatus::Rejected)
    });
    if rejected || failed_case(info) || info["review"]["passed"] == false {
        ensure!(
            info["attempts"].as_u64() < info["maxAttempts"].as_u64(),
            "Implementation attempt budget exhausted"
        );
    }
    Ok(())
}

pub fn allow_dispatch(t: &Task, event: &Event) -> Result<()> {
    check(t, &event.request_id)?;
    let imp = &t.implementation;
    ensure!(
        imp["eventId"] == event.id
            && matches!(
                imp.status(),
                Some(
                    ImplementationStatus::Queued
                        | ImplementationStatus::Implementing
                        | ImplementationStatus::Candidate
                        | ImplementationStatus::Verifying
                )
            ),
        "Implementation is no longer queued"
    );
    check_deadline(t)?;
    if imp.status() == Some(ImplementationStatus::Queued) {
        check_repair_budget(t)?;
    }
    Ok(())
}

pub fn gaps(t: &Task) -> Vec<String> {
    let mut gaps = Vec::new();
    let i = &t.implementation;
    if i["review"]["required"] == true && i["review"]["passed"] != true {
        gaps.push("Independent engineering review required for this candidate".to_string());
    }
    if i["review"]["passed"] == false {
        gaps.push("Resolve the engineering review findings".to_string());
    }
    if i.is_object() && i["rationale"].as_str().is_none_or(|s| s.trim().is_empty()) {
        gaps.push("Record the implementation rationale".into());
    }
    gaps
}

pub fn reviewed(task: &mut Task, rid: &str) -> Result<()> {
    if !current(task, rid) || task.implementation["attempt"].is_string() {
        return Ok(());
    }
    let mut board = task.clone();
    board.set_cases(rid)?;
    for case in &mut board.cases {
        case.history.clear();
    }
    task.implementation["cases"] = json!(board.cases);
    board.locked_id = Some(rid.into());
    task.implementation["gaps"] = json!(board.gaps());
    task.implementation["attempt"] = json!(task.revision(rid)?.attempt);
    task.implementation
        .set_status(ImplementationStatus::Candidate);
    Ok(())
}

#[cfg(test)]
pub fn test_adopt(t: &mut Task, rid: &str) {
    t.edit(rid).unwrap().role = "implementation".into();
    t.implementation = Flow::start(
        ImplementationStatus::Candidate,
        json!({"requestId":super::id(),"revisionId":t.locked_id,"designDigest":design(t).unwrap(),
        "baselineId":t.revisions[0].id,"candidateId":rid,
        "attempt":t.revision(rid).unwrap().attempt,"requirements":[],"cases":t.cases,
        "scope":{"kind":"feature","paths":["picker.js","picker.test.js","retired.md"]},"rationale":"Implement the reviewed picker layout"}),
    );
}
