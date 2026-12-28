//! Persistent native preview build workspaces and warm Node bundler workers.
//! Preserves installed `node_modules` and warm Vite/Storybook/Histoire workers
//! across revisions while strictly syncing every source file to the exact sealed
//! snapshot and writing each preview to its own immutable `jobs/<attempt>/site`.
use crate::limits;
use crate::logs::process::JobOutput;
use crate::packages::is_deps_file;
use crate::scope::Scope;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fmt, fs,
    io::{BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, PermissionsExt, symlink},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError, Sender},
    },
    thread,
    time::{Duration, Instant, SystemTime},
};

const MAX_SLOTS_PER_KEY: usize = 2;
const MAX_CACHED_WORKSPACES: usize = 16;
const EVICTED: &str = ".evicted-";
const SLOT_WAIT_BEFORE_SCALE: Duration = Duration::from_millis(500);

#[derive(Debug)]
pub struct BuildCanceled;

impl fmt::Display for BuildCanceled {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Adapter interrupted. Retry the preview.")
    }
}
impl std::error::Error for BuildCanceled {}

#[derive(Debug)]
struct WorkerClosed;

impl fmt::Display for WorkerClosed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Preview build worker closed")
    }
}
impl std::error::Error for WorkerClosed {}

#[derive(Clone, Debug, Default)]
struct SyncChanges {
    all: bool,
    changed: Vec<String>,
    deleted: Vec<String>,
    config_changed: bool,
}

impl SyncChanges {
    /// Add edits that an earlier failed or canceled build never applied.
    fn after(mut self, earlier: SyncChanges) -> Self {
        let later: HashSet<String> = self.changed.iter().chain(&self.deleted).cloned().collect();
        let missed = |files: Vec<String>| files.into_iter().filter(|f| !later.contains(f));
        self.changed.extend(missed(earlier.changed));
        self.deleted.extend(missed(earlier.deleted));
        self.all |= earlier.all;
        self.config_changed |= earlier.config_changed;
        self
    }
}

/// Cancellation for one attempt, from before it waits for a workspace until it
/// ends. The worker's group is present only while it builds this attempt.
#[derive(Default)]
struct Cancel(Mutex<(bool, Option<u32>)>);

impl Cancel {
    fn stop(&self) {
        let mut state = self.0.lock().unwrap();
        state.0 = true;
        if let Some(pid) = state.1 {
            unsafe {
                libc::killpg(pid as i32, libc::SIGKILL);
            }
        }
    }

    fn requested(&self) -> bool {
        self.0.lock().unwrap().0
    }

    fn check(&self) -> Result<()> {
        if self.requested() {
            bail!(BuildCanceled);
        }
        Ok(())
    }

    /// Link the worker, or report a cancellation that arrived first.
    fn running(&self, pid: u32) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        if state.0 {
            bail!(BuildCanceled);
        }
        state.1 = Some(pid);
        Ok(())
    }

    /// The worker may start another attempt next. Never signal it for this one.
    fn finished(&self) {
        self.0.lock().unwrap().1 = None;
    }
}

/// Keeps an attempt cancelable. Create it before the last check that the
/// attempt is still wanted, so no cancellation can fall between the two.
pub struct Ticket<'a> {
    pool: &'a BuildPool,
    attempt: String,
    cancel: Arc<Cancel>,
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        self.pool.inner.lock().unwrap().active.remove(&self.attempt);
    }
}

struct WorkerHandle {
    pid: u32,
    stdin: Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<String, Sender<Result<Value>>>>,
    log: Arc<Mutex<Option<JobOutput>>>,
    closed: AtomicBool,
}

impl WorkerHandle {
    fn spawn(slot_dir: &Path, src_dir: &Path, cache_root: &Path) -> Result<Arc<Self>> {
        fs::write(
            slot_dir.join("tsconfig.json"),
            br#"{"files":[],"include":[]}"#,
        )?;
        let mut cmd = Command::new("node");
        cmd.env_clear();
        for key in ["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        cmd.env("STORYBOOK_PROJECT_ROOT", src_dir)
            .env("DESIGN_PREVIEW_CACHE", cache_root)
            .arg("--experimental-strip-types")
            .arg(crate::runtime::worker("adapters/explorers/worker.ts"))
            .current_dir(slot_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);

        let mut child: Child = cmd.spawn().context("Starting preview build worker")?;
        let pid = child.id();
        let stdin = child.stdin.take().context("Missing build worker stdin")?;
        let stdout = child.stdout.take().context("Missing build worker stdout")?;
        let stderr = child.stderr.take().context("Missing build worker stderr")?;
        let log: Arc<Mutex<Option<JobOutput>>> = Arc::new(Mutex::new(None));
        let handle = Arc::new(Self {
            pid,
            stdin: Mutex::new(Some(stdin)),
            pending: Mutex::new(HashMap::new()),
            log: log.clone(),
            closed: AtomicBool::new(false),
        });

        // Forward stderr chunks to the currently executing attempt's private worker.log.
        thread::Builder::new()
            .name("build-worker-err".into())
            .spawn(move || {
                let mut reader = stderr;
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if let Some(out) = log.lock().unwrap().as_ref() {
                                out.write_bytes(&buf[..n]);
                            }
                        }
                    }
                }
            })
            .ok();

        let reader_handle = handle.clone();
        thread::Builder::new()
            .name("build-worker-out".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                                continue;
                            };
                            let Some(id) = msg["id"].as_str() else {
                                continue;
                            };
                            if let Some(tx) = reader_handle.pending.lock().unwrap().remove(id) {
                                let _ = tx.send(Ok(msg));
                            }
                        }
                    }
                }
                reader_handle.closed.store(true, Ordering::SeqCst);
                *reader_handle.stdin.lock().unwrap() = None;
                let mut pending = reader_handle.pending.lock().unwrap();
                for (_, tx) in pending.drain() {
                    let _ = tx.send(Err(anyhow::Error::new(WorkerClosed)));
                }
                drop(pending);
                let _ = child.wait();
            })
            .ok();

        Ok(handle)
    }

    fn write_line(&self, line: &str) -> Result<()> {
        let mut guard = self.stdin.lock().unwrap();
        let Some(stdin) = guard.as_mut() else {
            return Err(anyhow::Error::new(WorkerClosed));
        };
        if stdin.write_all(line.as_bytes()).is_err()
            || stdin.write_all(b"\n").is_err()
            || stdin.flush().is_err()
        {
            *guard = None;
            return Err(anyhow::Error::new(WorkerClosed));
        }
        Ok(())
    }

    fn kill(&self) {
        self.closed.store(true, Ordering::SeqCst);
        *self.stdin.lock().unwrap() = None;
        unsafe {
            libc::killpg(self.pid as i32, libc::SIGKILL);
        }
        let mut pending = self.pending.lock().unwrap();
        for (_, tx) in pending.drain() {
            let _ = tx.send(Err(anyhow::Error::new(WorkerClosed)));
        }
    }
}

struct Slot {
    dir: PathBuf,
    src: PathBuf,
    synced: HashSet<PathBuf>,
    /// Edits already in `src` that no successful build has used yet.
    unbuilt: SyncChanges,
    worker: Option<Arc<WorkerHandle>>,
    last_signature: Option<String>,
}

impl Slot {
    fn new(dir: PathBuf) -> Self {
        let src = dir.join("src");
        Self {
            dir,
            src,
            synced: HashSet::new(),
            unbuilt: SyncChanges::default(),
            worker: None,
            last_signature: None,
        }
    }

    fn reset_worker(&mut self) {
        if let Some(w) = self.worker.take() {
            w.kill();
        }
        self.last_signature = None;
    }
}

struct SlotEntry {
    busy: bool,
    slot: Arc<Mutex<Slot>>,
}

struct PoolInner {
    slots: HashMap<String, Vec<SlotEntry>>,
    active: HashMap<String, Arc<Cancel>>,
}

pub struct BuildPool {
    inner: Mutex<PoolInner>,
    ready: Condvar,
    shutting_down: AtomicBool,
}

impl Default for BuildPool {
    fn default() -> Self {
        Self {
            inner: Mutex::new(PoolInner {
                slots: HashMap::new(),
                active: HashMap::new(),
            }),
            ready: Condvar::new(),
            shutting_down: AtomicBool::new(false),
        }
    }
}

pub struct BuildRequest<'a> {
    pub home: &'a Path,
    pub checkout: &'a Path,
    pub task_id: &'a str,
    pub revision_id: &'a str,
    pub snapshot: &'a Path,
    pub scope: Option<&'a Scope>,
    pub folder: &'a Path,
    pub site: &'a Path,
    pub story: &'a str,
    pub options: &'a Value,
}

impl BuildPool {
    pub fn ticket(&self, attempt: &str) -> Ticket<'_> {
        let cancel = Arc::<Cancel>::default();
        self.inner
            .lock()
            .unwrap()
            .active
            .insert(attempt.to_owned(), cancel.clone());
        Ticket {
            pool: self,
            attempt: attempt.to_owned(),
            cancel,
        }
    }

    pub fn cancel(&self, attempt: &str) {
        // Holding `inner` means a build waiting for a workspace has either seen
        // the request or is already asleep and gets the notification.
        if let Some(cancel) = self.inner.lock().unwrap().active.get(attempt) {
            cancel.stop();
        }
        self.ready.notify_all();
    }

    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let all_slots: Vec<Arc<Mutex<Slot>>> = {
            let inner = self.inner.lock().unwrap();
            for cancel in inner.active.values() {
                cancel.stop();
            }
            inner
                .slots
                .values()
                .flat_map(|v| v.iter().map(|e| e.slot.clone()))
                .collect()
        };
        for slot in all_slots {
            if let Ok(mut guard) = slot.try_lock() {
                guard.reset_worker();
            }
        }
        self.ready.notify_all();
    }

    /// Stop the workers and forget their workspaces, so that the cache folder
    /// can go. No build may be running.
    pub fn clear(&self) {
        let slots = std::mem::take(&mut self.inner.lock().unwrap().slots);
        for entry in slots.into_values().flatten() {
            if let Ok(mut slot) = entry.slot.lock() {
                slot.reset_worker();
            }
        }
    }

    fn acquire_slot(
        &self,
        cache_root: &Path,
        key: &str,
        cancel: &Cancel,
    ) -> Result<(usize, Arc<Mutex<Slot>>)> {
        let workspaces_dir = cache_root.join("workspaces");
        let ws_dir = workspaces_dir.join(key);
        let mut waited_for_scale = false;
        let mut inner = self.inner.lock().unwrap();
        loop {
            ensure!(
                !self.shutting_down.load(Ordering::SeqCst),
                "Service is shutting down"
            );
            cancel.check()?;
            let list = inner.slots.entry(key.to_owned()).or_default();
            for (idx, entry) in list.iter_mut().enumerate() {
                if !entry.busy {
                    entry.busy = true;
                    let slot = entry.slot.clone();
                    drop(inner);
                    mark_used(&ws_dir);
                    return Ok((idx, slot));
                }
            }
            if list.is_empty() || (waited_for_scale && list.len() < MAX_SLOTS_PER_KEY) {
                let index = list.len();
                let dir = ws_dir.join(format!("slot-{index}"));
                let src_dir = dir.join("src");
                let slot = Arc::new(Mutex::new(Slot::new(dir)));
                list.push(SlotEntry {
                    busy: true,
                    slot: slot.clone(),
                });
                let evicted = inner.evict(&workspaces_dir);
                drop(inner);
                for path in evicted {
                    let _ = fs::remove_dir_all(path);
                }
                let mut builder = fs::DirBuilder::new();
                builder.recursive(true).mode(0o700);
                if let Err(err) = builder.create(&src_dir) {
                    let mut inner = self.inner.lock().unwrap();
                    if let Some(list) = inner.slots.get_mut(key)
                        && let Some(entry) = list.get_mut(index)
                    {
                        entry.busy = false;
                    }
                    self.ready.notify_all();
                    return Err(err.into());
                }
                mark_used(&ws_dir);
                return Ok((index, slot));
            }
            if list.len() < MAX_SLOTS_PER_KEY {
                let (guard, timeout) = self
                    .ready
                    .wait_timeout(inner, SLOT_WAIT_BEFORE_SCALE)
                    .unwrap();
                inner = guard;
                if timeout.timed_out() {
                    waited_for_scale = true;
                }
            } else {
                inner = self.ready.wait(inner).unwrap();
            }
        }
    }

    pub fn build(&self, req: &BuildRequest<'_>, ticket: &Ticket<'_>) -> Result<Value> {
        let started = Instant::now();
        let cache_root = req.home.join("cache");
        let ws_key = workspace_key(req.checkout, req.scope, req.options);
        let deps_fp = deps_fingerprint(req.snapshot, req.scope, req.options)?;
        let worker_sig = worker_signature(&deps_fp, req.story, req.options);
        // Files that the project generates are in no snapshot.
        let keep_generated = req.options["previewSettings"]["prepare"].is_object();

        let (slot_idx, slot_arc) = self.acquire_slot(&cache_root, &ws_key, &ticket.cancel)?;
        struct Release<'a> {
            pool: &'a BuildPool,
            key: String,
            index: usize,
        }
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                let mut inner = self.pool.inner.lock().unwrap();
                if let Some(list) = inner.slots.get_mut(&self.key)
                    && let Some(entry) = list.get_mut(self.index)
                {
                    entry.busy = false;
                }
                drop(inner);
                self.pool.ready.notify_all();
            }
        }
        let _release = Release {
            pool: self,
            key: ws_key,
            index: slot_idx,
        };

        // `_release` is declared before `slot`, so `slot` is always unlocked
        // before `Release::drop` acquires `self.inner`.
        let mut slot = slot_arc.lock().unwrap();
        let previous = std::mem::take(&mut slot.synced);
        let synced = req
            .snapshot
            .canonicalize()
            .map_err(Into::into)
            .and_then(|root| sync_tree(&root, &slot.src, req.scope, &previous, keep_generated));
        let changes = match synced {
            Ok((synced, changes)) => {
                slot.synced = synced;
                changes.after(std::mem::take(&mut slot.unbuilt))
            }
            Err(err) => {
                // Some files may already be replaced. Start clean next time.
                slot.reset_worker();
                return Err(err);
            }
        };
        slot.unbuilt = changes.clone();
        ticket.cancel.check()?;

        let deps_marker = slot.dir.join(".deps-ready");
        let is_static = req.options["staticPackage"] == true;
        let deps_ready = !is_static
            && fs::read_to_string(&deps_marker).ok().as_deref() == Some(deps_fp.as_str());
        let skip_install = is_static || deps_ready;

        if !skip_install {
            // An install replaces packages in place. Until it and the build
            // succeed, the workspace matches no known set of dependencies.
            remove_if_exists(&deps_marker)?;
        }

        let needs_restart = !skip_install
            || changes.all
            || changes.config_changed
            || slot.last_signature.as_deref() != Some(worker_sig.as_str())
            || slot
                .worker
                .as_ref()
                .is_none_or(|w| w.closed.load(Ordering::SeqCst));
        if needs_restart {
            slot.reset_worker();
        }
        let fresh_worker = slot.worker.is_none();
        if fresh_worker {
            // A new worker reads every file as it is now. Only edits made after
            // this build can leave something stale in it.
            slot.unbuilt = SyncChanges::default();
        }
        let changes_payload = json!({
            "all": fresh_worker,
            "changed": if fresh_worker { vec![] } else { changes.changed },
            "deleted": if fresh_worker { vec![] } else { changes.deleted },
        });

        let log_path = req.folder.join("worker.log");
        let job_output = JobOutput::open(&log_path)?;
        let mut last_err = None;
        let mut result_msg = None;

        for attempt_idx in 0..2 {
            if slot
                .worker
                .as_ref()
                .is_none_or(|w| w.closed.load(Ordering::SeqCst))
            {
                let handle = WorkerHandle::spawn(&slot.dir, &slot.src, &cache_root)?;
                slot.worker = Some(handle);
            }
            let worker = slot.worker.as_ref().unwrap().clone();
            if let Err(err) = ticket.cancel.running(worker.pid) {
                last_err = Some(err);
                break;
            }
            *worker.log.lock().unwrap() = Some(JobOutput::open(&log_path)?);
            let req_id = crate::model::id();
            let (tx, rx) = mpsc::channel();
            worker.pending.lock().unwrap().insert(req_id.clone(), tx);

            let payload = json!({
                "id": req_id,
                "source": slot.src.to_str().context("Non-UTF8 workspace path")?,
                "destination": req.site.to_str().context("Non-UTF8 preview path")?,
                "story": req.story,
                "options": req.options,
                "skipInstall": skip_install,
                "timings": crate::logs::enabled(),
                "changes": changes_payload,
            });
            let write_res = worker.write_line(&payload.to_string());
            let recv = match write_res {
                Ok(()) => match rx.recv_timeout(limits::build()) {
                    Ok(res) => res,
                    Err(RecvTimeoutError::Timeout) => {
                        worker.kill();
                        Err(anyhow::anyhow!("Preview build timed out"))
                    }
                    Err(RecvTimeoutError::Disconnected) => Err(anyhow::Error::new(WorkerClosed)),
                },
                Err(e) => {
                    worker.pending.lock().unwrap().remove(&req_id);
                    Err(e)
                }
            };
            ticket.cancel.finished();
            *worker.log.lock().unwrap() = None;

            match recv {
                Ok(msg) => {
                    result_msg = Some(msg);
                    break;
                }
                Err(e)
                    if e.is::<WorkerClosed>()
                        && !ticket.cancel.requested()
                        && !self.shutting_down.load(Ordering::SeqCst)
                        && attempt_idx == 0 =>
                {
                    // Transparently recover once from an idle worker exit race.
                    slot.reset_worker();
                    continue;
                }
                Err(e) => {
                    last_err = Some(e);
                    break;
                }
            }
        }
        drop(job_output);

        if ticket.cancel.requested() {
            slot.reset_worker();
            slot.synced.clear();
            record_preview_exit(started, req.task_id, req.revision_id, false, Some("signal"));
            bail!(BuildCanceled);
        }

        let Some(mut msg) = result_msg else {
            let err = last_err.unwrap_or_else(|| anyhow::anyhow!("Adapter failed"));
            slot.reset_worker();
            slot.synced.clear();
            record_preview_exit(started, req.task_id, req.revision_id, false, Some("exit"));
            return Err(err);
        };

        if msg["ok"] == true {
            let mut result = msg["result"].take();
            crate::logs::process::adapter_commands(
                &mut result,
                "native",
                Some((req.task_id, req.revision_id)),
            );
            record_preview_exit(started, req.task_id, req.revision_id, true, None);
            slot.last_signature = Some(worker_sig);
            slot.unbuilt = SyncChanges::default();
            if !is_static && !deps_ready {
                let _ = fs::write(&deps_marker, &deps_fp);
            }
            Ok(result)
        } else {
            crate::logs::process::adapter_commands(
                &mut msg,
                "native",
                Some((req.task_id, req.revision_id)),
            );
            record_preview_exit(started, req.task_id, req.revision_id, false, Some("exit"));
            if !deps_ready {
                // Failed cold build must never reuse partial install state.
                slot.reset_worker();
            }
            let detail = msg["error"].as_str().unwrap_or("Build error");
            bail!("Adapter failed ({detail}). See {}", log_path.display());
        }
    }
}

fn record_preview_exit(
    started: Instant,
    task_id: &str,
    revision_id: &str,
    ok: bool,
    reason: Option<&str>,
) {
    let mut fields = json!({
        "source": "core",
        "command": "node",
        "action": "preview",
        "execution": "native",
        "taskId": task_id,
        "revisionId": revision_id,
        "durationMs": crate::logs::millis(started),
        "outcome": if ok { "ok" } else { "error" },
        "exitCode": if ok { 0 } else { 1 },
    });
    if let Some(reason) = reason {
        fields["reason"] = json!(reason);
    }
    crate::logs::record("shell.exit", fields);
}

fn workspace_key(checkout: &Path, scope: Option<&Scope>, options: &Value) -> String {
    let mut sha = Sha256::new();
    sha.update(b"ws-v1\0");
    sha.update(checkout.as_os_str().as_encoded_bytes());
    sha.update(b"\0");
    if let Some(s) = scope {
        sha.update(serde_json::to_vec(s).unwrap_or_default());
    }
    sha.update(b"\0");
    for key in ["explorer", "package", "component", "exportName"] {
        sha.update(key.as_bytes());
        sha.update(b"=");
        sha.update(options[key].to_string().as_bytes());
        sha.update(b"\0");
    }
    format!("{:x}", sha.finalize())[..24].to_owned()
}

fn worker_signature(deps_fp: &str, story: &str, options: &Value) -> String {
    let mut sha = Sha256::new();
    sha.update(deps_fp.as_bytes());
    sha.update(b"\0");
    for key in [
        "explorer",
        "package",
        "component",
        "exportName",
        "screen",
        "useApp",
        "previewSettings",
    ] {
        sha.update(options[key].to_string().as_bytes());
        sha.update(b"\0");
    }
    if options["previewSettings"]["stories"] == "requested" {
        sha.update(story.as_bytes());
    }
    format!("{:x}", sha.finalize())
}

fn is_config_path(rel: &Path) -> bool {
    let Some(name) = rel.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if is_deps_file(name)
        || name.contains(".config.")
        || name.starts_with("tsconfig")
        || name == "jsconfig.json"
        || name.starts_with(".babelrc")
        || name.starts_with(".postcssrc")
        || name.starts_with("histoire-setup.")
        || name.starts_with("setup.")
    {
        return true;
    }
    rel.components()
        .any(|c| matches!(c, std::path::Component::Normal(s) if s == ".storybook"))
}

fn deps_fingerprint(snapshot: &Path, scope: Option<&Scope>, options: &Value) -> Result<String> {
    fn walk(root: &Path, rel: &Path, scope: Option<&Scope>, sha: &mut Sha256) -> Result<()> {
        let mut names = BTreeSet::new();
        for entry in fs::read_dir(root.join(rel))? {
            names.insert(entry?.file_name());
        }
        for name in names {
            let path = rel.join(&name);
            if scope.is_some_and(|s| !s.includes(&path)) {
                continue;
            }
            let full = root.join(&path);
            let meta = fs::symlink_metadata(&full)?;
            if meta.is_dir() {
                if name == "node_modules" || name == ".git" {
                    continue;
                }
                walk(root, &path, scope, sha)?;
            } else if meta.is_file()
                && let Some(s) = name.to_str()
                && is_deps_file(s)
            {
                sha.update(path.as_os_str().as_encoded_bytes());
                sha.update(b"\0");
                let bytes = fs::read(&full)?;
                sha.update((bytes.len() as u64).to_le_bytes());
                sha.update(&bytes);
            }
        }
        Ok(())
    }

    let mut sha = Sha256::new();
    sha.update(b"deps-v1\0");
    walk(snapshot, Path::new(""), scope, &mut sha)?;
    sha.update(b"\0filters=");
    sha.update(options["workspaceFilters"].to_string().as_bytes());
    sha.update(b"\0static=");
    sha.update(options["staticPackage"].to_string().as_bytes());
    sha.update(b"\0path=");
    sha.update(std::env::var("PATH").unwrap_or_default().as_bytes());
    Ok(format!("{:x}", sha.finalize()))
}

fn is_preserved_name(name: &str) -> bool {
    matches!(name, "node_modules" | ".vite" | ".histoire" | ".turbo")
}

fn sync_tree(
    src_root: &Path,
    dst_root: &Path,
    scope: Option<&Scope>,
    prev: &HashSet<PathBuf>,
    keep_generated: bool,
) -> Result<(HashSet<PathBuf>, SyncChanges)> {
    let mut new_synced = HashSet::with_capacity(prev.len().max(64));
    let mut changed = Vec::new();
    let mut deleted = Vec::new();
    let mut config_changed = false;
    let first_sync = prev.is_empty();

    #[allow(clippy::too_many_arguments)]
    fn visit(
        src_root: &Path,
        dst_root: &Path,
        rel: &Path,
        scope: Option<&Scope>,
        prev: &HashSet<PathBuf>,
        new_synced: &mut HashSet<PathBuf>,
        changed: &mut Vec<String>,
        deleted: &mut Vec<String>,
        config_changed: &mut bool,
        keep_generated: bool,
    ) -> Result<()> {
        let src_dir = src_root.join(rel);
        let dst_dir = dst_root.join(rel);
        fs::create_dir_all(&dst_dir)?;

        let mut src_names = BTreeSet::new();
        for entry in fs::read_dir(&src_dir)? {
            let entry = entry?;
            let path = rel.join(entry.file_name());
            if scope.is_some_and(|s| !s.includes(&path)) {
                continue;
            }
            crate::source::check_path(&path)?;
            src_names.insert(entry.file_name());
        }

        // Remove any files or dirs in dst_dir that are not in the projected snapshot
        // (preserving installed node_modules and bundler caches).
        for entry in fs::read_dir(&dst_dir)? {
            let entry = entry?;
            let fname = entry.file_name();
            if src_names.contains(&fname) {
                continue;
            }
            let rel_path = rel.join(&fname);
            if fname.to_str().is_some_and(is_preserved_name)
                || keep_generated
                    && !is_config_path(&rel_path)
                    && !prev.iter().any(|path| path.starts_with(&rel_path))
            {
                continue;
            }
            let target = dst_dir.join(&fname);
            if entry.file_type()?.is_dir() {
                collect_deleted(&target, &rel_path, prev, deleted, config_changed);
                fs::remove_dir_all(&target)?;
            } else {
                if prev.contains(&rel_path) {
                    if is_config_path(&rel_path) {
                        *config_changed = true;
                    }
                    if let Some(s) = rel_path.to_str() {
                        deleted.push(s.to_owned());
                    }
                }
                fs::remove_file(&target)?;
            }
        }

        for fname in src_names {
            let rel_path = rel.join(&fname);
            let src_path = src_root.join(&rel_path);
            let dst_path = dst_root.join(&rel_path);
            let src_meta = fs::symlink_metadata(&src_path)?;
            if src_meta.is_dir() {
                if let Ok(dm) = fs::symlink_metadata(&dst_path)
                    && !dm.is_dir()
                {
                    fs::remove_file(&dst_path)?;
                }
                visit(
                    src_root,
                    dst_root,
                    &rel_path,
                    scope,
                    prev,
                    new_synced,
                    changed,
                    deleted,
                    config_changed,
                    keep_generated,
                )?;
                continue;
            }

            if src_meta.is_symlink() {
                let link = fs::read_link(&src_path)?;
                ensure!(
                    link.is_relative() && src_path.canonicalize()?.starts_with(src_root),
                    "Link escapes the checkout: {}",
                    rel_path.display()
                );
                if fs::read_link(&dst_path).ok().as_ref() != Some(&link) {
                    remove_if_exists(&dst_path)?;
                    symlink(&link, &dst_path)?;
                    if is_config_path(&rel_path) {
                        *config_changed = true;
                    }
                    if let Some(s) = rel_path.to_str() {
                        changed.push(s.to_owned());
                    }
                }
                new_synced.insert(rel_path);
                continue;
            }

            ensure!(
                src_meta.is_file(),
                "Expected a regular file: {}",
                src_path.display()
            );
            let src_mode = src_meta.permissions().mode() & 0o777;
            // Compare content. Every attempt seals its own copy, so file
            // identity and times never prove that two snapshots match.
            let same = fs::symlink_metadata(&dst_path).is_ok_and(|dst| {
                dst.is_file()
                    && dst.len() == src_meta.len()
                    && (dst.permissions().mode() & 0o777) == src_mode
            }) && crate::source::same_bytes(&src_path, &dst_path)?;
            new_synced.insert(rel_path.clone());
            if same {
                continue;
            }
            remove_if_exists(&dst_path)?;
            crate::source::independent_copy(&src_path, &dst_path)?;
            if is_config_path(&rel_path) {
                *config_changed = true;
            }
            if let Some(s) = rel_path.to_str() {
                changed.push(s.to_owned());
            }
        }
        Ok(())
    }

    visit(
        src_root,
        dst_root,
        Path::new(""),
        scope,
        prev,
        &mut new_synced,
        &mut changed,
        &mut deleted,
        &mut config_changed,
        // Without an earlier sync, nothing tells sources from generated files.
        keep_generated && !first_sync,
    )?;

    Ok((
        new_synced,
        SyncChanges {
            all: first_sync,
            changed,
            deleted,
            config_changed,
        },
    ))
}

fn collect_deleted(
    dir: &Path,
    rel: &Path,
    prev: &HashSet<PathBuf>,
    deleted: &mut Vec<String>,
    config_changed: &mut bool,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = rel.join(entry.file_name());
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            collect_deleted(&entry.path(), &p, prev, deleted, config_changed);
        } else if prev.contains(&p) {
            if is_config_path(&p) {
                *config_changed = true;
            }
            if let Some(s) = p.to_str() {
                deleted.push(s.to_owned());
            }
        }
    }
}

fn remove_if_exists(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => fs::remove_dir_all(path)?,
        Ok(_) => fs::remove_file(path)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

/// Directory times survive a restart, so eviction can still order by last use.
fn mark_used(workspace: &Path) {
    let _ = fs::File::open(workspace).and_then(|dir| dir.set_modified(SystemTime::now()));
}

impl PoolInner {
    /// Detach the workspaces used longest ago and return them for deletion.
    /// Renaming under the pool lock means no build can start in one of them.
    fn evict(&mut self, workspaces: &Path) -> Vec<PathBuf> {
        let mut evicted = vec![];
        let mut idle = vec![];
        for entry in fs::read_dir(workspaces).into_iter().flatten().flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let Ok(meta) = entry.metadata() else { continue };
            if name.starts_with(EVICTED) {
                evicted.push(entry.path()); // Left by a stopped service.
            } else if meta.is_dir() {
                let busy = self
                    .slots
                    .get(&name)
                    .is_some_and(|list| list.iter().any(|entry| entry.busy));
                idle.push((busy, meta.modified().ok(), name));
            }
        }
        let extra = (idle.len() + 1).saturating_sub(MAX_CACHED_WORKSPACES);
        idle.retain(|(busy, ..)| !busy);
        idle.sort();
        for (_, _, name) in idle.into_iter().take(extra) {
            let target = workspaces.join(format!("{EVICTED}{}", crate::model::id()));
            if fs::rename(workspaces.join(&name), &target).is_err() {
                continue;
            }
            for entry in self.slots.remove(&name).unwrap_or_default() {
                entry.slot.lock().unwrap().reset_worker();
            }
            evicted.push(target);
        }
        evicted
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn sync_tree_tracks_edits_deletions_preserves_caches_and_ignores_generated_artifacts() {
        let tmp = tempfile::tempdir().unwrap();
        let src1 = tmp.path().join("snap1");
        let src2 = tmp.path().join("snap2");
        let dst = tmp.path().join("slot");
        fs::create_dir_all(src1.join("src")).unwrap();
        fs::create_dir_all(&dst).unwrap();

        fs::write(src1.join("package.json"), r#"{"name":"demo"}"#).unwrap();
        fs::write(src1.join("vite.config.ts"), "export default {}\n").unwrap();
        fs::write(src1.join("src/App.jsx"), "export default () => 'v1'\n").unwrap();
        fs::write(src1.join("src/Extra.jsx"), "export const x = 1\n").unwrap();

        let (synced1, changes1) = sync_tree(&src1, &dst, None, &HashSet::new(), false).unwrap();
        assert!(changes1.all);
        assert!(dst.join("src/App.jsx").is_file());

        // Simulate installer/bundler artifacts that must survive or never mark config_changed.
        fs::create_dir_all(dst.join("node_modules/pkg")).unwrap();
        fs::write(dst.join("node_modules/pkg/index.js"), "ok").unwrap();
        fs::create_dir_all(dst.join(".vite")).unwrap();
        fs::write(dst.join(".vite/cache"), "warm").unwrap();
        fs::write(dst.join("package-lock.json"), "{}").unwrap();

        // Snapshot 2 is an independent copy (new inodes) with identical config, one edited file, one deleted file.
        fs::create_dir_all(src2.join("src")).unwrap();
        fs::write(src2.join("package.json"), r#"{"name":"demo"}"#).unwrap();
        fs::write(src2.join("vite.config.ts"), "export default {}\n").unwrap();
        fs::write(src2.join("src/App.jsx"), "export default () => 'v2'\n").unwrap();

        let written = |path: &str| fs::metadata(dst.join(path)).unwrap().modified().unwrap();
        let config_written = written("vite.config.ts");
        let (synced2, changes2) = sync_tree(&src2, &dst, None, &synced1, false).unwrap();
        assert!(!changes2.all);
        assert!(
            !changes2.config_changed,
            "identical config with new inode and untracked package-lock.json must not mark config_changed"
        );
        assert_eq!(changes2.changed, vec!["src/App.jsx".to_owned()]);
        assert_eq!(changes2.deleted, vec!["src/Extra.jsx".to_owned()]);
        assert!(!dst.join("src/Extra.jsx").exists());
        assert!(!dst.join("package-lock.json").exists());
        assert!(dst.join("node_modules/pkg/index.js").is_file());
        assert!(dst.join(".vite/cache").is_file());
        assert_eq!(written("vite.config.ts"), config_written);
        assert_eq!(
            fs::read_to_string(dst.join("src/App.jsx")).unwrap(),
            "export default () => 'v2'\n"
        );

        // Editing vite.config.ts must trigger config_changed.
        let src3 = tmp.path().join("snap3");
        fs::create_dir_all(src3.join("src")).unwrap();
        fs::write(src3.join("package.json"), r#"{"name":"demo"}"#).unwrap();
        fs::write(
            src3.join("vite.config.ts"),
            "export default { base: '/x/' }\n",
        )
        .unwrap();
        fs::write(src3.join("src/App.jsx"), "export default () => 'v2'\n").unwrap();
        let (_, changes3) = sync_tree(&src3, &dst, None, &synced2, false).unwrap();
        assert!(changes3.config_changed);
        assert_eq!(changes3.changed, vec!["vite.config.ts".to_owned()]);
    }

    #[test]
    fn sync_tree_keeps_what_a_project_generated_but_no_removed_source() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, dst) = (tmp.path().join("snap"), tmp.path().join("slot"));
        fs::create_dir_all(src.join("kit/old")).unwrap();
        fs::write(src.join("kit/index.ts"), "export {}\n").unwrap();
        fs::write(src.join("kit/old/a.ts"), "export {}\n").unwrap();
        let (synced, _) = sync_tree(&src, &dst, None, &HashSet::new(), true).unwrap();
        for path in ["kit/dist/index.js", "kit/old/dist/a.js", "tsconfig.json"] {
            fs::create_dir_all(dst.join(path).parent().unwrap()).unwrap();
            fs::write(dst.join(path), "generated").unwrap();
        }
        fs::remove_dir_all(src.join("kit/old")).unwrap();

        let (synced, changes) = sync_tree(&src, &dst, None, &synced, true).unwrap();
        assert_eq!(changes.deleted, ["kit/old/a.ts"]);
        assert!(dst.join("kit/dist/index.js").is_file());
        assert!(!dst.join("kit/old").exists());
        assert!(!dst.join("tsconfig.json").exists());

        // Other projects, and a workspace from an earlier run, start clean.
        let (synced, _) = sync_tree(&src, &dst, None, &synced, false).unwrap();
        assert!(!dst.join("kit/dist").exists());
        assert!(!synced.is_empty());
        fs::create_dir_all(dst.join("kit/dist")).unwrap();
        sync_tree(&src, &dst, None, &HashSet::new(), true).unwrap();
        assert!(!dst.join("kit/dist").exists());
    }

    #[test]
    fn sync_tree_rejects_escaping_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("secret.txt");
        fs::write(&outside, "secret").unwrap();
        let src = tmp.path().join("snap");
        let dst = tmp.path().join("slot");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        symlink("../secret.txt", src.join("escape.txt")).unwrap();
        let err = sync_tree(&src, &dst, None, &HashSet::new(), false).unwrap_err();
        assert!(err.to_string().contains("Link escapes the checkout"));
    }
    #[test]
    fn sync_tree_compares_content_even_when_a_snapshot_reuses_the_same_files() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, dst) = (tmp.path().join("snap"), tmp.path().join("slot"));
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("App.jsx"), "export default 'v1'\n").unwrap();
        let (synced, _) = sync_tree(&src, &dst, None, &HashSet::new(), false).unwrap();

        // Same inode, size and mode. Only the content differs.
        fs::write(src.join("App.jsx"), "export default 'v2'\n").unwrap();
        let (_, changes) = sync_tree(&src, &dst, None, &synced, false).unwrap();
        assert_eq!(changes.changed, ["App.jsx"]);
        assert_eq!(
            fs::read_to_string(dst.join("App.jsx")).unwrap(),
            "export default 'v2'\n"
        );
    }

    #[test]
    fn edits_from_a_failed_build_reach_the_next_one_unless_replaced() {
        let list = |files: &[&str]| files.iter().map(|f| f.to_string()).collect::<Vec<_>>();
        let failed = SyncChanges {
            changed: list(&["a", "b", "c"]),
            deleted: list(&["d", "e"]),
            config_changed: true,
            all: false,
        };
        let next = SyncChanges {
            changed: list(&["b", "d"]),
            deleted: list(&["c"]),
            ..SyncChanges::default()
        }
        .after(failed);
        assert_eq!(next.changed, ["b", "d", "a"]);
        assert_eq!(next.deleted, ["c", "e"]);
        assert!(next.config_changed && !next.all);
    }

    #[test]
    fn canceling_reaches_a_build_that_waits_for_a_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let pool = BuildPool::default();
        let busy = pool.ticket("busy");
        for _ in 0..MAX_SLOTS_PER_KEY {
            pool.acquire_slot(tmp.path(), "key", &busy.cancel).unwrap();
        }
        let waiting = pool.ticket("waiting");
        thread::scope(|scope| {
            let result = scope.spawn(|| {
                pool.acquire_slot(tmp.path(), "key", &waiting.cancel)
                    .map(|_| ())
            });
            thread::sleep(Duration::from_millis(50));
            pool.cancel("waiting");
            let err = result.join().unwrap().unwrap_err();
            assert!(err.is::<BuildCanceled>());
        });
        assert!(!busy.cancel.requested());

        // A request that arrives before the worker starts is never lost.
        pool.cancel("busy");
        assert!(busy.cancel.running(0).unwrap_err().is::<BuildCanceled>());
        drop(busy);
        drop(waiting);
        assert!(pool.inner.lock().unwrap().active.is_empty());
    }

    #[test]
    fn eviction_keeps_running_workspaces_and_removes_the_least_recently_used() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("workspaces");
        let pool = BuildPool::default();
        let ticket = pool.ticket("attempt");
        let acquire = |key: &str| pool.acquire_slot(tmp.path(), key, &ticket.cancel).unwrap();
        for index in 0..MAX_CACHED_WORKSPACES {
            let key = format!("ws-{index:02}");
            acquire(&key);
            let used = SystemTime::UNIX_EPOCH + Duration::from_secs(index as u64);
            fs::File::open(root.join(&key))
                .unwrap()
                .set_modified(used)
                .unwrap();
            // Everything but the oldest workspace is idle.
            pool.inner.lock().unwrap().slots.get_mut(&key).unwrap()[0].busy = index == 0;
        }
        fs::create_dir(root.join(format!("{EVICTED}left"))).unwrap();
        acquire("ws-01"); // Reusing a workspace makes it the most recent.
        acquire("new");
        let mut names: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        let mut expected = vec!["new".to_owned()];
        expected.extend(
            (0..MAX_CACHED_WORKSPACES)
                .filter(|i| *i != 2)
                .map(|i| format!("ws-{i:02}")),
        );
        assert_eq!(names, expected);
        assert!(!pool.inner.lock().unwrap().slots.contains_key("ws-02"));
    }
}
