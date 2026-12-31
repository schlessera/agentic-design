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
    ffi::OsStr,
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
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self, RecvTimeoutError, Sender},
    },
    thread,
    time::{Duration, Instant, SystemTime},
};

const MAX_SLOTS_PER_KEY: usize = 4;
const MAX_CACHED_WORKSPACES: usize = 16;
const MAX_CACHED_DEPS: usize = 16;
const EVICTED: &str = ".evicted-";
const SLOT_WAIT_BEFORE_SCALE: Duration = Duration::from_millis(2);
const FAST_HOT_BUILD_MS: u64 = 280;
const HOT_SLOT_WAIT_BUDGET: Duration = Duration::from_millis(750);
const STALE_TEMP_AGE: Duration = Duration::from_secs(600);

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
        let compile_cache_dir = cache_root.join("node-compile-cache");
        let _ = fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&compile_cache_dir);
        let compile_cache_dir =
            std::path::absolute(&compile_cache_dir).unwrap_or(compile_cache_dir);
        let mut cmd = Command::new("node");
        cmd.env_clear();
        for key in ["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        cmd.env("STORYBOOK_PROJECT_ROOT", src_dir)
            .env("DESIGN_PREVIEW_CACHE", cache_root)
            .env("NODE_COMPILE_CACHE", &compile_cache_dir)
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

    fn preload_sync(
        &self,
        src_dir: &Path,
        options: &Value,
        timeout: Duration,
        aborted: impl Fn() -> bool,
    ) -> Result<bool> {
        let req_id = crate::model::id();
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(req_id.clone(), tx);
        let payload = json!({
            "id": req_id,
            "op": "preload",
            "source": src_dir.to_str().context("Non-UTF8 workspace path")?,
            "options": options,
        });
        if let Err(err) = self.write_line(&payload.to_string()) {
            self.pending.lock().unwrap().remove(&req_id);
            return Err(err);
        }
        let deadline = Instant::now() + timeout;
        loop {
            if aborted() {
                self.pending.lock().unwrap().remove(&req_id);
                bail!("Preload aborted");
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                self.pending.lock().unwrap().remove(&req_id);
                bail!("Preload timed out");
            }
            match rx.recv_timeout(remaining.min(Duration::from_millis(50))) {
                Ok(res) => {
                    let msg = res?;
                    return Ok(msg["result"]["warm"] == true);
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(anyhow::Error::new(WorkerClosed));
                }
            }
        }
    }

    #[cfg(test)]
    fn ping_sync(&self, timeout: Duration) -> Result<bool> {
        let req_id = crate::model::id();
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(req_id.clone(), tx);
        let payload = json!({
            "id": req_id,
            "op": "ping",
        });
        if let Err(err) = self.write_line(&payload.to_string()) {
            self.pending.lock().unwrap().remove(&req_id);
            return Err(err);
        }
        match rx.recv_timeout(timeout) {
            Ok(res) => {
                let msg = res?;
                Ok(msg["ok"] == true && msg["result"]["pong"] == true)
            }
            Err(RecvTimeoutError::Timeout) => {
                self.pending.lock().unwrap().remove(&req_id);
                bail!("Ping timed out");
            }
            Err(RecvTimeoutError::Disconnected) => Err(anyhow::Error::new(WorkerClosed)),
        }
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
    /// True only for a freshly pre-spawned worker that has never executed a
    /// `build` or `preload` (so it has never imported project files or `node_modules`).
    worker_clean: bool,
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
            worker_clean: false,
            last_signature: None,
        }
    }

    fn reset_worker(&mut self) {
        if let Some(w) = self.worker.take() {
            w.kill();
        }
        self.worker_clean = false;
        self.last_signature = None;
    }
}

struct SlotEntry {
    busy: bool,
    hot: bool,
    warming: bool,
    last_build_ms: Option<u64>,
    slot: Arc<Mutex<Slot>>,
}

struct PoolInner {
    slots: HashMap<String, Vec<SlotEntry>>,
    active: HashMap<String, Arc<Cancel>>,
    installing_deps: HashSet<String>,
    snapshots: Vec<thread::JoinHandle<()>>,
    warmups: Vec<thread::JoinHandle<()>>,
}

pub struct BuildPool {
    inner: Mutex<PoolInner>,
    ready: Condvar,
    shutting_down: AtomicBool,
    snapshotting: Arc<(Mutex<HashSet<String>>, Condvar)>,
    generation: AtomicUsize,
}

impl Default for BuildPool {
    fn default() -> Self {
        Self {
            inner: Mutex::new(PoolInner {
                slots: HashMap::new(),
                active: HashMap::new(),
                installing_deps: HashSet::new(),
                snapshots: Vec::new(),
                warmups: Vec::new(),
            }),
            ready: Condvar::new(),
            shutting_down: AtomicBool::new(false),
            snapshotting: Arc::new((Mutex::new(HashSet::new()), Condvar::new())),
            generation: AtomicUsize::new(0),
        }
    }
}

struct DepsInstallGuard<'a> {
    pool: &'a BuildPool,
    deps_fp: String,
}

impl Drop for DepsInstallGuard<'_> {
    fn drop(&mut self) {
        self.pool
            .inner
            .lock()
            .unwrap()
            .installing_deps
            .remove(&self.deps_fp);
        self.pool.ready.notify_all();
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
        self.snapshotting.1.notify_all();
    }

    fn wait_snapshots(&self) {
        let handles = std::mem::take(&mut self.inner.lock().unwrap().snapshots);
        for handle in handles {
            let _ = handle.join();
        }
    }

    fn wait_deps_snapshot(
        &self,
        deps_fp: &str,
        cancel: Option<&Cancel>,
        expected_gen: Option<usize>,
    ) -> Result<()> {
        let (lock, cvar) = &*self.snapshotting;
        let mut guard = lock.lock().unwrap();
        while guard.contains(deps_fp) {
            ensure!(
                !self.shutting_down.load(Ordering::SeqCst),
                "Service is shutting down"
            );
            if let Some(expected) = expected_gen
                && self.generation.load(Ordering::SeqCst) != expected
            {
                bail!("BuildPool cleared");
            }
            if let Some(c) = cancel {
                c.check()?;
            }
            let (next, _) = cvar.wait_timeout(guard, Duration::from_millis(50)).unwrap();
            guard = next;
        }
        Ok(())
    }

    pub fn spawn_warmup(&self, job: impl FnOnce() + Send + 'static) {
        if self.shutting_down.load(Ordering::Relaxed) {
            return;
        }
        if let Ok(handle) = thread::Builder::new().name("slot-warmup".into()).spawn(job) {
            let mut inner = self.inner.lock().unwrap();
            if self.shutting_down.load(Ordering::SeqCst) {
                drop(inner);
                let _ = handle.join();
                return;
            }
            inner.warmups.retain(|h| !h.is_finished());
            inner.warmups.push(handle);
        }
    }

    /// Pre-create, pre-sync, and pre-spawn `slot-0` on `task.bind` (`baseline: false`).
    /// Restores cached dependencies and preloads the bundler if available; otherwise
    /// keeps a clean pre-spawned worker ready (after a lightweight `ping`) without
    /// ever invoking a package installer.
    pub fn warmup_cold_slot(
        &self,
        home: &Path,
        checkout: &Path,
        snapshot: &Path,
        scope: Option<&Scope>,
        story: &str,
        options: &Value,
    ) {
        if options["staticPackage"] == true || self.shutting_down.load(Ordering::Relaxed) {
            return;
        }
        let pool_gen = self.generation.load(Ordering::SeqCst);
        let aborted = || {
            self.shutting_down.load(Ordering::SeqCst)
                || self.generation.load(Ordering::SeqCst) != pool_gen
        };
        let cache_root = home.join("cache");
        let workspaces_dir = cache_root.join("workspaces");
        let ws_key = workspace_key(checkout, scope, options);
        let ws_dir = workspaces_dir.join(&ws_key);
        let Ok(deps_fp) = deps_fingerprint(snapshot, scope, options) else {
            return;
        };
        let worker_sig = worker_signature(&deps_fp, story, options);
        let keep_generated = options["previewSettings"]["prepare"].is_object();
        let Ok(snap_root) = snapshot.canonicalize() else {
            return;
        };

        if !has_cached_deps(&cache_root, &deps_fp)
            && self
                .wait_deps_snapshot(&deps_fp, None, Some(pool_gen))
                .is_err()
        {
            return;
        }
        if aborted() {
            return;
        }

        let (slot_arc, evicted) = {
            let mut inner = self.inner.lock().unwrap();
            if aborted() {
                return;
            }
            if inner
                .slots
                .get(&ws_key)
                .is_some_and(|list| !list.is_empty())
            {
                return;
            }
            let dir = ws_dir.join("slot-0");
            let slot = Arc::new(Mutex::new(Slot::new(dir)));
            inner
                .slots
                .entry(ws_key.clone())
                .or_default()
                .push(SlotEntry {
                    busy: true,
                    hot: false,
                    warming: true,
                    last_build_ms: None,
                    slot: slot.clone(),
                });
            let evicted = inner.evict(&workspaces_dir);
            (slot, evicted)
        };
        for path in evicted {
            let _ = fs::remove_dir_all(path);
        }

        struct Release<'a> {
            pool: &'a BuildPool,
            key: &'a str,
            hot_update: Option<(bool, Option<u64>)>,
        }
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                let mut inner = self.pool.inner.lock().unwrap();
                if let Some(list) = inner.slots.get_mut(self.key)
                    && let Some(entry) = list.first_mut()
                {
                    if let Some((hot, ms)) = self.hot_update {
                        entry.hot = hot;
                        entry.last_build_ms = ms;
                    }
                    entry.warming = false;
                    entry.busy = false;
                }
                drop(inner);
                self.pool.ready.notify_all();
            }
        }
        let mut release = Release {
            pool: self,
            key: &ws_key,
            hot_update: Some((false, None)),
        };

        if aborted() {
            return;
        }
        let mut slot = slot_arc.lock().unwrap();
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        if builder.create(&slot.src).is_err() {
            return;
        }
        mark_used(&ws_dir);

        let previous = std::mem::take(&mut slot.synced);
        let Ok((synced, _)) = sync_tree(&snap_root, &slot.src, scope, &previous, keep_generated)
        else {
            slot.reset_worker();
            return;
        };
        slot.synced = synced;
        slot.unbuilt = SyncChanges::default();
        if aborted() {
            return;
        }

        let deps_marker = slot.dir.join(".deps-ready");
        let symlink_marker = slot.dir.join(".deps-symlinked");
        let mut deps_ready = slot_deps_ready(&cache_root, &slot.dir, &slot.src, &deps_fp);
        if !deps_ready
            && let Some(kind) = restore_deps_from_cache_or_peer(
                &cache_root,
                &ws_dir,
                &slot.dir,
                &slot.src,
                &deps_fp,
            )
        {
            let marker_ok = match kind {
                DepsRestore::FromCache => {
                    fs::write(&symlink_marker, &deps_fp).is_ok()
                        && fs::write(&deps_marker, &deps_fp).is_ok()
                }
                DepsRestore::FromPeer => {
                    remove_if_exists(&symlink_marker).is_ok()
                        && fs::write(&deps_marker, &deps_fp).is_ok()
                }
            };
            deps_ready = marker_ok;
        }
        if aborted() {
            return;
        }

        slot.reset_worker();
        let Ok(worker) = WorkerHandle::spawn(&slot.dir, &slot.src, &cache_root) else {
            return;
        };
        if deps_ready {
            let Ok(warm) =
                worker.preload_sync(&slot.src, options, Duration::from_secs(30), aborted)
            else {
                worker.kill();
                return;
            };
            if aborted() {
                worker.kill();
                return;
            }
            slot.worker = Some(worker);
            slot.worker_clean = false;
            slot.last_signature = Some(worker_sig);
            slot.unbuilt = SyncChanges::default();
            release.hot_update = Some((warm, warm.then_some(30)));
        } else {
            if worker
                .write_line(&json!({"id": crate::model::id(), "op": "ping"}).to_string())
                .is_err()
                || aborted()
            {
                worker.kill();
                return;
            }
            slot.worker = Some(worker);
            slot.worker_clean = true;
            slot.last_signature = Some(worker_sig);
            slot.unbuilt = SyncChanges::default();
            release.hot_update = Some((false, None));
        }
        if aborted() {
            slot.reset_worker();
            release.hot_update = Some((false, None));
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn warmup_slots(
        &self,
        home: &Path,
        checkout: &Path,
        snapshot: &Path,
        scope: Option<&Scope>,
        story: &str,
        options: &Value,
        count: usize,
    ) {
        if options["staticPackage"] == true || self.shutting_down.load(Ordering::Relaxed) {
            return;
        }
        let pool_gen = self.generation.load(Ordering::SeqCst);
        let aborted = || {
            self.shutting_down.load(Ordering::SeqCst)
                || self.generation.load(Ordering::SeqCst) != pool_gen
        };
        let target = count.clamp(1, MAX_SLOTS_PER_KEY);
        let cache_root = home.join("cache");
        let workspaces_dir = cache_root.join("workspaces");
        let ws_key = workspace_key(checkout, scope, options);
        let ws_dir = workspaces_dir.join(&ws_key);
        let Ok(deps_fp) = deps_fingerprint(snapshot, scope, options) else {
            return;
        };
        let worker_sig = worker_signature(&deps_fp, story, options);
        let keep_generated = options["previewSettings"]["prepare"].is_object();
        let Ok(snap_root) = snapshot.canonicalize() else {
            return;
        };

        if !has_cached_deps(&cache_root, &deps_fp)
            && self
                .wait_deps_snapshot(&deps_fp, None, Some(pool_gen))
                .is_err()
        {
            return;
        }
        if aborted() {
            return;
        }
        let has_deps_source = has_cached_deps(&cache_root, &deps_fp)
            || find_peer_deps_slot(&cache_root, &ws_dir, Path::new(""), &deps_fp).is_some();
        if !has_deps_source {
            return;
        }

        let (to_warm, evicted) = {
            let mut inner = self.inner.lock().unwrap();
            if aborted() {
                return;
            }
            let list = inner.slots.entry(ws_key.clone()).or_default();
            let mut targets = Vec::new();
            let mut created_any = false;
            for (index, entry) in list.iter_mut().enumerate().take(target) {
                if !entry.busy
                    && let Ok(slot) = entry.slot.try_lock()
                    && slot
                        .worker
                        .as_ref()
                        .is_none_or(|w| w.closed.load(Ordering::SeqCst))
                {
                    drop(slot);
                    entry.busy = true;
                    targets.push((index, entry.slot.clone()));
                }
            }
            while list.len() < target {
                let index = list.len();
                let dir = ws_dir.join(format!("slot-{index}"));
                let slot = Arc::new(Mutex::new(Slot::new(dir)));
                list.push(SlotEntry {
                    busy: true,
                    hot: false,
                    warming: false,
                    last_build_ms: None,
                    slot: slot.clone(),
                });
                targets.push((index, slot));
                created_any = true;
            }
            let evicted = if created_any {
                inner.evict(&workspaces_dir)
            } else {
                Vec::new()
            };
            (targets, evicted)
        };
        for path in evicted {
            let _ = fs::remove_dir_all(path);
        }
        if to_warm.is_empty() {
            return;
        }

        let warm_one = |index: usize, slot_arc: Arc<Mutex<Slot>>| {
            struct Release<'a> {
                pool: &'a BuildPool,
                key: &'a str,
                index: usize,
                hot_update: Option<(bool, Option<u64>)>,
            }
            impl Drop for Release<'_> {
                fn drop(&mut self) {
                    let mut inner = self.pool.inner.lock().unwrap();
                    if let Some(list) = inner.slots.get_mut(self.key)
                        && let Some(entry) = list.get_mut(self.index)
                    {
                        if let Some((hot, ms)) = self.hot_update {
                            entry.hot = hot;
                            entry.last_build_ms = ms;
                        }
                        entry.busy = false;
                    }
                    drop(inner);
                    self.pool.ready.notify_all();
                }
            }
            let mut release = Release {
                pool: self,
                key: &ws_key,
                index,
                hot_update: Some((false, None)),
            };
            if aborted() {
                return;
            }
            let mut slot = slot_arc.lock().unwrap();
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            if builder.create(&slot.src).is_err() {
                return;
            }
            mark_used(&ws_dir);

            let previous = std::mem::take(&mut slot.synced);
            let Ok((synced, _)) =
                sync_tree(&snap_root, &slot.src, scope, &previous, keep_generated)
            else {
                slot.reset_worker();
                return;
            };
            slot.synced = synced;
            slot.unbuilt = SyncChanges::default();
            if aborted() {
                return;
            }

            let deps_marker = slot.dir.join(".deps-ready");
            let symlink_marker = slot.dir.join(".deps-symlinked");
            let mut deps_ready = slot_deps_ready(&cache_root, &slot.dir, &slot.src, &deps_fp);
            if !deps_ready
                && let Some(kind) = restore_deps_from_cache_or_peer(
                    &cache_root,
                    &ws_dir,
                    &slot.dir,
                    &slot.src,
                    &deps_fp,
                )
            {
                let marker_ok = match kind {
                    DepsRestore::FromCache => {
                        fs::write(&symlink_marker, &deps_fp).is_ok()
                            && fs::write(&deps_marker, &deps_fp).is_ok()
                    }
                    DepsRestore::FromPeer => {
                        remove_if_exists(&symlink_marker).is_ok()
                            && fs::write(&deps_marker, &deps_fp).is_ok()
                    }
                };
                deps_ready = marker_ok;
            }
            if !deps_ready || aborted() {
                return;
            }

            slot.reset_worker();
            let Ok(worker) = WorkerHandle::spawn(&slot.dir, &slot.src, &cache_root) else {
                return;
            };
            let Ok(warm) =
                worker.preload_sync(&slot.src, options, Duration::from_secs(30), aborted)
            else {
                worker.kill();
                return;
            };
            if aborted() {
                worker.kill();
                return;
            }
            slot.worker = Some(worker);
            slot.worker_clean = false;
            slot.last_signature = Some(worker_sig.clone());
            slot.unbuilt = SyncChanges::default();
            release.hot_update = Some((warm, warm.then_some(30)));
            if aborted() {
                slot.reset_worker();
                release.hot_update = Some((false, None));
            }
        };

        if to_warm.len() == 1 {
            let (index, slot_arc) = to_warm.into_iter().next().unwrap();
            warm_one(index, slot_arc);
        } else {
            thread::scope(|s| {
                let warm_one = &warm_one;
                for (index, slot_arc) in to_warm {
                    s.spawn(move || warm_one(index, slot_arc));
                }
            });
        }
    }

    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.snapshotting.1.notify_all();
        let (all_slots, snapshots, warmups) = {
            let mut inner = self.inner.lock().unwrap();
            for cancel in inner.active.values() {
                cancel.stop();
            }
            let slots: Vec<Arc<Mutex<Slot>>> = inner
                .slots
                .values()
                .flat_map(|v| v.iter().map(|e| e.slot.clone()))
                .collect();
            let snapshots = std::mem::take(&mut inner.snapshots);
            let warmups = std::mem::take(&mut inner.warmups);
            (slots, snapshots, warmups)
        };
        for slot in all_slots {
            if let Ok(mut guard) = slot.try_lock() {
                guard.reset_worker();
            }
        }
        self.ready.notify_all();
        for handle in warmups {
            let _ = handle.join();
        }
        for handle in snapshots {
            let _ = handle.join();
        }
        let residual_slots: Vec<Arc<Mutex<Slot>>> = self
            .inner
            .lock()
            .unwrap()
            .slots
            .values()
            .flat_map(|v| v.iter().map(|e| e.slot.clone()))
            .collect();
        for slot in residual_slots {
            if let Ok(mut guard) = slot.try_lock() {
                guard.reset_worker();
            }
        }
    }

    /// Stop the workers and forget their workspaces, so that the cache folder
    /// can go. No build may be running.
    pub fn clear(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.snapshotting.1.notify_all();
        let warmups = std::mem::take(&mut self.inner.lock().unwrap().warmups);
        for handle in warmups {
            let _ = handle.join();
        }
        let (slots, snapshots, extra_warmups) = {
            let mut inner = self.inner.lock().unwrap();
            inner.installing_deps.clear();
            (
                std::mem::take(&mut inner.slots),
                std::mem::take(&mut inner.snapshots),
                std::mem::take(&mut inner.warmups),
            )
        };
        for handle in extra_warmups {
            let _ = handle.join();
        }
        for entry in slots.into_values().flatten() {
            if let Ok(mut slot) = entry.slot.lock() {
                slot.reset_worker();
            }
        }
        for handle in snapshots {
            let _ = handle.join();
        }
    }

    fn claim_deps_install(
        &self,
        cache_root: &Path,
        ws_dir: &Path,
        slot_dir: &Path,
        deps_fp: &str,
        cancel: &Cancel,
    ) -> Result<Option<DepsInstallGuard<'_>>> {
        let mut inner = self.inner.lock().unwrap();
        loop {
            ensure!(
                !self.shutting_down.load(Ordering::SeqCst),
                "Service is shutting down"
            );
            cancel.check()?;
            if has_cached_deps(cache_root, deps_fp)
                || find_peer_deps_slot(cache_root, ws_dir, slot_dir, deps_fp).is_some()
            {
                return Ok(None);
            }
            if inner.installing_deps.insert(deps_fp.to_owned()) {
                return Ok(Some(DepsInstallGuard {
                    pool: self,
                    deps_fp: deps_fp.to_owned(),
                }));
            }
            inner = self.ready.wait(inner).unwrap();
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
        let wait_started = Instant::now();
        let mut waited_for_scale = false;
        let mut inner = self.inner.lock().unwrap();
        loop {
            ensure!(
                !self.shutting_down.load(Ordering::SeqCst),
                "Service is shutting down"
            );
            cancel.check()?;
            let list = inner.slots.entry(key.to_owned()).or_default();
            // Priority 1: grab an idle hot slot immediately, preferring the fastest one.
            if let Some((idx, _)) = list
                .iter()
                .enumerate()
                .filter(|(_, e)| !e.busy && e.hot)
                .min_by_key(|(_, e)| e.last_build_ms.unwrap_or(u64::MAX))
            {
                list[idx].busy = true;
                let slot = list[idx].slot.clone();
                drop(inner);
                mark_used(&ws_dir);
                return Ok((idx, slot));
            }
            // Priority 2: if a fast hot slot (e.g. warm 35ms Storybook / 100ms Histoire)
            // is busy, or the sole slot is finishing its cold-task warmup, briefly wait
            // for it rather than cold-booting a 1s+ peer worker.
            let fast_hot_busy = list.iter().any(|e| {
                e.busy && e.hot && e.last_build_ms.is_some_and(|ms| ms <= FAST_HOT_BUILD_MS)
            });
            let sole_slot_warming = list.len() == 1 && list[0].busy && list[0].warming;
            if fast_hot_busy || sole_slot_warming {
                let remaining = HOT_SLOT_WAIT_BUDGET.saturating_sub(wait_started.elapsed());
                if !remaining.is_zero() {
                    let (guard, _) = self.ready.wait_timeout(inner, remaining).unwrap();
                    inner = guard;
                    continue;
                }
            }
            // Priority 3: grab any idle slot.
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
                    hot: false,
                    warming: false,
                    last_build_ms: None,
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
            hot_update: Option<(bool, Option<u64>)>,
        }
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                let mut inner = self.pool.inner.lock().unwrap();
                if let Some(list) = inner.slots.get_mut(&self.key)
                    && let Some(entry) = list.get_mut(self.index)
                {
                    if let Some((hot, ms)) = self.hot_update {
                        entry.hot = hot;
                        entry.last_build_ms = ms;
                    }
                    entry.busy = false;
                }
                drop(inner);
                self.pool.ready.notify_all();
            }
        }
        let mut release = Release {
            pool: self,
            key: ws_key,
            index: slot_idx,
            hot_update: None,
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
        let symlink_marker = slot.dir.join(".deps-symlinked");
        let is_static = req.options["staticPackage"] == true;
        let mut deps_ready =
            !is_static && slot_deps_ready(&cache_root, &slot.dir, &slot.src, &deps_fp);
        let mut deps_guard: Option<DepsInstallGuard<'_>> = None;

        let write_deps_markers = |kind: DepsRestore| -> Result<()> {
            match kind {
                DepsRestore::FromCache => {
                    fs::write(&symlink_marker, &deps_fp)?;
                }
                DepsRestore::FromPeer => {
                    remove_if_exists(&symlink_marker)?;
                }
            }
            fs::write(&deps_marker, &deps_fp)?;
            Ok(())
        };

        if !is_static && !deps_ready {
            let ws_dir = slot.dir.parent().unwrap_or(&slot.dir);
            if !has_cached_deps(&cache_root, &deps_fp) {
                self.wait_deps_snapshot(&deps_fp, Some(&ticket.cancel), None)?;
            }
            if let Some(kind) =
                restore_deps_from_cache_or_peer(&cache_root, ws_dir, &slot.dir, &slot.src, &deps_fp)
            {
                write_deps_markers(kind)?;
                deps_ready = true;
            } else {
                match self.claim_deps_install(
                    &cache_root,
                    ws_dir,
                    &slot.dir,
                    &deps_fp,
                    &ticket.cancel,
                )? {
                    Some(guard) => {
                        deps_guard = Some(guard);
                    }
                    None => {
                        if !has_cached_deps(&cache_root, &deps_fp) {
                            self.wait_deps_snapshot(&deps_fp, Some(&ticket.cancel), None)?;
                        }
                        if let Some(kind) = restore_deps_from_cache_or_peer(
                            &cache_root,
                            ws_dir,
                            &slot.dir,
                            &slot.src,
                            &deps_fp,
                        ) {
                            write_deps_markers(kind)?;
                            deps_ready = true;
                        } else {
                            let mut inner = self.inner.lock().unwrap();
                            ensure!(
                                !self.shutting_down.load(Ordering::SeqCst),
                                "Service is shutting down"
                            );
                            ticket.cancel.check()?;
                            if inner.installing_deps.insert(deps_fp.clone()) {
                                deps_guard = Some(DepsInstallGuard {
                                    pool: self,
                                    deps_fp: deps_fp.clone(),
                                });
                            }
                        }
                    }
                }
            }
        }

        let skip_install = is_static || deps_ready;

        if !skip_install {
            // An install replaces packages in place. Until it and the build
            // succeed, the workspace matches no known set of dependencies.
            // Finish any background cache snapshot before removing node_modules
            // so it never reads a half-deleted tree.
            self.wait_snapshots();
            // Remove any prior (possibly hardlinked or symlinked) node_modules first
            // so an installer cannot mutate cached files in place or leave stale deps.
            remove_if_exists(&deps_marker)?;
            remove_if_exists(&symlink_marker)?;
            remove_node_modules_dirs(&slot.src)?;
        }

        let worker_alive = slot
            .worker
            .as_ref()
            .is_some_and(|w| !w.closed.load(Ordering::SeqCst));
        let clean_worker = worker_alive && slot.worker_clean;
        let needs_restart = !worker_alive
            || (!clean_worker
                && (!skip_install
                    || changes.all
                    || changes.config_changed
                    || slot.last_signature.as_deref() != Some(worker_sig.as_str())));
        if needs_restart {
            slot.reset_worker();
        }
        let fresh_worker = slot.worker.is_none() || clean_worker;
        // Once a build starts on this worker, it may import project files and
        // `node_modules` and can no longer be treated as clean.
        slot.worker_clean = false;
        if fresh_worker {
            // A new or freshly pre-spawned worker reads every file as it is now.
            // Only edits made after this build can leave something stale in it.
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
        let worker_started = Instant::now();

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
            release.hot_update = Some((false, None));
            record_preview_exit(started, req.task_id, req.revision_id, false, Some("signal"));
            bail!(BuildCanceled);
        }

        let Some(mut msg) = result_msg else {
            let err = last_err.unwrap_or_else(|| anyhow::anyhow!("Adapter failed"));
            slot.reset_worker();
            slot.synced.clear();
            release.hot_update = Some((false, None));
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
            let worker_ms = worker_started.elapsed().as_millis() as u64;
            let est_warm_ms = if fresh_worker {
                worker_ms.min(180)
            } else {
                worker_ms
            };
            release.hot_update = Some((true, Some(est_warm_ms)));
            slot.last_signature = Some(worker_sig);
            slot.unbuilt = SyncChanges::default();
            if !is_static && !deps_ready {
                let _ = remove_if_exists(&symlink_marker);
                let _ = fs::write(&deps_marker, &deps_fp);
            }
            if !is_static
                && !deps_ready
                && !self.shutting_down.load(Ordering::Relaxed)
                && !has_cached_deps(&cache_root, &deps_fp)
            {
                let inserted = self.snapshotting.0.lock().unwrap().insert(deps_fp.clone());
                if inserted {
                    let bg_cache = cache_root.clone();
                    let bg_src = slot.src.clone();
                    let bg_fp = deps_fp.clone();
                    let snap_state = self.snapshotting.clone();
                    match thread::Builder::new()
                        .name("deps-snapshot".into())
                        .spawn(move || {
                            struct SnapDone {
                                state: Arc<(Mutex<HashSet<String>>, Condvar)>,
                                fp: String,
                            }
                            impl Drop for SnapDone {
                                fn drop(&mut self) {
                                    self.state.0.lock().unwrap().remove(&self.fp);
                                    self.state.1.notify_all();
                                }
                            }
                            let _done = SnapDone {
                                state: snap_state,
                                fp: bg_fp.clone(),
                            };
                            let _ = snapshot_deps_to_cache(&bg_cache, &bg_src, &bg_fp);
                        }) {
                        Ok(handle) => {
                            let mut inner = self.inner.lock().unwrap();
                            inner.snapshots.retain(|h| !h.is_finished());
                            inner.snapshots.push(handle);
                        }
                        Err(_) => {
                            self.snapshotting.0.lock().unwrap().remove(&deps_fp);
                            self.snapshotting.1.notify_all();
                        }
                    }
                }
            }
            drop(deps_guard);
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
                release.hot_update = Some((false, None));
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
    sha.update(b"\0package=");
    sha.update(options["package"].to_string().as_bytes());
    sha.update(b"\0static=");
    sha.update(options["staticPackage"].to_string().as_bytes());
    sha.update(b"\0path=");
    sha.update(std::env::var("PATH").unwrap_or_default().as_bytes());
    Ok(format!("{:x}", sha.finalize()))
}

fn is_skipped_nm_cache(name: &OsStr) -> bool {
    matches!(
        name.to_str(),
        Some(
            ".vite"
                | ".vite-temp"
                | ".cache"
                | ".storybook-cache"
                | ".histoire"
                | ".turbo"
                | ".tmp"
        )
    )
}

fn find_node_modules_dirs(root: &Path) -> Result<Vec<PathBuf>> {
    fn walk(root: &Path, rel: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
        let dir = root.join(rel);
        let Ok(entries) = fs::read_dir(&dir) else {
            return Ok(());
        };
        for entry in entries {
            let entry = entry?;
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() {
                continue;
            }
            let name = entry.file_name();
            if name == "node_modules" {
                out.push(rel.join(name));
                continue;
            }
            if matches!(
                name.to_str(),
                Some(".git" | ".vite" | ".histoire" | ".turbo" | ".cache")
            ) {
                continue;
            }
            walk(root, &rel.join(name), out)?;
        }
        Ok(())
    }
    let mut dirs = Vec::new();
    walk(root, Path::new(""), &mut dirs)?;
    dirs.sort();
    Ok(dirs)
}

fn remove_node_modules_dirs(root: &Path) -> Result<()> {
    for rel in find_node_modules_dirs(root)? {
        remove_if_exists(&root.join(rel))?;
    }
    Ok(())
}

fn clone_entry_rec(src: &Path, dst: &Path, intra_root_check: Option<&Path>) -> Result<()> {
    let meta = fs::symlink_metadata(src)?;
    if meta.is_symlink() {
        let target = fs::read_link(src)?;
        if target.is_absolute() && intra_root_check.is_some_and(|root| target.starts_with(root)) {
            bail!(
                "Absolute intra-slot symlink in node_modules: {}",
                src.display()
            );
        }
        symlink(&target, dst)?;
        return Ok(());
    }
    if meta.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let name = entry.file_name();
            clone_entry_rec(&src.join(&name), &dst.join(&name), intra_root_check)?;
        }
        return Ok(());
    }
    if meta.is_file() {
        if fs::hard_link(src, dst).is_err() {
            fs::copy(src, dst)?;
        }
        return Ok(());
    }
    Ok(())
}

/// Fast parallel hardlink/symlink-preserving clone of a `node_modules` tree.
/// Regular files are hardlinked (falling back to copy across filesystems);
/// symlinks (such as `.bin/*` and workspace links) are recreated as symlinks.
fn clone_node_modules_tree(src: &Path, dst: &Path, intra_root_check: Option<&Path>) -> Result<()> {
    fs::create_dir_all(dst)?;
    let mut items: Vec<(PathBuf, PathBuf)> = Vec::new();
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if is_skipped_nm_cache(&name) {
            continue;
        }
        let child_src = src.join(&name);
        let child_dst = dst.join(&name);
        let ft = entry.file_type()?;
        if ft.is_dir() && name.to_str().is_some_and(|s| s.starts_with('@')) {
            fs::create_dir_all(&child_dst)?;
            for sub in fs::read_dir(&child_src)? {
                let sub = sub?;
                let sub_name = sub.file_name();
                items.push((child_src.join(&sub_name), child_dst.join(&sub_name)));
            }
        } else {
            items.push((child_src, child_dst));
        }
    }
    if items.is_empty() {
        return Ok(());
    }
    let workers = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8)
        .min(items.len());
    if workers <= 1 || items.len() < 8 {
        for (s, d) in &items {
            clone_entry_rec(s, d, intra_root_check)?;
        }
        return Ok(());
    }
    let next = AtomicUsize::new(0);
    let aborted = AtomicBool::new(false);
    let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
    thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                loop {
                    if aborted.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    if idx >= items.len() {
                        break;
                    }
                    let (s, d) = &items[idx];
                    if let Err(err) = clone_entry_rec(s, d, intra_root_check) {
                        aborted.store(true, Ordering::Relaxed);
                        let mut guard = first_err.lock().unwrap();
                        if guard.is_none() {
                            *guard = Some(err);
                        }
                        break;
                    }
                }
            });
        }
    });
    if let Some(err) = first_err.into_inner().unwrap() {
        return Err(err);
    }
    Ok(())
}

fn preserve_nm_symlink(
    src_link: &Path,
    dst_link: &Path,
    cache_tree_root: &Path,
    dst_slot_src: &Path,
) -> Result<()> {
    let target = fs::read_link(src_link)?;
    let final_target = if target.is_absolute() {
        if let Ok(rel) = target.strip_prefix(cache_tree_root) {
            dst_slot_src.join(rel)
        } else {
            target
        }
    } else {
        target
    };
    symlink(&final_target, dst_link)?;
    Ok(())
}

/// Top-level package symlink clone from an immutable `cache/deps/<fp>/tree`
/// `node_modules` directory into a slot's `src/node_modules`.
/// Keeps `dst_nm`, `@scope` directories, and `.bin` as real slot-private
/// directories (skipping bundler caches) while symlinking individual packages
/// to the immutable cache tree so restoration takes <3ms instead of recursive
/// file hardlinking.
fn symlink_node_modules_tree(
    src_nm: &Path,
    dst_nm: &Path,
    cache_tree_root: &Path,
    dst_slot_src: &Path,
) -> Result<()> {
    fs::create_dir_all(dst_nm)?;
    let src_nm_abs = if src_nm.is_absolute() {
        src_nm.to_path_buf()
    } else {
        std::env::current_dir()?.join(src_nm)
    };
    for entry in fs::read_dir(src_nm)? {
        let entry = entry?;
        let name = entry.file_name();
        if is_skipped_nm_cache(&name) {
            continue;
        }
        let child_src = src_nm_abs.join(&name);
        let child_dst = dst_nm.join(&name);
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            preserve_nm_symlink(&child_src, &child_dst, cache_tree_root, dst_slot_src)?;
        } else if ft.is_dir() && name == OsStr::new(".bin") {
            fs::create_dir_all(&child_dst)?;
            for sub in fs::read_dir(&child_src)? {
                let sub = sub?;
                let sub_name = sub.file_name();
                let sub_src = child_src.join(&sub_name);
                let sub_dst = child_dst.join(&sub_name);
                let sub_ft = sub.file_type()?;
                if sub_ft.is_symlink() {
                    preserve_nm_symlink(&sub_src, &sub_dst, cache_tree_root, dst_slot_src)?;
                } else if sub_ft.is_file() {
                    if fs::hard_link(&sub_src, &sub_dst).is_err() {
                        fs::copy(&sub_src, &sub_dst)?;
                    }
                } else if sub_ft.is_dir() {
                    symlink(&sub_src, &sub_dst)?;
                }
            }
        } else if ft.is_dir() && name.to_str().is_some_and(|s| s.starts_with('@')) {
            fs::create_dir_all(&child_dst)?;
            for sub in fs::read_dir(&child_src)? {
                let sub = sub?;
                let sub_name = sub.file_name();
                let sub_src = child_src.join(&sub_name);
                let sub_dst = child_dst.join(&sub_name);
                let sub_ft = sub.file_type()?;
                if sub_ft.is_symlink() {
                    preserve_nm_symlink(&sub_src, &sub_dst, cache_tree_root, dst_slot_src)?;
                } else {
                    symlink(&sub_src, &sub_dst)?;
                }
            }
        } else if ft.is_dir() {
            symlink(&child_src, &child_dst)?;
        } else if ft.is_file() && fs::hard_link(&child_src, &child_dst).is_err() {
            fs::copy(&child_src, &child_dst)?;
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DepsRestore {
    FromCache,
    FromPeer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CacheSymlinkState {
    None,
    Intact,
    Broken,
}

fn inspect_nm_cache_symlinks(nm_dir: &Path, cache_root: &Path, deps_fp: &str) -> CacheSymlinkState {
    let deps_root = cache_root.join("deps");
    let deps_root_abs = if deps_root.is_absolute() {
        deps_root.clone()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(&deps_root))
            .unwrap_or_else(|_| deps_root.clone())
    };
    let deps_root_canon = deps_root.canonicalize().ok();
    let expected_tree = deps_cache_dir(cache_root, deps_fp).join("tree");
    let expected_tree_abs = if expected_tree.is_absolute() {
        expected_tree.clone()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(&expected_tree))
            .unwrap_or_else(|_| expected_tree.clone())
    };
    let expected_tree_canon = expected_tree.canonicalize().ok();

    let is_under_deps = |target: &Path| {
        target.starts_with(&deps_root_abs)
            || deps_root_canon
                .as_deref()
                .is_some_and(|c| target.starts_with(c))
    };
    let is_under_expected = |target: &Path| {
        target.starts_with(&expected_tree_abs)
            || expected_tree_canon
                .as_deref()
                .is_some_and(|c| target.starts_with(c))
    };
    let check_link = |path: &Path| -> Option<CacheSymlinkState> {
        let target = fs::read_link(path).ok()?;
        if !target.is_absolute() || !is_under_deps(&target) {
            return None;
        }
        if is_under_expected(&target) && target.exists() {
            Some(CacheSymlinkState::Intact)
        } else {
            Some(CacheSymlinkState::Broken)
        }
    };

    let Ok(entries) = fs::read_dir(nm_dir) else {
        return CacheSymlinkState::None;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if ft.is_symlink() {
            if let Some(state) = check_link(&path) {
                return state;
            }
        } else if ft.is_dir()
            && entry
                .file_name()
                .to_str()
                .is_some_and(|s| s.starts_with('@'))
        {
            let Ok(subs) = fs::read_dir(&path) else {
                continue;
            };
            for sub in subs.flatten() {
                if sub.file_type().is_ok_and(|t| t.is_symlink())
                    && let Some(state) = check_link(&sub.path())
                {
                    return state;
                }
            }
        }
    }
    CacheSymlinkState::None
}

fn slot_deps_ready(cache_root: &Path, slot_dir: &Path, slot_src: &Path, deps_fp: &str) -> bool {
    if fs::read_to_string(slot_dir.join(".deps-ready"))
        .ok()
        .as_deref()
        != Some(deps_fp)
    {
        return false;
    }
    let symlink_marker = slot_dir.join(".deps-symlinked");
    if symlink_marker.is_file() {
        if fs::read_to_string(&symlink_marker).ok().as_deref() != Some(deps_fp) {
            return false;
        }
        if !has_cached_deps(cache_root, deps_fp) {
            return false;
        }
        let cache_dir = deps_cache_dir(cache_root, deps_fp);
        let Ok(raw) = fs::read(cache_dir.join("dirs.json")) else {
            return false;
        };
        let Ok(dirs) = serde_json::from_slice::<Vec<String>>(&raw) else {
            return false;
        };
        for rel in &dirs {
            let nm_dir = slot_src.join(rel);
            if !nm_dir.is_dir()
                || inspect_nm_cache_symlinks(&nm_dir, cache_root, deps_fp)
                    == CacheSymlinkState::Broken
            {
                return false;
            }
        }
        mark_used(&cache_dir);
        return true;
    }
    let root_nm = slot_src.join("node_modules");
    if root_nm.is_dir() {
        match inspect_nm_cache_symlinks(&root_nm, cache_root, deps_fp) {
            CacheSymlinkState::Broken => return false,
            CacheSymlinkState::Intact => {
                if !has_cached_deps(cache_root, deps_fp) {
                    return false;
                }
                mark_used(&deps_cache_dir(cache_root, deps_fp));
            }
            CacheSymlinkState::None => {}
        }
    }
    true
}

fn deps_cache_dir(cache_root: &Path, deps_fp: &str) -> PathBuf {
    cache_root.join("deps").join(deps_fp)
}

fn has_cached_deps(cache_root: &Path, deps_fp: &str) -> bool {
    let dir = deps_cache_dir(cache_root, deps_fp);
    dir.join(".ready").is_file() && dir.join("dirs.json").is_file()
}

fn find_peer_deps_slot(
    cache_root: &Path,
    ws_dir: &Path,
    own_slot_dir: &Path,
    deps_fp: &str,
) -> Option<PathBuf> {
    let entries = fs::read_dir(ws_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path == own_slot_dir {
            continue;
        }
        let Some(name) = entry.file_name().into_string().ok() else {
            continue;
        };
        if !name.starts_with("slot-") {
            continue;
        }
        if path.join(".deps-symlinked").is_file() {
            continue;
        }
        let peer_src = path.join("src");
        if peer_src.is_dir() && slot_deps_ready(cache_root, &path, &peer_src, deps_fp) {
            let root_nm = peer_src.join("node_modules");
            if root_nm.is_dir()
                && inspect_nm_cache_symlinks(&root_nm, cache_root, deps_fp)
                    != CacheSymlinkState::None
            {
                continue;
            }
            return Some(path);
        }
    }
    None
}

fn is_safe_nm_rel(rel: &Path) -> bool {
    !rel.as_os_str().is_empty()
        && rel.file_name() == Some(OsStr::new("node_modules"))
        && rel
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
}

fn restore_deps_from_cache(cache_root: &Path, slot_src: &Path, deps_fp: &str) -> Result<bool> {
    let cache_dir = deps_cache_dir(cache_root, deps_fp);
    if !cache_dir.join(".ready").is_file() {
        return Ok(false);
    }
    let raw = fs::read(cache_dir.join("dirs.json"))?;
    let dirs: Vec<String> = serde_json::from_slice(&raw)?;
    if dirs.is_empty() {
        return Ok(false);
    }
    let rels: Vec<PathBuf> = dirs.into_iter().map(PathBuf::from).collect();
    if !rels.iter().all(|p| is_safe_nm_rel(p)) {
        return Ok(false);
    }
    let cache_tree_root = cache_dir.join("tree");
    remove_node_modules_dirs(slot_src)?;
    for rel in &rels {
        let src_nm = cache_tree_root.join(rel);
        if !src_nm.is_dir() {
            let _ = remove_node_modules_dirs(slot_src);
            return Ok(false);
        }
        let dst_nm = slot_src.join(rel);
        if let Some(parent) = dst_nm.parent() {
            fs::create_dir_all(parent)?;
        }
        if let Err(err) = symlink_node_modules_tree(&src_nm, &dst_nm, &cache_tree_root, slot_src) {
            let _ = remove_node_modules_dirs(slot_src);
            return Err(err);
        }
    }
    mark_used(&cache_dir);
    Ok(true)
}

fn restore_deps_from_peer(
    cache_root: &Path,
    ws_dir: &Path,
    own_slot_dir: &Path,
    slot_src: &Path,
    deps_fp: &str,
) -> Result<bool> {
    let Some(peer_dir) = find_peer_deps_slot(cache_root, ws_dir, own_slot_dir, deps_fp) else {
        return Ok(false);
    };
    let peer_src = peer_dir.join("src");
    let peer_canon = peer_src.canonicalize().ok();
    let nm_dirs = find_node_modules_dirs(&peer_src)?;
    if nm_dirs.is_empty() {
        return Ok(false);
    }
    remove_node_modules_dirs(slot_src)?;
    for rel in &nm_dirs {
        let src_nm = peer_src.join(rel);
        let dst_nm = slot_src.join(rel);
        if let Some(parent) = dst_nm.parent() {
            fs::create_dir_all(parent)?;
        }
        if let Err(err) = clone_node_modules_tree(&src_nm, &dst_nm, peer_canon.as_deref()) {
            let _ = remove_node_modules_dirs(slot_src);
            return Err(err);
        }
    }
    Ok(true)
}

fn restore_deps_from_cache_or_peer(
    cache_root: &Path,
    ws_dir: &Path,
    own_slot_dir: &Path,
    slot_src: &Path,
    deps_fp: &str,
) -> Option<DepsRestore> {
    if restore_deps_from_cache(cache_root, slot_src, deps_fp).unwrap_or(false) {
        return Some(DepsRestore::FromCache);
    }
    if restore_deps_from_peer(cache_root, ws_dir, own_slot_dir, slot_src, deps_fp).unwrap_or(false)
    {
        return Some(DepsRestore::FromPeer);
    }
    None
}

fn snapshot_deps_to_cache(cache_root: &Path, slot_src: &Path, deps_fp: &str) -> Result<()> {
    let nm_dirs = find_node_modules_dirs(slot_src)?;
    if nm_dirs.is_empty() {
        return Ok(());
    }
    let deps_root = cache_root.join("deps");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true).mode(0o700);
    builder.create(&deps_root)?;

    let final_dir = deps_root.join(deps_fp);
    if final_dir.join(".ready").is_file() {
        mark_used(&final_dir);
        return Ok(());
    }

    let staging = deps_root.join(format!(".tmp-{}", crate::model::id()));
    builder.create(&staging)?;
    let slot_canon = slot_src.canonicalize().ok();
    let mut dir_strings = Vec::with_capacity(nm_dirs.len());
    for rel in &nm_dirs {
        let Some(s) = rel.to_str() else {
            let _ = fs::remove_dir_all(&staging);
            return Ok(());
        };
        dir_strings.push(s.to_owned());
        let src_nm = slot_src.join(rel);
        let dst_nm = staging.join("tree").join(rel);
        if let Some(parent) = dst_nm.parent() {
            fs::create_dir_all(parent)?;
        }
        if let Err(err) = clone_node_modules_tree(&src_nm, &dst_nm, slot_canon.as_deref()) {
            let _ = fs::remove_dir_all(&staging);
            return Err(err);
        }
    }
    fs::write(staging.join("dirs.json"), serde_json::to_vec(&dir_strings)?)?;
    fs::write(staging.join(".ready"), b"ok")?;
    if fs::rename(&staging, &final_dir).is_err() {
        let _ = fs::remove_dir_all(&staging);
    } else {
        mark_used(&final_dir);
    }
    evict_deps_cache(&deps_root, deps_fp);
    Ok(())
}

fn evict_deps_cache(deps_root: &Path, keep: &str) {
    let now = SystemTime::now();
    let mut ready_entries = Vec::new();
    for entry in fs::read_dir(deps_root).into_iter().flatten().flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let path = entry.path();
        if name.starts_with(EVICTED) {
            let _ = fs::remove_dir_all(&path);
            continue;
        }
        if name.starts_with(".tmp-") {
            if entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| now.duration_since(t).ok())
                .is_some_and(|age| age > STALE_TEMP_AGE)
            {
                let _ = fs::remove_dir_all(&path);
            }
            continue;
        }
        if path.join(".ready").is_file() {
            let mtime = entry.metadata().ok().and_then(|m| m.modified().ok());
            ready_entries.push((mtime, name, path));
        }
    }
    let extra = ready_entries.len().saturating_sub(MAX_CACHED_DEPS);
    if extra == 0 {
        return;
    }
    ready_entries.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut removed = 0;
    for (_, name, path) in ready_entries {
        if removed >= extra {
            break;
        }
        if name == keep {
            continue;
        }
        let target = deps_root.join(format!("{EVICTED}{}", crate::model::id()));
        if fs::rename(&path, &target).is_ok() {
            let _ = fs::remove_dir_all(&target);
            removed += 1;
        }
    }
}

fn is_preserved_name(name: &str) -> bool {
    matches!(name, "node_modules" | ".vite" | ".histoire" | ".turbo")
}

struct FileSyncTask {
    rel_path: PathBuf,
    src_path: PathBuf,
    dst_path: PathBuf,
    src_len: u64,
    src_mode: u32,
}

fn sync_one_file(task: &FileSyncTask) -> Result<bool> {
    // Compare content. Every attempt seals its own copy, so file
    // identity and times never prove that two snapshots match.
    let same = fs::symlink_metadata(&task.dst_path).is_ok_and(|dst| {
        dst.is_file()
            && dst.len() == task.src_len
            && (dst.permissions().mode() & 0o777) == task.src_mode
    }) && crate::source::same_bytes(&task.src_path, &task.dst_path)?;
    if same {
        return Ok(false);
    }
    remove_if_exists(&task.dst_path)?;
    crate::source::independent_copy(&task.src_path, &task.dst_path)?;
    Ok(true)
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
    let mut file_tasks = Vec::with_capacity(prev.len().max(64));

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
        file_tasks: &mut Vec<FileSyncTask>,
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
                    file_tasks,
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
            new_synced.insert(rel_path.clone());
            file_tasks.push(FileSyncTask {
                rel_path,
                src_path,
                dst_path,
                src_len: src_meta.len(),
                src_mode,
            });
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
        &mut file_tasks,
        // Without an earlier sync, nothing tells sources from generated files.
        keep_generated && !first_sync,
    )?;

    if file_tasks.len() < 16 {
        for task in &file_tasks {
            if sync_one_file(task)? {
                if is_config_path(&task.rel_path) {
                    config_changed = true;
                }
                if let Some(s) = task.rel_path.to_str() {
                    changed.push(s.to_owned());
                }
            }
        }
    } else {
        let workers = thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 8)
            .min((file_tasks.len() / 4).max(1));
        let changed_flags: Vec<AtomicBool> = (0..file_tasks.len())
            .map(|_| AtomicBool::new(false))
            .collect();
        let next = AtomicUsize::new(0);
        let aborted = AtomicBool::new(false);
        let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
        thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    loop {
                        if aborted.load(Ordering::Relaxed) {
                            break;
                        }
                        let idx = next.fetch_add(1, Ordering::Relaxed);
                        if idx >= file_tasks.len() {
                            break;
                        }
                        match sync_one_file(&file_tasks[idx]) {
                            Ok(true) => changed_flags[idx].store(true, Ordering::Relaxed),
                            Ok(false) => {}
                            Err(err) => {
                                aborted.store(true, Ordering::Relaxed);
                                let mut guard = first_err.lock().unwrap();
                                if guard.is_none() {
                                    *guard = Some(err);
                                }
                                break;
                            }
                        }
                    }
                });
            }
        });
        if let Some(err) = first_err.into_inner().unwrap() {
            return Err(err);
        }
        for (idx, task) in file_tasks.iter().enumerate() {
            if changed_flags[idx].load(Ordering::Relaxed) {
                if is_config_path(&task.rel_path) {
                    config_changed = true;
                }
                if let Some(s) = task.rel_path.to_str() {
                    changed.push(s.to_owned());
                }
            }
        }
    }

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

    #[test]
    fn sync_tree_parallel_handles_many_files_and_tracks_exact_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("snap");
        let dst = tmp.path().join("slot");
        fs::create_dir_all(src.join("src")).unwrap();
        for i in 0..32 {
            fs::write(src.join(format!("src/f{i:02}.js")), format!("v1-{i}\n")).unwrap();
        }
        let (synced1, changes1) = sync_tree(&src, &dst, None, &HashSet::new(), false).unwrap();
        assert!(changes1.all);
        assert_eq!(synced1.len(), 32);

        fs::write(src.join("src/f05.js"), "v2-05\n").unwrap();
        fs::write(src.join("src/f27.js"), "v2-27\n").unwrap();
        let (_, changes2) = sync_tree(&src, &dst, None, &synced1, false).unwrap();
        assert!(!changes2.all);
        assert_eq!(changes2.changed, vec!["src/f05.js", "src/f27.js"]);
        assert_eq!(
            fs::read_to_string(dst.join("src/f05.js")).unwrap(),
            "v2-05\n"
        );
        assert_eq!(
            fs::read_to_string(dst.join("src/f27.js")).unwrap(),
            "v2-27\n"
        );
    }

    #[test]
    fn deps_cache_snapshots_clones_hardlinks_symlinks_and_skips_bundler_caches() {
        use std::os::unix::fs::MetadataExt;
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        let slot0_src = tmp.path().join("ws/slot-0/src");
        let slot1_src = tmp.path().join("ws/slot-1/src");
        fs::create_dir_all(slot0_src.join("packages/ui")).unwrap();
        fs::create_dir_all(slot0_src.join("node_modules/@scope/pkg")).unwrap();
        fs::create_dir_all(slot0_src.join("node_modules/plain-pkg")).unwrap();
        fs::create_dir_all(slot0_src.join("node_modules/.bin")).unwrap();
        fs::create_dir_all(slot0_src.join("node_modules/.vite")).unwrap();
        fs::create_dir_all(slot0_src.join("node_modules/.storybook-cache")).unwrap();
        fs::create_dir_all(slot1_src.join("packages/ui")).unwrap();
        fs::write(
            slot0_src.join("packages/ui/index.js"),
            "export const ui = 0\n",
        )
        .unwrap();
        fs::write(
            slot1_src.join("packages/ui/index.js"),
            "export const ui = 1\n",
        )
        .unwrap();
        fs::write(
            slot0_src.join("node_modules/@scope/pkg/index.js"),
            "export const x = 1\n",
        )
        .unwrap();
        fs::write(
            slot0_src.join("node_modules/plain-pkg/index.js"),
            "export const y = 2\n",
        )
        .unwrap();
        fs::write(slot0_src.join("node_modules/.package-lock.json"), "{}\n").unwrap();
        fs::write(slot0_src.join("node_modules/.bin/shim"), "#!/bin/sh\n").unwrap();
        fs::write(slot0_src.join("node_modules/.vite/stale"), "skip me").unwrap();
        fs::write(
            slot0_src.join("node_modules/.storybook-cache/stale"),
            "skip me too",
        )
        .unwrap();
        symlink(
            "../@scope/pkg/index.js",
            slot0_src.join("node_modules/.bin/tool"),
        )
        .unwrap();
        symlink(
            "../../packages/ui",
            slot0_src.join("node_modules/@scope/ws-link"),
        )
        .unwrap();

        snapshot_deps_to_cache(&cache, &slot0_src, "fp-a").unwrap();
        assert!(has_cached_deps(&cache, "fp-a"));

        // Put stale node_modules in slot-1 to confirm clean replacement.
        fs::create_dir_all(slot1_src.join("node_modules/stale-pkg")).unwrap();
        fs::write(slot1_src.join("node_modules/stale-pkg/index.js"), "old").unwrap();

        assert!(restore_deps_from_cache(&cache, &slot1_src, "fp-a").unwrap());
        assert!(!slot1_src.join("node_modules/stale-pkg").exists());
        assert!(!slot1_src.join("node_modules/.vite").exists());
        assert!(!slot1_src.join("node_modules/.storybook-cache").exists());
        // Top-level packages and scoped packages are symlinked into the immutable deps cache.
        assert!(
            fs::symlink_metadata(slot1_src.join("node_modules/@scope/pkg"))
                .unwrap()
                .is_symlink()
        );
        assert!(
            fs::symlink_metadata(slot1_src.join("node_modules/plain-pkg"))
                .unwrap()
                .is_symlink()
        );
        // Workspace symlinks preserve relative targets and resolve inside slot-1.
        assert_eq!(
            fs::read_link(slot1_src.join("node_modules/@scope/ws-link")).unwrap(),
            PathBuf::from("../../packages/ui")
        );
        assert_eq!(
            fs::read_to_string(slot1_src.join("node_modules/@scope/ws-link/index.js")).unwrap(),
            "export const ui = 1\n"
        );
        // `.bin` preserves relative symlinks and hardlinks regular files.
        assert_eq!(
            fs::read_link(slot1_src.join("node_modules/.bin/tool")).unwrap(),
            PathBuf::from("../@scope/pkg/index.js")
        );
        assert_eq!(
            fs::metadata(slot0_src.join("node_modules/.bin/shim"))
                .unwrap()
                .ino(),
            fs::metadata(slot1_src.join("node_modules/.bin/shim"))
                .unwrap()
                .ino(),
        );
        // Top-level regular files like `.package-lock.json` are hardlinked.
        assert!(
            fs::symlink_metadata(slot1_src.join("node_modules/.package-lock.json"))
                .unwrap()
                .is_file()
        );
        assert_eq!(
            fs::metadata(slot0_src.join("node_modules/.package-lock.json"))
                .unwrap()
                .ino(),
            fs::metadata(slot1_src.join("node_modules/.package-lock.json"))
                .unwrap()
                .ino(),
        );
        // Following symlinks, package files share the exact inode with slot-0 via the cache.
        assert_eq!(
            fs::metadata(slot0_src.join("node_modules/@scope/pkg/index.js"))
                .unwrap()
                .ino(),
            fs::metadata(slot1_src.join("node_modules/@scope/pkg/index.js"))
                .unwrap()
                .ino(),
        );
        // Also test nested workspace node_modules restoration via symlinks.
        let nested0 = tmp.path().join("nested-ws/slot-0/src");
        let nested1 = tmp.path().join("nested-ws/slot-1/src");
        fs::create_dir_all(nested0.join("packages/app/node_modules/sub-pkg")).unwrap();
        fs::write(
            nested0.join("packages/app/node_modules/sub-pkg/index.js"),
            "export const sub = 1\n",
        )
        .unwrap();
        fs::create_dir_all(&nested1).unwrap();
        snapshot_deps_to_cache(&cache, &nested0, "fp-nested").unwrap();
        assert!(restore_deps_from_cache(&cache, &nested1, "fp-nested").unwrap());
        assert!(
            fs::symlink_metadata(nested1.join("packages/app/node_modules/sub-pkg"))
                .unwrap()
                .is_symlink()
        );
        assert_eq!(
            fs::metadata(nested0.join("packages/app/node_modules/sub-pkg/index.js"))
                .unwrap()
                .ino(),
            fs::metadata(nested1.join("packages/app/node_modules/sub-pkg/index.js"))
                .unwrap()
                .ino(),
        );
    }

    #[test]
    fn slot_deps_ready_detects_evicted_deps_cache_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        let ws = tmp.path().join("ws");
        let slot0 = ws.join("slot-0");
        let slot1 = ws.join("slot-1");
        let slot0_src = slot0.join("src");
        let slot1_src = slot1.join("src");
        fs::create_dir_all(slot0_src.join("node_modules/pkg")).unwrap();
        fs::write(slot0_src.join("node_modules/pkg/index.js"), "ok").unwrap();
        fs::write(slot0.join(".deps-ready"), "fp-evict").unwrap();
        fs::create_dir_all(&slot1_src).unwrap();

        snapshot_deps_to_cache(&cache, &slot0_src, "fp-evict").unwrap();
        assert!(restore_deps_from_cache(&cache, &slot1_src, "fp-evict").unwrap());
        fs::write(slot1.join(".deps-ready"), "fp-evict").unwrap();
        fs::write(slot1.join(".deps-symlinked"), "fp-evict").unwrap();

        assert!(slot_deps_ready(&cache, &slot0, &slot0_src, "fp-evict"));
        assert!(slot_deps_ready(&cache, &slot1, &slot1_src, "fp-evict"));
        // Peer discovery skips symlinked slots and picks the real slot-0.
        assert_eq!(
            find_peer_deps_slot(&cache, &ws, &ws.join("slot-2"), "fp-evict"),
            Some(slot0.clone())
        );

        // Simulate LRU eviction of the deps cache entry.
        fs::remove_dir_all(deps_cache_dir(&cache, "fp-evict")).unwrap();
        assert!(slot_deps_ready(&cache, &slot0, &slot0_src, "fp-evict"));
        assert!(!slot_deps_ready(&cache, &slot1, &slot1_src, "fp-evict"));

        // Even without `.deps-symlinked`, probing catches dangling cache symlinks.
        fs::remove_file(slot1.join(".deps-symlinked")).unwrap();
        assert!(!slot_deps_ready(&cache, &slot1, &slot1_src, "fp-evict"));
    }

    #[test]
    fn warmup_slots_precreates_slots_syncs_and_sets_signature() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let cache = home.join("cache");
        let checkout = tmp.path().join("repo");
        let snapshot = tmp.path().join("snap");
        fs::create_dir_all(snapshot.join("src")).unwrap();
        fs::write(snapshot.join("package.json"), r#"{"name":"demo"}"#).unwrap();
        fs::write(snapshot.join("src/App.jsx"), "export default 1\n").unwrap();

        let options = json!({"explorer": "app"});
        let ws_key = workspace_key(&checkout, None, &options);
        let deps_fp = deps_fingerprint(&snapshot, None, &options).unwrap();
        let expected_sig = worker_signature(&deps_fp, "auto", &options);

        let pool = BuildPool::default();
        // Without cached or peer deps, warmup_slots is a no-op.
        pool.warmup_slots(&home, &checkout, &snapshot, None, "auto", &options, 3);
        assert!(pool.inner.lock().unwrap().slots.is_empty());

        // Populate deps cache from a donor directory.
        let donor = tmp.path().join("donor");
        fs::create_dir_all(donor.join("node_modules/react")).unwrap();
        fs::write(donor.join("node_modules/react/index.js"), "export {}\n").unwrap();
        snapshot_deps_to_cache(&cache, &donor, &deps_fp).unwrap();

        // Static packages skip slot warmup.
        let static_opts = json!({"explorer": "app", "staticPackage": true});
        pool.warmup_slots(&home, &checkout, &snapshot, None, "auto", &static_opts, 3);
        assert!(pool.inner.lock().unwrap().slots.is_empty());

        // Warm 3 slots from cached deps.
        pool.warmup_slots(&home, &checkout, &snapshot, None, "auto", &options, 3);
        {
            let inner = pool.inner.lock().unwrap();
            let list = inner.slots.get(&ws_key).unwrap();
            assert_eq!(list.len(), 3);
            for entry in list {
                assert!(!entry.busy);
                let slot = entry.slot.lock().unwrap();
                assert!(slot.src.join("src/App.jsx").is_file());
                assert!(slot.synced.contains(&PathBuf::from("src/App.jsx")));
                assert!(
                    fs::symlink_metadata(slot.src.join("node_modules/react"))
                        .unwrap()
                        .is_symlink()
                );
                assert!(slot_deps_ready(&cache, &slot.dir, &slot.src, &deps_fp));
                assert_eq!(slot.last_signature.as_deref(), Some(expected_sig.as_str()));
                assert!(slot.worker.is_some());
            }
        }
        pool.clear();
        assert!(pool.inner.lock().unwrap().slots.is_empty());
    }

    #[test]
    fn warmup_cold_slot_spawns_clean_worker_without_deps_and_uses_compile_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let cache = home.join("cache");
        let checkout = tmp.path().join("repo");
        let snapshot = tmp.path().join("snap");
        fs::create_dir_all(snapshot.join("src")).unwrap();
        fs::write(snapshot.join("package.json"), r#"{"name":"cold-demo"}"#).unwrap();
        fs::write(
            snapshot.join("src/App.jsx"),
            "export default () => 'cold'\n",
        )
        .unwrap();

        let options = json!({"explorer": "app"});
        let ws_key = workspace_key(&checkout, None, &options);
        let deps_fp = deps_fingerprint(&snapshot, None, &options).unwrap();
        let expected_sig = worker_signature(&deps_fp, "auto", &options);

        let pool = BuildPool::default();
        // Static packages skip cold slot warmup.
        let static_opts = json!({"explorer": "app", "staticPackage": true});
        pool.warmup_cold_slot(&home, &checkout, &snapshot, None, "auto", &static_opts);
        assert!(pool.inner.lock().unwrap().slots.is_empty());

        // Brand-new cold repo (no cached deps): creates slot-0, syncs snapshot,
        // creates private NODE_COMPILE_CACHE under home/cache, and keeps a clean worker.
        pool.warmup_cold_slot(&home, &checkout, &snapshot, None, "auto", &options);
        let compile_cache_dir = cache.join("node-compile-cache");
        assert!(compile_cache_dir.is_dir());
        assert_eq!(
            fs::metadata(&compile_cache_dir)
                .unwrap()
                .permissions()
                .mode()
                & 0o077,
            0
        );

        let first_worker = {
            let inner = pool.inner.lock().unwrap();
            let list = inner.slots.get(&ws_key).unwrap();
            assert_eq!(list.len(), 1);
            let entry = &list[0];
            assert!(!entry.busy);
            assert!(!entry.warming);
            assert!(!entry.hot);
            let slot = entry.slot.lock().unwrap();
            assert!(slot.src.join("src/App.jsx").is_file());
            assert!(slot.synced.contains(&PathBuf::from("src/App.jsx")));
            assert!(!slot_deps_ready(&cache, &slot.dir, &slot.src, &deps_fp));
            assert!(slot.worker_clean);
            assert_eq!(slot.last_signature.as_deref(), Some(expected_sig.as_str()));
            slot.worker.as_ref().unwrap().clone()
        };
        assert!(first_worker.ping_sync(Duration::from_secs(10)).unwrap());

        // Repeated warmup_cold_slot is a no-op once slot-0 exists and preserves worker_clean.
        pool.warmup_cold_slot(&home, &checkout, &snapshot, None, "auto", &options);
        {
            let inner = pool.inner.lock().unwrap();
            let list = inner.slots.get(&ws_key).unwrap();
            assert_eq!(list.len(), 1);
            let mut slot = list[0].slot.lock().unwrap();
            assert!(Arc::ptr_eq(slot.worker.as_ref().unwrap(), &first_worker));
            assert!(slot.worker_clean);
            // Resetting the worker always clears worker_clean and last_signature.
            slot.reset_worker();
            assert!(slot.worker.is_none());
            assert!(!slot.worker_clean);
            assert!(slot.last_signature.is_none());
        }
        pool.clear();
        assert!(pool.inner.lock().unwrap().slots.is_empty());

        // With cached deps present, warmup_cold_slot restores deps, preloads, and marks worker_clean = false.
        let donor = tmp.path().join("donor");
        fs::create_dir_all(donor.join("node_modules/react")).unwrap();
        fs::write(donor.join("node_modules/react/index.js"), "export {}\n").unwrap();
        snapshot_deps_to_cache(&cache, &donor, &deps_fp).unwrap();

        pool.warmup_cold_slot(&home, &checkout, &snapshot, None, "auto", &options);
        {
            let inner = pool.inner.lock().unwrap();
            let list = inner.slots.get(&ws_key).unwrap();
            assert_eq!(list.len(), 1);
            let slot = list[0].slot.lock().unwrap();
            assert!(slot_deps_ready(&cache, &slot.dir, &slot.src, &deps_fp));
            assert!(slot.worker.is_some());
            assert!(!slot.worker_clean);
            assert_eq!(slot.last_signature.as_deref(), Some(expected_sig.as_str()));
        }
        pool.clear();
        assert!(pool.inner.lock().unwrap().slots.is_empty());
    }
}
