//! Checking a patch and writing it to the checkout.
use super::{Operation, Request};
use crate::{
    delivery::{self, Confirmed},
    implementation::{self, Progress},
    model::{Task, arg, candidate},
    policy, project,
    status::ImplementationStatus,
};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::task("verification.plan", plan)
        .otherwise("Register project checks from the trusted CLI"),
    Operation::task("patch.prepare", prepare).workspace(),
    Operation::task("patch.inspect", inspect).workspace(),
    Operation::task("patch.verify", verify).workspace(),
    Operation::task("patch.cancel", cancel).workspace(),
    Operation::task("patch.apply", apply).workspace(),
    Operation::task("patch.authorizeApply", authorize_apply).workspace(),
    Operation::task("patch.undo", |r, task| undo(r, task, Confirmed::Studio)).workspace(),
    Operation::task("patch.authorizeUndo", |r, task| {
        undo(r, task, Confirmed::Terminal)
    })
    .workspace(),
    Operation::task("delivery.record", |r, task| {
        delivery::record_delivery(r.store(), task, r.input)
    }),
];

fn plan(r: &mut Request, task: &Task) -> Result<Value> {
    let report = delivery::plan_checks(r.store(), task, r.input)?;
    implementation::record(r.store(), task, Progress::Planned, &report)?;
    Ok(report)
}

fn prepare(r: &mut Request, task: &Task) -> Result<Value> {
    let report = delivery::prepare_patch(r.store(), task, r.input, r.private)?;
    implementation::record(r.store(), task, Progress::Prepared, &report)?;
    Ok(report)
}

fn cancel(r: &mut Request, task: &Task) -> Result<Value> {
    let report = delivery::cancel_patch(r.store(), task, r.input, r.private)?;
    implementation::record(r.store(), task, Progress::Cancelled, &report)?;
    Ok(report)
}

// A starter project follows the state of its patch in the checkout.
fn delivered(r: &Request, task: &Task, report: Value) -> Result<Value> {
    project::delivered(r.store(), task, &report, false)?;
    Ok(report)
}

fn inspect(r: &mut Request, task: &Task) -> Result<Value> {
    delivered(
        r,
        task,
        delivery::inspect_patch(r.store(), task, r.input, r.private)?,
    )
}

fn check_policy(r: &Request, task: &Task) -> Result<()> {
    match &task.locked_id {
        Some(key) => policy::check_delivery(r.store(), task, key),
        None => Ok(()),
    }
}

fn apply(r: &mut Request, task: &Task) -> Result<Value> {
    if r.private && r.input["patchId"].is_null() {
        bail!("Unknown operation for an agent. Confirm writes with design apply");
    }
    write(r, task, Confirmed::Studio)
}

fn authorize_apply(r: &mut Request, task: &Task) -> Result<Value> {
    write(r, task, Confirmed::Terminal)
}

fn write(r: &Request, task: &Task, by: Confirmed) -> Result<Value> {
    check_policy(r, task)?;
    delivered(
        r,
        task,
        delivery::apply_patch(r.store(), task, r.input, r.private, by)?,
    )
}

fn undo(r: &Request, task: &Task, by: Confirmed) -> Result<Value> {
    delivered(
        r,
        task,
        delivery::undo_patch(r.store(), task, r.input, r.private, by)?,
    )
}

fn verify(r: &mut Request, task: &Task) -> Result<Value> {
    check_policy(r, task)?;
    let (service, input, private) = (r.service, r.input, r.private);
    // A second tab may retry before the first receipt has reached SQLite.
    // Serialize only registration. The runner owns neither this nor the
    // checkout lock while installing dependencies and running tests.
    let _start = service.verification_starts.lock().unwrap();
    let task = &service.store.get(&task.id)?;
    let background = input["background"] == true;
    let client_id = if background {
        Some(arg(input, "runId")?)
    } else {
        None
    };
    let key = arg(input, "patchId")?;
    if let Some(client_id) = client_id {
        ensure!(
            task.implementation["patchId"] == key,
            "Select the prepared implementation patch"
        );
        if let Some(previous) = task.implementation["runs"].get(client_id) {
            ensure!(
                previous["patchId"] == key && previous["checkIds"] == input["checkIds"],
                "Run ID used for different checks"
            );
            let mut observed = delivery::inspect_patch(&service.store, task, input, private)?;
            ensure!(
                task.implementation["runId"] == previous["runId"],
                "Verification was superseded"
            );
            observed["runId"] = previous["runId"].clone();
            return Ok(observed);
        }
    }
    let (report, run) =
        delivery::start_verification(&service.store, task, input, private, background)?;
    let generation = arg(&report, "runId")?.to_owned();
    let mut receipt = report.clone();
    receipt["requestedRunId"] = json!(client_id);
    receipt["requestedChecks"] = input["checkIds"].clone();
    implementation::record(&service.store, task, Progress::Started, &receipt)?;
    let store = service.store.clone();
    let task = task.clone();
    drop(_start);
    let finish = move || {
        let completed = delivery::finish_verification(&store, run).and_then(|result| {
            implementation::record(&store, &task, Progress::Finished, &result)?;
            project::delivered(&store, &task, &result, true)?;
            Ok(result)
        });
        if completed.is_err() {
            let _ = store.update(&task.id, |t| {
                if t.implementation.status() == Some(ImplementationStatus::Verifying) && t.implementation["runId"] == generation {
                    candidate::block(t, "Verification interrupted or superseded. Inspect the patch before retrying.");
                }
                Ok(())
            });
        }
        completed
    };
    if !background {
        return finish();
    }
    service.deliveries.spawn(move || {
        let _ = finish();
    });
    Ok(report)
}
