//! A delivery candidate belongs to a design task, but never becomes its design lock.
//! The durable request owns the editor, case board and verification generation.
use crate::status::{
    CaseStatus, EventStatus, Flow, ImplementationStatus, OriginStatus, PatchStatus,
    ReconciliationStatus, RefreshStatus, RevisionStatus,
};
use crate::{
    model::{Event, Revision, Task, WorkingCopy, arg, id},
    store::Store,
    write_scope,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn hash(value: &Value) -> String {
    format!("{:x}", Sha256::digest(value.to_string()))
}

fn source_identity(store: &Store, task: &Task) -> Result<Value> {
    let design = task.revision(task.locked_id.as_deref().context("Choose a design")?)?;
    let attempt = design.attempt.as_ref().context("Missing approved build")?;
    let root = store.root(task);
    Ok(json!({
        "baselineManifest":crate::source::digest(&store.manifest(task))?,
        "designPatch":crate::source::digest(&root.join(attempt).join("changes.patch"))?
    }))
}

// Pin the definition and accepted design observations, never the transient viewport
// or the candidate's own case verdicts. Thus checking I cannot invalidate D.
fn design(task: &Task) -> Result<String> {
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
        write_scope::story_only(task),
        task.options["delivery"],
        task.policy,
        task.part_locks,
        task.cases,
        task.reconciliation["reconciliationId"],
        task.reconciliation.status()
    ])))
}

pub fn requires_candidate(task: &Task) -> bool {
    !task.standalone
}

fn active(task: &Task) -> bool {
    task.implementation.is_object()
        && !matches!(
            task.implementation.status(),
            Some(ImplementationStatus::Cancelled | ImplementationStatus::Stale)
        )
}

pub fn current(task: &Task, rid: &str) -> bool {
    active(task) && task.implementation["candidateId"] == rid
}

fn event_mut(t: &mut Task) -> Option<&mut Event> {
    t.events
        .iter_mut()
        .find(|e| e.kind == "implement" && t.implementation["eventId"] == e.id)
}

fn finish(t: &mut Task, status: ImplementationStatus, note: &str) {
    t.implementation.set_status(status);
    t.implementation["updatedAtMs"] = json!(now());
    if let Some(e) = event_mut(t) {
        e.status = EventStatus::Acted;
        e.origin_status = None;
        e.status_note = Some(note.into());
    }
}

fn retire(t: &mut Task, status: ImplementationStatus, reason: &str) {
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

pub fn invalidate(t: &mut Task) {
    if active(t) && !design(t).is_ok_and(|digest| t.implementation["designDigest"] == digest) {
        retire(
            t,
            ImplementationStatus::Stale,
            "The approved design, constraints or baseline changed. Request a new implementation.",
        );
        crate::delivery::cancel_task(&t.id);
    }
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

fn check(t: &Task, request: &str) -> Result<()> {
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
    ) && t.implementation["deadlineMs"]
        .as_u64()
        .is_some_and(|end| now() > end)
    {
        block(
            t,
            "Implementation time budget exhausted. Review the saved work or start a new request.",
        );
        return true;
    }
    false
}

pub(crate) fn check_deadline(t: &Task) -> Result<()> {
    ensure!(
        now() <= t.implementation["deadlineMs"].as_u64().unwrap_or_default(),
        "Implementation time budget exhausted"
    );
    Ok(())
}

fn failed_case(info: &Flow<ImplementationStatus>) -> bool {
    info["cases"].as_array().is_some_and(|rows| {
        rows.iter()
            .any(|c| c["required"] == true && c["status"] == CaseStatus::Failed)
    })
}

fn check_repair_budget(t: &Task) -> Result<()> {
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

// This projection is only used for reading or updating candidate case results.
// It must be safe while the caller owns the database transaction.
pub fn target(store: &Store, task: &Task, candidate_id: Option<&str>) -> Result<Task> {
    let Some(rid) = candidate_id else {
        return Ok(task.clone());
    };
    ensure!(
        current(task, rid),
        "This implementation candidate is no longer current"
    );
    check(task, arg(&task.implementation, "requestId")?)?;
    if task.implementation["sourceIdentity"].is_object() {
        ensure!(
            task.implementation["sourceIdentity"] == source_identity(store, task)?,
            "The baseline or approved design patch changed"
        );
    }
    let r = task.revision(rid)?;
    ensure!(
        r.role == "implementation" && !r.superseded && r.status == RevisionStatus::Ready,
        "Review the implementation candidate first"
    );
    let mut board = task.clone();
    board.locked_id = Some(rid.into());
    board.cases = serde_json::from_value(task.implementation["cases"].clone())?;
    Ok(board)
}

pub fn review_target(store: &Store, task: &Task, rid: &str) -> Result<Task> {
    if task.revision(rid)?.role == "implementation" {
        target(store, task, Some(rid))
    } else {
        crate::reconcile::proposal_task(task, rid)
    }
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

pub fn review_cases(
    store: &Store,
    t: &mut Task,
    rid: &str,
    entries: &[Value],
    batch: bool,
) -> Result<Value> {
    let mut board = target(store, t, Some(rid))?;
    let reply = if batch {
        board.review_cases(rid, entries)?
    } else {
        board.review_case(&entries[0])?;
        json!({"gaps":board.gaps()})
    };
    t.implementation["cases"] = json!(board.cases);
    t.implementation["gaps"] = json!(board.gaps());
    if failed_case(&t.implementation) {
        finish(
            t,
            ImplementationStatus::Blocked,
            "Candidate case failed. Inspect the evidence and repair the candidate.",
        );
    }
    Ok(reply)
}

pub fn public(store: &Store, task: &Task) -> Result<Value> {
    let mut info = task.implementation.clone().into_value();
    if let Some(obj) = info.as_object_mut() {
        for key in [
            "requestHash",
            "requirements",
            "retries",
            "privateFacts",
            "designDigest",
            "scopeDigest",
            "claim",
            "runs",
            "requestedChecks",
            "requestedRunId",
            "priorStatus",
            "initialSpend",
            "scopeChange",
            "previousAttempts",
        ] {
            obj.remove(key);
        }
        let start = task.implementation["initialSpend"].as_u64();
        let paid = task.automation["spend"]["spentCents"].as_u64();
        if let Some((start, paid)) = start.zip(paid)
            && obj.get("spentCents").is_none()
        {
            obj.insert("spentCents".into(), json!(paid.checked_sub(start)));
        }
    }
    if let Some(rid) = info["candidateId"].as_str().map(str::to_owned)
        && let Ok(r) = task.revision(&rid)
        && let Some(attempt) = r.attempt.as_ref()
        && r.status == RevisionStatus::Ready
        && let Some(rows) = info["cases"].as_array_mut()
    {
        for row in rows {
            if let Some(path) = r.route(
                row["view"].as_str().unwrap_or("component"),
                row["story"].as_str().filter(|s| *s != task.story),
            ) {
                row["url"] = json!(store.preview_url(attempt, path));
            }
        }
    }
    Ok(info)
}

fn inspect(store: &Store, t: &Task, private: bool) -> Result<Value> {
    let mut info = public(store, t)?;
    if private && info.is_object() {
        let d = t.revision(arg(&info, "revisionId")?)?;
        let source = store.snapshot(t, d);
        let facts = &t.implementation["privateFacts"];
        info["previousAttempts"] = t.implementation["previousAttempts"].clone();
        info["brief"] = json!({
            "baselineSource":store.snapshot(t,t.revision(arg(&info,"baselineId")?)?), "designSource":source, "designRevisionId":d.id,
            "baselineId":info["baselineId"],"componentObservationId":d.review,
            "screenObservationId":d.screen_review,"designCases":t.cases,
            "constraints":t.part_locks,"references":d.references,
            "intent":d.intent, "decision":d.note, "repository":facts,
            "readScope": t.input_scope, "scopeChange": t.implementation["scopeChange"],
            "feedback":t.events.iter().filter(|e| e.kind=="feedback" && e.owns(&d.id)).map(|e| &e.text).collect::<Vec<_>>(),
            "request":t.events.first().map(|e|&e.text),
            "guidance":"Use the design as a read-only reference. Inspect owning packages, nearby code and callers. Map changed behavior to executed tests. Preserve the baseline and design lock."
        });
    }
    Ok(info)
}

fn request(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Task> {
    let request_id = arg(input, "requestId")?;
    let rid = arg(input, "revisionId")?;
    let digest = hash(&json!([
        rid,
        input["scope"],
        input["maxAttempts"],
        input["scopeReason"],
        input["minutes"]
    ]));
    if task.implementation["requestId"] == request_id {
        ensure!(
            task.implementation["requestHash"] == digest,
            "Request ID already used with different inputs"
        );
        return Ok(task.clone());
    }
    ensure!(
        !task.standalone,
        "Adapt the approved design to a checkout first"
    );
    ensure!(
        task.locked_id.as_deref() == Some(rid) && task.gaps().is_empty(),
        "Finish review of the current design first: {}",
        task.gaps().join(", ")
    );
    crate::refresh::ensure_current(store, task)?;
    let pin = design(task)?;
    let source = source_identity(store, task)?;
    let base = store.snapshot(task, &task.revisions[0]);
    let scope = write_scope::resolve(&base, task, &input["scope"])?;
    let mut facts = write_scope::discover(&base, &scope)?;
    let scope = if task.reconciliation.status() == Some(ReconciliationStatus::Accepted) {
        crate::reconcile::can_deliver(store, task)?;
        let contributor = store.get(arg(&task.reconciliation, "contributorId")?)?;
        let other_base = store.snapshot(&contributor, &contributor.revisions[0]);
        let scope = write_scope::resolve(&other_base, &contributor, &scope)?;
        let required = facts["requirements"]
            .as_array_mut()
            .context("Missing project requirements")?;
        for check in write_scope::requirements(&other_base)?
            .as_array()
            .into_iter()
            .flatten()
        {
            if !required.contains(check) {
                required.push(check.clone());
            }
        }
        scope
    } else {
        scope
    };
    let limit = |key: &str, default| {
        input.get(key).map_or(Ok(default), |v| {
            v.as_u64().context("Specify a positive integer budget")
        })
    };
    let attempts = limit("maxAttempts", 3)?;
    let minutes = limit("minutes", 30)?;
    ensure!(
        (1..=20).contains(&attempts) && (1..=1440).contains(&minutes),
        "Choose 1–20 implementation attempts and 1–1440 minutes"
    );
    let start = now();
    store.participant(&task.id, private, input["claimId"].as_str(), |t| {
        if t.implementation["requestId"] == request_id {
            ensure!(t.implementation["requestHash"] == digest, "Request ID already used with different inputs");
            return Ok(t.clone());
        }
        ensure!(design(t)? == pin && t.gaps().is_empty(), "The design changed");
        ensure!(!active(t), "Cancel the current implementation before starting a replacement");
        ensure!(!t.events.iter().any(|e| e.request_id == request_id), "This request ID is already in use");
        let mut expansion = Value::Null;
        if t.implementation.is_object() {
            if t.implementation["revisionId"] == rid && write_scope::expands(&t.implementation["scope"], &scope)? {
                expansion = json!({
                    "reason": arg(input,"scopeReason").context("Explain why the broader write scope is needed")?,
                    "previousScopeDigest": t.implementation["scopeDigest"],
                    "affectedPackages": facts["affectedPackages"],
                    "consumers": facts["consumers"]
                });
            }
            t.implementation_history.push(std::mem::take(&mut t.implementation));
        }
        let event = Event {
            id: id(),
            kind: "implement".into(),
            request_id: request_id.into(),
            request_hash: Some(digest.clone()),
            text: "Implement the approved design in its reserved editor. Read implementation.inspect first.".into(),
            status: EventStatus::Saved,
            revision_id: Some(rid.into()),
            origin_status: (!private && crate::origin::active(&store.home,t)).then_some(OriginStatus::Pending),
            ..Default::default()
        };
        t.implementation = Flow::start(ImplementationStatus::Queued, json!({
            "requestId": request_id, "requestHash": digest, "eventId": event.id,
            "revisionId": rid, "baselineId": t.revisions[0].id,
            "sourceIdentity": source,
            "designDigest": pin, "scope": scope, "scopeDigest": hash(&scope),
            "attempts": 0, "maxAttempts": attempts, "startedAtMs": start, "deadlineMs": start + minutes*60_000,
            "cases": [], "gaps": [], "privateFacts": facts, "requirements": facts["requirements"],
            "review": {"required": facts["reviewRequired"] == true || scope["kind"] == "shared"},
            "requestedBy": if private {"local"} else {"reviewer"},
            "initialSpend": t.automation["spend"]["spentCents"],
            "scopeChange": expansion
        }));
        t.events.push(event);
        t.prepared_patch = Value::Null;
        Ok(t.clone())
    })
}

fn reserve(store: &Store, task: &Task, input: &Value, repair: bool) -> Result<Value> {
    let req = arg(input, "requestId")?;
    let claim = input["claimId"].as_str();
    let retry = if repair {
        Some((arg(input, "retryId")?, arg(input, "note")?))
    } else {
        None
    };
    crate::refresh::ensure_current(store, task)?;
    let snapshot = store.claimed(&task.id, claim, None, |t| {
        check(t, req)?;
        check_deadline(t)?;
        let info = &t.implementation;
        let event_id = arg(info, "eventId")?.to_owned();
        let prior = info["candidateId"].as_str().map(str::to_owned);
        let mut create = prior.is_none();
        if let Some((retry_id, note)) = retry {
            let prev = prior
                .as_deref()
                .context("Reserve the first implementation before a repair")?;
            if !info["retries"][retry_id].is_null() {
                ensure!(
                    info["retries"][retry_id]["candidateId"] == prev
                        && info["retries"][retry_id]["note"] == note,
                    "Repair request changed or superseded"
                );
            } else {
                ensure!(
                    input["candidateId"].as_str().is_none_or(|id| id == prev),
                    "Stale repair request"
                );
                ensure!(
                    matches!(
                        t.revision(prev)?.status,
                        RevisionStatus::Ready | RevisionStatus::Rejected
                    ) && info.status() != Some(ImplementationStatus::Verifying),
                    "Finish the current candidate before repairing it"
                );
                create = true;
            }
        }
        if create {
            let attempts = info["attempts"].as_u64().unwrap_or_default();
            ensure!(
                attempts < info["maxAttempts"].as_u64().unwrap_or_default(),
                "Implementation attempt budget exhausted"
            );
            let base = t.revisions[0].id.clone();
            let mut r = Revision::draft(
                format!("Implementation {}", attempts + 1),
                Some(prior.clone().unwrap_or_else(|| base.clone())),
            );
            r.role = "implementation".into();
            r.base_id = Some(base);
            r.views.push("screen".into());
            r.working_copy = Some(WorkingCopy {
                scope: None,
                id: id(),
                owner: claim.map(String::from),
            });
            if let Some(prev) = prior {
                t.edit(&prev)?.superseded = true;
            }
            let key = r.id.clone();
            t.revisions.push(r);
            let e = event_mut(t).context("Implementation event unavailable")?;
            e.result_id = Some(key.clone());
            e.result_ids = vec![key.clone()];
            e.status = EventStatus::Saved;
            e.status_note = None;
            let info = &mut t.implementation;
            if let Some((retry_id, note)) = retry {
                let previous = json!({
                    "candidateId":info["candidateId"], "attempt":info["attempt"],
                    "rationale":info["rationale"], "review":info["review"], "cases":info["cases"],
                    "checks":info["checks"], "planId":info["planId"], "patchId":info["patchId"],
                    "gaps":info["gaps"], "repair":note
                });
                if !info["previousAttempts"].is_array() {
                    info["previousAttempts"] = json!([]);
                }
                info["previousAttempts"]
                    .as_array_mut()
                    .unwrap()
                    .push(previous);
                info["retries"][retry_id] = json!({"note":note,"candidateId":key});
            }
            for field in [
                "attempt",
                "patchId",
                "runId",
                "planId",
                "checkIds",
                "rationale",
                "requestedRunId",
                "requestedChecks",
                "checks",
            ] {
                info.as_object_mut().unwrap().remove(field);
            }
            info["review"] = json!({"required":info["review"]["required"]==true});
            info["cases"] = json!([]);
            info["gaps"] = json!([]);
            info["candidateId"] = json!(key);
            info["attempts"] = json!(attempts + 1);
            info.set_status(ImplementationStatus::Implementing);
            t.prepared_patch = Value::Null;
        }
        t.received(&event_id, claim)?;
        Ok(t.clone())
    })?;
    let rid = arg(&snapshot.implementation, "candidateId")?.to_owned();
    store.materialize(&snapshot, std::slice::from_ref(&rid))?;
    let mut ready = store.replacements(&snapshot, std::slice::from_ref(&rid), claim)?;
    store.claimed(&task.id, claim, None, |t| {
        check(t, req)?;
        check_deadline(t)?;
        ensure!(current(t, &rid), "Stale implementation editor");
        let mut editor = store.resume_reserved(t, &rid, claim, &mut ready)?;
        editor["requestId"] = json!(req);
        editor["scope"] = t.implementation["scope"].clone();
        Ok(editor)
    })
}

fn resume(store: &Store, t: &mut Task, input: &Value, private: bool) -> Result<()> {
    let info = &t.implementation;
    if info.status() == Some(ImplementationStatus::Queued) {
        return Ok(());
    }
    ensure!(
        info.status() == Some(ImplementationStatus::Blocked),
        "Only blocked or queued implementation work can resume"
    );
    check_deadline(t)?;
    check_repair_budget(t)?;
    // Inboxes deduplicate by event ID. A repair is a new dispatch for
    // the same request, independent of the original event's receipt.
    let mut event = event_mut(t)
        .context("Missing implementation event")?
        .clone();
    event.id = id();
    event.status = EventStatus::Saved;
    event.status_note = input["note"].as_str().map(String::from);
    event.received_by = None;
    event.origin_status =
        (!private && crate::origin::active(&store.home, t)).then_some(OriginStatus::Pending);
    t.implementation["repairNote"] = json!(event.status_note);
    t.implementation["eventId"] = json!(event.id);
    t.implementation.set_status(ImplementationStatus::Queued);
    t.events.push(event);
    Ok(())
}

pub fn call(
    service: &std::sync::Arc<crate::server::Service>,
    task: &Task,
    op: &str,
    input: &Value,
    private: bool,
) -> Result<Value> {
    let store = &service.store;
    let req = input["requestId"].as_str();
    if op == "implementation.inspect" {
        if let Some(key) = req
            && task.implementation["requestId"] != key
        {
            let mut historical = task.clone();
            historical.implementation = task
                .implementation_history
                .iter()
                .find(|i| i["requestId"] == key)
                .context("Unknown implementation request")?
                .clone();
            // Keep the retired evidence inspectable without substituting a
            // newer design's instructions, constraints or case board.
            return public(store, &historical);
        }
        return inspect(store, task, private);
    }
    let req = arg(input, "requestId")?;
    let updated = match op {
        "implementation.request" => request(store, task, input, private)?,
        "implementation.reserve" | "implementation.repair" if private => {
            return reserve(store, task, input, op == "implementation.repair");
        }
        "implementation.cancel" | "implementation.review" | "implementation.resume" => {
            let _guard = crate::delivery::checkout_lock(store, task)?;
            let updated = store.participant(&task.id, private, input["claimId"].as_str(), |t| {
                if op == "implementation.cancel"
                    && t.implementation.status() == Some(ImplementationStatus::Cancelled)
                    && t.implementation["requestId"] == req
                {
                    return Ok(t.clone());
                }
                check(t, req)?;
                match op {
                    "implementation.cancel" => retire(t, ImplementationStatus::Cancelled, "Implementation cancelled."),
                    "implementation.review" => {
                        ensure!(
                            !private,
                            "An independent reviewer must record this decision"
                        );
                        let rid = arg(input, "candidateId")?;
                        ensure!(
                            current(t, rid) && t.revision(rid)?.status == RevisionStatus::Ready,
                            "Review the current candidate"
                        );
                        let passed = input["passed"].as_bool().context("Set passed explicitly")?;
                        let note = arg(input, "note")?;
                        let info = &mut t.implementation;
                        ensure!(!passed || info["review"]["passed"] != false,
                            "Repair the blocking review findings in a new candidate before approving");
                        info["review"] = json!({
                            "required": true, "passed": passed, "note": note,
                            "candidateId": rid, "attempt": info["attempt"]
                        });
                        if !passed {
                            block(t, "Resolve the engineering review findings.");
                        } else if info.status() == Some(ImplementationStatus::Blocked) && !failed_case(info) {
                            info.set_status(ImplementationStatus::Candidate);
                            info["gaps"] = json!([]);
                        }
                    }
                    _ => resume(store, t, input, private)?,
                }
                Ok(t.clone())
            })?;
            if op == "implementation.cancel" {
                crate::delivery::cancel_task(&task.id);
                if let Some(rid) = task.implementation["candidateId"].as_str()
                    && let Some(attempt) = task.revision(rid)?.attempt.as_deref()
                {
                    service.jobs.stop_attempt(attempt);
                }
            }
            updated
        }
        _ => bail!("Implementation editing requires the checkout agent"),
    };
    if !private
        && updated.events.iter().any(|e| {
            e.kind == "implement" && e.origin_status.as_ref() == Some(&OriginStatus::Pending)
        })
    {
        crate::origin::wake(service, &task.id);
    }
    if op == "implementation.review" && input["passed"] == true {
        refresh_readiness(store, &updated)?;
        return inspect(store, &store.get(&task.id)?, private);
    }
    inspect(store, &updated, private)
}

// A verdict can be the last outstanding requirement. Re-read the same
// delivery journal as Apply without running project code or issuing a write.
pub fn refresh_readiness(store: &Store, task: &Task) -> Result<()> {
    let info = &task.implementation;
    if active(task)
        && info.status() != Some(ImplementationStatus::Verifying)
        && let Some(id) = info["patchId"].as_str()
    {
        let report = crate::delivery::status(store, task, id)?;
        record(store, task, "review.updated", &report)?;
    }
    Ok(())
}

// Mirror only public progress into SQLite. Polling task.get must see changes to
// a run even when the private verification journal lives outside the database.
pub fn record(store: &Store, task: &Task, op: &str, report: &Value) -> Result<()> {
    let Some(rid) = report["candidateId"].as_str() else {
        return Ok(());
    };
    let update = |t: &mut Task| -> Result<()> {
        if !current(t, rid) || t.implementation["requestId"] != task.implementation["requestId"] {
            return Ok(());
        }
        let info = &mut t.implementation;
        if op == "verification.plan" {
            if info["planId"] != report["planId"] {
                for field in [
                    "patchId",
                    "runId",
                    "checks",
                    "requestedRunId",
                    "requestedChecks",
                ] {
                    info.as_object_mut().unwrap().remove(field);
                }
                if !failed_case(info) && info["review"]["passed"] != false {
                    info.set_status(ImplementationStatus::Candidate);
                }
                info["planId"] = report["planId"].clone();
                info["checkIds"] = json!(
                    report["requirements"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|r| &r["id"])
                        .collect::<Vec<_>>()
                );
                t.prepared_patch = Value::Null;
            }
            return Ok(());
        }
        if report["planId"].is_null() || info["planId"] != report["planId"] {
            return Ok(());
        }
        if op == "patch.prepare" {
            info["patchId"] = report["patchId"].clone();
            t.prepared_patch = json!({"revisionId":report["revisionId"],"candidateId":rid,"patchId":report["patchId"],"planId":info["planId"],"checkIds":info["checkIds"]});
        }
        if info["patchId"] != report["patchId"] {
            return Ok(());
        }
        if op == "verification.started" {
            info["requestedRunId"] = report["requestedRunId"].clone();
            info["requestedChecks"] = report["requestedChecks"].clone();
            if let Some(request) = report["requestedRunId"].as_str() {
                info["runs"][request] = json!({"runId":report["runId"],"patchId":report["patchId"],"checkIds":report["requestedChecks"]});
            }
            info["priorStatus"] = json!(info.status());
            info.set_status(ImplementationStatus::Verifying);
            info["runId"] = report["runId"].clone();
        }
        if op == "verification.finished"
            && (info["runId"] != report["runId"]
                || info.status() != Some(ImplementationStatus::Verifying))
        {
            return Ok(());
        }
        if op == "review.updated"
            && (info.status() == Some(ImplementationStatus::Verifying)
                || info["review"] != task.implementation["review"]
                || info["cases"] != task.implementation["cases"])
        {
            return Ok(());
        }
        if report["verificationScope"] == "destination" && op != "verification.started" {
            if info.status() == Some(ImplementationStatus::Verifying) {
                let prior: Option<ImplementationStatus> =
                    serde_json::from_value(info["priorStatus"].take())?;
                info.set_status(prior);
            }
            return Ok(());
        }
        info["checks"] = json!(
            report["checks"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|r| r["id"].is_string())
                .map(|r| json!({"id":r["id"],"status":r["status"]}))
                .collect::<Vec<_>>()
        );
        info["gaps"] = report["gaps"].clone();
        if matches!(op, "patch.prepare" | "verification.started") {
            return Ok(());
        }
        if report["status"] == PatchStatus::Failed || report["status"] == PatchStatus::Interrupted {
            finish(
                t,
                ImplementationStatus::Blocked,
                "Verification failed or was interrupted. Inspect the checks.",
            );
        } else if t.implementation["review"]["passed"] == false {
            block(t, "Resolve the engineering review findings.");
        } else if failed_case(&t.implementation) {
            finish(
                t,
                ImplementationStatus::Blocked,
                "Candidate case failed. Inspect the evidence and repair the candidate.",
            );
        } else if report["status"] == PatchStatus::Verified
            && gaps(t).is_empty()
            && target(store, t, Some(rid))?.gaps().is_empty()
        {
            if let Some((initial, spent)) = t.implementation["initialSpend"]
                .as_u64()
                .zip(t.automation["spend"]["spentCents"].as_u64())
            {
                t.implementation["spentCents"] = json!(spent.checked_sub(initial));
            }
            finish(t, ImplementationStatus::Verified, "Implementation verified");
        } else {
            t.implementation.set_status(ImplementationStatus::Candidate);
        }
        Ok(())
    };
    if op == "patch.prepare"
        && task.reconciliation.status() == Some(ReconciliationStatus::Accepted)
        && report["planId"].is_string()
    {
        let other = arg(&task.reconciliation, "contributorId")?;
        store.update_pair(&task.id, other, |t, b| {
            let key = arg(&task.reconciliation, "reconciliationId")?;
            ensure!(
                current(t, rid)
                    && t.reconciliation["reconciliationId"] == key
                    && t.reconciliation["ownerId"] == t.id
                    && b.reconciliation["supersededBy"] == key
                    && b.options["delivery"] != "review-only",
                "Reconciliation changed"
            );
            update(t)?;
            ensure!(
                t.implementation["patchId"] == report["patchId"],
                "Stale combined patch"
            );
            for row in [t, b] {
                row.reconciliation["patchId"] = report["patchId"].clone();
            }
            Ok(())
        })
    } else {
        store.update(&task.id, update)
    }
}

#[cfg(test)]
pub fn test_adopt(t: &mut Task, rid: &str) {
    t.edit(rid).unwrap().role = "implementation".into();
    t.implementation = Flow::start(
        ImplementationStatus::Candidate,
        json!({"requestId":id(),"revisionId":t.locked_id,"designDigest":design(t).unwrap(),
        "baselineId":t.revisions[0].id,"candidateId":rid,
        "attempt":t.revision(rid).unwrap().attempt,"requirements":[],"cases":t.cases,
        "scope":{"kind":"feature","paths":["picker.js","picker.test.js","retired.md"]},"rationale":"Implement the reviewed picker layout"}),
    );
}
