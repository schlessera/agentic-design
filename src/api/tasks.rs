//! Tasks and their projects: open, list, refresh, import and export. Also the
//! conversation between the reviewer and the agent.
use super::{Operation, Request, change, confirm};
use crate::{
    dispatch,
    model::{Task, arg, round_number},
    origin, portable, project, refresh,
    status::{EventStatus, OriginStatus},
    view,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::path::Path;

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::service("task.list", list).workspace(),
    Operation::service("task.bind", |r| bind(r, r.input)).manager(),
    Operation::task("task.get", get).workspace().archived(),
    Operation::key("task.candidates", |r, key| r.store().candidates(key)).workspace(),
    Operation::key("task.resume", resume).workspace(),
    Operation::task("task.refresh", refresh_task).workspace(),
    Operation::task("task.changes", |r, task| refresh::inspect(r.store(), task)).workspace(),
    Operation::service("project.defaults", |r| project::defaults(r.store())).manager(),
    Operation::service("project.discover", |r| {
        project::discover(&r.store().home, r.input)
    })
    .manager(),
    Operation::service("project.create", create).manager(),
    Operation::task("project.adapt", adapt).workspace(),
    Operation::task("project.counterpart", counterpart).workspace(),
    Operation::service("session.import", |r| {
        imported(r, portable::import_session(r.store(), r.input)?)
    })
    .manager(),
    Operation::service("archive.import", |r| {
        let pool = r.service.jobs.render_pool();
        pool.set_home(&r.store().home);
        imported(
            r,
            portable::import_archive_with_pool(r.store(), pool, r.input)?,
        )
    })
    .manager(),
    Operation::task("session.export", |r, task| {
        portable::export_session(r.store(), task)
    })
    .archived(),
    Operation::task("artifact.export", |r, task| {
        let pool = r.service.jobs.render_pool();
        pool.set_home(&r.store().home);
        portable::export_artifact_with_pool(r.store(), pool, task, r.input, r.private)
    })
    .workspace()
    .archived(),
    Operation::task("feedback.submit", submit).workspace(),
    Operation::task("feedback.reply", reply),
    Operation::key("reviewer.confirm", confirm),
    Operation::task("decision.set", decide)
        .workspace()
        .confirmable(),
];

fn list(r: &mut Request) -> Result<Value> {
    let (store, input) = (r.store(), r.input);
    let ids = match &r.scope {
        Some(id) => vec![id.clone()],
        None => store.ids()?,
    };
    ensure!(
        input.get("checkout").is_none_or(Value::is_string),
        "Expected checkout path"
    );
    let checkout = input["checkout"].as_str().map(Path::new);
    ensure!(
        checkout.is_none() || input["all"] != true,
        "Choose checkout or all"
    );
    let mut tasks = Vec::new();
    for id in ids {
        let t = store.get(&id)?;
        if checkout.is_some_and(|p| t.checkout != p && t.origin_checkout.as_deref() != Some(p)) {
            continue;
        }
        tasks.push(if !r.private && input["projectIndex"] == true {
            view::row(store, &t)?
        } else if r.private && input["summary"] == true {
            json!({
                "id":t.id,"name":t.name,"feature":t.feature,"story":t.story,
                "checkout":t.origin_checkout.as_ref().unwrap_or(&t.checkout),
                "host":t.host,"standalone":t.standalone,"decision":t.decision,
                "brief":t.events.first().map(|e| e.text.chars().take(240).collect::<String>()),
                "pending":t.events.iter().filter(|e| e.status != EventStatus::Acted).count(),
                "lockedId":t.locked_id
            })
        } else {
            r.view(&t)?
        });
    }
    Ok(json!(tasks))
}

fn bind(r: &Request, input: &Value) -> Result<Value> {
    let thread = input["originThread"].as_str().filter(|_| r.private);
    start(r, project::open(r.store(), input, thread)?)
}

fn create(r: &mut Request) -> Result<Value> {
    bind(r, &project::create(r.store(), r.input)?)
}

fn adapt(r: &mut Request, task: &Task) -> Result<Value> {
    start(r, project::adapt(r.store(), task, r.input, r.private)?)
}

// Open a task and build its Current design in the background.
fn start(r: &Request, task: Task) -> Result<Value> {
    let mut view = r.view(&task)?;
    view["url"] = json!(r.service.pair_url(&task.id));
    #[cfg(not(test))]
    r.service.jobs.warmup_home(&r.store().home);
    if task.baseline {
        #[cfg(test)]
        r.service.jobs.warmup_home(&r.store().home);
        let service = r.service.clone();
        r.service.previews.spawn(move || {
            // Jobs records the result, including background failures.
            let _ = service.jobs.build(
                &service.store,
                &task.id,
                &task.revisions[0].id,
                None,
                &Value::Null,
            );
        });
    } else {
        #[cfg(not(test))]
        r.service.jobs.warmup_task(r.store(), &task);
    }
    Ok(view)
}

fn imported(r: &Request, task: Task) -> Result<Value> {
    let mut view = r.view(&task)?;
    view["url"] = json!(r.service.pair_url(&task.id));
    Ok(view)
}

fn counterpart(r: &mut Request, task: &Task) -> Result<Value> {
    let key = project::counterpart(task)?;
    let other = r.store().get(key)?;
    ensure!(
        project::counterpart(&other)? == task.id,
        "The linked project changed"
    );
    Ok(json!({"id":key,"url":r.service.pair_url(key)}))
}

pub(super) fn get_reply(r: &mut Request, key: &str, compact: bool) -> Result<super::Reply> {
    let store = r.store();
    let (task, version) = store.get_versioned(key)?;
    if r.input["watch"] != false {
        refresh::watch(r.service, &task);
    }
    let activity = r.service.hosts.activity(&task.id);
    if r.input["ifCursor"].is_null() && activity.is_none() {
        return Ok(super::Reply::Raw(view::full_cached_bytes(
            store, &task, version, r.private, compact,
        )?));
    }
    let cursor = if let Some(previous) = r.input["ifCursor"].as_str() {
        let cursor = view::cursor(store, &task, r.private, &activity)?;
        if previous == cursor {
            return Ok(super::Reply::Value(
                json!({"unchanged":true,"cursor":cursor}),
            ));
        }
        Some(cursor)
    } else {
        None
    };
    let mut view = r.view(&task)?;
    if let Some(cursor) = cursor {
        view["cursor"] = json!(cursor);
    }
    if let Some(activity) = activity {
        view["piActivity"] = activity;
    }
    Ok(super::Reply::Value(view))
}

fn get(r: &mut Request, task: &Task) -> Result<Value> {
    let store = r.store();
    // A worker can report its shared task index while no canvas is open.
    // Listing a checkout must not launch preview builds.
    if r.input["watch"] != false {
        refresh::watch(r.service, task);
    }
    let activity = r.service.hosts.activity(&task.id);
    let cursor = if let Some(previous) = r.input["ifCursor"].as_str() {
        let cursor = view::cursor(store, task, r.private, &activity)?;
        if previous == cursor {
            return Ok(json!({"unchanged":true,"cursor":cursor}));
        }
        Some(cursor)
    } else {
        None
    };
    let mut view = r.view(task)?;
    if let Some(cursor) = cursor {
        view["cursor"] = json!(cursor);
    }
    if let Some(activity) = activity {
        view["piActivity"] = activity;
    }
    Ok(view)
}

fn resume(r: &mut Request, key: &str) -> Result<Value> {
    r.view(&r.store().resume(key, arg(r.input, "candidateId")?)?)
}

#[cfg_attr(test, allow(dead_code))]
fn refresh_slot_count(task: &Task) -> usize {
    let round = task
        .revisions
        .iter()
        .filter(|rev| !rev.superseded)
        .filter_map(|rev| round_number(&rev.label))
        .max();
    let locked_label = task
        .locked_id
        .as_deref()
        .and_then(|key| task.revision(key).ok())
        .map(|rev| rev.label.as_str());
    let variations = task
        .revisions
        .iter()
        .filter(|rev| {
            rev.label != "Current"
                && rev.role != "implementation"
                && !rev.superseded
                && (rev.visible() || rev.refreshed && rev.editable())
                && (round_number(&rev.label) == round
                    || locked_label == Some(rev.label.as_str())
                    || task.pending_lock["revisionId"] == rev.id
                    || task.pending_lock["replacementId"] == rev.id)
        })
        .count();
    usize::from(task.baseline) + variations
}

fn refresh_task(r: &mut Request, task: &Task) -> Result<Value> {
    #[cfg(not(test))]
    if !task.standalone {
        r.service.jobs.warmup_home(&r.store().home);
        let slots = refresh_slot_count(task);
        if slots > 1 {
            r.service.jobs.warmup_slots(r.store(), task, slots);
        }
    }
    r.view(&refresh::update(
        r.store(),
        &r.service.jobs,
        task,
        r.claim(),
    )?)
}

fn submit(r: &mut Request, task: &Task) -> Result<Value> {
    let store = r.store();
    let mut retry = false;
    let receipt = store.update(&task.id, |t| {
        let before = t.events.len();
        let receipt = t.submit(r.input)?;
        retry = t.events.len() == before;
        if !r.private && !retry && origin::active(&store.home, t) {
            let event = t.events.last_mut().unwrap();
            event.origin_status = Some(OriginStatus::Pending);
            return Ok(event.receipt());
        }
        Ok(receipt)
    })?;
    r.trace["retry"] = json!(retry);
    if !r.private && receipt["originStatus"] == OriginStatus::Pending {
        dispatch::wake(r.service, &task.id);
    }
    Ok(receipt)
}

fn reply(r: &mut Request, task: &Task) -> Result<Value> {
    r.store()
        .claimed(&task.id, r.claim(), None, |t| t.reply(r.input))
}

fn decide(r: &mut Request, task: &Task) -> Result<Value> {
    r.view(&change(r, task, true, |t| {
        t.decide(arg(r.input, "decision")?, !r.private)
    })?)
}
