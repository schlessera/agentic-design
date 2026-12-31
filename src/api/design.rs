//! Rounds of alternatives: build, compare, review, lock and combine them.
use super::{Operation, Request, change, evidence};
use crate::{
    freshness,
    model::{Task, arg, candidate},
    reconcile, rounds, source,
    status::{EventStatus, RefreshStatus, RevisionStatus},
    view,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

const CONFIRM_LOCK: &str = "Confirm a direction using design lock";

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::task("round.reserve", |r, task| {
        r.service.jobs.warmup();
        let res = rounds::reserve(
            r.store(),
            &task.id,
            arg(r.input, "eventId")?,
            r.claim(),
            r.input,
        )?;
        let slot_count = res["slots"].as_array().map_or(0, Vec::len);
        if slot_count > 1 {
            r.service.jobs.warmup_slots(r.store(), task, slot_count);
        }
        Ok(res)
    }),
    Operation::task("preview.build", build),
    Operation::task("job.cancel", cancel),
    Operation::task("review.record", review),
    Operation::task("comparison.set", compare)
        .workspace()
        .archived(),
    Operation::task("comparison.read", |r, task| {
        view::comparison(r.store(), task, r.input)
    }),
    Operation::task("state.inventory", |r, task| {
        r.view(&change(r, task, !r.private, |t| t.inventory(r.input))?)
    })
    .workspace(),
    Operation::task("direction.lock", lock).workspace(),
    Operation::task("direction.confirm", confirm_lock).otherwise(CONFIRM_LOCK),
    Operation::task("direction.unlock", unlock)
        .workspace()
        .confirmable(),
    Operation::task("feature.inspect", |r, task| {
        reconcile::feature(r.store(), task, r.private)
    })
    .workspace(),
    Operation::task("feature.borrow", |r, task| {
        reconcile::borrow(r.store(), task, r.input)
    })
    .workspace(),
    Operation::task("reconciliation.propose", |r, task| {
        reconcile::propose(r.store(), task, r.input, r.private)
    })
    .workspace()
    .confirmable(),
    Operation::task("reconciliation.inspect", |r, task| {
        reconcile::inspect(r.store(), task, r.private)
    })
    .workspace(),
    Operation::task("reconciliation.review", |r, task| {
        reconcile::review(r.store(), task, r.input, r.private)
    })
    .workspace(),
    Operation::task("reconciliation.accept", |r, task| {
        reconcile::accept(r.store(), task, r.input, r.private)
    })
    .workspace()
    .confirmable(),
];

fn build(r: &mut Request, task: &Task) -> Result<Value> {
    r.trace_event(task);
    let rid = arg(r.input, "revisionId")?;
    if task.revision(rid)?.role == "implementation" {
        freshness::ensure_current(r.store(), task)?;
    }
    r.service
        .jobs
        .build(r.store(), &task.id, rid, r.claim(), r.input)
}

fn cancel(r: &mut Request, task: &Task) -> Result<Value> {
    r.trace_event(task);
    r.service
        .jobs
        .cancel(r.store(), &task.id, arg(r.input, "revisionId")?, r.claim())
}

fn compare(r: &mut Request, task: &Task) -> Result<Value> {
    r.view(&change(r, task, true, |t| t.set_comparison(r.input))?)
}

fn lock(r: &mut Request, task: &Task) -> Result<Value> {
    freshness::ensure_current(r.store(), task)?;
    r.view(&change(r, task, !r.private, |t| {
        t.choose_direction(r.input, !r.private)
    })?)
}

// `design lock` asks the reviewer at the terminal, so this is their choice
// although the CLI sends it.
fn confirm_lock(r: &mut Request, task: &Task) -> Result<Value> {
    freshness::ensure_current(r.store(), task)?;
    ensure!(r.input["confirm"] == true, CONFIRM_LOCK);
    r.view(&change(r, task, true, |t| {
        if let Some(expected) = r.input.get("expectedLockedId") {
            ensure!(
                *expected == json!(t.locked_id)
                    && t.revision(arg(r.input, "revisionId")?)?.status == RevisionStatus::Ready,
                "Selection changed. Review the current alternatives."
            );
        }
        t.choose_direction(r.input, true)
    })?)
}

fn unlock(r: &mut Request, task: &Task) -> Result<Value> {
    r.view(&change(r, task, !r.private, |t| {
        t.unlock_direction(r.input, !r.private)
    })?)
}

fn review(r: &mut Request, task: &Task) -> Result<Value> {
    r.trace_event(task);
    let (store, input, claim) = (r.store(), r.input, r.claim());
    freshness::ensure_current(store, task)?;
    if let Some(key) = input["screenObservationId"].as_str() {
        let screen = json!({"revisionId":input["revisionId"],"observationId":key});
        evidence::read(r, task, &screen, true)?;
    }
    evidence::read(r, task, input, true)?;
    let rid = arg(input, "revisionId")?;
    let mut ready = rounds::correction(store, task, input, claim);
    let (reply, released) = store.claimed(&task.id, claim, Some(rid), |t| {
        ensure!(
            t.refresh.status() != Some(RefreshStatus::Building),
            "Refresh is in progress"
        );
        let pending = t.revision(rid)?.status == RevisionStatus::Pending;
        let review = rounds::record_review(store, t, input, claim, &mut ready)?;
        if review["status"] == RevisionStatus::Ready {
            candidate::reviewed(t, rid)?;
        }
        r.trace["complete"] = json!(
            t.events
                .iter()
                .any(|e| r.trace["eventId"] == e.id && e.status == EventStatus::Acted)
        );
        let revision = t.revision(rid)?;
        let released =
            (pending && review["status"] == RevisionStatus::Ready && revision.label != "Current")
                .then(|| {
                    (
                        store.working_copy(t, revision),
                        store.snapshot(t, revision),
                        revision.working_copy.as_ref().and_then(|d| d.scope.clone()),
                    )
                });
        Ok((review, released))
    })?;
    // The accepted revision has a snapshot. Remove its editable draft.
    if let Some((draft, snapshot, scope)) = released
        && let Ok(guard) = r.service.editor_cleanup.clone().try_read_owned()
    {
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            source::release_editor(&draft, &snapshot, scope.as_ref())
        });
    }
    Ok(reply)
}
