//! Updates, backups and disk space.
use super::{Operation, Request};
use crate::{model::arg, storage};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::path::PathBuf;

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::service("service.status", status).during_update(),
    Operation::service("service.drain", |r| r.service.drain()).exclusive(|_| true),
    Operation::service("service.backup", backup),
    Operation::service("storage.report", |r| storage::report(r.store())),
    Operation::service("storage.prune", prune).exclusive(confirmed),
    Operation::service("task.delete", delete).exclusive(confirmed),
];

// Without a confirmation, these only list what they would remove.
fn confirmed(input: &Value) -> bool {
    input["confirm"] == true
}

fn status(_: &mut Request) -> Result<Value> {
    Ok(json!({
        "version":crate::runtime::SERVICE_PROTOCOL,
        "releaseVersion":env!("CARGO_PKG_VERSION"),
        "pid":std::process::id()
    }))
}

fn backup(r: &mut Request) -> Result<Value> {
    let dest = PathBuf::from(arg(r.input, "path")?);
    ensure!(dest.is_absolute(), "Use an absolute backup path");
    // A review accepted during the copy must not remove the draft that the
    // copied database still names.
    let _drafts = r.service.editor_cleanup.blocking_write();
    r.store().backup(&dest)?;
    Ok(json!({"path":dest}))
}

fn prune(r: &mut Request) -> Result<Value> {
    storage::prune(r.service, confirmed(r.input))
}

fn delete(r: &mut Request) -> Result<Value> {
    storage::delete(r.service, r.input, confirmed(r.input))
}
