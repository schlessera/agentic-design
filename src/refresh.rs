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
    collections::{HashMap, HashSet},
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::Write,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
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
fn hint(baseline_id: &str, checkout: &Path) -> Option<u64> {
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
    baseline_id.hash(&mut hash);
    observe(checkout, &mut hash)?;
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
    if polls
        .get(task.id.as_str())
        .is_some_and(|p| p.started.elapsed() < Duration::from_secs(1))
    {
        return;
    }
    polls.retain(|_, p| p.started.elapsed() < Duration::from_secs(30));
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
    drop(polls);
    let task_id = task.id.clone();
    let baseline_id = task.revisions[0].id.clone();
    let checkout = task.checkout.clone();
    let stale = task.refresh["stale"] == true;
    let failed = task.refresh.status() == Some(RefreshStatus::Failed);
    let worker = service.clone();
    service.refreshes.spawn(move || {
        let current = hint(&baseline_id, &checkout);
        if (previous.is_none() || current != previous || stale)
            && let Err(e) = refresh(&worker.store, &worker.jobs, &task_id, None, true)
        {
            // A missing checkout may stay unavailable across many polls.
            if !failed {
                crate::logs::record(
                    "refresh.auto",
                    json!({
                        "source":"core","taskId":task_id,"outcome":"error","reason":crate::logs::reason(&e),
                        "durationMs":crate::logs::millis(started)
                    }),
                );
            }
            return;
        }
        if let Some(p) = POLLS.lock().unwrap().get_mut(&task_id)
            && p.started == started
        {
            p.hint = current;
        }
    });
}

/// Rebuild Current and its open alternatives from the present source.
pub fn update(store: &Store, jobs: &Jobs, task: &Task, claim: Option<&str>) -> Result<Task> {
    ensure!(!task.standalone, STANDALONE);
    match refresh(store, jobs, &task.id, claim, false)? {
        Some(updated) => Ok(updated),
        None => store.get(&task.id),
    }
}

/// List source changes since Current was built.
pub fn inspect(store: &Store, task: &Task) -> Result<Value> {
    ensure!(!task.standalone, STANDALONE);
    changes(store, task)
}

fn checkout_branch(root: &Path) -> Result<String> {
    crate::checkout::branch(root)
}

struct MaterializedRefresh {
    target: Option<crate::offload::Target>,
    dir: PathBuf,
    source_dir: PathBuf,
    manifest: source::Manifest,
    observed: HashMap<PathBuf, source::FileMetaKey>,
    verify_meta: Option<source::RefreshVerifyMeta>,
    scope: Option<crate::scope::Scope>,
    branch: String,
    changed_files: Value,
}

enum RefreshInput {
    Materialized(Box<Result<MaterializedRefresh>>),
    Legacy,
}

fn refresh(
    store: &Store,
    jobs: &Jobs,
    id: &str,
    claim: Option<&str>,
    auto: bool,
) -> Result<Option<Task>> {
    let lock = fs::File::create(store.home.join("tasks").join(id).join("refresh.lock"))?;
    if auto {
        if fs2::FileExt::try_lock_exclusive(&lock).is_err() {
            return Ok(None);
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
                let updated = store.update(id, |t| {
                    t.refresh = Flow::default();
                    Ok(t.clone())
                })?;
                return Ok(Some(updated));
            }
            return Ok(Some(task));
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
                let updated = store.update(id, |t| {
                    t.refresh = Flow::default();
                    Ok(t.clone())
                })?;
                return Ok(Some(updated));
            }
            return Ok(Some(task));
        }
        (change["changedFiles"].clone(), None)
    };
    // Keep an interrupted server comparison available for an explicit retry.
    // Polling an open Studio must not keep uploading files or switch to local
    // execution when a permission is withdrawn mid-refresh.
    if auto && task.refresh["retryRequired"] == true {
        return Ok(None);
    }
    let guard = crate::checkout::lock(&store.home, &task.checkout)?;
    if auto && applied(store, &task)? {
        return Ok(None);
    }
    let mut baseline = Revision::draft("Current".into(), None);
    baseline.previous_id = Some(task.revisions[0].id.clone());
    let mut next = vec![baseline];
    let prior_options = task.options.clone();
    let prior_standalone = task.standalone;
    let baseline_id = next[0].id.clone();
    let req_id = crate::logs::request_id();
    let (task_res, input) = if let (Some(prev), Some(prep)) = (&prev_manifest, prepared) {
        let dir = store.root(&task).join(&baseline_id);
        let source_dir = dir.join("source");
        let prev_snapshot = store.snapshot(&task, &task.revisions[0]);
        let (task_res, mat_res) = std::thread::scope(|s| {
            let task_ref = &task;
            let checkout_ref = &task.checkout;
            let dir_ref = &dir;
            let source_dir_ref = &source_dir;
            let prev_snapshot_ref = &prev_snapshot;
            let mat_handle = s.spawn(move || -> Result<MaterializedRefresh> {
                crate::logs::scoped(req_id, || {
                    let target = crate::offload::target(&store.home, checkout_ref)
                        .context(InterruptedRefresh)?;
                    fs::create_dir(dir_ref)?;
                    let branch = prep.branch.clone();
                    let (manifest, observed, verify_meta) = source::materialize_refresh_unverified(
                        checkout_ref,
                        prev_snapshot_ref,
                        prev,
                        prep,
                        source_dir_ref,
                    )?;
                    let scope = if target.is_some() {
                        let inner_req = crate::logs::request_id();
                        let (verified, scope) = std::thread::scope(|s2| {
                            let v = s2.spawn(|| {
                                crate::logs::scoped(inner_req, || {
                                    source::verify_observed_fast(
                                        checkout_ref,
                                        &manifest,
                                        Some(&observed),
                                        verify_meta.as_ref(),
                                    )
                                })
                            });
                            let scope = crate::packages::plan(task_ref, source_dir_ref);
                            (v.join().unwrap(), scope)
                        });
                        verified?;
                        scope
                    } else {
                        crate::packages::plan(task_ref, source_dir_ref)
                    };
                    ensure!(
                        manifest != *prev || branch != task_ref.branch,
                        "Source edit was reverted. Retry."
                    );
                    let changed_files = json!(prev.diff_files(&manifest));
                    Ok(MaterializedRefresh {
                        target,
                        dir: dir_ref.clone(),
                        source_dir: source_dir_ref.clone(),
                        manifest,
                        observed,
                        verify_meta,
                        scope,
                        branch,
                        changed_files,
                    })
                })
            });
            let updated = store.update(id, |t| {
                ensure!(
                    t.revisions[0].id == task.revisions[0].id && t.checkout == task.checkout,
                    "The project changed. Retry refresh."
                );
                t.execution = crate::policy::execution(&t.checkout, &t.execution)?.into();
                t.refresh = Flow::start(
                    RefreshStatus::Building,
                    json!({"buildingId":baseline_id, "blocked":true,
                    "stale":true, "changedFiles":changed_files}),
                );
                Ok(t.clone())
            });
            drop(guard);
            (updated, mat_handle.join().unwrap())
        });
        (task_res, RefreshInput::Materialized(Box::new(mat_res)))
    } else {
        let updated = store.update(id, |t| {
            ensure!(
                t.revisions[0].id == task.revisions[0].id && t.checkout == task.checkout,
                "The project changed. Retry refresh."
            );
            t.execution = crate::policy::execution(&t.checkout, &t.execution)?.into();
            t.refresh = Flow::start(
                RefreshStatus::Building,
                json!({"buildingId":baseline_id, "blocked":true,
                "stale":true, "changedFiles":changed_files}),
            );
            Ok(t.clone())
        });
        drop(guard);
        (updated, RefreshInput::Legacy)
    };
    let task = match task_res {
        Ok(updated) => updated,
        Err(err) => {
            let _ = fs::remove_dir_all(store.root(&task).join(&next[0].id));
            return Err(err);
        }
    };
    let input = match input {
        RefreshInput::Materialized(mut boxed)
            if task.options != prior_options || task.standalone != prior_standalone =>
        {
            if let Ok(mat) = boxed.as_mut() {
                mat.scope = crate::packages::plan(&task, &mat.source_dir);
            }
            RefreshInput::Materialized(boxed)
        }
        other => other,
    };
    let started = Instant::now();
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
    result.map(Some)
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

fn parse_hunk_range(token: &[u8], prefix: u8) -> Option<(usize, usize)> {
    let rest = token.strip_prefix(&[prefix])?;
    let text = std::str::from_utf8(rest).ok()?;
    match text.split_once(',') {
        Some((start, count)) => Some((start.parse().ok()?, count.parse().ok()?)),
        None => Some((text.parse().ok()?, 1)),
    }
}

fn parse_hunk_header(line: &[u8]) -> Option<(usize, usize, usize, usize)> {
    let rest = line.strip_prefix(b"@@ ")?;
    let end = rest.windows(3).position(|w| w == b" @@")?;
    let header = &rest[..end];
    let mut parts = header.split(|&b| b == b' ');
    let old = parts.next()?;
    let new = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let (old_start, old_count) = parse_hunk_range(old, b'-')?;
    let (new_start, new_count) = parse_hunk_range(new, b'+')?;
    Some((old_start, old_count, new_start, new_count))
}

fn matches_diff_line(actual: &[u8], content: &[u8], has_nl: bool) -> bool {
    if has_nl {
        actual.len() == content.len() + 1
            && actual.ends_with(b"\n")
            && &actual[..content.len()] == content
    } else {
        actual == content
    }
}

fn parents_are_real_dirs(dest: &Path, rel: &str) -> bool {
    let mut cur = dest.to_path_buf();
    if let Some(parent) = Path::new(rel).parent() {
        for comp in parent.components() {
            cur.push(comp);
            match fs::symlink_metadata(&cur) {
                Ok(m) if m.is_dir() => {}
                _ => return false,
            }
        }
    }
    true
}

// Fast-path exact unified-diff replay for standard text edits to existing
// regular files. Returns Ok(false) without mutating `dest` on any binary
// patch, mode/file lifecycle change, symlink, offset, or conflict so callers
// fall back cleanly to `git apply`.
fn try_apply_simple_patch(dest: &Path, patch: &[u8]) -> Result<bool> {
    if patch.is_empty() {
        return Ok(false);
    }
    let trimmed = patch.strip_suffix(b"\n").unwrap_or(patch);
    let lines: Vec<&[u8]> = trimmed.split(|&b| b == b'\n').collect();
    if lines.is_empty() {
        return Ok(false);
    }
    let mut seen_paths: HashSet<String> = HashSet::new();
    let mut updates: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let Some(rest) = lines[i].strip_prefix(b"diff --git a/") else {
            return Ok(false);
        };
        if rest.len() < 5 || !(rest.len() - 3).is_multiple_of(2) {
            return Ok(false);
        }
        let half = (rest.len() - 3) / 2;
        if &rest[half..half + 3] != b" b/" || rest[..half] != rest[half + 3..] {
            return Ok(false);
        }
        let Ok(rel) = std::str::from_utf8(&rest[..half]) else {
            return Ok(false);
        };
        if rel.is_empty()
            || rel.contains(['\r', '\0', '\t', '"', '\\'])
            || crate::checkout::validate_path(rel).is_err()
            || !seen_paths.insert(rel.to_owned())
        {
            return Ok(false);
        }
        i += 1;

        if let Some(index_line) = lines.get(i).and_then(|l| l.strip_prefix(b"index ")) {
            if index_line.ends_with(b"\r") {
                return Ok(false);
            }
            let parts: Vec<&[u8]> = index_line.split(|&b| b == b' ').collect();
            match parts.as_slice() {
                [_hashes] => {}
                [_hashes, mode] if *mode == b"100644" || *mode == b"100755" => {}
                _ => return Ok(false),
            }
            i += 1;
        }

        if lines.get(i).and_then(|l| l.strip_prefix(b"--- a/")) != Some(rel.as_bytes())
            || lines.get(i + 1).and_then(|l| l.strip_prefix(b"+++ b/")) != Some(rel.as_bytes())
        {
            return Ok(false);
        }
        i += 2;

        if !parents_are_real_dirs(dest, rel) {
            return Ok(false);
        }
        let target = dest.join(rel);
        let meta = match fs::symlink_metadata(&target) {
            Ok(m) if m.is_file() => m,
            _ => return Ok(false),
        };
        if meta.permissions().mode() & 0o200 == 0 {
            return Ok(false);
        }

        let orig = fs::read(&target)?;
        let orig_lines: Vec<&[u8]> = orig.split_inclusive(|&b| b == b'\n').collect();
        let mut out = Vec::with_capacity(orig.len() + 64);
        let mut orig_pos = 0usize;
        let mut hunk_count = 0usize;

        while i < lines.len() && !lines[i].starts_with(b"diff --git ") {
            let Some((old_start, old_count, _new_start, new_count)) = parse_hunk_header(lines[i])
            else {
                return Ok(false);
            };
            let target_idx = if old_count == 0 {
                old_start
            } else {
                match old_start.checked_sub(1) {
                    Some(v) => v,
                    None => return Ok(false),
                }
            };
            if target_idx < orig_pos || target_idx > orig_lines.len() {
                return Ok(false);
            }
            for line in &orig_lines[orig_pos..target_idx] {
                out.extend_from_slice(line);
            }
            orig_pos = target_idx;
            i += 1;

            let mut seen_old = 0usize;
            let mut seen_new = 0usize;
            while seen_old < old_count || seen_new < new_count {
                let Some(&raw_line) = lines.get(i) else {
                    return Ok(false);
                };
                let Some(&tag) = raw_line.first() else {
                    return Ok(false);
                };
                let content = &raw_line[1..];
                i += 1;
                let has_nl =
                    if lines.get(i).copied() == Some(b"\\ No newline at end of file".as_slice()) {
                        i += 1;
                        false
                    } else {
                        true
                    };
                match tag {
                    b' ' => {
                        if orig_pos >= orig_lines.len()
                            || !matches_diff_line(orig_lines[orig_pos], content, has_nl)
                        {
                            return Ok(false);
                        }
                        out.extend_from_slice(orig_lines[orig_pos]);
                        orig_pos += 1;
                        seen_old += 1;
                        seen_new += 1;
                    }
                    b'-' => {
                        if orig_pos >= orig_lines.len()
                            || !matches_diff_line(orig_lines[orig_pos], content, has_nl)
                        {
                            return Ok(false);
                        }
                        orig_pos += 1;
                        seen_old += 1;
                    }
                    b'+' => {
                        out.extend_from_slice(content);
                        if has_nl {
                            out.push(b'\n');
                        }
                        seen_new += 1;
                    }
                    _ => return Ok(false),
                }
            }
            if seen_old != old_count || seen_new != new_count {
                return Ok(false);
            }
            if let Some(&next_line) = lines.get(i)
                && !next_line.starts_with(b"@@ ")
                && !next_line.starts_with(b"diff --git ")
            {
                return Ok(false);
            }
            hunk_count += 1;
        }

        if hunk_count == 0 {
            return Ok(false);
        }
        for line in &orig_lines[orig_pos..] {
            out.extend_from_slice(line);
        }
        updates.push((target, out));
    }

    if updates.is_empty() {
        return Ok(false);
    }
    for (target, bytes) in updates {
        fs::write(&target, &bytes)?;
    }
    Ok(true)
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
    if let Ok(patch_bytes) = fs::read(&patch)
        && try_apply_simple_patch(&dest, &patch_bytes)?
    {
        return Ok(());
    }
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
    input: RefreshInput,
) -> Result<Task> {
    let (target, dir, manifest, scope, branch, captured_changed_files, observed, verify_meta) =
        match input {
            RefreshInput::Materialized(mat_res) => {
                let mat = (*mat_res)?;
                if mat.target.is_some()
                    && task.input_scope.is_some()
                    && task.input_scope != mat.scope
                {
                    return Err(anyhow::anyhow!(
                    "Server preview scope changed. Check dependencies or reopen with options.fullProject."
                )
                .context(InterruptedRefresh));
                }
                (
                    mat.target,
                    mat.dir,
                    mat.manifest,
                    mat.scope,
                    mat.branch,
                    mat.changed_files,
                    Some(mat.observed),
                    mat.verify_meta,
                )
            }
            RefreshInput::Legacy => {
                let target = crate::offload::target(&store.home, &task.checkout)
                    .context(InterruptedRefresh)?;
                let dir = store.root(task).join(&next[0].id);
                fs::create_dir(&dir)?;
                let source_dir = dir.join("source");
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
                    target,
                    dir,
                    manifest,
                    scope,
                    branch,
                    captured["changedFiles"].clone(),
                    None,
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
        let run_worker = || {
            loop {
                let item = queue.lock().unwrap().pop_front();
                let Some((idx, mut r)) = item else { break };
                let result = if r.refreshed {
                    match task.revision(r.previous_id.as_ref().unwrap()) {
                        Ok(old) => replay(store, &staged, old, &r, &manifest)
                            .and_then(|_| jobs.build_refresh(store, &staged, &mut r, None)),
                        Err(e) => {
                            let mut slot = fatal.lock().unwrap();
                            if slot.is_none() {
                                *slot = Some(e);
                            }
                            return;
                        }
                    }
                } else if task.baseline {
                    jobs.build_refresh(store, &staged, &mut r, None)
                } else {
                    Ok(())
                };
                if let Err(e) = result {
                    Jobs::record_failure(&mut r, task.execution == "container", &e);
                }
                results.lock().unwrap().push((idx, r));
            }
        };
        let manifest_write = std::thread::scope(|s| {
            let manifest_ref = &manifest;
            let manifest_tmp_ref = &manifest_tmp;
            let writer = s.spawn(move || -> Result<()> {
                let mut file = fs::File::create(manifest_tmp_ref)?;
                file.write_all(&serde_json::to_vec(manifest_ref)?)?;
                file.sync_all()?;
                Ok(())
            });
            for _ in 1..workers {
                let request_id = request_id.clone();
                let run_worker = &run_worker;
                s.spawn(move || {
                    crate::logs::scoped(request_id, run_worker);
                });
            }
            run_worker();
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
    } else if target.is_none() {
        let manifest_write = std::thread::scope(|s| {
            let manifest_ref = &manifest;
            let manifest_tmp_ref = &manifest_tmp;
            let writer = s.spawn(move || -> Result<()> {
                let mut file = fs::File::create(manifest_tmp_ref)?;
                file.write_all(&serde_json::to_vec(manifest_ref)?)?;
                file.sync_all()?;
                Ok(())
            });
            for r in next.iter_mut() {
                let result = if r.refreshed {
                    match task.revision(r.previous_id.as_ref().unwrap()) {
                        Ok(old) => replay(store, &staged, old, r, &manifest)
                            .and_then(|_| jobs.build_refresh(store, &staged, r, None)),
                        Err(e) => return Err(e),
                    }
                } else if task.baseline {
                    jobs.build_refresh(store, &staged, r, None)
                } else {
                    Ok(())
                };
                if let Err(e) = result {
                    Jobs::record_failure(r, task.execution == "container", &e);
                }
            }
            writer.join().unwrap()
        });
        manifest_write?;
        manifest_synced = true;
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
    source::verify_observed_fast(
        &task.checkout,
        &manifest,
        observed.as_ref(),
        verify_meta.as_ref(),
    )?;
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
        publish_comparison(t, next)?;
        Ok(t.clone())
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn make_patch(base: &Path, cand: &Path) -> Result<Vec<u8>> {
        let tmp = tempfile::tempdir()?;
        let patch = tmp.path().join("changes.patch");
        source::diff(base, cand, &patch)?;
        Ok(fs::read(patch)?)
    }

    #[test]
    fn simple_patch_applies_text_multihunk_and_no_newline_preserving_mode() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().join("base");
        let cand = tmp.path().join("cand");
        let dest = tmp.path().join("dest");
        fs::create_dir_all(base.join("src"))?;
        fs::create_dir_all(cand.join("src"))?;
        let original = (1..=12).map(|i| format!("line {i}\n")).collect::<String>();
        let edited = original
            .replace("line 2\n", "line 2 edited\nadded line\n")
            .replace("line 11\n", "line 11 edited\n");
        fs::write(base.join("src/Picker.jsx"), &original)?;
        fs::write(cand.join("src/Picker.jsx"), &edited)?;
        fs::write(base.join("picker.txt"), "current")?;
        fs::write(cand.join("picker.txt"), "compact")?;
        fs::set_permissions(base.join("picker.txt"), fs::Permissions::from_mode(0o644))?;
        fs::set_permissions(cand.join("picker.txt"), fs::Permissions::from_mode(0o644))?;
        let patch = make_patch(&base, &cand)?;
        source::copy_tree(&base, &dest)?;
        fs::set_permissions(dest.join("picker.txt"), fs::Permissions::from_mode(0o644))?;
        assert!(try_apply_simple_patch(&dest, &patch)?);
        assert_eq!(fs::read_to_string(dest.join("src/Picker.jsx"))?, edited);
        assert_eq!(fs::read_to_string(dest.join("picker.txt"))?, "compact");
        assert_eq!(
            fs::metadata(dest.join("picker.txt"))?.permissions().mode() & 0o777,
            0o644
        );
        Ok(())
    }

    #[test]
    fn simple_patch_falls_back_cleanly_without_partial_writes() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().join("base");
        let cand = tmp.path().join("cand");
        fs::create_dir(&base)?;
        fs::create_dir(&cand)?;
        fs::write(base.join("a.txt"), "one\ntwo\n")?;
        fs::write(cand.join("a.txt"), "one\nTWO\n")?;
        fs::write(base.join("b.txt"), "alpha\nbeta\n")?;
        fs::write(cand.join("b.txt"), "alpha\nBETA\n")?;
        let patch = make_patch(&base, &cand)?;

        // Conflict on second file leaves first file untouched.
        let dest = tmp.path().join("conflict");
        source::copy_tree(&base, &dest)?;
        fs::write(dest.join("b.txt"), "alpha\nOTHER\n")?;
        assert!(!try_apply_simple_patch(&dest, &patch)?);
        assert_eq!(fs::read_to_string(dest.join("a.txt"))?, "one\ntwo\n");

        // Symlink target rejected cleanly.
        let sym_dest = tmp.path().join("sym");
        fs::create_dir(&sym_dest)?;
        fs::write(sym_dest.join("real.txt"), "one\ntwo\n")?;
        symlink("real.txt", sym_dest.join("a.txt"))?;
        fs::write(sym_dest.join("b.txt"), "alpha\nbeta\n")?;
        assert!(!try_apply_simple_patch(&sym_dest, &patch)?);
        assert_eq!(fs::read_to_string(sym_dest.join("real.txt"))?, "one\ntwo\n");

        // New file patch falls back to git apply.
        let add_cand = tmp.path().join("add_cand");
        source::copy_tree(&base, &add_cand)?;
        fs::write(add_cand.join("new.txt"), "brand new\n")?;
        let add_patch = make_patch(&base, &add_cand)?;
        let add_dest = tmp.path().join("add_dest");
        source::copy_tree(&base, &add_dest)?;
        assert!(!try_apply_simple_patch(&add_dest, &add_patch)?);
        Ok(())
    }
}
