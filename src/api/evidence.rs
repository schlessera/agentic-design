//! Captures of a design and the verdicts on them.
use super::{Operation, Request, change};
use crate::{
    implementation,
    model::{Task, arg},
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{collections::HashSet, fs};

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::task("evidence.read", |r, task| read(r, task, r.input, r.private))
        .workspace()
        .archived(),
    Operation::task("observation.record", |r, task| {
        r.store().observe(task, r.input)
    })
    .workspace()
    .archived(),
    Operation::task("preview.capture", |r, task| {
        r.trace_event(task);
        capture(r, task, false)
    }),
    Operation::task("preview.foundations", |r, task| capture(r, task, true)),
    Operation::task("state.capture", |r, task| capture(r, task, false)),
    Operation::task("state.captureBatch", capture_batch),
    Operation::task("state.review", review).workspace(),
    Operation::task("state.reviewBatch", review_batch),
];

/// Find an observation and return its image. A reviewer only sees captures of
/// the current attempt of a finished revision.
pub(super) fn read(r: &Request, t: &Task, input: &Value, private: bool) -> Result<Value> {
    let revision = t.revision(arg(input, "revisionId")?)?;
    ensure!(private || revision.visible(), "Awaiting review");
    let key = arg(input, "observationId")?;
    let observation = revision
        .observations
        .iter()
        .find(|o| o.id == key)
        .context("Unknown observation")?;
    ensure!(
        private || Some(&observation.attempt) == revision.attempt.as_ref(),
        "Unreviewed attempt"
    );
    let image = r.store().image(t, observation)?;
    Ok(if private {
        json!({"imagePath":image,"kind":observation.kind})
    } else {
        json!({"png":STANDARD.encode(fs::read(image)?)})
    })
}

fn capture(r: &Request, task: &Task, foundations: bool) -> Result<Value> {
    let rid = r.input["revisionId"]
        .as_str()
        .or_else(|| {
            task.cases
                .iter()
                .find(|c| r.input["caseId"] == c.id)?
                .revision_id
                .as_deref()
        })
        .context("Choose a revision or case")?;
    let candidate = implementation::review_target(r.store(), task, rid)?;
    r.service
        .jobs
        .capture(r.store(), &candidate, r.input, foundations)
}

fn capture_batch(r: &mut Request, task: &Task) -> Result<Value> {
    let board = implementation::review_target(r.store(), task, arg(r.input, "revisionId")?)?;
    r.service.jobs.capture_batch(r.store(), &board, r.input)
}

fn review(r: &mut Request, task: &Task) -> Result<Value> {
    let store = r.store();
    read(r, task, r.input, r.private)?;
    let rid = arg(r.input, "revisionId")?;
    let updated = change(r, task, !r.private, |t| {
        if t.revision(rid)?.role == "implementation" {
            implementation::review_cases(store, t, rid, std::slice::from_ref(r.input), false)?;
            return Ok(());
        }
        t.review_case(r.input)
    })?;
    if implementation::current(&updated, rid) {
        implementation::refresh_readiness(store, &updated)?;
        return r.view(&store.get(&task.id)?);
    }
    r.view(&updated)
}

fn review_batch(r: &mut Request, task: &Task) -> Result<Value> {
    let store = r.store();
    let rid = arg(r.input, "revisionId")?;
    let reviews = r.input["reviews"].as_array().context("Expected reviews")?;
    ensure!((1..=32).contains(&reviews.len()), "Select 1 to 32 cases");
    let mut unique = HashSet::new();
    let mut entries = Vec::new();
    for review in reviews {
        let case = arg(review, "caseId")?;
        ensure!(unique.insert(case), "Duplicate case in batch");
        ensure!(
            review["passed"].is_boolean(),
            "Specify a verdict for every case"
        );
        let entry = json!({"revisionId":rid,"caseId":case,"observationId":arg(review,"observationId")?,
            "passed":review["passed"],"note":arg(review,"note")?});
        read(r, task, &entry, true)?;
        entries.push(entry);
    }
    let result = store.claimed(&task.id, r.claim(), None, |t| {
        if t.revision(rid)?.role == "implementation" {
            implementation::review_cases(store, t, rid, &entries, true)
        } else {
            t.review_cases(rid, &entries)
        }
    })?;
    if implementation::current(task, rid) {
        implementation::refresh_readiness(store, &store.get(&task.id)?)?;
    }
    Ok(result)
}
