//! Project policy, spending limits and optional project integration.
use super::Operation;
use crate::policy;

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::task("policy.get", |r, task| policy::view(r.store(), task)).workspace(),
    Operation::task("policy.inspect", |r, task| {
        policy::record_inspection(r.store(), task, r.input)
    }),
    Operation::task("policy.reserveSpend", |r, task| {
        policy::update_spend(r.store(), task, r.input, policy::reserve_spend)
    }),
    Operation::task("policy.settleSpend", |r, task| {
        policy::update_spend(r.store(), task, r.input, policy::settle_spend)
    }),
    Operation::task("policy.reportSpend", |r, task| {
        policy::update_spend(r.store(), task, r.input, policy::report_spend)
    }),
    Operation::task("integration.status", |_, task| {
        policy::integration_status(task)
    })
    .workspace(),
    Operation::task("integration.preview", |r, task| {
        policy::preview_integration(r.store(), task, r.input)
    })
    .workspace(),
    Operation::task("integration.apply", |r, task| {
        policy::apply_integration(r.store(), task, r.input, r.private, false)
    })
    .workspace(),
    Operation::task("integration.authorizeApply", |r, task| {
        policy::apply_integration(r.store(), task, r.input, r.private, true)
    })
    .workspace(),
];
