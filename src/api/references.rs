//! Reference images that inform a design.
use super::Operation;
use crate::references;
use serde_json::json;

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::task("reference.add", |r, task| {
        references::add(r.store(), task, r.input)
    })
    .workspace(),
    Operation::task("reference.import", |r, task| {
        references::import(r.store(), task, r.input)
    })
    .workspace(),
    Operation::task("reference.list", |_, task| Ok(json!(task.materials))).workspace(),
    Operation::task("reference.read", |r, task| {
        references::read(r.store(), task, r.input, r.private)
    })
    .workspace(),
    Operation::task("reference.use", |r, task| {
        references::record_use(r.store(), task, r.input, r.private)
    })
    .workspace(),
    Operation::task("reference.save", |r, task| {
        references::save(r.store(), task, r.input)
    })
    .workspace(),
    Operation::task("reference.library", |r, _| {
        references::list_library(r.store())
    })
    .workspace(),
];
