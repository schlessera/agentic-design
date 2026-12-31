//! Capture on-disk files, including uncommitted changes, without using the
//! original index as a staging area. A build gets its own disposable copy.
use crate::logs::process::LoggedCommand;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    ffi::{OsStr, OsString},
    fs,
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, PermissionsExt, symlink},
    path::{Component, Path, PathBuf},
    process::Command,
    sync::{
        LazyLock, Mutex, RwLock,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

const DIGEST_CACHE_LIMIT: usize = 65_536;
const DIGEST_CACHE_SHARDS: usize = 16;
const DIGEST_CACHE_SHARD_LIMIT: usize = DIGEST_CACHE_LIMIT / DIGEST_CACHE_SHARDS;
const PARALLEL_THRESHOLD: usize = 16;

struct CompareBufs(Box<[u8]>, Box<[u8]>);

thread_local! {
    static IO_BUF: RefCell<Box<[u8]>> = RefCell::new(vec![0u8; 64 * 1024].into_boxed_slice());
    static COMPARE_BUFS: RefCell<CompareBufs> = RefCell::new(CompareBufs(
        vec![0u8; 64 * 1024].into_boxed_slice(),
        vec![0u8; 64 * 1024].into_boxed_slice(),
    ));
}

fn with_io_buf<R>(f: impl FnOnce(&mut [u8]) -> R) -> R {
    IO_BUF.with(|cell| {
        if let Ok(mut buf) = cell.try_borrow_mut() {
            f(&mut buf)
        } else {
            let mut stack = [0u8; 16 * 1024];
            f(&mut stack)
        }
    })
}

fn with_compare_bufs<R>(f: impl FnOnce(&mut [u8], &mut [u8]) -> R) -> R {
    COMPARE_BUFS.with(|cell| {
        if let Ok(mut bufs) = cell.try_borrow_mut() {
            let CompareBufs(a, b) = &mut *bufs;
            f(a, b)
        } else {
            let mut a = [0u8; 16 * 1024];
            let mut b = [0u8; 16 * 1024];
            f(&mut a, &mut b)
        }
    })
}

fn hex_digest(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct FileMetaKey {
    dev: u64,
    ino: u64,
    len: u64,
    mode: u32,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
}

impl FileMetaKey {
    pub(crate) fn from_meta(meta: &fs::Metadata) -> Self {
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mode: meta.permissions().mode(),
            mtime: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            ctime: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct DigestKey {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
}

impl DigestKey {
    fn from_meta(meta: &fs::Metadata) -> Self {
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mtime: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            ctime: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        }
    }
}

static DIGEST_CACHE: LazyLock<[RwLock<HashMap<DigestKey, String>>; DIGEST_CACHE_SHARDS]> =
    LazyLock::new(|| std::array::from_fn(|_| RwLock::new(HashMap::new())));

fn digest_shard(key: &DigestKey) -> &'static RwLock<HashMap<DigestKey, String>> {
    let idx = ((key.ino ^ key.dev.rotate_left(7)) as usize) & (DIGEST_CACHE_SHARDS - 1);
    &DIGEST_CACHE[idx]
}

fn unix_now_secs() -> Option<i64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs() as i64)
}

// Git racy-clean invariant: ctime updates on any write, truncate, chmod, rename
// or utime and cannot be backdated without privileges. Only trust or populate a
// cached digest when ctime is strictly older than now - 2 seconds.
fn is_cache_safe(meta: &fs::Metadata) -> bool {
    unix_now_secs().is_some_and(|now| meta.ctime() < now - 2)
}

fn lookup_cached_digest(meta: &fs::Metadata) -> Option<String> {
    if !is_cache_safe(meta) {
        return None;
    }
    let key = DigestKey::from_meta(meta);
    digest_shard(&key)
        .read()
        .ok()
        .and_then(|cache| cache.get(&key).cloned())
}

fn cache_digest_if_safe(pre: &fs::Metadata, post: &fs::Metadata, hex: &str) {
    let key = DigestKey::from_meta(pre);
    if key != DigestKey::from_meta(post) || !is_cache_safe(post) {
        return;
    }
    if let Ok(mut cache) = digest_shard(&key).write() {
        if cache.len() >= DIGEST_CACHE_SHARD_LIMIT {
            cache.clear();
        }
        cache.insert(key, hex.to_owned());
    }
}

#[cfg(target_os = "linux")]
static FICLONE_SUPPORT: LazyLock<RwLock<HashMap<(u64, u64), bool>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

#[cfg(target_os = "linux")]
fn ficlone_allowed(pair: (u64, u64)) -> bool {
    FICLONE_SUPPORT
        .read()
        .ok()
        .and_then(|map| map.get(&pair).copied())
        .unwrap_or(true)
}

#[cfg(target_os = "linux")]
fn record_ficlone(pair: (u64, u64), supported: bool) {
    if let Ok(mut map) = FICLONE_SUPPORT.write() {
        if map.len() >= 64 {
            map.clear();
        }
        map.insert(pair, supported);
    }
}

static ACTIVE_WORKERS: AtomicUsize = AtomicUsize::new(0);

struct WorkerBudget(usize);

impl Drop for WorkerBudget {
    fn drop(&mut self) {
        if self.0 > 0 {
            ACTIVE_WORKERS.fetch_sub(self.0, Ordering::AcqRel);
        }
    }
}

fn acquire_workers(items: usize) -> (usize, WorkerBudget) {
    if items < PARALLEL_THRESHOLD {
        return (1, WorkerBudget(0));
    }
    let max_pool = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(8);
    if max_pool <= 1 {
        return (1, WorkerBudget(0));
    }
    let desired = max_pool.min(items) - 1;
    let mut extra = 0;
    let _ = ACTIVE_WORKERS.try_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
        let avail = max_pool.saturating_sub(cur);
        let take = desired.min(avail);
        extra = take;
        Some(cur + take)
    });
    (extra + 1, WorkerBudget(extra))
}

fn parallel_try_each<T: Sync>(items: &[T], f: impl Fn(&T) -> Result<()> + Sync) -> Result<()> {
    let (workers, _budget) = acquire_workers(items.len());
    if workers == 1 {
        for item in items {
            f(item)?;
        }
        return Ok(());
    }
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
    std::thread::scope(|s| {
        for _ in 0..workers {
            let next = &next;
            let failed = &failed;
            let first_err = &first_err;
            let f = &f;
            s.spawn(move || {
                loop {
                    if failed.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    let Some(item) = items.get(idx) else {
                        break;
                    };
                    if let Err(err) = f(item) {
                        failed.store(true, Ordering::Relaxed);
                        let mut slot = first_err.lock().unwrap();
                        if slot.is_none() {
                            *slot = Some(err);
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

fn parallel_try_map<T: Sync, R: Send>(
    items: &[T],
    f: impl Fn(&T) -> Result<Option<R>> + Sync,
) -> Result<Vec<R>> {
    let (workers, _budget) = acquire_workers(items.len());
    if workers == 1 {
        let mut out = Vec::new();
        for item in items {
            if let Some(val) = f(item)? {
                out.push(val);
            }
        }
        return Ok(out);
    }
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
    let results: Mutex<Vec<R>> = Mutex::new(Vec::new());
    std::thread::scope(|s| {
        for _ in 0..workers {
            let next = &next;
            let failed = &failed;
            let first_err = &first_err;
            let results = &results;
            let f = &f;
            s.spawn(move || {
                let mut local = Vec::new();
                loop {
                    if failed.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    let Some(item) = items.get(idx) else {
                        break;
                    };
                    match f(item) {
                        Ok(Some(val)) => local.push(val),
                        Ok(None) => {}
                        Err(err) => {
                            failed.store(true, Ordering::Relaxed);
                            let mut slot = first_err.lock().unwrap();
                            if slot.is_none() {
                                *slot = Some(err);
                            }
                            break;
                        }
                    }
                }
                if !local.is_empty() {
                    results.lock().unwrap().extend(local);
                }
            });
        }
    });
    if let Some(err) = first_err.into_inner().unwrap() {
        return Err(err);
    }
    Ok(results.into_inner().unwrap())
}

fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let output = Command::new("git")
        .args(["--no-optional-locks", "-C"])
        .arg(root)
        .args(args)
        .logged_output(args[0])?;
    ensure!(
        output.status.success(),
        "git {} failed: {}",
        args[0],
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(output.stdout)
}

#[derive(Serialize, Deserialize, PartialEq, Debug)]
pub struct Manifest {
    pub head: String,
    pub index: String,
    files: BTreeMap<PathBuf, String>,
    /// Folders that belong to another repository. The preview reads their
    /// files. A design must not change them.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    submodules: BTreeSet<PathBuf>,
}

impl Manifest {
    pub(crate) fn has_submodules(&self) -> bool {
        !self.submodules.is_empty()
    }

    pub(crate) fn files(&self) -> &BTreeMap<PathBuf, String> {
        &self.files
    }

    pub(crate) fn diff_files(&self, other: &Manifest) -> Vec<String> {
        let mut changed = BTreeSet::new();
        for (path, before) in &self.files {
            if other.files.get(path) != Some(before) {
                changed.insert(path.to_string_lossy().into_owned());
            }
        }
        for path in other.files.keys() {
            if !self.files.contains_key(path) {
                changed.insert(path.to_string_lossy().into_owned());
            }
        }
        changed.into_iter().collect()
    }

    pub fn has_nested_packages(&self) -> bool {
        self.files
            .keys()
            .any(|path| path != Path::new("package.json") && path.ends_with("package.json"))
    }

    // Git recreates patched files under the service's private umask. Keep the
    // new baseline's permissions except for explicit Git executable changes.
    pub fn restore_replay_modes(&self, dest: &Path, numstat: &[u8]) -> Result<()> {
        for row in numstat.split(|b| *b == 0).filter(|row| !row.is_empty()) {
            let name = std::str::from_utf8(row)?
                .splitn(3, '\t')
                .nth(2)
                .context("Invalid Git numstat")?;
            let Some(stamp) = self.files.get(Path::new(name)) else {
                continue;
            };
            let (mode, _) = stamp.split_once(':').context("Missing file mode")?;
            if mode == "link" {
                continue;
            }
            let path = dest.join(name);
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() => meta,
                Ok(_) => continue,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                    ) =>
                {
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            ensure!(path.canonicalize()? == path, "Unexpected link in replay");
            let original = u32::from_str_radix(mode, 8)?;
            let current = meta.permissions().mode() & 0o777;
            let restored = if (original ^ current) & 0o100 == 0 {
                original
            } else {
                (original & 0o666) | (current & 0o111)
            };
            if restored != current {
                fs::set_permissions(path, fs::Permissions::from_mode(restored))?;
            }
        }
        Ok(())
    }
}

fn git_dir_fast(root: &Path) -> Option<PathBuf> {
    if std::env::var_os("GIT_DIR").is_some()
        || std::env::var_os("GIT_COMMON_DIR").is_some()
        || std::env::var_os("GIT_INDEX_FILE").is_some()
        || std::env::var_os("GIT_WORK_TREE").is_some()
    {
        return None;
    }
    let dot_git = root.join(".git");
    if !fs::symlink_metadata(&dot_git).ok()?.is_dir() {
        return None;
    }
    if dot_git.join("reftable").exists() {
        return None;
    }
    Some(dot_git)
}

fn is_oid_hex(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn head_and_branch_fast(root: &Path) -> Option<(String, String)> {
    let git_dir = git_dir_fast(root)?;
    let head = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let trimmed = head.trim();
    if is_oid_hex(trimmed) {
        return Some((trimmed.to_owned(), "HEAD".to_owned()));
    }
    let refname = trimmed.strip_prefix("ref:")?.trim();
    if !refname.starts_with("refs/")
        || !Path::new(refname)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let oid_text = fs::read_to_string(git_dir.join(refname)).ok()?;
    let oid = oid_text.trim();
    is_oid_hex(oid).then(|| (oid.to_owned(), refname.to_owned()))
}

fn is_standard_checkout_root(root: &Path) -> bool {
    let Some(git_dir) = git_dir_fast(root) else {
        return false;
    };
    if root.canonicalize().ok().as_deref() != Some(root) {
        return false;
    }
    let Ok(config) = fs::read_to_string(git_dir.join("config")) else {
        return false;
    };
    let lower = config.to_ascii_lowercase();
    !lower.contains("worktree") && !lower.contains("include")
}

pub(crate) fn branch_fast(root: &Path) -> Option<String> {
    head_and_branch_fast(root).map(|(_, branch)| branch)
}

fn read_raw_index_fast(root: &Path) -> Option<Vec<u8>> {
    let git_dir = git_dir_fast(root)?;
    let index_path = git_dir.join("index");
    if !fs::symlink_metadata(&index_path).ok()?.is_file() {
        return None;
    }
    for entry in fs::read_dir(&git_dir).ok()? {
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
    fs::read(index_path).ok()
}

fn rev_parse_top_and_head(root: &Path) -> Result<(PathBuf, String)> {
    let raw = git(root, &["rev-parse", "--show-toplevel", "--verify", "HEAD"])?;
    let text = String::from_utf8(raw)?;
    let trimmed = text.strip_suffix('\n').unwrap_or(&text);
    let (top, head) = trimmed
        .rsplit_once('\n')
        .context("Unexpected git rev-parse output")?;
    Ok((
        PathBuf::from(top.trim_end_matches('\r')),
        head.trim().to_owned(),
    ))
}

fn parse_staged(staged: &[u8]) -> Result<(String, BTreeSet<PathBuf>)> {
    let submodules = staged
        .split(|&b| b == 0)
        .filter(|row| row.starts_with(b"160000 "))
        .map(|row| {
            let (_, path) = std::str::from_utf8(row)
                .context("Non-UTF8 path in checkout")?
                .split_once('\t')
                .context("Invalid Git index")?;
            Ok(path.into())
        })
        .collect::<Result<_>>()?;
    let index = hex_digest(&Sha256::digest(staged));
    Ok((index, submodules))
}

fn stamp(root: &Path) -> Result<(String, String, BTreeSet<PathBuf>)> {
    let req_id = crate::logs::request_id();
    let (head, staged) = std::thread::scope(|s| {
        let req_h = req_id.clone();
        let h = s.spawn(move || {
            crate::logs::scoped(req_h, || git(root, &["rev-parse", "--verify", "HEAD"]))
        });
        let staged = git(root, &["ls-files", "--stage", "-z"]);
        (h.join().unwrap(), staged)
    });
    let head = String::from_utf8(head?)?;
    let (index, submodules) = parse_staged(&staged?)?;
    Ok((head.trim().into(), index, submodules))
}

pub fn submodules(root: &Path) -> Result<BTreeSet<PathBuf>> {
    let staged = git(root, &["ls-files", "--stage", "-z"])?;
    Ok(parse_staged(&staged)?.1)
}

/// Add the files to capture below `dir`, including those of submodules.
/// Another repository that Git reports as one untracked folder is left out.
fn list(root: &Path, dir: &Path, files: &mut Vec<PathBuf>) -> Result<()> {
    let names = git(
        &root.join(dir),
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ],
    )?;
    for raw in names.split(|&v| v == 0).filter(|v| !v.is_empty()) {
        let path = dir.join(std::str::from_utf8(raw).context("Non-UTF8 path in checkout")?);
        let full = root.join(&path);
        match fs::symlink_metadata(&full) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {} // unstaged deletion
            Err(e) => return Err(e.into()),
            Ok(meta) if !meta.is_dir() => files.push(path),
            Ok(_) if raw.ends_with(b"/") || !full.join(".git").exists() => {}
            Ok(_) => list(root, &path, files)
                .with_context(|| format!("Reading submodule {}", path.display()))?,
        }
    }
    Ok(())
}

/// Read both the exact stage index (for `index` digest and `submodules`) and
/// the working-tree + untracked file list in one `git ls-files` invocation.
fn list_with_stage(root: &Path) -> Result<(String, BTreeSet<PathBuf>, Vec<PathBuf>)> {
    let raw = git(
        root,
        &[
            "ls-files",
            "-t",
            "--cached",
            "--stage",
            "--others",
            "--exclude-standard",
            "-z",
        ],
    )?;
    let mut sha = Sha256::new();
    let mut submodules = BTreeSet::new();
    let mut files: Vec<PathBuf> = Vec::new();
    for row in raw.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        ensure!(
            row.len() >= 3 && row[1] == b' ',
            "Invalid Git ls-files entry"
        );
        let tag = row[0];
        let rest = &row[2..];
        let raw_path = if tag == b'?' {
            rest
        } else {
            sha.update(rest);
            sha.update([0u8]);
            let (meta_part, path_part) = std::str::from_utf8(rest)
                .context("Non-UTF8 path in checkout")?
                .split_once('\t')
                .context("Invalid Git index")?;
            if meta_part.starts_with("160000 ") {
                submodules.insert(PathBuf::from(path_part));
            }
            path_part.as_bytes()
        };
        let path_str = std::str::from_utf8(raw_path).context("Non-UTF8 path in checkout")?;
        if files.last().is_some_and(|p| p.as_os_str() == path_str) {
            continue;
        }
        let path = PathBuf::from(path_str);
        let full = root.join(&path);
        match fs::symlink_metadata(&full) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {} // unstaged deletion
            Err(e) => return Err(e.into()),
            Ok(meta) if !meta.is_dir() => files.push(path),
            Ok(_) if raw_path.ends_with(b"/") || !full.join(".git").exists() => {}
            Ok(_) => list(root, &path, &mut files)
                .with_context(|| format!("Reading submodule {}", path.display()))?,
        }
    }
    // During a merge conflict Git lists each version of a file.
    files.sort_unstable();
    files.dedup();
    Ok((hex_digest(&sha.finalize()), submodules, files))
}

/// Reject a design that changes a submodule. `manifest` is the stored record
/// of the source that the design started from.
pub fn check_submodules(manifest: &Path, base: &Path, result: &Path) -> Result<()> {
    let bytes = fs::read(manifest)?;
    if bytes.starts_with(b"{") && !bytes.windows(12).any(|w| w == b"\"submodules\"") {
        return Ok(());
    }
    #[derive(Deserialize)]
    struct Stored {
        #[serde(default)]
        submodules: BTreeSet<PathBuf>,
    }
    let stored: Stored = serde_json::from_slice(&bytes)?;
    for path in stored.submodules {
        let mut changed = Vec::new();
        diff_paths(base, result, &path, &mut changed)?;
        ensure!(
            changed.is_empty()
                && base.join(&path).symlink_metadata().is_ok()
                    == result.join(&path).symlink_metadata().is_ok(),
            "{} is a Git submodule, so this design cannot change it. Restore its files. Make the change in that repository and refresh the design.",
            path.display()
        );
    }
    Ok(())
}

pub(crate) fn digest_with_meta(path: &Path, meta: &fs::Metadata) -> Result<String> {
    let safe = is_cache_safe(meta);
    if safe {
        let key = DigestKey::from_meta(meta);
        if let Ok(cache) = digest_shard(&key).read()
            && let Some(hit) = cache.get(&key)
        {
            return Ok(hit.clone());
        }
    }
    let mut file = fs::File::open(path)?;
    let mut sha = Sha256::new();
    with_io_buf(|buf| -> io::Result<()> {
        loop {
            let n = file.read(buf)?;
            if n == 0 {
                break;
            }
            sha.update(&buf[..n]);
        }
        Ok(())
    })?;
    let hex = hex_digest(&sha.finalize());
    if safe && let Ok(post_meta) = file.metadata() {
        cache_digest_if_safe(meta, &post_meta, &hex);
    }
    Ok(hex)
}

pub fn digest(path: &Path) -> Result<String> {
    let meta = fs::metadata(path)?;
    digest_with_meta(path, &meta)
}

pub(crate) fn same_bytes(a: &Path, b: &Path) -> Result<bool> {
    let mut fa = fs::File::open(a)?;
    let mut fb = fs::File::open(b)?;
    with_compare_bufs(|ba, bb| -> Result<bool> {
        loop {
            let na = fa.read(ba)?;
            if na == 0 {
                return Ok(fb.read(&mut bb[..1])? == 0);
            }
            let mut read_b = 0;
            while read_b < na {
                let nb = fb.read(&mut bb[read_b..na])?;
                if nb == 0 {
                    return Ok(false);
                }
                read_b += nb;
            }
            if ba[..na] != bb[..na] {
                return Ok(false);
            }
        }
    })
}

fn check_component_name(name: &OsStr, path: &Path) -> Result<()> {
    let name = name.to_string_lossy();
    ensure!(
        name != ".git"
            && name != "node_modules"
            && name != ".env"
            && (!name.starts_with(".env.")
                || name.ends_with(".example")
                || name.ends_with(".sample")),
        "Remove private or generated file from the preview inputs: {}",
        path.display()
    );
    Ok(())
}

pub(crate) fn check_path(path: &Path) -> Result<()> {
    for component in path.components() {
        let Component::Normal(name) = component else {
            bail!("Unsafe path {}", path.display())
        };
        check_component_name(name, path)?;
    }
    Ok(())
}

fn check_canonical_parents<'a>(
    root: &Path,
    paths: impl IntoIterator<Item = &'a Path>,
) -> HashSet<PathBuf> {
    let mut ok_dirs = HashSet::new();
    if root.canonicalize().ok().as_deref() != Some(root) {
        return ok_dirs;
    }
    let mut checked: HashMap<PathBuf, bool> = HashMap::new();
    checked.insert(PathBuf::new(), true);
    fn verify_dir(root: &Path, rel: &Path, checked: &mut HashMap<PathBuf, bool>) -> bool {
        if let Some(&ok) = checked.get(rel) {
            return ok;
        }
        let parent_ok = match rel.parent() {
            Some(p) => verify_dir(root, p, checked),
            None => true,
        };
        let ok = parent_ok && {
            let full = root.join(rel);
            #[cfg(target_os = "linux")]
            {
                fs::symlink_metadata(&full).is_ok_and(|m| m.is_dir())
            }
            #[cfg(not(target_os = "linux"))]
            {
                fs::symlink_metadata(&full).is_ok_and(|m| m.is_dir())
                    && full.canonicalize().ok().as_deref() == Some(full.as_path())
            }
        };
        checked.insert(rel.to_path_buf(), ok);
        ok
    }
    for path in paths {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
            && !checked.contains_key(parent)
        {
            verify_dir(root, parent, &mut checked);
        }
    }
    ok_dirs.extend(checked.into_iter().filter_map(|(k, v)| v.then_some(k)));
    ok_dirs
}

fn parent_is_canonical(ok_dirs: Option<&HashSet<PathBuf>>, path: &Path) -> bool {
    #[cfg(target_os = "linux")]
    {
        let Some(dirs) = ok_dirs else {
            return false;
        };
        let parent = path.parent().unwrap_or(Path::new(""));
        dirs.contains(parent)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (ok_dirs, path);
        false
    }
}

fn stream_copy_and_hash(
    src: &mut fs::File,
    mut dst: fs::File,
    src_meta: &fs::Metadata,
) -> Result<String> {
    let mut sha = Sha256::new();
    with_io_buf(|buf| -> io::Result<()> {
        loop {
            let n = src.read(buf)?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n])?;
            sha.update(&buf[..n]);
        }
        Ok(())
    })?;
    dst.set_permissions(src_meta.permissions())?;
    let hex = hex_digest(&sha.finalize());
    if is_cache_safe(src_meta)
        && let Ok(post_meta) = src.metadata()
    {
        cache_digest_if_safe(src_meta, &post_meta, &hex);
    }
    Ok(hex)
}

fn copy_and_hash(from: &Path, to: &Path) -> Result<String> {
    let mut src = fs::File::open(from)?;
    let src_meta = src.metadata()?;
    #[cfg(target_os = "linux")]
    if src_meta.len() >= 65536 {
        use std::os::fd::AsRawFd;
        let pair = to
            .parent()
            .and_then(|p| fs::metadata(p).ok())
            .map(|m| (src_meta.dev(), m.dev()));
        if pair.is_none_or(ficlone_allowed) {
            let dst = fs::File::create_new(to)?;
            if unsafe { libc::ioctl(dst.as_raw_fd(), libc::FICLONE, src.as_raw_fd()) } == 0 {
                if let Some(pair) = pair {
                    record_ficlone(pair, true);
                }
                dst.set_permissions(src_meta.permissions())?;
                if let Some(hex) = lookup_cached_digest(&src_meta)
                    && let Ok(post) = src.metadata()
                    && DigestKey::from_meta(&src_meta) == DigestKey::from_meta(&post)
                    && is_cache_safe(&post)
                {
                    return Ok(hex);
                }
                return digest_with_meta(to, &dst.metadata()?);
            }
            let err = io::Error::last_os_error();
            if let Some(pair) = pair
                && matches!(
                    err.raw_os_error(),
                    Some(libc::EOPNOTSUPP | libc::EXDEV | libc::EINVAL | libc::ENOSYS)
                )
            {
                record_ficlone(pair, false);
            }
            return stream_copy_and_hash(&mut src, dst, &src_meta);
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let c_src = CString::new(from.as_os_str().as_bytes())?;
        let c_dst = CString::new(to.as_os_str().as_bytes())?;
        if unsafe { libc::clonefile(c_src.as_ptr(), c_dst.as_ptr(), 0) } == 0 {
            let to_meta = fs::metadata(to)?;
            return digest_with_meta(to, &to_meta);
        }
    }
    let dst = fs::File::create(to)?;
    stream_copy_and_hash(&mut src, dst, &src_meta)
}

fn copy_entry_opts(
    root: &Path,
    path: &Path,
    to: Option<&Path>,
    fingerprint: bool,
    ok_dirs: Option<&HashSet<PathBuf>>,
    dirs_ready: bool,
    path_checked: bool,
) -> Result<(String, FileMetaKey)> {
    if !path_checked {
        check_path(path)?;
    }
    let source = root.join(path);
    let meta = fs::symlink_metadata(&source)?;
    let meta_key = FileMetaKey::from_meta(&meta);
    let target = to.map(|dir| dir.join(path));
    if !dirs_ready && let Some(target) = &target {
        fs::create_dir_all(target.parent().unwrap())?;
    }
    if meta.is_symlink() {
        let link = fs::read_link(&source)?;
        ensure!(
            link.is_relative() && source.canonicalize()?.starts_with(root),
            "Link escapes the checkout: {}",
            path.display()
        );
        if let Some(target) = target {
            symlink(&link, target)?;
        }
        return Ok((format!("link:{}", link.display()), meta_key));
    }
    let canon_ok =
        !fingerprint || parent_is_canonical(ok_dirs, path) || source.canonicalize()? == source;
    ensure!(
        meta.is_file() && canon_ok,
        "Expected a regular file: {}",
        source.display()
    );
    let mode = meta.permissions().mode() & 0o777;
    if let Some(target) = target {
        if !fingerprint {
            independent_copy_with_meta(&source, &target, Some(&meta))?;
            return Ok((String::new(), meta_key));
        }
        let hash = copy_and_hash(&source, &target)?;
        return Ok((format!("{mode:o}:{hash}"), meta_key));
    }
    Ok((
        format!("{mode:o}:{}", digest_with_meta(&source, &meta)?),
        meta_key,
    ))
}

fn copy_entry(root: &Path, path: &Path, to: Option<&Path>, fingerprint: bool) -> Result<String> {
    Ok(copy_entry_opts(root, path, to, fingerprint, None, false, false)?.0)
}

fn precreate_target_dirs<'a>(dest: &Path, paths: impl IntoIterator<Item = &'a Path>) -> Result<()> {
    let mut created = HashSet::new();
    for path in paths {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
            && created.insert(parent)
        {
            fs::create_dir_all(dest.join(parent))?;
        }
    }
    Ok(())
}

type ScannedEntries = (BTreeMap<PathBuf, String>, Vec<(PathBuf, FileMetaKey)>);

fn scan_entries(root: &Path, paths: &[PathBuf], dest: Option<&Path>) -> Result<ScannedEntries> {
    for path in paths {
        check_path(path).with_context(|| format!("Capturing {}", path.display()))?;
    }
    let ok_dirs = check_canonical_parents(root, paths.iter().map(PathBuf::as_path));
    if let Some(dest) = dest {
        precreate_target_dirs(dest, paths.iter().map(PathBuf::as_path))?;
    }
    let items = parallel_try_map(paths, |path| {
        let (hash, meta_key) = copy_entry_opts(root, path, dest, true, Some(&ok_dirs), true, true)
            .with_context(|| format!("Capturing {}", path.display()))?;
        Ok(Some((path.clone(), hash, meta_key)))
    })?;
    let mut files = BTreeMap::new();
    let mut stats = Vec::with_capacity(items.len());
    for (path, hash, meta_key) in items {
        stats.push((path.clone(), meta_key));
        files.insert(path, hash);
    }
    Ok((files, stats))
}

fn scan_with_stats(
    root: &Path,
    dest: Option<&Path>,
) -> Result<(Manifest, Vec<(PathBuf, FileMetaKey)>)> {
    let raw_index_0 = read_raw_index_fast(root);
    let (head, listed) = if let Some((h, _)) = head_and_branch_fast(root) {
        (Ok(h), list_with_stage(root))
    } else {
        let req_id = crate::logs::request_id();
        std::thread::scope(|s| {
            let h = s.spawn(move || -> Result<String> {
                crate::logs::scoped(req_id, || {
                    Ok(
                        String::from_utf8(git(root, &["rev-parse", "--verify", "HEAD"])?)?
                            .trim()
                            .to_owned(),
                    )
                })
            });
            let listed = list_with_stage(root);
            (h.join().unwrap(), listed)
        })
    };
    let head = head?;
    let (index, submodules, paths) = listed?;
    let raw_index_stable = raw_index_0.filter(|b0| read_raw_index_fast(root).as_ref() == Some(b0));
    let before = (head, index, submodules);
    let (files, stats) = scan_entries(root, &paths, dest)?;
    let unchanged_fast = raw_index_stable.is_some_and(|b0| {
        head_and_branch_fast(root).is_some_and(|(h, _)| h == before.0)
            && read_raw_index_fast(root).as_ref() == Some(&b0)
    });
    if !unchanged_fast {
        ensure!(
            before == stamp(root)?,
            "Git base or index moved during capture. Retry."
        );
    }
    let (head, index, submodules) = before;
    Ok((
        Manifest {
            head,
            index,
            files,
            submodules,
        },
        stats,
    ))
}

pub(crate) fn inspect_with_stats(root: &Path) -> Result<(Manifest, Vec<(PathBuf, FileMetaKey)>)> {
    scan_with_stats(root, None)
}

pub fn scan(root: &Path, dest: Option<&Path>) -> Result<Manifest> {
    Ok(scan_with_stats(root, dest)?.0)
}

pub fn inspect(root: &Path) -> Result<Manifest> {
    scan(root, None)
}

fn verify_files(
    root: &Path,
    files: &BTreeMap<PathBuf, String>,
    observed: Option<&HashMap<PathBuf, FileMetaKey>>,
) -> Result<bool> {
    let entries: Vec<(&PathBuf, &String)> = files.iter().collect();
    let ok_dirs = check_canonical_parents(root, entries.iter().map(|(p, _)| p.as_path()));
    let check_one = |(path, expected): &(&PathBuf, &String)| -> Result<bool> {
        let source = root.join(path);
        let meta = match fs::symlink_metadata(&source) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        if let Some(expected_link) = expected.strip_prefix("link:") {
            if !meta.is_symlink() {
                return Ok(false);
            }
            let link = fs::read_link(&source)?;
            if !link.is_relative() || !source.canonicalize()?.starts_with(root) {
                return Ok(false);
            }
            return Ok(link.display().to_string() == expected_link);
        }
        if !meta.is_file() {
            return Ok(false);
        }
        if !parent_is_canonical(Some(&ok_dirs), path) && source.canonicalize()? != source {
            return Ok(false);
        }
        let mode = meta.permissions().mode() & 0o777;
        let Some((expected_mode, expected_hash)) = expected.split_once(':') else {
            return Ok(false);
        };
        if u32::from_str_radix(expected_mode, 8).ok() != Some(mode) {
            return Ok(false);
        }
        if let Some(obs) = observed
            && obs.get(*path).copied() == Some(FileMetaKey::from_meta(&meta))
            && is_cache_safe(&meta)
        {
            return Ok(true);
        }
        let actual_hash = digest_with_meta(&source, &meta)?;
        Ok(actual_hash == expected_hash)
    };

    let (workers, _budget) = acquire_workers(entries.len());
    if workers == 1 {
        for entry in &entries {
            if !check_one(entry)? {
                return Ok(false);
            }
        }
        return Ok(true);
    }
    let next = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let mismatch = AtomicBool::new(false);
    let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
    std::thread::scope(|s| {
        for _ in 0..workers {
            let next = &next;
            let stop = &stop;
            let mismatch = &mismatch;
            let first_err = &first_err;
            let entries = &entries;
            let check_one = &check_one;
            s.spawn(move || {
                loop {
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    let Some(entry) = entries.get(idx) else {
                        break;
                    };
                    match check_one(entry) {
                        Ok(true) => {}
                        Ok(false) => {
                            mismatch.store(true, Ordering::Relaxed);
                            stop.store(true, Ordering::Relaxed);
                            break;
                        }
                        Err(err) => {
                            stop.store(true, Ordering::Relaxed);
                            let mut slot = first_err.lock().unwrap();
                            if slot.is_none() {
                                *slot = Some(err);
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
    Ok(!mismatch.load(Ordering::Relaxed))
}

fn verify_snapshot(
    root: &Path,
    snapshot: &Manifest,
    observed: Option<&HashMap<PathBuf, FileMetaKey>>,
) -> Result<()> {
    // Phase 1: list working tree + read stage index (triggers any fsmonitor).
    let (after_index, after_submodules, after_paths) = list_with_stage(root)?;
    ensure!(
        after_index == snapshot.index
            && after_submodules == snapshot.submodules
            && after_paths.len() == snapshot.files.len()
            && after_paths.iter().eq(snapshot.files.keys()),
        "Working files, HEAD or staging changed during capture. Retry."
    );
    // Phase 2: check HEAD and file contents after Phase 1 (including any fsmonitor hook).
    let files_ok = if let Some((after_head, _)) = head_and_branch_fast(root) {
        ensure!(
            after_head == snapshot.head,
            "Working files, HEAD or staging changed during capture. Retry."
        );
        verify_files(root, &snapshot.files, observed)?
    } else {
        let req_id = crate::logs::request_id();
        let (after_head, files_ok) = std::thread::scope(|s| {
            let h = s.spawn(move || {
                crate::logs::scoped(req_id, || git(root, &["rev-parse", "--verify", "HEAD"]))
            });
            let files_ok = verify_files(root, &snapshot.files, observed);
            (h.join().unwrap(), files_ok)
        });
        let after_head = String::from_utf8(after_head?)?;
        ensure!(
            after_head.trim() == snapshot.head,
            "Working files, HEAD or staging changed during capture. Retry."
        );
        files_ok?
    };
    ensure!(
        files_ok,
        "Working files, HEAD or staging changed during capture. Retry."
    );
    Ok(())
}

pub(crate) struct PreparedRefresh {
    pub(crate) manifest: Manifest,
    pub(crate) branch: String,
    pub(crate) changed_files: Vec<String>,
    stats: Vec<(PathBuf, FileMetaKey)>,
}

/// Probe a checkout against `prev_manifest` and `prev_branch` in a single pass.
/// Returns `Ok(None)` when nothing changed (without creating or copying files),
/// or `Ok(Some(prepared))` ready to materialize by delta hardlinking unchanged
/// files from the previous immutable baseline snapshot.
pub(crate) fn probe_refresh(
    root: &Path,
    prev_manifest: &Manifest,
    prev_branch: &str,
    read_branch: impl Fn(&Path) -> Result<String> + Sync,
) -> Result<Option<PreparedRefresh>> {
    let raw_index_0 = read_raw_index_fast(root);
    let fast_meta = is_standard_checkout_root(root)
        .then(|| head_and_branch_fast(root))
        .flatten();
    let (head, branch, listed) = if let Some((head, branch)) = fast_meta {
        (head, branch, list_with_stage(root))
    } else {
        let req_id = crate::logs::request_id();
        let (top_head_branch, listed) = std::thread::scope(|s| {
            let read_branch = &read_branch;
            let h = s.spawn(move || {
                crate::logs::scoped(req_id, || {
                    let (top, head) = rev_parse_top_and_head(root)?;
                    let branch = match branch_fast(root) {
                        Some(b) => b,
                        None => read_branch(root)?,
                    };
                    Ok::<_, anyhow::Error>((top, head, branch))
                })
            });
            let listed = list_with_stage(root);
            (h.join().unwrap(), listed)
        });
        let (top, head, branch) = top_head_branch?;
        ensure!(top == root, "Select a Git checkout root");
        (head, branch, listed)
    };
    let (index, submodules, paths) = listed?;
    let raw_index_stable = raw_index_0.filter(|b0| read_raw_index_fast(root).as_ref() == Some(b0));
    let (files, stats) = scan_entries(root, &paths, None)?;
    let manifest = Manifest {
        head,
        index,
        files,
        submodules,
    };
    let changed = manifest != *prev_manifest || branch != prev_branch;
    if !changed {
        let unchanged_fast = raw_index_stable.is_some_and(|b0| {
            head_and_branch_fast(root).is_some_and(|(h, _)| h == manifest.head)
                && read_raw_index_fast(root).as_ref() == Some(&b0)
        });
        if !unchanged_fast {
            let (h, idx, subs) = stamp(root)?;
            ensure!(
                h == manifest.head && idx == manifest.index && subs == manifest.submodules,
                "Git base or index moved during capture. Retry."
            );
        }
        return Ok(None);
    }
    let changed_files = prev_manifest.diff_files(&manifest);
    Ok(Some(PreparedRefresh {
        manifest,
        branch,
        changed_files,
        stats,
    }))
}

/// Materialize a prepared refresh into `dest` by hardlinking unchanged files
/// from `prev_snapshot` (an immutable baseline snapshot) and copying only
/// changed files or symlinks from `root`. Callers must run `verify_observed`
/// against `root` before trusting the snapshot.
pub(crate) fn materialize_refresh_unverified(
    root: &Path,
    prev_snapshot: &Path,
    prev_manifest: &Manifest,
    mut prepared: PreparedRefresh,
    dest: &Path,
) -> Result<(Manifest, HashMap<PathBuf, FileMetaKey>)> {
    ensure!(
        !dest.starts_with(root),
        "Place DESIGN_HOME outside the checkout"
    );
    fs::create_dir(dest)?;
    let paths: Vec<&PathBuf> = prepared.manifest.files.keys().collect();
    precreate_target_dirs(dest, paths.iter().map(|p| p.as_path()))?;
    let ok_dirs = check_canonical_parents(root, paths.iter().map(|p| p.as_path()));
    let mut observed: HashMap<PathBuf, FileMetaKey> = prepared.stats.into_iter().collect();
    let updates = parallel_try_map(&paths, |path| {
        let stamp = &prepared.manifest.files[*path];
        if !stamp.starts_with("link:")
            && prev_manifest.files.get(*path) == Some(stamp)
            && let Some((mode_str, _)) = stamp.split_once(':')
            && let Ok(expected_mode) = u32::from_str_radix(mode_str, 8)
            && let Some(obs_key) = observed.get(*path)
        {
            let prev_file = prev_snapshot.join(path);
            if let Ok(pm) = fs::symlink_metadata(&prev_file)
                && pm.is_file()
                && (pm.permissions().mode() & 0o777) == expected_mode
                && pm.len() == obs_key.len
                && fs::hard_link(&prev_file, dest.join(path)).is_ok()
            {
                return Ok(None);
            }
        }
        let (fresh_stamp, fresh_meta) =
            copy_entry_opts(root, path, Some(dest), true, Some(&ok_dirs), true, true)
                .with_context(|| format!("Capturing {}", path.display()))?;
        Ok(Some(((*path).clone(), fresh_stamp, fresh_meta)))
    })?;
    for (path, fresh_stamp, fresh_meta) in updates {
        observed.insert(path.clone(), fresh_meta);
        prepared.manifest.files.insert(path, fresh_stamp);
    }
    Ok((prepared.manifest, observed))
}

pub fn capture(root: &Path, dest: &Path) -> Result<Manifest> {
    let req_id = crate::logs::request_id();
    let (top_head, listed) = std::thread::scope(|s| {
        let h = s.spawn(move || crate::logs::scoped(req_id, || rev_parse_top_and_head(root)));
        let listed = list_with_stage(root);
        (h.join().unwrap(), listed)
    });
    let (top, head) = top_head?;
    ensure!(top == root, "Select a Git checkout root");
    ensure!(
        !dest.starts_with(root),
        "Place DESIGN_HOME outside the checkout"
    );
    let (index, submodules, paths) = listed?;
    fs::create_dir(dest)?;
    let (files, stats) = scan_entries(root, &paths, Some(dest))?;
    let snapshot = Manifest {
        head,
        index,
        files,
        submodules,
    };
    let observed: HashMap<PathBuf, FileMetaKey> = stats.into_iter().collect();
    verify_snapshot(root, &snapshot, Some(&observed))?;
    Ok(snapshot)
}

pub(crate) fn verify_observed(
    root: &Path,
    snapshot: &Manifest,
    observed: Option<&HashMap<PathBuf, FileMetaKey>>,
) -> Result<()> {
    verify_snapshot(root, snapshot, observed)
}

pub fn verify(root: &Path, snapshot: &Manifest) -> Result<()> {
    verify_snapshot(root, snapshot, None)
}

// Writable copies must always own their inodes. Prefer copy-on-write where
// supported and fall back to a normal copy on ext4 and across filesystems.
fn independent_copy_with_dev(
    from: &Path,
    to: &Path,
    meta: Option<&fs::Metadata>,
    dst_dev: Option<u64>,
) -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        let owned;
        let meta = match meta {
            Some(m) => m,
            None => {
                owned = fs::metadata(from)?;
                &owned
            }
        };
        if meta.len() >= 65536 {
            use std::os::fd::AsRawFd;
            let pair = dst_dev
                .or_else(|| {
                    to.parent()
                        .and_then(|p| fs::metadata(p).ok())
                        .map(|m| m.dev())
                })
                .map(|d| (meta.dev(), d));
            if pair.is_none_or(ficlone_allowed) {
                let mut src = fs::File::open(from)?;
                let mut dst = fs::File::create_new(to)?;
                // Both descriptors are held open throughout the ioctl.
                if unsafe { libc::ioctl(dst.as_raw_fd(), libc::FICLONE, src.as_raw_fd()) } == 0 {
                    if let Some(pair) = pair {
                        record_ficlone(pair, true);
                    }
                    dst.set_permissions(src.metadata()?.permissions())?;
                    return Ok(());
                }
                let err = io::Error::last_os_error();
                if let Some(pair) = pair
                    && matches!(
                        err.raw_os_error(),
                        Some(libc::EOPNOTSUPP | libc::EXDEV | libc::EINVAL | libc::ENOSYS)
                    )
                {
                    record_ficlone(pair, false);
                }
                io::copy(&mut src, &mut dst)?;
                dst.set_permissions(src.metadata()?.permissions())?;
                return Ok(());
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (meta, dst_dev);
    #[cfg(target_os = "macos")]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let src = CString::new(from.as_os_str().as_bytes())?;
        let dst = CString::new(to.as_os_str().as_bytes())?;
        if unsafe { libc::clonefile(src.as_ptr(), dst.as_ptr(), 0) } == 0 {
            return Ok(());
        }
    }
    fs::copy(from, to)?;
    Ok(())
}

fn independent_copy_with_meta(from: &Path, to: &Path, meta: Option<&fs::Metadata>) -> Result<()> {
    independent_copy_with_dev(from, to, meta, None)
}

pub(crate) fn independent_copy(from: &Path, to: &Path) -> Result<()> {
    independent_copy_with_meta(from, to, None)
}

pub fn copy_tree(from: &Path, to: &Path) -> Result<()> {
    project(from, to, None)
}

/// Copy a folder that others may still write to. Leave out what they remove.
pub fn copy_live_tree(from: &Path, to: &Path) -> Result<()> {
    copy(from, to, None, true)
}

pub fn project(from: &Path, to: &Path, scope: Option<&crate::scope::Scope>) -> Result<()> {
    copy(from, to, scope, false)
}

fn copy(from: &Path, to: &Path, scope: Option<&crate::scope::Scope>, live: bool) -> Result<()> {
    fn gone(path: &Path) -> bool {
        matches!(path.symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound)
    }
    fn walk(
        root: &Path,
        rel: &Path,
        to: &Path,
        scope: Option<&crate::scope::Scope>,
        live: bool,
        files: &mut Vec<(PathBuf, bool)>,
    ) -> Result<()> {
        fs::create_dir(to.join(rel))?;
        let dir = root.join(rel);
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(_) if live && gone(&dir) => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        for entry in entries {
            let entry = match entry {
                Ok(e) => e,
                Err(_) if live && gone(&dir) => return Ok(()),
                Err(e) => return Err(e.into()),
            };
            let name = entry.file_name();
            let path = rel.join(&name);
            if scope.is_some_and(|s| !s.includes(&path)) {
                continue;
            }
            check_component_name(&name, &path)?;
            let kind = match entry.file_type() {
                Ok(k) => k,
                Err(_) if live && gone(&root.join(&path)) => continue,
                Err(e) => return Err(e.into()),
            };
            if kind.is_dir() {
                if let Err(error) = walk(root, &path, to, scope, live, files)
                    && !(live && gone(&root.join(&path)))
                {
                    return Err(error);
                }
            } else {
                files.push((path, kind.is_file()));
            }
        }
        Ok(())
    }
    let root = from.canonicalize()?;
    let mut files = Vec::new();
    walk(&root, Path::new(""), to, scope, live, &mut files)?;
    #[cfg(target_os = "linux")]
    let dst_dev = fs::metadata(to).ok().map(|m| m.dev());
    #[cfg(target_os = "linux")]
    let try_ficlone = match (fs::metadata(&root).ok().map(|m| m.dev()), dst_dev) {
        (Some(s), Some(d)) => ficlone_allowed((s, d)),
        _ => true,
    };
    #[cfg(not(target_os = "linux"))]
    let (dst_dev, try_ficlone): (Option<u64>, bool) = (None, false);
    parallel_try_each(&files, |(path, is_reg)| {
        let res = if !live && *is_reg && !cfg!(target_os = "macos") {
            let src = root.join(path);
            let dst = to.join(path);
            if !try_ficlone {
                fs::copy(&src, &dst)
                    .map(|_| ())
                    .map_err(anyhow::Error::from)
            } else {
                let meta = fs::symlink_metadata(&src)?;
                ensure!(meta.is_file(), "Expected a regular file: {}", src.display());
                independent_copy_with_dev(&src, &dst, Some(&meta), dst_dev)
            }
        } else {
            copy_entry_opts(&root, path, Some(to), false, None, true, true).map(|_| ())
        };
        if let Err(error) = res
            && !(live && gone(&root.join(path)))
        {
            return Err(error);
        }
        Ok(())
    })
}

// Build a complete immutable record from a possibly narrower editor. The
// parent is the sealed source, never the checkout, editor or build workspace.
// Files absent *inside* the projection are deletions. Outside it, keep the
// exact parent bytes so an omitted package cannot become a patch deletion.
pub fn seal(
    draft: &Path,
    parent: &Path,
    dest: &Path,
    scope: Option<&crate::scope::Scope>,
) -> Result<()> {
    fn walk(
        draft: &Path,
        parent: &Path,
        to: &Path,
        rel: &Path,
        scope: Option<&crate::scope::Scope>,
        out: &mut Vec<(PathBuf, bool, fs::Metadata)>,
    ) -> Result<()> {
        let names = |dir: &Path| -> Result<BTreeSet<_>> {
            if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                return Ok(Default::default());
            }
            Ok(fs::read_dir(dir)?
                .map(|e| e.map(|e| e.file_name()))
                .collect::<io::Result<_>>()?)
        };
        fs::create_dir(to.join(rel))?;
        let mut files = names(&draft.join(rel))?;
        if let Some(scope) = scope {
            for name in &files {
                ensure!(
                    scope.includes(&rel.join(name)),
                    "File outside the selected package. Reopen with options.fullProject to expand the working copy."
                );
            }
            for name in names(&parent.join(rel))? {
                let path = rel.join(&name);
                if !scope.includes(&path) {
                    files.insert(name);
                } else if scope.structural(&path) {
                    ensure!(
                        draft
                            .join(&path)
                            .symlink_metadata()
                            .is_ok_and(|m| m.is_dir()),
                        "Keep shared parent directories in the scoped draft. Use options.fullProject to restructure them."
                    );
                }
            }
        }
        for file in files {
            let path = rel.join(&file);
            check_component_name(&file, &path)?;
            let retained = scope.is_some_and(|s| !s.includes(&path));
            let root = if retained { parent } else { draft };
            let source = root.join(&path);
            let meta = source.symlink_metadata()?;
            if meta.is_dir() {
                walk(draft, parent, to, &path, scope, out)?;
                continue;
            }
            out.push((path, retained, meta));
        }
        Ok(())
    }
    ensure!(
        draft.is_dir()
            && draft.canonicalize()? == draft
            && parent.is_dir()
            && parent.canonicalize()? == parent,
        "Missing draft or sealed parent"
    );
    let mut entries = Vec::new();
    walk(draft, parent, dest, Path::new(""), scope, &mut entries)?;
    parallel_try_each(&entries, |(path, retained, meta)| {
        let root = if *retained { parent } else { draft };
        let source = root.join(path);
        let original = parent.join(path);
        let target = dest.join(path);
        if meta.is_file()
            && (*retained
                || parent == draft
                || original.symlink_metadata().is_ok_and(|m| {
                    m.is_file()
                        && ((m.dev() == meta.dev() && m.ino() == meta.ino())
                            || (m.len() == meta.len()
                                && m.permissions() == meta.permissions()
                                && same_bytes(&source, &original).unwrap_or(false)))
                }))
            && fs::hard_link(&original, &target).is_ok()
        {
            return Ok(());
        }
        copy_entry_opts(root, path, Some(dest), false, None, true, true)?;
        Ok(())
    })
}

// A remote job may be running while an agent continues editing a draft.
// Compare the exact files and modes against the sealed attempt before review.
pub fn verify_projection(
    draft: &Path,
    snapshot: &Path,
    scope: Option<&crate::scope::Scope>,
) -> Result<()> {
    fn collect(
        draft: &Path,
        snapshot: &Path,
        relative: &Path,
        scope: Option<&crate::scope::Scope>,
        out: &mut Vec<PathBuf>,
    ) -> Result<()> {
        let names = |path: &Path| {
            fs::read_dir(path.join(relative))?
                .map(|entry| entry.map(|e| e.file_name()))
                .collect::<io::Result<BTreeSet<_>>>()
        };
        let mut files = names(snapshot)?;
        if let Some(s) = scope {
            files.retain(|n| s.includes(&relative.join(n)));
        }
        ensure!(
            names(draft)? == files,
            "Draft files changed during the server build"
        );
        for name in files {
            let path = relative.join(name);
            let dir = fs::symlink_metadata(snapshot.join(&path))?.is_dir();
            ensure!(
                dir == fs::symlink_metadata(draft.join(&path))?.is_dir(),
                "Draft structure changed during the server build"
            );
            if dir {
                collect(draft, snapshot, &path, scope, out)?;
            } else {
                out.push(path);
            }
        }
        Ok(())
    }
    let mut files = Vec::new();
    collect(draft, snapshot, Path::new(""), scope, &mut files)?;
    let draft_ok = check_canonical_parents(draft, files.iter().map(PathBuf::as_path));
    let snap_ok = check_canonical_parents(snapshot, files.iter().map(PathBuf::as_path));
    parallel_try_each(&files, |path| {
        check_path(path)?;
        let a_path = draft.join(path);
        let b_path = snapshot.join(path);
        let ma = fs::symlink_metadata(&a_path)?;
        let mb = fs::symlink_metadata(&b_path)?;
        if ma.is_file() && mb.is_file() {
            let a_canon =
                parent_is_canonical(Some(&draft_ok), path) || a_path.canonicalize()? == a_path;
            let b_canon =
                parent_is_canonical(Some(&snap_ok), path) || b_path.canonicalize()? == b_path;
            ensure!(a_canon, "Expected a regular file: {}", a_path.display());
            ensure!(b_canon, "Expected a regular file: {}", b_path.display());
            if ma.dev() == mb.dev() && ma.ino() == mb.ino() {
                return Ok(());
            }
            ensure!(
                (ma.permissions().mode() & 0o777) == (mb.permissions().mode() & 0o777)
                    && ma.len() == mb.len()
                    && same_bytes(&a_path, &b_path)?,
                "Draft changed during the server build"
            );
            return Ok(());
        }
        ensure!(
            copy_entry(draft, path, None, true)? == copy_entry(snapshot, path, None, true)?,
            "Draft changed during the server build"
        );
        Ok(())
    })
}

// Only after durable acceptance. Retain any late edits, unexpected files or
// permission changes. A different editor and the sealed tree are untouched.
pub fn release_editor(draft: &Path, snapshot: &Path, scope: Option<&crate::scope::Scope>) {
    if let Some(retired) = retire_editor(draft, snapshot, scope) {
        let _ = fs::remove_dir_all(retired);
    }
}

/// Detach a draft that the sealed tree fully covers and return its new path.
/// Move first, so a write after the comparison cannot be lost unseen.
pub(crate) fn retire_editor(
    draft: &Path,
    snapshot: &Path,
    scope: Option<&crate::scope::Scope>,
) -> Option<PathBuf> {
    if draft == snapshot || !draft.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return None;
    }
    let retired = draft.with_file_name(format!("released-{}", crate::model::id()));
    fs::rename(draft, &retired).ok()?;
    if verify_projection(&retired, snapshot, scope).is_ok() {
        return Some(retired);
    }
    let _ = fs::rename(retired, draft);
    None
}

fn collect_tree_files(root: &Path, rel: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
    let dir = root.join(rel);
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let path = rel.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            collect_tree_files(root, &path, out)?;
        } else {
            out.push(path);
        }
    }
    Ok(())
}

fn diff_paths(base: &Path, candidate: &Path, rel: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
    fn walk(
        base: &Path,
        candidate: &Path,
        base_dir: &Path,
        cand_dir: &Path,
        rel: &Path,
        out: &mut Vec<PathBuf>,
        compare_bytes: &mut Vec<PathBuf>,
    ) -> Result<()> {
        let mut names: HashSet<OsString> = HashSet::new();
        for dir in [base_dir, cand_dir] {
            if dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                for entry in fs::read_dir(dir)? {
                    names.insert(entry?.file_name());
                }
            }
        }
        for name in names {
            let path = rel.join(&name);
            let a_path = base_dir.join(&name);
            let b_path = cand_dir.join(&name);
            let a = fs::symlink_metadata(&a_path).ok();
            let b = fs::symlink_metadata(&b_path).ok();
            match (a, b) {
                (Some(ma), Some(mb)) => {
                    if ma.is_dir() && mb.is_dir() {
                        walk(base, candidate, &a_path, &b_path, &path, out, compare_bytes)?;
                    } else if ma.is_dir() {
                        collect_tree_files(base, &path, out)?;
                        out.push(path);
                    } else if mb.is_dir() {
                        out.push(path.clone());
                        collect_tree_files(candidate, &path, out)?;
                    } else if ma.is_symlink() && mb.is_symlink() {
                        if fs::read_link(&a_path)? != fs::read_link(&b_path)? {
                            out.push(path);
                        }
                    } else if ma.is_file() && mb.is_file() {
                        if ma.dev() == mb.dev() && ma.ino() == mb.ino() {
                            continue;
                        }
                        if ma.len() != mb.len()
                            || (ma.permissions().mode() & 0o100)
                                != (mb.permissions().mode() & 0o100)
                        {
                            out.push(path);
                        } else {
                            compare_bytes.push(path);
                        }
                    } else {
                        out.push(path);
                    }
                }
                (Some(ma), None) => {
                    if ma.is_dir() {
                        collect_tree_files(base, &path, out)?;
                    } else {
                        out.push(path);
                    }
                }
                (None, Some(mb)) => {
                    if mb.is_dir() {
                        collect_tree_files(candidate, &path, out)?;
                    } else {
                        out.push(path);
                    }
                }
                (None, None) => {}
            }
        }
        Ok(())
    }

    let mut compare_bytes = Vec::new();
    let base_dir = base.join(rel);
    let cand_dir = candidate.join(rel);
    walk(
        base,
        candidate,
        &base_dir,
        &cand_dir,
        rel,
        out,
        &mut compare_bytes,
    )?;
    let changed = parallel_try_map(&compare_bytes, |path| {
        Ok((!same_bytes(&base.join(path), &candidate.join(path))?).then(|| path.clone()))
    })?;
    out.extend(changed);
    out.sort_unstable();
    out.dedup();
    Ok(())
}

fn stage_diff_entry(src_root: &Path, dst_root: &Path, rel: &Path) -> Result<()> {
    let src = src_root.join(rel);
    let Ok(meta) = fs::symlink_metadata(&src) else {
        return Ok(());
    };
    if meta.is_dir() {
        return Ok(());
    }
    let dst = dst_root.join(rel);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    if meta.is_symlink() {
        symlink(fs::read_link(&src)?, &dst)?;
    } else if meta.is_file() && fs::hard_link(&src, &dst).is_err() {
        independent_copy_with_meta(&src, &dst, Some(&meta))?;
    }
    Ok(())
}

// `git diff --no-index --no-renames --no-prefix -- a b` emits `diff --git b/p b/p`
// for added files and `diff --git a/p a/p` for deleted files. Normalize those headers
// to standard `diff --git a/p b/p` (including C-quoted paths) to match `git diff`.
fn normalize_no_index_diff(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    for line in raw.split_inclusive(|&b| b == b'\n') {
        if let Some(rest) = line.strip_prefix(b"diff --git ") {
            let (body, nl) = match rest.strip_suffix(b"\n") {
                Some(b) => (b, true),
                None => (rest, false),
            };
            if body.len() % 2 == 1 {
                let mid = body.len() / 2;
                if body[mid] == b' ' && body[..mid] == body[mid + 1..] {
                    let part = &body[..mid];
                    if let Some(tail) = part.strip_prefix(b"b/") {
                        out.extend_from_slice(b"diff --git a/");
                        out.extend_from_slice(tail);
                        out.push(b' ');
                        out.extend_from_slice(part);
                        if nl {
                            out.push(b'\n');
                        }
                        continue;
                    }
                    if let Some(tail) = part.strip_prefix(b"\"b/") {
                        out.extend_from_slice(b"diff --git \"a/");
                        out.extend_from_slice(tail);
                        out.push(b' ');
                        out.extend_from_slice(part);
                        if nl {
                            out.push(b'\n');
                        }
                        continue;
                    }
                    if let Some(tail) = part.strip_prefix(b"a/") {
                        out.extend_from_slice(b"diff --git ");
                        out.extend_from_slice(part);
                        out.extend_from_slice(b" b/");
                        out.extend_from_slice(tail);
                        if nl {
                            out.push(b'\n');
                        }
                        continue;
                    }
                    if let Some(tail) = part.strip_prefix(b"\"a/") {
                        out.extend_from_slice(b"diff --git ");
                        out.extend_from_slice(part);
                        out.extend_from_slice(b" \"b/");
                        out.extend_from_slice(tail);
                        if nl {
                            out.push(b'\n');
                        }
                        continue;
                    }
                }
            }
        }
        out.extend_from_slice(line);
    }
    out
}

/// Compute a checkout-relative binary patch without touching any user Git
/// object store or staging area. Both trees are synthetic and short lived.
pub fn diff(base: &Path, candidate: &Path, file: &Path) -> Result<()> {
    let mut changed = Vec::new();
    diff_paths(base, candidate, Path::new(""), &mut changed)?;
    ensure!(
        !changed.is_empty(),
        "Edit the source in the reserved directory before building a variation"
    );
    let scratch = file
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .and_then(|parent| tempfile::tempdir_in(parent).ok())
        .map_or_else(tempfile::tempdir, Ok)?;
    let scratch_root = scratch
        .path()
        .canonicalize()
        .unwrap_or_else(|_| scratch.path().to_path_buf());
    let work = scratch_root.join("w");
    let tree_a = work.join("a");
    let tree_b = work.join("b");
    fs::create_dir(&work)?;
    fs::create_dir(&tree_a)?;
    fs::create_dir(&tree_b)?;
    for rel in &changed {
        stage_diff_entry(base, &tree_a, rel)?;
        stage_diff_entry(candidate, &tree_b, rel)?;
    }
    let out = Command::new("git")
        .current_dir(&work)
        .env("GIT_CEILING_DIRECTORIES", &scratch_root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .args([
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.safecrlf=false",
            "diff",
            "--no-index",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--binary",
            "--no-prefix",
            "--",
            "a",
            "b",
        ])
        .logged_output("diff")?;
    ensure!(
        matches!(out.status.code(), Some(0 | 1)),
        "Cannot compute patch: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let patch = normalize_no_index_diff(&out.stdout);
    ensure!(
        !patch.is_empty(),
        "Edit the source in the reserved directory before building a variation"
    );
    fs::write(file, patch)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    fn fixture() -> Result<tempfile::TempDir> {
        let root = tempfile::tempdir()?;
        let dir = root.path();
        git(dir, &["init", "--quiet"])?;
        for path in ["picker button", "old", "staged deletion"] {
            fs::write(dir.join(path), "base\n")?;
        }
        git(dir, &["add", "."])?;
        commit(dir)?;
        Ok(root)
    }
    fn commit(root: &Path) -> Result<()> {
        git(
            root,
            &[
                "-c",
                "user.name=pilot",
                "-c",
                "user.email=pilot@example.invalid",
                "commit",
                "--quiet",
                "--no-gpg-sign",
                "--allow-empty",
                "-m",
                "fixture",
            ],
        )?;
        Ok(())
    }

    #[test]
    fn replay_keeps_access_bits_and_respects_executable_changes() -> Result<()> {
        let fixture = fixture()?;
        let root = fixture.path().canonicalize()?;
        let executable = root.join("run\tme");
        let regular = root.join("picker button");
        fs::write(&executable, "run")?;
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o750))?;
        fs::set_permissions(&regular, fs::Permissions::from_mode(0o644))?;
        let manifest = inspect(&root)?;
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700))?;
        fs::set_permissions(&regular, fs::Permissions::from_mode(0o700))?;
        fs::remove_file(root.join("old"))?;
        manifest.restore_replay_modes(&root, b"0\t1\told\0-\t-\tpicker button\0-\t-\trun\tme\0")?;
        assert_eq!(
            fs::metadata(executable)?.permissions().mode() & 0o777,
            0o750
        );
        assert_eq!(fs::metadata(regular)?.permissions().mode() & 0o777, 0o744);
        assert!(!root.join("old").exists());
        Ok(())
    }

    #[test]
    fn dirty_tree_round_trip() -> Result<()> {
        let fixture = fixture()?;
        let root = fixture.path().canonicalize()?;
        let out = tempfile::tempdir()?;
        let base = out.path().join("base");
        fs::write(root.join("picker button"), "staged\n")?;
        git(&root, &["add", "picker button"])?;
        git(&root, &["rm", "staged deletion"])?;
        fs::write(root.join("picker button"), "unstaged\n")?;
        fs::write(root.join("case.json"), "{}")?;
        fs::remove_file(root.join("old"))?;
        fs::write(root.join(".gitignore"), "generated\n")?;
        fs::write(root.join("generated"), "ignored")?;
        symlink("picker button", root.join("link"))?;
        let index = fs::read(root.join(".git/index"))?;
        let manifest = capture(&root, &base)?;
        assert_eq!(fs::read_to_string(base.join("link"))?, "unstaged\n");
        assert!(base.join("case.json").is_file());
        for path in ["old", "staged deletion", "generated", ".git"] {
            assert!(!base.join(path).exists());
        }
        let sibling = out.path().join("sibling");
        copy_tree(&base, &sibling)?;
        fs::write(sibling.join("picker button"), "variant\n")?;
        fs::write(sibling.join("binary"), [0, 1, 2])?;
        fs::remove_file(sibling.join("case.json"))?;
        let patch = out.path().join("review.patch");
        diff(&base, &sibling, &patch)?;
        assert_eq!(
            fs::read_to_string(base.join("picker button"))?,
            "unstaged\n"
        );
        assert!(
            Command::new("git")
                .current_dir(&base)
                .args(["apply", "--check"])
                .arg(patch)
                .stdin(Stdio::null())
                .status()?
                .success()
        );
        assert_eq!(fs::read(root.join(".git/index"))?, index);
        verify(&root, &manifest)
    }

    #[test]
    fn rejects_a_save_or_base_move_during_capture_then_retries() -> Result<()> {
        for (change, expected, moved) in [
            ("mv .git/save 'picker button'", "new save\n", false),
            ("git update-ref HEAD HEAD^", "unstaged\n", true),
        ] {
            let fixture = fixture()?;
            let root = fixture.path().canonicalize()?;
            commit(&root)?; // HEAD and HEAD^ have identical trees.
            let picker = root.join("picker button");
            fs::write(&picker, "staged\n")?;
            git(&root, &["add", "picker button"])?;
            fs::write(&picker, "unstaged\n")?;
            let index = fs::read(root.join(".git/index"))?;
            let out = tempfile::tempdir()?;
            let sibling = out.path().join("sibling");
            let before = capture(&root, &sibling)?;

            // Git queries the filesystem monitor while reading the index.
            // Trigger once, after the picker is copied, without timing a race.
            let dest = out.path().join("interrupted");
            symlink(dest.join("picker button"), root.join(".git/copied"))?;
            fs::write(root.join(".git/save"), "new save\n")?;
            let monitor = ".git/monitor";
            fs::write(
                root.join(monitor),
                format!(
                    r#"#!/bin/sh
if test -f .git/copied; then
    rm .git/copied
    {change}
fi
printf 'snapshot\0/\0'
"#
                ),
            )?;
            fs::set_permissions(root.join(monitor), fs::Permissions::from_mode(0o700))?;
            git(&root, &["config", "core.fsmonitor", monitor])?;
            let error = capture(&root, &dest).unwrap_err();
            git(&root, &["config", "--unset", "core.fsmonitor"])?;
            assert!(error.to_string().contains("Retry."), "{change}: {error}");

            let retry = out.path().join("retry");
            let after = capture(&root, &retry)?;
            assert_eq!(before.head != after.head, moved);
            assert_eq!(before.files == after.files, moved);
            assert_eq!(before.index, after.index);
            assert_eq!(fs::read(root.join(".git/index"))?, index);
            assert_eq!(fs::read_to_string(&picker)?, expected);
            assert_eq!(fs::read_to_string(retry.join("picker button"))?, expected);
            assert_eq!(
                fs::read_to_string(sibling.join("picker button"))?,
                "unstaged\n"
            );
            assert_eq!(fs::read_to_string(root.join("old"))?, "base\n");
        }
        Ok(())
    }

    #[test]
    fn refuses_external_links() -> Result<()> {
        let fixture = fixture()?;
        let target = tempfile::tempdir()?;
        symlink(target.path(), fixture.path().join("external"))?;
        assert!(capture(&fixture.path().canonicalize()?, &target.path().join("copy")).is_err());
        Ok(())
    }

    #[test]
    fn combined_list_with_stage_matches_git_stage_and_list() -> Result<()> {
        let fixture = fixture()?;
        let root = fixture.path().canonicalize()?;
        fs::write(root.join("weird\tfile"), "tab\n")?;
        git(&root, &["add", "weird\tfile"])?;
        commit(&root)?;

        // Create a merge conflict on `picker button`.
        git(&root, &["branch", "other"])?;
        fs::write(root.join("picker button"), "ours\n")?;
        git(&root, &["add", "picker button"])?;
        commit(&root)?;
        git(&root, &["checkout", "--quiet", "other"])?;
        fs::write(root.join("picker button"), "theirs\n")?;
        git(&root, &["add", "picker button"])?;
        commit(&root)?;
        let _ = Command::new("git")
            .args(["--no-optional-locks", "-C"])
            .arg(&root)
            .args(["merge", "-"])
            .output()?;

        // Add tricky untracked entries, an unstaged deletion, and a nested repo.
        fs::write(root.join("100644 fake\tname"), "untracked\n")?;
        fs::remove_file(root.join("old"))?;
        let nested = root.join("nested-repo");
        fs::create_dir(&nested)?;
        git(&nested, &["init", "--quiet"])?;
        fs::write(nested.join("inner.txt"), "inner\n")?;

        let raw_stage = git(&root, &["ls-files", "--stage", "-z"])?;
        let (expected_index, expected_submodules) = parse_staged(&raw_stage)?;
        let mut expected_files = Vec::new();
        list(&root, Path::new(""), &mut expected_files)?;
        expected_files.sort_unstable();
        expected_files.dedup();

        let (index, submodules, files) = list_with_stage(&root)?;
        assert_eq!(index, expected_index);
        assert_eq!(submodules, expected_submodules);
        assert_eq!(files, expected_files);
        Ok(())
    }

    #[test]
    fn fast_head_and_branch_matches_git_including_detached_and_packed() -> Result<()> {
        let fixture = fixture()?;
        let root = fixture.path().canonicalize()?;
        let expected_head = String::from_utf8(git(&root, &["rev-parse", "--verify", "HEAD"])?)?
            .trim()
            .to_owned();
        let expected_branch =
            String::from_utf8(git(&root, &["rev-parse", "--symbolic-full-name", "HEAD"])?)?
                .trim()
                .to_owned();
        assert_eq!(
            head_and_branch_fast(&root),
            Some((expected_head.clone(), expected_branch))
        );

        // Detached HEAD
        git(&root, &["checkout", "--quiet", "--detach", "HEAD"])?;
        assert_eq!(
            head_and_branch_fast(&root),
            Some((expected_head.clone(), "HEAD".to_owned()))
        );

        // Branch switch + pack-refs fallback
        git(&root, &["checkout", "--quiet", "-b", "feature"])?;
        assert_eq!(
            head_and_branch_fast(&root),
            Some((expected_head.clone(), "refs/heads/feature".to_owned()))
        );
        git(&root, &["pack-refs", "--all"])?;
        assert_eq!(head_and_branch_fast(&root), None);
        let manifest = inspect(&root)?;
        assert_eq!(manifest.head, expected_head);
        verify(&root, &manifest)?;
        Ok(())
    }

    #[test]
    fn refresh_probe_and_delta_materialize_round_trip() -> Result<()> {
        let fixture = fixture()?;
        let root = fixture.path().canonicalize()?;
        let out = tempfile::tempdir()?;
        let base = out.path().join("base");
        let prev_manifest = capture(&root, &base)?;
        let prev_branch = branch_fast(&root).expect("branch");
        let read_branch = |p: &Path| -> Result<String> {
            Ok(
                String::from_utf8(git(p, &["rev-parse", "--symbolic-full-name", "HEAD"])?)?
                    .trim()
                    .to_owned(),
            )
        };

        // Unchanged checkout short-circuits with None.
        assert!(probe_refresh(&root, &prev_manifest, &prev_branch, read_branch)?.is_none());

        // Edit one file, add one file, change permissions on one file, leave `old` untouched.
        fs::write(root.join("picker button"), "updated\n")?;
        fs::write(root.join("added.txt"), "new\n")?;
        fs::set_permissions(
            root.join("staged deletion"),
            fs::Permissions::from_mode(0o755),
        )?;
        let prepared = probe_refresh(&root, &prev_manifest, &prev_branch, read_branch)?
            .expect("expected changes");
        assert_eq!(
            prepared.changed_files,
            vec!["added.txt", "picker button", "staged deletion"]
        );

        let next_base = out.path().join("next");
        let (next_manifest, observed) =
            materialize_refresh_unverified(&root, &base, &prev_manifest, prepared, &next_base)?;
        verify_observed(&root, &next_manifest, Some(&observed))?;

        // Unchanged file is hardlinked to previous immutable baseline snapshot.
        assert_eq!(
            fs::metadata(base.join("old"))?.ino(),
            fs::metadata(next_base.join("old"))?.ino()
        );
        // Modified and newly added files have updated contents and independent inodes.
        assert_ne!(
            fs::metadata(base.join("picker button"))?.ino(),
            fs::metadata(next_base.join("picker button"))?.ino()
        );
        assert_eq!(
            fs::read_to_string(next_base.join("picker button"))?,
            "updated\n"
        );
        assert_eq!(fs::read_to_string(next_base.join("added.txt"))?, "new\n");
        assert_eq!(
            fs::metadata(next_base.join("staged deletion"))?
                .permissions()
                .mode()
                & 0o777,
            0o755
        );

        // Concurrent save after capture is still rejected by verify_observed.
        fs::write(root.join("old"), "concurrent edit\n")?;
        let err = verify_observed(&root, &next_manifest, Some(&observed)).unwrap_err();
        assert!(err.to_string().contains("Retry."), "{err}");
        Ok(())
    }
}
