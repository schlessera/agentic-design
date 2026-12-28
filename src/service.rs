//! State shared by every request: open workspaces, background work and the
//! pause that keeps files still during an update or a cleanup. Operations
//! themselves live in [`crate::api`].
use crate::{jobs::Jobs, logs, model::id, store::Store};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, RwLock, RwLockReadGuard, RwLockWriteGuard},
    time::{Duration, Instant},
};

const UPDATING: &str = "Updating the service. Retry shortly.";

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
    pub(crate) deliveries: Background,
    pub(crate) verification_starts: Mutex<()>,
    pub(crate) previews: Background,
    pub(crate) editor_cleanup: Arc<tokio::sync::RwLock<()>>,
    pub(crate) refreshes: Background,
    pub(crate) host: String,
    pub(crate) secret: String,
    drain: RwLock<Option<Instant>>,
    local_workspace: Mutex<Option<Instant>>,
    codes: Mutex<HashMap<String, (Workspace, Instant)>>,
    sessions: Mutex<HashMap<String, Workspace>>,
    embeds: Mutex<HashMap<String, (String, Instant)>>,
}

// Expire the pause if the updater itself dies.
fn draining(since: &Option<Instant>) -> bool {
    since.is_some_and(|t| t.elapsed() <= Duration::from_secs(30))
}

impl Service {
    pub fn new(store: Arc<Store>, port: u16) -> Self {
        Self {
            store,
            jobs: Jobs::default(),
            hosts: Default::default(),
            origins: Default::default(),
            deliveries: Background::default(),
            verification_starts: Mutex::default(),
            previews: Background::default(),
            editor_cleanup: Default::default(),
            refreshes: Background::default(),
            host: format!("127.0.0.1:{port}"),
            secret: id(),
            drain: RwLock::default(),
            local_workspace: Mutex::default(),
            codes: Mutex::default(),
            sessions: Mutex::default(),
            embeds: Mutex::default(),
        }
    }

    /// Hold this guard through an entire request, including delegated calls.
    /// An opted-in update must not interrupt a build, a managed conversation
    /// or a write.
    pub(crate) fn enter(
        &self,
        during_update: bool,
    ) -> Result<RwLockReadGuard<'_, Option<Instant>>> {
        let drain = self.drain.read().unwrap();
        ensure!(during_update || !draining(&drain), UPDATING);
        Ok(drain)
    }

    /// Refuse new requests for a short time so an update can replace the
    /// service, unless a request or a job is still running.
    pub(crate) fn drain(&self) -> Result<Value> {
        let Ok(mut drain) = self.drain.try_write() else {
            return Ok(json!({"ready":false,"reason":"Service request in progress"}));
        };
        if let Some(reason) = self.busy_reason()? {
            return Ok(json!({"ready":false,"reason":reason}));
        }
        *drain = Some(Instant::now());
        Ok(json!({"ready":true}))
    }

    pub(crate) fn delivery_slot(&self) -> Option<Arc<()>> {
        let drain = self.drain.read().unwrap();
        (!draining(&drain)).then(|| self.deliveries.0.clone())
    }

    pub(crate) fn pair_url(&self, task: &str) -> String {
        self.issue_url(task, false)
    }

    pub(crate) fn issue_url(&self, task: &str, network: bool) -> String {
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

    /// Exchange a one-use pairing code for a session token.
    pub(crate) fn pair(&self, code: &str) -> Result<String> {
        let (workspace, when) = self
            .codes
            .lock()
            .unwrap()
            .remove(code)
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
        Ok(token)
    }

    /// The task ID that a session may use, or `*` for all of them.
    pub(crate) fn scope(&self, token: &str) -> Result<String> {
        let workspace = self
            .sessions
            .lock()
            .unwrap()
            .get(token)
            .context("Reconnect using design url TASK_ID")?
            .clone();
        self.touch_workspace(&workspace);
        Ok(workspace.scope)
    }

    /// A link that only `origin` may show in a frame. It opens the full
    /// workspace, or one tool of it.
    pub(crate) fn embed_url(&self, task: &str, origin: &str, tool: Option<&str>) -> Result<String> {
        let mut url = url::Url::parse(&self.pair_url(task))?;
        url.query_pairs_mut()
            .append_pair("embed", origin)
            .append_pair("frame", &id());
        if let Some(tool) = tool {
            url.query_pairs_mut().append_pair("tool", tool);
        }
        let mut embeds = self.embeds.lock().unwrap();
        embeds.retain(|_, (_, when)| when.elapsed() < Duration::from_secs(86400));
        embeds.insert(url.query().unwrap().into(), (origin.into(), Instant::now()));
        Ok(url.into())
    }

    pub(crate) fn embed_origin(&self, query: &str) -> Option<String> {
        self.embeds
            .lock()
            .unwrap()
            .get(query)
            .filter(|(_, when)| when.elapsed() < Duration::from_secs(86400))
            .map(|(origin, _)| origin.clone())
    }

    // Inspect live work, not durable draft/refresh flags left by a crash.
    fn job_reason(&self) -> Option<&'static str> {
        if self.previews.active() || self.editor_cleanup.try_write().is_err() {
            return Some("Preview build in progress");
        }
        if self.refreshes.active() {
            return Some("Source refresh in progress");
        }
        if crate::runs::busy() {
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
                    ensure!(!draining(&drain), UPDATING);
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
}
