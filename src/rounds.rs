//! Rounds of alternatives and the working copies that agents edit.
use crate::{
    model::{Revision, Task, WorkingCopy, arg, candidate, id, round_number},
    policy, source,
    status::{RefreshStatus, RevisionStatus},
    store::Store,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

/// A new working copy, made before the transaction that gives it to a
/// revision. Removed if no revision takes it.
pub struct Editor {
    copy: WorkingCopy,
    from: PathBuf,
    dir: PathBuf,
    taken: bool,
}

impl Drop for Editor {
    fn drop(&mut self) {
        if !self.taken {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

// Allocate all labels in the receipt transaction. Copying a large checkout
// must not block other listeners. A retried reservation can finish any
// missing copies after a crash, without consuming another round or budget.
pub fn reserve(
    store: &Store,
    task: &str,
    event_id: &str,
    claim: Option<&str>,
    input: &Value,
) -> Result<Value> {
    let (snapshot, ids) = store.claimed(task, claim, None, |t| {
        let e = t
            .events
            .iter()
            .find(|e| e.id == event_id)
            .context("Unknown event in task")?
            .clone();
        ensure!(
            e.kind != "question" && e.reply.is_none(),
            "This request is for discussion only"
        );
        ensure!(
            e.kind != "implement",
            "Use implementation.reserve for this request"
        );
        ensure!(
            !matches!(e.kind.as_str(), "verify" | "recheck"),
            "This event needs verification, not a new round"
        );
        t.received(event_id, claim)?;
        let mut ids = e.slots();
        let requested = input["count"].as_u64().map(|n| n as usize);
        if let Some(n) = requested {
            ensure!(
                (1..=26).contains(&n) && e.count.is_none_or(|v| v == n),
                "Count differs from the saved request"
            );
        }
        if ids.is_empty() {
            let count = requested.or(e.count).unwrap_or(1);
            ensure!((1..=26).contains(&count), "Choose 1 to 26 alternatives");
            let refinement = e.case_id.is_some();
            // A stale parent could turn a sibling added during refresh
            // into a deletion, even if it is outside this editor's scope.
            let current = &t.revisions[0].id;
            let usable = |r: &Revision| {
                r.role != "implementation" && !r.superseded && (&r.id == current || r.base_id.as_ref() == Some(current))
            };
            let base = if refinement {
                t.revision(
                    t.locked_id
                        .as_deref()
                        .context("Lock a direction before state work")?,
                )?
            } else if let Some(rid) = input["baseId"]
                .as_str()
                .or(e.revision_id.as_deref())
                .or_else(|| e.references.first()?.get("revisionId")?.as_str())
            {
                let r = t.revision(rid)?;
                ensure!(r.visible(), "Base revision is not available");
                r
            } else {
                t.revisions
                    .iter()
                    .rev()
                    .find(|r| r.visible() && usable(r))
                    .unwrap_or(&t.revisions[0])
            };
            ensure!(
                usable(base) && t.refresh.status() != Some(RefreshStatus::Building),
                "The source or direction changed. Choose the refreshed revision as baseId before reserving a round."
            );
            let (parent, prior_label) = (base.id.clone(), base.label.clone());
            let round = t
                .revisions
                .iter()
                .filter_map(|r| round_number(&r.label))
                .max()
                .unwrap_or(0)
                + 1;
            if !refinement && !t.automation.is_null() {
                policy::reserve(&mut t.automation, count, t.decision == "agent")?;
            }
            for n in 0..count {
                let label = if refinement {
                    prior_label.clone()
                } else {
                    format!("{round}{}", (b'a' + n as u8) as char)
                };
                let mut r = Revision::draft(label, Some(parent.clone()));
                r.references = e.references.clone();
                r.base_id = Some(t.revisions[0].id.clone());
                r.case_id = e.case_id.clone();
                if refinement {
                    r.previous_id = Some(parent.clone());
                }
                let info = &input["directions"][n];
                r.title = info["title"].as_str().map(String::from);
                r.intent = info["intent"].as_str().map(String::from);
                r.views = vec!["component".into()];
                if info["screen"] == true
                    || t.view == "screen"
                    || input["requireScreen"] == true
                {
                    r.views.push("screen".into())
                }
                ids.push(r.id.clone());
                t.revisions.push(r);
            }
            let event = t.events.iter_mut().find(|e| e.id == event_id).unwrap();
            event.result_ids = ids.clone();
            event.result_id = ids.first().cloned();
            event.count = Some(count);
        }
        ensure!(
            requested.is_none_or(|n| n == ids.len()),
            "A retry must reserve the original number of alternatives"
        );
        for key in &ids {
            let r = t.revision(key)?;
            if r.working_copy.is_none()
                && r.status == RevisionStatus::Draft
                && !store.root(t).join(key).join("source").exists()
            {
                let scope = t.input_scope.clone();
                let r = t.edit(key)?;
                r.working_copy = Some(WorkingCopy {
                    scope,
                    id: r.id.clone(),
                    owner: claim.map(String::from),
                });
            }
        }
        Ok((t.clone(), ids))
    })?;
    materialize(store, &snapshot, &ids)?;
    let mut ready = replacements(store, &snapshot, &ids, claim)?;
    store.claimed(task, claim, None, |t| {
        let slots = ids
            .iter()
            .map(|rid| resume_reserved(store, t, rid, claim, &mut ready))
            .collect::<Result<Vec<_>>>()?;
        let mut response = slots.first().context("No reserved alternatives")?.clone();
        response["slots"] = json!(slots);
        Ok(response)
    })
}

pub fn materialize(store: &Store, snapshot: &Task, ids: &[String]) -> Result<()> {
    let mut groups: Vec<(PathBuf, Option<&crate::scope::Scope>, Vec<PathBuf>)> = Vec::new();
    for key in ids {
        let r = snapshot.revision(key)?;
        if r.status != RevisionStatus::Draft {
            continue;
        }
        let dest = store.working_copy(snapshot, r);
        if dest.is_dir() {
            continue;
        }
        let base = snapshot.revision(r.parent.as_deref().context("Missing parent")?)?;
        let base_snapshot = store.snapshot(snapshot, base);
        let scope = r.working_copy.as_ref().and_then(|c| c.scope.as_ref());
        if let Some((_, _, dests)) = groups
            .iter_mut()
            .find(|(b, s, _)| *b == base_snapshot && *s == scope)
        {
            dests.push(dest);
        } else {
            groups.push((base_snapshot, scope, vec![dest]));
        }
    }
    let materialize_group = |(base_snapshot, scope, dests): &(
        PathBuf,
        Option<&crate::scope::Scope>,
        Vec<PathBuf>,
    )|
     -> Result<()> {
        let mut temps = Vec::with_capacity(dests.len());
        let mut staged = Vec::with_capacity(dests.len());
        for dest in dests {
            let dir = dest.parent().unwrap();
            fs::create_dir_all(dir)?;
            let temp = tempfile::tempdir_in(dir)?;
            staged.push(temp.path().join("source"));
            temps.push(temp);
        }
        let staged_refs: Vec<&std::path::Path> = staged.iter().map(PathBuf::as_path).collect();
        source::project_many(base_snapshot, &staged_refs, *scope)?;
        for (src, dest) in staged.into_iter().zip(dests.iter()) {
            if let Err(e) = fs::rename(src, dest)
                && !dest.is_dir()
            {
                return Err(e.into());
            }
        }
        drop(temps);
        Ok(())
    };
    if groups.len() <= 1 {
        for group in &groups {
            materialize_group(group)?;
        }
        return Ok(());
    }
    let req_id = crate::logs::request_id();
    let results: Vec<Result<()>> = std::thread::scope(|s| {
        let handles: Vec<_> = groups
            .iter()
            .map(|group| {
                let req = req_id.clone();
                s.spawn(move || crate::logs::scoped(req, || materialize_group(group)))
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    for res in results {
        res?;
    }
    Ok(())
}

/// Make the working copies that `resume_reserved` will need. The copy can
/// take long, so call this before the transaction. It checks each again.
pub fn replacements(
    store: &Store,
    task: &Task,
    ids: &[String],
    claim: Option<&str>,
) -> Result<Vec<Editor>> {
    let mut todo = Vec::new();
    for rid in ids {
        let r = task.revision(rid)?;
        if let Some(from) = replacement(store, task, r, claim) {
            todo.push((r, from));
        }
    }
    if todo.len() <= 1 {
        let mut ready = Vec::with_capacity(todo.len());
        for (r, from) in todo {
            ready.push(copy_editor(store, task, r, claim, from)?);
        }
        return Ok(ready);
    }
    let req_id = crate::logs::request_id();
    let results: Vec<Result<Editor>> = std::thread::scope(|s| {
        let handles: Vec<_> = todo
            .into_iter()
            .map(|(r, from)| {
                let req = req_id.clone();
                s.spawn(move || {
                    crate::logs::scoped(req, || copy_editor(store, task, r, claim, from))
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    results.into_iter().collect()
}

/// The source for a new working copy, if this one cannot be continued.
fn replacement(store: &Store, task: &Task, r: &Revision, claim: Option<&str>) -> Option<PathBuf> {
    let owner = r.working_copy.as_ref().and_then(|d| d.owner.as_deref());
    if r.status == RevisionStatus::Pending {
        // A lost review image cannot authorize a reveal. Rebuild the
        // sealed input, even if an old editor has since changed the draft.
        reservation(store, task, r)
            .is_err()
            .then(|| store.snapshot(task, r))
    } else if r.editable() && owner != claim {
        // A disconnected agent may still have an editor or command open
        // in the old directory. Keep its saved edits, then isolate writes.
        Some(store.working_copy(task, r))
    } else {
        None
    }
}

pub fn resume_reserved(
    store: &Store,
    task: &mut Task,
    rid: &str,
    claim: Option<&str>,
    ready: &mut Vec<Editor>,
) -> Result<Value> {
    let r = task.revision(rid)?;
    match replacement(store, task, r, claim) {
        Some(from) => replace_editor(store, task, rid, claim, from, ready),
        None => reservation(store, task, r),
    }
}

fn replace_editor(
    store: &Store,
    task: &mut Task,
    rid: &str,
    claim: Option<&str>,
    from: PathBuf,
    ready: &mut Vec<Editor>,
) -> Result<Value> {
    let r = task.revision(rid)?;
    let scope = r.working_copy.as_ref().and_then(|c| c.scope.as_ref());
    let mut editor = match ready
        .iter()
        .position(|e| e.from == from && e.copy.scope.as_ref() == scope)
    {
        Some(n) => ready.swap_remove(n),
        None => copy_editor(store, task, r, claim, from)?,
    };
    editor.taken = true;
    let r = task.edit(rid)?;
    if r.status == RevisionStatus::Pending {
        r.status = RevisionStatus::Interrupted;
        r.error = Some("Review image unavailable. Rebuild this revision.".into());
    }
    // Even a partially reviewed attempt needs both views inspected
    // again after a correction or a missing-image rebuild.
    r.preview = None;
    r.screen_preview = None;
    r.review = None;
    r.screen_review = None;
    r.note = None;
    r.screen_note = None;
    r.host = None;
    r.working_copy = Some(editor.copy.clone());
    reservation(store, task, task.revision(rid)?)
}

fn copy_editor(
    store: &Store,
    task: &Task,
    r: &Revision,
    claim: Option<&str>,
    from: PathBuf,
) -> Result<Editor> {
    let copy = WorkingCopy {
        scope: r.working_copy.as_ref().and_then(|c| c.scope.clone()),
        id: id(),
        owner: claim.map(String::from),
    };
    let dir = store.root(task).join(&copy.id);
    fs::create_dir(&dir)?;
    let editor = Editor {
        copy,
        from,
        dir,
        taken: false,
    };
    source::project(
        &editor.from,
        &editor.dir.join("source"),
        editor.copy.scope.as_ref(),
    )?;
    Ok(editor)
}

fn reservation(store: &Store, t: &Task, r: &Revision) -> Result<Value> {
    let mut reply = json!({"id":r.id,"label":r.label,"status":r.status});
    r.describe_review(&mut reply);
    if r.status == RevisionStatus::Pending {
        let obs = r
            .observations
            .iter()
            .find(|o| o.kind == "render" && Some(&o.attempt) == r.attempt.as_ref())
            .context("Missing review render")?;
        if let Some(screen) = r.observations.iter().find(|o| {
            o.kind == "render"
                && o.attempt == obs.attempt
                && o.context.get("view") == Some(&json!("screen"))
        }) {
            reply["screenImagePath"] = json!(store.image(t, screen)?);
            reply["screenObservationId"] = json!(screen.id);
        }
        reply["observationId"] = json!(obs.id);
        reply["imagePath"] = json!(store.image(t, obs)?);
        reply["diffPath"] = json!(store.root(t).join(&obs.attempt).join("changes.patch"));
    } else if r.editable() {
        reply["dir"] = json!(store.working_copy(t, r));
        if let Some(scope) = r.working_copy.as_ref().and_then(|c| c.scope.as_ref()) {
            reply["inputScope"] = json!(scope);
        }
        reply["editorId"] = json!(r.working_copy.as_ref().map_or(&r.id, |c| &c.id));
    }
    Ok(reply)
}

/// The same for `record_review`, which corrects a design that failed.
pub fn correction(store: &Store, task: &Task, input: &Value, claim: Option<&str>) -> Vec<Editor> {
    let failed = input["passed"] == false || input["screenPassed"] == false;
    input["revisionId"]
        .as_str()
        .filter(|rid| failed && !candidate::current(task, rid))
        .and_then(|rid| task.revision(rid).ok())
        .filter(|r| r.status == RevisionStatus::Pending && !r.refreshed && r.label != "Current")
        // The transaction explains why a review is not possible.
        .and_then(|r| copy_editor(store, task, r, claim, store.snapshot(task, r)).ok())
        .into_iter()
        .collect()
}

pub fn record_review(
    store: &Store,
    task: &mut Task,
    input: &Value,
    claim: Option<&str>,
    ready: &mut Vec<Editor>,
) -> Result<Value> {
    let rid = arg(input, "revisionId")?;
    let mut reply = task.review(input)?;
    if reply["status"] == RevisionStatus::Failed {
        if candidate::current(task, rid) {
            // A failed visual review still refers to a sealed candidate.
            // Preserve it as the parent of an explicit, budgeted repair.
            let revision = task.edit(rid)?;
            revision.status = RevisionStatus::Rejected;
            let finding = revision.error.clone().context("Missing review finding")?;
            task.implementation["attempt"] = json!(revision.attempt);
            candidate::block(task, &finding);
            reply["nextAction"] = json!("implementation.repair");
            return Ok(reply);
        }
        // Correct the exact source the agent saw. Late edits to the
        // previous working directory must not sneak into the retry.
        let from = store.snapshot(task, task.revision(rid)?);
        let patch = from.with_file_name("changes.patch");
        task.edit(rid)?.rejected_digest = Some(source::digest(&patch)?);
        reply["correction"] = replace_editor(store, task, rid, claim, from, ready)?;
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn a_new_agent_gets_a_copy_made_before_the_transaction() -> Result<()> {
        let sandbox = tempfile::tempdir()?;
        let root = sandbox.path().canonicalize()?;
        let store = Store::open(root.join("home"), 0)?;
        let mut task = Task::new(&json!({}), root.clone(), "base".into(), "index".into())?;
        let mut revision = Revision::draft("1a".into(), None);
        revision.working_copy = Some(WorkingCopy {
            scope: None,
            id: revision.id.clone(),
            owner: Some("first agent".into()),
        });
        let rid = revision.id.clone();
        task.revisions.push(revision);
        store.insert(&task)?;
        let draft = store.root(&task).join(&rid).join("source");
        fs::create_dir_all(&draft)?;
        fs::write(draft.join("picker.txt"), "unfinished")?;

        let ids = [rid.clone()];
        let agent = Some("second agent");
        assert!(replacements(&store, &task, &ids, Some("first agent"))?.is_empty());
        let folders = || fs::read_dir(store.root(&task)).unwrap().count();
        drop(replacements(&store, &task, &ids, agent)?);
        assert_eq!(folders(), 1, "An unused copy must not stay");

        let mut ready = replacements(&store, &task, &ids, agent)?;
        fs::remove_dir_all(draft)?;
        let editor = store.update(&task.id, |t| {
            resume_reserved(&store, t, &rid, agent, &mut ready)
        })?;
        drop(ready);
        let dir = Path::new(arg(&editor, "dir")?);
        assert_eq!(fs::read_to_string(dir.join("picker.txt"))?, "unfinished");
        Ok(())
    }
}
