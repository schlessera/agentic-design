//! Coding sessions that work on a task.
use super::{Operation, Request};
use crate::{
    hosts::{self, pi_models},
    model::{Task, arg},
};
use anyhow::{Result, ensure};
use serde_json::Value;

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::task("host.status", |r, task| {
        Ok(r.service.hosts.status(task, r.private))
    })
    .workspace(),
    Operation::task("host.attach", attach)
        .otherwise("Attach from the coding session in the original checkout"),
    Operation::task("host.piModels", models).workspace(),
    Operation::task("host.launchPi", launch)
        .workspace()
        .confirmable(),
    Operation::task("host.stopPi", stop)
        .workspace()
        .confirmable(),
    Operation::key("host.offer", |r, key| {
        r.store().offer(key, arg(r.input, "targetTaskId")?)
    }),
    Operation::key("host.connect", |r, key| r.store().connect(key, r.input)),
    Operation::key("host.disconnect", |r, key| {
        r.store().disconnect(key, r.input)
    }),
    Operation::key("host.next", |r, key| {
        hosts::next_event(r.store(), key, r.input)
    }),
    Operation::key("host.received", |r, key| {
        r.store().receive_event(key, r.input)
    }),
];

fn attach(r: &mut Request, task: &Task) -> Result<Value> {
    r.view(&r.service.hosts.attach(r.store(), task, r.input)?)
}

fn models(r: &mut Request, task: &Task) -> Result<Value> {
    ensure!(!r.private, "List Pi models in the workspace");
    Ok(pi_models(task))
}

// Pi can cause charges, so an agent must not start or stop it.
fn confirmed(r: &Request) -> Result<()> {
    ensure!(
        !r.private && r.input["confirm"] == true,
        "Confirm this Pi action in the workspace"
    );
    Ok(())
}

fn launch(r: &mut Request, task: &Task) -> Result<Value> {
    confirmed(r)?;
    r.view(&r.service.hosts.launch(r.store(), &task.id, r.input)?)
}

fn stop(r: &mut Request, task: &Task) -> Result<Value> {
    confirmed(r)?;
    r.view(&r.service.hosts.stop(r.store(), &task.id)?)
}
