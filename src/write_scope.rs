//! A build projection is a set of readable inputs. Delivery separately pins
//! the allowed delta, including any restrictions inherited from the project.
use crate::{checkout::Tree, model::Task, policy};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fmt, fs,
    io::{BufRead, BufReader, ErrorKind, Write},
    os::unix::{
        fs::{MetadataExt, PermissionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError, Sender},
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Story,
    Component,
    Feature,
    Shared,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
#[serde(rename_all = "camelCase")]
enum Role {
    Source,
    Story,
    Test,
    Style,
    Asset,
    Config,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Scope {
    kind: Kind,
    paths: BTreeSet<String>,
    #[serde(default)]
    exclude: BTreeSet<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    story: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    packages: Option<BTreeSet<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    roles: Option<BTreeSet<Role>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    all_edits: Option<bool>,
}

fn safe(path: &str) -> bool {
    !path.contains(['\\', '*', '?', '[', ']'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|s| {
            !matches!(
                s,
                "" | "." | ".." | ".git" | "node_modules" | ".agentic-design"
            )
        })
}

fn under(path: &str, paths: &BTreeSet<String>) -> bool {
    paths.iter().any(|p| Path::new(path).starts_with(p))
}

fn role(path: &str) -> Role {
    let name = path.rsplit('/').next().unwrap_or_default();
    let ext = name.rsplit('.').next().unwrap_or_default();
    if path
        .split('/')
        .any(|p| matches!(p, ".storybook" | ".github"))
        || name.contains(".config.")
        || matches!(
            name,
            "package.json"
                | "package-lock.json"
                | "bun.lock"
                | "bun.lockb"
                | "pnpm-lock.yaml"
                | "yarn.lock"
                | "AGENTS.md"
                | "CLAUDE.md"
                | ".npmrc"
        )
        || name.starts_with("tsconfig")
    {
        Role::Config
    } else if matches!(
        ext,
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" | "vue" | "mdx"
    ) && (name.ends_with(&format!(".stories.{ext}"))
        || name.ends_with(&format!(".story.{ext}")))
    {
        Role::Story
    } else if name.contains(".test.")
        || name.contains(".spec.")
        || path
            .split('/')
            .any(|p| matches!(p, "tests" | "test" | "__tests__"))
    {
        Role::Test
    } else if matches!(ext, "css" | "scss" | "sass" | "less") {
        Role::Style
    } else if matches!(
        ext,
        "svg" | "png" | "webp" | "jpeg" | "jpg" | "woff" | "woff2" | "gif" | "ico"
    ) {
        Role::Asset
    } else {
        Role::Source
    }
}

fn owner(root: &Path, path: &str) -> String {
    Path::new(path)
        .ancestors()
        .find(|dir| {
            root.join(dir)
                .join("package.json")
                .symlink_metadata()
                .is_ok_and(|m| m.is_file())
        })
        .and_then(|dir| dir.to_str())
        .filter(|p| !p.is_empty())
        .unwrap_or(".")
        .into()
}

impl Scope {
    fn parse(value: &Value) -> Result<Self> {
        let scope: Self = serde_json::from_value(value.clone())
            .context("Specify write scope kind and repository-relative paths")?;
        ensure!(
            !scope.paths.is_empty() && scope.paths.iter().chain(&scope.exclude).all(|p| safe(p)),
            "Specify explicit repository-relative write paths or directories without globs"
        );
        ensure!(
            scope
                .packages
                .as_ref()
                .is_none_or(|ps| !ps.is_empty() && ps.iter().all(|p| p == "." || safe(p))),
            "Invalid owning package paths"
        );
        ensure!(
            scope.roles.as_ref().is_none_or(|roles| !roles.is_empty()),
            "Specify at least one allowed file role"
        );
        if let Some(name) = &scope.story {
            ensure!(
                scope.kind == Kind::Story
                    && !name.trim().is_empty()
                    && scope.paths.len() == 1
                    && scope.paths.iter().all(|p| role(p) == Role::Story),
                "A named story or variant requires exactly one story file"
            );
        }
        Ok(scope)
    }

    fn restrict(&mut self, limit: &Self) -> Result<()> {
        // Never silently ignore a disjoint request. The caller needs a smaller
        // proposal or an explicit change to the original grant.
        if limit.kind == Kind::Story {
            ensure!(
                self.kind == Kind::Story,
                "Story-only write scope cannot include production changes"
            );
        } else if limit.kind == Kind::Component {
            ensure!(
                matches!(self.kind, Kind::Component | Kind::Story),
                "Component scope cannot expand to application or shared changes"
            );
        } else if limit.kind == Kind::Feature {
            ensure!(
                self.kind != Kind::Shared,
                "A shared change requires an explicit scope expansion"
            );
        }
        if let Some(story) = &limit.story {
            ensure!(
                self.story.as_ref().is_none_or(|s| s == story),
                "Named story conflicts with the approved scope"
            );
            self.story = Some(story.clone());
        }
        ensure!(
            self.paths.iter().all(|p| under(p, &limit.paths)),
            "Requested paths exceed the approved write scope"
        );
        self.exclude.extend(limit.exclude.iter().cloned());
        if let Some(roles) = &limit.roles {
            ensure!(
                self.roles.as_ref().is_none_or(|r| r.is_subset(roles)),
                "File roles exceed the approved scope"
            );
            self.roles.get_or_insert_with(|| roles.clone());
        }
        if let Some(packages) = &limit.packages {
            ensure!(
                self.packages.as_ref().is_none_or(|p| p.is_subset(packages)),
                "Package ownership exceeds the approved scope"
            );
            self.packages.get_or_insert_with(|| packages.clone());
        }
        Ok(())
    }

    fn permits(&self, path: &str, package: &str) -> Result<()> {
        ensure!(
            safe(path) && under(path, &self.paths) && !under(path, &self.exclude),
            "outside the approved write paths"
        );
        ensure!(
            self.packages.as_ref().is_none_or(|p| p.contains(package)),
            "unapproved package owner"
        );
        let file_role = role(path);
        ensure!(
            self.kind != Kind::Story || file_role == Role::Story,
            "story-only requests can only change stories"
        );
        ensure!(
            self.roles.as_ref().is_none_or(|r| r.contains(&file_role)),
            "unapproved {file_role:?} role"
        );
        ensure!(
            file_role != Role::Config || self.paths.contains(path),
            "configuration changes need an exact file grant"
        );
        Ok(())
    }
}

fn inferred(task: &Task, story: bool) -> Result<Scope> {
    let component = task.options["component"].as_str().map(|name| {
        let package = task.options["package"].as_str().unwrap_or(".");
        if package != "." && !Path::new(name).starts_with(package) {
            format!("{package}/{name}")
        } else {
            name.to_string()
        }
    });
    let selected = task.view_settings["selection"]["story"]
        .as_str()
        .unwrap_or(&task.story);
    let source = task
        .revisions
        .iter()
        .find(|r| Some(&r.id) == task.locked_id.as_ref())
        .or_else(|| task.revisions.first())
        .and_then(|r| {
            r.catalog.iter().find(|row| {
                if selected == "auto" {
                    r.preview.as_ref().is_some_and(|path| row["path"] == *path)
                } else {
                    row["id"] == selected
                }
            })
        })
        .and_then(|row| row["source"].as_str())
        .map(|path| path.strip_prefix("./").unwrap_or(path).to_owned());
    let path = if story {
        component
            .filter(|p| role(p) == Role::Story)
            .or(source.filter(|p| role(p) == Role::Story))
    } else {
        component
    };
    let path =
        path.context("Choose an explicit write scope with the owning files before editing")?;
    let kind = if role(&path) == Role::Story {
        "story"
    } else {
        "component"
    };
    Scope::parse(&json!({"kind":kind,"paths":[path]}))
}

fn policy_scope(root: &Path) -> Result<Option<Scope>> {
    let settings = policy::settings(root, ".agentic-design/project.json")?;
    settings.get("writeScope").map(Scope::parse).transpose()
}

fn resolve_limits(root: &Path, task: &Task, input: &Value, explore: bool) -> Result<Option<Value>> {
    let active = |s: &Scope| !explore || s.all_edits.unwrap_or(s.kind == Kind::Story);
    let project = policy_scope(root)?.filter(active);
    let approved = task
        .options
        .get("writeScope")
        .map(Scope::parse)
        .transpose()?
        .filter(active);
    let story = task.story_only();
    if explore && !story && approved.is_none() && project.is_none() {
        return Ok(None);
    }
    let mut scope = if !input.is_null() {
        Scope::parse(input)?
    } else if let Some(grant) = approved
        .as_ref()
        .or(if explore { project.as_ref() } else { None })
    {
        grant.clone()
    } else {
        inferred(task, story)?
    };
    ensure!(
        !story || scope.kind == Kind::Story,
        "This request limits changes to stories only. The reviewer can widen it, for example with \"not just stories\"."
    );
    for limit in [approved, project].iter().flatten() {
        scope.restrict(limit)?;
    }
    let owners = scope
        .paths
        .iter()
        .map(|p| owner(root, p))
        .collect::<BTreeSet<_>>();
    ensure!(
        scope.packages.as_ref().is_none_or(|p| owners.is_subset(p)),
        "Choose paths within the approved owning packages"
    );
    scope.packages = Some(owners);
    for path in &scope.paths {
        ensure!(!under(path, &scope.exclude), "Excluded write path {path}");
        if !root.join(path).is_dir() {
            scope.permits(path, &owner(root, path)).with_context(|| {
                format!(
                    "Invalid write scope for {path} (owner {})",
                    owner(root, path)
                )
            })?;
        }
    }
    Ok(Some(json!(scope)))
}

// Tightening a path, role or package bound is not an expansion. Removing
// a named example restriction or an exclusion increases the write grant.
pub fn expands(previous: &Value, proposed: &Value) -> Result<bool> {
    let mut narrowed = Scope::parse(proposed)?;
    let limit = Scope::parse(previous)?;
    Ok(narrowed.restrict(&limit).is_err() || json!(narrowed) != *proposed)
}

pub fn resolve(root: &Path, task: &Task, input: &Value) -> Result<Value> {
    resolve_limits(root, task, input, false)?.context("Missing write scope")
}

pub fn exploration(root: &Path, task: &Task) -> Result<Option<Value>> {
    warmup_worker();
    resolve_limits(root, task, &Value::Null, true)
}

pub fn requirements(root: &Path) -> Result<Value> {
    let settings = policy::settings(root, ".agentic-design/project.json")?;
    let values = settings
        .get("requirements")
        .cloned()
        .unwrap_or_else(|| json!([]));
    ensure!(
        values.is_array(),
        "Expected an array of project verification requirements"
    );
    Ok(values)
}

const WORKER_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug)]
struct WorkerClosed;

impl fmt::Display for WorkerClosed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Impact worker closed")
    }
}
impl std::error::Error for WorkerClosed {}

struct ImpactWorker {
    pid: u32,
    stdin: Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<String, Sender<Result<Value>>>>,
    closed: AtomicBool,
}

static WORKER: LazyLock<Mutex<Option<Arc<ImpactWorker>>>> = LazyLock::new(|| Mutex::new(None));

impl ImpactWorker {
    fn get_or_spawn() -> Result<Arc<Self>> {
        let mut guard = WORKER.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref()
            && !existing.closed.load(Ordering::SeqCst)
        {
            return Ok(existing.clone());
        }
        let mut cmd = Command::new("node");
        cmd.arg("--experimental-strip-types")
            .arg(crate::runtime::worker(
                "adapters/explorers/impact-worker.ts",
            ))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0);
        let mut child: Child = cmd.spawn().context("Starting impact analysis worker")?;
        let pid = child.id();
        let stdin = child.stdin.take().context("Missing impact worker stdin")?;
        let stdout = child
            .stdout
            .take()
            .context("Missing impact worker stdout")?;
        let worker = Arc::new(Self {
            pid,
            stdin: Mutex::new(Some(stdin)),
            pending: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
        });
        let reader_worker = worker.clone();
        if let Err(err) = thread::Builder::new()
            .name("impact-worker".into())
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
                            let tx = reader_worker
                                .pending
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .remove(id);
                            if let Some(tx) = tx {
                                let res = if msg["ok"] == true {
                                    Ok(msg["result"].clone())
                                } else {
                                    Err(anyhow::anyhow!(
                                        "{}",
                                        msg["error"].as_str().unwrap_or("Impact analysis failed")
                                    ))
                                };
                                let _ = tx.send(res);
                            }
                        }
                    }
                }
                reader_worker.closed.store(true, Ordering::SeqCst);
                *reader_worker
                    .stdin
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = None;
                let mut pending = reader_worker
                    .pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                for (_, tx) in pending.drain() {
                    let _ = tx.send(Err(anyhow::Error::new(WorkerClosed)));
                }
                drop(pending);
                let _ = child.wait();
                let mut guard = WORKER.lock().unwrap_or_else(|e| e.into_inner());
                if guard
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &reader_worker))
                {
                    *guard = None;
                }
            })
        {
            unsafe {
                libc::killpg(pid as i32, libc::SIGKILL);
                libc::waitpid(pid as i32, std::ptr::null_mut(), 0);
            }
            return Err(err).context("Starting impact worker reader");
        }
        *guard = Some(worker.clone());
        Ok(worker)
    }

    fn write_line(&self, line: &str) -> Result<()> {
        let mut guard = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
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
        *self.stdin.lock().unwrap_or_else(|e| e.into_inner()) = None;
        unsafe {
            libc::killpg(self.pid as i32, libc::SIGKILL);
        }
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        for (_, tx) in pending.drain() {
            let _ = tx.send(Err(anyhow::Error::new(WorkerClosed)));
        }
    }

    fn call(mut payload: Value) -> Result<Value> {
        for attempt in 0..2 {
            let worker = Self::get_or_spawn()?;
            let req_id = crate::model::id();
            payload["id"] = json!(req_id);
            let (tx, rx) = mpsc::channel();
            worker
                .pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(req_id.clone(), tx);
            let write_res = worker.write_line(&payload.to_string());
            let outcome = match write_res {
                Ok(()) => match rx.recv_timeout(WORKER_TIMEOUT) {
                    Ok(res) => res,
                    Err(RecvTimeoutError::Timeout) => {
                        worker
                            .pending
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&req_id);
                        worker.kill();
                        let mut guard = WORKER.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.as_ref().is_some_and(|w| Arc::ptr_eq(w, &worker)) {
                            *guard = None;
                        }
                        Err(anyhow::anyhow!("Impact analysis timed out"))
                    }
                    Err(RecvTimeoutError::Disconnected) => Err(anyhow::Error::new(WorkerClosed)),
                },
                Err(e) => {
                    worker
                        .pending
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&req_id);
                    Err(e)
                }
            };
            match outcome {
                Ok(v) => return Ok(v),
                Err(e) if e.is::<WorkerClosed>() && attempt == 0 => {
                    let mut guard = WORKER.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.as_ref().is_some_and(|w| Arc::ptr_eq(w, &worker)) {
                        *guard = None;
                    }
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        bail!("Impact analysis worker unavailable")
    }
}

fn warmup_worker() {
    let needs_spawn = WORKER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_none_or(|w| w.closed.load(Ordering::SeqCst));
    if needs_spawn {
        let _ = thread::Builder::new()
            .name("impact-warmup".into())
            .spawn(|| {
                let _ = ImpactWorker::get_or_spawn();
            });
    }
}

fn analyze(base: &Path, result: Option<&Path>, input: Value) -> Result<Value> {
    let started = Instant::now();
    let base_str = base.to_str().context("Snapshot path must use UTF-8")?;
    let result_str = result
        .map(|p| p.to_str().context("Snapshot path must use UTF-8"))
        .transpose()?;
    let payload = json!({
        "base": base_str,
        "result": result_str,
        "input": input,
    });
    let outcome = ImpactWorker::call(payload);
    crate::logs::record(
        "shell.exit",
        json!({
            "source": "core",
            "command": "node",
            "action": "discover",
            "execution": "native",
            "durationMs": crate::logs::millis(started),
            "outcome": if outcome.is_ok() { "ok" } else { "error" },
            "exitCode": if outcome.is_ok() { 0 } else { 1 },
        }),
    );
    outcome
}

pub fn discover(root: &Path, scope: &Value) -> Result<Value> {
    let mut facts = analyze(root, None, json!({"scope":scope}))?;
    facts["requirements"] = requirements(root)?;
    Ok(facts)
}

fn collect_subtree(
    root: &Path,
    rel: &str,
    is_before: bool,
    changed: &mut BTreeMap<String, (Option<String>, Option<String>)>,
) -> Result<()> {
    let dir = if rel.is_empty() {
        root.to_path_buf()
    } else {
        root.join(rel)
    };
    for item in fs::read_dir(&dir)? {
        let item = item?;
        let name = item.file_name();
        let name = name.to_str().context("Non-UTF8 path in patch")?;
        let child_rel = if rel.is_empty() {
            name.to_owned()
        } else {
            format!("{rel}/{name}")
        };
        crate::checkout::validate_path(&child_rel)?;
        let full = item.path();
        if item.file_type()?.is_dir() {
            collect_subtree(root, &child_rel, is_before, changed)?;
        } else {
            let stamp = crate::checkout::entry(&full)?.context("Missing file in snapshot")?;
            let slot = changed.entry(child_rel).or_insert((None, None));
            if is_before {
                slot.0 = Some(stamp);
            } else {
                slot.1 = Some(stamp);
            }
        }
    }
    Ok(())
}

type TreeDelta = BTreeMap<String, (Option<String>, Option<String>)>;

// Fast dual-tree walk for validate_only mode. Skips hashing any regular file
// pair sharing the exact same (dev, ino) hard-linked immutable inode.
fn diff_trees(base: &Path, result: &Path) -> Result<TreeDelta> {
    fn visit(base: &Path, result: &Path, rel: &str, changed: &mut TreeDelta) -> Result<()> {
        let mut names = BTreeSet::new();
        let dir_a = if rel.is_empty() {
            base.to_path_buf()
        } else {
            base.join(rel)
        };
        let dir_b = if rel.is_empty() {
            result.to_path_buf()
        } else {
            result.join(rel)
        };
        for dir in [&dir_a, &dir_b] {
            for item in fs::read_dir(dir)? {
                names.insert(item?.file_name());
            }
        }
        for name in names {
            let name = name.to_str().context("Non-UTF8 path in patch")?;
            let child_rel = if rel.is_empty() {
                name.to_owned()
            } else {
                format!("{rel}/{name}")
            };
            crate::checkout::validate_path(&child_rel)?;
            let a_path = base.join(&child_rel);
            let b_path = result.join(&child_rel);
            let a_meta = match fs::symlink_metadata(&a_path) {
                Ok(m) => Some(m),
                Err(e) if e.kind() == ErrorKind::NotFound => None,
                Err(e) => return Err(e.into()),
            };
            let b_meta = match fs::symlink_metadata(&b_path) {
                Ok(m) => Some(m),
                Err(e) if e.kind() == ErrorKind::NotFound => None,
                Err(e) => return Err(e.into()),
            };
            match (a_meta, b_meta) {
                (Some(ma), Some(mb)) => {
                    if ma.is_dir() && mb.is_dir() {
                        visit(base, result, &child_rel, changed)?;
                    } else if ma.is_dir() {
                        collect_subtree(base, &child_rel, true, changed)?;
                        let b = crate::checkout::entry(&b_path)?;
                        changed.entry(child_rel).or_insert((None, None)).1 = b;
                    } else if mb.is_dir() {
                        let a = crate::checkout::entry(&a_path)?;
                        changed.entry(child_rel.clone()).or_insert((None, None)).0 = a;
                        collect_subtree(result, &child_rel, false, changed)?;
                    } else if ma.is_file() && mb.is_file() {
                        if ma.dev() == mb.dev() && ma.ino() == mb.ino() {
                            continue;
                        }
                        let mode_a = ma.permissions().mode() & 0o777;
                        let mode_b = mb.permissions().mode() & 0o777;
                        if mode_a == mode_b
                            && ma.len() == mb.len()
                            && crate::source::same_bytes(&a_path, &b_path)?
                        {
                            continue;
                        }
                        let a = crate::checkout::entry(&a_path)?;
                        let b = crate::checkout::entry(&b_path)?;
                        if a != b {
                            changed.insert(child_rel, (a, b));
                        }
                    } else {
                        let a = crate::checkout::entry(&a_path)?;
                        let b = crate::checkout::entry(&b_path)?;
                        if a != b {
                            changed.insert(child_rel, (a, b));
                        }
                    }
                }
                (Some(ma), None) => {
                    if ma.is_dir() {
                        collect_subtree(base, &child_rel, true, changed)?;
                    } else {
                        let a = crate::checkout::entry(&a_path)?;
                        changed.insert(child_rel, (a, None));
                    }
                }
                (None, Some(mb)) => {
                    if mb.is_dir() {
                        collect_subtree(result, &child_rel, false, changed)?;
                    } else {
                        let b = crate::checkout::entry(&b_path)?;
                        changed.insert(child_rel, (None, b));
                    }
                }
                (None, None) => {}
            }
        }
        Ok(())
    }
    let mut changed = BTreeMap::new();
    visit(base, result, "", &mut changed)?;
    Ok(changed)
}

enum RawEntry {
    Link(String),
    File {
        path: PathBuf,
        inode: (u64, u64),
        mode: u32,
    },
}

fn walk_raw(root: &Path) -> Result<Vec<(String, RawEntry)>> {
    fn visit(root: &Path, dir: &Path, out: &mut Vec<(String, RawEntry)>) -> Result<()> {
        for item in fs::read_dir(dir)? {
            let item = item?;
            let path = item.path();
            let rel = path
                .strip_prefix(root)?
                .to_str()
                .context("Non-UTF8 path in patch")?;
            crate::checkout::validate_path(rel)?;
            let meta = fs::symlink_metadata(&path)?;
            if meta.is_dir() {
                visit(root, &path, out)?;
            } else if meta.is_symlink() {
                out.push((
                    rel.into(),
                    RawEntry::Link(format!("link:{}", fs::read_link(&path)?.display())),
                ));
            } else {
                ensure!(meta.is_file(), "Expected a file at {}", path.display());
                out.push((
                    rel.into(),
                    RawEntry::File {
                        path,
                        inode: (meta.dev(), meta.ino()),
                        mode: meta.permissions().mode() & 0o777,
                    },
                ));
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    visit(root, root, &mut out)?;
    Ok(out)
}

// Compute both snapshot trees concurrently while deduplicating SHA-256 work
// across hard-linked files sharing an immutable (dev, ino).
fn trees_parallel(base: &Path, result: &Path) -> Result<(Tree, Tree)> {
    let (raw_before, raw_after) = thread::scope(|s| {
        let a = s.spawn(|| walk_raw(base));
        let b = walk_raw(result);
        (a.join().expect("walk_raw panicked"), b)
    });
    let raw_before = raw_before?;
    let raw_after = raw_after?;

    let hashed: HashMap<(u64, u64), String> = {
        let mut seen = HashSet::new();
        let mut to_hash: Vec<((u64, u64), u32, &Path)> = Vec::new();
        for entries in [&raw_before, &raw_after] {
            for (_, entry) in entries {
                if let RawEntry::File { path, inode, mode } = entry
                    && seen.insert(*inode)
                {
                    to_hash.push((*inode, *mode, path.as_path()));
                }
            }
        }
        let mut map = HashMap::with_capacity(to_hash.len());
        if to_hash.len() < 16 {
            for (inode, mode, path) in to_hash {
                map.insert(inode, format!("{mode:o}:{}", crate::source::digest(path)?));
            }
        } else {
            let workers = thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(2)
                .clamp(2, 4);
            let chunk_size = to_hash.len().div_ceil(workers);
            type InodeDigest = ((u64, u64), String);
            let chunks: Vec<Result<Vec<InodeDigest>>> = thread::scope(|s| {
                let handles: Vec<_> = to_hash
                    .chunks(chunk_size)
                    .map(|chunk| {
                        s.spawn(move || -> Result<Vec<InodeDigest>> {
                            let mut out = Vec::with_capacity(chunk.len());
                            for &(inode, mode, path) in chunk {
                                out.push((
                                    inode,
                                    format!("{mode:o}:{}", crate::source::digest(path)?),
                                ));
                            }
                            Ok(out)
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|h| h.join().expect("hash worker panicked"))
                    .collect()
            });
            for chunk in chunks {
                for (inode, stamp) in chunk? {
                    map.insert(inode, stamp);
                }
            }
        }
        map
    };

    let build = |entries: Vec<(String, RawEntry)>| -> Tree {
        let mut tree = Tree::new();
        for (rel, entry) in entries {
            let stamp = match entry {
                RawEntry::Link(link) => link,
                RawEntry::File { inode, .. } => hashed[&inode].clone(),
            };
            tree.insert(rel, stamp);
        }
        tree
    };

    Ok((build(raw_before), build(raw_after)))
}

fn check_change(
    base: &Path,
    grant: &Scope,
    path: &str,
    a: Option<&str>,
    b: Option<&str>,
    violations: &mut Vec<String>,
) {
    let package = owner(base, path);
    if let Err(error) = grant.permits(path, &package) {
        violations.push(format!("{path} (owner {package}): {error}"));
    }
    if a.iter()
        .chain(b.iter())
        .any(|stamp| stamp.starts_with("link:"))
    {
        violations.push(format!("{path} (owner {package}): symbolic link change"));
    } else if let (Some(a), Some(b)) = (a, b)
        && a.split_once(':').map(|s| s.0) != b.split_once(':').map(|s| s.0)
    {
        violations.push(format!("{path} (owner {package}): unapproved mode change"));
    } else if a.is_none()
        && b.and_then(|s| s.split_once(':'))
            .and_then(|(mode, _)| u32::from_str_radix(mode, 8).ok())
            .is_some_and(|m| m & 0o111 != 0)
    {
        violations.push(format!("{path} (owner {package}): unapproved executable"));
    }
}

fn delta(base: &Path, result: &Path, scope: &Value, validate_only: bool) -> Result<Value> {
    let grant = Scope::parse(scope)?;
    let mut changes: BTreeSet<String> = BTreeSet::new();
    let mut violations = vec![];
    let mut story_valid = true;
    let trees = if validate_only {
        let diff = diff_trees(base, result)?;
        for (path, (a, b)) in &diff {
            check_change(
                base,
                &grant,
                path,
                a.as_deref(),
                b.as_deref(),
                &mut violations,
            );
            if a.is_none() || b.is_none() || path.ends_with(".mdx") {
                story_valid = false;
            }
            changes.insert(path.clone());
        }
        None
    } else {
        let (before, after) = trees_parallel(base, result)?;
        for path in before.keys().chain(after.keys()).collect::<BTreeSet<_>>() {
            let a = before.get(path);
            let b = after.get(path);
            if a == b {
                continue;
            }
            check_change(
                base,
                &grant,
                path,
                a.map(String::as_str),
                b.map(String::as_str),
                &mut violations,
            );
            if a.is_none() || b.is_none() || path.ends_with(".mdx") {
                story_valid = false;
            }
            changes.insert(path.clone());
        }
        Some((before, after))
    };
    ensure!(
        violations.is_empty(),
        "Write scope violation(s): {}",
        violations.join("; ")
    );
    if grant.story.is_some() {
        ensure!(
            changes.len() == 1 && story_valid,
            "A named story grant requires editing an existing native story file"
        );
    }
    if validate_only
        && grant.story.is_none()
        && changes.iter().all(|path| {
            !matches!(
                Path::new(path).extension().and_then(|s| s.to_str()),
                Some(
                    "js" | "jsx"
                        | "mjs"
                        | "cjs"
                        | "ts"
                        | "tsx"
                        | "mts"
                        | "cts"
                        | "vue"
                        | "css"
                        | "scss"
                        | "less"
                )
            )
        })
    {
        return Ok(Value::Null);
    }
    let mut facts = analyze(
        base,
        Some(result),
        json!({"scope":scope,"changes":changes,"validateOnly":validate_only}),
    )?;
    if let Some((before, after)) = trees {
        facts["before"] = json!(crate::checkout::tree_hash(&before)?);
        facts["after"] = json!(crate::checkout::tree_hash(&after)?);
        facts["changes"] = json!(changes);
    }
    Ok(facts)
}

pub fn validate(base: &Path, result: &Path, scope: &Value) -> Result<()> {
    delta(base, result, scope, true)?;
    Ok(())
}

pub fn impact(base: &Path, result: &Path, scope: &Value) -> Result<Value> {
    let mut facts = delta(base, result, scope, false)?;
    facts["requirements"] = requirements(base)?;
    Ok(facts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Event, Revision};
    use std::{
        fs,
        os::unix::fs::{PermissionsExt, symlink},
    };

    #[test]
    fn restrict_owner_role_and_complete_delta() -> Result<()> {
        let work = tempfile::tempdir()?;
        let before = work.path().join("before");
        let after = work.path().join("after");
        fs::create_dir_all(before.join("kit/nested"))?;
        fs::create_dir_all(before.join(".agentic-design"))?;
        fs::write(before.join("kit/package.json"), r#"{"name":"@app/kit"}"#)?;
        fs::write(
            before.join("kit/nested/package.json"),
            r#"{"name":"@app/nested"}"#,
        )?;
        fs::write(before.join("kit/style.css"), "a{}")?;
        fs::write(before.join("kit/secret.css"), "p{}")?;
        fs::write(before.join("tokens.css"), "body{}")?;
        fs::write(
            before.join(".agentic-design/project.json"),
            r#"{"writeScope":{"kind":"component","paths":["kit"],"exclude":["kit/secret.css"],"roles":["style"]},"requirements":[{"id":"kit"}]}"#,
        )?;
        crate::source::copy_tree(&before, &after)?;
        let task = Task::default();
        assert!(resolve(&before, &task, &Value::Null).is_err());
        assert!(resolve(&before, &task, &json!({"kind":"feature","paths":["kit"]})).is_err());
        assert!(
            resolve(
                &before,
                &task,
                &json!({"kind":"component","paths":["kit/../other"]})
            )
            .is_err()
        );
        let scope = resolve(&before, &task, &json!({"kind":"component","paths":["kit"]}))?;
        assert_eq!(scope["packages"], json!(["kit"]));
        assert_eq!(scope["roles"], json!(["style"]));
        assert_eq!(requirements(&before)?, json!([{"id":"kit"}]));
        fs::write(after.join("kit/style.css"), "body{}")?;
        validate(&before, &after, &scope)?;
        fs::write(after.join("kit/secret.css"), "a{}")?;
        fs::write(after.join("kit/nested/new.css"), "p{}")?;
        fs::write(after.join("kit/bad.js"), "")?;
        fs::rename(after.join("tokens.css"), after.join("kit/tokens.css"))?;
        fs::set_permissions(
            after.join("kit/style.css"),
            fs::Permissions::from_mode(0o755),
        )?;
        symlink("style.css", after.join("kit/link.css"))?;
        let error = validate(&before, &after, &scope).unwrap_err().to_string();
        for message in [
            "kit/secret.css",
            "kit/nested/new.css",
            "kit/bad.js",
            "tokens.css (owner .)",
            "mode change",
            "symbolic link",
        ] {
            assert!(error.contains(message), "{message} missing in {error}");
        }
        Ok(())
    }

    #[test]
    fn story_only_scope_is_enforced_in_drafts_and_at_delivery() -> Result<()> {
        let work = tempfile::tempdir()?;
        let before = work.path().join("before");
        let after = work.path().join("after");
        let file = "Picker.stories.ts";
        fs::create_dir(&before)?;
        fs::write(before.join(file), "export const Default = {}\n")?;
        crate::source::copy_tree(&before, &after)?;
        let mut task = Task {
            events: vec![Event {
                kind: "brief".into(),
                text: "Add a phone case in Storybook only".into(),
                ..Default::default()
            }],
            story: "picker--default".into(),
            revisions: vec![Revision {
                catalog: vec![json!({"id":"picker--default","source":file})].into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let approved = exploration(&before, &task)?.unwrap();
        assert_eq!(approved["paths"], json!([file]));
        task.story = "auto".into();
        task.revisions[0].preview = Some("/picker".into());
        task.revisions[0].catalog = vec![
            json!({"id":"other","path":"/other","source":"Other.stories.ts"}),
            json!({"id":"picker--default","path":"/picker","source":file}),
        ]
        .into();
        assert_eq!(exploration(&before, &task)?.unwrap(), approved);
        let feature = json!({"kind":"feature","paths":["Picker.tsx"]});
        assert!(resolve(&before, &task, &feature).is_err());
        let mut lifted = task.clone();
        lifted.events.push(Event {
            kind: "feedback".into(),
            text: "Change the component too, not just stories".into(),
            ..Default::default()
        });
        assert!(resolve(&before, &lifted, &feature).is_ok());
        assert_eq!(exploration(&before, &lifted)?, None);
        task.options = json!({"writeScope":{"kind":"story","paths":[file],"story":"Phone"}});
        let grant = resolve(&before, &task, &json!({"kind":"story","paths":[file]}))?;
        assert_eq!(grant["story"], "Phone");
        assert_eq!(exploration(&before, &task)?.unwrap(), grant);
        fs::write(
            after.join(file),
            "export const Default = {}\nexport const Phone = { args:{phone:true} }\n",
        )?;
        validate(&before, &after, &grant)?;
        fs::write(
            after.join(file),
            "export const Default = {hidden:true}\nexport const Phone = { args:{phone:true} }\n",
        )?;
        assert!(
            validate(&before, &after, &grant)
                .unwrap_err()
                .to_string()
                .contains("sibling")
        );
        for path in [
            "package.json",
            "package-lock.json",
            "Picker.tsx",
            "Other.stories.ts",
            ".storybook/main.ts",
        ] {
            fs::create_dir_all(after.join(path).parent().unwrap())?;
            fs::write(after.join(path), "")?;
            assert!(
                validate(&before, &after, &grant)
                    .unwrap_err()
                    .to_string()
                    .contains(path)
            );
        }
        Ok(())
    }
}
