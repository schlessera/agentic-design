//! Persistent native preview build workspaces and warm Node bundler workers.
//! Preserves installed `node_modules` and warm Vite/Storybook/Histoire workers
//! across revisions while strictly syncing every source file to the exact sealed
//! snapshot and writing each preview to its own immutable `jobs/<attempt>/site`.
use crate::logs::process::JobOutput;
use crate::scope::Scope;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap},
    fmt, fs,
    io::{BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, PermissionsExt, symlink},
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
    time::{Duration, Instant},
};

const MAX_SLOTS_PER_KEY: usize = 2;
const MAX_CACHED_WORKSPACES: usize = 16;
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

#[derive(Clone, Debug)]
struct SyncedEntry {
    src_dev: u64,
    src_ino: u64,
    dst_len: u64,
    dst_mtime_sec: i64,
    dst_mtime_nsec: i64,
    mode: u32,
    link_target: Option<PathBuf>,
}

#[derive(Debug)]
struct SyncChanges {
    all: bool,
    changed: Vec<String>,
    deleted: Vec<String>,
    config_changed: bool,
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
        for key in [
            "PATH",
            "HOME",
            "TMPDIR",
            "PLAYWRIGHT_BROWSERS_PATH",
            "DESIGN_STORYBOOK_TESTS",
        ] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        cmd.env("STORYBOOK_PROJECT_ROOT", src_dir)
            .env("DESIGN_PREVIEW_CACHE", cache_root)
            .arg("--experimental-strip-types")
            .arg(crate::worker("adapters/explorers/worker.ts"))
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
    synced: HashMap<PathBuf, SyncedEntry>,
    worker: Option<Arc<WorkerHandle>>,
    last_signature: Option<String>,
}

impl Slot {
    fn new(dir: PathBuf) -> Self {
        let src = dir.join("src");
        Self {
            dir,
            src,
            synced: HashMap::new(),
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
    active_cancels: HashMap<String, (u32, Arc<AtomicBool>)>,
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
                active_cancels: HashMap::new(),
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
    pub attempt: &'a str,
    pub snapshot: &'a Path,
    pub scope: Option<&'a Scope>,
    pub folder: &'a Path,
    pub site: &'a Path,
    pub story: &'a str,
    pub options: &'a Value,
}

impl BuildPool {
    pub fn cancel(&self, attempt: &str) {
        let entry = self
            .inner
            .lock()
            .unwrap()
            .active_cancels
            .get(attempt)
            .cloned();
        if let Some((pid, flag)) = entry {
            flag.store(true, Ordering::SeqCst);
            unsafe {
                libc::killpg(pid as i32, libc::SIGKILL);
            }
        }
    }

    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let all_slots: Vec<Arc<Mutex<Slot>>> = {
            let mut inner = self.inner.lock().unwrap();
            for (_, (pid, flag)) in inner.active_cancels.drain() {
                flag.store(true, Ordering::SeqCst);
                unsafe {
                    libc::killpg(pid as i32, libc::SIGKILL);
                }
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

    fn acquire_slot(&self, cache_root: &Path, key: &str) -> Result<(usize, Arc<Mutex<Slot>>)> {
        let workspaces_dir = cache_root.join("workspaces");
        let ws_dir = workspaces_dir.join(key);
        let mut waited_for_scale = false;
        let mut inner = self.inner.lock().unwrap();
        loop {
            ensure!(
                !self.shutting_down.load(Ordering::SeqCst),
                "Service is shutting down"
            );
            let list = inner.slots.entry(key.to_owned()).or_default();
            for (idx, entry) in list.iter_mut().enumerate() {
                if !entry.busy {
                    entry.busy = true;
                    return Ok((idx, entry.slot.clone()));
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
                drop(inner);
                let mut builder = fs::DirBuilder::new();
                builder.recursive(true).mode(0o700);
                if let Err(err) = builder.create(&workspaces_dir).and_then(|()| {
                    evict_old_workspaces(&workspaces_dir, key);
                    builder.create(&src_dir)
                }) {
                    let mut inner = self.inner.lock().unwrap();
                    if let Some(list) = inner.slots.get_mut(key)
                        && let Some(entry) = list.get_mut(index)
                    {
                        entry.busy = false;
                    }
                    self.ready.notify_all();
                    return Err(err.into());
                }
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

    pub fn build(&self, req: &BuildRequest<'_>) -> Result<Value> {
        let started = Instant::now();
        let cache_root = req.home.join("cache");
        let ws_key = workspace_key(req.checkout, req.scope, req.options);
        let deps_fp = deps_fingerprint(req.snapshot, req.scope, req.options)?;
        let is_brain_kit = req.scope.is_some_and(|s| s.kind == "brain-kit")
            || req.snapshot.join("packages/ui-kit/package.json").is_file();
        let worker_sig = worker_signature(&deps_fp, req.story, req.options, is_brain_kit);

        let (slot_idx, slot_arc) = self.acquire_slot(&cache_root, &ws_key)?;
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
        let prev_synced = std::mem::take(&mut slot.synced);
        let (new_synced, changes) = sync_tree(
            &req.snapshot.canonicalize()?,
            &slot.src,
            req.scope,
            &prev_synced,
            is_brain_kit,
        )?;
        slot.synced = new_synced;

        let deps_marker = slot.dir.join(".deps-ready");
        let is_static = req.options["staticPackage"] == true;
        let deps_ready = !is_static
            && fs::read_to_string(&deps_marker).ok().as_deref() == Some(deps_fp.as_str());
        let skip_install = is_static || deps_ready;

        let needs_restart = !skip_install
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
        let changes_payload = if fresh_worker || changes.all {
            json!({ "all": true, "changed": [], "deleted": [] })
        } else {
            json!({ "all": false, "changed": changes.changed, "deleted": changes.deleted })
        };

        let log_path = req.folder.join("worker.log");
        let job_output = JobOutput::open(&log_path)?;
        let canceled = Arc::new(AtomicBool::new(false));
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
            *worker.log.lock().unwrap() = Some(JobOutput::open(&log_path)?);
            let req_id = crate::model::id();
            let (tx, rx) = mpsc::channel();
            worker.pending.lock().unwrap().insert(req_id.clone(), tx);
            self.inner
                .lock()
                .unwrap()
                .active_cancels
                .insert(req.attempt.to_owned(), (worker.pid, canceled.clone()));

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
                Ok(()) => match rx.recv_timeout(Duration::from_secs(600)) {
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
            self.inner
                .lock()
                .unwrap()
                .active_cancels
                .remove(req.attempt);
            *worker.log.lock().unwrap() = None;

            match recv {
                Ok(msg) => {
                    result_msg = Some(msg);
                    break;
                }
                Err(e)
                    if e.is::<WorkerClosed>()
                        && !canceled.load(Ordering::SeqCst)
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

        if canceled.load(Ordering::SeqCst) {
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

fn worker_signature(deps_fp: &str, story: &str, options: &Value, is_brain_kit: bool) -> String {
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
    ] {
        sha.update(options[key].to_string().as_bytes());
        sha.update(b"\0");
    }
    if is_brain_kit {
        sha.update(story.as_bytes());
    }
    format!("{:x}", sha.finalize())
}

fn is_deps_file(name: &str) -> bool {
    matches!(
        name,
        "package.json"
            | "package-lock.json"
            | "bun.lock"
            | "bun.lockb"
            | "pnpm-lock.yaml"
            | "yarn.lock"
            | "npm-shrinkwrap.json"
            | ".npmrc"
            | "bunfig.toml"
            | ".yarnrc"
            | ".yarnrc.yml"
            | "pnpm-workspace.yaml"
    )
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

fn is_preserved_name(name: &str, rel: &Path, is_brain_kit: bool) -> bool {
    if matches!(
        name,
        "node_modules" | ".vite" | ".histoire" | ".turbo" | ".agentic-preview-warm"
    ) || name.starts_with(".design-sb-fast-")
        || name.starts_with(".design-hist-fast-")
    {
        return true;
    }
    if is_brain_kit
        && name == "dist"
        && let Some(parent) = rel.parent()
    {
        return matches!(
            parent.to_str(),
            Some("packages/ui-kit" | "packages/ui-sdk" | "packages/ui-react")
        );
    }
    false
}

fn sync_tree(
    src_root: &Path,
    dst_root: &Path,
    scope: Option<&Scope>,
    prev: &HashMap<PathBuf, SyncedEntry>,
    is_brain_kit: bool,
) -> Result<(HashMap<PathBuf, SyncedEntry>, SyncChanges)> {
    let mut new_synced = HashMap::with_capacity(prev.len().max(64));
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
        prev: &HashMap<PathBuf, SyncedEntry>,
        new_synced: &mut HashMap<PathBuf, SyncedEntry>,
        changed: &mut Vec<String>,
        deleted: &mut Vec<String>,
        config_changed: &mut bool,
        is_brain_kit: bool,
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
            if let Some(name_str) = fname.to_str()
                && is_preserved_name(name_str, &rel_path, is_brain_kit)
            {
                continue;
            }
            let target = dst_dir.join(&fname);
            if entry.file_type()?.is_dir() {
                collect_deleted(&target, &rel_path, prev, deleted, config_changed);
                fs::remove_dir_all(&target)?;
            } else {
                if prev.contains_key(&rel_path) {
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
                    is_brain_kit,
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
                let unchanged = prev.get(&rel_path).is_some_and(|p| {
                    p.link_target.as_ref() == Some(&link)
                        && fs::symlink_metadata(&dst_path).is_ok_and(|dm| dm.is_symlink())
                        && fs::read_link(&dst_path).ok().as_ref() == Some(&link)
                });
                if !unchanged {
                    remove_if_exists(&dst_path)?;
                    symlink(&link, &dst_path)?;
                    if is_config_path(&rel_path) {
                        *config_changed = true;
                    }
                    if let Some(s) = rel_path.to_str() {
                        changed.push(s.to_owned());
                    }
                }
                new_synced.insert(
                    rel_path,
                    SyncedEntry {
                        src_dev: 0,
                        src_ino: 0,
                        dst_len: 0,
                        dst_mtime_sec: 0,
                        dst_mtime_nsec: 0,
                        mode: 0,
                        link_target: Some(link),
                    },
                );
                continue;
            }

            ensure!(
                src_meta.is_file(),
                "Expected a regular file: {}",
                src_path.display()
            );
            let src_mode = src_meta.permissions().mode() & 0o777;
            let dst_meta_opt = fs::symlink_metadata(&dst_path).ok();
            let unchanged = prev.get(&rel_path).is_some_and(|p| {
                p.link_target.is_none()
                    && p.src_dev == src_meta.dev()
                    && p.src_ino == src_meta.ino()
                    && p.mode == src_mode
                    && dst_meta_opt.as_ref().is_some_and(|dm| {
                        dm.is_file()
                            && dm.len() == p.dst_len
                            && dm.mtime() == p.dst_mtime_sec
                            && dm.mtime_nsec() == p.dst_mtime_nsec
                            && (dm.permissions().mode() & 0o777) == src_mode
                    })
            });
            if unchanged {
                if let Some(entry) = prev.get(&rel_path) {
                    new_synced.insert(rel_path, entry.clone());
                }
                continue;
            }
            if let Some(dm) = dst_meta_opt
                && dm.is_file()
                && dm.len() == src_meta.len()
                && (dm.permissions().mode() & 0o777) == src_mode
                && crate::source::same_bytes(&src_path, &dst_path)?
            {
                new_synced.insert(
                    rel_path,
                    SyncedEntry {
                        src_dev: src_meta.dev(),
                        src_ino: src_meta.ino(),
                        dst_len: dm.len(),
                        dst_mtime_sec: dm.mtime(),
                        dst_mtime_nsec: dm.mtime_nsec(),
                        mode: src_mode,
                        link_target: None,
                    },
                );
                continue;
            }

            remove_if_exists(&dst_path)?;
            crate::source::independent_copy(&src_path, &dst_path)?;
            let dst_meta = fs::symlink_metadata(&dst_path)?;
            new_synced.insert(
                rel_path.clone(),
                SyncedEntry {
                    src_dev: src_meta.dev(),
                    src_ino: src_meta.ino(),
                    dst_len: dst_meta.len(),
                    dst_mtime_sec: dst_meta.mtime(),
                    dst_mtime_nsec: dst_meta.mtime_nsec(),
                    mode: src_mode,
                    link_target: None,
                },
            );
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
        is_brain_kit,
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
    prev: &HashMap<PathBuf, SyncedEntry>,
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
        } else if prev.contains_key(&p) {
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

fn evict_old_workspaces(workspaces_dir: &Path, keep: &str) {
    let Ok(entries) = fs::read_dir(workspaces_dir) else {
        return;
    };
    let mut dirs: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name();
            if name == keep {
                return None;
            }
            let meta = e.metadata().ok()?;
            meta.is_dir().then(|| {
                (
                    meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH),
                    e.path(),
                )
            })
        })
        .collect();
    if dirs.len() < MAX_CACHED_WORKSPACES {
        return;
    }
    dirs.sort_by_key(|(t, _)| *t);
    let remove_count = dirs.len().saturating_sub(MAX_CACHED_WORKSPACES - 1);
    for (_, path) in dirs.into_iter().take(remove_count) {
        let _ = fs::remove_dir_all(path);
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

        let (synced1, changes1) = sync_tree(&src1, &dst, None, &HashMap::new(), false).unwrap();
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

        let cfg_mtime_before = fs::symlink_metadata(dst.join("vite.config.ts"))
            .unwrap()
            .mtime_nsec();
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
        assert_eq!(
            fs::symlink_metadata(dst.join("vite.config.ts"))
                .unwrap()
                .mtime_nsec(),
            cfg_mtime_before
        );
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
    fn sync_tree_rejects_escaping_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("secret.txt");
        fs::write(&outside, "secret").unwrap();
        let src = tmp.path().join("snap");
        let dst = tmp.path().join("slot");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        symlink("../secret.txt", src.join("escape.txt")).unwrap();
        let err = sync_tree(&src, &dst, None, &HashMap::new(), false).unwrap_err();
        assert!(err.to_string().contains("Link escapes the checkout"));
    }
}
