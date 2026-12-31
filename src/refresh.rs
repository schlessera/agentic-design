//! A source refresh builds a private comparison. Only the final transaction
//! changes which baseline and alternatives the reviewer sees.
use crate::logs::process::LoggedCommand;
use crate::status::{CaseStatus, EventStatus, Flow, PatchStatus, RefreshStatus, RevisionStatus};
use crate::{
    freshness::{changes, compare},
    jobs::Jobs,
    model::{Revision, Task, round_number},
    service::Service,
    source,
    store::Store,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::Write,
    os::unix::fs::MetadataExt,
    path::Path,
    process::Command,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

// Applying our own patch must not start a second round of builds or invalidate
// its undo record. The delivery operation owns the checkout until undo.
fn applied(store: &Store, task: &Task) -> Result<bool> {
    let dir = store.root(task).join("deliveries");
    if !dir.is_dir() {
        return Ok(false);
    }
    for entry in fs::read_dir(dir)? {
        let path = entry?.path().join("operation.json");
        if path.is_file() {
            let plan: Value = serde_json::from_slice(&fs::read(path)?)?;
            if plan["baselineId"] == task.revisions[0].id
                && [
                    PatchStatus::Applying,
                    PatchStatus::Applied,
                    PatchStatus::Undoing,
                ]
                .iter()
                .any(|s| plan["status"] == *s)
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

// No rehash of a large project on every UI poll. Porcelain v2 includes the
// branch, HEAD, index blobs and paths. Stat dirty files too: a second save
// usually leaves Git's status unchanged. Decisions always use full hashes.
fn hint(task: &Task) -> Option<u64> {
    fn observe(root: &Path, hash: &mut DefaultHasher) -> Option<()> {
        let output = Command::new("git")
            .current_dir(root)
            .args([
                "--no-optional-locks",
                "status",
                "--porcelain=v2",
                "--branch",
                "--no-renames",
                "--untracked-files=all",
                "-z",
            ])
            .logged_output("status")
            .ok()?;
        if !output.status.success() {
            return None;
        }
        output.stdout.hash(hash);
        for row in output.stdout.split(|b| *b == 0) {
            let (path, submodule) = match row.first() {
                None | Some(b'#') => continue,
                Some(b'?') => (row.get(2..)?, false),
                Some(b'1') => (
                    row.splitn(9, |b| *b == b' ').nth(8)?,
                    row.get(5) == Some(&b'S'),
                ),
                // A merge conflict
                Some(b'u') => (
                    row.splitn(11, |b| *b == b' ').nth(10)?,
                    row.get(5) == Some(&b'S'),
                ),
                _ => return None,
            };
            let file = root.join(std::str::from_utf8(path).ok()?);
            if submodule && file.join(".git").exists() {
                observe(&file, hash)?;
            } else if let Ok(meta) = file.symlink_metadata() {
                (meta.ino(), meta.len(), meta.ctime(), meta.ctime_nsec()).hash(hash);
            }
        }
        Some(())
    }
    let mut hash = DefaultHasher::new();
    task.revisions[0].id.hash(&mut hash);
    observe(&task.checkout, &mut hash)?;
    Some(hash.finish())
}

const STANDALONE: &str = "Choose a project with a Git checkout";

struct Poll {
    started: Instant,
    hint: Option<u64>,
}

// An open workspace polls task.get. Coalesce polls across tabs and perform
// Git work off the request path. Closed projects need no timer.
pub fn watch(service: &Arc<Service>, task: &Task) {
    if task.standalone
        || task.options["archive"].is_object()
        || task.baseline
            && matches!(
                task.revisions[0].status,
                RevisionStatus::Draft | RevisionStatus::Building
            )
    {
        return;
    }
    static POLLS: LazyLock<Mutex<HashMap<String, Poll>>> = LazyLock::new(Mutex::default);
    let mut polls = POLLS.lock().unwrap();
    polls.retain(|_, p| p.started.elapsed() < Duration::from_secs(30));
    if polls
        .get(&task.id)
        .is_some_and(|p| p.started.elapsed() < Duration::from_secs(1))
    {
        return;
    }
    let started = Instant::now();
    let previous = polls
        .insert(
            task.id.clone(),
            Poll {
                started,
                hint: None,
            },
        )
        .and_then(|p| p.hint);
    let task = task.clone();
    let worker = service.clone();
    service.refreshes.spawn(move || {
        let current = hint(&task);
        if (previous.is_none() || current != previous || task.refresh["stale"] == true)
            && let Err(e) = refresh(&worker.store, &worker.jobs, &task, None, true)
        {
            // A missing checkout may stay unavailable across many polls.
            if task.refresh.status() != Some(RefreshStatus::Failed) {
                crate::logs::record(
                    "refresh.auto",
                    json!({
                        "source":"core","taskId":task.id,"outcome":"error","reason":crate::logs::reason(&e),
                        "durationMs":crate::logs::millis(started)
                    }),
                );
            }
            return;
        }
        if let Some(p) = POLLS.lock().unwrap().get_mut(&task.id)
            && p.started == started
        {
            p.hint = current;
        }
    });
}

/// Rebuild Current and its open alternatives from the present source.
pub fn update(store: &Store, jobs: &Jobs, task: &Task, claim: Option<&str>) -> Result<Task> {
    ensure!(!task.standalone, STANDALONE);
    refresh(store, jobs, task, claim, false)?;
    store.get(&task.id)
}

/// List source changes since Current was built.
pub fn inspect(store: &Store, task: &Task) -> Result<Value> {
    ensure!(!task.standalone, STANDALONE);
    changes(store, task)
}

fn checkout_branch(root: &Path) -> Result<String> {
    match source::branch_fast(root) {
        Some(branch) => Ok(branch),
        None => crate::checkout::branch(root),
    }
}

enum RefreshInput<'a> {
    Prepared(&'a source::Manifest, source::PreparedRefresh),
    Legacy,
}

fn refresh(
    store: &Store,
    jobs: &Jobs,
    original: &Task,
    claim: Option<&str>,
    auto: bool,
) -> Result<()> {
    let id = &original.id;
    let lock = fs::File::create(store.root(original).join("refresh.lock"))?;
    if auto {
        if fs2::FileExt::try_lock_exclusive(&lock).is_err() {
            return Ok(());
        }
    } else {
        fs2::FileExt::lock_exclusive(&lock)?;
    }
    let task = store.get(id)?;
    if claim.is_some() {
        store.claimed(id, claim, None, |_| Ok(()))?;
    }
    let prev_manifest = fs::read(store.manifest(&task))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<source::Manifest>(&bytes).ok());
    let (changed_files, prepared) = if let Some(prev) = &prev_manifest {
        let maybe =
            source::probe_refresh(&task.checkout, prev, &task.branch, crate::checkout::branch)
                .inspect_err(|error| {
                    let _ = store.update(id, |t| {
                        t.refresh = Flow::start(
                            RefreshStatus::Failed,
                            json!({"error":format!("{error:#}"),"blocked":true,"stale":true}),
                        );
                        Ok(())
                    });
                })?;
        let Some(prepared) = maybe else {
            // A restart may have interrupted a build just as the edit was reverted.
            if task.refresh["stale"] == true {
                store.update(id, |t| {
                    t.refresh = Flow::default();
                    Ok(())
                })?;
            }
            return Ok(());
        };
        (json!(prepared.changed_files), Some(prepared))
    } else {
        let change = changes(store, &task).inspect_err(|error| {
            let _ = store.update(id, |t| {
                t.refresh = Flow::start(
                    RefreshStatus::Failed,
                    json!({"error":format!("{error:#}"),"blocked":true,"stale":true}),
                );
                Ok(())
            });
        })?;
        if change["changed"] == false {
            if task.refresh["stale"] == true {
                store.update(id, |t| {
                    t.refresh = Flow::default();
                    Ok(())
                })?;
            }
            return Ok(());
        }
        (change["changedFiles"].clone(), None)
    };
    // Keep an interrupted server comparison available for an explicit retry.
    // Polling an open Studio must not keep uploading files or switch to local
    // execution when a permission is withdrawn mid-refresh.
    if auto && task.refresh["retryRequired"] == true {
        return Ok(());
    }
    let guard = crate::checkout::lock(&store.home, &task.checkout)?;
    if auto && applied(store, &task)? {
        return Ok(());
    }
    let mut baseline = Revision::draft("Current".into(), None);
    baseline.previous_id = Some(task.revisions[0].id.clone());
    let mut next = vec![baseline];
    let task = store.update(id, |t| {
        ensure!(
            t.revisions[0].id == task.revisions[0].id && t.checkout == task.checkout,
            "The project changed. Retry refresh."
        );
        t.execution = crate::policy::execution(&t.checkout, &t.execution)?.into();
        t.refresh = Flow::start(
            RefreshStatus::Building,
            json!({"buildingId":next[0].id, "blocked":true,
            "stale":true, "changedFiles":changed_files}),
        );
        Ok(t.clone())
    })?;
    drop(guard);
    let started = Instant::now();
    let input = match (&prev_manifest, prepared) {
        (Some(prev), Some(prep)) => RefreshInput::Prepared(prev, prep),
        _ => RefreshInput::Legacy,
    };
    let result = rebuild(store, jobs, &task, &mut next, claim, input);
    if auto && result.is_ok() {
        let failed = next
            .iter()
            .filter(|r| {
                matches!(
                    r.status,
                    RevisionStatus::Failed | RevisionStatus::Interrupted
                )
            })
            .count();
        crate::logs::record(
            "refresh.auto",
            json!({
                "source":"core","taskId":id,"revisionId":next[0].id,
                "outcome":if failed == 0 { "ok" } else { "error" },
                "durationMs":crate::logs::millis(started),"revisions":next.len(),"failed":failed
            }),
        );
    }
    if let Err(error) = &result {
        store.update(id, |t| {
            if t.refresh["buildingId"] == next[0].id {
                t.refresh = Flow::start(
                    RefreshStatus::Failed,
                    json!({"error":format!("{error:#}"),
                    "retryRequired":error.is::<InterruptedRefresh>(),
                    "blocked":true, "stale":true, "changedFiles":changed_files}),
                );
            }
            Ok(())
        })?;
        for r in next {
            let _ = fs::remove_dir_all(store.root(&task).join(r.id));
            if let Some(attempt) = r.attempt {
                let _ = fs::remove_dir_all(store.root(&task).join(&attempt));
                let _ = fs::remove_dir_all(store.home.join("jobs").join(attempt));
            }
        }
    }
    result
}

fn active(task: &Task) -> Vec<&Revision> {
    let round = task
        .revisions
        .iter()
        .filter(|r| !r.superseded)
        .filter_map(|r| round_number(&r.label))
        .max();
    let locked = task
        .locked_id
        .as_deref()
        .and_then(|key| task.revision(key).ok());
    task.revisions
        .iter()
        .filter(|r| {
            r.label != "Current"
                && r.role != "implementation"
                && !r.superseded
                && (r.visible() || r.refreshed && r.editable())
                && (round_number(&r.label) == round
                    || locked.is_some_and(|l| l.label == r.label)
                    || task.pending_lock["revisionId"] == r.id
                    || task.pending_lock["replacementId"] == r.id)
        })
        .collect()
}

fn replay(
    store: &Store,
    task: &Task,
    old: &Revision,
    new: &Revision,
    manifest: &source::Manifest,
) -> Result<()> {
    // When the previous refresh failed, try the last working design against
    // this snapshot. Never treat a failed or partial replay as the design.
    let mut design = old;
    for _ in 0..task.revisions.len() {
        if design.visible() {
            break;
        }
        design = task.revision(
            design
                .previous_id
                .as_deref()
                .context("Missing previous design")?,
        )?;
    }
    ensure!(
        design.visible(),
        "No working design in this revision's history"
    );
    let patch = store
        .root(task)
        .join(design.attempt.as_ref().context("Missing design attempt")?)
        .join("changes.patch");
    let dest = store.working_copy(task, new);
    fs::create_dir(dest.parent().unwrap())?;
    source::copy_tree(&store.snapshot(task, &task.revisions[0]), &dest)?;
    let out = Command::new("git")
        .current_dir(&dest)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env("GIT_CEILING_DIRECTORIES", dest.parent().unwrap())
        .args([
            "apply",
            "--no-index",
            "--whitespace=nowarn",
            "--numstat",
            "-z",
            "--apply",
            "--",
        ])
        .arg(patch)
        .logged_output("apply")?;
    ensure!(
        out.status.success(),
        "Design conflict in {}. Inspect the previous revision. {}",
        old.label,
        String::from_utf8_lossy(&out.stderr).trim()
    );
    manifest.restore_replay_modes(&dest, &out.stdout)
}

#[derive(Debug)]
struct InterruptedRefresh;

impl std::fmt::Display for InterruptedRefresh {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Server preview interrupted. Check the build location and retry refresh."
        )
    }
}

fn rebuild(
    store: &Store,
    jobs: &Jobs,
    task: &Task,
    next: &mut Vec<Revision>,
    claim: Option<&str>,
    input: RefreshInput<'_>,
) -> Result<()> {
    let target = crate::offload::target(&store.home, &task.checkout).context(InterruptedRefresh)?;
    let dir = store.root(task).join(&next[0].id);
    fs::create_dir(&dir)?;
    let source_dir = dir.join("source");
    let (manifest, scope, branch, captured_changed_files, observed) = match input {
        RefreshInput::Prepared(prev_manifest, prepared) => {
            let branch = prepared.branch.clone();
            let prev_snapshot = store.snapshot(task, &task.revisions[0]);
            let (manifest, observed) = source::materialize_refresh_unverified(
                &task.checkout,
                &prev_snapshot,
                prev_manifest,
                prepared,
                &source_dir,
            )?;
            let req_id = crate::logs::request_id();
            let (verified, scope) = std::thread::scope(|s| {
                let v = s.spawn(|| {
                    crate::logs::scoped(req_id, || {
                        source::verify_observed(&task.checkout, &manifest, Some(&observed))
                    })
                });
                let scope = crate::packages::plan(task, &source_dir);
                (v.join().unwrap(), scope)
            });
            verified?;
            if target.is_some() && task.input_scope.is_some() && task.input_scope != scope {
                return Err(anyhow::anyhow!(
                    "Server preview scope changed. Check dependencies or reopen with options.fullProject."
                )
                .context(InterruptedRefresh));
            }
            ensure!(
                manifest != *prev_manifest || branch != task.branch,
                "Source edit was reverted. Retry."
            );
            let changed_files = json!(prev_manifest.diff_files(&manifest));
            (manifest, scope, branch, changed_files, Some(observed))
        }
        RefreshInput::Legacy => {
            let manifest = source::capture(&task.checkout, &source_dir)?;
            let scope = crate::packages::plan(task, &source_dir);
            if target.is_some() && task.input_scope.is_some() && task.input_scope != scope {
                return Err(anyhow::anyhow!(
                    "Server preview scope changed. Check dependencies or reopen with options.fullProject."
                )
                .context(InterruptedRefresh));
            }
            let branch = checkout_branch(&task.checkout)?;
            let captured = compare(store, task, &manifest, &branch)?;
            ensure!(
                captured["changed"] == true,
                "Source edit was reverted. Retry."
            );
            (
                manifest,
                scope,
                branch,
                captured["changedFiles"].clone(),
                None,
            )
        }
    };
    let mut staged = task.clone();
    staged.revisions[0] = next[0].clone();
    staged.input_scope = scope.clone();
    for old in active(task) {
        let mut r = Revision::draft(old.label.clone(), old.parent.clone());
        r.base_id = Some(next[0].id.clone());
        r.previous_id = Some(old.id.clone());
        r.refreshed = true;
        r.views = old.views.clone();
        if (old.screen_review.is_some() || task.view == "screen")
            && !r.views.iter().any(|v| v == "screen")
        {
            r.views.push("screen".into());
        }
        r.references = old.references.clone();
        r.title = old.title.clone();
        r.intent = old.intent.clone();
        next.push(r);
    }
    let manifest_tmp = dir.join("manifest.json.tmp");
    let mut manifest_synced = false;
    if target.is_none() && next.len() > 1 {
        let queue = Mutex::new(
            std::mem::take(next)
                .into_iter()
                .enumerate()
                .collect::<std::collections::VecDeque<_>>(),
        );
        let results: Mutex<Vec<(usize, Revision)>> = Mutex::new(Vec::new());
        let fatal: Mutex<Option<anyhow::Error>> = Mutex::new(None);
        let request_id = crate::logs::request_id();
        let workers = queue.lock().unwrap().len().min(4);
        let manifest_write = std::thread::scope(|s| {
            let manifest_ref = &manifest;
            let manifest_tmp_ref = &manifest_tmp;
            let writer = s.spawn(move || -> Result<()> {
                let mut file = fs::File::create(manifest_tmp_ref)?;
                file.write_all(&serde_json::to_vec(manifest_ref)?)?;
                file.sync_all()?;
                Ok(())
            });
            for _ in 0..workers {
                let queue = &queue;
                let results = &results;
                let fatal = &fatal;
                let staged = &staged;
                let manifest = &manifest;
                let request_id = request_id.clone();
                s.spawn(move || {
                    crate::logs::scoped(request_id, || {
                        loop {
                            let item = queue.lock().unwrap().pop_front();
                            let Some((idx, mut r)) = item else { break };
                            let result = if r.refreshed {
                                match task.revision(r.previous_id.as_ref().unwrap()) {
                                    Ok(old) => {
                                        replay(store, staged, old, &r, manifest).and_then(|_| {
                                            jobs.build_refresh(store, staged, &mut r, None)
                                        })
                                    }
                                    Err(e) => {
                                        let mut slot = fatal.lock().unwrap();
                                        if slot.is_none() {
                                            *slot = Some(e);
                                        }
                                        return;
                                    }
                                }
                            } else if task.baseline {
                                jobs.build_refresh(store, staged, &mut r, None)
                            } else {
                                Ok(())
                            };
                            if let Err(e) = result {
                                Jobs::record_failure(&mut r, task.execution == "container", &e);
                            }
                            results.lock().unwrap().push((idx, r));
                        }
                    });
                });
            }
            writer.join().unwrap()
        });
        if let Some(err) = fatal.into_inner().unwrap() {
            return Err(err);
        }
        manifest_write?;
        manifest_synced = true;
        let mut built = results.into_inner().unwrap();
        built.sort_by_key(|(idx, _)| *idx);
        *next = built.into_iter().map(|(_, r)| r).collect();
    } else {
        for r in next.iter_mut() {
            let result = if r.refreshed {
                let old = task.revision(r.previous_id.as_ref().unwrap())?;
                replay(store, &staged, old, r, &manifest)
                    .and_then(|_| jobs.build_refresh(store, &staged, r, target.as_ref()))
            } else if task.baseline {
                jobs.build_refresh(store, &staged, r, target.as_ref())
            } else {
                Ok(())
            };
            if let Err(e) = result {
                Jobs::record_failure(r, task.execution == "container", &e);
                if target.is_some() && r.status == RevisionStatus::Interrupted {
                    return Err(e.context(InterruptedRefresh));
                }
            }
        }
    }
    // Never switch a comparison after another checkout save or a new round.
    let _guard = crate::checkout::lock(&store.home, &task.checkout)?;
    if target.is_some()
        && crate::offload::target(&store.home, &task.checkout).context(InterruptedRefresh)?
            != target
    {
        return Err(anyhow::anyhow!("Build permission changed").context(InterruptedRefresh));
    }
    source::verify_observed(&task.checkout, &manifest, observed.as_ref())?;
    ensure!(
        branch == checkout_branch(&task.checkout)?,
        "Branch changed during refresh. Retry."
    );
    // The saved task decides which baseline is current. Until then, the
    // manifest of the previous one must stay as it is.
    let manifest_path = dir.join("manifest.json");
    if manifest_synced {
        fs::rename(&manifest_tmp, &manifest_path)?;
    } else {
        let mut file = fs::File::create(&manifest_path)?;
        file.write_all(&serde_json::to_vec(&manifest)?)?;
        file.sync_all()?;
    }
    let publish = |t: &mut Task| {
        ensure!(
            t.refresh["buildingId"] == next[0].id
                && t.checkout == task.checkout
                && t.revisions[0].id == task.revisions[0].id
                && active(t)
                    .iter()
                    .map(|r| &r.id)
                    .eq(active(task).iter().map(|r| &r.id)),
            "Comparison changed during refresh. Retry."
        );
        t.input_scope = scope;
        t.head = manifest.head;
        t.index = manifest.index;
        t.branch = branch;
        t.refresh["changedFiles"] = captured_changed_files;
        publish_comparison(t, next)
    };
    if claim.is_some() {
        store.claimed(&task.id, claim, None, publish)
    } else {
        store.update(&task.id, publish)
    }
}

fn publish_comparison(t: &mut Task, next: &[Revision]) -> Result<()> {
    let mut replacements = vec![];
    for r in next {
        let old = r.previous_id.as_deref().unwrap();
        t.edit(old)?.superseded = true;
        replacements
            .push(json!({"label":r.label,"previousId":old,"revisionId":r.id,"status":r.status}));
        if t.pending_lock["revisionId"] == old || t.pending_lock["replacementId"] == old {
            t.pending_lock["stale"] = json!(true);
            t.pending_lock["replacementId"] = json!(r.id);
        }
        for event in &mut t.events {
            if matches!(event.kind.as_str(), "recheck" | "verify")
                && event.revision_id.as_deref() == Some(old)
                && event.status != EventStatus::Acted
            {
                event.status = EventStatus::Acted;
                event.status_note =
                    Some("Source changed. Review the replacement before locking.".into());
            }
        }
    }
    // A refresh never authorizes moving a lock. Keep the old evidence and
    // make every affected state require fresh verification on the next lock.
    if t.locked_id.is_some() {
        for case in &mut t.cases {
            if case.status == CaseStatus::Ready {
                case.status = CaseStatus::Pending;
            }
        }
    }
    t.revisions.insert(0, next[0].clone());
    t.revisions.extend_from_slice(&next[1..]);
    t.refresh = Flow::start(
        RefreshStatus::Ready,
        json!({"blocked":false,"stale":false,
        "changedFiles":t.refresh["changedFiles"], "replacements":replacements}),
    );
    Ok(())
}
