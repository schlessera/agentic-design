use crate::status::{
    EventStatus, ImplementationStatus, OriginStatus, RefreshStatus, RevisionStatus,
};
use crate::{
    jobs::Jobs,
    logs,
    model::{Task, arg, id},
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, FromRequest, Path as Route, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock, RwLockWriteGuard},
    time::{Duration, Instant},
};
use tower::ServiceExt;
use tower_http::services::ServeDir;

// Only a private studio.url call may mark a gateway session. Local Studio,
// task and embedded sessions would lose their port and pairing on restart.
#[derive(Clone)]
struct Workspace {
    scope: String,
    network: bool,
}

// Schedule under the request's drain read lock. A drain holds the write lock,
// so no new jobs can join while it checks for outstanding guards. Dropping
// the guard also covers early returns, cancellation and thread unwinding.
#[derive(Default)]
pub(crate) struct Background(Arc<()>);

impl Background {
    pub fn spawn(&self, job: impl FnOnce() + Send + 'static) {
        let pending = self.0.clone();
        let request_id = logs::request_id();
        std::thread::spawn(move || {
            let _guard = pending;
            logs::scoped(request_id, job);
        });
    }

    fn active(&self) -> bool {
        Arc::strong_count(&self.0) > 1
    }
}

pub struct Service {
    pub(crate) store: Arc<Store>,
    pub(crate) jobs: Jobs,
    pub(crate) hosts: crate::hosts::Hosts,
    pub(crate) origins: crate::origin::Dispatcher,
    deliveries: Background,
    verification_starts: Mutex<()>,
    drain: RwLock<Option<Instant>>,
    previews: Background,
    editor_cleanup: Arc<tokio::sync::RwLock<()>>,
    pub(crate) refreshes: Background,
    local_workspace: Mutex<Option<Instant>>,
    host: String,
    secret: String,
    codes: Mutex<HashMap<String, (Workspace, Instant)>>,
    sessions: Mutex<HashMap<String, Workspace>>,
    embeds: Mutex<HashMap<String, (String, Instant)>>,
}

impl Service {
    pub(crate) fn delivery_slot(&self) -> Option<Arc<()>> {
        let drain = self.drain.read().unwrap();
        drain
            .is_none_or(|t| t.elapsed() > Duration::from_secs(30))
            .then(|| self.deliveries.0.clone())
    }

    fn pair_url(&self, task: &str) -> String {
        self.issue_url(task, false)
    }

    fn issue_url(&self, task: &str, network: bool) -> String {
        let code = id();
        let mut codes = self.codes.lock().unwrap();
        codes.retain(|_, (_, time)| time.elapsed() < Duration::from_secs(300));
        codes.insert(
            code.clone(),
            (
                Workspace {
                    scope: task.into(),
                    network,
                },
                Instant::now(),
            ),
        );
        format!("http://{}/?task={task}#pair={code}", self.host)
    }

    fn touch_workspace(&self, workspace: &Workspace) {
        if !workspace.network {
            *self.local_workspace.lock().unwrap() = Some(Instant::now());
        }
    }

    // Inspect live work, not durable draft/refresh flags left by a crash.
    fn job_reason(&self) -> Option<&'static str> {
        if self.previews.active() || self.editor_cleanup.try_write().is_err() {
            return Some("Preview build in progress");
        }
        if self.refreshes.active() {
            return Some("Source refresh in progress");
        }
        if crate::delivery::verify_busy() {
            return Some("Patch verification in progress");
        }
        if self.deliveries.active() {
            return Some("Studio feedback delivery in progress");
        }
        None
    }

    /// Hold back new requests once no request or job is using saved files.
    /// Keep the guard only while files move. Every open Studio waits for it.
    pub(crate) fn pause(&self) -> Result<RwLockWriteGuard<'_, Option<Instant>>> {
        let since = Instant::now();
        loop {
            let reason = match self.drain.try_write() {
                Ok(drain) => {
                    ensure!(
                        drain.is_none_or(|t| t.elapsed() > Duration::from_secs(30)),
                        "Updating the service. Retry shortly."
                    );
                    match self.job_reason() {
                        None => return Ok(drain),
                        Some(reason) => reason,
                    }
                }
                Err(_) => "Service request in progress",
            };
            ensure!(
                since.elapsed() < Duration::from_secs(30),
                "{reason}. Retry once it finishes."
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    pub(crate) fn forget(&self, task: &str) {
        self.codes
            .lock()
            .unwrap()
            .retain(|_, (workspace, _)| workspace.scope != task);
        self.sessions
            .lock()
            .unwrap()
            .retain(|_, workspace| workspace.scope != task);
    }

    fn busy_reason(&self) -> Result<Option<&'static str>> {
        if let Some(reason) = self.job_reason() {
            return Ok(Some(reason));
        }
        if self.hosts.running() {
            return Ok(Some("Workspace Pi is running"));
        }
        if self
            .local_workspace
            .lock()
            .unwrap()
            .is_some_and(|last| last.elapsed() < Duration::from_secs(30))
        {
            return Ok(Some("Local workspace is open"));
        }
        if self.store.agent_busy()? {
            return Ok(Some("Agent work in progress"));
        }
        Ok(None)
    }

    fn start_project(self: &Arc<Self>, task: Task, private: bool) -> Result<Value> {
        let mut view = self.store.view(&task, private)?;
        view["url"] = json!(self.pair_url(&task.id));
        if task.baseline {
            let service = self.clone();
            self.previews.spawn(move || {
                // Jobs records the result, including background failures.
                let _ = service.jobs.build(
                    &service.store,
                    &task.id,
                    &task.revisions[0].id,
                    None,
                    &Value::Null,
                );
            });
        }
        Ok(view)
    }

    fn call(
        self: &Arc<Self>,
        op: &str,
        input: &Value,
        token: &str,
        trace: &mut Value,
    ) -> Result<Value> {
        // An opted-in update must not interrupt a build, a managed conversation
        // or a write. Hold the read guard through the entire request, including
        // delegated calls. Expire the pause if the updater itself dies.
        if op == "service.drain" && token == self.secret {
            let Ok(mut drain) = self.drain.try_write() else {
                return Ok(json!({"ready":false,"reason":"Service request in progress"}));
            };
            if let Some(reason) = self.busy_reason()? {
                return Ok(json!({"ready":false,"reason":reason}));
            }
            *drain = Some(Instant::now());
            return Ok(json!({"ready":true}));
        }
        // These wait for other requests, so they cannot hold the guard themselves.
        if token == self.secret && input["confirm"] == true {
            match op {
                "storage.prune" => return crate::storage::prune(self, true),
                "task.delete" => return crate::storage::delete(self, input, true),
                _ => {}
            }
        }
        let drain = self.drain.read().unwrap();
        ensure!(
            op == "service.status" || drain.is_none_or(|t| t.elapsed() > Duration::from_secs(30)),
            "Updating the service. Retry shortly."
        );
        if op == "workspace.pair" {
            let (workspace, when) = self
                .codes
                .lock()
                .unwrap()
                .remove(arg(input, "code")?)
                .context("Open a new workspace link from the CLI")?;
            ensure!(
                when.elapsed() < Duration::from_secs(300),
                "Pairing link expired. Request a new link."
            );
            self.touch_workspace(&workspace);
            let token = id();
            self.sessions
                .lock()
                .unwrap()
                .insert(token.clone(), workspace);
            return Ok(json!({"token":token}));
        }
        let private = token == self.secret;
        let scope = if private {
            None
        } else {
            let workspace = self
                .sessions
                .lock()
                .unwrap()
                .get(token)
                .context("Reconnect using design url TASK_ID")?
                .clone();
            self.touch_workspace(&workspace);
            Some(workspace.scope)
        };
        let store = &self.store;
        let manager = scope.as_deref() == Some("*");
        let scope = scope.filter(|_| !manager);
        if op == "studio.url" && private {
            let url = self.issue_url("*", input["network"] == true);
            return Ok(json!({"url":url.replace("?task=*","?studio=1")}));
        }
        if op == "workspace.info" {
            return Ok(json!({"manager":manager,"version":1}));
        }
        if op == "task.list" {
            let ids = if let Some(id) = scope {
                vec![id]
            } else {
                store.ids()?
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
                if checkout
                    .is_some_and(|p| t.checkout != p && t.origin_checkout.as_deref() != Some(p))
                {
                    continue;
                }
                if !private && input["projectIndex"] == true {
                    tasks.push(store.project_row(&t)?);
                } else if private && input["summary"] == true {
                    tasks.push(json!({
                        "id":t.id,"name":t.name,"feature":t.feature,"story":t.story,
                        "checkout":t.origin_checkout.as_ref().unwrap_or(&t.checkout),
                        "host":t.host,"standalone":t.standalone,"decision":t.decision,
                        "brief":t.events.first().map(|e| e.text.chars().take(240).collect::<String>()),
                        "pending":t.events.iter().filter(|e| e.status != EventStatus::Acted).count(),
                        "lockedId":t.locked_id
                    }));
                } else {
                    tasks.push(store.view(&t, private)?);
                }
            }
            return Ok(json!(tasks));
        }
        if private || manager {
            match op {
                "session.import" | "archive.import" => {
                    let task = crate::portable::import(store, op, input)?;
                    let mut view = store.view(&task, private)?;
                    view["url"] = json!(self.pair_url(&task.id));
                    return Ok(view);
                }
                "project.defaults" => return crate::project::defaults(store),
                "project.discover" => return crate::project::discover(&store.home, input),
                "project.create" => {
                    let options = crate::project::create(store, input)?;
                    return self.call("task.bind", &options, token, trace);
                }
                "service.status" if private => {
                    return Ok(json!({
                        "version":crate::SERVICE_PROTOCOL,
                        "releaseVersion":env!("CARGO_PKG_VERSION"),
                        "pid":std::process::id()
                    }));
                }
                "storage.report" if private => return crate::storage::report(store),
                "storage.prune" if private => return crate::storage::prune(self, false),
                "task.delete" if private => return crate::storage::delete(self, input, false),
                "service.backup" if private => {
                    let dest = PathBuf::from(arg(input, "path")?);
                    ensure!(dest.is_absolute(), "Use an absolute backup path");
                    // A review accepted during the copy must not remove the
                    // draft that the copied database still names.
                    let _drafts = self.editor_cleanup.blocking_write();
                    store.backup(&dest)?;
                    return Ok(json!({"path":dest}));
                }
                "task.bind" => {
                    let thread = input["originThread"].as_str().filter(|_| private);
                    let task = store.bind_for_thread(input, thread)?;
                    return self.start_project(task, private);
                }
                _ => {}
            }
        }
        let tid = arg(input, "taskId")?;
        ensure!(
            scope.as_deref().is_none_or(|s| s == tid),
            "Workspace is paired with another task"
        );
        match op {
            "studio.activity" => return logs::activity(tid, input),
            "task.candidates" => return store.candidates(tid),
            "task.resume" => {
                let task = store.resume(tid, arg(input, "candidateId")?)?;
                return store.view(&task, private);
            }
            "host.offer" if private => return store.offer(tid, arg(input, "targetTaskId")?),
            "host.connect" | "host.disconnect" | "host.next" | "host.received" if private => {
                return store.inbox(tid, op, input);
            }
            _ => {}
        }
        let task = store.get(tid)?;
        let claim = input["claimId"].as_str();
        if matches!(
            op,
            "review.record" | "preview.build" | "job.cancel" | "preview.capture"
        ) && let Some(rid) = input["revisionId"].as_str()
            && let Some(e) = task.events.iter().find(|e| e.owns(rid))
        {
            trace["eventId"] = json!(e.id);
        }
        // The dedicated terminal confirmation follows the paired reviewer's
        // decision path. Keep application, setup and pairing out of this list.
        let (op, private) = if op == "reviewer.confirm" {
            let action = arg(input, "action")?;
            ensure!(
                private && input["confirm"] == true && crate::reviewer_action(action),
                "Use design confirm to review the selected action"
            );
            (action, false)
        } else {
            (op, private)
        };
        if task.options["archive"].is_object() {
            ensure!(
                matches!(
                    op,
                    "task.get"
                        | "workspace.url"
                        | "workspace.embed"
                        | "artifact.export"
                        | "evidence.read"
                        | "observation.record"
                        | "comparison.set"
                        | "session.export"
                ),
                "Imported archives are for inspection and export only"
            );
        }
        if matches!(op, "direction.lock" | "direction.confirm" | "review.record") {
            crate::refresh::ensure_current(store, &task)?;
        }
        match op {
            "project.adapt" => self.start_project(
                crate::project::adapt(store, &task, input, private)?,
                private,
            ),
            "project.counterpart" => {
                let key = crate::project::counterpart(&task)?;
                let other = store.get(key)?;
                ensure!(
                    crate::project::counterpart(&other)? == tid,
                    "The linked project changed"
                );
                Ok(json!({"id":key,"url":self.pair_url(key)}))
            }
            "host.attach" | "host.launchPi" | "host.stopPi" | "host.status" | "host.piModels" => {
                self.hosts.call(store, &task, op, input, private)
            }
            "task.refresh" | "task.changes" => {
                crate::refresh::call(store, &self.jobs, &task, op, input, private)
            }
            "comparison.set" | "direction.lock" | "direction.unlock" | "direction.confirm"
            | "state.inventory" | "state.review" => {
                if op == "direction.confirm" {
                    ensure!(
                        private && input["confirm"] == true,
                        "Confirm a direction using design lock"
                    );
                }
                if op == "state.review" {
                    self.evidence(&task, input, private)?;
                }
                let review = !private || op == "direction.confirm";
                let change = |t: &mut Task| {
                    if op == "direction.confirm" && input.get("expectedLockedId").is_some() {
                        ensure!(
                            input["expectedLockedId"] == json!(t.locked_id)
                                && t.revision(arg(input, "revisionId")?)?.status
                                    == RevisionStatus::Ready,
                            "Selection changed. Review the current alternatives."
                        );
                    }
                    if op == "state.review"
                        && t.revision(arg(input, "revisionId")?)?.role == "implementation"
                    {
                        crate::implementation::review_cases(
                            store,
                            t,
                            arg(input, "revisionId")?,
                            std::slice::from_ref(input),
                            false,
                        )?;
                    } else {
                        t.workflow(op, input, review)?;
                    }
                    Ok(t.clone())
                };
                let updated = if review || op == "comparison.set" {
                    store.update(tid, change)?
                } else {
                    store.claimed(tid, claim, None, change)?
                };
                if op == "state.review"
                    && crate::implementation::current(&updated, arg(input, "revisionId")?)
                {
                    crate::implementation::refresh_readiness(store, &updated)?;
                    return store.view(&store.get(tid)?, private);
                }
                store.view(&updated, private)
            }
            "feature.inspect"
            | "feature.borrow"
            | "reconciliation.propose"
            | "reconciliation.inspect"
            | "reconciliation.review"
            | "reconciliation.accept" => crate::reconcile::call(store, &task, op, input, private),
            "reference.add" | "reference.list" | "reference.read" | "reference.use"
            | "reference.save" | "reference.library" | "reference.import" => {
                crate::references::call(store, &task, op, input, private)
            }
            "policy.get"
            | "policy.inspect"
            | "policy.reserveSpend"
            | "policy.settleSpend"
            | "policy.reportSpend"
            | "integration.status"
            | "integration.preview"
            | "integration.apply"
            | "integration.authorizeApply" => crate::policy::call(store, &task, op, input, private),
            "artifact.export" | "session.export" => {
                crate::portable::call(store, &task, op, input, private)
            }
            "implementation.request"
            | "implementation.inspect"
            | "implementation.reserve"
            | "implementation.repair"
            | "implementation.review"
            | "implementation.resume"
            | "implementation.cancel" => {
                crate::implementation::call(self, &task, op, input, private)
            }
            "delivery.record" if private => crate::delivery::call(store, &task, op, input, private),
            "patch.prepare"
            | "verification.plan"
            | "patch.cancel"
            | "patch.verify"
            | "patch.inspect"
            | "patch.apply"
            | "patch.undo"
            | "patch.authorizeApply"
            | "patch.authorizeUndo" => {
                if op == "patch.apply" && private && input["patchId"].is_null() {
                    bail!("Unknown operation for an agent. Confirm writes with design apply");
                }
                if matches!(op, "patch.verify" | "patch.apply" | "patch.authorizeApply")
                    && let Some(key) = &task.locked_id
                {
                    crate::policy::check_delivery(store, &task, key)?;
                }
                if op == "patch.verify" {
                    return self.start_verification(&task, input, private);
                }
                let report = crate::delivery::call(store, &task, op, input, private)?;
                if matches!(op, "verification.plan" | "patch.prepare" | "patch.cancel") {
                    crate::implementation::record(store, &task, op, &report)?;
                }
                if !matches!(op, "patch.prepare" | "verification.plan" | "patch.cancel") {
                    crate::project::delivered(store, &task, &report, false)?;
                }
                Ok(report)
            }
            "state.captureBatch" if private => {
                let board =
                    crate::implementation::review_target(store, &task, arg(input, "revisionId")?)?;
                self.jobs.capture_batch(store, &board, input)
            }
            "state.reviewBatch" if private => {
                let rid = arg(input, "revisionId")?;
                let reviews = input["reviews"].as_array().context("Expected reviews")?;
                ensure!((1..=32).contains(&reviews.len()), "Select 1 to 32 cases");
                let mut unique = std::collections::HashSet::new();
                let mut entries = Vec::new();
                for review in reviews {
                    let case = arg(review, "caseId")?;
                    ensure!(unique.insert(case), "Duplicate case in batch");
                    ensure!(
                        review["passed"].is_boolean(),
                        "Specify a verdict for every case"
                    );
                    let entry = json!({"revisionId":rid,"caseId":case,"observationId":arg(review,"observationId")?,
                        "passed":review["passed"],"note":arg(review,"note")?});
                    self.evidence(&task, &entry, true)?;
                    entries.push(entry);
                }
                let result = store.claimed(tid, claim, None, |t| {
                    if t.revision(rid)?.role == "implementation" {
                        crate::implementation::review_cases(store, t, rid, &entries, true)
                    } else {
                        t.review_cases(rid, &entries)
                    }
                })?;
                if crate::implementation::current(&task, rid) {
                    crate::implementation::refresh_readiness(store, &store.get(tid)?)?;
                }
                Ok(result)
            }
            "state.capture" | "preview.capture" | "preview.foundations" if private => {
                let rid = input["revisionId"]
                    .as_str()
                    .or_else(|| {
                        task.cases
                            .iter()
                            .find(|c| input["caseId"] == c.id)?
                            .revision_id
                            .as_deref()
                    })
                    .context("Choose a revision or case")?;
                let candidate = crate::implementation::review_target(store, &task, rid)?;
                self.jobs
                    .capture(store, &candidate, input, op == "preview.foundations")
            }
            "task.get" => {
                // A worker can report its shared task index while no canvas
                // is open. Listing a checkout must not launch preview builds.
                if input["watch"] != false {
                    crate::refresh::watch(self, &task);
                }
                let activity = self.hosts.activity(tid);
                let cursor = if let Some(previous) = input["ifCursor"].as_str() {
                    let cursor = store.view_cursor(&task, private, &activity)?;
                    if previous == cursor {
                        return Ok(json!({"unchanged":true,"cursor":cursor}));
                    }
                    Some(cursor)
                } else {
                    None
                };
                let mut view = store.view(&task, private)?;
                if let Some(cursor) = cursor {
                    view["cursor"] = json!(cursor);
                }
                if let Some(activity) = activity {
                    view["piActivity"] = activity;
                }
                Ok(view)
            }

            "feedback.submit" => {
                let receipt = store.update(tid, |t| {
                    let before = t.events.len();
                    let receipt = t.submit(input)?;
                    trace["retry"] = json!(t.events.len() == before);
                    if !private && t.events.len() > before && crate::origin::active(&store.home, t)
                    {
                        let event = t.events.last_mut().unwrap();
                        event.origin_status = Some(OriginStatus::Pending);
                        return Ok(event.receipt());
                    }
                    Ok(receipt)
                })?;
                if !private && receipt["originStatus"] == OriginStatus::Pending {
                    crate::origin::wake(self, tid);
                }
                Ok(receipt)
            }
            "feedback.reply" if private => store.claimed(tid, claim, None, |t| t.reply(input)),
            "observation.record" => store.observe(&task, input),
            "decision.set" => {
                let t = store.update(tid, |t| {
                    t.decide(arg(input, "decision")?, !private)?;
                    Ok(t.clone())
                })?;
                store.view(&t, private)
            }
            "evidence.read" => self.evidence(&task, input, private),
            _ if !private => bail!("This operation is unavailable in the workspace"),
            "comparison.read" => crate::workflow::comparison(store, &task, input),
            "workspace.embed" => {
                let origin = arg(input, "origin")?;
                let host = url::Url::parse(origin)?;
                ensure!(
                    matches!(host.scheme(), "http" | "https")
                        && host.origin().ascii_serialization() == origin
                        && !origin.contains('*')
                        && origin != format!("http://{}", self.host)
                        && !host.host_str().unwrap_or("").ends_with(".localhost"),
                    "Choose a distinct, exact HTTP or HTTPS host origin"
                );
                let mut url = url::Url::parse(&self.pair_url(tid))?;
                url.query_pairs_mut()
                    .append_pair("embed", origin)
                    .append_pair("frame", &id());
                let mut embeds = self.embeds.lock().unwrap();
                embeds.retain(|_, (_, when)| when.elapsed() < Duration::from_secs(86400));
                embeds.insert(url.query().unwrap().into(), (origin.into(), Instant::now()));
                Ok(json!({"url":url.as_str()}))
            }
            "workspace.url" => Ok(json!({
                "url":self.pair_url(tid),"archive":task.options["archive"].is_object()
            })),
            "round.reserve" => store.reserve_round(tid, arg(input, "eventId")?, claim, input),
            "preview.build" => {
                let rid = arg(input, "revisionId")?;
                if task.revision(rid)?.role == "implementation" {
                    crate::refresh::ensure_current(store, &task)?;
                }
                self.jobs.build(store, tid, rid, claim, input)
            }
            "job.cancel" => self
                .jobs
                .cancel(store, tid, arg(input, "revisionId")?, claim),
            "review.record" => {
                if let Some(key) = input["screenObservationId"].as_str() {
                    self.evidence(
                        &task,
                        &json!({"revisionId":input["revisionId"],"observationId":key}),
                        true,
                    )?;
                }
                self.evidence(&task, input, true)?;
                let rid = arg(input, "revisionId")?;
                let mut ready = store.correction(&task, input, claim);
                let (reply, released) = store.claimed(tid, claim, Some(rid), |t| {
                    ensure!(
                        t.refresh.status() != Some(RefreshStatus::Building),
                        "Refresh is in progress"
                    );
                    let pending = t.revision(rid)?.status == RevisionStatus::Pending;
                    let review = store.record_review(t, input, claim, &mut ready)?;
                    if review["status"] == RevisionStatus::Ready {
                        crate::implementation::reviewed(t, rid)?;
                    }
                    trace["complete"] = json!(
                        t.events
                            .iter()
                            .any(|e| trace["eventId"] == e.id && e.status == EventStatus::Acted)
                    );
                    let revision = t.revision(rid)?;
                    let released = if pending
                        && review["status"] == RevisionStatus::Ready
                        && revision.label != "Current"
                    {
                        Some((
                            store.working_copy(t, revision),
                            store.snapshot(t, revision),
                            revision.working_copy.as_ref().and_then(|d| d.scope.clone()),
                        ))
                    } else {
                        None
                    };
                    Ok((review, released))
                })?;
                if let Some((draft, snapshot, scope)) = released
                    && let Ok(guard) = self.editor_cleanup.clone().try_read_owned()
                {
                    tokio::task::spawn_blocking(move || {
                        let _guard = guard;
                        crate::source::release_editor(&draft, &snapshot, scope.as_ref())
                    });
                }
                Ok(reply)
            }
            _ => bail!("Unknown operation {op}"),
        }
    }

    fn evidence(&self, t: &Task, input: &Value, private: bool) -> Result<Value> {
        let r = t.revision(arg(input, "revisionId")?)?;
        ensure!(private || r.visible(), "Awaiting review");
        let oid = arg(input, "observationId")?;
        let o = r
            .observations
            .iter()
            .find(|o| o.id == oid)
            .context("Unknown observation")?;
        ensure!(
            private || Some(&o.attempt) == r.attempt.as_ref(),
            "Unreviewed attempt"
        );
        let image = self.store.image(t, o)?;
        Ok(if private {
            json!({"imagePath":image,"kind":o.kind})
        } else {
            json!({"png":STANDARD.encode(fs::read(image)?)})
        })
    }
}

fn control(s: &Service, headers: &HeaderMap) -> bool {
    headers
        .get(header::HOST)
        .is_some_and(|h| h == s.host.as_str())
        && headers
            .get(header::ORIGIN)
            .is_none_or(|h| h == format!("http://{}", s.host).as_str())
}

async fn call(
    State(s): State<Arc<Service>>,
    Route(op): Route<String>,
    request: Request,
) -> Response {
    let start = Instant::now();
    let headers = request.headers();
    let request_id = headers
        .get("x-design-request-id")
        .and_then(|v| v.to_str().ok())
        .filter(|s| logs::valid_id(s))
        .map(str::to_owned)
        .unwrap_or_else(id);
    let rejected = |status: StatusCode| {
        logs::record(
            "api.request",
            json!({"source":"core","status":status.as_u16(),
            "requestId":request_id, "op":logs::operation(&op), "durationMs":logs::millis(start),
            "outcome":if status==StatusCode::FORBIDDEN {"denied"} else {"error"}}),
        );
    };
    if !control(&s, headers) {
        rejected(StatusCode::FORBIDDEN);
        return StatusCode::FORBIDDEN.into_response();
    }
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or_default()
        .to_owned();
    // Clients from before this option need all stories in every revision.
    let compact = headers
        .get("x-design-catalogs")
        .is_some_and(|v| v == "compact");
    let input = match Json::<Value>::from_request(request, &s).await {
        Ok(Json(value)) => value,
        Err(err) => {
            rejected(err.status());
            return err.into_response();
        }
    };
    let queued = Instant::now();
    let trace_id = request_id.clone();
    let name = op.clone();
    let result = tokio::task::spawn_blocking(move || {
        logs::scoped(Some(trace_id), || {
            let mut trace = json!({
                "queueMs":logs::millis(queued),
                "role":if token==s.secret {"private"} else {"workspace"}
            });
            let run = Instant::now();
            let mut reply = s.call(&name, &input, &token, &mut trace);
            if !compact && let Ok(data) = &mut reply {
                crate::catalog::expand(data);
            }
            trace["handlerMs"] = json!(logs::millis(run));
            let encode = Instant::now();
            let response = match &reply {
                Ok(data) => Json(data).into_response(),
                Err(err) => (
                    StatusCode::CONFLICT,
                    Json(json!({"error":format!("{err:#}")})),
                )
                    .into_response(),
            };
            trace["encodeMs"] = json!(logs::millis(encode));
            logs::api(&name, &input, &reply, trace, start);
            response
        })
    })
    .await;
    result.unwrap_or_else(|_| {
        rejected(StatusCode::INTERNAL_SERVER_ERROR);
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

async fn files(State(s): State<Arc<Service>>, request: Request<Body>) -> Response {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let control = host == s.host;
    let base = if control {
        crate::root().join("web/dist")
    } else {
        let Some((key, suffix)) = host.split_once('.') else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if key.len() != 32
            || !key.bytes().all(|c| c.is_ascii_hexdigit())
            || suffix != s.host.replace("127.0.0.1", "localhost")
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        s.store.home.join("jobs").join(key).join("site")
    };
    let bridge = !control && request.uri().path() == "/__design-bridge.js";
    if bridge {
        return (
            [(header::CONTENT_TYPE, "application/javascript")],
            include_str!("../adapters/explorers/bridge.js"),
        )
            .into_response();
    }
    let path = request.uri().path().to_owned();
    if control && path.starts_with("/downloads/") {
        let segments: Vec<_> = path.split('/').collect();
        if segments.len() != 4
            || segments[2].len() != 32
            || !segments[2].bytes().all(|c| c.is_ascii_hexdigit())
            || segments[3].contains("..")
            || !segments[3]
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        {
            return StatusCode::NOT_FOUND.into_response();
        }
        let mut res = tower_http::services::ServeFile::new(s.store.home.join(&path[1..]))
            .oneshot(request)
            .await
            .unwrap()
            .into_response();
        res.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{}\"", segments[3])
                .parse()
                .unwrap(),
        );
        return res;
    }
    let parent = if control && request.uri().path() == "/" {
        request.uri().query().and_then(|query| {
            s.embeds
                .lock()
                .unwrap()
                .get(query)
                .filter(|(_, when)| when.elapsed() < Duration::from_secs(86400))
                .map(|(origin, _)| origin.clone())
        })
    } else {
        None
    };
    let mut res = ServeDir::new(base)
        .oneshot(request)
        .await
        .unwrap()
        .into_response();
    if !control
        && res.status() == StatusCode::OK
        && res
            .headers()
            .get(header::CONTENT_TYPE)
            .is_some_and(|v| v.as_bytes().starts_with(b"text/html"))
    {
        let (mut parts, body) = res.into_parts();
        let Ok(bytes) = axum::body::to_bytes(body, 32 * 1024 * 1024).await else {
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        };
        let mut html = String::from_utf8_lossy(&bytes).into_owned();
        let index = html.rfind("</body>").unwrap_or(html.len());
        html.insert_str(
            index,
            r#"<script src="/__design-bridge.js" defer></script>"#,
        );
        parts.headers.remove(header::CONTENT_LENGTH);
        res = Response::from_parts(parts, Body::from(html));
    }
    if control {
        res.headers_mut().insert(header::CONTENT_SECURITY_POLICY,
            format!("default-src 'self'; frame-src http://*.localhost:*; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors {}",parent.as_deref().unwrap_or("'none'")).parse().unwrap());
        res.headers_mut()
            .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    }
    res
}

pub async fn serve(home: &Path, port: u16) -> Result<()> {
    let started = Instant::now();
    let lock = fs::File::create(home.join("service.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock).context("A service is already running")?;
    crate::network::check_start(home)?;
    // A foreground launcher might have crossed a version switch before
    // taking the service lock. Re-resolve the runtime under that lock.
    crate::network::dispatch(home, &["serve".into(), port.to_string()])?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let port = listener.local_addr()?.port();
    let service = Arc::new(Service {
        store: Arc::new(Store::open(home.to_owned(), port)?),
        jobs: Jobs::default(),
        hosts: crate::hosts::Hosts::default(),
        origins: Default::default(),
        deliveries: Background::default(),
        verification_starts: Mutex::new(()),
        drain: RwLock::default(),
        previews: Background::default(),
        editor_cleanup: Default::default(),
        refreshes: Background::default(),
        local_workspace: Mutex::default(),
        host: format!("127.0.0.1:{port}"),
        secret: id(),
        codes: Mutex::default(),
        sessions: Mutex::default(),
        embeds: Mutex::default(),
    });
    let app = Router::new()
        .route("/api/{op}", post(call))
        .layer(DefaultBodyLimit::max(12 * 1024 * 1024))
        .fallback(files)
        .with_state(service.clone());
    let info = home.join("service.json");
    let tmp = home.join("service.tmp");
    fs::write(
        &tmp,
        serde_json::to_vec(&json!({"port":port,"token":service.secret}))?,
    )?;
    fs::rename(tmp, &info)?;
    logs::record(
        "service.started",
        json!({"source":"core","version":env!("CARGO_PKG_VERSION"),"durationMs":logs::millis(started),"outcome":"ok"}),
    );
    println!("Workspace running at http://{}", service.host);
    for tid in service.store.origin_tasks()? {
        crate::origin::wake(&service, &tid);
    }
    let cloned = service.clone();
    let timings = tokio::spawn(async {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            logs::flush_timings();
        }
    });
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
            tokio::select! { _=tokio::signal::ctrl_c()=>(), _=term.recv()=>() };
            cloned.origins.shutdown();
            cloned.hosts.shutdown(&cloned.store);
            cloned.jobs.shutdown();
        })
        .await?;
    // Keep the service lock until every retired editor has either been
    // reclaimed or returned to its original path with late writes intact.
    let _finished = service.editor_cleanup.write().await;
    timings.abort();
    logs::flush_timings();
    logs::record(
        "service.stopped",
        json!({"source":"core","uptimeMs":logs::millis(started),"outcome":"ok"}),
    );
    let _ = fs::remove_file(info);
    Ok(())
}

impl Service {
    fn start_verification(
        self: &Arc<Self>,
        task: &Task,
        input: &Value,
        private: bool,
    ) -> Result<Value> {
        use crate::{delivery, implementation};
        // A second tab may retry before the first receipt has reached SQLite.
        // Serialize only registration. The runner owns neither this nor the
        // checkout lock while installing dependencies and running tests.
        let _start = self.verification_starts.lock().unwrap();
        let task = &self.store.get(&task.id)?;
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
                let mut observed =
                    delivery::call(&self.store, task, "patch.inspect", input, private)?;
                ensure!(
                    task.implementation["runId"] == previous["runId"],
                    "Verification was superseded"
                );
                observed["runId"] = previous["runId"].clone();
                return Ok(observed);
            }
        }
        let (report, run) = delivery::start_verification(&self.store, task, input, private)?;
        let generation = arg(&report, "runId")?.to_owned();
        let mut receipt = report.clone();
        receipt["requestedRunId"] = json!(client_id);
        receipt["requestedChecks"] = input["checkIds"].clone();
        implementation::record(&self.store, task, "verification.started", &receipt)?;
        let store = self.store.clone();
        let task = task.clone();
        drop(_start);
        let finish = move || {
            let completed = delivery::finish_verification(&store, run).and_then(|result| {
                implementation::record(&store, &task, "verification.finished", &result)?;
                crate::project::delivered(&store, &task, &result, true)?;
                Ok(result)
            });
            if completed.is_err() {
                let _ = store.update(&task.id, |t| {
                    if t.implementation.status() == Some(ImplementationStatus::Verifying) && t.implementation["runId"] == generation {
                        implementation::block(t, "Verification interrupted or superseded. Inspect the patch before retrying.");
                    }
                    Ok(())
                });
            }
            completed
        };
        if !background {
            return finish();
        }
        self.deliveries.spawn(move || {
            let _ = finish();
        });
        Ok(report)
    }
}
