//! Whether a checkout still has the source that a task was captured from.
use crate::{
    checkout, logs::process::LoggedCommand, model::Task, source, status::RefreshStatus,
    store::Store,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

const CACHE_LIMIT: usize = 64;

type CacheKey = (PathBuf, PathBuf, String);

#[derive(Clone)]
struct VerifiedState {
    manifest_bytes: Vec<u8>,
    head: String,
    index: String,
    raw_index_bytes: Vec<u8>,
    status_stdout: Vec<u8>,
    dirty_entries: Vec<(PathBuf, Option<String>)>,
    file_modes: Vec<(PathBuf, Option<u32>)>,
}

static FRESHNESS_CACHE: LazyLock<Mutex<HashMap<CacheKey, VerifiedState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct Probe {
    head: String,
    branch: String,
    raw_index_bytes: Vec<u8>,
    status_stdout: Vec<u8>,
    dirty_entries: Vec<(PathBuf, Option<String>)>,
}

fn resolve_git_dir(root: &Path) -> Option<PathBuf> {
    let dot_git = root.join(".git");
    let meta = fs::symlink_metadata(&dot_git).ok()?;
    let dir = if meta.is_dir() {
        dot_git
    } else if meta.is_file() {
        let text = fs::read_to_string(&dot_git).ok()?;
        let raw = text.trim().strip_prefix("gitdir:")?.trim();
        if raw.is_empty() {
            return None;
        }
        let path = PathBuf::from(raw);
        if path.is_absolute() {
            path
        } else {
            root.join(path)
        }
    } else {
        return None;
    };
    if !fs::symlink_metadata(dir.join("index")).ok()?.is_file() {
        return None;
    }
    for entry in fs::read_dir(&dir).ok()? {
        let Ok(entry) = entry else {
            return None;
        };
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with("sharedindex."))
        {
            return None;
        }
    }
    Some(dir)
}

fn read_branch_fast(git_dir: &Path) -> Option<String> {
    let head = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let trimmed = head.trim();
    if let Some(target) = trimmed.strip_prefix("ref:") {
        let name = target.trim();
        return (!name.is_empty()).then(|| name.to_owned());
    }
    if (trimmed.len() == 40 || trimmed.len() == 64)
        && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Some("HEAD".to_owned());
    }
    None
}

fn read_raw_index_bytes(root: &Path) -> Option<Vec<u8>> {
    let git_dir = resolve_git_dir(root)?;
    fs::read(git_dir.join("index")).ok()
}

fn probe_checkout(root: &Path) -> Option<Probe> {
    let git_dir = resolve_git_dir(root)?;
    let branch_before = read_branch_fast(&git_dir)?;
    let index_path = git_dir.join("index");
    let index_meta_before = fs::symlink_metadata(&index_path)
        .ok()
        .map(|m| source::FileMetaKey::from_meta(&m))?;
    let index_before = fs::read(&index_path).ok()?;
    let output = Command::new("git")
        .args(["--no-optional-locks", "-C"])
        .arg(root)
        .args([
            "-c",
            "core.fileMode=true",
            "status",
            "--porcelain=v2",
            "--branch",
            "--no-renames",
            "--untracked-files=all",
            "-z",
        ])
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .logged_output("status")
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let branch_after = read_branch_fast(&git_dir)?;
    if branch_before != branch_after {
        return None;
    }
    let index_meta_after = fs::symlink_metadata(&index_path)
        .ok()
        .map(|m| source::FileMetaKey::from_meta(&m))?;
    if index_meta_before != index_meta_after {
        let index_after = fs::read(&index_path).ok()?;
        if index_before != index_after {
            return None;
        }
    }
    let raw_index_bytes = index_before;
    let mut head: Option<String> = None;
    let mut dirty_paths = BTreeSet::new();
    for row in output.stdout.split(|&b| b == 0) {
        if row.is_empty() {
            continue;
        }
        match row[0] {
            b'#' => {
                if let Some(oid) = row.strip_prefix(b"# branch.oid ") {
                    let s = std::str::from_utf8(oid).ok()?;
                    if (s.len() == 40 || s.len() == 64) && s.bytes().all(|c| c.is_ascii_hexdigit())
                    {
                        head = Some(s.to_owned());
                    } else {
                        return None;
                    }
                }
            }
            b'?' => {
                let raw = row.get(2..)?;
                if raw.ends_with(b"/") {
                    return None;
                }
                dirty_paths.insert(PathBuf::from(std::str::from_utf8(raw).ok()?));
            }
            b'1' => {
                if row.get(5) == Some(&b'S') {
                    return None;
                }
                let raw = row.splitn(9, |&b| b == b' ').nth(8)?;
                dirty_paths.insert(PathBuf::from(std::str::from_utf8(raw).ok()?));
            }
            b'u' => {
                if row.get(5) == Some(&b'S') {
                    return None;
                }
                let raw = row.splitn(11, |&b| b == b' ').nth(10)?;
                dirty_paths.insert(PathBuf::from(std::str::from_utf8(raw).ok()?));
            }
            _ => return None,
        }
    }
    let head = head?;
    let mut dirty_entries = Vec::with_capacity(dirty_paths.len());
    for rel in dirty_paths {
        let stamp = checkout::entry(&root.join(&rel)).ok()?;
        dirty_entries.push((rel, stamp));
    }
    Some(Probe {
        head,
        branch: branch_after,
        raw_index_bytes,
        status_stdout: output.stdout,
        dirty_entries,
    })
}

fn check_parallel<T: Sync>(items: &[T], check: impl Fn(&T) -> bool + Sync) -> bool {
    let workers = if items.len() < 1024 {
        1
    } else {
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(8)
    };
    if workers <= 1 {
        return items.iter().all(check);
    }
    let next = AtomicUsize::new(0);
    let ok = AtomicBool::new(true);
    std::thread::scope(|s| {
        for _ in 0..workers {
            let next = &next;
            let ok = &ok;
            let check = &check;
            s.spawn(move || {
                while ok.load(Ordering::Relaxed) {
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    let Some(item) = items.get(idx) else {
                        break;
                    };
                    if !check(item) {
                        ok.store(false, Ordering::Relaxed);
                        break;
                    }
                }
            });
        }
    });
    ok.load(Ordering::Relaxed)
}

fn check_file_modes(root: &Path, expected: &[(PathBuf, Option<u32>)]) -> bool {
    check_parallel(expected, |(rel, mode)| {
        let Ok(meta) = fs::symlink_metadata(root.join(rel)) else {
            return false;
        };
        match mode {
            None => meta.is_symlink(),
            Some(m) => meta.is_file() && (meta.permissions().mode() & 0o777) == *m,
        }
    })
}

fn verify_stats_unchanged(root: &Path, stats: &[(PathBuf, source::FileMetaKey)]) -> bool {
    check_parallel(stats, |(rel, key)| {
        fs::symlink_metadata(root.join(rel))
            .ok()
            .map(|m| source::FileMetaKey::from_meta(&m))
            == Some(*key)
    })
}

fn extract_file_modes(manifest: &source::Manifest) -> Option<Vec<(PathBuf, Option<u32>)>> {
    let mut modes = Vec::with_capacity(manifest.files().len());
    for (path, stamp) in manifest.files() {
        if stamp.starts_with("link:") {
            modes.push((path.clone(), None));
        } else {
            let (mode_str, _) = stamp.split_once(':')?;
            let mode = u32::from_str_radix(mode_str, 8).ok()?;
            modes.push((path.clone(), Some(mode)));
        }
    }
    Some(modes)
}

pub fn changes(store: &Store, task: &Task) -> Result<Value> {
    let manifest_path = store.manifest(task);
    let manifest_bytes = fs::read(&manifest_path)?;
    let cache_key = (task.checkout.clone(), manifest_path, task.branch.clone());
    let cached = FRESHNESS_CACHE
        .lock()
        .ok()
        .and_then(|cache| cache.get(&cache_key).cloned());
    if let Some(cached) = cached
        && cached.manifest_bytes == manifest_bytes
        && let Some(probe) = probe_checkout(&task.checkout)
        && probe.branch == task.branch
        && probe.head == cached.head
        && probe.raw_index_bytes == cached.raw_index_bytes
        && probe.status_stdout == cached.status_stdout
        && probe.dirty_entries == cached.dirty_entries
        && check_file_modes(&task.checkout, &cached.file_modes)
    {
        return Ok(json!({
            "changed": false,
            "changedFiles": [],
            "branch": probe.branch,
            "head": cached.head,
            "index": cached.index,
            "refresh": task.refresh
        }));
    }

    let raw_index_before = read_raw_index_bytes(&task.checkout);
    let req_id = crate::logs::request_id();
    let (inspected, branch) = std::thread::scope(|s| {
        let req_b = req_id.clone();
        let b = s.spawn(move || crate::logs::scoped(req_b, || checkout::branch(&task.checkout)));
        let inspected = source::inspect_with_stats(&task.checkout);
        (inspected, b.join().unwrap())
    });
    let (manifest, stats) = inspected?;
    let branch = branch?;
    let result = compare_bytes(&manifest_bytes, task, &manifest, &branch)?;
    if result["changed"] == false
        && !manifest.has_submodules()
        && let Some(before_bytes) = raw_index_before
        && let Some(probe) = probe_checkout(&task.checkout)
        && probe.head == manifest.head
        && probe.branch == branch
        && probe.raw_index_bytes == before_bytes
        && probe
            .dirty_entries
            .iter()
            .all(|(p, stamp)| manifest.files().get(p) == stamp.as_ref())
        && verify_stats_unchanged(&task.checkout, &stats)
        && let Some(file_modes) = extract_file_modes(&manifest)
        && let Ok(mut cache) = FRESHNESS_CACHE.lock()
    {
        if cache.len() >= CACHE_LIMIT {
            cache.clear();
        }
        cache.insert(
            cache_key,
            VerifiedState {
                manifest_bytes,
                head: manifest.head,
                index: manifest.index,
                raw_index_bytes: probe.raw_index_bytes,
                status_stdout: probe.status_stdout,
                dirty_entries: probe.dirty_entries,
                file_modes,
            },
        );
    }
    Ok(result)
}

pub fn compare(
    store: &Store,
    task: &Task,
    manifest: &source::Manifest,
    branch: &str,
) -> Result<Value> {
    let bytes = fs::read(store.manifest(task))?;
    compare_bytes(&bytes, task, manifest, branch)
}

fn compare_bytes(
    bytes: &[u8],
    task: &Task,
    manifest: &source::Manifest,
    branch: &str,
) -> Result<Value> {
    let different = bytes != serde_json::to_vec(manifest)?;
    let mut files = BTreeSet::new();
    if different {
        let before: Value = serde_json::from_slice(bytes)?;
        let now = serde_json::to_value(manifest)?;
        for map in [&before, &now] {
            for path in map["files"]
                .as_object()
                .context("Missing file manifest")?
                .keys()
            {
                if before["files"][path] != now["files"][path] {
                    files.insert(path.clone());
                }
            }
        }
    }
    Ok(json!({
        "changed": different || branch != task.branch,
        "changedFiles": files, "branch": branch, "head": manifest.head, "index": manifest.index,
        "refresh": task.refresh
    }))
}

pub fn ensure_current(store: &Store, task: &Task) -> Result<()> {
    if !task.standalone {
        ensure!(
            task.refresh.status() != Some(RefreshStatus::Building)
                && changes(store, task)?["changed"] == false,
            "Checkout changed. Wait for the refreshed comparison before reviewing or locking."
        );
    }
    Ok(())
}
