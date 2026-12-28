use crate::status::{EventStatus, OriginStatus, RevisionStatus};
use crate::{
    logs::process::ProcessLog,
    model::{Event, PERMISSIONS, Task, arg, candidate, id},
    policy,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    io::{BufRead, BufReader, Read},
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, ChildStdout, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

// An inbox wake-up may start a paid turn before round.reserve runs. Check a
// copy of the ledger here. Only the reservation transaction charges a round.
pub fn check_dispatch(task: &Task, event: &Event) -> Result<()> {
    policy::can_dispatch(&task.automation)?;
    if event.kind == "implement" {
        return candidate::allow_dispatch(task, event);
    }
    if task.decision == "agent"
        && matches!(event.kind.as_str(), "brief" | "feedback")
        && event.case_id.is_none()
        && event.slots().is_empty()
    {
        policy::reserve(&mut task.automation.clone(), event.count.unwrap_or(1), true)?;
    }
    Ok(())
}

/// The next event for a connected session, with what its agent needs to act.
pub fn next_event(store: &Store, key: &str, input: &Value) -> Result<Value> {
    match store.next_event(key, input)? {
        Some((task, event, claim)) => notice(store, &task, &event, &claim),
        None => Ok(json!({"event":null})),
    }
}

fn notice(store: &Store, t: &Task, e: &Event, claim: &str) -> Result<Value> {
    check_dispatch(t, e)?;
    let mut value = e.receipt();
    for reference in value["references"].as_array_mut().unwrap() {
        if let Some(fields) = reference.as_object_mut() {
            fields.remove("imagePath");
            fields.remove("evidenceKind");
        }
        if let Some(rid) = reference["revisionId"].as_str()
            && let Ok(r) = t.revision(rid)
        {
            reference["label"] = json!(r.label);
            let obs = r.observations.iter().find(|o| {
                if let Some(selected) = reference["observationId"].as_str() {
                    return o.id == selected;
                }
                // A generic review of a different story is not evidence
                // for the step the reviewer referenced.
                if let Some(step) = reference["step"].as_str().filter(|s| !s.is_empty())
                    && !["step", "story"]
                        .iter()
                        .any(|field| o.context.get(*field).and_then(Value::as_str) == Some(step))
                {
                    return false;
                }
                let view = reference["view"]
                    .as_str()
                    .or(e.view.as_deref())
                    .unwrap_or(&t.view);
                let review = if view == "screen" {
                    r.screen_review.as_deref()
                } else {
                    r.review.as_deref()
                };
                review == Some(o.id.as_str())
            });
            if let Some(obs) = obs
                && let Ok(path) = store.image(t, obs)
            {
                reference["imagePath"] = json!(path);
                reference["evidenceKind"] = json!(obs.kind);
            } else {
                reference["evidenceKind"] = json!("unavailable");
            }
        }
    }
    value["claimId"] = json!(claim);
    value["pendingReviews"] = json!(
        t.revisions
            .iter()
            .filter(|r| r.refreshed && !r.superseded && r.status == RevisionStatus::Pending)
            .map(|r| &r.id)
            .collect::<Vec<_>>()
    );
    if e.comparison.is_none() {
        value["comparison"] = t.view_settings.clone();
    }
    if e.view.is_none() {
        value["view"] = json!(t.view);
    }
    if t.integration["sourceTaskId"].is_string() {
        value["adaptation"] = t.integration.clone();
    }
    value["materials"] = json!(
        t.materials
            .iter()
            .map(|m| json!({"id":m["id"],"title":m["title"],"source":m["source"]}))
            .collect::<Vec<_>>()
    );
    if t.handoff.is_some() {
        value["taskId"] = json!(t.id);
        value["story"] = json!(t.story);
        value["brief"] = json!(t.events.first().map(|b| &b.text));
    }
    value["authority"] = json!({
        "policy": t.policy, "delegation": t.delegation, "decision": t.decision,
        "reserved": t.reserved, "permissions": PERMISSIONS
    });
    if let Some(rid) = &e.revision_id {
        let r = t.revision(rid)?;
        value["label"] = json!(r.label);
        if let Some(obs) = r
            .observations
            .iter()
            .find(|o| Some(&o.id) == e.observation_id.as_ref())
            && let Ok(path) = store.image(t, obs)
        {
            value["imagePath"] = json!(path);
            value["evidenceKind"] = json!(obs.kind);
        } else {
            value["evidenceKind"] = json!("unavailable");
        }
    }
    Ok(json!({"event":value}))
}

fn available(task: &Task) -> Result<()> {
    ensure!(
        task.host == "cli" && task.handoff.is_none() && !task.workspace_pi,
        "This task already has a coding session. Reconnect or transfer it instead."
    );
    ensure!(
        task.checkout.is_dir() && task.checkout.canonicalize()? == task.checkout,
        "The original trusted checkout is unavailable"
    );
    policy::can_dispatch(&task.automation)?;
    ensure!(
        !task.events.iter().any(
            |e| e.status == EventStatus::Saved && e.origin_status == Some(OriginStatus::Queued)
        ),
        "Feedback is already queued in T3. Wait for the original thread to receive it."
    );
    if let Some(event) = task.events.iter().find(|e| e.status != EventStatus::Acted) {
        check_dispatch(task, event)?;
    }
    Ok(())
}

struct Session {
    marker: String,
    child: Child,
    log: ProcessLog,
    ready: bool,
}

impl Session {
    fn stop(&mut self) {
        // Pi may have an in-flight CLI request of its own. Stop the entire
        // group while the supervisor PID still belongs to this child.
        if self.child.stdin.take().is_some() {
            unsafe {
                libc::killpg(self.child.id() as i32, libc::SIGTERM);
            }
        }
    }
}

#[derive(Default)]
struct State {
    sessions: HashMap<String, Session>,
    errors: HashMap<String, String>,
    // The latest summary from each workspace Pi. It outlives the process so
    // a stopped or failed session still shows its last steps and transcript.
    activity: HashMap<String, Value>,
    shutdown: bool,
}

fn millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

// A model is passed to Pi's --model. Accept a provider/id pattern with an
// optional thinking suffix, never another flag.
fn model(input: &Value) -> Result<Option<String>> {
    let Some(value) = input.get("model").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let value = value.as_str().context("Invalid Pi model")?.trim();
    if value.is_empty() {
        return Ok(None);
    }
    ensure!(
        value.len() <= 200
            && value.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '~')
            && value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._~:/@+-".contains(c)),
        "Invalid Pi model"
    );
    Ok(Some(value.into()))
}

// Pi's own defaults, merged as Pi does: project settings override the agent
// directory. Studio shows this before anyone approves a paid session.
fn pi_default(checkout: &Path) -> Option<String> {
    let agent = env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".pi/agent")));
    let (mut provider, mut model) = (None, None);
    for file in [
        agent.map(|dir| dir.join("settings.json")),
        Some(checkout.join(".pi/settings.json")),
    ]
    .into_iter()
    .flatten()
    {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        let Ok(settings) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(p) = settings["defaultProvider"].as_str() {
            provider = Some(p.to_owned());
        }
        if let Some(m) = settings["defaultModel"].as_str() {
            model = Some(m.to_owned());
        }
    }
    match (provider, model) {
        (Some(p), Some(m)) => Some(format!("{p}/{m}")),
        (None, Some(m)) => Some(m),
        _ => None,
    }
}

// List configured models without network access. A missing or hung Pi only
// leaves the choice to Pi's default.
pub fn pi_models(task: &Task) -> Value {
    let mut cmd = Command::new("pi");
    cmd.args(["--offline", "--list-models"])
        .current_dir(&task.checkout)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);
    let child = ProcessLog::new(&cmd, "list-models")
        .task(&task.id, None, "native")
        .spawn(&mut cmd);
    let (mut child, log) = match child {
        Ok(child) => child,
        Err(_) => return json!({"models":[], "error":"Pi is unavailable on the service PATH"}),
    };
    let mut stdout = child.stdout.take().unwrap();
    let reader = thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                log.finish(Some(status), None);
                break;
            }
            Ok(None) if start.elapsed() < Duration::from_secs(10) => {
                thread::sleep(Duration::from_millis(20))
            }
            _ => {
                unsafe {
                    libc::killpg(child.id() as i32, libc::SIGKILL);
                }
                log.finish(child.wait().ok(), Some("timeout"));
                return json!({"models":[], "error":"Listing Pi models timed out"});
            }
        }
    }
    let text = reader.join().unwrap_or_default();
    let models: Vec<String> = text
        .lines()
        .skip(1)
        .filter_map(|line| {
            let mut columns = line.split_whitespace();
            Some(format!("{}/{}", columns.next()?, columns.next()?))
        })
        .collect();
    json!({"models": models})
}

#[derive(Clone, Default)]
pub struct Hosts(Arc<Mutex<State>>);

impl Hosts {
    pub fn running(&self) -> bool {
        !self.0.lock().unwrap().sessions.is_empty()
    }

    pub fn launched(&self, task: &str) -> bool {
        self.0.lock().unwrap().sessions.contains_key(task)
    }

    pub fn status(&self, task: &Task, private: bool) -> Value {
        let key = &task.id;
        // Pairing a conversation can itself start a paid turn. Let the
        // listener check the same limits before sending its marker.
        let attach_error = available(task).err().map(|error| error.to_string());
        let state = self.0.lock().unwrap();
        let session = state.sessions.get(key);
        let mut status = json!({
            "running":session.is_some(), "ready":session.is_some_and(|s| s.ready),
            "error":state.errors.get(key), "attachError":attach_error,
            "activity":state.activity.get(key)
        });
        drop(state);
        if !private {
            status["piDefault"] = json!(pi_default(&task.checkout));
        }
        status
    }

    pub fn attach(&self, store: &Store, task: &Task, input: &Value) -> Result<Task> {
        let key = &task.id;
        let host = arg(input, "host")?;
        let session_id = arg(input, "sessionId")?;
        let marker = arg(input, "marker")?;
        let checkout = Path::new(arg(input, "checkout")?);
        let mode = input
            .get("mode")
            .map_or(Ok("temporary"), |_| arg(input, "mode"))?;
        let workspace = input["workspace"] == true;
        ensure!(
            matches!(host, "pi" | "t3")
                && matches!(mode, "temporary" | "persistent")
                && !marker.contains(['\n', '\r'])
                && !session_id.contains(['\n', '\r']),
            "Invalid session, marker or connection mode"
        );
        let mut state = self.0.lock().unwrap();
        ensure!(!state.shutdown, "Service shutting down");
        let owner = state.sessions.get(key);
        if workspace {
            ensure!(
                host == "pi" && mode == "temporary" && owner.is_some_and(|s| s.marker == marker),
                "Pi launch expired or changed"
            );
        } else {
            ensure!(owner.is_none(), "Workspace Pi is starting");
        }
        let bound = store.update(key, |t| {
            available(t)?;
            let path = checkout.canonicalize()?;
            ensure!(
                checkout.is_absolute()
                    && (path == t.checkout
                        || host == "t3" && t.origin_checkout.as_ref() == Some(&path)),
                "Attach from the original checkout"
            );
            t.host = host.into();
            t.session_id = session_id.into();
            t.marker = marker.into();
            t.auto_origin = None;
            for event in &mut t.events {
                event.origin_status = None;
            }
            t.mode = mode.into();
            t.workspace_pi = workspace;
            Ok(t.clone())
        })?;
        state.errors.remove(key);
        Ok(bound)
    }

    pub fn stop(&self, store: &Store, key: &str) -> Result<Task> {
        self.finish(store, key, None, None)?;
        store.get(key)
    }

    pub fn activity(&self, key: &str) -> Option<Value> {
        self.0.lock().unwrap().activity.get(key).cloned()
    }

    pub fn launch(&self, store: &Arc<Store>, key: &str, input: &Value) -> Result<Task> {
        let model = model(input)?;
        let mut state = self.0.lock().unwrap();
        ensure!(!state.shutdown, "Service shutting down");
        ensure!(
            !state.sessions.contains_key(key),
            "Workspace Pi is already running"
        );
        let task = store.get(key)?;
        available(&task)?;
        let marker = id();
        let sessions = store.root(&task).join("pi");
        fs::create_dir_all(&sessions)?;
        let mut cmd = Command::new("node");
        if let Some(model) = &model {
            cmd.env("DESIGN_PI_MODEL", model);
        }
        cmd.arg("--experimental-strip-types")
            .arg(crate::runtime::worker("adapters/hosts/pi-rpc.ts"))
            .args(["workspace", key])
            .current_dir(&task.checkout)
            .env("DESIGN_HOME", &store.home)
            .env("DESIGN_BIN", std::env::current_exe()?)
            .env("DESIGN_PI_MARKER", &marker)
            .env("DESIGN_PI_SESSION_DIR", &sessions)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Supervisor diagnostics can include private command arguments.
            // It returns workspace faults separately on the control pipe.
            .stderr(Stdio::null())
            .process_group(0);
        let (mut child, log) = ProcessLog::new(&cmd, "pi")
            .task(key, None, "native")
            .spawn(&mut cmd)
            .context("Cannot start the Pi supervisor. Check Node.js on PATH")?;
        let output = child.stdout.take().unwrap();
        state.sessions.insert(
            key.to_owned(),
            Session {
                marker: marker.clone(),
                child,
                log,
                ready: false,
            },
        );
        state.errors.remove(key);
        state.activity.insert(
            key.to_owned(),
            json!({"state":"starting","since":millis(),"turns":0,"tokens":0,"cost":0,"steps":[],
                "requestedModel": model}),
        );
        drop(state);

        // Release the lock before waiting. The extension calls host.attach,
        // host.connect and host.next back into this same service.
        let (send, receive) = mpsc::channel();
        let hosts = self.clone();
        let db = store.clone();
        let token = marker.clone();
        thread::spawn(move || {
            if let Err(error) = hosts.monitor(&db, &task.id, &token, output, &send) {
                if let Err(e) = hosts.finish(&db, &task.id, Some(&token), Some(error.to_string())) {
                    crate::logs::record(
                        "host.cleanup",
                        json!({
                            "source":"core","taskId":task.id,"host":"pi","action":"release",
                            "outcome":"error","reason":crate::logs::reason(&e)
                        }),
                    );
                }
                let _ = send.send(Err(error));
            }
        });
        match receive.recv_timeout(Duration::from_secs(50)) {
            Ok(reply) => reply,
            Err(_) => {
                let reason = "Timed out waiting for the Pi extension";
                self.finish(store, key, Some(&marker), Some(reason.into()))?;
                bail!(reason)
            }
        }
    }

    fn finish(
        &self,
        store: &Store,
        key: &str,
        marker: Option<&str>,
        error: Option<String>,
    ) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        // An old monitor may report EOF after the user has already restarted Pi.
        if marker.is_some_and(|m| {
            state.shutdown || !state.sessions.get(key).is_some_and(|s| s.marker == m)
        }) {
            return Ok(());
        }
        let mut session = state
            .sessions
            .remove(key)
            .context("No workspace Pi session is running")?;
        if let Some(activity) = state.activity.get_mut(key) {
            activity["state"] = json!("stopped");
            activity["detail"] = json!(error);
            activity["since"] = json!(millis());
            activity["preview"] = Value::Null;
        }
        let failed = error.is_some();
        if let Some(message) = error {
            state.errors.insert(key.to_owned(), message);
        }
        let released = store.release_pi(key, &session.marker);
        drop(state);
        session.stop();
        let group = session.child.id() as i32;
        let start = Instant::now();
        let status = loop {
            if let Some(status) = session.child.try_wait()? {
                break status;
            }
            if start.elapsed() >= Duration::from_secs(1) {
                unsafe {
                    libc::killpg(group, libc::SIGKILL);
                }
                break session.child.wait()?;
            }
            thread::sleep(Duration::from_millis(20));
        };
        let reason = if failed {
            Some("supervisor")
        } else {
            (!status.success()).then_some("cancelled")
        };
        session.log.finish(Some(status), reason);
        released
    }

    pub fn shutdown(&self, store: &Store) {
        let keys = {
            let mut state = self.0.lock().unwrap();
            state.shutdown = true;
            for session in state.sessions.values_mut() {
                session.stop();
            }
            state.sessions.keys().cloned().collect::<Vec<_>>()
        };
        for key in keys {
            if let Err(e) = self.finish(store, &key, None, None) {
                crate::logs::record(
                    "host.cleanup",
                    json!({
                        "source":"core","taskId":key,"host":"pi","action":"stop",
                        "outcome":"error","reason":crate::logs::reason(&e)
                    }),
                );
            }
        }
    }

    // Only the supervisor writes to this pipe. Verify its get_state session ID
    // against the extension's actual lease before reporting a successful launch.
    fn monitor(
        &self,
        store: &Store,
        key: &str,
        marker: &str,
        output: ChildStdout,
        ready: &mpsc::Sender<Result<Task>>,
    ) -> Result<()> {
        for line in BufReader::new(output).lines() {
            let reply: Value =
                serde_json::from_str(&line?).context("Invalid Pi supervisor response")?;
            if let Some(error) = reply["error"].as_str() {
                bail!("{error}");
            }
            let mut state = self.0.lock().unwrap();
            ensure!(!state.shutdown, "Service shutting down");
            if let Some(activity) = reply.get("activity") {
                if state.sessions.get(key).is_some_and(|s| s.marker == marker) {
                    state.activity.insert(key.to_owned(), activity.clone());
                }
                continue;
            }
            let session = state
                .sessions
                .get_mut(key)
                .filter(|s| s.marker == marker)
                .context("Pi launch cancelled")?;
            let task = store.get(key)?;
            ensure!(
                task.workspace_pi
                    && task.marker == marker
                    && reply["sessionId"] == task.session_id
                    && store.connection(&task).0,
                "Pi did not connect to the requested task"
            );
            session.ready = true;
            ready
                .send(Ok(task))
                .map_err(|_| anyhow::anyhow!("Pi launch cancelled"))?;
        }
        bail!("Pi supervisor exited. Check the Pi installation and run design logs --errors.")
    }
}
