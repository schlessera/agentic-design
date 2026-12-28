use super::{millis, record, task_id, valid_id};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    env,
    sync::{LazyLock, Mutex},
    time::Instant,
};

// Reject arbitrary path components and CLI arguments even on failed calls.
pub fn operation(op: &str) -> &str {
    const OPS:&str = "workspace.pair studio.url workspace.info service.status service.drain service.backup
        storage.report storage.prune task.delete
        task.list task.bind task.get task.candidates task.resume task.refresh task.changes
        workspace.url workspace.embed archive.import session.import session.export
        project.create project.defaults project.discover project.adapt project.counterpart
        host.connect host.disconnect host.next host.received host.attach host.status host.offer host.piModels host.launchPi host.stopPi
        reviewer.confirm decision.set comparison.set comparison.read direction.lock direction.unlock direction.confirm
        implementation.request implementation.inspect implementation.reserve implementation.repair
        implementation.cancel implementation.resume implementation.review verification.plan patch.cancel
        state.inventory state.review state.capture state.reviewBatch state.captureBatch feature.inspect feature.borrow
        reconciliation.propose reconciliation.inspect reconciliation.review reconciliation.accept
        reference.add reference.list reference.read reference.use reference.save reference.library reference.import
        policy.get policy.inspect policy.reserveSpend policy.settleSpend policy.reportSpend
        integration.status integration.preview integration.apply integration.authorizeApply
        artifact.export delivery.record patch.prepare patch.verify patch.inspect patch.apply patch.undo
        patch.authorizeApply patch.authorizeUndo preview.build preview.capture preview.foundations
        feedback.submit feedback.reply observation.record evidence.read round.reserve job.cancel review.record
        studio.activity logs.query updates.status updates.start";
    if OPS.split_ascii_whitespace().any(|name| name == op) {
        op
    } else {
        "unknown"
    }
}

pub fn cli(args: &[String], start: Instant, outcome: &str) {
    let get = |i| args.get(i).map(String::as_str).unwrap_or_default();
    let command = match get(0) {
        name @ ("serve" | "server" | "worker" | "client" | "mcp" | "studio" | "ci" | "discover"
        | "new" | "confirm" | "integrate" | "apply" | "undo" | "lock" | "open"
        | "compare" | "url" | "browser" | "resume" | "offer" | "stop" | "call"
        | "connect" | "storage" | "prune" | "delete" | "doctor" | "update" | "init"
        | "uninstall" | "setup") => name,
        "logs" | "__preview_build" | "__preview_stop" | "__logs" => return,
        _ => "unknown",
    };
    let subcommand = match command {
        "client" | "worker"
            if !matches!(
                get(1),
                "pair" | "forget" | "profiles" | "install" | "uninstall" | "status"
            ) =>
        {
            get(2)
        }
        _ => get(1),
    };
    let mut fields = json!({"source":"cli","command":command,"argCount":args.len().saturating_sub(1),
        "ssh":env::var_os("SSH_CONNECTION").is_some() || env::var_os("SSH_CLIENT").is_some() || env::var_os("SSH_TTY").is_some(),
        "outcome":outcome});
    if outcome != "started" && command != "serve" {
        fields["durationMs"] = json!(millis(start));
    }
    if command == "call" || command == "client" && subcommand == "call" {
        let n = if command == "call" { 1 } else { 3 };
        let op = operation(get(n));
        if op == "logs.query"
            || fields["ssh"] != true
                && outcome == "ok"
                && matches!(op, "service.status" | "host.next" | "host.status")
        {
            return;
        }
        fields["op"] = json!(op);
        fields["stdin"] = json!(get(n + 1) == "-");
    } else if matches!(command, "server" | "client" | "worker" | "connect")
        && matches!(
            subcommand,
            "install"
                | "status"
                | "uninstall"
                | "invite"
                | "revoke"
                | "devices"
                | "pair"
                | "profiles"
                | "forget"
                | "share"
                | "shares"
                | "unshare"
                | "versions"
                | "builds"
                | "upgrade"
                | "sync"
                | "studio"
                | "mcp"
                | "pi"
                | "t3"
        )
    {
        fields["action"] = json!(subcommand);
    } else if matches!(
        command,
        "compare"
            | "apply"
            | "undo"
            | "lock"
            | "confirm"
            | "resume"
            | "integrate"
            | "url"
            | "browser"
            | "offer"
    ) {
        fields["taskId"] = json!(get(1));
    }
    let flags = args
        .iter()
        .take_while(|a| a.as_str() != "--")
        .filter(|a| {
            matches!(
                a.as_str(),
                "--yes"
                    | "--trust"
                    | "--json"
                    | "--global"
                    | "--project"
                    | "--task"
                    | "--new"
                    | "--persistent"
                    | "--url"
                    | "--environment"
                    | "--thread"
                    | "--agents"
                    | "--skills"
                    | "--feedback"
                    | "--setup"
                    | "--connect"
                    | "--dry-run"
                    | "--port"
                    | "--origin"
                    | "--previews"
                    | "--auto-update"
                    | "--admin"
                    | "--share"
                    | "--builds"
                    | "--allow-apply"
                    | "--mode"
                    | "--host"
                    | "--help"
            )
        })
        .take(16)
        .collect::<Vec<_>>();
    if !flags.is_empty() {
        fields["flags"] = json!(flags);
    }
    record("cli.command", fields)
}

pub fn reason(e: &anyhow::Error) -> &'static str {
    if let Some(io) = e.downcast_ref::<std::io::Error>() {
        return match io.kind() {
            std::io::ErrorKind::NotFound => "not_found",
            std::io::ErrorKind::PermissionDenied => "permission",
            std::io::ErrorKind::StorageFull => "storage_full",
            std::io::ErrorKind::TimedOut => "timeout",
            _ => "io",
        };
    }
    if e.is::<rusqlite::Error>() {
        return "database";
    }
    let message = e.to_string().to_ascii_lowercase();
    for (needle, code) in [
        ("reconnect using", "session"),
        ("paired with another", "scope"),
        ("pairing", "pairing"),
        ("claim", "claim"),
        ("connection", "connection"),
        ("service restarted", "restarted"),
        ("updating", "updating"),
        ("already used", "duplicate"),
        ("reviewer", "reviewer"),
        ("confirm", "confirmation"),
        ("expired", "expired"),
        ("timed out", "timeout"),
        ("budget", "budget"),
        ("unknown", "unknown"),
        ("missing", "missing"),
        ("invalid", "invalid"),
        ("stale", "stale"),
        ("already", "conflict"),
        ("required", "required"),
        ("unavailable", "unavailable"),
        ("discussion only", "discussion"),
        ("failed", "failed"),
    ] {
        if message.contains(needle) {
            return code;
        }
    }
    "rejected"
}

// Only successful, fast reads and Git probes use compact batches. Preserve
// each completion timestamp so a narrow time filter still selects exact samples.
#[derive(Default)]
struct Batch {
    durations: Vec<u64>,
    times: Vec<u64>,
    stages: BTreeMap<&'static str, Vec<u64>>,
}

type Key = (&'static str, String);
static TIMINGS: LazyLock<Mutex<HashMap<Key, Batch>>> = LazyLock::new(Mutex::default);

fn emit((event, op): Key, batch: Batch) {
    let mut fields = json!({"source":"core","op":op,
        "samplesUs":batch.durations,"sampleTimesUs":batch.times});
    for (name, times) in batch.stages {
        fields[name] = json!(times);
    }
    if event == "shell.timings" {
        fields["command"] = json!("git");
    }
    // A batch spans requests and must never inherit the last request ID.
    super::scoped(None, || record(event, fields));
}

pub(super) fn sample(event: &'static str, op: &str, duration: f64, fields: &Value) {
    let time = super::now();
    if let Ok(mut times) = TIMINGS.lock() {
        let key = (event, op.to_owned());
        let batch = times.entry(key.clone()).or_default();
        batch.durations.push((duration * 1000.).round() as u64);
        batch.times.push(time);
        for (name, key) in super::API_STAGES {
            if let Some(ms) = fields[name].as_f64() {
                batch
                    .stages
                    .entry(key)
                    .or_default()
                    .push((ms * 1000.).round() as u64);
            }
        }
        if batch.times.len() == super::BATCH {
            let batch = times.remove(&key).unwrap();
            drop(times);
            emit(key, batch);
        }
    }
}

pub fn flush_timings() {
    if let Ok(mut times) = TIMINGS.lock() {
        let batches = std::mem::take(&mut *times);
        drop(times);
        for (key, batch) in batches {
            emit(key, batch);
        }
    }
}

pub fn api(op: &str, input: &Value, reply: &Result<Value>, mut fields: Value, start: Instant) {
    if super::SINK.get().is_none() {
        return;
    }
    let duration = millis(start);
    let response = reply.as_ref().ok().unwrap_or(&Value::Null);
    if reply.is_ok()
        && duration < 1000.
        && (matches!(
            op,
            "task.get"
                | "service.status"
                | "host.status"
                | "task.list"
                | "task.candidates"
                | "task.changes"
                | "studio.activity"
                | "logs.query"
        ) || op == "host.next" && response["event"].is_null())
    {
        sample("api.timings", op, duration, &fields);
        return;
    }
    let mut denied = false;
    if let Err(e) = reply {
        let why = reason(e);
        fields["reason"] = json!(why);
        denied = matches!(why, "session" | "scope" | "permission" | "pairing");
    }
    let state = response["status"].as_str().unwrap_or_default();
    fields["source"] = json!("core");
    fields["op"] = json!(operation(op));
    fields["durationMs"] = json!(duration);
    fields["status"] = json!(if reply.is_ok() { 200 } else { 409 });
    fields["outcome"] = json!(if denied {
        "denied"
    } else if reply.is_err() {
        "error"
    } else {
        "ok"
    });
    // A reviewer can successfully report a defect. Count transport and
    // handler failures independently from the verdict on the design.
    if reply.is_ok()
        && matches!(
            op,
            "review.record" | "state.review" | "policy.inspect" | "reconciliation.review"
        )
    {
        fields["passed"] = json!(input["passed"] != false && input["screenPassed"] != false);
    }
    if reply.is_ok()
        && op == "state.reviewBatch"
        && let Some(rows) = input["reviews"].as_array()
    {
        fields["failedCases"] = json!(rows.iter().filter(|r| r["passed"] == false).count());
    }
    if matches!(
        state,
        "failed"
            | "ready"
            | "pending"
            | "received"
            | "saved"
            | "acted"
            | "draft"
            | "interrupted"
            | "verified"
            | "prepared"
            | "applied"
            | "undone"
            | "drifted"
            | "recovery"
    ) {
        fields["state"] = json!(state);
    }
    for key in [
        "taskId",
        "revisionId",
        "eventId",
        "patchId",
        "observationId",
    ] {
        if let Some(id) = input[key].as_str().filter(|s| s.len() <= 67) {
            fields[key] = json!(id);
        }
    }
    if let Some(host @ ("pi" | "t3" | "cli")) = response["host"]
        .as_str()
        .or(input["host"].as_str())
        .or(response["reply"]["host"].as_str())
    {
        fields["host"] = json!(host);
    }
    if let Some(view @ ("component" | "screen")) = input["view"].as_str() {
        fields["view"] = json!(view);
    }
    if let Some(theme @ ("light" | "dark" | "system")) = input["theme"].as_str() {
        fields["theme"] = json!(theme);
    }
    if let Some(decision @ ("agent" | "reviewer")) = input["decision"].as_str() {
        fields["decision"] = json!(decision);
    }
    for key in ["count", "width", "height", "round"] {
        if let Some(value) = input[key].as_u64() {
            fields[key] = json!(value)
        }
    }
    for key in ["ask", "redirect", "sync", "requireScreen"] {
        if let Some(value) = input[key].as_bool() {
            fields[key] = json!(value)
        }
    }
    if op == "reviewer.confirm" {
        fields["action"] = json!(operation(input["action"].as_str().unwrap_or_default()));
    }
    let receipt = match op {
        "feedback.submit" | "feedback.reply" => {
            if let Some(text) = input["text"].as_str() {
                fields["textBytes"] = json!(text.len());
            }
            response
        }
        "host.next" => &response["event"],
        "host.received" => {
            if let Some(task) = input["eventTaskId"].as_str().filter(|id| valid_id(id)) {
                fields["taskId"] = json!(task);
            }
            &Value::Null
        }
        "task.bind" | "project.create" | "project.adapt" | "archive.import" | "session.import" => {
            fields["taskId"] = response["id"].clone();
            if let Some(brief) = input["brief"].as_str() {
                fields["textBytes"] = json!(brief.len());
                &response["events"][0]
            } else {
                &Value::Null
            }
        }
        "round.reserve" => {
            if let Some(slots) = response["slots"].as_array() {
                fields["revisionIds"] =
                    Value::Array(slots.iter().map(|slot| slot["id"].clone()).collect());
                fields["count"] = json!(slots.len());
            }
            &Value::Null
        }
        _ => &Value::Null,
    };
    if let Some(id) = receipt["id"].as_str() {
        fields["eventId"] = json!(id);
        if let Some(task) = receipt["taskId"].as_str() {
            fields["taskId"] = json!(task);
        }
        if let Some(
            kind @ ("brief" | "feedback" | "question" | "verify" | "refine" | "redirect"
            | "recheck" | "reconcile"),
        ) = receipt["kind"].as_str()
        {
            fields["kind"] = json!(kind);
        }
        fields["references"] = json!(receipt["references"].as_array().map_or(0, Vec::len));
    }
    if reply.is_ok() {
        milestone(op, &fields, start);
    }
    record("api.request", fields);
}

// Only keep clocks for recent open turns. Never couple telemetry to a task
// transaction. After a restart the durable records still join on eventId.
fn milestone(op: &str, fields: &Value, start: Instant) {
    static PENDING: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Mutex::default);
    let Some(event) = fields["eventId"].as_str().filter(|s| valid_id(s)) else {
        return;
    };
    let Ok(mut clocks) = PENDING.lock() else {
        return;
    };
    let (phase, done) = match op {
        "feedback.submit" | "task.bind" | "project.create" if fields["retry"] != true => {
            if clocks.len() >= 4096
                && let Some(oldest) = clocks
                    .iter()
                    .min_by_key(|(_, time)| **time)
                    .map(|(key, _)| key.clone())
            {
                clocks.remove(&oldest);
            }
            clocks.insert(event.to_owned(), start);
            return;
        }
        "host.received" => ("received", false),
        "round.reserve" => ("reserved", false),
        "feedback.reply" => ("replied", true),
        "review.record" if fields["complete"] == true => ("reviewed", true),
        _ => return,
    };
    let Some(since) = (if done {
        clocks.remove(event)
    } else {
        clocks.get(event).copied()
    }) else {
        return;
    };
    drop(clocks);
    record(
        "turn.latency",
        json!({"source":"core","taskId":fields["taskId"],"eventId":event,
        "phase":phase,"durationMs":millis(since),"outcome":"ok"}),
    );
}

// Workspace clients may submit these events only for their existing scope.
// Never accept arbitrary log records, timestamps, exception strings or text.
pub fn activity(tid: &str, input: &Value) -> Result<Value> {
    let entries = input["entries"]
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= 32);
    ensure!(task_id(tid) && entries.is_some(), "Invalid activity batch");
    for entry in entries.unwrap() {
        let Some(
            action @ ("open" | "explore" | "states" | "implement" | "review" | "select"
            | "conversation.open" | "conversation.close" | "reference" | "revisit"
            | "retry" | "edit" | "offline" | "reconnected" | "exception" | "rejection"
            | "send" | "preview.ready" | "preview.timeout" | "preview.mismatch"
            | "choose" | "toggle" | "step"),
        ) = entry["action"].as_str()
        else {
            continue;
        };
        let mut fields = json!({"source":"studio","taskId":tid,"action":action,"outcome":if entry["failed"]==true ||
            matches!(action,"offline"|"exception"|"rejection"|"preview.timeout") {"error"} else {"ok"}});
        if action == "preview.mismatch"
            && let Some(
                reason @ ("incompatible" | "missing" | "ambiguous" | "unavailable" | "unobserved"
                | "timeout" | "invalid" | "replay"),
            ) = entry["reason"].as_str()
        {
            fields["reason"] = json!(reason);
        }
        if let Some(time) = entry["clientTimeUs"]
            .as_u64()
            .filter(|n| *n < (1_u64 << 53))
        {
            fields["clientTimeUs"] = json!(time);
        }
        if let Some(ms) = entry["durationMs"]
            .as_f64()
            .filter(|ms| (0.0..=86_400_000.).contains(ms))
        {
            fields["durationMs"] = json!(ms);
        }
        if let Some(id) = entry["revisionId"].as_str().filter(|s| valid_id(s)) {
            fields["revisionId"] = json!(id);
        }
        if let Some(id) = entry["eventId"].as_str().filter(|s| valid_id(s)) {
            fields["eventId"] = json!(id);
        }
        record("studio.action", fields);
    }
    Ok(json!({}))
}
