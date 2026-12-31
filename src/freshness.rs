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
struct FastCleanState {
    dir_stats: Vec<(PathBuf, source::FileMetaKey)>,
    file_stats: Vec<(PathBuf, source::FileMetaKey)>,
    symlinks: Vec<PathBuf>,
    config_stat: Option<source::FileMetaKey>,
    exclude_stat: Option<source::FileMetaKey>,
    gitignore_stat: Option<source::FileMetaKey>,
}

#[derive(Clone)]
struct ProbeState {
    status_stdout: Vec<u8>,
    dirty_entries: Vec<(PathBuf, Option<String>)>,
    file_modes: Vec<(PathBuf, Option<u32>)>,
}

#[derive(Clone)]
struct VerifiedState {
    manifest_bytes: Vec<u8>,
    head: String,
    index: String,
    raw_index_bytes: Vec<u8>,
    fast_clean: Option<FastCleanState>,
    probe: Option<ProbeState>,
}

static FRESHNESS_CACHE: LazyLock<Mutex<HashMap<CacheKey, VerifiedState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
static FAST_CLEAN_HITS: AtomicUsize = AtomicUsize::new(0);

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

fn stat_opt(path: &Path) -> Option<Option<source::FileMetaKey>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Some(Some(source::FileMetaKey::from_meta(&meta))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(None),
        Err(_) => None,
    }
}

fn stat_opt_matches_safe(
    path: &Path,
    expected: Option<source::FileMetaKey>,
    now_secs: i64,
) -> bool {
    match (stat_opt(path), expected) {
        (Some(None), None) => true,
        (Some(Some(cur)), Some(exp)) => cur == exp && exp.is_cache_safe_at(now_secs),
        _ => false,
    }
}

fn verify_dirs_unchanged(root: &Path, dirs: &[(PathBuf, source::FileMetaKey)]) -> bool {
    check_parallel(dirs, |(rel, key)| {
        fs::symlink_metadata(root.join(rel))
            .ok()
            .is_some_and(|m| m.is_dir() && source::FileMetaKey::from_meta(&m) == *key)
    })
}

fn verify_dirs_unchanged_safe(
    root: &Path,
    dirs: &[(PathBuf, source::FileMetaKey)],
    now_secs: i64,
) -> bool {
    check_parallel(dirs, |(rel, key)| {
        key.is_cache_safe_at(now_secs)
            && fs::symlink_metadata(root.join(rel))
                .ok()
                .is_some_and(|m| m.is_dir() && source::FileMetaKey::from_meta(&m) == *key)
    })
}

fn verify_files_unchanged_safe(
    root: &Path,
    files: &[(PathBuf, source::FileMetaKey)],
    now_secs: i64,
) -> bool {
    check_parallel(files, |(rel, key)| {
        key.is_cache_safe_at(now_secs)
            && fs::symlink_metadata(root.join(rel))
                .ok()
                .is_some_and(|m| !m.is_dir() && source::FileMetaKey::from_meta(&m) == *key)
    })
}

fn try_fast_clean_at(
    root: &Path,
    cached: &VerifiedState,
    fc: &FastCleanState,
    expected_branch: &str,
    now_secs: i64,
) -> bool {
    if std::env::var_os("GIT_DIR").is_some()
        || std::env::var_os("GIT_COMMON_DIR").is_some()
        || std::env::var_os("GIT_INDEX_FILE").is_some()
        || std::env::var_os("GIT_WORK_TREE").is_some()
    {
        return false;
    }
    let Some(git_dir) = resolve_git_dir(root) else {
        return false;
    };
    if git_dir != root.join(".git") || git_dir.join("reftable").exists() {
        return false;
    }
    let Ok((head, branch)) = checkout::head_and_branch(root) else {
        return false;
    };
    if branch != expected_branch || head != cached.head {
        return false;
    }
    let Ok(raw_index_bytes) = fs::read(git_dir.join("index")) else {
        return false;
    };
    if raw_index_bytes != cached.raw_index_bytes {
        return false;
    }
    if !source::has_no_global_excludes() {
        return false;
    }
    if !stat_opt_matches_safe(&git_dir.join("config"), fc.config_stat, now_secs)
        || !stat_opt_matches_safe(
            &git_dir.join("info").join("exclude"),
            fc.exclude_stat,
            now_secs,
        )
        || !stat_opt_matches_safe(&root.join(".gitignore"), fc.gitignore_stat, now_secs)
    {
        return false;
    }
    if !verify_dirs_unchanged_safe(root, &fc.dir_stats, now_secs) {
        return false;
    }
    if !verify_files_unchanged_safe(root, &fc.file_stats, now_secs) {
        return false;
    }
    if !fc.symlinks.is_empty()
        && !fc.symlinks.iter().all(|rel| {
            root.join(rel)
                .canonicalize()
                .is_ok_and(|target| target.starts_with(root))
        })
    {
        return false;
    }
    true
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
    {
        // Zero-git-spawn fast path: if HEAD, branch, raw `.git/index`, ignore
        // rules, every non-ignored directory's FileMetaKey, and every manifest
        // file's FileMetaKey are unchanged and past the 2-second racy-clean
        // window, the checkout is mathematically guaranteed unchanged.
        if let Some(fc) = &cached.fast_clean
            && let Some(now_secs) = source::unix_now_secs()
            && try_fast_clean_at(&task.checkout, &cached, fc, &task.branch, now_secs)
        {
            #[cfg(test)]
            FAST_CLEAN_HITS.fetch_add(1, Ordering::Relaxed);
            return Ok(json!({
                "changed": false,
                "changedFiles": [],
                "branch": task.branch,
                "head": cached.head,
                "index": cached.index,
                "refresh": task.refresh
            }));
        }
        if let Some(probe_cached) = &cached.probe
            && let Some(probe) = probe_checkout(&task.checkout)
            && probe.branch == task.branch
            && probe.head == cached.head
            && probe.raw_index_bytes == cached.raw_index_bytes
            && probe.status_stdout == probe_cached.status_stdout
            && probe.dirty_entries == probe_cached.dirty_entries
            && check_file_modes(&task.checkout, &probe_cached.file_modes)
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
    }

    let raw_index_before = read_raw_index_bytes(&task.checkout);
    let git_dir_before = resolve_git_dir(&task.checkout);
    let aux_before = git_dir_before.as_ref().and_then(|git_dir| {
        Some((
            stat_opt(&git_dir.join("config"))?,
            stat_opt(&git_dir.join("info").join("exclude"))?,
            stat_opt(&task.checkout.join(".gitignore"))?,
        ))
    });
    let req_id = crate::logs::request_id();
    let (inspected, branch) = std::thread::scope(|s| {
        let req_b = req_id.clone();
        let b = s.spawn(move || crate::logs::scoped(req_b, || checkout::branch(&task.checkout)));
        let inspected = source::inspect_with_tree_stats(&task.checkout);
        (inspected, b.join().unwrap())
    });
    let inspected = inspected?;
    let branch = branch?;
    let result = compare_bytes(&manifest_bytes, task, &inspected.manifest, &branch)?;
    if result["changed"] == true {
        if let Ok(mut cache) = FRESHNESS_CACHE.lock() {
            cache.remove(&cache_key);
        }
        return Ok(result);
    }
    if result["changed"] == false
        && !inspected.manifest.has_submodules()
        && let Some(before_bytes) = raw_index_before
    {
        match inspected.dir_stats {
            Some(dir_stats) => {
                if let Some((cfg_before, excl_before, gi_before)) = aux_before
                    && let Some(git_dir) = git_dir_before.as_ref()
                    && *git_dir == task.checkout.join(".git")
                    && !git_dir.join("reftable").exists()
                    && read_raw_index_bytes(&task.checkout).as_deref()
                        == Some(before_bytes.as_slice())
                    && checkout::head_and_branch(&task.checkout).ok().as_ref()
                        == Some(&(inspected.manifest.head.clone(), branch.clone()))
                    && stat_opt(&git_dir.join("config")) == Some(cfg_before)
                    && stat_opt(&git_dir.join("info").join("exclude")) == Some(excl_before)
                    && stat_opt(&task.checkout.join(".gitignore")) == Some(gi_before)
                    && verify_dirs_unchanged(&task.checkout, &dir_stats)
                    && verify_stats_unchanged(&task.checkout, &inspected.file_stats)
                    && let Ok(mut cache) = FRESHNESS_CACHE.lock()
                {
                    let symlinks: Vec<PathBuf> = inspected
                        .manifest
                        .files()
                        .iter()
                        .filter(|(_, stamp)| stamp.starts_with("link:"))
                        .map(|(p, _)| p.clone())
                        .collect();
                    if cache.len() >= CACHE_LIMIT {
                        cache.clear();
                    }
                    cache.insert(
                        cache_key,
                        VerifiedState {
                            manifest_bytes,
                            head: inspected.manifest.head,
                            index: inspected.manifest.index,
                            raw_index_bytes: before_bytes,
                            fast_clean: Some(FastCleanState {
                                dir_stats,
                                file_stats: inspected.file_stats,
                                symlinks,
                                config_stat: cfg_before,
                                exclude_stat: excl_before,
                                gitignore_stat: gi_before,
                            }),
                            probe: None,
                        },
                    );
                }
            }
            None => {
                if let Some(probe) = probe_checkout(&task.checkout)
                    && probe.head == inspected.manifest.head
                    && probe.branch == branch
                    && probe.raw_index_bytes == before_bytes
                    && probe
                        .dirty_entries
                        .iter()
                        .all(|(p, stamp)| inspected.manifest.files().get(p) == stamp.as_ref())
                    && verify_stats_unchanged(&task.checkout, &inspected.file_stats)
                    && let Some(file_modes) = extract_file_modes(&inspected.manifest)
                    && let Ok(mut cache) = FRESHNESS_CACHE.lock()
                {
                    if cache.len() >= CACHE_LIMIT {
                        cache.clear();
                    }
                    cache.insert(
                        cache_key,
                        VerifiedState {
                            manifest_bytes,
                            head: inspected.manifest.head,
                            index: inspected.manifest.index,
                            raw_index_bytes: probe.raw_index_bytes,
                            fast_clean: None,
                            probe: Some(ProbeState {
                                status_stdout: probe.status_stdout,
                                dirty_entries: probe.dirty_entries,
                                file_modes,
                            }),
                        },
                    );
                }
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Revision, id};
    use std::time::Duration;

    fn git_ok(root: &Path, args: &[&str]) -> Result<()> {
        checkout::git(root, args)?;
        Ok(())
    }

    fn git_commit(root: &Path, msg: &str) -> Result<()> {
        git_ok(
            root,
            &[
                "-c",
                "user.name=tester",
                "-c",
                "user.email=tester@example.invalid",
                "commit",
                "--quiet",
                "--no-gpg-sign",
                "--allow-empty",
                "-m",
                msg,
            ],
        )
    }

    struct FreshnessFixture {
        _sandbox: tempfile::TempDir,
        repo: PathBuf,
        store: Store,
        task: Task,
    }

    impl FreshnessFixture {
        fn new() -> Result<Self> {
            let sandbox = tempfile::tempdir()?;
            let root = sandbox.path().canonicalize()?;
            let repo = root.join("repo");
            let home = root.join("home");
            fs::create_dir_all(repo.join("src/sub"))?;
            fs::create_dir_all(repo.join("src/empty"))?;
            fs::create_dir_all(repo.join("dist"))?;
            git_ok(&repo, &["init", "--quiet"])?;
            fs::write(repo.join(".gitignore"), "dist/\n")?;
            fs::write(repo.join("README.md"), "hello\n")?;
            fs::write(repo.join("src/sub/app.ts"), "export const v = 1;\n")?;
            fs::set_permissions(
                repo.join("src/sub/app.ts"),
                fs::Permissions::from_mode(0o644),
            )?;
            git_ok(&repo, &["add", "."])?;
            git_commit(&repo, "init")?;

            let store = Store::open(home, 0)?;
            let manifest = source::inspect(&repo)?;
            let branch = checkout::branch(&repo)?;
            let rev_id = id();
            let task = Task {
                id: id(),
                checkout: repo.clone(),
                head: manifest.head.clone(),
                branch,
                index: manifest.index.clone(),
                revisions: vec![Revision {
                    id: rev_id.clone(),
                    ..Revision::default()
                }],
                ..Task::default()
            };
            let manifest_dir = store.root(&task).join(&rev_id);
            fs::create_dir_all(&manifest_dir)?;
            fs::write(
                manifest_dir.join("manifest.json"),
                serde_json::to_vec(&manifest)?,
            )?;

            Ok(Self {
                _sandbox: sandbox,
                repo,
                store,
                task,
            })
        }

        fn cache_key(&self) -> CacheKey {
            (
                self.task.checkout.clone(),
                self.store.manifest(&self.task),
                self.task.branch.clone(),
            )
        }

        fn cached_state(&self) -> Option<VerifiedState> {
            FRESHNESS_CACHE
                .lock()
                .unwrap()
                .get(&self.cache_key())
                .cloned()
        }

        fn refresh_manifest(&mut self) -> Result<()> {
            let manifest = source::inspect(&self.repo)?;
            let branch = checkout::branch(&self.repo)?;
            self.task.head = manifest.head.clone();
            self.task.branch = branch;
            self.task.index = manifest.index.clone();
            fs::write(
                self.store.manifest(&self.task),
                serde_json::to_vec(&manifest)?,
            )?;
            Ok(())
        }
    }

    #[test]
    fn fast_clean_cache_detects_new_files_edits_chmod_deletions_staging_and_commits() -> Result<()>
    {
        let mut fx = FreshnessFixture::new()?;
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], false);

        let cached = fx
            .cached_state()
            .expect("clean checkout should populate FRESHNESS_CACHE");
        assert!(cached.probe.is_none(), "fast_clean should skip git status");
        let fc = cached
            .fast_clean
            .as_ref()
            .expect("fast_clean state should be populated");

        let now = source::unix_now_secs().unwrap();
        let future = now + 10;
        // Inside the 2-second racy-clean window, fast_clean conservatively declines.
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            now
        ));
        // Past the 2-second window, clean checkout passes zero-git fast check.
        assert!(try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));

        // Creating an ignored file inside ignored `dist/` must NOT invalidate fast_clean.
        fs::write(fx.repo.join("dist/bundle.js"), "ignored\n")?;
        assert!(try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        assert_eq!(changes(&fx.store, &fx.task)?["changed"], false);

        // 1. New untracked file in root invalidates `dir_stats`.
        fs::write(fx.repo.join("root_new.txt"), "new\n")?;
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], true);
        assert_eq!(res["changedFiles"], json!(["root_new.txt"]));
        fs::remove_file(fx.repo.join("root_new.txt"))?;

        // Re-prime cache.
        assert_eq!(changes(&fx.store, &fx.task)?["changed"], false);
        let cached = fx.cached_state().unwrap();
        let fc = cached.fast_clean.as_ref().unwrap();
        assert!(try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));

        // 2. New untracked file in nested subdir invalidates `dir_stats`.
        fs::write(fx.repo.join("src/sub/extra.ts"), "export const y = 2;\n")?;
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], true);
        assert_eq!(res["changedFiles"], json!(["src/sub/extra.ts"]));
        fs::remove_file(fx.repo.join("src/sub/extra.ts"))?;

        // Re-prime cache.
        assert_eq!(changes(&fx.store, &fx.task)?["changed"], false);
        let cached = fx.cached_state().unwrap();
        let fc = cached.fast_clean.as_ref().unwrap();

        // 3. New untracked file in previously-empty subdir invalidates `dir_stats`.
        fs::write(fx.repo.join("src/empty/hello.ts"), "export {}\n")?;
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], true);
        assert_eq!(res["changedFiles"], json!(["src/empty/hello.ts"]));
        fs::remove_file(fx.repo.join("src/empty/hello.ts"))?;

        // Re-prime cache.
        assert_eq!(changes(&fx.store, &fx.task)?["changed"], false);
        let cached = fx.cached_state().unwrap();
        let fc = cached.fast_clean.as_ref().unwrap();

        // 4. Editing a file's content (even with identical byte length) invalidates `file_stats`.
        // Sleep briefly to ensure distinct ctime_nsec even if kernel ticks are coarse.
        std::thread::sleep(Duration::from_millis(20));
        fs::write(fx.repo.join("src/sub/app.ts"), "export const v = 2;\n")?;
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], true);
        assert_eq!(res["changedFiles"], json!(["src/sub/app.ts"]));
        fs::write(fx.repo.join("src/sub/app.ts"), "export const v = 1;\n")?;

        // Re-prime cache.
        assert_eq!(changes(&fx.store, &fx.task)?["changed"], false);
        let cached = fx.cached_state().unwrap();
        let fc = cached.fast_clean.as_ref().unwrap();

        // 5. Changing file permissions (`chmod`) invalidates `file_stats`.
        fs::set_permissions(
            fx.repo.join("src/sub/app.ts"),
            fs::Permissions::from_mode(0o755),
        )?;
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], true);
        assert_eq!(res["changedFiles"], json!(["src/sub/app.ts"]));
        fs::set_permissions(
            fx.repo.join("src/sub/app.ts"),
            fs::Permissions::from_mode(0o644),
        )?;

        // Re-prime cache.
        assert_eq!(changes(&fx.store, &fx.task)?["changed"], false);
        let cached = fx.cached_state().unwrap();
        let fc = cached.fast_clean.as_ref().unwrap();

        // 6. Deleting a tracked file invalidates both `dir_stats` and `file_stats`.
        fs::remove_file(fx.repo.join("README.md"))?;
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], true);
        assert_eq!(res["changedFiles"], json!(["README.md"]));
        fs::write(fx.repo.join("README.md"), "hello\n")?;

        // Re-prime cache.
        assert_eq!(changes(&fx.store, &fx.task)?["changed"], false);
        let cached = fx.cached_state().unwrap();
        let fc = cached.fast_clean.as_ref().unwrap();

        // 7. Staging an update (`git add`) invalidates `raw_index_bytes`.
        fs::write(fx.repo.join("staged.txt"), "staged\n")?;
        git_ok(&fx.repo, &["add", "staged.txt"])?;
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], true);

        // Refresh baseline manifest to include `staged.txt`, then test committing & branch switch.
        fx.refresh_manifest()?;
        assert_eq!(changes(&fx.store, &fx.task)?["changed"], false);
        let cached = fx.cached_state().unwrap();
        let fc = cached.fast_clean.as_ref().unwrap();

        // 8. Committing changes `HEAD` and invalidates immediately.
        git_commit(&fx.repo, "second commit")?;
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], true);

        fx.refresh_manifest()?;
        assert_eq!(changes(&fx.store, &fx.task)?["changed"], false);
        let cached = fx.cached_state().unwrap();
        let fc = cached.fast_clean.as_ref().unwrap();

        // 9. Switching branches invalidates even when HEAD and files are identical.
        git_ok(&fx.repo, &["checkout", "--quiet", "-b", "other-branch"])?;
        assert!(!try_fast_clean_at(
            &fx.repo,
            &cached,
            fc,
            &fx.task.branch,
            future
        ));
        let res = changes(&fx.store, &fx.task)?;
        assert_eq!(res["changed"], true);
        Ok(())
    }

    #[test]
    fn repeated_clean_changes_hits_zero_git_fast_path_after_racy_window() -> Result<()> {
        let fx = FreshnessFixture::new()?;
        // Wait past the 2-second Git racy-clean window so real `SystemTime::now()`
        // exercises the zero-git-spawn fast path end-to-end.
        std::thread::sleep(Duration::from_secs(3));

        // Call #1 populates `FRESHNESS_CACHE` with `fast_clean`.
        let r1 = changes(&fx.store, &fx.task)?;
        assert_eq!(r1["changed"], false);
        assert!(fx.cached_state().and_then(|s| s.fast_clean).is_some());

        let hits_before = FAST_CLEAN_HITS.load(Ordering::Relaxed);
        let r2 = changes(&fx.store, &fx.task)?;
        let r3 = changes(&fx.store, &fx.task)?;
        assert_eq!(r2["changed"], false);
        assert_eq!(r3["changed"], false);
        assert!(
            FAST_CLEAN_HITS.load(Ordering::Relaxed) >= hits_before + 2,
            "expected repeated clean calls to hit zero-git fast_clean path"
        );
        Ok(())
    }
}
