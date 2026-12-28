//! Task-local activation, exploration usage and model cost reservations.
//! Design delegation and checkout permissions are independent of these settings.
use crate::status::{EventStatus, RevisionStatus, SpendStatus};
use crate::{
    model::{Task, arg},
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

const PROJECT: &str = ".agentic-design/project.json";
const PERSONAL: &str = "settings.json";
const INSTRUCTIONS: &str = "AGENTS.md";
const MAX_FILE: u64 = 1024 * 1024;
const MAX_INT: u64 = (1 << 53) - 1; // Exact in the JS clients as well as Rust.
const HOST_PAUSE: &str =
    "This host cannot enforce a hard ceiling. Use policy.reserveSpend with a capped provider.";

#[derive(PartialEq, Serialize)]
struct FileState {
    text: String,
    mode: u32,
}

fn read(root: &Path, name: &str) -> Result<Option<FileState>> {
    let path = root.join(name);
    if name == PROJECT {
        match fs::symlink_metadata(path.parent().unwrap()) {
            Ok(meta) => ensure!(
                meta.is_dir(),
                "Expected an ordinary .agentic-design directory"
            ),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        }
    }
    let file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("Cannot read {name}")),
    };
    let meta = file.metadata()?;
    ensure!(meta.is_file(), "Expected a regular file at {name}");
    let mut text = String::new();
    file.take(MAX_FILE + 1).read_to_string(&mut text)?;
    ensure!(
        text.len() as u64 <= MAX_FILE && !text.contains('\0'),
        "Expected UTF-8 text up to 1 MiB at {name}"
    );
    Ok(Some(FileState {
        text,
        mode: meta.permissions().mode() & 0o777,
    }))
}

fn parse_settings(file: Option<&FileState>, name: &str) -> Result<Value> {
    let Some(file) = file else {
        return Ok(json!({}));
    };
    let data: Value =
        serde_json::from_str(&file.text).with_context(|| format!("Invalid settings in {name}"))?;
    ensure!(data.is_object(), "Expected an object in {name}");
    Ok(data)
}

pub(crate) fn settings(root: &Path, name: &str) -> Result<Value> {
    parse_settings(read(root, name)?.as_ref(), name)
}

fn project_execution(project: &Value) -> Result<&'static str> {
    match project.get("execution") {
        None => Ok("native"),
        Some(value) if value == "native" => Ok("native"),
        Some(value) if value == "container" => Ok("container"),
        _ => bail!("Expected execution to be native or container in {PROJECT}"),
    }
}

/// A project may require isolation. It cannot waive the task's own choice.
pub(crate) fn execution(checkout: &Path, requested: &str) -> Result<&'static str> {
    let project = project_execution(&settings(checkout, PROJECT)?)?;
    match requested {
        "container" => Ok("container"),
        "native" => Ok(project),
        _ => bail!("Unknown execution mode"),
    }
}

// Check the live project and the exact source about to run. The two can
// differ when a checkout changes after binding or a draft edits the policy.
pub(crate) fn execution_for_source(
    store: &Store,
    task_id: &str,
    source: &Path,
) -> Result<&'static str> {
    let task = store.get(task_id)?;
    let mode = execution(&task.checkout, &task.execution)?;
    if mode != task.execution {
        store.update(task_id, |t| {
            t.execution = mode.into();
            Ok(())
        })?;
    }
    execution(source, mode)
}

fn boolean(data: &Value, key: &str) -> Result<Option<bool>> {
    data.get(key)
        .map(|v| {
            v.as_bool()
                .with_context(|| format!("Expected boolean {key}"))
        })
        .transpose()
}

fn amount(value: &Value, key: &str) -> Result<u64> {
    value
        .as_u64()
        .filter(|v| *v <= MAX_INT)
        .with_context(|| format!("Expected a nonnegative safe integer for {key}"))
}

fn overlay(limits: &mut Value, data: &Value) -> Result<()> {
    if let Some(fields) = data.get("limits") {
        for (key, value) in fields.as_object().context("Expected a limits object")? {
            ensure!(
                matches!(
                    key.as_str(),
                    "rounds" | "alternatives" | "minutes" | "ceilingCents"
                ),
                "Unknown limit {key}"
            );
            let n = amount(value, key)?;
            ensure!(
                key != "minutes" || n <= MAX_INT / 60_000,
                "Invalid minute limit"
            );
            limits[key] = json!(n);
        }
    }
    Ok(())
}

fn activation(personal: &Value, project: &Value, task: &Value) -> Result<(bool, &'static str)> {
    let mut setting = (false, "default");
    for (layer, source) in [(personal, "personal"), (project, "project"), (task, "task")] {
        if let Some(value) = boolean(layer, "autoDesign")? {
            setting = (value, source);
        }
    }
    if boolean(project, "mandatory")? == Some(true) {
        setting = (true, "project-mandate");
    }
    Ok(setting)
}

fn delegation(project: &Value, task: &Value) -> Result<&'static str> {
    let mut result = "reported";
    for layer in [project, task] {
        if let Some(value) = layer.get("policy") {
            ensure!(
                value == "reported" || value == "verified",
                "Unknown delegation policy"
            );
            if value == "verified" {
                result = "verified";
            }
        }
    }
    Ok(result)
}

pub fn resolve(home: &Path, checkout: &Path, input: &Value) -> Result<Value> {
    let personal = settings(home, PERSONAL)?;
    let project = settings(checkout, PROJECT)?;
    let (active, source) = activation(&personal, &project, input)?;
    let mut limits = json!({"rounds":3, "alternatives":10, "minutes":30});
    for layer in [&personal, &project, input] {
        overlay(&mut limits, layer)?;
    }
    let mut policy = json!({
        "active":active, "source":source, "mandatory":source=="project-mandate",
        "delegationPolicy":delegation(&project,input)?, "hookAvailable":false,
        "check":if active {"outstanding"} else {"off"},
        "limits":limits, "usage":{"rounds":0,"alternatives":0,"startedAtMs":null},
        "spend":reported_spend(&input["spend"])?,
    });
    if let Some(value) = input.get("autoDesign") {
        policy["autoDesign"] = value.clone();
    }
    route(&mut policy, &personal)?;
    progress(&mut policy, now_ms()?)?;
    Ok(policy)
}

fn now_ms() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

fn progress(policy: &mut Value, now: u64) -> Result<()> {
    let used = &policy["usage"];
    let left = |key| -> Result<u64> {
        Ok(amount(&policy["limits"][key], key)?.saturating_sub(amount(&used[key], key)?))
    };
    let rounds = left("rounds")?;
    let alternatives = left("alternatives")?;
    let elapsed = match used["startedAtMs"].as_u64() {
        Some(start) => now
            .checked_sub(start)
            .context("Clock moved backwards during exploration")?,
        None => 0,
    };
    let millis =
        (amount(&policy["limits"]["minutes"], "minutes")? * 60_000).saturating_sub(elapsed);
    let reason = if rounds == 0 {
        Some("Round limit reached")
    } else if alternatives == 0 {
        Some("Alternative limit reached")
    } else if millis == 0 {
        Some("Exploration time limit reached")
    } else {
        None
    };
    policy["remaining"] =
        json!({"rounds":rounds,"alternatives":alternatives,"milliseconds":millis});
    policy["stopReason"] = json!(reason);
    Ok(())
}

// The caller reserves a whole round in the same transaction that allocates its
// slots. Reusing an event, completing a state or verifying a build skips this.
pub fn reserve(policy: &mut Value, count: usize, delegated: bool) -> Result<()> {
    ensure!(count > 0, "A round needs at least one alternative");
    if policy.is_null() {
        // Old sessions predate policy snapshots.
        *policy = json!({"limits":{"rounds":3,"alternatives":10,"minutes":30},
            "usage":{"rounds":0,"alternatives":0,"startedAtMs":null}});
    }
    let now = now_ms()?;
    progress(policy, now)?;
    if delegated {
        if let Some(reason) = policy["stopReason"].as_str() {
            bail!("{reason}. State work and verification remain available.");
        }
        let left = amount(&policy["remaining"]["alternatives"], "alternatives")?;
        ensure!(
            count as u64 <= left,
            "Alternative limit: only {left} slots remain"
        );
    }
    let usage = &mut policy["usage"];
    if usage["startedAtMs"].is_null() {
        usage["startedAtMs"] = json!(now);
    }
    for (key, delta) in [("rounds", 1), ("alternatives", count as u64)] {
        let n = amount(&usage[key], key)?;
        ensure!(delta <= MAX_INT - n, "Invalid exploration count");
        usage[key] = json!(n + delta);
    }
    progress(policy, now)
}

fn reported_spend(data: &Value) -> Result<Value> {
    ensure!(
        data.is_null() || data.is_object(),
        "Expected a spend object"
    );
    let kind = data.get("kind").map_or(Some("unavailable"), Value::as_str);
    ensure!(
        matches!(kind, Some("measured" | "estimated" | "unavailable")),
        "Unknown spend kind"
    );
    for key in ["spentCents", "inFlightCents"] {
        if !data[key].is_null() {
            amount(&data[key], key)?;
        }
    }
    if !data["provider"].is_null() {
        arg(data, "provider")?;
    }
    Ok(json!({
        "kind":kind, "spentCents":data["spentCents"], "inFlightCents":data["inFlightCents"],
        "requestedProvider":data["provider"], "reservations":{}
    }))
}

// Provider approval belongs to local settings. Neither project nor task JSON
// may declare a new provider trusted, or turn estimates into hard guarantees.
fn route(policy: &mut Value, personal: &Value) -> Result<()> {
    let ceiling = policy["limits"]
        .get("ceilingCents")
        .map(|v| amount(v, "ceilingCents"))
        .transpose()?;
    let spend = &mut policy["spend"];
    ensure!(spend["reservations"].is_object(), "Missing cost ledger");
    let requested = spend["requestedProvider"].as_str();
    let mut selected = requested;
    let mut remaining = None;
    let mut reason = None;
    if let Some(limit) = ceiling {
        let mut providers = personal["providers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| p["preapproved"] == true && p["hardCap"] == true)
            .filter_map(|p| p["id"].as_str().filter(|id| !id.trim().is_empty()));
        selected = providers
            .clone()
            .find(|&id| Some(id) == requested)
            .or_else(|| providers.next());
        match (
            spend["spentCents"].as_u64(),
            spend["inFlightCents"].as_u64(),
        ) {
            _ if spend["overrun"] == true => {
                reason = Some(
                    "The provider exceeded its authorized maximum. Reconcile charges before continuing",
                );
            }
            (Some(paid), Some(flight)) if spend["kind"] == "measured" => {
                let left = limit.saturating_sub(paid).saturating_sub(flight);
                remaining = Some(left);
                if left == 0 {
                    reason = Some("Spending ceiling reached or fully reserved");
                } else if selected.is_none() {
                    reason = Some("No preapproved provider can enforce the remaining ceiling");
                }
            }
            (_, None) => reason = Some("Maximum outstanding charges are unknown"),
            _ => reason = Some("Measured prior charges are required for a hard ceiling"),
        }
    }
    let fallback = selected.is_some() && selected != requested;
    spend["provider"] = json!(selected);
    spend["fallback"] = json!(fallback);
    spend["remainingCents"] = json!(remaining);
    spend["blocked"] = json!(reason.is_some());
    spend["reason"] = json!(reason);
    spend["hostBlocked"] = json!(ceiling.is_some());
    spend["hostReason"] = json!(ceiling.map(|_| reason.unwrap_or(HOST_PAUSE)));
    Ok(())
}

// Pi and T3 inboxes cannot supply an enforceable per-request dollar cap.
// A capped adapter must use reserveSpend before dispatching to its provider.
pub fn can_dispatch(policy: &Value) -> Result<()> {
    if let Some(reason) = policy["spend"]["reason"].as_str() {
        bail!("Paid work paused. {reason}");
    }
    ensure!(
        policy["limits"]["ceilingCents"].is_null(),
        "Paid work paused. {HOST_PAUSE}"
    );
    Ok(())
}

fn reserve_spend(policy: &mut Value, personal: &Value, input: &Value) -> Result<Value> {
    let key = arg(input, "requestId")?;
    let max = amount(&input["maxCents"], "maxCents")?;
    ensure!(max > 0, "Missing positive request maximum");
    let existing = &policy["spend"]["reservations"][key];
    if !existing.is_null() {
        ensure!(
            existing["maxCents"] == max,
            "Request ID already reserved for another amount"
        );
        let mut previous = existing.clone();
        previous["dispatch"] = json!(false);
        return Ok(previous);
    }
    route(policy, personal)?;
    let spend = &mut policy["spend"];
    if let Some(reason) = spend["reason"].as_str() {
        bail!("Paid work paused. {reason}");
    }
    let remaining = spend["remainingCents"]
        .as_u64()
        .context("Set a hard spending ceiling first")?;
    ensure!(
        max <= remaining,
        "Only {remaining} cents remain within the ceiling"
    );
    let mut receipt = json!({"requestId":key,"provider":spend["provider"],"maxCents":max,"status":SpendStatus::Reserved});
    spend["inFlightCents"] = json!(amount(&spend["inFlightCents"], "inFlightCents")? + max);
    spend["reservations"][key] = receipt.clone();
    route(policy, personal)?;
    receipt["dispatch"] = json!(true);
    Ok(receipt)
}

fn settle_spend(policy: &mut Value, personal: &Value, input: &Value) -> Result<Value> {
    let key = arg(input, "requestId")?;
    let actual = amount(&input["actualCents"], "actualCents")?;
    let spend = &mut policy["spend"];
    let record = &spend["reservations"][key];
    let max = record["maxCents"]
        .as_u64()
        .context("No such spend reservation")?;
    if record["status"] == SpendStatus::Settled {
        ensure!(record["actualCents"] == actual, "Conflicting settlement");
        return Ok(record.clone());
    }
    let paid = amount(&spend["spentCents"], "spentCents")?;
    let pending = amount(&spend["inFlightCents"], "inFlightCents")?;
    ensure!(
        pending >= max && actual <= MAX_INT - paid,
        "Inconsistent cost ledger"
    );
    spend["inFlightCents"] = json!(pending - max);
    spend["spentCents"] = json!(paid + actual);
    spend["reservations"][key]["actualCents"] = json!(actual);
    spend["reservations"][key]["status"] = json!(SpendStatus::Settled);
    // A provider that failed to honor its cap has invalidated the guarantee.
    // Keep the actual charge and fail closed even if the total still fits.
    if actual > max {
        spend["overrun"] = json!(true);
        spend["reservations"][key]["overrun"] = json!(true);
    }
    route(policy, personal)?;
    Ok(policy["spend"]["reservations"][key].clone())
}

fn current_policy(store: &Store, task: &Task) -> Result<Value> {
    let mut policy = if task.automation["spend"].is_null() {
        let mut p = resolve(&store.home, &task.checkout, &json!({"policy":task.policy}))?;
        if !task.automation["usage"].is_null() {
            p["usage"] = task.automation["usage"].clone();
        }
        p
    } else {
        task.automation.clone()
    };
    let project = settings(&task.checkout, PROJECT)?;
    let personal = settings(&store.home, PERSONAL)?;
    let (active, source) = activation(&personal, &project, &policy)?;
    // A task already subject to a mandate cannot waive it by editing its
    // checkout. Conversely a newly introduced mandate takes effect now.
    if policy["mandatory"] != true {
        policy["active"] = json!(active);
        policy["source"] = json!(source);
        policy["mandatory"] = json!(source == "project-mandate");
    }
    policy["delegationPolicy"] = json!(task.policy);
    route(&mut policy, &personal)?;
    progress(&mut policy, now_ms()?)?;
    Ok(policy)
}

/// The checkout as it is now, if a review of this revision depends on it.
fn observed(task: &Task, revision_id: &str) -> Result<Option<source::Manifest>> {
    (task.revision(revision_id)?.label == "Current" && !task.standalone)
        .then(|| source::inspect(&task.checkout))
        .transpose()
}

fn evidence(
    store: &Store,
    task: &Task,
    revision_id: &str,
    observation_id: &str,
    checkout: impl FnOnce() -> Result<Option<source::Manifest>>,
) -> Result<()> {
    let r = task.revision(revision_id)?;
    ensure!(
        r.status == RevisionStatus::Ready && !r.superseded && task.refresh["blocked"] != true,
        "Inspect a current, ready build"
    );
    let obs = r
        .observations
        .iter()
        .find(|o| {
            o.id == observation_id
                && o.kind == "render"
                && o.revision_id == revision_id
                && Some(&o.attempt) == r.attempt.as_ref()
        })
        .context("Inspection requires the current build's render")?;
    store.image(task, obs)?;
    if let Some(found) = checkout()? {
        let manifest: Value = serde_json::from_slice(&fs::read(store.manifest(task))?)?;
        ensure!(
            manifest == serde_json::to_value(found)?,
            "Checkout changed since the inspected build. Refresh before reviewing."
        );
    }
    Ok(())
}

fn checked(store: &Store, task: &Task, policy: &Value, revision_id: &str) -> Result<()> {
    let r = task.revision(revision_id)?;
    let report = &policy["inspections"][revision_id];
    let obs = if report.is_object() {
        ensure!(report["passed"] == true, "Inspection is outstanding");
        arg(report, "observationId")?
    } else {
        r.review.as_deref().context("Inspection is outstanding")?
    };
    evidence(store, task, revision_id, obs, || {
        observed(task, revision_id)
    })
}

// Delivery also validates the locked revision, source digest and required
// cases. The policy check cannot promote a draft or override those checks.
pub fn check_delivery(store: &Store, task: &Task, revision_id: &str) -> Result<()> {
    let policy = current_policy(store, task)?;
    if policy["active"] == true {
        checked(store, task, &policy, revision_id)?;
    }
    Ok(())
}

pub fn view(store: &Store, task: &Task) -> Result<Value> {
    let mut p = match current_policy(store, task) {
        Ok(policy) => policy,
        Err(error) => {
            // A broken settings file must not hide this task or prevent the
            // workspace listing other tasks. Delivery rechecks independently.
            let mut p = task.automation.clone();
            p["check"] = json!("outstanding");
            p["checkReason"] = json!(error.to_string());
            return Ok(p);
        }
    };
    if p["active"] != true {
        p["check"] = json!("off");
        return Ok(p);
    }
    let selected = task
        .locked_id
        .as_deref()
        .or_else(|| p["inspectionId"].as_str())
        .or_else(|| {
            task.revisions
                .iter()
                .rev()
                .find(|r| !r.superseded && r.review.is_some())
                .map(|r| r.id.as_str())
        });
    let result = selected
        .context("Inspect the affected UI, including data, configuration and copy changes")
        .and_then(|id| checked(store, task, &p, id));
    p["check"] = if result.is_ok() {
        json!("passed")
    } else {
        json!("outstanding")
    };
    p["checkReason"] = json!(result.err().map(|e| e.to_string()));
    Ok(p)
}

fn inspect(
    store: &Store,
    task: &mut Task,
    input: &Value,
    checkout: Option<source::Manifest>,
) -> Result<()> {
    let rid = arg(input, "revisionId")?;
    let oid = arg(input, "observationId")?;
    evidence(store, task, rid, oid, || Ok(checkout))?;
    let passed = boolean(input, "passed")?.unwrap_or(true);
    let mut p = current_policy(store, task)?;
    p["inspections"][rid] = json!({
        "revisionId":rid,"observationId":oid, "passed":passed, "host":task.host,
        "choice":arg(input,"choice")?,"reason":arg(input,"reason")?,
        "uncertainty":arg(input,"uncertainty")?,
    });
    p["inspectionId"] = json!(rid);
    p["check"] = json!(if passed { "passed" } else { "outstanding" });
    if passed && let Some(event_id) = input.get("eventId") {
        let event = task
            .events
            .iter_mut()
            .find(|e| event_id == &e.id)
            .context("Unknown inspection request")?;
        ensure!(
            task.revisions.first().is_some_and(|r| r.id == rid)
                && matches!(event.kind.as_str(), "brief" | "feedback")
                && event.reply.is_none()
                && event.count.is_none()
                && event.result_ids.is_empty()
                && event.result_id.as_deref().is_none_or(|id| id == rid)
                && event.revision_id.as_deref().is_none_or(|id| id == rid)
                && event.references.iter().all(|r| r["revisionId"] == rid),
            "Only a routine Current inspection can finish without a new round"
        );
        // Retrying a completed request resolves to Current instead of
        // allocating an alternative or charging another round.
        event.result_id = Some(rid.to_owned());
        event.status = EventStatus::Acted;
        event.status_note = Some("Inspected Current without new alternatives".into());
    }
    task.automation = p;
    Ok(())
}

const GUIDE: &str = r#"<!-- agentic-design:begin -->
## Design inspection

Before delivery, inspect the whole task delta, including copy, configuration
and data such as model names. Treat uncertain UI impact as visible. For a
visible change, use the task bound to this checkout. If none exists and you
have permission to execute project code, run `design open "$PWD" --trust`
and use the returned task ID. Otherwise report the inspection as outstanding.

Run `design call policy.get '{"taskId":"TASK_ID"}'`. When active, inspect
the affected screen on the current source, even for a routine change.
Use `task.get` to find the ready revision and its render observation, then
`evidence.read` with taskId, revisionId and observationId. Open the image.
Record `policy.inspect` with those IDs, choice, reason for stopping,
uncertainty and passed. If a UX tradeoff remains, compare alternatives
within the task limits and verify the chosen fix. Leave missing, failed
or stale checks outstanding. Respect reviewer reservations and all
execution and delivery permissions.
<!-- agentic-design:end -->
"#;

fn project_settings(value: &Value) -> Value {
    let mut settings = json!({});
    for key in ["autoDesign", "mandatory", "policy", "limits", "execution"] {
        if let Some(v) = value.get(key) {
            settings[key] = v.clone();
        }
    }
    settings
}

fn new_settings(file: Option<&FileState>, changes: &Value) -> Result<String> {
    ensure!(
        changes.is_object() && changes == &project_settings(changes),
        "Select only autoDesign, mandatory, policy, limits or execution"
    );
    let mut settings = parse_settings(file, PROJECT)?;
    let original = settings.clone();
    for key in ["autoDesign", "mandatory", "policy", "execution"] {
        if let Some(v) = changes.get(key) {
            settings[key] = v.clone();
        }
    }
    if changes.get("limits").is_some() {
        ensure!(
            settings["limits"].is_null() || settings["limits"].is_object(),
            "Expected an existing limits object"
        );
        overlay(&mut settings["limits"], changes)?;
        if settings["limits"].is_null() {
            settings.as_object_mut().unwrap().remove("limits");
        }
    }
    activation(&Value::Null, &settings, &Value::Null)?;
    delegation(&settings, &Value::Null)?;
    project_execution(&settings)?;
    overlay(&mut json!({}), &settings)?;
    if original == settings {
        return Ok(file.map_or_else(String::new, |f| f.text.clone()));
    }
    Ok(format!("{}\n", serde_json::to_string_pretty(&settings)?))
}

#[derive(Serialize)]
struct Edit {
    path: &'static str,
    before: Option<FileState>,
    after: FileState,
}

fn edits(task: &Task, input: &Value) -> Result<Vec<Edit>> {
    ensure!(
        !task.standalone && task.checkout.canonicalize()? == task.checkout,
        "Select a real checkout for repository integration"
    );
    let mut edits = Vec::new();
    let mut add = |path, before: Option<FileState>, text: String| -> Result<()> {
        ensure!(
            text.len() as u64 <= MAX_FILE,
            "Integration would exceed 1 MiB at {path}"
        );
        if !text.is_empty() && before.as_ref().is_none_or(|f| f.text != text) {
            let mode = before.as_ref().map_or(0o644, |f| f.mode);
            edits.push(Edit {
                path,
                before,
                after: FileState { text, mode },
            });
        }
        Ok(())
    };
    if let Some(changes) = input.get("settings") {
        let before = read(&task.checkout, PROJECT)?;
        let text = new_settings(before.as_ref(), changes)?;
        add(PROJECT, before, text)?;
    }
    if boolean(input, "instructions")? == Some(true) {
        let before = read(&task.checkout, INSTRUCTIONS)?;
        let mut text = before.as_ref().map_or_else(String::new, |f| f.text.clone());
        if !text.contains(GUIDE) {
            ensure!(
                !text.contains("<!-- agentic-design:"),
                "Existing Agentic Design instructions were edited. Review them manually."
            );
            if !text.is_empty() {
                if !text.ends_with('\n') {
                    text.push('\n');
                }
                text.push('\n');
            }
            text.push_str(GUIDE);
        }
        add(INSTRUCTIONS, before, text)?;
    }
    Ok(edits)
}

fn diff(edits: &[Edit]) -> Result<String> {
    if edits.is_empty() {
        return Ok(String::new());
    }
    let tmp = tempfile::tempdir()?;
    let before = tmp.path().join("before");
    let after = tmp.path().join("after");
    let patch = tmp.path().join("setup.patch");
    fs::create_dir(&before)?;
    for edit in edits {
        for (root, file) in [(&before, edit.before.as_ref()), (&after, Some(&edit.after))] {
            if let Some(file) = file {
                let target = root.join(edit.path);
                fs::create_dir_all(target.parent().unwrap())?;
                fs::write(&target, &file.text)?;
                fs::set_permissions(target, fs::Permissions::from_mode(file.mode))?;
            }
        }
    }
    source::diff(&before, &after, &patch)?;
    Ok(fs::read_to_string(patch)?)
}

fn install(root: &Path, edit: &Edit) -> Result<()> {
    let path = root.join(edit.path);
    let parent = path.parent().unwrap();
    if edit.path == PROJECT && !parent.try_exists()? {
        fs::create_dir(parent)?;
    }
    ensure!(
        parent.canonicalize()? == parent,
        "Integration destination changed"
    );
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(edit.after.text.as_bytes())?;
    tmp.as_file()
        .set_permissions(fs::Permissions::from_mode(edit.after.mode))?;
    tmp.as_file().sync_all()?;
    ensure!(
        parent.canonicalize()? == parent && read(root, edit.path)? == edit.before,
        "{} changed during setup. Review a new plan.",
        edit.path
    );
    if edit.before.is_none() {
        tmp.persist_noclobber(&path)?;
    } else {
        tmp.persist(&path)?;
    }
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

fn integration(store: &Store, task: &Task, input: &Value, apply: bool) -> Result<Value> {
    let _guard = crate::delivery::checkout_lock(store, task)?;
    let changes = edits(task, input)?;
    let checkout = &task.checkout;
    let snapshot = source::inspect(checkout)?;
    let plan = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(
            &task.id, checkout, &snapshot, &changes
        ))?)
    );
    let patch = diff(&changes)?;
    let paths = changes.iter().map(|e| e.path).collect::<Vec<_>>();
    let mut reply = json!({"taskId":task.id,"planId":plan,"checkout":checkout,"diff":patch,
        "files":paths,"hostChanges":[],"hookAvailable":false,"applied":false});
    if apply {
        ensure!(
            input["planId"] == plan,
            "Checkout, staging or selections changed. Preview a new integration plan."
        );
        if !changes.is_empty() {
            ensure!(
                store.get(&task.id)?.checkout == *checkout,
                "Task checkout changed"
            );
            source::verify(checkout, &snapshot)?;
            // Retain the exact preimages outside the repository. Never reset
            // unrelated edits if an external editor races the second write.
            let record = store.root(task).join(format!("integration-{plan}.json"));
            fs::write(&record, serde_json::to_vec(&changes)?)?;
            let apply = || -> Result<()> {
                for edit in &changes {
                    install(checkout, edit)?;
                }
                let after = source::inspect(checkout)?;
                ensure!(
                    after.head == snapshot.head && after.index == snapshot.index,
                    "Git base or staging changed"
                );
                for edit in &changes {
                    ensure!(
                        read(checkout, edit.path)?.as_ref() == Some(&edit.after),
                        "{} changed",
                        edit.path
                    );
                }
                Ok(())
            };
            apply().with_context(|| {
                format!(
                    "Inspect the checkout before retrying setup. Before and after images: {}",
                    record.display()
                )
            })?;
        }
        reply["applied"] = json!(true);
    }
    Ok(reply)
}

pub fn call(store: &Store, task: &Task, op: &str, input: &Value, private: bool) -> Result<Value> {
    match op {
        "policy.get" => view(store, task),
        "policy.inspect" if private => {
            // Read a large checkout before other requests have to wait.
            let checkout = observed(task, arg(input, "revisionId")?)?;
            let current = store.claimed(&task.id, input["claimId"].as_str(), None, |t| {
                inspect(store, t, input, checkout)?;
                Ok(t.clone())
            })?;
            view(store, &current)
        }
        "policy.reserveSpend" | "policy.settleSpend" | "policy.reportSpend" if private => store
            .claimed(&task.id, input["claimId"].as_str(), None, |t| {
                let personal = settings(&store.home, PERSONAL)?;
                let policy = &mut t.automation;
                match op {
                    "policy.reserveSpend" => reserve_spend(policy, &personal, input),
                    "policy.settleSpend" => settle_spend(policy, &personal, input),
                    _ => {
                        ensure!(
                            policy["limits"]["ceilingCents"].is_null(),
                            "Cannot replace a capped task's cost ledger"
                        );
                        ensure!(input["spend"].is_object(), "Missing spend report");
                        policy["spend"] = reported_spend(&input["spend"])?;
                        route(policy, &personal)?;
                        Ok(policy["spend"].clone())
                    }
                }
            }),
        "integration.status" => {
            let project = settings(&task.checkout, PROJECT)?;
            let installed =
                read(&task.checkout, INSTRUCTIONS)?.is_some_and(|f| f.text.contains(GUIDE));
            Ok(
                json!({"settings":project_settings(&project),"instructions":installed,
                "hookAvailable":false,"hostChanges":[]}),
            )
        }
        "integration.preview" => integration(store, task, input, false),
        "integration.authorizeApply" | "integration.apply" => {
            ensure!(
                private == (op == "integration.authorizeApply") && input["confirm"] == true,
                "Integration requires explicit reviewer confirmation for the selected plan"
            );
            integration(store, task, input, true)
        }
        _ => bail!("Unknown or unavailable operation {op}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{os::unix::fs::symlink, process::Command};

    #[test]
    fn activation_precedence_keeps_delegation_separate() -> Result<()> {
        let home = tempfile::tempdir()?;
        let repo = tempfile::tempdir()?;
        let get = |task: Value| resolve(home.path(), repo.path(), &task);
        fs::write(home.path().join(PERSONAL), r#"{"autoDesign":true}"#)?;
        assert_eq!(get(json!({}))?["source"], "personal");
        fs::create_dir(repo.path().join(".agentic-design"))?;
        let project = repo.path().join(PROJECT);
        fs::write(&project, r#"{"autoDesign":false}"#)?;
        assert_eq!(get(json!({}))?["active"], false);
        assert_eq!(get(json!({"autoDesign":true}))?["source"], "task");
        fs::write(&project, r#"{"mandatory":true}"#)?;
        let active = get(json!({"autoDesign":false}))?;
        assert_eq!(active["source"], "project-mandate");
        assert_eq!(active["delegationPolicy"], "reported");
        assert!(get(json!({"limits":{"ceilingCents":-1}})).is_err());
        assert!(get(json!({"limits":{"minutes":0.1}})).is_err());
        fs::write(&project, r#"{"mandatory":"false"}"#)?;
        assert!(get(json!({})).is_err());
        Ok(())
    }

    #[test]
    fn first_limit_stops_new_exploration() -> Result<()> {
        let home = tempfile::tempdir()?;
        let initial = resolve(home.path(), home.path(), &json!({}))?;
        let mut rounds = initial.clone();
        for _ in 0..3 {
            reserve(&mut rounds, 2, true)?;
        }
        assert_eq!(rounds["usage"]["alternatives"], 6);
        assert!(
            reserve(&mut rounds, 1, true)
                .unwrap_err()
                .to_string()
                .contains("Round limit")
        );
        let mut slots = initial.clone();
        reserve(&mut slots, 5, true)?;
        assert!(reserve(&mut slots, 6, true).is_err());
        assert_eq!(slots["usage"]["rounds"], 1);
        reserve(&mut slots, 5, true)?;
        assert!(
            reserve(&mut slots, 1, true)
                .unwrap_err()
                .to_string()
                .contains("Alternative limit")
        );
        let mut timed = initial;
        reserve(&mut timed, 2, true)?;
        timed["usage"]["startedAtMs"] = json!(now_ms()? - 30 * 60_000);
        assert!(
            reserve(&mut timed, 1, true)
                .unwrap_err()
                .to_string()
                .contains("time limit")
        );
        assert_eq!(timed["usage"]["rounds"], 1);
        Ok(())
    }

    #[test]
    fn fallback_requires_local_approval_and_known_costs() -> Result<()> {
        let home = tempfile::tempdir()?;
        let input = json!({"limits":{"ceilingCents":1000},
            "spend":{"kind":"measured","spentCents":400,"inFlightCents":200,"provider":"current"}});
        let mut policy = resolve(home.path(), home.path(), &input)?;
        let request = json!({"requestId":"one","maxCents":400});
        let approved = json!({"providers":[{"id":"current","preapproved":true,"hardCap":false},
            {"id":"bounded","preapproved":true,"hardCap":true}]});
        for personal in [
            json!({"providers":[{"id":"bounded","preapproved":false,"hardCap":true}]}),
            json!({"providers":[{"id":"bounded","preapproved":true,"hardCap":false}]}),
        ] {
            assert!(reserve_spend(&mut policy, &personal, &request).is_err());
            assert!(can_dispatch(&policy).is_err());
        }
        for (field, bad) in [
            ("kind", json!("estimated")),
            ("spentCents", Value::Null),
            ("inFlightCents", Value::Null),
        ] {
            let mut unknown = policy.clone();
            unknown["spend"][field] = bad;
            assert!(reserve_spend(&mut unknown, &approved, &request).is_err());
            assert!(unknown["spend"]["remainingCents"].is_null());
        }
        let receipt = reserve_spend(&mut policy, &approved, &request)?;
        assert_eq!(receipt["provider"], "bounded");
        assert_eq!(receipt["dispatch"], true);
        assert_eq!(
            reserve_spend(&mut policy, &approved, &request)?["dispatch"],
            false
        );
        assert!(
            reserve_spend(
                &mut policy,
                &approved,
                &json!({"requestId":"two","maxCents":1})
            )
            .is_err()
        );
        let final_cost = json!({"requestId":"one","actualCents":325});
        for _ in 0..2 {
            settle_spend(&mut policy, &approved, &final_cost)?;
            assert_eq!(policy["spend"]["remainingCents"], 75);
            assert_eq!(policy["spend"]["inFlightCents"], 200);
        }
        assert!(can_dispatch(&policy).is_err()); // Unbounded inboxes remain paused.
        let request = json!({"requestId":"overrun","maxCents":20});
        reserve_spend(&mut policy, &approved, &request)?;
        settle_spend(
            &mut policy,
            &approved,
            &json!({"requestId":"overrun","actualCents":25}),
        )?;
        assert_eq!(policy["spend"]["spentCents"], 750);
        assert_eq!(policy["spend"]["blocked"], true);
        Ok(())
    }

    #[test]
    fn setup_binds_the_diff_and_preserves_partial_selections() -> Result<()> {
        let repo = tempfile::tempdir()?;
        let home = tempfile::tempdir()?;
        let checkout = repo.path().canonicalize()?;
        let git = |args: &[&str]| -> Result<()> {
            ensure!(
                Command::new("git")
                    .current_dir(&checkout)
                    .args(args)
                    .status()?
                    .success(),
                "fixture git"
            );
            Ok(())
        };
        git(&["init", "--quiet"])?;
        git(&[
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--no-gpg-sign",
            "--allow-empty",
            "-qm",
            "fixture",
        ])?;
        fs::write(checkout.join(INSTRUCTIONS), "Keep this line.")?;
        git(&["add", INSTRUCTIONS])?;
        let index = fs::read(checkout.join(".git/index"))?;
        let store = Store::open(home.path().to_owned(), 0)?;
        let task = store.bind(&json!({"checkout":checkout,"trusted":true}))?;
        let mut input =
            json!({"settings":{"mandatory":true,"policy":"verified"},"instructions":true});
        let run = |op, input: &Value, private| call(&store, &task, op, input, private);
        let plan = run("integration.preview", &input, true)?;
        assert!(!checkout.join(PROJECT).exists());
        assert!(plan["diff"].as_str().unwrap().contains("policy.inspect"));
        input["planId"] = plan["planId"].clone();
        assert!(run("integration.authorizeApply", &input, true).is_err());
        input["confirm"] = json!(true);
        assert!(run("integration.apply", &input, true).is_err());
        assert!(run("integration.authorizeApply", &input, false).is_err());
        input["instructions"] = json!(false);
        assert!(run("integration.authorizeApply", &input, true).is_err());
        input["planId"] = run("integration.preview", &input, true)?["planId"].clone();
        run("integration.authorizeApply", &input, true)?;
        assert_eq!(
            fs::read_to_string(checkout.join(INSTRUCTIONS))?,
            "Keep this line."
        );
        let mut only_guide = json!({"instructions":true,"confirm":true});
        only_guide["planId"] = run("integration.preview", &only_guide, false)?["planId"].clone();
        fs::write(checkout.join(INSTRUCTIONS), "Keep this new line.")?;
        assert!(run("integration.apply", &only_guide, false).is_err());
        only_guide["planId"] = run("integration.preview", &only_guide, false)?["planId"].clone();
        run("integration.apply", &only_guide, false)?;
        assert_eq!(run("integration.preview", &only_guide, true)?["diff"], "");
        assert_eq!(
            run("integration.status", &json!({}), false)?["instructions"],
            true
        );
        assert!(
            fs::read_to_string(checkout.join(INSTRUCTIONS))?.starts_with("Keep this new line.")
        );
        assert_eq!(index, fs::read(checkout.join(".git/index"))?);
        fs::remove_file(checkout.join(INSTRUCTIONS))?;
        symlink(PROJECT, checkout.join(INSTRUCTIONS))?;
        assert!(run("integration.preview", &only_guide, true).is_err());
        Ok(())
    }
}
