//! Whether a checkout still has the source that a task was captured from.
use crate::{checkout, model::Task, source, status::RefreshStatus, store::Store};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeSet, fs};

pub fn changes(store: &Store, task: &Task) -> Result<Value> {
    let manifest = source::inspect(&task.checkout)?;
    let branch = checkout::branch(&task.checkout)?;
    compare(store, task, &manifest, &branch)
}

pub fn compare(
    store: &Store,
    task: &Task,
    manifest: &source::Manifest,
    branch: &str,
) -> Result<Value> {
    let bytes = fs::read(store.manifest(task))?;
    let different = bytes != serde_json::to_vec(manifest)?;
    let mut files = BTreeSet::new();
    if different {
        let before: Value = serde_json::from_slice(&bytes)?;
        let now = serde_json::to_value(manifest)?;
        for map in [&before, &now] {
            for path in map["files"]
                .as_object()
                .context("Missing file manifest")?
                .keys()
            {
                if before["files"][path] != now["files"][path] {
                    files.insert(path.clone());
                }
            }
        }
    }
    Ok(json!({
        "changed": different || branch != task.branch,
        "changedFiles": files, "branch": branch, "head": manifest.head, "index": manifest.index,
        "refresh": task.refresh
    }))
}

pub fn ensure_current(store: &Store, task: &Task) -> Result<()> {
    if !task.standalone {
        ensure!(
            task.refresh.status() != Some(RefreshStatus::Building)
                && changes(store, task)?["changed"] == false,
            "Checkout changed. Wait for the refreshed comparison before reviewing or locking."
        );
    }
    Ok(())
}
