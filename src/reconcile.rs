//! Parallel tasks retain their own instructions, locks and working copies.
//! A combined design is a normal owner-built revision. Its state board is
//! provisional until both tasks are advanced in the same transaction.
use crate::logs::process::LoggedCommand;
use crate::status::{CaseStatus, EventStatus, Flow, ReconciliationStatus, RevisionStatus};
use crate::{
    delivery,
    model::{Case, Event, Revision, Task, arg, id},
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, process::Command};

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let result = Command::new("git")
        .args(["--no-optional-locks", "-C"])
        .arg(root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .args(args)
        .logged_output(args[0])
        .ok()?;
    result
        .status
        .success()
        .then(|| String::from_utf8_lossy(&result.stdout).trim().to_owned())
}

// A feature name or story ID by itself is not a project identity. Do not
// return origin URLs to clients. A remote can contain private information.
fn related(a: &Task, b: &Task) -> bool {
    if a.id == b.id
        || a.feature.trim().is_empty()
        || a.feature != b.feature
        || a.standalone
        || b.standalone
        || a.options["archive"].is_object()
        || b.options["archive"].is_object()
    {
        return false;
    }
    if a.checkout == b.checkout {
        return true;
    }
    let common = |t: &Task| {
        git(
            &t.checkout,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
    };
    if let (Some(x), Some(y)) = (common(a), common(b))
        && x == y
    {
        return true;
    }
    let origin =
        |t: &Task| git(&t.checkout, &["remote", "get-url", "origin"]).filter(|s| !s.is_empty());
    let (x, y) = (origin(a), origin(b));
    let clone_of = |url: &Option<String>, t: &Task| {
        url.as_deref().is_some_and(|s| {
            Path::new(s.strip_prefix("file://").unwrap_or(s))
                .canonicalize()
                .ok()
                .as_ref()
                == Some(&t.checkout)
        })
    };
    x.is_some() && x == y || clone_of(&x, b) || clone_of(&y, a)
}

pub fn can_deliver(store: &Store, task: &Task) -> Result<()> {
    ensure!(
        task.options["delivery"] != "review-only",
        "This task is for review only."
    );
    if let Some(replacement) = task.reconciliation["supersededBy"].as_str() {
        bail!("This patch was superseded by {replacement}.")
    }
    if task.reconciliation.status() == Some(ReconciliationStatus::Accepted) {
        let other = store.get(arg(&task.reconciliation, "contributorId")?)?;
        ensure!(
            task.reconciliation["ownerId"] == task.id
                && (task.options["delivery"] == "owner"
                    || task.options["delivery"].is_null()
                        && task.reconciliation["assignedBy"] == "reviewer")
                && other.options["delivery"] != "review-only"
                && other.reconciliation["supersededBy"]
                    == task
                        .reconciliation
                        .get("reconciliationId")
                        .unwrap_or(&task.reconciliation["patchId"])
                        .clone(),
            "Recheck the combined patch owner and contributor restrictions."
        );
    }
    if task.options["delivery"].is_string() || task.feature != task.story {
        for id in store.ids()? {
            if id == task.id {
                continue;
            }
            let other = store.get(&id)?;
            if other.locked_id.is_some()
                && (other.options["delivery"].is_string() || other.feature != other.story)
                && related(task, &other)
            {
                bail!(
                    "Reconcile the competing design lock in {} before delivery.",
                    other.name
                );
            }
        }
    }
    Ok(())
}

fn reference(store: &Store, t: &Task, r: &Revision, private: bool) -> Value {
    let mut row = json!({"taskId":t.id,"name":t.name,"revisionId":r.id,"label":r.label,"title":r.title,
        "status":r.status,"superseded":r.superseded,"observationId":r.review,"screenObservationId":r.screen_review});
    if r.visible()
        && let Some(attempt) = &r.attempt
    {
        if let Some(path) = &r.preview {
            row["url"] = json!(store.preview_url(attempt, path));
        }
        if let Some(path) = &r.screen_preview {
            row["screenUrl"] = json!(store.preview_url(attempt, path));
        }
        if private {
            row["source"] = json!(store.snapshot(t, r));
            if r.label != "Current" {
                row["patchPath"] = json!(store.root(t).join(attempt).join("changes.patch"));
            }
        }
    }
    row
}

fn feature(store: &Store, task: &Task, private: bool) -> Result<Value> {
    let mut tasks = vec![];
    let mut directions = vec![];
    for key in store.ids()? {
        let t = store.get(&key)?;
        if t.id != task.id && !related(task, &t) {
            continue;
        }
        let revisions = t
            .revisions
            .iter()
            .filter(|r| r.role != "implementation" && r.visible() && r.label != "Current")
            .map(|r| reference(store, &t, r, private))
            .collect::<Vec<_>>();
        let mut row = json!({"taskId":t.id,"name":t.name,"host":t.host,"lockedId":t.locked_id,
            "revisions":revisions,"decision":t.decision,"reserved":t.reserved,
            "delivery":t.options["delivery"],"reconciliation":t.reconciliation});
        if let Some(lock) = &t.locked_id
            && let Ok(r) = t.revision(lock)
        {
            let mut active = reference(store, &t, r, private);
            active["cases"] = store.view(&t, false)?["cases"].take();
            if t.reconciliation["revisionId"] == *lock {
                active["patchId"] = t.reconciliation["patchId"].clone();
            }
            directions.push(active);
        }
        row["history"] = json!(t.lock_history);
        tasks.push(row);
    }
    let active = if directions.len() == 1 {
        directions[0].clone()
    } else {
        Value::Null
    };
    Ok(
        json!({"feature":task.feature,"tasks":tasks,"directions":directions,"active":active,
        "needsReconciliation":directions.len()>1}),
    )
}

fn borrow(store: &Store, t: &Task, input: &Value) -> Result<Value> {
    let other = arg(input, "otherTaskId")?;
    let rid = arg(input, "revisionId")?;
    let request = arg(input, "requestId")?;
    let text = arg(input, "text")?;
    ensure!(text.len() <= 32768, "Feedback too long");
    store.update_pair(&t.id, other, |a, b| {
        ensure!(related(a, b), "Choose another task in this feature");
        let r = b.revision(rid)?;
        ensure!(r.visible(), "Choose a reviewed alternative");
        let view = input["view"].as_str().unwrap_or("component");
        ensure!(matches!(view, "component" | "screen"), "Unknown view");
        let role = input["role"].as_str().unwrap_or("preference");
        ensure!(matches!(role, "preference" | "constraint"), "Unknown role");
        let oid = input["observationId"]
            .as_str()
            .or(if view == "screen" {
                r.screen_review.as_deref()
            } else {
                r.review.as_deref()
            })
            .context("Select a reviewed observation")?;
        let observation = r
            .observations
            .iter()
            .find(|o| o.id == oid)
            .context("Observation from a different revision")?;
        ensure!(
            observation
                .context
                .get("view")
                .and_then(Value::as_str)
                .unwrap_or("component")
                == view,
            "The selected observation is from a different view"
        );
        store.image(b, observation)?;
        let reference = json!({"taskId":b.id,"revisionId":r.id,"label":r.label,"role":role,
            "observationId":oid,"view":view,"region":input["region"],"step":input["step"]});
        if let Some(e) = a.events.iter().find(|e| e.request_id == request) {
            ensure!(
                e.text == text && e.references.first() == Some(&reference),
                "Request ID already in use"
            );
            return Ok(e.receipt());
        }
        // Keep the new round in the recipient's checkout. Passing a foreign
        // revision as its parent would silently import another task's work.
        let base = a
            .locked_id
            .clone()
            .or_else(|| {
                a.revisions
                    .iter()
                    .rev()
                    .find(|r| r.visible() && !r.superseded)
                    .map(|r| r.id.clone())
            })
            .context("Wait for the local preview before borrowing")?;
        let mut references = vec![reference];
        references.extend(a.part_locks.clone());
        let e = Event {
            id: id(),
            kind: "feedback".into(),
            request_id: request.into(),
            text: text.into(),
            status: EventStatus::Saved,
            revision_id: Some(base),
            references,
            ..Default::default()
        };
        let receipt = e.receipt();
        a.events.push(e);
        Ok(receipt)
    })
}

fn original(t: &Task) -> Result<Value> {
    let key = t
        .locked_id
        .as_deref()
        .context("Both tasks need a locked direction")?;
    let r = t.revision(key)?;
    ensure!(
        r.status == RevisionStatus::Ready
            && r.review.is_some()
            && !r.superseded
            && t.pending_lock.is_null(),
        "Finish reviewing both locks before reconciliation"
    );
    let shape = t.cases.iter().map(case_key).collect::<Vec<_>>();
    Ok(
        json!({"taskId":t.id,"revisionId":r.id,"label":r.label,"observationId":r.review,
        "delivery":t.options["delivery"],"role":"constraint","constraints":t.part_locks,
        "version":t.lock_history.len(),"shape":format!("{:x}",Sha256::digest(serde_json::to_vec(&shape)?))}),
    )
}

fn case_key(c: &Case) -> Value {
    json!([
        c.id, c.story, c.width, c.height, c.theme, c.view, c.steps, c.required
    ])
}

fn combined_cases(a: &Task, b: &Task) -> Vec<Case> {
    let mut cases = a.cases.clone();
    for c in &b.cases {
        if cases
            .iter()
            .any(|existing| case_key(existing) == case_key(c))
        {
            continue;
        }
        let mut copy = c.clone();
        if cases.iter().any(|existing| existing.id == c.id) {
            copy.id = format!("{}:{}", b.id, c.id);
            copy.title = format!("{} · {}", b.name, c.title);
        }
        cases.push(copy);
    }
    for case in &mut cases {
        if let Some(key) = case.revision_id.take() {
            case.history.push(key);
        }
        case.status = CaseStatus::Pending;
        case.required = true;
        case.note = None;
        case.error = None;
        case.observation_id = None;
    }
    cases
}

fn snapshot(store: &Store, t: &Task) -> Result<Value> {
    let manifest = serde_json::to_value(source::inspect(&t.checkout)?)?;
    let stored: Value = serde_json::from_slice(&fs::read(store.manifest(t))?)?;
    ensure!(
        manifest == stored
            && manifest["head"] == t.head
            && manifest["index"] == t.index
            && delivery::branch(&t.checkout)? == t.branch,
        "Delivery target changed. Refresh its source first."
    );
    Ok(
        json!({"head":t.head,"branch":t.branch,"index":t.index,"baselineId":t.revisions[0].id,
        "digest":format!("{:x}",Sha256::digest(serde_json::to_vec(&manifest)?))}),
    )
}

fn proposal_id(task: &Task) -> Option<&str> {
    let event = task.reconciliation["eventId"].as_str()?;
    task.events
        .iter()
        .find(|e| e.id == event)?
        .result_id
        .as_deref()
}

pub fn proposal_task(task: &Task, revision_id: &str) -> Result<Task> {
    let mut board = task.clone();
    if task.reconciliation.status() == Some(ReconciliationStatus::Proposed)
        && proposal_id(task) == Some(revision_id)
    {
        let r = board.revision(revision_id)?;
        ensure!(
            r.status == RevisionStatus::Ready && !r.superseded,
            "Review the combined revision first"
        );
        board.cases = serde_json::from_value(task.reconciliation["cases"].clone())?;
        board.locked_id = Some(revision_id.into());
        board.inventory(&json!({"cases":[]}))?;
    }
    Ok(board)
}

fn choose_owner(a: &Task, b: &Task, desired: Option<&str>, private: bool) -> Result<bool> {
    for task in [a, b] {
        let role = &task.options["delivery"];
        ensure!(
            role != "review-only",
            "Review-only work cannot be delivered by another task. Resolve that restriction first."
        );
        ensure!(
            role.is_null() || role == "owner" || role == "contributor",
            "Unknown delivery scope. Select an owner or contributor."
        );
    }
    let automatic = match (
        a.options["delivery"] == "owner",
        b.options["delivery"] == "owner",
    ) {
        (true, false) => Some(a.id.as_str()),
        (false, true) => Some(b.id.as_str()),
        _ => None,
    };
    let selected = desired.or(automatic);
    ensure!(
        selected.is_some() && (!private || selected == automatic),
        "Ownership is unclear. The reviewer must select one authorized delivering task."
    );
    let chosen = [a, b]
        .into_iter()
        .find(|t| Some(t.id.as_str()) == selected)
        .context("Choose one of these two tasks to deliver the design")?;
    ensure!(
        chosen.options["delivery"] != "contributor",
        "The selected task has no authority for the full change."
    );
    Ok(chosen.id == a.id)
}

fn propose(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Value> {
    let other = arg(input, "otherTaskId")?;
    if private {
        store.claimed(&task.id, input["claimId"].as_str(), None, |_| Ok(()))?;
    }
    store.update_pair(&task.id, other, |a, b| {
        prepare_proposal(store, a, b, input, private)
    })
}

fn prepare_proposal(
    store: &Store,
    a: &mut Task,
    b: &mut Task,
    input: &Value,
    private: bool,
) -> Result<Value> {
    let request = arg(input, "requestId")?;
    let desired = input["ownerId"].as_str();
    ensure!(related(a, b), "Choose another task in this feature");
    if a.reconciliation["requestId"] == request {
        ensure!(
            a.reconciliation["id"] == b.reconciliation["id"]
                && a.reconciliation["requestedOwner"] == input["ownerId"],
            "Request ID already in use"
        );
        return Ok(a.reconciliation.clone().into_value());
    }
    for t in [&*a, &*b] {
        ensure!(
            t.reconciliation.status() != Some(ReconciliationStatus::Proposed),
            "Finish reviewing the current proposal"
        );
        ensure!(
            t.reconciliation["supersededBy"].is_null(),
            "Resolve this with the delivering task"
        );
    }
    let proposal_id = id();
    let mut proposal = Flow::start(
        ReconciliationStatus::Proposed,
        json!({"id":proposal_id,"requestId":request,"requestedOwner":input["ownerId"],
        "locks":[original(a)?,original(b)?]}),
    );
    let owner_choice = choose_owner(a, b, desired, private).and_then(|first| {
        // Check before a wake-up. The eventual round reservation charges
        // exactly once and checks again if the budget changed meanwhile.
        let owner = if first { &*a } else { &*b };
        crate::policy::reserve(&mut owner.automation.clone(), 1, owner.decision == "agent")?;
        Ok(first)
    });
    let first = match owner_choice {
        Ok(choice) => choice,
        Err(reason) => {
            proposal.set_status(ReconciliationStatus::Conflict);
            proposal["reason"] = json!(reason.to_string());
            a.reconciliation = proposal.clone();
            b.reconciliation = proposal.clone();
            return Ok(proposal.into_value());
        }
    };
    let (owner, contributor) = if first { (a, b) } else { (b, a) };
    let base = snapshot(store, owner)?;
    let originals = vec![original(owner)?, original(contributor)?];
    let event = Event {
        id: id(),
        request_id: proposal_id,
        count: Some(1),
        text: format!(
            "Combine both locked designs for {}. Use reconciliation.inspect. Verify every state and constraint before acceptance.",
            owner.feature
        ),
        kind: "reconcile".into(),
        status: EventStatus::Saved,
        revision_id: owner.locked_id.clone(),
        references: originals.clone(),
        ..Default::default()
    };
    proposal["locks"] = json!(originals);
    proposal["base"] = base;
    proposal["ownerId"] = json!(owner.id);
    proposal["assignedBy"] = json!(if desired.is_some() && !private {
        "reviewer"
    } else {
        "scope"
    });
    proposal["contributorId"] = json!(contributor.id);
    proposal["eventId"] = json!(event.id);
    proposal["cases"] = json!(combined_cases(owner, contributor));
    owner.events.push(event);
    owner.reconciliation = proposal.clone();
    contributor.reconciliation = proposal.clone();
    Ok(proposal.into_value())
}

fn inspect(store: &Store, t: &Task, private: bool) -> Result<Value> {
    let mut entry = t.reconciliation.clone().into_value();
    let Some(owner_id) = entry["ownerId"].as_str() else {
        return Ok(entry);
    };
    let owner = store.get(owner_id)?;
    let contributor = store.get(arg(&entry, "contributorId")?)?;
    let mut comparison = vec![];
    for (i, original) in [&owner, &contributor].iter().enumerate() {
        let r = original.revision(arg(&entry["locks"][i], "revisionId")?)?;
        comparison.push(reference(store, original, r, private));
    }
    let revision = entry["revisionId"]
        .as_str()
        .map(String::from)
        .or_else(|| proposal_id(&owner).map(String::from));
    if let Some(key) = revision {
        let r = owner.revision(&key)?;
        if r.visible() {
            comparison.push(reference(store, &owner, r, private));
            if entry["status"] == ReconciliationStatus::Proposed {
                if r.superseded || check_proposal(&owner, &contributor, &key).is_err() {
                    // Keep the historical comparison available so the
                    // reviewer can reject a now-stale proposal and retry.
                    entry["stale"] = json!(true);
                    entry["reason"] = json!(
                        "The original locks or cases changed. Keep them separate and request a new combination."
                    );
                } else {
                    let board = proposal_task(&owner, &key)?;
                    entry["cases"] = store.view(&board, false)?["cases"].take();
                }
            }
        }
        entry["revisionId"] = json!(key);
    }
    entry["comparison"] = json!(comparison);
    entry["viewSettings"] = owner.view_settings;
    entry["reserved"] = json!(owner.reserved || contributor.reserved);
    Ok(entry)
}

fn check_proposal(a: &Task, b: &Task, key: &str) -> Result<()> {
    ensure!(
        a.reconciliation.status() == Some(ReconciliationStatus::Proposed)
            && b.reconciliation == a.reconciliation
            && proposal_id(a) == Some(key),
        "This proposal is no longer current"
    );
    ensure!(
        a.reconciliation["locks"] == json!([original(a)?, original(b)?]),
        "A lock, constraint or case changed. Re-evaluate the proposal."
    );
    Ok(())
}

fn review(store: &Store, a: &mut Task, b: &mut Task, input: &Value) -> Result<Value> {
    let key = arg(input, "revisionId")?;
    check_proposal(a, b, key)?;
    let mut board = proposal_task(a, key)?;
    board.review_case(input)?;
    let oid = arg(input, "observationId")?;
    let obs = board
        .revision(key)?
        .observations
        .iter()
        .find(|o| o.id == oid && o.kind == "render")
        .context("Capture the proposed case before reviewing")?;
    store.image(a, obs)?;
    a.reconciliation["cases"] = json!(board.cases);
    b.reconciliation = a.reconciliation.clone();
    Ok(a.reconciliation.clone().into_value())
}

fn accept(
    store: &Store,
    a: &mut Task,
    b: &mut Task,
    input: &Value,
    private: bool,
) -> Result<Value> {
    let key = arg(input, "revisionId")?;
    let reason = arg(input, "reason")?;
    if a.reconciliation.status() == Some(ReconciliationStatus::Accepted)
        && a.reconciliation["revisionId"] == key
        && b.reconciliation["id"] == a.reconciliation["id"]
    {
        ensure!(
            input["compatible"] == true && a.reconciliation["reason"] == reason,
            "This revision is already accepted with a different decision"
        );
        return Ok(a.reconciliation.clone().into_value());
    }
    let mut choice = a.reconciliation.clone();
    choice["revisionId"] = json!(key);
    choice["reason"] = json!(reason);
    if input["compatible"] == false {
        // A refresh or changed inventory can invalidate acceptance. Still
        // allow a rejection of this exact proposal so both locks can move.
        ensure!(
            a.reconciliation.status() == Some(ReconciliationStatus::Proposed)
                && b.reconciliation == a.reconciliation
                && proposal_id(a) == Some(key),
            "This proposal is no longer current"
        );
        choice.set_status(ReconciliationStatus::Conflict);
        a.reconciliation = choice.clone();
        b.reconciliation = choice.clone();
        return Ok(choice.into_value());
    }
    check_proposal(a, b, key)?;
    let mut board = proposal_task(a, key)?;
    ensure!(
        input["compatible"] == true,
        "Confirm that both locks and all constraints hold"
    );
    ensure!(
        !private
            || [&*a, &*b]
                .iter()
                .all(|t| t.decision == "agent" && !t.reserved),
        "The reviewer holds the next design choice. Keep both locks."
    );
    ensure!(
        snapshot(store, a)? == choice["base"],
        "Refresh the changed destination and verify again"
    );
    choice.set_status(ReconciliationStatus::Accepted);
    choice["by"] = json!(if private { "agent" } else { "reviewer" });
    board.reconciliation = choice.clone();
    ensure!(
        board.gaps().is_empty(),
        "Inspect the combined design: {}",
        board.gaps().join(", ")
    );
    // Ownership is settled now. Only the owner may attach a verified implementation later.
    let reconciliation_id = id();
    choice["reconciliationId"] = json!(reconciliation_id);
    choice["cases"] = json!(board.cases);
    for t in [&mut *a, &mut *b] {
        t.lock_history.push(
            json!({"by":choice["by"],"reason":reason,"revisionId":key,"taskId":board.id,
            "replaces":t.locked_id,"reconciliationId":reconciliation_id,"cases":t.cases,"constraints":t.part_locks}),
        );
        t.reconciliation = choice.clone();
    }
    a.locked_id = Some(key.into());
    a.cases = board.cases;
    b.locked_id = None;
    b.reconciliation["supersededBy"] = json!(reconciliation_id);
    Ok(choice.into_value())
}

pub fn call(store: &Store, task: &Task, op: &str, input: &Value, private: bool) -> Result<Value> {
    match op {
        "feature.inspect" => feature(store, task, private),
        "feature.borrow" => borrow(store, task, input),
        "reconciliation.propose" => propose(store, task, input, private),
        "reconciliation.inspect" => inspect(store, task, private),
        "reconciliation.review" | "reconciliation.accept" => {
            let owner = arg(&task.reconciliation, "ownerId")?;
            let contributor = arg(&task.reconciliation, "contributorId")?;
            ensure!(
                owner == task.id || (!private && contributor == task.id),
                "Use the delivering task for the combined revision"
            );
            let owner_task = store.get(owner)?;
            if private {
                store.claimed(owner, input["claimId"].as_str(), None, |_| Ok(()))?;
            }
            let _guard = delivery::checkout_lock(store, &owner_task)?;
            store.update_pair(owner, contributor, |a, b| {
                if op == "reconciliation.review" {
                    review(store, a, b, input)
                } else {
                    accept(store, a, b, input, private)
                }
            })
        }
        _ => bail!("Unknown reconciliation operation"),
    }
}
