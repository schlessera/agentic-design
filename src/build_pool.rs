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
    collections::{HashMap, HashSet},
    ffi::{OsStr, OsString},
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
const FAST_HOT_BUILD_MS: u64 = 650;
const HOT_SLOT_WAIT_MIN_MS: u64 = 750;
const HOT_SLOT_WAIT_MAX_MS: u64 = 1500;
const WARMING_SLOT_WAIT_BUDGET: Duration = Duration::from_millis(1500);
const FRESH_HOT_ESTIMATE_MS: u64 = 180;
const PRELOAD_HOT_ESTIMATE_MS: u64 = 190;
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
    fn is_empty(&self) -> bool {
        !self.all && !self.config_changed && self.changed.is_empty() && self.deleted.is_empty()
    }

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
        let now_idle = {
            let mut inner = self.pool.inner.lock().unwrap();
            inner.active.remove(&self.attempt);
            inner.active.is_empty()
        };
        if now_idle {
            self.pool.ready.notify_all();
        }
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

    fn write_bytes(&self, bytes: &[u8]) -> Result<()> {
        let mut guard = self.stdin.lock().unwrap();
        let Some(stdin) = guard.as_mut() else {
            return Err(anyhow::Error::new(WorkerClosed));
        };
        if stdin.write_all(bytes).is_err() || stdin.flush().is_err() {
            *guard = None;
            return Err(anyhow::Error::new(WorkerClosed));
        }
        Ok(())
    }

    fn write_json(&self, payload: &Value) -> Result<()> {
        let mut buf = serde_json::to_vec(payload)?;
        buf.push(b'\n');
        self.write_bytes(&buf)
    }

    fn send_ping(&self) -> Result<()> {
        let msg = format!("{{\"id\":\"{}\",\"op\":\"ping\"}}\n", crate::model::id());
        self.write_bytes(msg.as_bytes())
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
        if let Err(err) = self.write_json(&payload) {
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
        let msg = format!("{{\"id\":\"{req_id}\",\"op\":\"ping\"}}\n");
        if let Err(err) = self.write_bytes(msg.as_bytes()) {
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

/// Ensures a pre-spawned worker is killed on any early exit unless transferred
/// into `Slot::worker`.
struct WorkerGuard(Option<Arc<WorkerHandle>>);

impl WorkerGuard {
    fn as_ref(&self) -> Option<&Arc<WorkerHandle>> {
        self.0.as_ref()
    }

    fn take(&mut self) -> Option<Arc<WorkerHandle>> {
        self.0.take()
    }
}

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        if let Some(worker) = self.0.take() {
            worker.kill();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct SrcInodeKey {
    dev: u64,
    ino: u64,
    len: u64,
    mode: u32,
    mtime: i64,
    mtime_nsec: i64,
}

impl SrcInodeKey {
    fn from_meta(meta: &fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mode: meta.permissions().mode() & 0o777,
            mtime: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct SyncedFileMeta {
    src_root_ino: (u64, u64),
    src: SrcInodeKey,
    dst: crate::source::FileMetaKey,
}

struct Slot {
    dir: PathBuf,
    src: PathBuf,
    synced: HashSet<PathBuf>,
    synced_meta: HashMap<PathBuf, SyncedFileMeta>,
    /// Last immutable sealed snapshot `(canonical_root, scope, keep_generated)`
    /// cleanly synced into `src` with no installer mutations or unbuilt edits.
    last_synced_snapshot: Option<(PathBuf, Option<Scope>, bool)>,
    /// Cached `(deps_env_key, deps_fp)` for the last cleanly synced tree,
    /// reused when `sync_tree_with_meta` sees `!changes.all && !changes.config_changed`.
    last_deps_fp: Option<(String, String)>,
    /// Cached `(deps_fp, symlink_cache_dir)` verified intact for this slot's
    /// `node_modules`, avoiding a full `node_modules` directory scan on every warm build.
    verified_deps: Option<(String, Option<PathBuf>)>,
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
            synced_meta: HashMap::new(),
            last_synced_snapshot: None,
            last_deps_fp: None,
            verified_deps: None,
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
        self.last_synced_snapshot = None;
    }

    fn clear_sync_state(&mut self) {
        self.synced.clear();
        self.synced_meta.clear();
        self.last_synced_snapshot = None;
        self.last_deps_fp = None;
        self.verified_deps = None;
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
    cold_build_ms: HashMap<String, u64>,
    hot_waiters: HashMap<String, usize>,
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
                cold_build_ms: HashMap::new(),
                hot_waiters: HashMap::new(),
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

    fn is_snapshotting(&self, deps_fp: &str) -> bool {
        self.snapshotting.0.lock().unwrap().contains(deps_fp)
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
        // Short-circuit before hashing deps or canonicalizing snapshots if this
        // workspace already has an active or warmed slot (e.g., repeat task.bind).
        if self
            .inner
            .lock()
            .unwrap()
            .slots
            .get(&ws_key)
            .is_some_and(|list| !list.is_empty())
        {
            return;
        }
        let Ok(deps_fp) = deps_fingerprint(snapshot, scope, options) else {
            return;
        };
        let worker_sig = worker_signature(&deps_fp, story, options);
        let keep_generated = options["previewSettings"]["prepare"].is_object();
        let Ok(snap_root) = snapshot.canonicalize() else {
            return;
        };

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
            cold_ms_hint: Option<u64>,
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
                if let Some(cold_ms) = self.cold_ms_hint {
                    inner
                        .cold_build_ms
                        .entry(self.key.to_owned())
                        .or_insert(cold_ms);
                }
                drop(inner);
                self.pool.ready.notify_all();
            }
        }
        let mut release = Release {
            pool: self,
            key: &ws_key,
            hot_update: Some((false, None)),
            cold_ms_hint: None,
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

        // Start Node booting immediately and trigger async build.ts preloading
        // via `ping` so V8 + module load overlap with tree sync and deps lookup.
        slot.reset_worker();
        let Ok(worker) = WorkerHandle::spawn(&slot.dir, &slot.src, &cache_root) else {
            return;
        };
        let mut worker_guard = WorkerGuard(Some(worker));
        if worker_guard.as_ref().unwrap().send_ping().is_err() {
            return;
        }

        let previous = std::mem::take(&mut slot.synced);
        let prev_meta = std::mem::take(&mut slot.synced_meta);
        let Ok((synced, synced_meta, _)) = sync_tree_with_meta(
            &snap_root,
            &slot.src,
            scope,
            &previous,
            Some(&prev_meta),
            true,
            keep_generated,
        ) else {
            slot.clear_sync_state();
            return;
        };
        slot.synced = synced;
        slot.synced_meta = synced_meta;
        slot.last_synced_snapshot = Some((snap_root.clone(), scope.cloned(), keep_generated));
        slot.last_deps_fp = Some((deps_env_key(options), deps_fp.clone()));
        slot.unbuilt = SyncChanges::default();
        if aborted() {
            return;
        }

        let deps_marker = slot.dir.join(".deps-ready");
        let symlink_marker = slot.dir.join(".deps-symlinked");
        let mut deps_ready = if let Some(cache_dir) =
            slot_deps_ready_kind(&cache_root, &slot.dir, &slot.src, &deps_fp)
        {
            slot.verified_deps = Some((deps_fp.clone(), cache_dir));
            true
        } else {
            false
        };
        if !deps_ready {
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
            if let Some(kind) = restore_deps_from_cache_or_peer(
                &cache_root,
                &ws_dir,
                &slot.dir,
                &slot.src,
                &deps_fp,
            ) {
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
                if deps_ready {
                    let cache_dir = (kind == DepsRestore::FromCache)
                        .then(|| deps_cache_dir(&cache_root, &deps_fp));
                    slot.verified_deps = Some((deps_fp.clone(), cache_dir));
                }
            }
        }
        if aborted() {
            return;
        }

        let worker_ref = worker_guard.as_ref().unwrap();
        if deps_ready {
            let preload_started = Instant::now();
            let Ok(warm) =
                worker_ref.preload_sync(&slot.src, options, Duration::from_secs(30), aborted)
            else {
                return;
            };
            if aborted() {
                return;
            }
            slot.worker = worker_guard.take();
            slot.worker_clean = false;
            slot.last_signature = Some(worker_sig);
            slot.unbuilt = SyncChanges::default();
            release.hot_update = Some((warm, warm.then_some(PRELOAD_HOT_ESTIMATE_MS)));
            if warm {
                release.cold_ms_hint = Some(preload_started.elapsed().as_millis() as u64);
            }
        } else {
            if worker_ref.closed.load(Ordering::SeqCst) || aborted() {
                return;
            }
            slot.worker = worker_guard.take();
            slot.worker_clean = true;
            slot.last_signature = Some(worker_sig);
            slot.unbuilt = SyncChanges::default();
            release.hot_update = Some((false, None));
        }
        if aborted() {
            slot.reset_worker();
            release.hot_update = Some((false, None));
            release.cold_ms_hint = None;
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
        // Short-circuit before hashing deps or canonicalizing snapshots if
        // `target` slots are already hot, warming, or busy for this workspace,
        // or if an existing hot slot already builds fast enough (<= 80 ms)
        // that reusing one hot worker beats spawning heavy peer processes and
        // contending with concurrent Chromium captures.
        if self
            .inner
            .lock()
            .unwrap()
            .slots
            .get(&ws_key)
            .is_some_and(|list| {
                list.iter()
                    .any(|e| e.hot && e.last_build_ms.is_some_and(|ms| ms <= 80))
                    || (list.len() >= target
                        && list
                            .iter()
                            .take(target)
                            .all(|e| e.busy || e.hot || e.warming))
            })
        {
            return;
        }
        let Ok(deps_fp) = deps_fingerprint(snapshot, scope, options) else {
            return;
        };
        let worker_sig = worker_signature(&deps_fp, story, options);
        let keep_generated = options["previewSettings"]["prepare"].is_object();
        let Ok(snap_root) = snapshot.canonicalize() else {
            return;
        };

        if aborted() {
            return;
        }
        let has_deps_source = has_cached_deps(&cache_root, &deps_fp)
            || self.is_snapshotting(&deps_fp)
            || find_peer_deps_slot(&cache_root, &ws_dir, Path::new(""), &deps_fp).is_some();
        if !has_deps_source {
            return;
        }

        let (to_warm, evicted) = {
            let mut inner = self.inner.lock().unwrap();
            // When at least one hot slot already exists, wait for a brief
            // continuous quiet window with no foreground builds active so
            // background peer-slot preloads never contend with an immediate
            // parallel build wave or back-to-back sequential warm edits.
            let has_hot = inner
                .slots
                .get(&ws_key)
                .is_some_and(|list| list.iter().any(|e| e.hot));
            if has_hot {
                #[cfg(test)]
                while !aborted() && !inner.active.is_empty() {
                    let (guard, _) = self
                        .ready
                        .wait_timeout(inner, Duration::from_millis(25))
                        .unwrap();
                    inner = guard;
                }
                #[cfg(not(test))]
                loop {
                    while !aborted() && !inner.active.is_empty() {
                        let (guard, _) = self
                            .ready
                            .wait_timeout(inner, Duration::from_millis(25))
                            .unwrap();
                        inner = guard;
                    }
                    if aborted() {
                        return;
                    }
                    let quiet_until = Instant::now() + Duration::from_millis(40);
                    let mut interrupted = false;
                    while !aborted() {
                        if !inner.active.is_empty() {
                            interrupted = true;
                            break;
                        }
                        let remaining = quiet_until.saturating_duration_since(Instant::now());
                        if remaining.is_zero() {
                            break;
                        }
                        let (guard, _) = self.ready.wait_timeout(inner, remaining).unwrap();
                        inner = guard;
                    }
                    if !interrupted {
                        break;
                    }
                }
            }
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
                    entry.warming = true;
                    entry.hot = false;
                    entry.last_build_ms = None;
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
                    warming: true,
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
                cold_ms_hint: Option<u64>,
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
                        entry.warming = false;
                        entry.busy = false;
                    }
                    if let Some(cold_ms) = self.cold_ms_hint {
                        inner
                            .cold_build_ms
                            .entry(self.key.to_owned())
                            .or_insert(cold_ms);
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
                cold_ms_hint: None,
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

            // Spawn Node before syncing and waiting for deps snapshot so V8
            // initialization + build.ts import overlap with filesystem sync & snapshot.
            slot.reset_worker();
            let Ok(worker) = WorkerHandle::spawn(&slot.dir, &slot.src, &cache_root) else {
                return;
            };
            let mut worker_guard = WorkerGuard(Some(worker));
            if worker_guard.as_ref().unwrap().send_ping().is_err() {
                return;
            }

            let previous = std::mem::take(&mut slot.synced);
            let prev_meta = std::mem::take(&mut slot.synced_meta);
            let Ok((synced, synced_meta, _)) = sync_tree_with_meta(
                &snap_root,
                &slot.src,
                scope,
                &previous,
                Some(&prev_meta),
                true,
                keep_generated,
            ) else {
                slot.clear_sync_state();
                return;
            };
            slot.synced = synced;
            slot.synced_meta = synced_meta;
            slot.last_synced_snapshot = Some((snap_root.clone(), scope.cloned(), keep_generated));
            slot.last_deps_fp = Some((deps_env_key(options), deps_fp.clone()));
            slot.unbuilt = SyncChanges::default();
            if aborted() {
                return;
            }

            let deps_marker = slot.dir.join(".deps-ready");
            let symlink_marker = slot.dir.join(".deps-symlinked");
            let mut deps_ready = if let Some(cache_dir) =
                slot_deps_ready_kind(&cache_root, &slot.dir, &slot.src, &deps_fp)
            {
                slot.verified_deps = Some((deps_fp.clone(), cache_dir));
                true
            } else {
                false
            };
            if !deps_ready {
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
                if let Some(kind) = restore_deps_from_cache_or_peer(
                    &cache_root,
                    &ws_dir,
                    &slot.dir,
                    &slot.src,
                    &deps_fp,
                ) {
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
                    if deps_ready {
                        let cache_dir = (kind == DepsRestore::FromCache)
                            .then(|| deps_cache_dir(&cache_root, &deps_fp));
                        slot.verified_deps = Some((deps_fp.clone(), cache_dir));
                    }
                }
            }
            if !deps_ready || aborted() {
                return;
            }

            let worker_ref = worker_guard.as_ref().unwrap();
            let preload_started = Instant::now();
            let Ok(warm) =
                worker_ref.preload_sync(&slot.src, options, Duration::from_secs(30), aborted)
            else {
                return;
            };
            if aborted() {
                return;
            }
            slot.worker = worker_guard.take();
            slot.worker_clean = false;
            slot.last_signature = Some(worker_sig.clone());
            slot.unbuilt = SyncChanges::default();
            release.hot_update = Some((warm, warm.then_some(PRELOAD_HOT_ESTIMATE_MS)));
            if warm {
                release.cold_ms_hint = Some(preload_started.elapsed().as_millis() as u64);
            }
            if aborted() {
                slot.reset_worker();
                release.hot_update = Some((false, None));
                release.cold_ms_hint = None;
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
        self.ready.notify_all();
        self.snapshotting.1.notify_all();
        let warmups = std::mem::take(&mut self.inner.lock().unwrap().warmups);
        for handle in warmups {
            let _ = handle.join();
        }
        let (slots, snapshots, extra_warmups) = {
            let mut inner = self.inner.lock().unwrap();
            inner.installing_deps.clear();
            inner.hot_waiters.clear();
            inner.cold_build_ms.clear();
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
            let (any_warming, fast_hot_count, min_hot_ms, cold_ms) = {
                let cold_ms = inner.cold_build_ms.get(key).copied();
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
                let any_warming = list.iter().any(|e| e.busy && e.warming);
                let mut fast_hot_count = 0usize;
                let mut min_hot_ms = u64::MAX;
                for e in list.iter() {
                    if e.busy
                        && e.hot
                        && let Some(ms) = e.last_build_ms
                        && (ms <= FAST_HOT_BUILD_MS
                            || cold_ms.is_some_and(|cold| ms.saturating_mul(2) < cold))
                    {
                        fast_hot_count += 1;
                        min_hot_ms = min_hot_ms.min(ms);
                    }
                }
                (any_warming, fast_hot_count, min_hot_ms, cold_ms)
            };
            // Priority 2a: if any peer slot is actively warming (cold-task warmup or
            // `warmup_slots` preloading peer workers), wait on `self.ready` so builds
            // grab either a finishing hot slot or a newly-hot peer as soon as it lands.
            if any_warming {
                let remaining = WARMING_SLOT_WAIT_BUDGET.saturating_sub(wait_started.elapsed());
                if !remaining.is_zero() {
                    let (guard, _) = self.ready.wait_timeout(inner, remaining).unwrap();
                    inner = guard;
                    continue;
                }
            }
            // Priority 2b: when fast hot slots are busy and no peer slots are warming,
            // wait if our queued wave stays within an adaptive wait budget scaled to
            // this workspace's cold-build cost (clamped to 750..=1500 ms). Waiting on
            // hot slots beats cold-booting a 1.5-2s Storybook/Histoire worker even
            // under moderate host load, while fast Vite apps keep the tight 750 ms cap.
            if fast_hot_count > 0 {
                let budget_ms = cold_ms
                    .map(|c| {
                        (c.saturating_mul(65) / 100)
                            .clamp(HOT_SLOT_WAIT_MIN_MS, HOT_SLOT_WAIT_MAX_MS)
                    })
                    .unwrap_or(HOT_SLOT_WAIT_MIN_MS);
                let budget = Duration::from_millis(budget_ms);
                let existing_waiters = *inner.hot_waiters.get(key).unwrap_or(&0);
                let waves = (existing_waiters + 1).div_ceil(fast_hot_count);
                let projected_wait_ms = (waves as u64).saturating_mul(min_hot_ms);
                let remaining = budget.saturating_sub(wait_started.elapsed());
                if projected_wait_ms <= budget_ms && !remaining.is_zero() {
                    *inner.hot_waiters.entry(key.to_owned()).or_insert(0) += 1;
                    let (guard, _) = self.ready.wait_timeout(inner, remaining).unwrap();
                    inner = guard;
                    if let Some(count) = inner.hot_waiters.get_mut(key) {
                        *count = count.saturating_sub(1);
                        if *count == 0 {
                            inner.hot_waiters.remove(key);
                        }
                    }
                    continue;
                }
            }
            let list = inner.slots.entry(key.to_owned()).or_default();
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
        // Files that the project generates are in no snapshot.
        let keep_generated = req.options["previewSettings"]["prepare"].is_object();

        let (slot_idx, slot_arc) = self.acquire_slot(&cache_root, &ws_key, &ticket.cancel)?;
        struct Release<'a> {
            pool: &'a BuildPool,
            key: String,
            index: usize,
            hot_update: Option<(bool, Option<u64>)>,
            cold_ms_update: Option<(u64, bool)>,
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
                if let Some((cold_ms, skip_install)) = self.cold_ms_update {
                    if skip_install {
                        inner
                            .cold_build_ms
                            .entry(self.key.clone())
                            .and_modify(|prev| *prev = (*prev + cold_ms) / 2)
                            .or_insert(cold_ms);
                    } else {
                        inner
                            .cold_build_ms
                            .entry(self.key.clone())
                            .or_insert(cold_ms);
                    }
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
            cold_ms_update: None,
        };

        // `_release` is declared before `slot`, so `slot` is always unlocked
        // before `Release::drop` acquires `self.inner`.
        let mut slot = slot_arc.lock().unwrap();
        ticket.cancel.check()?;
        let is_static = req.options["staticPackage"] == true;
        // If no live worker is present yet (e.g. cold build beat warmup_cold_slot
        // or scaled out a fresh peer slot), start Node booting immediately so V8
        // startup and async `build.ts` import overlap with `sync_tree` and deps setup.
        if slot
            .worker
            .as_ref()
            .is_none_or(|w| w.closed.load(Ordering::SeqCst))
            && let Ok(handle) = WorkerHandle::spawn(&slot.dir, &slot.src, &cache_root)
        {
            let _ = handle.send_ping();
            slot.worker = Some(handle);
            slot.worker_clean = true;
            slot.last_signature = None;
        }
        let snap_root = req.snapshot.canonicalize()?;
        let same_immutable_snapshot =
            slot.last_synced_snapshot
                .as_ref()
                .is_some_and(|(prev_root, prev_scope, prev_keep)| {
                    prev_root == &snap_root
                        && prev_scope.as_ref() == req.scope
                        && *prev_keep == keep_generated
                })
                && slot.unbuilt.is_empty()
                && !slot.synced.is_empty()
                && slot.src.is_dir();
        let changes = if same_immutable_snapshot {
            SyncChanges::default()
        } else {
            let previous = std::mem::take(&mut slot.synced);
            let prev_meta = std::mem::take(&mut slot.synced_meta);
            match sync_tree_with_meta(
                &snap_root,
                &slot.src,
                req.scope,
                &previous,
                Some(&prev_meta),
                true,
                keep_generated,
            ) {
                Ok((synced, synced_meta, changes)) => {
                    slot.synced = synced;
                    slot.synced_meta = synced_meta;
                    slot.last_synced_snapshot =
                        Some((snap_root.clone(), req.scope.cloned(), keep_generated));
                    changes.after(std::mem::take(&mut slot.unbuilt))
                }
                Err(err) => {
                    // Some files may already be replaced. Start clean next time.
                    slot.reset_worker();
                    slot.clear_sync_state();
                    return Err(err);
                }
            }
        };
        slot.unbuilt = changes.clone();
        if let Err(err) = ticket.cancel.check() {
            slot.reset_worker();
            return Err(err);
        }

        // Reuse the cached dependency fingerprint whenever `sync_tree_with_meta`
        // confirmed no dependency/config files changed and env options match.
        let env_key = deps_env_key(req.options);
        let deps_fp = if !changes.all
            && !changes.config_changed
            && let Some((ref prev_env, ref prev_fp)) = slot.last_deps_fp
            && prev_env == &env_key
        {
            prev_fp.clone()
        } else {
            let fp = deps_fingerprint(&snap_root, req.scope, req.options)?;
            slot.last_deps_fp = Some((env_key, fp.clone()));
            fp
        };
        let worker_sig = worker_signature(&deps_fp, req.story, req.options);

        let deps_marker = slot.dir.join(".deps-ready");
        let symlink_marker = slot.dir.join(".deps-symlinked");
        let mut deps_ready = if is_static {
            false
        } else {
            let fast_ready = match slot.verified_deps.as_ref() {
                Some((prev_fp, None)) if prev_fp == &deps_fp => {
                    fs::read_to_string(&deps_marker).ok().as_deref() == Some(deps_fp.as_str())
                        && !symlink_marker.is_file()
                }
                Some((prev_fp, Some(cache_dir)))
                    if prev_fp == &deps_fp
                        && cache_dir.join(".ready").is_file()
                        && fs::read_to_string(&deps_marker).ok().as_deref()
                            == Some(deps_fp.as_str()) =>
                {
                    mark_used(cache_dir);
                    true
                }
                _ => false,
            };
            if fast_ready {
                true
            } else {
                slot.verified_deps = None;
                if let Some(cache_dir) =
                    slot_deps_ready_kind(&cache_root, &slot.dir, &slot.src, &deps_fp)
                {
                    slot.verified_deps = Some((deps_fp.clone(), cache_dir));
                    true
                } else {
                    false
                }
            }
        };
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
                let cache_dir =
                    (kind == DepsRestore::FromCache).then(|| deps_cache_dir(&cache_root, &deps_fp));
                slot.verified_deps = Some((deps_fp.clone(), cache_dir));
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
                            let cache_dir = (kind == DepsRestore::FromCache)
                                .then(|| deps_cache_dir(&cache_root, &deps_fp));
                            slot.verified_deps = Some((deps_fp.clone(), cache_dir));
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
            // An install replaces packages in place (and may write lockfiles in
            // `slot.src`). Force the next build to run `sync_tree` rather than
            // assuming `slot.src` still matches `last_synced_snapshot` verbatim.
            slot.last_synced_snapshot = None;
            slot.last_deps_fp = None;
            slot.verified_deps = None;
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
            let write_res = worker.write_json(&payload);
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

        if ticket.cancel.requested() {
            slot.reset_worker();
            slot.clear_sync_state();
            release.hot_update = Some((false, None));
            record_preview_exit(started, req.task_id, req.revision_id, false, Some("signal"));
            bail!(BuildCanceled);
        }

        let Some(mut msg) = result_msg else {
            let err = last_err.unwrap_or_else(|| anyhow::anyhow!("Adapter failed"));
            slot.reset_worker();
            slot.clear_sync_state();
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
                worker_ms.min(FRESH_HOT_ESTIMATE_MS)
            } else {
                worker_ms
            };
            release.hot_update = Some((true, Some(est_warm_ms)));
            if fresh_worker {
                release.cold_ms_update = Some((worker_ms, skip_install));
            }
            slot.last_signature = Some(worker_sig);
            slot.unbuilt = SyncChanges::default();
            if skip_install {
                slot.last_synced_snapshot = Some((snap_root, req.scope.cloned(), keep_generated));
            } else {
                slot.last_synced_snapshot = None;
            }
            if !is_static && !deps_ready {
                let _ = remove_if_exists(&symlink_marker);
                if fs::write(&deps_marker, &deps_fp).is_ok() {
                    slot.verified_deps = Some((deps_fp.clone(), None));
                }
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
                            let done = SnapDone {
                                state: snap_state,
                                fp: bg_fp.clone(),
                            };
                            let published =
                                snapshot_deps_to_cache_without_evict(&bg_cache, &bg_src, &bg_fp)
                                    .is_ok();
                            // Wake waiting peer warmups/builds immediately once `.ready`
                            // is published, before running LRU cache eviction.
                            drop(done);
                            if published {
                                evict_deps_cache(&bg_cache.join("deps"), &bg_fp);
                            }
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
                slot.clear_sync_state();
                release.hot_update = Some((false, None));
            } else {
                slot.last_synced_snapshot = None;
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

fn deps_env_key(options: &Value) -> String {
    let mut sha = Sha256::new();
    sha.update(b"deps-env-v1\0filters=");
    sha.update(options["workspaceFilters"].to_string().as_bytes());
    sha.update(b"\0package=");
    sha.update(options["package"].to_string().as_bytes());
    sha.update(b"\0static=");
    sha.update(options["staticPackage"].to_string().as_bytes());
    sha.update(b"\0path=");
    sha.update(std::env::var("PATH").unwrap_or_default().as_bytes());
    format!("{:x}", sha.finalize())
}

fn deps_fingerprint(snapshot: &Path, scope: Option<&Scope>, options: &Value) -> Result<String> {
    fn walk(cur_dir: &Path, rel: &Path, scope: Option<&Scope>, sha: &mut Sha256) -> Result<()> {
        let mut entries: Vec<(OsString, fs::FileType)> = Vec::new();
        for entry in fs::read_dir(cur_dir)? {
            let entry = entry?;
            entries.push((entry.file_name(), entry.file_type()?));
        }
        entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (name, ft) in entries {
            if ft.is_dir() {
                if name == "node_modules" || name == ".git" {
                    continue;
                }
                let path = rel.join(&name);
                if scope.is_some_and(|s| !s.includes(&path)) {
                    continue;
                }
                walk(&cur_dir.join(&name), &path, scope, sha)?;
            } else if ft.is_file()
                && let Some(s) = name.to_str()
                && is_deps_file(s)
            {
                let path = rel.join(&name);
                if scope.is_some_and(|s| !s.includes(&path)) {
                    continue;
                }
                sha.update(path.as_os_str().as_encoded_bytes());
                sha.update(b"\0");
                let bytes = fs::read(cur_dir.join(&name))?;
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

fn clone_symlink(src: &Path, dst: &Path, intra_root_check: Option<&Path>) -> Result<()> {
    let target = fs::read_link(src)?;
    if target.is_absolute() && intra_root_check.is_some_and(|root| target.starts_with(root)) {
        bail!(
            "Absolute intra-slot symlink in node_modules: {}",
            src.display()
        );
    }
    symlink(&target, dst)?;
    Ok(())
}

fn clone_file(src: &Path, dst: &Path) -> Result<()> {
    if fs::hard_link(src, dst).is_err() {
        fs::copy(src, dst)?;
    }
    Ok(())
}

fn clone_dir_rec(src: &Path, dst: &Path, intra_root_check: Option<&Path>) -> Result<()> {
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        let child_src = src.join(&name);
        let child_dst = dst.join(&name);
        let ft = entry.file_type()?;
        if ft.is_file() {
            clone_file(&child_src, &child_dst)?;
        } else if ft.is_dir() {
            fs::create_dir(&child_dst)?;
            clone_dir_rec(&child_src, &child_dst, intra_root_check)?;
        } else if ft.is_symlink() {
            clone_symlink(&child_src, &child_dst, intra_root_check)?;
        }
    }
    Ok(())
}

/// Fast parallel hardlink/symlink-preserving clone of a `node_modules` tree.
/// Uses `DirEntry::file_type()` (avoiding per-entry `lstat`), `fs::create_dir`,
/// and dynamic directory work-stealing across top-level packages, `@scope/*`,
/// `.pnpm/*`, and immediate package subdirectories so large packages never leave
/// a single-threaded straggler tail.
fn clone_node_modules_tree(src: &Path, dst: &Path, intra_root_check: Option<&Path>) -> Result<()> {
    fs::create_dir_all(dst)?;
    let mut initial_dirs: Vec<(PathBuf, PathBuf, u8)> = Vec::new();
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if is_skipped_nm_cache(&name) {
            continue;
        }
        let child_src = src.join(&name);
        let child_dst = dst.join(&name);
        let ft = entry.file_type()?;
        if ft.is_dir() {
            fs::create_dir(&child_dst)?;
            let expand_depth = if name == OsStr::new(".pnpm")
                || name.to_str().is_some_and(|s| s.starts_with('@'))
            {
                2
            } else {
                1
            };
            initial_dirs.push((child_src, child_dst, expand_depth));
        } else if ft.is_file() {
            clone_file(&child_src, &child_dst)?;
        } else if ft.is_symlink() {
            clone_symlink(&child_src, &child_dst, intra_root_check)?;
        }
    }
    if initial_dirs.is_empty() {
        return Ok(());
    }
    let workers = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8);
    if workers <= 1 {
        for (s, d, _) in &initial_dirs {
            clone_dir_rec(s, d, intra_root_check)?;
        }
        return Ok(());
    }

    let state = (Mutex::new((initial_dirs, 0usize)), Condvar::new());
    let aborted = AtomicBool::new(false);
    let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
    thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let (lock, cvar) = &state;
                loop {
                    let work = {
                        let mut guard = lock.lock().unwrap();
                        loop {
                            if aborted.load(Ordering::Relaxed) {
                                return;
                            }
                            if let Some(item) = guard.0.pop() {
                                guard.1 += 1;
                                break item;
                            }
                            if guard.1 == 0 {
                                cvar.notify_all();
                                return;
                            }
                            guard = cvar.wait(guard).unwrap();
                        }
                    };
                    let (cur_src, cur_dst, expand_depth) = work;
                    let mut sub_dirs: Vec<(PathBuf, PathBuf, u8)> = Vec::new();
                    let res = if expand_depth == 0 {
                        clone_dir_rec(&cur_src, &cur_dst, intra_root_check)
                    } else {
                        (|| -> Result<()> {
                            for entry in fs::read_dir(&cur_src)? {
                                if aborted.load(Ordering::Relaxed) {
                                    return Ok(());
                                }
                                let entry = entry?;
                                let name = entry.file_name();
                                let child_src = cur_src.join(&name);
                                let child_dst = cur_dst.join(&name);
                                let ft = entry.file_type()?;
                                if ft.is_file() {
                                    clone_file(&child_src, &child_dst)?;
                                } else if ft.is_dir() {
                                    fs::create_dir(&child_dst)?;
                                    sub_dirs.push((child_src, child_dst, expand_depth - 1));
                                } else if ft.is_symlink() {
                                    clone_symlink(&child_src, &child_dst, intra_root_check)?;
                                }
                            }
                            Ok(())
                        })()
                    };
                    if let Err(err) = res {
                        aborted.store(true, Ordering::Relaxed);
                        let mut err_guard = first_err.lock().unwrap();
                        if err_guard.is_none() {
                            *err_guard = Some(err);
                        }
                        let mut guard = lock.lock().unwrap();
                        guard.1 -= 1;
                        cvar.notify_all();
                        return;
                    }
                    let mut guard = lock.lock().unwrap();
                    let pushed = !sub_dirs.is_empty();
                    if pushed {
                        guard.0.extend(sub_dirs);
                    }
                    guard.1 -= 1;
                    if pushed || (guard.1 == 0 && guard.0.is_empty()) {
                        cvar.notify_all();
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
            fs::create_dir(&child_dst)?;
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
            fs::create_dir(&child_dst)?;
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
    let Ok(entries) = fs::read_dir(nm_dir) else {
        return CacheSymlinkState::None;
    };
    let deps_root = cache_root.join("deps");
    let expected_tree = deps_cache_dir(cache_root, deps_fp).join("tree");
    // Resolve absolute/canonical paths lazily only if an absolute symlink is seen,
    // avoiding `canonicalize()` syscalls on every warm build of real node_modules.
    let mut resolved: Option<(PathBuf, Option<PathBuf>, PathBuf, Option<PathBuf>)> = None;
    let mut check_link = |path: &Path| -> Option<CacheSymlinkState> {
        let target = fs::read_link(path).ok()?;
        if !target.is_absolute() {
            return None;
        }
        let (deps_root_abs, deps_root_canon, expected_tree_abs, expected_tree_canon) = resolved
            .get_or_insert_with(|| {
                let cwd = if deps_root.is_absolute() && expected_tree.is_absolute() {
                    None
                } else {
                    std::env::current_dir().ok()
                };
                let deps_abs = if deps_root.is_absolute() {
                    deps_root.clone()
                } else {
                    cwd.as_ref()
                        .map(|c| c.join(&deps_root))
                        .unwrap_or_else(|| deps_root.clone())
                };
                let exp_abs = if expected_tree.is_absolute() {
                    expected_tree.clone()
                } else {
                    cwd.as_ref()
                        .map(|c| c.join(&expected_tree))
                        .unwrap_or_else(|| expected_tree.clone())
                };
                (
                    deps_abs,
                    deps_root.canonicalize().ok(),
                    exp_abs,
                    expected_tree.canonicalize().ok(),
                )
            });
        let under_deps = target.starts_with(deps_root_abs)
            || deps_root_canon
                .as_deref()
                .is_some_and(|c| target.starts_with(c));
        if !under_deps {
            return None;
        }
        let under_expected = target.starts_with(expected_tree_abs)
            || expected_tree_canon
                .as_deref()
                .is_some_and(|c| target.starts_with(c));
        if under_expected && target.exists() {
            Some(CacheSymlinkState::Intact)
        } else {
            Some(CacheSymlinkState::Broken)
        }
    };

    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            if let Some(state) = check_link(&entry.path()) {
                return state;
            }
        } else if ft.is_dir()
            && entry
                .file_name()
                .to_str()
                .is_some_and(|s| s.starts_with('@'))
        {
            let Ok(subs) = fs::read_dir(entry.path()) else {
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

fn slot_deps_ready_kind(
    cache_root: &Path,
    slot_dir: &Path,
    slot_src: &Path,
    deps_fp: &str,
) -> Option<Option<PathBuf>> {
    if fs::read_to_string(slot_dir.join(".deps-ready"))
        .ok()
        .as_deref()
        != Some(deps_fp)
    {
        return None;
    }
    let symlink_marker = slot_dir.join(".deps-symlinked");
    if symlink_marker.is_file() {
        if fs::read_to_string(&symlink_marker).ok().as_deref() != Some(deps_fp) {
            return None;
        }
        if !has_cached_deps(cache_root, deps_fp) {
            return None;
        }
        let cache_dir = deps_cache_dir(cache_root, deps_fp);
        let raw = fs::read(cache_dir.join("dirs.json")).ok()?;
        let dirs = serde_json::from_slice::<Vec<String>>(&raw).ok()?;
        for rel in &dirs {
            let nm_dir = slot_src.join(rel);
            if !nm_dir.is_dir()
                || inspect_nm_cache_symlinks(&nm_dir, cache_root, deps_fp)
                    == CacheSymlinkState::Broken
            {
                return None;
            }
        }
        mark_used(&cache_dir);
        return Some(Some(cache_dir));
    }
    let root_nm = slot_src.join("node_modules");
    if root_nm.is_dir() {
        match inspect_nm_cache_symlinks(&root_nm, cache_root, deps_fp) {
            CacheSymlinkState::Broken => return None,
            CacheSymlinkState::Intact => {
                if !has_cached_deps(cache_root, deps_fp) {
                    return None;
                }
                let cache_dir = deps_cache_dir(cache_root, deps_fp);
                mark_used(&cache_dir);
                return Some(Some(cache_dir));
            }
            CacheSymlinkState::None => {}
        }
    }
    Some(None)
}

fn slot_deps_ready(cache_root: &Path, slot_dir: &Path, slot_src: &Path, deps_fp: &str) -> bool {
    slot_deps_ready_kind(cache_root, slot_dir, slot_src, deps_fp).is_some()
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

fn snapshot_deps_to_cache_without_evict(
    cache_root: &Path,
    slot_src: &Path,
    deps_fp: &str,
) -> Result<()> {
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
    Ok(())
}

#[cfg_attr(not(test), allow(dead_code))]
fn snapshot_deps_to_cache(cache_root: &Path, slot_src: &Path, deps_fp: &str) -> Result<()> {
    snapshot_deps_to_cache_without_evict(cache_root, slot_src, deps_fp)?;
    evict_deps_cache(&cache_root.join("deps"), deps_fp);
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
    dst_exists: bool,
    prev_file_meta: Option<SyncedFileMeta>,
}

fn sync_one_file(
    task: &FileSyncTask,
    cur_src_root_ino: (u64, u64),
    immutable_snapshots: bool,
) -> Result<(bool, SyncedFileMeta)> {
    let src_meta = fs::symlink_metadata(&task.src_path)?;
    let src_key = SrcInodeKey::from_meta(&src_meta);
    if !task.dst_exists {
        crate::source::independent_copy_with_meta(&task.src_path, &task.dst_path, Some(&src_meta))?;
        let dst_meta = fs::symlink_metadata(&task.dst_path)?;
        return Ok((
            true,
            SyncedFileMeta {
                src_root_ino: cur_src_root_ino,
                src: src_key,
                dst: crate::source::FileMetaKey::from_meta(&dst_meta),
            },
        ));
    }
    let src_len = src_meta.len();
    let src_mode = src_key.mode;
    // Compare content, with an inode+metadata fast path across distinct
    // immutable sealed snapshots where unchanged files share the exact same
    // hardlinked source inode and the destination file's FileMetaKey is untouched.
    match fs::symlink_metadata(&task.dst_path) {
        Ok(dst) => {
            if dst.is_file()
                && dst.len() == src_len
                && (dst.permissions().mode() & 0o777) == src_mode
            {
                let dst_key = crate::source::FileMetaKey::from_meta(&dst);
                let inode_fast_match = immutable_snapshots
                    && task.prev_file_meta.is_some_and(|prev| {
                        prev.src_root_ino != cur_src_root_ino
                            && prev.src == src_key
                            && prev.dst == dst_key
                    });
                if inode_fast_match
                    || src_len == 0
                    || crate::source::same_bytes(&task.src_path, &task.dst_path)?
                {
                    return Ok((
                        false,
                        SyncedFileMeta {
                            src_root_ino: cur_src_root_ino,
                            src: src_key,
                            dst: dst_key,
                        },
                    ));
                }
            }
            if dst.is_dir() {
                fs::remove_dir_all(&task.dst_path)?;
            } else {
                fs::remove_file(&task.dst_path)?;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    crate::source::independent_copy_with_meta(&task.src_path, &task.dst_path, Some(&src_meta))?;
    let dst_meta = fs::symlink_metadata(&task.dst_path)?;
    Ok((
        true,
        SyncedFileMeta {
            src_root_ino: cur_src_root_ino,
            src: src_key,
            dst: crate::source::FileMetaKey::from_meta(&dst_meta),
        },
    ))
}

#[cfg_attr(not(test), allow(dead_code))]
fn sync_tree(
    src_root: &Path,
    dst_root: &Path,
    scope: Option<&Scope>,
    prev: &HashSet<PathBuf>,
    keep_generated: bool,
) -> Result<(HashSet<PathBuf>, SyncChanges)> {
    let (synced, _, changes) =
        sync_tree_with_meta(src_root, dst_root, scope, prev, None, false, keep_generated)?;
    Ok((synced, changes))
}

fn sync_tree_with_meta(
    src_root: &Path,
    dst_root: &Path,
    scope: Option<&Scope>,
    prev: &HashSet<PathBuf>,
    prev_meta: Option<&HashMap<PathBuf, SyncedFileMeta>>,
    immutable_snapshots: bool,
    keep_generated: bool,
) -> Result<(
    HashSet<PathBuf>,
    HashMap<PathBuf, SyncedFileMeta>,
    SyncChanges,
)> {
    use std::os::unix::fs::MetadataExt;
    let src_root_meta = fs::symlink_metadata(src_root)?;
    let cur_src_root_ino = (src_root_meta.dev(), src_root_meta.ino());
    let mut new_synced = HashSet::with_capacity(prev.len().max(64));
    let mut new_meta = HashMap::with_capacity(prev.len().max(64));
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
        prev_meta: Option<&HashMap<PathBuf, SyncedFileMeta>>,
        new_synced: &mut HashSet<PathBuf>,
        changed: &mut Vec<String>,
        deleted: &mut Vec<String>,
        config_changed: &mut bool,
        file_tasks: &mut Vec<FileSyncTask>,
        keep_generated: bool,
    ) -> Result<()> {
        let src_dir = src_root.join(rel);
        let dst_dir = dst_root.join(rel);

        let mut src_entries: Vec<(OsString, fs::FileType)> = Vec::new();
        for entry in fs::read_dir(&src_dir)? {
            let entry = entry?;
            let fname = entry.file_name();
            let path = rel.join(&fname);
            if scope.is_some_and(|s| !s.includes(&path)) {
                continue;
            }
            crate::source::check_path(&path)?;
            src_entries.push((fname, entry.file_type()?));
        }
        src_entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));

        // Read dst_dir directly; only create it when missing (skipping both
        // `create_dir_all` on warm builds and `read_dir` on fresh directories).
        let mut dst_existing: HashMap<OsString, bool> = HashMap::with_capacity(src_entries.len());
        match fs::read_dir(&dst_dir) {
            Ok(entries) => {
                // Remove any files or dirs in dst_dir that are not in the projected snapshot
                // (preserving installed node_modules and bundler caches).
                for entry in entries {
                    let entry = entry?;
                    let fname = entry.file_name();
                    let is_dir = entry.file_type()?.is_dir();
                    if src_entries
                        .binary_search_by(|(name, _)| name.cmp(&fname))
                        .is_ok()
                    {
                        dst_existing.insert(fname, is_dir);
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
                    if is_dir {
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
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir_all(&dst_dir)?;
            }
            Err(e) => return Err(e.into()),
        }

        for (fname, src_ft) in src_entries {
            let rel_path = rel.join(&fname);
            let src_path = src_dir.join(&fname);
            let dst_path = dst_dir.join(&fname);
            let dst_state = dst_existing.get(&fname).copied();
            if src_ft.is_dir() {
                if dst_state == Some(false) {
                    fs::remove_file(&dst_path)?;
                }
                visit(
                    src_root,
                    dst_root,
                    &rel_path,
                    scope,
                    prev,
                    prev_meta,
                    new_synced,
                    changed,
                    deleted,
                    config_changed,
                    file_tasks,
                    keep_generated,
                )?;
                continue;
            }

            if src_ft.is_symlink() {
                let link = fs::read_link(&src_path)?;
                ensure!(
                    link.is_relative() && src_path.canonicalize()?.starts_with(src_root),
                    "Link escapes the checkout: {}",
                    rel_path.display()
                );
                let link_changed = match dst_state {
                    None => {
                        symlink(&link, &dst_path)?;
                        true
                    }
                    Some(is_dir) => {
                        if fs::read_link(&dst_path).ok().as_ref() != Some(&link) {
                            if is_dir {
                                fs::remove_dir_all(&dst_path)?;
                            } else {
                                fs::remove_file(&dst_path)?;
                            }
                            symlink(&link, &dst_path)?;
                            true
                        } else {
                            false
                        }
                    }
                };
                if link_changed {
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
                src_ft.is_file(),
                "Expected a regular file: {}",
                src_path.display()
            );
            let prev_file_meta = prev_meta.and_then(|m| m.get(&rel_path).copied());
            new_synced.insert(rel_path.clone());
            file_tasks.push(FileSyncTask {
                rel_path,
                src_path,
                dst_path,
                dst_exists: dst_state.is_some(),
                prev_file_meta,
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
        prev_meta,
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
            let (file_changed, meta) = sync_one_file(task, cur_src_root_ino, immutable_snapshots)?;
            new_meta.insert(task.rel_path.clone(), meta);
            if file_changed {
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
        let outcomes: Mutex<Vec<(usize, bool, SyncedFileMeta)>> =
            Mutex::new(Vec::with_capacity(file_tasks.len()));
        let next = AtomicUsize::new(0);
        let aborted = AtomicBool::new(false);
        let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
        thread::scope(|scope| {
            let outcomes = &outcomes;
            let file_tasks = &file_tasks;
            let next = &next;
            let aborted = &aborted;
            let first_err = &first_err;
            for _ in 0..workers {
                scope.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        if aborted.load(Ordering::Relaxed) {
                            break;
                        }
                        let idx = next.fetch_add(1, Ordering::Relaxed);
                        if idx >= file_tasks.len() {
                            break;
                        }
                        match sync_one_file(&file_tasks[idx], cur_src_root_ino, immutable_snapshots)
                        {
                            Ok((file_changed, meta)) => local.push((idx, file_changed, meta)),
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
                    if !local.is_empty() {
                        outcomes.lock().unwrap().extend(local);
                    }
                });
            }
        });
        if let Some(err) = first_err.into_inner().unwrap() {
            return Err(err);
        }
        let mut results = outcomes.into_inner().unwrap();
        results.sort_unstable_by_key(|(idx, _, _)| *idx);
        for (idx, file_changed, meta) in results {
            let task = &file_tasks[idx];
            new_meta.insert(task.rel_path.clone(), meta);
            if file_changed {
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
        new_meta,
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
            self.cold_build_ms.remove(&name);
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
        // Expanding from 3 to 4 slots must warm slot-3 rather than short-circuiting.
        pool.warmup_slots(&home, &checkout, &snapshot, None, "auto", &options, 4);
        {
            let inner = pool.inner.lock().unwrap();
            let list = inner.slots.get(&ws_key).unwrap();
            assert_eq!(list.len(), 4);
            let slot3 = list[3].slot.lock().unwrap();
            assert!(slot_deps_ready(&cache, &slot3.dir, &slot3.src, &deps_fp));
            assert!(slot3.worker.is_some());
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

    #[test]
    fn snapshot_deps_parallel_clones_pnpm_scoped_deep_trees_and_rejects_intra_slot_links() {
        use std::os::unix::fs::MetadataExt;
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        let slot_src = tmp.path().join("ws/slot-0/src");
        let nm = slot_src.join("node_modules");

        // Build a large synthetic node_modules tree exercising @scope/*, .pnpm/*,
        // deep nested subdirs, hardlinks, relative symlinks, and skipped bundler caches.
        for i in 0..24 {
            let pkg = nm.join(format!("pkg-{i:02}/dist/chunks"));
            fs::create_dir_all(&pkg).unwrap();
            fs::write(pkg.join("index.js"), format!("export const p = {i}\n")).unwrap();
        }
        for i in 0..12 {
            let scoped = nm.join(format!("@ui/comp-{i:02}/esm"));
            fs::create_dir_all(&scoped).unwrap();
            fs::write(scoped.join("mod.js"), format!("export const s = {i}\n")).unwrap();
        }
        for i in 0..8 {
            let pnpm_pkg = nm.join(format!(".pnpm/dep-{i}@1.0.0/node_modules/dep-{i}/lib"));
            fs::create_dir_all(&pnpm_pkg).unwrap();
            fs::write(pnpm_pkg.join("entry.js"), format!("export const d = {i}\n")).unwrap();
        }
        fs::create_dir_all(nm.join(".vite")).unwrap();
        fs::write(nm.join(".vite/skip.js"), "ignored").unwrap();
        fs::create_dir_all(nm.join(".bin")).unwrap();
        symlink("../pkg-00/dist/chunks/index.js", nm.join(".bin/pkg0")).unwrap();

        snapshot_deps_to_cache(&cache, &slot_src, "fp-parallel").unwrap();
        assert!(has_cached_deps(&cache, "fp-parallel"));

        let tree_nm = deps_cache_dir(&cache, "fp-parallel").join("tree/node_modules");
        assert!(!tree_nm.join(".vite").exists());
        assert_eq!(
            fs::read_link(tree_nm.join(".bin/pkg0")).unwrap(),
            PathBuf::from("../pkg-00/dist/chunks/index.js")
        );
        // Hardlink preservation across top-level, @scope, and .pnpm trees.
        assert_eq!(
            fs::metadata(nm.join("pkg-23/dist/chunks/index.js"))
                .unwrap()
                .ino(),
            fs::metadata(tree_nm.join("pkg-23/dist/chunks/index.js"))
                .unwrap()
                .ino(),
        );
        assert_eq!(
            fs::metadata(nm.join("@ui/comp-11/esm/mod.js"))
                .unwrap()
                .ino(),
            fs::metadata(tree_nm.join("@ui/comp-11/esm/mod.js"))
                .unwrap()
                .ino(),
        );
        assert_eq!(
            fs::metadata(nm.join(".pnpm/dep-7@1.0.0/node_modules/dep-7/lib/entry.js"))
                .unwrap()
                .ino(),
            fs::metadata(tree_nm.join(".pnpm/dep-7@1.0.0/node_modules/dep-7/lib/entry.js"))
                .unwrap()
                .ino(),
        );

        // Absolute intra-slot symlink must still be rejected cleanly under parallel workers.
        let bad_slot = tmp.path().join("ws/slot-bad/src");
        fs::create_dir_all(bad_slot.join("node_modules/bad-pkg")).unwrap();
        fs::write(bad_slot.join("local.js"), "local").unwrap();
        let bad_abs = bad_slot.canonicalize().unwrap().join("local.js");
        symlink(&bad_abs, bad_slot.join("node_modules/bad-pkg/link.js")).unwrap();
        let err = snapshot_deps_to_cache(&cache, &bad_slot, "fp-bad").unwrap_err();
        assert!(err.to_string().contains("Absolute intra-slot symlink"));
        assert!(!has_cached_deps(&cache, "fp-bad"));
    }

    #[test]
    fn acquire_slot_distributes_hot_peers_waits_for_warming_and_scales_slow_bursts() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        let pool = BuildPool::default();
        let ws_dir = cache.join("workspaces/hot-key");
        fs::create_dir_all(&ws_dir).unwrap();

        // Case 1: 4 idle hot slots -> 4 concurrent acquisitions distribute across slots 0..3.
        {
            let mut inner = pool.inner.lock().unwrap();
            let list = inner.slots.entry("hot-key".to_owned()).or_default();
            for i in 0..4 {
                let dir = ws_dir.join(format!("slot-{i}"));
                fs::create_dir_all(dir.join("src")).unwrap();
                list.push(SlotEntry {
                    busy: false,
                    hot: true,
                    warming: false,
                    last_build_ms: Some(40 + i as u64 * 10),
                    slot: Arc::new(Mutex::new(Slot::new(dir))),
                });
            }
        }
        let ticket = pool.ticket("par-4");
        let mut acquired = Vec::new();
        for _ in 0..4 {
            let (idx, _) = pool
                .acquire_slot(&cache, "hot-key", &ticket.cancel)
                .unwrap();
            acquired.push(idx);
        }
        assert_eq!(acquired, vec![0, 1, 2, 3]);
        drop(ticket);

        // Case 2: slot-0 hot & busy, slot-1..2 actively warming -> waiter grabs newly-hot
        // peer slot-1 as soon as warming completes instead of creating a cold slot.
        let warm_key = "warm-key";
        let warm_ws = cache.join("workspaces").join(warm_key);
        fs::create_dir_all(&warm_ws).unwrap();
        {
            let mut inner = pool.inner.lock().unwrap();
            let list = inner.slots.entry(warm_key.to_owned()).or_default();
            for i in 0..3 {
                let dir = warm_ws.join(format!("slot-{i}"));
                fs::create_dir_all(dir.join("src")).unwrap();
                list.push(SlotEntry {
                    busy: true,
                    hot: i == 0,
                    warming: i > 0,
                    last_build_ms: (i == 0).then_some(150),
                    slot: Arc::new(Mutex::new(Slot::new(dir))),
                });
            }
        }
        let t_warm = pool.ticket("wait-warm");
        let got_idx = thread::scope(|s| {
            let handle = s.spawn(|| {
                pool.acquire_slot(&cache, warm_key, &t_warm.cancel)
                    .unwrap()
                    .0
            });
            thread::sleep(Duration::from_millis(25));
            {
                let mut inner = pool.inner.lock().unwrap();
                let list = inner.slots.get_mut(warm_key).unwrap();
                // Still only 3 slots: waiter did not scale a 4th cold slot while peers warmed.
                assert_eq!(list.len(), 3);
                list[1].warming = false;
                list[1].hot = true;
                list[1].last_build_ms = Some(PRELOAD_HOT_ESTIMATE_MS);
                list[1].busy = false;
            }
            pool.ready.notify_all();
            handle.join().unwrap()
        });
        assert_eq!(got_idx, 1);
        drop(t_warm);

        // Case 3: sole hot slot with 260ms build time and NO warming peers ->
        // first two waiters stay within HOT_SLOT_WAIT_BUDGET (260ms, 520ms <= 750ms)
        // while the third waiter (780ms > 750ms) scales out to slot-1.
        let scale_key = "scale-key";
        let scale_ws = cache.join("workspaces").join(scale_key);
        fs::create_dir_all(scale_ws.join("slot-0/src")).unwrap();
        {
            let mut inner = pool.inner.lock().unwrap();
            inner
                .slots
                .entry(scale_key.to_owned())
                .or_default()
                .push(SlotEntry {
                    busy: true,
                    hot: true,
                    warming: false,
                    last_build_ms: Some(260),
                    slot: Arc::new(Mutex::new(Slot::new(scale_ws.join("slot-0")))),
                });
        }
        let t1 = pool.ticket("w1");
        let t2 = pool.ticket("w2");
        let t3 = pool.ticket("w3");
        let (idx1, idx2, idx3) = thread::scope(|s| {
            let h1 = s.spawn(|| pool.acquire_slot(&cache, scale_key, &t1.cancel).unwrap().0);
            let h2 = s.spawn(|| pool.acquire_slot(&cache, scale_key, &t2.cancel).unwrap().0);
            // Wait until w1 and w2 both enter hot_waiters.
            for _ in 0..100 {
                if *pool
                    .inner
                    .lock()
                    .unwrap()
                    .hot_waiters
                    .get(scale_key)
                    .unwrap_or(&0)
                    >= 2
                {
                    break;
                }
                thread::sleep(Duration::from_millis(2));
            }
            let h3 = s.spawn(|| pool.acquire_slot(&cache, scale_key, &t3.cancel).unwrap().0);
            // w3 (3 * 260 = 780ms > 750ms) must scale out quickly to slot-1.
            let idx3 = h3.join().unwrap();
            assert_eq!(idx3, 1);
            // Release slot-0 twice so w1 and w2 acquire hot slot-0.
            {
                let mut inner = pool.inner.lock().unwrap();
                inner.slots.get_mut(scale_key).unwrap()[0].busy = false;
            }
            pool.ready.notify_all();
            let mut acquired_one = false;
            for _ in 0..100 {
                let busy = pool.inner.lock().unwrap().slots.get(scale_key).unwrap()[0].busy;
                if busy {
                    acquired_one = true;
                    break;
                }
                thread::sleep(Duration::from_millis(2));
            }
            assert!(acquired_one);
            {
                let mut inner = pool.inner.lock().unwrap();
                inner.slots.get_mut(scale_key).unwrap()[0].busy = false;
            }
            pool.ready.notify_all();
            let idx1 = h1.join().unwrap();
            let idx2 = h2.join().unwrap();
            (idx1, idx2, idx3)
        });
        assert_eq!((idx1, idx2, idx3), (0, 0, 1));
        assert!(pool.inner.lock().unwrap().hot_waiters.is_empty());
        drop(t1);
        drop(t2);
        drop(t3);
    }

    #[test]
    fn warmup_slots_waits_for_in_flight_deps_snapshot_and_clears_warming_flag() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let cache = home.join("cache");
        let checkout = tmp.path().join("repo");
        let snapshot = tmp.path().join("snap");
        fs::create_dir_all(snapshot.join("src")).unwrap();
        fs::write(snapshot.join("package.json"), r#"{"name":"snap-demo"}"#).unwrap();
        fs::write(snapshot.join("src/App.jsx"), "export default 1\n").unwrap();

        let donor = tmp.path().join("donor");
        fs::create_dir_all(donor.join("node_modules/react")).unwrap();
        fs::write(donor.join("node_modules/react/index.js"), "export {}\n").unwrap();

        let options = json!({"explorer": "app"});
        let ws_key = workspace_key(&checkout, None, &options);
        let deps_fp = deps_fingerprint(&snapshot, None, &options).unwrap();

        let pool = BuildPool::default();
        // Simulate an in-flight deps-snapshot from cold build #1.
        pool.snapshotting.0.lock().unwrap().insert(deps_fp.clone());

        thread::scope(|s| {
            let warm_handle = s.spawn(|| {
                pool.warmup_slots(&home, &checkout, &snapshot, None, "auto", &options, 2);
            });
            // Wait briefly so warmup_slots registers the warming slots before snapshot finishes.
            let mut saw_warming = false;
            for _ in 0..100 {
                if pool
                    .inner
                    .lock()
                    .unwrap()
                    .slots
                    .get(&ws_key)
                    .is_some_and(|list| list.len() == 2 && list.iter().all(|e| e.warming && e.busy))
                {
                    saw_warming = true;
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
            assert!(
                saw_warming,
                "warmup_slots should mark created slots warming=true while awaiting snapshot"
            );

            // Publish the deps cache and wake wait_deps_snapshot.
            snapshot_deps_to_cache(&cache, &donor, &deps_fp).unwrap();
            pool.snapshotting.0.lock().unwrap().remove(&deps_fp);
            pool.snapshotting.1.notify_all();
            warm_handle.join().unwrap();
        });

        {
            let inner = pool.inner.lock().unwrap();
            let list = inner.slots.get(&ws_key).unwrap();
            assert_eq!(list.len(), 2);
            for entry in list {
                assert!(!entry.busy);
                assert!(!entry.warming);
                let slot = entry.slot.lock().unwrap();
                assert!(slot_deps_ready(&cache, &slot.dir, &slot.src, &deps_fp));
                assert!(slot.worker.is_some());
            }
        }
        pool.clear();
    }

    #[test]
    fn acquire_slot_waits_on_loaded_hot_slot_using_adaptive_cold_budget() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        let pool = BuildPool::default();

        // Case A: Histoire-like workspace under load — busy hot slot took 350ms
        // (> old 280ms cutoff) and cold build took 1800ms -> adaptive budget is
        // 1800 * 65 / 100 = 1170ms. Three queued builds (projected 350, 700,
        // 1050ms <= 1170ms) must all wait on hot slot-0 instead of cold-booting peers.
        let hist_key = "hist-loaded";
        let hist_ws = cache.join("workspaces").join(hist_key);
        fs::create_dir_all(hist_ws.join("slot-0/src")).unwrap();
        {
            let mut inner = pool.inner.lock().unwrap();
            inner.cold_build_ms.insert(hist_key.to_owned(), 1800);
            inner
                .slots
                .entry(hist_key.to_owned())
                .or_default()
                .push(SlotEntry {
                    busy: true,
                    hot: true,
                    warming: false,
                    last_build_ms: Some(350),
                    slot: Arc::new(Mutex::new(Slot::new(hist_ws.join("slot-0")))),
                });
        }
        let t1 = pool.ticket("h1");
        let t2 = pool.ticket("h2");
        let t3 = pool.ticket("h3");
        let wait_until = |cond: &dyn Fn() -> bool| {
            let deadline = Instant::now() + Duration::from_secs(5);
            while !cond() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(2));
            }
        };
        let acquired = thread::scope(|s| {
            let h1 = s.spawn(|| pool.acquire_slot(&cache, hist_key, &t1.cancel).unwrap().0);
            let h2 = s.spawn(|| pool.acquire_slot(&cache, hist_key, &t2.cancel).unwrap().0);
            let h3 = s.spawn(|| pool.acquire_slot(&cache, hist_key, &t3.cancel).unwrap().0);
            wait_until(&|| {
                *pool
                    .inner
                    .lock()
                    .unwrap()
                    .hot_waiters
                    .get(hist_key)
                    .unwrap_or(&0)
                    >= 3
            });
            let (slot_count, waiters) = {
                let inner = pool.inner.lock().unwrap();
                (
                    inner.slots.get(hist_key).unwrap().len(),
                    *inner.hot_waiters.get(hist_key).unwrap_or(&0),
                )
            };
            assert_eq!(
                slot_count, 1,
                "waiters must not spawn cold peers while hot slot beats cold budget"
            );
            assert_eq!(waiters, 3);
            for _ in 0..3 {
                {
                    let mut inner = pool.inner.lock().unwrap();
                    inner.slots.get_mut(hist_key).unwrap()[0].busy = false;
                }
                pool.ready.notify_all();
                wait_until(&|| pool.inner.lock().unwrap().slots.get(hist_key).unwrap()[0].busy);
            }
            vec![h1.join().unwrap(), h2.join().unwrap(), h3.join().unwrap()]
        });
        assert_eq!(acquired, vec![0, 0, 0]);
        assert!(pool.inner.lock().unwrap().hot_waiters.is_empty());
        drop((t1, t2, t3));

        // Case B: relative check (`ms * 2 < cold_ms`) above the 650ms floor —
        // last_build_ms = 700, cold_build_ms = 2000 -> budget = 1300ms.
        // Waiter 1 (700 <= 1300) waits on slot-0; Waiter 2 (1400 > 1300) scales to slot-1.
        let rel_key = "heavy-relative";
        let rel_ws = cache.join("workspaces").join(rel_key);
        fs::create_dir_all(rel_ws.join("slot-0/src")).unwrap();
        {
            let mut inner = pool.inner.lock().unwrap();
            inner.cold_build_ms.insert(rel_key.to_owned(), 2000);
            inner
                .slots
                .entry(rel_key.to_owned())
                .or_default()
                .push(SlotEntry {
                    busy: true,
                    hot: true,
                    warming: false,
                    last_build_ms: Some(700),
                    slot: Arc::new(Mutex::new(Slot::new(rel_ws.join("slot-0")))),
                });
        }
        let r1 = pool.ticket("r1");
        let r2 = pool.ticket("r2");
        let (r_idx1, r_idx2) = thread::scope(|s| {
            let h1 = s.spawn(|| pool.acquire_slot(&cache, rel_key, &r1.cancel).unwrap().0);
            wait_until(&|| {
                *pool
                    .inner
                    .lock()
                    .unwrap()
                    .hot_waiters
                    .get(rel_key)
                    .unwrap_or(&0)
                    >= 1
            });
            let h2 = s.spawn(|| pool.acquire_slot(&cache, rel_key, &r2.cancel).unwrap().0);
            let idx2 = h2.join().unwrap();
            assert_eq!(idx2, 1);
            {
                let mut inner = pool.inner.lock().unwrap();
                inner.slots.get_mut(rel_key).unwrap()[0].busy = false;
            }
            pool.ready.notify_all();
            (h1.join().unwrap(), idx2)
        });
        assert_eq!((r_idx1, r_idx2), (0, 1));
        drop((r1, r2));

        // Case C: fast Vite app (cold_build_ms = 450) clamps budget at 750ms.
        // last_build_ms = 400 -> Waiter 1 (400 <= 750) waits, Waiter 2 (800 > 750) scales.
        let vite_key = "fast-vite";
        let vite_ws = cache.join("workspaces").join(vite_key);
        fs::create_dir_all(vite_ws.join("slot-0/src")).unwrap();
        {
            let mut inner = pool.inner.lock().unwrap();
            inner.cold_build_ms.insert(vite_key.to_owned(), 450);
            inner
                .slots
                .entry(vite_key.to_owned())
                .or_default()
                .push(SlotEntry {
                    busy: true,
                    hot: true,
                    warming: false,
                    last_build_ms: Some(400),
                    slot: Arc::new(Mutex::new(Slot::new(vite_ws.join("slot-0")))),
                });
        }
        let v1 = pool.ticket("v1");
        let v2 = pool.ticket("v2");
        let (v_idx1, v_idx2) = thread::scope(|s| {
            let h1 = s.spawn(|| pool.acquire_slot(&cache, vite_key, &v1.cancel).unwrap().0);
            wait_until(&|| {
                *pool
                    .inner
                    .lock()
                    .unwrap()
                    .hot_waiters
                    .get(vite_key)
                    .unwrap_or(&0)
                    >= 1
            });
            let h2 = s.spawn(|| pool.acquire_slot(&cache, vite_key, &v2.cancel).unwrap().0);
            let idx2 = h2.join().unwrap();
            assert_eq!(idx2, 1);
            {
                let mut inner = pool.inner.lock().unwrap();
                inner.slots.get_mut(vite_key).unwrap()[0].busy = false;
            }
            pool.ready.notify_all();
            (h1.join().unwrap(), idx2)
        });
        assert_eq!((v_idx1, v_idx2), (0, 1));
        drop((v1, v2));
        pool.clear();
        assert!(pool.inner.lock().unwrap().cold_build_ms.is_empty());
    }

    #[test]
    fn sync_tree_with_meta_fast_paths_hardlinked_snapshots_and_detects_dst_or_edit_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let snap1 = tmp.path().join("snap1");
        let snap2 = tmp.path().join("snap2");
        let snap3 = tmp.path().join("snap3");
        let dst = tmp.path().join("slot");
        fs::create_dir_all(snap1.join("src")).unwrap();
        fs::create_dir_all(snap2.join("src")).unwrap();
        fs::create_dir_all(snap3.join("src")).unwrap();

        fs::write(snap1.join("package.json"), r#"{"name":"demo"}"#).unwrap();
        fs::write(snap1.join("src/Keep.jsx"), "export const keep = 1\n").unwrap();
        fs::write(snap1.join("src/Edit.jsx"), "export const edit = 1\n").unwrap();

        // Sync snapshot 1 (like warmup_cold_slot syncing rev0/source).
        let (s1, m1, c1) =
            sync_tree_with_meta(&snap1, &dst, None, &HashSet::new(), None, true, false).unwrap();
        assert!(c1.all);
        assert_eq!(m1.len(), 3);

        // Snapshot 2 hardlinks unchanged files from snap1 and writes a new inode for Edit.jsx.
        fs::hard_link(snap1.join("package.json"), snap2.join("package.json")).unwrap();
        fs::hard_link(snap1.join("src/Keep.jsx"), snap2.join("src/Keep.jsx")).unwrap();
        fs::write(snap2.join("src/Edit.jsx"), "export const edit = 2\n").unwrap();

        let (s2, m2, c2) =
            sync_tree_with_meta(&snap2, &dst, None, &s1, Some(&m1), true, false).unwrap();
        assert!(!c2.all);
        assert!(!c2.config_changed);
        assert_eq!(c2.changed, vec!["src/Edit.jsx"]);
        assert_eq!(
            fs::read_to_string(dst.join("src/Edit.jsx")).unwrap(),
            "export const edit = 2\n"
        );

        // Snapshot 3 reverts Edit.jsx back to snap1 via hardlink and keeps Keep.jsx hardlinked.
        fs::hard_link(snap1.join("package.json"), snap3.join("package.json")).unwrap();
        fs::hard_link(snap1.join("src/Keep.jsx"), snap3.join("src/Keep.jsx")).unwrap();
        fs::hard_link(snap1.join("src/Edit.jsx"), snap3.join("src/Edit.jsx")).unwrap();
        // Also simulate an out-of-band in-place mutation of dst's Keep.jsx (same length!).
        thread::sleep(Duration::from_millis(15));
        fs::write(dst.join("src/Keep.jsx"), "export const keep = 9\n").unwrap();

        let (s3, m3, c3) =
            sync_tree_with_meta(&snap3, &dst, None, &s2, Some(&m2), true, false).unwrap();
        assert!(!c3.all);
        assert_eq!(c3.changed, vec!["src/Edit.jsx", "src/Keep.jsx"]);
        assert_eq!(
            fs::read_to_string(dst.join("src/Keep.jsx")).unwrap(),
            "export const keep = 1\n"
        );
        assert_eq!(
            fs::read_to_string(dst.join("src/Edit.jsx")).unwrap(),
            "export const edit = 1\n"
        );

        // In-place mutation of the SAME snapshot dir must STILL be caught even with immutable=true
        // because src_root_ino is unchanged.
        fs::write(snap3.join("src/Edit.jsx"), "export const edit = 9\n").unwrap();
        let (_, _, c4) =
            sync_tree_with_meta(&snap3, &dst, None, &s3, Some(&m3), true, false).unwrap();
        assert_eq!(c4.changed, vec!["src/Edit.jsx"]);
        assert_eq!(
            fs::read_to_string(dst.join("src/Edit.jsx")).unwrap(),
            "export const edit = 9\n"
        );
    }
}
