use crate::{
    model::{Event, Task, arg, id},
    policy,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader},
    os::unix::process::CommandExt,
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

// An inbox wake-up may start a paid turn before round.reserve runs. Check a
// copy of the ledger here. Only the reservation transaction charges a round.
pub fn check_dispatch(task: &Task, event: &Event) -> Result<()> {
    if task.decision == "agent"
        && matches!(event.kind.as_str(), "brief" | "feedback")
        && event.case_id.is_none()
        && event.slots().is_empty()
    {
        policy::reserve(&mut task.automation.clone(), event.count.unwrap_or(1), true)?;
    }
    Ok(())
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
    if let Some(event) = task.events.iter().find(|e| e.status != "acted") {
        check_dispatch(task, event)?;
    }
    Ok(())
}

// The bound session lives only as long as its workspace-owned Pi process.
// Also run this during store recovery after an unclean service exit.
pub fn recover(task: &mut Task) {
    if !task.workspace_pi {
        return;
    }
    task.workspace_pi = false;
    if task.handoff.is_some() {
        return;
    }
    task.host = "cli".into();
    task.session_id = id();
    task.marker = id();
    task.listener_key = None;
    for event in &mut task.events {
        if event.status == "received" {
            event.status = "saved".into();
            event.received_by = None;
        }
    }
    for revision in task.revisions.iter_mut().skip(1) {
        if revision.status == "building" {
            revision.status = "interrupted".into();
            revision.error = Some("Pi disconnected. Retry this preview.".into());
        }
    }
}

struct Session {
    marker: String,
    child: Child,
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
    shutdown: bool,
}

#[derive(Clone, Default)]
pub struct Hosts(Arc<Mutex<State>>);

impl Hosts {
    pub fn running(&self) -> bool {
        !self.0.lock().unwrap().sessions.is_empty()
    }

    pub fn call(
        &self,
        store: &Arc<Store>,
        task: &Task,
        op: &str,
        input: &Value,
        private: bool,
    ) -> Result<Value> {
        let key = &task.id;
        match op {
            "host.status" => {
                // Pairing a conversation can itself start a paid turn. Let the
                // listener check the same limits before sending its marker.
                let attach_error = available(task).err().map(|error| error.to_string());
                let state = self.0.lock().unwrap();
                let session = state.sessions.get(key);
                Ok(json!({
                    "running":session.is_some(), "ready":session.is_some_and(|s| s.ready),
                    "error":state.errors.get(key), "attachError":attach_error
                }))
            }
            "host.attach" => {
                ensure!(
                    private,
                    "Attach from the coding session in the original checkout"
                );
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
                        host == "pi"
                            && mode == "temporary"
                            && owner.is_some_and(|s| s.marker == marker),
                        "Pi launch expired or changed"
                    );
                } else {
                    ensure!(owner.is_none(), "Workspace Pi is starting");
                }
                let bound = store.update(key, |t| {
                    available(t)?;
                    ensure!(
                        checkout.is_absolute() && checkout.canonicalize()? == t.checkout,
                        "Attach from the original checkout"
                    );
                    t.host = host.into();
                    t.session_id = session_id.into();
                    t.marker = marker.into();
                    t.mode = mode.into();
                    t.workspace_pi = workspace;
                    Ok(t.clone())
                })?;
                state.errors.remove(key);
                drop(state);
                store.view(&bound, true)
            }
            "host.launchPi" | "host.stopPi" => {
                ensure!(
                    !private && input["confirm"] == true,
                    "Confirm this Pi action in the workspace"
                );
                if op == "host.launchPi" {
                    self.launch(store, key)
                } else {
                    self.finish(store, key, None, None)?;
                    store.view(&store.get(key)?, false)
                }
            }
            _ => bail!("Unknown host operation"),
        }
    }

    fn launch(&self, store: &Arc<Store>, key: &str) -> Result<Value> {
        let mut state = self.0.lock().unwrap();
        ensure!(!state.shutdown, "Service shutting down");
        ensure!(
            !state.sessions.contains_key(key),
            "Workspace Pi is already running"
        );
        let task = store.get(key)?;
        available(&task)?;
        let marker = id();
        let mut child = Command::new("node")
            .arg("--experimental-strip-types")
            .arg(crate::worker("adapters/hosts/pi-rpc.ts"))
            .args(["workspace", key])
            .current_dir(&task.checkout)
            .env("DESIGN_HOME", &store.home)
            .env("DESIGN_BIN", std::env::current_exe()?)
            .env("DESIGN_PI_MARKER", &marker)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .context("Cannot start the Pi supervisor. Check Node.js on PATH")?;
        let output = child.stdout.take().unwrap();
        state.sessions.insert(
            key.to_owned(),
            Session {
                marker: marker.clone(),
                child,
                ready: false,
            },
        );
        state.errors.remove(key);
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
                    eprintln!("Releasing workspace Pi: {e:#}");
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
        if let Some(message) = error {
            state.errors.insert(key.to_owned(), message);
        }
        let released = store.release_pi(key, &session.marker);
        drop(state);
        session.stop();
        let group = session.child.id() as i32;
        let start = Instant::now();
        while session.child.try_wait()?.is_none() {
            if start.elapsed() >= Duration::from_secs(1) {
                unsafe {
                    libc::killpg(group, libc::SIGKILL);
                }
                session.child.wait()?;
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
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
                eprintln!("Stopping workspace Pi: {e:#}");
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
        ready: &mpsc::Sender<Result<Value>>,
    ) -> Result<()> {
        for line in BufReader::new(output).lines() {
            let reply: Value =
                serde_json::from_str(&line?).context("Invalid Pi supervisor response")?;
            if let Some(error) = reply["error"].as_str() {
                bail!("{error}");
            }
            let mut state = self.0.lock().unwrap();
            ensure!(!state.shutdown, "Service shutting down");
            let session = state
                .sessions
                .get_mut(key)
                .filter(|s| s.marker == marker)
                .context("Pi launch cancelled")?;
            let task = store.get(key)?;
            let view = store.view(&task, false)?;
            ensure!(
                task.workspace_pi
                    && task.marker == marker
                    && reply["sessionId"] == task.session_id
                    && view["connected"] == true,
                "Pi did not connect to the requested task"
            );
            session.ready = true;
            ready
                .send(Ok(view))
                .map_err(|_| anyhow::anyhow!("Pi launch cancelled"))?;
        }
        bail!("Pi supervisor exited. Check the Pi installation and service log.")
    }
}
