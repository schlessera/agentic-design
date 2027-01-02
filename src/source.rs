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

/// Pure-Rust FIPS 180-4 SHA-1 used for Git blob hashes (`try_fast_diff`) and
/// `.git/index` trailer checksum verification (`submodules_fast`).
struct Sha1 {
    state: [u32; 5],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha1 {
    fn new() -> Self {
        Self {
            state: [
                0x6745_2301,
                0xEFCD_AB89,
                0x98BA_DCFE,
                0x1032_5476,
                0xC3D2_E1F0,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(state: &mut [u32; 5], block: &[u8; 64]) {
        let mut w = [0u32; 80];
        let mut j = 0;
        let mut i = 0;
        while i < 16 {
            w[i] = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
            i += 1;
            j += 4;
        }
        while i < 80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
            i += 1;
        }
        let [mut a, mut b, mut c, mut d, mut e] = *state;
        let mut r = 0;
        while r < 20 {
            let temp = a
                .rotate_left(5)
                .wrapping_add((b & c) | ((!b) & d))
                .wrapping_add(e)
                .wrapping_add(0x5A82_7999u32)
                .wrapping_add(w[r]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
            r += 1;
        }
        while r < 40 {
            let temp = a
                .rotate_left(5)
                .wrapping_add(b ^ c ^ d)
                .wrapping_add(e)
                .wrapping_add(0x6ED9_EBA1u32)
                .wrapping_add(w[r]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
            r += 1;
        }
        while r < 60 {
            let temp = a
                .rotate_left(5)
                .wrapping_add((b & c) | (b & d) | (c & d))
                .wrapping_add(e)
                .wrapping_add(0x8F1B_BCDCu32)
                .wrapping_add(w[r]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
            r += 1;
        }
        while r < 80 {
            let temp = a
                .rotate_left(5)
                .wrapping_add(b ^ c ^ d)
                .wrapping_add(e)
                .wrapping_add(0xCA62_C1D6u32)
                .wrapping_add(w[r]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
            r += 1;
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len += data.len() as u64;
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let block: &[u8; 64] = data[..64].try_into().unwrap();
            Self::compress(&mut self.state, block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize(mut self) -> [u8; 20] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);
        let mut out = [0u8; 20];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }
}

fn git_blob_abbrev7(data: &[u8]) -> String {
    let mut sha = Sha1::new();
    let header = format!("blob {}\0", data.len());
    sha.update(header.as_bytes());
    sha.update(data);
    let digest = sha.finalize();
    hex_digest(&digest[..4])[..7].to_owned()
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

    pub(crate) fn is_cache_safe_at(&self, now_secs: i64) -> bool {
        self.ctime < now_secs.saturating_sub(2)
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

pub(crate) fn unix_now_secs() -> Option<i64> {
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
    let chunk = (items.len() / (workers * 4)).clamp(1, 16);
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
    let run_worker = || {
        loop {
            if failed.load(Ordering::Relaxed) {
                break;
            }
            let start = next.fetch_add(chunk, Ordering::Relaxed);
            if start >= items.len() {
                break;
            }
            let end = (start + chunk).min(items.len());
            for item in &items[start..end] {
                if failed.load(Ordering::Relaxed) {
                    return;
                }
                if let Err(err) = f(item) {
                    failed.store(true, Ordering::Relaxed);
                    let mut slot = first_err.lock().unwrap();
                    if slot.is_none() {
                        *slot = Some(err);
                    }
                    return;
                }
            }
        }
    };
    std::thread::scope(|s| {
        for _ in 1..workers {
            let run_worker = &run_worker;
            s.spawn(run_worker);
        }
        run_worker();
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
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            if let Some(val) = f(item)? {
                out.push(val);
            }
        }
        return Ok(out);
    }
    let chunk = (items.len() / (workers * 4)).clamp(1, 16);
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
    let results: Mutex<Vec<R>> = Mutex::new(Vec::with_capacity(items.len()));
    let run_worker = || {
        let mut local = Vec::new();
        loop {
            if failed.load(Ordering::Relaxed) {
                break;
            }
            let start = next.fetch_add(chunk, Ordering::Relaxed);
            if start >= items.len() {
                break;
            }
            let end = (start + chunk).min(items.len());
            for item in &items[start..end] {
                if failed.load(Ordering::Relaxed) {
                    return;
                }
                match f(item) {
                    Ok(Some(val)) => local.push(val),
                    Ok(None) => {}
                    Err(err) => {
                        failed.store(true, Ordering::Relaxed);
                        let mut slot = first_err.lock().unwrap();
                        if slot.is_none() {
                            *slot = Some(err);
                        }
                        return;
                    }
                }
            }
        }
        if !local.is_empty() {
            results.lock().unwrap().extend(local);
        }
    };
    std::thread::scope(|s| {
        for _ in 1..workers {
            let run_worker = &run_worker;
            s.spawn(run_worker);
        }
        run_worker();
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
    !lower.contains("worktree")
        && !lower.contains("include")
        && !lower.contains("fsmonitor")
        && !lower.contains("objectformat")
        && !lower.contains("sparsecheckout")
}

fn read_packed_ref_oid(git_dir: &Path, refname: &str) -> Option<String> {
    let raw = fs::read_to_string(git_dir.join("packed-refs")).ok()?;
    for line in raw.lines() {
        if line.is_empty() || line.starts_with('#') || line.starts_with('^') {
            continue;
        }
        let Some((oid, name)) = line.split_once(' ') else {
            continue;
        };
        if name == refname && is_oid_hex(oid) {
            return Some(oid.to_owned());
        }
    }
    None
}

fn head_oid_fast_with_packed(root: &Path) -> Option<String> {
    if let Some((head, _)) = head_and_branch_fast(root) {
        return Some(head);
    }
    let git_dir = git_dir_fast(root)?;
    let head = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let refname = head.trim().strip_prefix("ref:")?.trim();
    if !refname.starts_with("refs/")
        || !Path::new(refname)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let loose_path = git_dir.join(refname);
    match fs::symlink_metadata(&loose_path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => read_packed_ref_oid(&git_dir, refname),
        _ => None,
    }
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
    // Split indexes always carry a `link` extension, which `parse_index_stage_fast`
    // rejects cleanly without an extra `read_dir(".git")` scan on every call.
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

struct ParsedIndex {
    index_digest: String,
    submodules: BTreeSet<PathBuf>,
    tracked_paths: Vec<PathBuf>,
    has_conflicts: bool,
}

/// Pure-Rust `.git/index` v2/v3 parser that computes the exact SHA-256 digest
/// of `git ls-files --stage -z`, extracts gitlink submodules, and collects
/// deduplicated tracked paths in index order. Returns `None` on v4, split,
/// sparse, extended-flag (intent-to-add / skip-worktree), fsmonitor, SHA-256,
/// or malformed indices so callers fall back seamlessly to `git`.
fn parse_index_stage_fast(raw: &[u8]) -> Option<ParsedIndex> {
    if raw.len() < 32 || &raw[0..4] != b"DIRC" {
        return None;
    }
    let version = u32::from_be_bytes(raw[4..8].try_into().ok()?);
    if version != 2 && version != 3 {
        return None;
    }
    let num_entries = u32::from_be_bytes(raw[8..12].try_into().ok()?) as usize;
    let body_end = raw.len() - 20;
    let mut sha1 = Sha1::new();
    sha1.update(&raw[..body_end]);
    if sha1.finalize() != raw[body_end..] {
        return None;
    }

    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut stage_sha = Sha256::new();
    let mut subs = BTreeSet::new();
    let mut tracked_paths: Vec<PathBuf> = Vec::with_capacity(num_entries);
    let mut has_conflicts = false;
    let mut pos = 12usize;

    for _ in 0..num_entries {
        if pos + 62 > body_end {
            return None;
        }
        let mode = u32::from_be_bytes(raw[pos + 24..pos + 28].try_into().ok()?);
        let mode_bytes: &[u8] = match mode {
            0o100644 => b"100644 ",
            0o100755 => b"100755 ",
            0o120000 => b"120000 ",
            0o160000 => b"160000 ",
            _ => return None,
        };
        let flags = u16::from_be_bytes(raw[pos + 60..pos + 62].try_into().ok()?);
        // Extended v3 flags (intent-to-add / skip-worktree) have special ls-files behavior.
        if (flags & 0x4000) != 0 {
            return None;
        }
        let stage = ((flags >> 12) & 0x3) as u8;
        if stage != 0 {
            has_conflicts = true;
        }
        let name_len_hint = (flags & 0x0FFF) as usize;
        let name_start = pos + 62;
        let name_len = if name_len_hint < 0x0FFF {
            if name_start + name_len_hint >= body_end || raw[name_start + name_len_hint] != 0 {
                return None;
            }
            name_len_hint
        } else {
            raw[name_start..body_end].iter().position(|&b| b == 0)?
        };
        let path_bytes = &raw[name_start..name_start + name_len];
        let path_str = std::str::from_utf8(path_bytes).ok()?;

        let oid = &raw[pos + 40..pos + 60];
        let mut oid_tail = [0u8; 43];
        for (i, &b) in oid.iter().enumerate() {
            oid_tail[i * 2] = HEX[(b >> 4) as usize];
            oid_tail[i * 2 + 1] = HEX[(b & 0x0f) as usize];
        }
        oid_tail[40] = b' ';
        oid_tail[41] = b'0' + stage;
        oid_tail[42] = b'\t';

        stage_sha.update(mode_bytes);
        stage_sha.update(oid_tail);
        stage_sha.update(path_bytes);
        stage_sha.update([0u8]);

        if mode == 0o160000 {
            subs.insert(PathBuf::from(path_str));
        }
        if tracked_paths
            .last()
            .is_none_or(|p| p.as_os_str() != path_str)
        {
            tracked_paths.push(PathBuf::from(path_str));
        }

        let entry_unpadded = 62 + name_len;
        let pad = 8 - (entry_unpadded % 8);
        let next_pos = pos.checked_add(entry_unpadded)?.checked_add(pad)?;
        if next_pos > body_end || !raw[name_start + name_len..next_pos].iter().all(|&b| b == 0) {
            return None;
        }
        pos = next_pos;
    }

    while pos < body_end {
        if pos + 8 > body_end {
            return None;
        }
        let sig = &raw[pos..pos + 4];
        if sig == b"link" || sig == b"sdir" || sig == b"FSMN" {
            return None;
        }
        let ext_len = u32::from_be_bytes(raw[pos + 4..pos + 8].try_into().ok()?) as usize;
        pos = pos.checked_add(8)?.checked_add(ext_len)?;
        if pos > body_end {
            return None;
        }
    }

    Some(ParsedIndex {
        index_digest: hex_digest(&stage_sha.finalize()),
        submodules: subs,
        tracked_paths,
        has_conflicts,
    })
}

fn parse_root_index_fast(root: &Path) -> Option<ParsedIndex> {
    if !is_standard_checkout_root(root) {
        return None;
    }
    let raw = read_raw_index_fast(root)?;
    parse_index_stage_fast(&raw)
}

pub fn index_digest_and_submodules(root: &Path) -> Result<(String, BTreeSet<PathBuf>)> {
    if let Some(parsed) = parse_root_index_fast(root) {
        return Ok((parsed.index_digest, parsed.submodules));
    }
    let staged = git(root, &["ls-files", "--stage", "-z"])?;
    parse_staged(&staged)
}

fn stamp(root: &Path) -> Result<(String, String, BTreeSet<PathBuf>)> {
    let fast_head = head_oid_fast_with_packed(root);
    let fast_stage = parse_root_index_fast(root).map(|p| (p.index_digest, p.submodules));
    match (fast_head, fast_stage) {
        (Some(head), Some((index, submodules))) => Ok((head, index, submodules)),
        (Some(head), None) => {
            let staged = git(root, &["ls-files", "--stage", "-z"])?;
            let (index, submodules) = parse_staged(&staged)?;
            Ok((head, index, submodules))
        }
        (None, Some((index, submodules))) => {
            let head = String::from_utf8(git(root, &["rev-parse", "--verify", "HEAD"])?)?;
            Ok((head.trim().into(), index, submodules))
        }
        (None, None) => {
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
    }
}

#[cfg(test)]
fn submodules_fast(root: &Path) -> Option<BTreeSet<PathBuf>> {
    parse_root_index_fast(root).map(|p| p.submodules)
}

pub fn submodules(root: &Path) -> Result<BTreeSet<PathBuf>> {
    Ok(index_digest_and_submodules(root)?.1)
}

type GlobalFileCheckKey = (PathBuf, u8, FileMetaKey);

static GLOBAL_FILE_CHECK_CACHE: LazyLock<RwLock<HashMap<GlobalFileCheckKey, bool>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

fn cached_global_check(path: &Path, kind: u8, check: impl FnOnce() -> bool) -> bool {
    let meta = match fs::metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return true,
        Ok(meta) if meta.is_file() => meta,
        _ => return false,
    };
    let key = FileMetaKey::from_meta(&meta);
    let safe = is_cache_safe(&meta);
    if safe
        && let Ok(cache) = GLOBAL_FILE_CHECK_CACHE.read()
        && let Some(&res) = cache.get(&(path.to_path_buf(), kind, key))
    {
        return res;
    }
    let res = check();
    if safe
        && fs::metadata(path).is_ok_and(|post| FileMetaKey::from_meta(&post) == key)
        && let Ok(mut cache) = GLOBAL_FILE_CHECK_CACHE.write()
    {
        if cache.len() >= 32 {
            cache.clear();
        }
        cache.insert((path.to_path_buf(), kind, key), res);
    }
    res
}

fn config_file_is_clean(path: &Path) -> bool {
    cached_global_check(path, 0, || {
        let Ok(text) = fs::read_to_string(path) else {
            return false;
        };
        let lower = text.to_ascii_lowercase();
        !lower.contains("excludesfile")
            && !lower.contains("include")
            && !lower.contains("ignorecase")
            && !lower.contains("fsmonitor")
    })
}

fn ignore_file_is_empty(path: &Path) -> bool {
    cached_global_check(path, 1, || {
        let Ok(raw) = fs::read(path) else {
            return false;
        };
        if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
            return false;
        }
        let Ok(text) = std::str::from_utf8(&raw) else {
            return false;
        };
        for line in text.split('\n') {
            let line = line.strip_suffix('\r').unwrap_or(line);
            if line.bytes().all(|b| b == b' ') || line.starts_with('#') {
                continue;
            }
            return false;
        }
        true
    })
}

pub(crate) fn has_no_global_excludes() -> bool {
    if std::env::var_os("GIT_CONFIG_GLOBAL").is_some()
        || std::env::var_os("GIT_CONFIG_SYSTEM").is_some()
        || std::env::var_os("GIT_CONFIG_PARAMETERS").is_some()
        || std::env::var_os("GIT_CONFIG_COUNT").is_some()
    {
        return false;
    }
    if std::env::var_os("GIT_CONFIG_NOSYSTEM").is_none()
        && !config_file_is_clean(Path::new("/etc/gitconfig"))
    {
        return false;
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if let Some(ref home) = home
        && !config_file_is_clean(&home.join(".gitconfig"))
    {
        return false;
    }
    let xdg_git = match std::env::var_os("XDG_CONFIG_HOME") {
        Some(v) if !v.is_empty() => Some(PathBuf::from(v).join("git")),
        _ => home.as_ref().map(|h| h.join(".config").join("git")),
    };
    if let Some(xdg_git) = xdg_git {
        if !config_file_is_clean(&xdg_git.join("config")) {
            return false;
        }
        if !ignore_file_is_empty(&xdg_git.join("ignore")) {
            return false;
        }
    }
    true
}

#[derive(Default)]
struct SimpleIgnoreRules {
    exact_any: HashSet<String>,
    exact_dir: HashSet<String>,
    globs: Vec<(String, bool)>,
    anchored_any: HashSet<PathBuf>,
    anchored_dir: HashSet<PathBuf>,
}

fn simple_star_match(pattern: &[u8], text: &[u8]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    while ti < text.len() {
        if pi < pattern.len() && pattern[pi] == b'*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if pi < pattern.len() && pattern[pi] == text[ti] {
            pi += 1;
            ti += 1;
        } else if let Some(sp) = star_pi {
            star_ti += 1;
            ti = star_ti;
            pi = sp + 1;
        } else {
            return false;
        }
    }
    while pi < pattern.len() && pattern[pi] == b'*' {
        pi += 1;
    }
    pi == pattern.len()
}

impl SimpleIgnoreRules {
    fn is_empty(&self) -> bool {
        self.exact_any.is_empty()
            && self.exact_dir.is_empty()
            && self.globs.is_empty()
            && self.anchored_any.is_empty()
            && self.anchored_dir.is_empty()
    }

    fn is_ignored(&self, name: &str, rel: &Path, is_dir: bool) -> bool {
        if self.is_empty() {
            return false;
        }
        if self.exact_any.contains(name) || (is_dir && self.exact_dir.contains(name)) {
            return true;
        }
        if self.anchored_any.contains(rel) || (is_dir && self.anchored_dir.contains(rel)) {
            return true;
        }
        for (pat, dir_only) in &self.globs {
            if (!*dir_only || is_dir) && simple_star_match(pat.as_bytes(), name.as_bytes()) {
                return true;
            }
        }
        false
    }
}

fn parse_simple_gitignore_bytes(raw: &[u8]) -> Option<SimpleIgnoreRules> {
    let mut rules = SimpleIgnoreRules::default();
    if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return None;
    }
    let text = std::str::from_utf8(raw).ok()?;
    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.bytes().all(|b| b == b' ') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('!')
            || line.contains('\\')
            || line.contains('?')
            || line.contains('[')
            || line.contains(']')
            || line.contains("**")
        {
            return None;
        }
        let line = line.trim_end_matches(' ');
        if line.is_empty() {
            continue;
        }
        let (body, dir_only) = match line.strip_suffix('/') {
            Some(stripped) => (stripped, true),
            None => (line, false),
        };
        if body.is_empty() || body.ends_with('/') {
            return None;
        }
        let (body, had_leading_slash) = match body.strip_prefix('/') {
            Some(stripped) => (stripped, true),
            None => (body, false),
        };
        if body.is_empty() || body.contains("//") {
            return None;
        }
        let anchored = had_leading_slash || body.contains('/');
        if anchored {
            if body.contains('*') {
                return None;
            }
            for seg in body.split('/') {
                if seg.is_empty() || seg == "." || seg == ".." {
                    return None;
                }
            }
            let rel = PathBuf::from(body);
            if dir_only {
                rules.anchored_dir.insert(rel);
            } else {
                rules.anchored_any.insert(rel);
            }
        } else {
            if body == "." || body == ".." {
                return None;
            }
            if body.contains('*') {
                rules.globs.push((body.to_owned(), dir_only));
            } else if dir_only {
                rules.exact_dir.insert(body.to_owned());
            } else {
                rules.exact_any.insert(body.to_owned());
            }
        }
    }
    Some(rules)
}

fn parse_simple_gitignore(root: &Path) -> Option<SimpleIgnoreRules> {
    let path = root.join(".gitignore");
    let raw = match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Some(SimpleIgnoreRules::default()),
        Ok(meta) if meta.is_file() => fs::read(&path).ok()?,
        _ => return None,
    };
    parse_simple_gitignore_bytes(&raw)
}

fn read_opt_file_stat_and_bytes(path: &Path) -> Option<(Option<FileMetaKey>, Option<Vec<u8>>)> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some((None, None)),
        Ok(meta) if meta.is_file() => {
            let key = FileMetaKey::from_meta(&meta);
            let bytes = fs::read(path).ok()?;
            Some((Some(key), Some(bytes)))
        }
        _ => None,
    }
}

fn is_valid_nested_git_dir(dot_git: &Path) -> bool {
    let head_path = dot_git.join("HEAD");
    if !fs::symlink_metadata(&head_path).is_ok_and(|m| m.is_file()) {
        return false;
    }
    let Ok(head_text) = fs::read_to_string(&head_path) else {
        return false;
    };
    let head_trim = head_text.trim();
    if !(head_trim.starts_with("ref:") || is_oid_hex(head_trim)) {
        return false;
    }
    fs::symlink_metadata(dot_git.join("objects")).is_ok_and(|m| m.is_dir())
        && (fs::symlink_metadata(dot_git.join("refs")).is_ok_and(|m| m.is_dir())
            || fs::symlink_metadata(dot_git.join("reftable")).is_ok_and(|m| m.is_dir()))
}

struct WalkedFastTree {
    files: Vec<PathBuf>,
    dir_stats: Option<Vec<(PathBuf, FileMetaKey)>>,
    can_verify_racy_dirs: bool,
}

fn walk_fast_tree(
    root: &Path,
    tracked_paths: &[PathBuf],
    rules: &SimpleIgnoreRules,
    collect_dir_stats: bool,
) -> Option<WalkedFastTree> {
    let mut tracked_set: HashSet<&Path> = HashSet::with_capacity(tracked_paths.len());
    let mut tracked_ancestors: HashSet<&Path> = HashSet::new();
    for p in tracked_paths {
        tracked_set.insert(p.as_path());
        let mut cur = p.parent();
        while let Some(dir) = cur {
            if dir.as_os_str().is_empty() || !tracked_ancestors.insert(dir) {
                break;
            }
            cur = dir.parent();
        }
    }

    let mut files = Vec::with_capacity(tracked_paths.len().max(16));
    let mut pruned_ignored_dirs: Vec<PathBuf> = Vec::new();
    let mut saw_nested_git = false;
    let mut dir_stats = if collect_dir_stats {
        let root_meta = fs::symlink_metadata(root).ok()?;
        if !root_meta.is_dir() {
            return None;
        }
        Some(vec![(PathBuf::new(), FileMetaKey::from_meta(&root_meta))])
    } else {
        None
    };

    #[allow(clippy::too_many_arguments)]
    fn walk(
        root: &Path,
        rel: &Path,
        rules: &SimpleIgnoreRules,
        tracked_set: &HashSet<&Path>,
        tracked_ancestors: &HashSet<&Path>,
        files: &mut Vec<PathBuf>,
        pruned_ignored_dirs: &mut Vec<PathBuf>,
        dir_stats: &mut Option<Vec<(PathBuf, FileMetaKey)>>,
        saw_nested_git: &mut bool,
    ) -> Option<()> {
        let dir = if rel.as_os_str().is_empty() {
            root.to_path_buf()
        } else {
            root.join(rel)
        };
        let mut entries: Vec<(OsString, fs::FileType)> = Vec::new();
        for entry in fs::read_dir(&dir).ok()? {
            let entry = entry.ok()?;
            let ft = entry.file_type().ok()?;
            entries.push((entry.file_name(), ft));
        }
        if !rel.as_os_str().is_empty() {
            for (name, ft) in &entries {
                if name == ".gitignore" {
                    return None;
                }
                if name == ".git" {
                    if ft.is_dir()
                        && is_valid_nested_git_dir(&dir.join(".git"))
                        && !tracked_ancestors.contains(rel)
                        && !tracked_set.contains(rel)
                    {
                        *saw_nested_git = true;
                        return Some(());
                    }
                    return None;
                }
            }
        }
        for (name, ft) in entries {
            if rel.as_os_str().is_empty() && name == ".git" {
                continue;
            }
            let name_str = name.to_str()?;
            let child_rel = if rel.as_os_str().is_empty() {
                PathBuf::from(&name)
            } else {
                rel.join(&name)
            };
            if ft.is_dir() {
                if rules.is_ignored(name_str, &child_rel, true) {
                    pruned_ignored_dirs.push(child_rel);
                    continue;
                }
                if let Some(ds) = dir_stats.as_mut() {
                    let meta = fs::symlink_metadata(root.join(&child_rel)).ok()?;
                    if !meta.is_dir() {
                        return None;
                    }
                    ds.push((child_rel.clone(), FileMetaKey::from_meta(&meta)));
                }
                walk(
                    root,
                    &child_rel,
                    rules,
                    tracked_set,
                    tracked_ancestors,
                    files,
                    pruned_ignored_dirs,
                    dir_stats,
                    saw_nested_git,
                )?;
            } else if ft.is_file() || ft.is_symlink() {
                // If a directory with tracked children was replaced by a file/symlink,
                // let git reproduce the exact behavior or error.
                if tracked_ancestors.contains(child_rel.as_path()) {
                    return None;
                }
                if !rules.is_ignored(name_str, &child_rel, false)
                    || tracked_set.contains(child_rel.as_path())
                {
                    files.push(child_rel);
                }
            } else {
                return None;
            }
        }
        Some(())
    }

    walk(
        root,
        Path::new(""),
        rules,
        &tracked_set,
        &tracked_ancestors,
        &mut files,
        &mut pruned_ignored_dirs,
        &mut dir_stats,
        &mut saw_nested_git,
    )?;

    let mut dir_stats_complete = true;
    let dirs_with_tracked: Vec<PathBuf> = pruned_ignored_dirs
        .into_iter()
        .filter(|d| tracked_ancestors.contains(d.as_path()))
        .collect();
    if !dirs_with_tracked.is_empty() {
        for tracked in tracked_paths {
            if dirs_with_tracked.iter().any(|d| tracked.starts_with(d)) {
                match fs::symlink_metadata(root.join(tracked)) {
                    Ok(meta) if !meta.is_dir() => files.push(tracked.clone()),
                    Ok(_) => {
                        dir_stats_complete = false;
                    }
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        dir_stats_complete = false;
                    }
                    Err(_) => return None,
                }
            }
        }
    }

    files.sort_unstable();
    files.dedup();
    let final_dir_stats = dir_stats_complete.then_some(dir_stats).flatten();
    let has_unstaged_deletions =
        if final_dir_stats.is_some() && dirs_with_tracked.is_empty() && !saw_nested_git {
            if files.len() < tracked_paths.len() {
                true
            } else {
                let mut file_set: HashSet<&Path> = HashSet::with_capacity(files.len());
                for p in &files {
                    file_set.insert(p.as_path());
                }
                tracked_paths
                    .iter()
                    .any(|p| !file_set.contains(p.as_path()))
            }
        } else {
            true
        };
    let can_verify_racy_dirs = final_dir_stats.is_some()
        && dirs_with_tracked.is_empty()
        && !saw_nested_git
        && !has_unstaged_deletions;
    Some(WalkedFastTree {
        files,
        dir_stats: final_dir_stats,
        can_verify_racy_dirs,
    })
}

/// Fast zero-sort verification walk against a known `expected_files` manifest.
/// Verifies every directory is a real directory (recording `dir_stats`),
/// rejects any newly added/removed files, nested `.gitignore`/`.git`, or type
/// changes without allocating/sorting a full `Vec<PathBuf>` of all file paths.
fn verify_fast_tree_against_manifest(
    root: &Path,
    expected_files: &BTreeMap<PathBuf, String>,
    tracked_paths: &[PathBuf],
    rules: &SimpleIgnoreRules,
) -> Option<(Vec<(PathBuf, FileMetaKey)>, bool)> {
    let root_meta = fs::symlink_metadata(root).ok()?;
    if !root_meta.is_dir() {
        return None;
    }
    let mut dir_stats = vec![(PathBuf::new(), FileMetaKey::from_meta(&root_meta))];
    let mut seen_files = 0usize;
    let mut saw_nested_git = false;
    let has_rules = !rules.is_empty();

    #[allow(clippy::too_many_arguments)]
    fn walk(
        root: &Path,
        rel: &mut PathBuf,
        expected_files: &BTreeMap<PathBuf, String>,
        tracked_paths: &[PathBuf],
        rules: &SimpleIgnoreRules,
        has_rules: bool,
        dir_stats: &mut Vec<(PathBuf, FileMetaKey)>,
        seen_files: &mut usize,
        saw_nested_git: &mut bool,
    ) -> Option<()> {
        let dir = if rel.as_os_str().is_empty() {
            root.to_path_buf()
        } else {
            root.join(&*rel)
        };
        let is_root = rel.as_os_str().is_empty();
        let mut entries: Vec<(OsString, fs::FileType)> = Vec::new();
        for entry in fs::read_dir(&dir).ok()? {
            let entry = entry.ok()?;
            let ft = entry.file_type().ok()?;
            entries.push((entry.file_name(), ft));
        }
        if !is_root {
            for (name, ft) in &entries {
                if name == ".gitignore" {
                    return None;
                }
                if name == ".git" {
                    if ft.is_dir() && is_valid_nested_git_dir(&dir.join(".git")) {
                        // Make sure no expected or tracked file lives beneath this nested repo.
                        let prefix = rel.as_path();
                        if expected_files.keys().any(|p| p.starts_with(prefix))
                            || tracked_paths.iter().any(|p| p.starts_with(prefix))
                        {
                            return None;
                        }
                        *saw_nested_git = true;
                        return Some(());
                    }
                    return None;
                }
            }
        }
        for (name, ft) in entries {
            if is_root && name == ".git" {
                continue;
            }
            let name_str = name.to_str()?;
            rel.push(&name);
            if ft.is_dir() {
                if has_rules && rules.is_ignored(name_str, rel.as_path(), true) {
                    if tracked_paths.iter().any(|p| p.starts_with(rel.as_path()))
                        || expected_files.keys().any(|p| p.starts_with(rel.as_path()))
                    {
                        rel.pop();
                        return None;
                    }
                    rel.pop();
                    continue;
                }
                let meta = fs::symlink_metadata(root.join(&*rel)).ok()?;
                if !meta.is_dir() {
                    rel.pop();
                    return None;
                }
                dir_stats.push((rel.clone(), FileMetaKey::from_meta(&meta)));
                let ok = walk(
                    root,
                    rel,
                    expected_files,
                    tracked_paths,
                    rules,
                    has_rules,
                    dir_stats,
                    seen_files,
                    saw_nested_git,
                );
                rel.pop();
                ok?;
            } else if ft.is_file() || ft.is_symlink() {
                if expected_files.contains_key(rel.as_path()) {
                    *seen_files += 1;
                } else if !has_rules || !rules.is_ignored(name_str, rel.as_path(), false) {
                    rel.pop();
                    return None;
                }
                rel.pop();
            } else {
                rel.pop();
                return None;
            }
        }
        Some(())
    }

    let mut rel_buf = PathBuf::new();
    walk(
        root,
        &mut rel_buf,
        expected_files,
        tracked_paths,
        rules,
        has_rules,
        &mut dir_stats,
        &mut seen_files,
        &mut saw_nested_git,
    )?;
    if seen_files != expected_files.len() {
        return None;
    }
    let has_unstaged_deletions = if !saw_nested_git {
        if expected_files.len() < tracked_paths.len() {
            true
        } else {
            tracked_paths
                .iter()
                .any(|p| !expected_files.contains_key(p))
        }
    } else {
        true
    };
    Some((dir_stats, !saw_nested_git && !has_unstaged_deletions))
}

/// Verify that directories inside the 2-second racy-clean window still contain
/// the exact expected non-ignored direct child entries (no additions, deletions,
/// renames, or newly dropped `.gitignore`/`.git` entries).
pub(crate) fn verify_racy_dirs_unchanged(
    root: &Path,
    racy_dirs: &[&Path],
    expected_dirs: &HashSet<&Path>,
    expected_files: &HashSet<&Path>,
    dir_child_counts: &HashMap<&Path, usize>,
) -> bool {
    let Some(rules) = parse_simple_gitignore(root) else {
        return false;
    };
    for &dir_rel in racy_dirs {
        let dir = if dir_rel.as_os_str().is_empty() {
            root.to_path_buf()
        } else {
            root.join(dir_rel)
        };
        let Ok(entries) = fs::read_dir(&dir) else {
            return false;
        };
        let mut seen = 0usize;
        for entry in entries {
            let Ok(entry) = entry else {
                return false;
            };
            let name = entry.file_name();
            if dir_rel.as_os_str().is_empty() && name == ".git" {
                continue;
            }
            if !dir_rel.as_os_str().is_empty() && (name == ".gitignore" || name == ".git") {
                return false;
            }
            let Ok(ft) = entry.file_type() else {
                return false;
            };
            let Some(name_str) = name.to_str() else {
                return false;
            };
            let child_rel = if dir_rel.as_os_str().is_empty() {
                PathBuf::from(&name)
            } else {
                dir_rel.join(&name)
            };
            if ft.is_dir() {
                if rules.is_ignored(name_str, &child_rel, true) {
                    continue;
                }
                if !expected_dirs.contains(child_rel.as_path()) {
                    return false;
                }
                seen += 1;
            } else if ft.is_file() || ft.is_symlink() {
                if expected_files.contains(child_rel.as_path()) {
                    seen += 1;
                } else if !rules.is_ignored(name_str, &child_rel, false) {
                    return false;
                }
            } else {
                return false;
            }
        }
        let expected_count = dir_child_counts.get(dir_rel).copied().unwrap_or(0);
        if seen != expected_count {
            return false;
        }
    }
    true
}

type AuxStats = (
    Option<FileMetaKey>,
    Option<FileMetaKey>,
    Option<FileMetaKey>,
);
type AuxBytes = (Option<Vec<u8>>, Option<Vec<u8>>, Option<Vec<u8>>);

struct FastListed {
    index_digest: String,
    submodules: BTreeSet<PathBuf>,
    files: Vec<PathBuf>,
    dir_stats: Option<Vec<(PathBuf, FileMetaKey)>>,
    raw_index_bytes: Vec<u8>,
    tracked_paths: Vec<PathBuf>,
    rules: SimpleIgnoreRules,
    can_verify_racy_dirs: bool,
    aux_stats: AuxStats,
    aux_bytes: AuxBytes,
}

fn list_with_stage_fast(root: &Path, collect_dir_stats: bool) -> Option<FastListed> {
    let git_dir = git_dir_fast(root)?;
    if root.canonicalize().ok().as_deref() != Some(root) || !has_no_global_excludes() {
        return None;
    }
    let (config_stat, config_bytes) = read_opt_file_stat_and_bytes(&git_dir.join("config"))?;
    let cfg_raw = config_bytes.as_deref()?;
    let cfg_text = std::str::from_utf8(cfg_raw).ok()?;
    let cfg_lower = cfg_text.to_ascii_lowercase();
    if cfg_lower.contains("worktree")
        || cfg_lower.contains("include")
        || cfg_lower.contains("fsmonitor")
        || cfg_lower.contains("objectformat")
        || cfg_lower.contains("sparsecheckout")
        || cfg_lower.contains("excludesfile")
        || cfg_lower.contains("ignorecase")
    {
        return None;
    }
    let (exclude_stat, exclude_bytes) =
        read_opt_file_stat_and_bytes(&git_dir.join("info").join("exclude"))?;
    if let Some(ref excl_raw) = exclude_bytes {
        if excl_raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
            return None;
        }
        let excl_text = std::str::from_utf8(excl_raw).ok()?;
        for line in excl_text.split('\n') {
            let line = line.strip_suffix('\r').unwrap_or(line);
            if line.bytes().all(|b| b == b' ') || line.starts_with('#') {
                continue;
            }
            return None;
        }
    }
    let (gitignore_stat, gitignore_bytes) = read_opt_file_stat_and_bytes(&root.join(".gitignore"))?;
    let rules = match gitignore_bytes.as_deref() {
        Some(raw) => parse_simple_gitignore_bytes(raw)?,
        None => SimpleIgnoreRules::default(),
    };
    let raw_index = read_raw_index_fast(root)?;
    let parsed = parse_index_stage_fast(&raw_index)?;
    if !parsed.submodules.is_empty() || parsed.has_conflicts {
        return None;
    }
    let walked = walk_fast_tree(root, &parsed.tracked_paths, &rules, collect_dir_stats)?;
    Some(FastListed {
        index_digest: parsed.index_digest,
        submodules: parsed.submodules,
        files: walked.files,
        dir_stats: walked.dir_stats,
        raw_index_bytes: raw_index,
        tracked_paths: parsed.tracked_paths,
        rules,
        can_verify_racy_dirs: walked.can_verify_racy_dirs,
        aux_stats: (config_stat, exclude_stat, gitignore_stat),
        aux_bytes: (config_bytes, exclude_bytes, gitignore_bytes),
    })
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

type StageListing = (
    String,
    BTreeSet<PathBuf>,
    Vec<PathBuf>,
    Option<FastListedMeta>,
);

struct FastListedMeta {
    dir_stats: Option<Vec<(PathBuf, FileMetaKey)>>,
    raw_index_bytes: Vec<u8>,
    tracked_paths: Vec<PathBuf>,
    rules: SimpleIgnoreRules,
    can_verify_racy_dirs: bool,
    aux_stats: AuxStats,
    aux_bytes: AuxBytes,
}

/// Read both the exact stage index (for `index` digest and `submodules`) and
/// the working-tree + untracked file list. Uses the pure-Rust fast path when
/// safe and falls back to one `git ls-files` invocation otherwise.
fn list_with_stage_impl(root: &Path, collect_dir_stats: bool) -> Result<StageListing> {
    if let Some(fast) = list_with_stage_fast(root, collect_dir_stats) {
        return Ok((
            fast.index_digest,
            fast.submodules,
            fast.files,
            Some(FastListedMeta {
                dir_stats: fast.dir_stats,
                raw_index_bytes: fast.raw_index_bytes,
                tracked_paths: fast.tracked_paths,
                rules: fast.rules,
                can_verify_racy_dirs: fast.can_verify_racy_dirs,
                aux_stats: fast.aux_stats,
                aux_bytes: fast.aux_bytes,
            }),
        ));
    }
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
    Ok((hex_digest(&sha.finalize()), submodules, files, None))
}

#[cfg(test)]
fn list_with_stage(root: &Path) -> Result<(String, BTreeSet<PathBuf>, Vec<PathBuf>)> {
    let (index, submodules, files, _) = list_with_stage_impl(root, false)?;
    Ok((index, submodules, files))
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

pub(crate) fn digest_file_uncached(path: &Path) -> Result<String> {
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
    Ok(hex_digest(&sha.finalize()))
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
    safe_to_cache: bool,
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
    if safe_to_cache && let Ok(post_meta) = src.metadata() {
        cache_digest_if_safe(src_meta, &post_meta, &hex);
    }
    Ok(hex)
}

fn copy_and_hash(
    from: &Path,
    to: &Path,
    src_meta: &fs::Metadata,
    safe_to_cache: bool,
    dst_dev: Option<u64>,
) -> Result<String> {
    let mut src = fs::File::open(from)?;
    #[cfg(target_os = "linux")]
    if src_meta.len() >= 65536 {
        use std::os::fd::AsRawFd;
        let pair = dst_dev
            .or_else(|| {
                to.parent()
                    .and_then(|p| fs::metadata(p).ok())
                    .map(|m| m.dev())
            })
            .map(|d| (src_meta.dev(), d));
        if pair.is_none_or(ficlone_allowed) {
            let dst = fs::File::create_new(to)?;
            if unsafe { libc::ioctl(dst.as_raw_fd(), libc::FICLONE, src.as_raw_fd()) } == 0 {
                if let Some(pair) = pair {
                    record_ficlone(pair, true);
                }
                dst.set_permissions(src_meta.permissions())?;
                if safe_to_cache
                    && let Some(hex) = lookup_cached_digest(src_meta)
                    && let Ok(post) = src.metadata()
                    && DigestKey::from_meta(src_meta) == DigestKey::from_meta(&post)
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
            return stream_copy_and_hash(&mut src, dst, src_meta, safe_to_cache);
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = dst_dev;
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
    let dst = fs::File::create_new(to)?;
    stream_copy_and_hash(&mut src, dst, src_meta, safe_to_cache)
}

#[allow(clippy::too_many_arguments)]
fn copy_entry_opts(
    root: &Path,
    path: &Path,
    to: Option<&Path>,
    fingerprint: bool,
    ok_dirs: Option<&HashSet<PathBuf>>,
    dirs_ready: bool,
    path_checked: bool,
    now_secs: Option<i64>,
    dst_dev: Option<u64>,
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
    let safe_to_cache = now_secs
        .or_else(unix_now_secs)
        .is_some_and(|n| meta_key.is_cache_safe_at(n));
    if let Some(target) = target {
        if !fingerprint {
            independent_copy_with_dev(&source, &target, Some(&meta), dst_dev)?;
            return Ok((String::new(), meta_key));
        }
        let hash = copy_and_hash(&source, &target, &meta, safe_to_cache, dst_dev)?;
        return Ok((format!("{mode:o}:{hash}"), meta_key));
    }
    let hash = if safe_to_cache {
        digest_with_meta(&source, &meta)?
    } else {
        digest_file_uncached(&source)?
    };
    Ok((format!("{mode:o}:{hash}"), meta_key))
}

fn copy_entry(root: &Path, path: &Path, to: Option<&Path>, fingerprint: bool) -> Result<String> {
    Ok(copy_entry_opts(root, path, to, fingerprint, None, false, false, None, None)?.0)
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

fn ok_dirs_from_dir_stats(
    dir_stats: Option<&[(PathBuf, FileMetaKey)]>,
) -> Option<HashSet<PathBuf>> {
    #[cfg(target_os = "linux")]
    {
        dir_stats.map(|ds| ds.iter().map(|(p, _)| p.clone()).collect())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = dir_stats;
        None
    }
}

fn scan_entries_with_dirs(
    root: &Path,
    paths: &[PathBuf],
    dest: Option<&Path>,
    precomputed_ok_dirs: Option<HashSet<PathBuf>>,
) -> Result<ScannedEntries> {
    for path in paths {
        check_path(path).with_context(|| format!("Capturing {}", path.display()))?;
    }
    let ok_dirs = match precomputed_ok_dirs {
        Some(dirs) => dirs,
        None => check_canonical_parents(root, paths.iter().map(PathBuf::as_path)),
    };
    if let Some(dest) = dest {
        precreate_target_dirs(dest, paths.iter().map(PathBuf::as_path))?;
    }
    let now_secs = unix_now_secs();
    #[cfg(target_os = "linux")]
    let dst_dev = dest.and_then(|d| fs::metadata(d).ok()).map(|m| m.dev());
    #[cfg(not(target_os = "linux"))]
    let dst_dev: Option<u64> = None;
    let items = parallel_try_map(paths, |path| {
        let (hash, meta_key) = copy_entry_opts(
            root,
            path,
            dest,
            true,
            Some(&ok_dirs),
            true,
            true,
            now_secs,
            dst_dev,
        )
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

pub(crate) struct InspectedCheckout {
    pub(crate) manifest: Manifest,
    pub(crate) file_stats: Vec<(PathBuf, FileMetaKey)>,
    pub(crate) dir_stats: Option<Vec<(PathBuf, FileMetaKey)>>,
    pub(crate) can_verify_racy_dirs: bool,
    pub(crate) aux_bytes: Option<AuxBytes>,
}

fn scan_with_tree_stats(
    root: &Path,
    dest: Option<&Path>,
    collect_dir_stats: bool,
) -> Result<InspectedCheckout> {
    let raw_index_0 = read_raw_index_fast(root);
    let (head, listed) = if let Some(h) = head_oid_fast_with_packed(root) {
        (Ok(h), list_with_stage_impl(root, collect_dir_stats))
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
            let listed = list_with_stage_impl(root, collect_dir_stats);
            (h.join().unwrap(), listed)
        })
    };
    let head = head?;
    let (index, submodules, paths, fast_meta) = listed?;
    let (dir_stats, can_verify_racy_dirs, aux_bytes, fast_raw_index) = match fast_meta {
        Some(m) => (
            m.dir_stats,
            m.can_verify_racy_dirs,
            Some(m.aux_bytes),
            Some(m.raw_index_bytes),
        ),
        None => (None, false, None, None),
    };
    let raw_index_stable = raw_index_0.filter(|b0| match &fast_raw_index {
        Some(b1) => b1 == b0,
        None => read_raw_index_fast(root).as_ref() == Some(b0),
    });
    let precomputed_ok_dirs = ok_dirs_from_dir_stats(dir_stats.as_deref());
    let before = (head, index, submodules);
    let (files, file_stats) = scan_entries_with_dirs(root, &paths, dest, precomputed_ok_dirs)?;
    let unchanged_fast = raw_index_stable.is_some_and(|b0| {
        head_oid_fast_with_packed(root).is_some_and(|h| h == before.0)
            && read_raw_index_fast(root).as_ref() == Some(&b0)
    });
    if !unchanged_fast {
        ensure!(
            before == stamp(root)?,
            "Git base or index moved during capture. Retry."
        );
    }
    let (head, index, submodules) = before;
    Ok(InspectedCheckout {
        manifest: Manifest {
            head,
            index,
            files,
            submodules,
        },
        file_stats,
        dir_stats,
        can_verify_racy_dirs,
        aux_bytes,
    })
}

pub(crate) fn inspect_with_tree_stats(root: &Path) -> Result<InspectedCheckout> {
    scan_with_tree_stats(root, None, true)
}

pub fn scan(root: &Path, dest: Option<&Path>) -> Result<Manifest> {
    Ok(scan_with_tree_stats(root, dest, false)?.manifest)
}

pub fn inspect(root: &Path) -> Result<Manifest> {
    scan(root, None)
}

fn verify_files(
    root: &Path,
    files: &BTreeMap<PathBuf, String>,
    observed: Option<&HashMap<PathBuf, FileMetaKey>>,
    precomputed_ok_dirs: Option<HashSet<PathBuf>>,
) -> Result<bool> {
    let entries: Vec<(&PathBuf, &String)> = files.iter().collect();
    let ok_dirs = match precomputed_ok_dirs {
        Some(dirs) => dirs,
        None => check_canonical_parents(root, entries.iter().map(|(p, _)| p.as_path())),
    };
    let now_secs = unix_now_secs();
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
        let meta_key = FileMetaKey::from_meta(&meta);
        let safe = now_secs.is_some_and(|n| meta_key.is_cache_safe_at(n));
        if safe
            && let Some(obs) = observed
            && obs.get(*path).copied() == Some(meta_key)
        {
            return Ok(true);
        }
        let actual_hash = if safe {
            digest_with_meta(&source, &meta)?
        } else {
            digest_file_uncached(&source)?
        };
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
    let chunk = (entries.len() / (workers * 4)).clamp(1, 16);
    let next = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let mismatch = AtomicBool::new(false);
    let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
    let run_worker = || {
        loop {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let start = next.fetch_add(chunk, Ordering::Relaxed);
            if start >= entries.len() {
                break;
            }
            let end = (start + chunk).min(entries.len());
            for entry in &entries[start..end] {
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                match check_one(entry) {
                    Ok(true) => {}
                    Ok(false) => {
                        mismatch.store(true, Ordering::Relaxed);
                        stop.store(true, Ordering::Relaxed);
                        return;
                    }
                    Err(err) => {
                        stop.store(true, Ordering::Relaxed);
                        let mut slot = first_err.lock().unwrap();
                        if slot.is_none() {
                            *slot = Some(err);
                        }
                        return;
                    }
                }
            }
        }
    };
    std::thread::scope(|s| {
        for _ in 1..workers {
            let run_worker = &run_worker;
            s.spawn(run_worker);
        }
        run_worker();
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
    let (after_index, after_submodules, after_paths, fast_meta) =
        list_with_stage_impl(root, false)?;
    ensure!(
        after_index == snapshot.index
            && after_submodules == snapshot.submodules
            && after_paths.len() == snapshot.files.len()
            && after_paths.iter().eq(snapshot.files.keys()),
        "Working files, HEAD or staging changed during capture. Retry."
    );
    let ok_dirs = fast_meta
        .as_ref()
        .and_then(|m| ok_dirs_from_dir_stats(m.dir_stats.as_deref()));
    // Phase 2: check HEAD and file contents after Phase 1 (including any fsmonitor hook).
    let files_ok = if let Some(after_head) = head_oid_fast_with_packed(root) {
        ensure!(
            after_head == snapshot.head,
            "Working files, HEAD or staging changed during capture. Retry."
        );
        verify_files(root, &snapshot.files, observed, ok_dirs)?
    } else {
        let req_id = crate::logs::request_id();
        let (after_head, files_ok) = std::thread::scope(|s| {
            let h = s.spawn(move || {
                crate::logs::scoped(req_id, || git(root, &["rev-parse", "--verify", "HEAD"]))
            });
            let files_ok = verify_files(root, &snapshot.files, observed, ok_dirs);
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
    fast: Option<FastListedMeta>,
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
    let (head, branch, listed) = if let Some((head, branch)) = head_and_branch_fast(root)
        && let Some(fast) = list_with_stage_fast(root, true)
    {
        (
            head,
            branch,
            Ok((
                fast.index_digest,
                fast.submodules,
                fast.files,
                Some(FastListedMeta {
                    dir_stats: fast.dir_stats,
                    raw_index_bytes: fast.raw_index_bytes,
                    tracked_paths: fast.tracked_paths,
                    rules: fast.rules,
                    can_verify_racy_dirs: fast.can_verify_racy_dirs,
                    aux_stats: fast.aux_stats,
                    aux_bytes: fast.aux_bytes,
                }),
            )),
        )
    } else if is_standard_checkout_root(root)
        && let Some((head, branch)) = head_and_branch_fast(root)
    {
        (head, branch, list_with_stage_impl(root, true))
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
            let listed = list_with_stage_impl(root, true);
            (h.join().unwrap(), listed)
        });
        let (top, head, branch) = top_head_branch?;
        ensure!(top == root, "Select a Git checkout root");
        (head, branch, listed)
    };
    let (index, submodules, paths, fast) = listed?;
    let raw_index_stable = raw_index_0.filter(|b0| match &fast {
        Some(f) => f.raw_index_bytes == *b0,
        None => read_raw_index_fast(root).as_ref() == Some(b0),
    });
    let ok_dirs = fast
        .as_ref()
        .and_then(|f| ok_dirs_from_dir_stats(f.dir_stats.as_deref()));
    let (files, stats) = scan_entries_with_dirs(root, &paths, None, ok_dirs)?;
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
        fast,
    }))
}

pub(crate) struct RefreshVerifyMeta(FastListedMeta);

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
) -> Result<(
    Manifest,
    HashMap<PathBuf, FileMetaKey>,
    Option<RefreshVerifyMeta>,
)> {
    ensure!(
        !dest.starts_with(root),
        "Place DESIGN_HOME outside the checkout"
    );
    fs::create_dir(dest)?;
    let paths: Vec<&PathBuf> = prepared.manifest.files.keys().collect();
    precreate_target_dirs(dest, paths.iter().map(|p| p.as_path()))?;
    let ok_dirs = prepared
        .fast
        .as_ref()
        .and_then(|f| ok_dirs_from_dir_stats(f.dir_stats.as_deref()))
        .unwrap_or_else(|| check_canonical_parents(root, paths.iter().map(|p| p.as_path())));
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
        let (fresh_stamp, fresh_meta) = copy_entry_opts(
            root,
            path,
            Some(dest),
            true,
            Some(&ok_dirs),
            true,
            true,
            None,
            None,
        )
        .with_context(|| format!("Capturing {}", path.display()))?;
        Ok(Some(((*path).clone(), fresh_stamp, fresh_meta)))
    })?;
    for (path, fresh_stamp, fresh_meta) in updates {
        observed.insert(path.clone(), fresh_meta);
        prepared.manifest.files.insert(path, fresh_stamp);
    }
    Ok((
        prepared.manifest,
        observed,
        prepared.fast.map(RefreshVerifyMeta),
    ))
}

pub(crate) struct FreshnessSeed {
    pub(crate) head: String,
    pub(crate) index: String,
    pub(crate) raw_index_bytes: Vec<u8>,
    pub(crate) dir_stats: Vec<(PathBuf, FileMetaKey)>,
    pub(crate) file_stats: Vec<(PathBuf, FileMetaKey, String)>,
    pub(crate) symlinks: Vec<PathBuf>,
    pub(crate) config_stat: Option<FileMetaKey>,
    pub(crate) exclude_stat: Option<FileMetaKey>,
    pub(crate) gitignore_stat: Option<FileMetaKey>,
    pub(crate) config_bytes: Option<Vec<u8>>,
    pub(crate) exclude_bytes: Option<Vec<u8>>,
    pub(crate) gitignore_bytes: Option<Vec<u8>>,
    pub(crate) can_verify_racy_dirs: bool,
}

pub(crate) struct UnverifiedCapture {
    pub(crate) manifest: Manifest,
    pub(crate) branch: Option<String>,
    file_stats: Vec<(PathBuf, FileMetaKey)>,
    fast: Option<FastListedMeta>,
}

fn build_freshness_seed(
    manifest: &Manifest,
    file_stats: &[(PathBuf, FileMetaKey)],
    fast: &FastListedMeta,
    dir_stats: Vec<(PathBuf, FileMetaKey)>,
    can_verify_racy_dirs: bool,
) -> Option<FreshnessSeed> {
    if manifest.has_submodules() {
        return None;
    }
    let mut symlinks = Vec::new();
    let mut stamped = Vec::with_capacity(file_stats.len());
    for (path, key) in file_stats {
        let stamp = manifest.files.get(path)?.clone();
        if stamp.starts_with("link:") {
            symlinks.push(path.clone());
        }
        stamped.push((path.clone(), *key, stamp));
    }
    Some(FreshnessSeed {
        head: manifest.head.clone(),
        index: manifest.index.clone(),
        raw_index_bytes: fast.raw_index_bytes.clone(),
        dir_stats,
        file_stats: stamped,
        symlinks,
        config_stat: fast.aux_stats.0,
        exclude_stat: fast.aux_stats.1,
        gitignore_stat: fast.aux_stats.2,
        config_bytes: fast.aux_bytes.0.clone(),
        exclude_bytes: fast.aux_bytes.1.clone(),
        gitignore_bytes: fast.aux_bytes.2.clone(),
        can_verify_racy_dirs,
    })
}

fn aux_file_unchanged(
    path: &Path,
    expected_stat: Option<FileMetaKey>,
    expected_bytes: Option<&[u8]>,
    now_secs: Option<i64>,
) -> bool {
    match (fs::symlink_metadata(path), expected_stat) {
        (Err(e), None) if e.kind() == io::ErrorKind::NotFound => true,
        (Ok(meta), Some(exp)) if meta.is_file() => {
            let cur = FileMetaKey::from_meta(&meta);
            if cur != exp {
                return false;
            }
            if now_secs.is_some_and(|n| exp.is_cache_safe_at(n)) {
                return true;
            }
            fs::read(path).ok().as_deref() == expected_bytes
        }
        _ => false,
    }
}

pub(crate) fn capture_unverified(root: &Path, dest: &Path) -> Result<UnverifiedCapture> {
    let (head, branch, listed) = if let Some((head, branch)) = head_and_branch_fast(root)
        && let Some(fast) = list_with_stage_fast(root, true)
    {
        (
            head,
            Some(branch),
            Ok((
                fast.index_digest,
                fast.submodules,
                fast.files,
                Some(FastListedMeta {
                    dir_stats: fast.dir_stats,
                    raw_index_bytes: fast.raw_index_bytes,
                    tracked_paths: fast.tracked_paths,
                    rules: fast.rules,
                    can_verify_racy_dirs: fast.can_verify_racy_dirs,
                    aux_stats: fast.aux_stats,
                    aux_bytes: fast.aux_bytes,
                }),
            )),
        )
    } else if is_standard_checkout_root(root)
        && let Some((head, branch)) = head_and_branch_fast(root)
    {
        (head, Some(branch), list_with_stage_impl(root, true))
    } else {
        let req_id = crate::logs::request_id();
        let (top_head, listed) = std::thread::scope(|s| {
            let h = s.spawn(move || crate::logs::scoped(req_id, || rev_parse_top_and_head(root)));
            let listed = list_with_stage_impl(root, true);
            (h.join().unwrap(), listed)
        });
        let (top, head) = top_head?;
        ensure!(top == root, "Select a Git checkout root");
        (head, branch_fast(root), listed)
    };
    ensure!(
        !dest.starts_with(root),
        "Place DESIGN_HOME outside the checkout"
    );
    let (index, submodules, paths, fast) = listed?;
    fs::create_dir(dest)?;
    let ok_dirs = fast
        .as_ref()
        .and_then(|f| ok_dirs_from_dir_stats(f.dir_stats.as_deref()));
    let (files, file_stats) = scan_entries_with_dirs(root, &paths, Some(dest), ok_dirs)?;
    let manifest = Manifest {
        head,
        index,
        files,
        submodules,
    };
    Ok(UnverifiedCapture {
        manifest,
        branch,
        file_stats,
        fast,
    })
}

type VerifiedFastDirs = (Option<Vec<(PathBuf, FileMetaKey)>>, bool);

fn verify_with_fast_meta(
    root: &Path,
    manifest: &Manifest,
    observed: &HashMap<PathBuf, FileMetaKey>,
    fast: &FastListedMeta,
) -> Result<Option<VerifiedFastDirs>> {
    let git_dir = root.join(".git");
    let now_secs = unix_now_secs();
    let meta_unchanged = read_raw_index_fast(root).as_deref()
        == Some(fast.raw_index_bytes.as_slice())
        && head_oid_fast_with_packed(root).as_deref() == Some(manifest.head.as_str())
        && has_no_global_excludes()
        && aux_file_unchanged(
            &git_dir.join("config"),
            fast.aux_stats.0,
            fast.aux_bytes.0.as_deref(),
            now_secs,
        )
        && aux_file_unchanged(
            &git_dir.join("info").join("exclude"),
            fast.aux_stats.1,
            fast.aux_bytes.1.as_deref(),
            now_secs,
        )
        && aux_file_unchanged(
            &root.join(".gitignore"),
            fast.aux_stats.2,
            fast.aux_bytes.2.as_deref(),
            now_secs,
        );
    if !meta_unchanged {
        return Ok(None);
    }
    let dirs_safe_and_unchanged = fast.dir_stats.as_ref().is_some_and(|ds| {
        now_secs.is_some_and(|n| {
            ds.iter().all(|(rel, key)| {
                key.is_cache_safe_at(n)
                    && fs::symlink_metadata(root.join(rel))
                        .ok()
                        .is_some_and(|m| m.is_dir() && FileMetaKey::from_meta(&m) == *key)
            })
        })
    });
    let known_ok_dirs = ok_dirs_from_dir_stats(fast.dir_stats.as_deref());
    let (tree_ok, verified_dirs, verified_racy_ok, files_ok) = if dirs_safe_and_unchanged {
        let files_ok = verify_files(root, &manifest.files, Some(observed), known_ok_dirs)?;
        (
            true,
            fast.dir_stats.clone(),
            fast.can_verify_racy_dirs,
            files_ok,
        )
    } else {
        // Overlap zero-sort tree verification and parallel file content verification!
        let (walk_res, files_res) = std::thread::scope(|s| {
            let walk_h = s.spawn(|| {
                verify_fast_tree_against_manifest(
                    root,
                    &manifest.files,
                    &fast.tracked_paths,
                    &fast.rules,
                )
            });
            let files_res = verify_files(root, &manifest.files, Some(observed), known_ok_dirs);
            (walk_h.join().unwrap(), files_res)
        });
        let files_ok = files_res?;
        match walk_res {
            Some((ds, racy_ok)) => (true, Some(ds), racy_ok, files_ok),
            None => (false, None, false, files_ok),
        }
    };
    if tree_ok
        && files_ok
        && head_oid_fast_with_packed(root).as_deref() == Some(manifest.head.as_str())
        && read_raw_index_fast(root).as_deref() == Some(fast.raw_index_bytes.as_slice())
    {
        return Ok(Some((verified_dirs, verified_racy_ok)));
    }
    Ok(None)
}

pub(crate) fn verify_captured(
    root: &Path,
    captured: &UnverifiedCapture,
) -> Result<Option<FreshnessSeed>> {
    let observed: HashMap<PathBuf, FileMetaKey> = captured.file_stats.iter().cloned().collect();
    if let Some(ref fast) = captured.fast
        && let Some((verified_dirs, verified_racy_ok)) =
            verify_with_fast_meta(root, &captured.manifest, &observed, fast)?
    {
        let seed = verified_dirs
            .filter(|ds| {
                ds.iter().all(|(rel, key)| {
                    fs::symlink_metadata(root.join(rel))
                        .ok()
                        .is_some_and(|m| m.is_dir() && FileMetaKey::from_meta(&m) == *key)
                })
            })
            .and_then(|ds| {
                build_freshness_seed(
                    &captured.manifest,
                    &captured.file_stats,
                    fast,
                    ds,
                    verified_racy_ok,
                )
            });
        return Ok(seed);
    }
    verify_snapshot(root, &captured.manifest, Some(&observed))?;
    Ok(None)
}

pub fn capture(root: &Path, dest: &Path) -> Result<Manifest> {
    let captured = capture_unverified(root, dest)?;
    verify_captured(root, &captured)?;
    Ok(captured.manifest)
}

pub(crate) fn verify_observed_fast(
    root: &Path,
    snapshot: &Manifest,
    observed: Option<&HashMap<PathBuf, FileMetaKey>>,
    fast: Option<&RefreshVerifyMeta>,
) -> Result<()> {
    if let (Some(obs), Some(meta)) = (observed, fast)
        && verify_with_fast_meta(root, snapshot, obs, &meta.0)?.is_some()
    {
        return Ok(());
    }
    verify_snapshot(root, snapshot, observed)
}

#[cfg(test)]
fn verify_observed(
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

pub(crate) fn independent_copy_with_meta(
    from: &Path,
    to: &Path,
    meta: Option<&fs::Metadata>,
) -> Result<()> {
    independent_copy_with_dev(from, to, meta, None)
}

pub(crate) fn independent_copy(from: &Path, to: &Path) -> Result<()> {
    independent_copy_with_meta(from, to, None)
}

pub fn copy_tree(from: &Path, to: &Path) -> Result<()> {
    project(from, to, None)
}

/// Copy an immutable source tree into an independent writable destination `to`
/// while computing its exact file-stamp tree (`mode:sha256` / `link:target`)
/// and `(dev, ino) -> stamp` map in a single pass. Never hardlinks into `to`,
/// so untrusted verification commands in `to` can never mutate `from`.
pub(crate) type CopiedTreeHash = (BTreeMap<String, String>, HashMap<(u64, u64), String>);

pub(crate) fn copy_tree_and_hash(from: &Path, to: &Path) -> Result<CopiedTreeHash> {
    fn walk(root: &Path, rel: &Path, to: &Path, files: &mut Vec<(String, PathBuf)>) -> Result<()> {
        fs::create_dir(to.join(rel))?;
        let dir = root.join(rel);
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let path = rel.join(&name);
            check_component_name(&name, &path)?;
            let rel_str = path.to_str().context("Non-UTF8 path in patch")?;
            ensure!(
                !rel_str.is_empty()
                    && path
                        .components()
                        .all(|c| matches!(c, Component::Normal(n) if n != ".git")),
                "Unsafe patch path {rel_str}"
            );
            let kind = entry.file_type()?;
            if kind.is_dir() {
                walk(root, &path, to, files)?;
            } else {
                files.push((rel_str.to_owned(), path));
            }
        }
        Ok(())
    }
    let root = from.canonicalize()?;
    let mut files = Vec::new();
    walk(&root, Path::new(""), to, &mut files)?;
    let now_secs = unix_now_secs();
    #[cfg(target_os = "linux")]
    let dst_dev = fs::metadata(to).ok().map(|m| m.dev());
    #[cfg(not(target_os = "linux"))]
    let dst_dev: Option<u64> = None;
    let items = parallel_try_map(&files, |(rel_str, rel_path)| {
        let src = root.join(rel_path);
        let dst = to.join(rel_path);
        let meta = fs::symlink_metadata(&src)?;
        if meta.is_symlink() {
            let link = fs::read_link(&src)?;
            ensure!(
                link.is_relative() && src.canonicalize()?.starts_with(&root),
                "Link escapes the checkout: {}",
                rel_path.display()
            );
            symlink(&link, &dst)?;
            return Ok(Some((
                rel_str.clone(),
                format!("link:{}", link.display()),
                None,
            )));
        }
        ensure!(meta.is_file(), "Expected a regular file: {}", src.display());
        let mode = meta.permissions().mode() & 0o777;
        let meta_key = FileMetaKey::from_meta(&meta);
        let safe_to_cache = now_secs.is_some_and(|n| meta_key.is_cache_safe_at(n));
        let digest = copy_and_hash(&src, &dst, &meta, safe_to_cache, dst_dev)?;
        let stamp = format!("{mode:o}:{digest}");
        Ok(Some((
            rel_str.clone(),
            stamp,
            Some((meta.dev(), meta.ino())),
        )))
    })?;
    let mut tree = BTreeMap::new();
    let mut inodes = HashMap::with_capacity(items.len());
    for (rel_str, stamp, inode) in items {
        if let Some(ino) = inode {
            inodes.insert(ino, stamp.clone());
        }
        tree.insert(rel_str, stamp);
    }
    Ok((tree, inodes))
}

/// Copy a folder that others may still write to. Leave out what they remove.
pub fn copy_live_tree(from: &Path, to: &Path) -> Result<()> {
    copy(from, to, None, true)
}

pub fn project(from: &Path, to: &Path, scope: Option<&crate::scope::Scope>) -> Result<()> {
    copy(from, to, scope, false)
}

/// Materialize `from` into multiple independent writable destinations in one
/// source walk and one flat worker pool, reading each small/medium source file
/// once and writing independent inodes to every destination.
pub(crate) fn project_many(
    from: &Path,
    dests: &[&Path],
    scope: Option<&crate::scope::Scope>,
) -> Result<()> {
    if dests.is_empty() {
        return Ok(());
    }
    if dests.len() == 1 {
        return project(from, dests[0], scope);
    }
    fn walk(
        root: &Path,
        rel: &Path,
        scope: Option<&crate::scope::Scope>,
        dirs: &mut Vec<PathBuf>,
        files: &mut Vec<(PathBuf, bool)>,
    ) -> Result<()> {
        dirs.push(rel.to_path_buf());
        let dir = root.join(rel);
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let path = rel.join(&name);
            if scope.is_some_and(|s| !s.includes(&path)) {
                continue;
            }
            check_component_name(&name, &path)?;
            let kind = entry.file_type()?;
            if kind.is_dir() {
                walk(root, &path, scope, dirs, files)?;
            } else {
                files.push((path, kind.is_file()));
            }
        }
        Ok(())
    }

    let root = from.canonicalize()?;
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    walk(&root, Path::new(""), scope, &mut dirs, &mut files)?;

    if dirs.len() < 8 {
        for to in dests {
            for rel in &dirs {
                fs::create_dir(to.join(rel))?;
            }
        }
    } else {
        let results: Vec<Result<()>> = std::thread::scope(|s| {
            let dirs = &dirs;
            let handles: Vec<_> = dests
                .iter()
                .map(|to| {
                    s.spawn(move || -> Result<()> {
                        for rel in dirs {
                            fs::create_dir(to.join(rel))?;
                        }
                        Ok(())
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        for r in results {
            r?;
        }
    }

    #[cfg(target_os = "linux")]
    let dst_devs: Vec<Option<u64>> = dests
        .iter()
        .map(|to| fs::metadata(to).ok().map(|m| m.dev()))
        .collect();
    #[cfg(target_os = "linux")]
    let src_dev = fs::metadata(&root).ok().map(|m| m.dev());
    #[cfg(target_os = "linux")]
    let try_ficlone = match (src_dev, dst_devs.first().copied().flatten()) {
        (Some(s), Some(d)) => ficlone_allowed((s, d)),
        _ => true,
    };
    #[cfg(not(target_os = "linux"))]
    let (dst_devs, try_ficlone): (Vec<Option<u64>>, bool) = (vec![None; dests.len()], false);

    let write_slice_to_dests = |path: &Path, data: &[u8], perms: &fs::Permissions| -> Result<()> {
        for to in dests {
            let mut dst = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(to.join(path))?;
            if !data.is_empty() {
                dst.write_all(data)?;
            }
            dst.set_permissions(perms.clone())?;
        }
        Ok(())
    };

    parallel_try_each(&files, |(path, is_reg)| {
        if *is_reg && !cfg!(target_os = "macos") {
            let src_path = root.join(path);
            #[cfg(target_os = "linux")]
            let mut src = {
                use std::os::unix::fs::OpenOptionsExt;
                fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&src_path)?
            };
            #[cfg(not(target_os = "linux"))]
            let mut src = fs::File::open(&src_path)?;
            let meta = src.metadata()?;
            ensure!(
                meta.is_file(),
                "Expected a regular file: {}",
                src_path.display()
            );
            let len = meta.len();
            let perms = meta.permissions();
            if len == 0 {
                return write_slice_to_dests(path, &[], &perms);
            }
            if len <= 64 * 1024 {
                let mut overflow: Option<Vec<u8>> = None;
                let written = with_io_buf(|buf| -> Result<bool> {
                    let mut filled = 0usize;
                    while filled < buf.len() {
                        let n = src.read(&mut buf[filled..])?;
                        if n == 0 {
                            write_slice_to_dests(path, &buf[..filled], &perms)?;
                            return Ok(true);
                        }
                        filled += n;
                    }
                    let mut extra = Vec::with_capacity(filled + 8192);
                    extra.extend_from_slice(&buf[..filled]);
                    src.read_to_end(&mut extra)?;
                    overflow = Some(extra);
                    Ok(false)
                })?;
                if written {
                    return Ok(());
                }
                if let Some(data) = overflow {
                    return write_slice_to_dests(path, &data, &perms);
                }
            }
            if !try_ficlone && len <= 1024 * 1024 {
                let mut data = Vec::with_capacity(len as usize);
                src.read_to_end(&mut data)?;
                return write_slice_to_dests(path, &data, &perms);
            }
            drop(src);
            for (idx, to) in dests.iter().enumerate() {
                independent_copy_with_dev(&src_path, &to.join(path), Some(&meta), dst_devs[idx])?;
            }
            return Ok(());
        }
        for to in dests {
            copy_entry_opts(&root, path, Some(to), false, None, true, true, None, None)?;
        }
        Ok(())
    })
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
            copy_entry_opts(
                &root,
                path,
                Some(to),
                false,
                None,
                true,
                true,
                None,
                dst_dev,
            )
            .map(|_| ())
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
    fn walk_unscoped(
        draft: &Path,
        to: &Path,
        rel: &Path,
        out: &mut Vec<(PathBuf, bool, fs::Metadata)>,
    ) -> Result<()> {
        fs::create_dir(to.join(rel))?;
        let dir = draft.join(rel);
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let file = entry.file_name();
            let path = rel.join(&file);
            check_component_name(&file, &path)?;
            let ft = entry.file_type()?;
            if ft.is_dir() {
                walk_unscoped(draft, to, &path, out)?;
                continue;
            }
            let meta = entry.metadata()?;
            out.push((path, false, meta));
        }
        Ok(())
    }
    fn walk(
        draft: &Path,
        parent: &Path,
        to: &Path,
        rel: &Path,
        scope: &crate::scope::Scope,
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
        for file in files {
            let path = rel.join(&file);
            check_component_name(&file, &path)?;
            let retained = !scope.includes(&path);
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
    match scope {
        Some(scope) => walk(draft, parent, dest, Path::new(""), scope, &mut entries)?,
        None => walk_unscoped(draft, dest, Path::new(""), &mut entries)?,
    }
    #[cfg(target_os = "linux")]
    let dst_dev = fs::metadata(dest).ok().map(|m| m.dev());
    #[cfg(not(target_os = "linux"))]
    let dst_dev: Option<u64> = None;
    parallel_try_each(&entries, |(path, retained, meta)| {
        let root = if *retained { parent } else { draft };
        let source = root.join(path);
        let original = parent.join(path);
        let target = dest.join(path);
        if meta.is_file() {
            if (*retained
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
            return independent_copy_with_dev(&source, &target, Some(meta), dst_dev);
        }
        copy_entry_opts(
            root,
            path,
            Some(dest),
            false,
            None,
            true,
            true,
            None,
            dst_dev,
        )?;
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
    struct WalkCtx<'a> {
        base: &'a Path,
        candidate: &'a Path,
        out: &'a mut Vec<PathBuf>,
        compare_bytes: &'a mut Vec<PathBuf>,
    }
    fn walk(
        ctx: &mut WalkCtx<'_>,
        base_dir: &Path,
        cand_dir: &Path,
        base_is_dir: bool,
        cand_is_dir: bool,
        rel: &Path,
    ) -> Result<()> {
        let mut names: HashSet<OsString> = HashSet::new();
        if base_is_dir {
            for entry in fs::read_dir(base_dir)? {
                names.insert(entry?.file_name());
            }
        }
        if cand_is_dir {
            for entry in fs::read_dir(cand_dir)? {
                names.insert(entry?.file_name());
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
                        walk(ctx, &a_path, &b_path, true, true, &path)?;
                    } else if ma.is_dir() {
                        collect_tree_files(ctx.base, &path, ctx.out)?;
                        ctx.out.push(path);
                    } else if mb.is_dir() {
                        ctx.out.push(path.clone());
                        collect_tree_files(ctx.candidate, &path, ctx.out)?;
                    } else if ma.is_symlink() && mb.is_symlink() {
                        if fs::read_link(&a_path)? != fs::read_link(&b_path)? {
                            ctx.out.push(path);
                        }
                    } else if ma.is_file() && mb.is_file() {
                        if ma.dev() == mb.dev() && ma.ino() == mb.ino() {
                            continue;
                        }
                        if ma.len() != mb.len()
                            || (ma.permissions().mode() & 0o100)
                                != (mb.permissions().mode() & 0o100)
                        {
                            ctx.out.push(path);
                        } else {
                            ctx.compare_bytes.push(path);
                        }
                    } else {
                        ctx.out.push(path);
                    }
                }
                (Some(ma), None) => {
                    if ma.is_dir() {
                        collect_tree_files(ctx.base, &path, ctx.out)?;
                    } else {
                        ctx.out.push(path);
                    }
                }
                (None, Some(mb)) => {
                    if mb.is_dir() {
                        collect_tree_files(ctx.candidate, &path, ctx.out)?;
                    } else {
                        ctx.out.push(path);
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
    let base_is_dir = base_dir.symlink_metadata().is_ok_and(|m| m.is_dir());
    let cand_is_dir = cand_dir.symlink_metadata().is_ok_and(|m| m.is_dir());
    let mut ctx = WalkCtx {
        base,
        candidate,
        out,
        compare_bytes: &mut compare_bytes,
    };
    walk(
        &mut ctx,
        &base_dir,
        &cand_dir,
        base_is_dir,
        cand_is_dir,
        rel,
    )?;
    let changed = parallel_try_map(&compare_bytes, |path| {
        Ok((!same_bytes(&base.join(path), &candidate.join(path))?).then(|| path.clone()))
    })?;
    out.extend(changed);
    out.sort_unstable();
    out.dedup();
    Ok(())
}

const FAST_DIFF_MAX_FILES: usize = 16;
const FAST_DIFF_MAX_BYTES: u64 = 256 * 1024;
const FAST_DIFF_CONTEXT: usize = 3;
const MYERS_MAX_D: usize = 512;

fn is_plain_diff_path(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b > 0x20 && b < 0x7f && b != b'"' && b != b'\\')
}

fn is_binary_or_non_utf8(bytes: &[u8]) -> bool {
    bytes.contains(&0) || std::str::from_utf8(bytes).is_err()
}

#[derive(Clone, Copy)]
enum DiffOp {
    Equal(usize, usize),
    Delete(usize),
    Insert(usize),
}

fn myers_diff_ids(a: &[u32], b: &[u32], max_d: usize) -> Option<Vec<DiffOp>> {
    let n = a.len();
    let m = b.len();
    let max_d = max_d.min(n + m);
    let mut trace: Vec<Vec<i32>> = Vec::new();
    let mut found_d: Option<usize> = None;

    for d in 0..=max_d {
        let mut cur = vec![-1i32; d + 1];
        for idx in 0..=d {
            let k = (idx as isize) * 2 - (d as isize);
            let x = if d == 0 {
                0i32
            } else {
                let prev = &trace[d - 1];
                let down_x = if idx < d {
                    let px = prev[idx];
                    if px >= 0 && (px as isize - k) <= m as isize {
                        px
                    } else {
                        -1
                    }
                } else {
                    -1
                };
                let right_x = if idx > 0 {
                    let px = prev[idx - 1];
                    if px >= 0 && (px as usize) < n {
                        px + 1
                    } else {
                        -1
                    }
                } else {
                    -1
                };
                if down_x >= 0 && (right_x < 0 || right_x <= down_x) {
                    down_x
                } else {
                    right_x
                }
            };
            if x < 0 {
                continue;
            }
            let mut xu = x as usize;
            let mut yu = (x as isize - k) as usize;
            while xu < n && yu < m && a[xu] == b[yu] {
                xu += 1;
                yu += 1;
            }
            cur[idx] = xu as i32;
            if xu == n && yu == m {
                found_d = Some(d);
                break;
            }
        }
        trace.push(cur);
        if found_d.is_some() {
            break;
        }
    }

    let mut d = found_d?;
    let mut x = n as isize;
    let mut y = m as isize;
    let mut rev_ops: Vec<DiffOp> = Vec::with_capacity(n.max(m) + d);

    while d > 0 {
        let k = x - y;
        let idx = ((k + d as isize) / 2) as usize;
        let prev = &trace[d - 1];
        let down_x = if idx < d {
            let px = prev[idx];
            if px >= 0 && (px as isize - k) <= m as isize {
                px
            } else {
                -1
            }
        } else {
            -1
        };
        let right_x = if idx > 0 {
            let px = prev[idx - 1];
            if px >= 0 && (px as usize) < n {
                px + 1
            } else {
                -1
            }
        } else {
            -1
        };
        let go_down = down_x >= 0 && (right_x < 0 || right_x <= down_x);
        let (prev_x, prev_y, mid_x, step) = if go_down {
            let px = down_x as isize;
            let py = px - (k + 1);
            (px, py, px, DiffOp::Insert(py as usize))
        } else {
            let px = (right_x - 1) as isize;
            let py = px - (k - 1);
            (px, py, px + 1, DiffOp::Delete(px as usize))
        };
        while x > mid_x {
            x -= 1;
            y -= 1;
            rev_ops.push(DiffOp::Equal(x as usize, y as usize));
        }
        rev_ops.push(step);
        x = prev_x;
        y = prev_y;
        d -= 1;
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        rev_ops.push(DiffOp::Equal(x as usize, y as usize));
    }
    rev_ops.reverse();
    Some(rev_ops)
}

fn normalize_delete_before_insert(ops: &mut [DiffOp]) {
    let mut i = 0;
    while i < ops.len() {
        if matches!(ops[i], DiffOp::Equal(..)) {
            i += 1;
            continue;
        }
        let start = i;
        while i < ops.len() && !matches!(ops[i], DiffOp::Equal(..)) {
            i += 1;
        }
        let block = &mut ops[start..i];
        let mut dels = Vec::with_capacity(block.len());
        let mut ins = Vec::new();
        for &op in block.iter() {
            match op {
                DiffOp::Delete(_) => dels.push(op),
                DiffOp::Insert(_) => ins.push(op),
                DiffOp::Equal(..) => unreachable!(),
            }
        }
        block[..dels.len()].copy_from_slice(&dels);
        block[dels.len()..].copy_from_slice(&ins);
    }
}

fn write_hunk_range(out: &mut Vec<u8>, sign: u8, start: usize, count: usize) {
    out.push(sign);
    if count == 1 {
        let _ = write!(out, "{start}");
    } else {
        let _ = write!(out, "{start},{count}");
    }
}

fn write_diff_line(out: &mut Vec<u8>, tag: u8, line: &[u8]) {
    out.push(tag);
    out.extend_from_slice(line);
    if !line.ends_with(b"\n") {
        out.extend_from_slice(b"\n\\ No newline at end of file\n");
    }
}

fn emit_unified_hunks(out: &mut Vec<u8>, old_lines: &[&[u8]], new_lines: &[&[u8]]) -> Option<()> {
    let prefix = old_lines
        .iter()
        .zip(new_lines)
        .take_while(|(a, b)| a == b)
        .count();
    let old_rem = &old_lines[prefix..];
    let new_rem = &new_lines[prefix..];
    let suffix = old_rem
        .iter()
        .rev()
        .zip(new_rem.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let mid_old = &old_lines[prefix..old_lines.len() - suffix];
    let mid_new = &new_lines[prefix..new_lines.len() - suffix];
    if mid_old.is_empty() && mid_new.is_empty() {
        return Some(());
    }

    let lead_ctx = prefix.min(FAST_DIFF_CONTEXT);
    let trail_ctx = suffix.min(FAST_DIFF_CONTEXT);
    let base_old_pos = prefix - lead_ctx;
    let base_new_pos = prefix - lead_ctx;

    let mut ops: Vec<DiffOp> =
        Vec::with_capacity(lead_ctx + trail_ctx + mid_old.len() + mid_new.len());
    for i in 0..lead_ctx {
        ops.push(DiffOp::Equal(base_old_pos + i, base_new_pos + i));
    }
    if mid_old.is_empty() {
        for j in 0..mid_new.len() {
            ops.push(DiffOp::Insert(prefix + j));
        }
    } else if mid_new.is_empty() {
        for i in 0..mid_old.len() {
            ops.push(DiffOp::Delete(prefix + i));
        }
    } else if mid_old.len() == 1 && mid_new.len() == 1 {
        ops.push(DiffOp::Delete(prefix));
        ops.push(DiffOp::Insert(prefix));
    } else {
        let mut table: HashMap<&[u8], u32> = HashMap::with_capacity(mid_old.len() + mid_new.len());
        let mut next_id = 0u32;
        let mut a_ids = Vec::with_capacity(mid_old.len());
        for &line in mid_old {
            let id = *table.entry(line).or_insert_with(|| {
                let id = next_id;
                next_id += 1;
                id
            });
            a_ids.push(id);
        }
        let mut b_ids = Vec::with_capacity(mid_new.len());
        for &line in mid_new {
            let id = *table.entry(line).or_insert_with(|| {
                let id = next_id;
                next_id += 1;
                id
            });
            b_ids.push(id);
        }
        let mid_ops = myers_diff_ids(&a_ids, &b_ids, MYERS_MAX_D)?;
        for op in mid_ops {
            ops.push(match op {
                DiffOp::Equal(i, j) => DiffOp::Equal(prefix + i, prefix + j),
                DiffOp::Delete(i) => DiffOp::Delete(prefix + i),
                DiffOp::Insert(j) => DiffOp::Insert(prefix + j),
            });
        }
    }
    let old_tail = old_lines.len() - suffix;
    let new_tail = new_lines.len() - suffix;
    for i in 0..trail_ctx {
        ops.push(DiffOp::Equal(old_tail + i, new_tail + i));
    }
    normalize_delete_before_insert(&mut ops);

    // Group non-Equal ops into hunks coalescing gaps <= 2 * FAST_DIFF_CONTEXT.
    let mut hunks: Vec<(usize, usize)> = Vec::new();
    for (idx, op) in ops.iter().enumerate() {
        if matches!(op, DiffOp::Equal(..)) {
            continue;
        }
        if let Some(last) = hunks.last_mut()
            && idx - last.1 - 1 <= 2 * FAST_DIFF_CONTEXT
        {
            last.1 = idx;
        } else {
            hunks.push((idx, idx));
        }
    }

    let mut cur_idx = 0usize;
    let mut cur_old = base_old_pos;
    let mut cur_new = base_new_pos;
    for (chg_start, chg_end) in hunks {
        let hunk_start = chg_start.saturating_sub(FAST_DIFF_CONTEXT);
        let hunk_end = (chg_end + FAST_DIFF_CONTEXT).min(ops.len() - 1);
        while cur_idx < hunk_start {
            match ops[cur_idx] {
                DiffOp::Equal(..) => {
                    cur_old += 1;
                    cur_new += 1;
                }
                DiffOp::Delete(_) => cur_old += 1,
                DiffOp::Insert(_) => cur_new += 1,
            }
            cur_idx += 1;
        }
        let hunk_old_pos = cur_old;
        let hunk_new_pos = cur_new;
        let mut old_count = 0usize;
        let mut new_count = 0usize;
        for op in &ops[hunk_start..=hunk_end] {
            match op {
                DiffOp::Equal(..) => {
                    old_count += 1;
                    new_count += 1;
                }
                DiffOp::Delete(_) => old_count += 1,
                DiffOp::Insert(_) => new_count += 1,
            }
        }
        let old_start = if old_count == 0 {
            hunk_old_pos
        } else {
            hunk_old_pos + 1
        };
        let new_start = if new_count == 0 {
            hunk_new_pos
        } else {
            hunk_new_pos + 1
        };
        out.extend_from_slice(b"@@ ");
        write_hunk_range(out, b'-', old_start, old_count);
        out.push(b' ');
        write_hunk_range(out, b'+', new_start, new_count);
        out.extend_from_slice(b" @@\n");
        for op in &ops[hunk_start..=hunk_end] {
            match *op {
                DiffOp::Equal(i, _) => write_diff_line(out, b' ', old_lines[i]),
                DiffOp::Delete(i) => write_diff_line(out, b'-', old_lines[i]),
                DiffOp::Insert(j) => write_diff_line(out, b'+', new_lines[j]),
            }
        }
        cur_old += old_count;
        cur_new += new_count;
        cur_idx = hunk_end + 1;
    }
    Some(())
}

/// Pure-Rust unified diff fast path for small plain UTF-8 text diffs (up to 16
/// changed files, 256 KiB each). Emits standard `git diff` format with exact
/// 7-char Git blob SHA-1 `index` lines so both `git apply` and
/// `portable::try_apply_simple_patch` accept it directly without spawning `git`.
/// Returns `Ok(false)` to fall back to `git diff --no-index --binary` on any
/// binary, symlink, mode-change, special path, empty add/delete, or large diff.
fn try_fast_diff_bytes(
    base: &Path,
    candidate: &Path,
    changed: &[PathBuf],
) -> Result<Option<Vec<u8>>> {
    if changed.is_empty() || changed.len() > FAST_DIFF_MAX_FILES {
        return Ok(None);
    }
    let mut sorted: Vec<(&Path, &str)> = Vec::with_capacity(changed.len());
    for rel in changed {
        let Some(rel_str) = rel.to_str() else {
            return Ok(None);
        };
        if !is_plain_diff_path(rel_str) {
            return Ok(None);
        }
        sorted.push((rel.as_path(), rel_str));
    }
    sorted.sort_unstable_by(|a, b| a.1.cmp(b.1));
    for w in sorted.windows(2) {
        if w[0].1 == w[1].1 {
            return Ok(None);
        }
    }

    let mut patch = Vec::new();
    for (rel, rel_str) in sorted {
        let a_path = base.join(rel);
        let b_path = candidate.join(rel);
        let a_meta = match fs::symlink_metadata(&a_path) {
            Ok(m) => Some(m),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        let b_meta = match fs::symlink_metadata(&b_path) {
            Ok(m) => Some(m),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };

        match (a_meta, b_meta) {
            (Some(ma), Some(mb)) => {
                if !ma.is_file() || !mb.is_file() {
                    return Ok(None);
                }
                let exec_a = (ma.permissions().mode() & 0o100) != 0;
                let exec_b = (mb.permissions().mode() & 0o100) != 0;
                if exec_a != exec_b
                    || ma.len() > FAST_DIFF_MAX_BYTES
                    || mb.len() > FAST_DIFF_MAX_BYTES
                {
                    return Ok(None);
                }
                let old_bytes = fs::read(&a_path)?;
                let new_bytes = fs::read(&b_path)?;
                if old_bytes == new_bytes {
                    continue;
                }
                if is_binary_or_non_utf8(&old_bytes) || is_binary_or_non_utf8(&new_bytes) {
                    return Ok(None);
                }
                let old_lines: Vec<&[u8]> = old_bytes.split_inclusive(|&b| b == b'\n').collect();
                let new_lines: Vec<&[u8]> = new_bytes.split_inclusive(|&b| b == b'\n').collect();
                let mode = if exec_a { "100755" } else { "100644" };
                let old_hash = git_blob_abbrev7(&old_bytes);
                let new_hash = git_blob_abbrev7(&new_bytes);
                let _ = writeln!(patch, "diff --git a/{rel_str} b/{rel_str}");
                let _ = writeln!(patch, "index {old_hash}..{new_hash} {mode}");
                let _ = writeln!(patch, "--- a/{rel_str}");
                let _ = writeln!(patch, "+++ b/{rel_str}");
                if emit_unified_hunks(&mut patch, &old_lines, &new_lines).is_none() {
                    return Ok(None);
                }
            }
            (None, Some(mb)) => {
                if !mb.is_file() || mb.len() == 0 || mb.len() > FAST_DIFF_MAX_BYTES {
                    return Ok(None);
                }
                let new_bytes = fs::read(&b_path)?;
                if new_bytes.is_empty() || is_binary_or_non_utf8(&new_bytes) {
                    return Ok(None);
                }
                let new_lines: Vec<&[u8]> = new_bytes.split_inclusive(|&b| b == b'\n').collect();
                let mode = if (mb.permissions().mode() & 0o100) != 0 {
                    "100755"
                } else {
                    "100644"
                };
                let new_hash = git_blob_abbrev7(&new_bytes);
                let _ = writeln!(patch, "diff --git a/{rel_str} b/{rel_str}");
                let _ = writeln!(patch, "new file mode {mode}");
                let _ = writeln!(patch, "index 0000000..{new_hash}");
                let _ = writeln!(patch, "--- /dev/null");
                let _ = writeln!(patch, "+++ b/{rel_str}");
                patch.extend_from_slice(b"@@ -0,0 ");
                write_hunk_range(&mut patch, b'+', 1, new_lines.len());
                patch.extend_from_slice(b" @@\n");
                for line in &new_lines {
                    write_diff_line(&mut patch, b'+', line);
                }
            }
            (Some(ma), None) => {
                if !ma.is_file() || ma.len() == 0 || ma.len() > FAST_DIFF_MAX_BYTES {
                    return Ok(None);
                }
                let old_bytes = fs::read(&a_path)?;
                if old_bytes.is_empty() || is_binary_or_non_utf8(&old_bytes) {
                    return Ok(None);
                }
                let old_lines: Vec<&[u8]> = old_bytes.split_inclusive(|&b| b == b'\n').collect();
                let mode = if (ma.permissions().mode() & 0o100) != 0 {
                    "100755"
                } else {
                    "100644"
                };
                let old_hash = git_blob_abbrev7(&old_bytes);
                let _ = writeln!(patch, "diff --git a/{rel_str} b/{rel_str}");
                let _ = writeln!(patch, "deleted file mode {mode}");
                let _ = writeln!(patch, "index {old_hash}..0000000");
                let _ = writeln!(patch, "--- a/{rel_str}");
                let _ = writeln!(patch, "+++ /dev/null");
                patch.extend_from_slice(b"@@ ");
                write_hunk_range(&mut patch, b'-', 1, old_lines.len());
                patch.extend_from_slice(b" +0,0 @@\n");
                for line in &old_lines {
                    write_diff_line(&mut patch, b'-', line);
                }
            }
            (None, None) => return Ok(None),
        }
    }

    if patch.is_empty() {
        return Ok(None);
    }
    Ok(Some(patch))
}

#[cfg(test)]
fn try_fast_diff(base: &Path, candidate: &Path, changed: &[PathBuf], file: &Path) -> Result<bool> {
    if let Some(patch) = try_fast_diff_bytes(base, candidate, changed)? {
        fs::write(file, patch)?;
        return Ok(true);
    }
    Ok(false)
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

/// Compute a checkout-relative binary patch when the caller already knows the
/// exact set of changed relative paths, returning the patch bytes directly.
pub(crate) fn diff_known(
    base: &Path,
    candidate: &Path,
    changed: &[PathBuf],
    file: &Path,
) -> Result<Vec<u8>> {
    ensure!(
        !changed.is_empty(),
        "Edit the source in the reserved directory before building a variation"
    );
    if let Some(patch) = try_fast_diff_bytes(base, candidate, changed)? {
        fs::write(file, &patch)?;
        return Ok(patch);
    }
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
    for rel in changed {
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
    fs::write(file, &patch)?;
    Ok(patch)
}

/// Compute a checkout-relative binary patch without touching any user Git
/// object store or staging area. Both trees are synthetic and short lived.
pub fn diff(base: &Path, candidate: &Path, file: &Path) -> Result<()> {
    let mut changed = Vec::new();
    diff_paths(base, candidate, Path::new(""), &mut changed)?;
    diff_known(base, candidate, &changed, file)?;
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
        let (next_manifest, observed, verify_meta) =
            materialize_refresh_unverified(&root, &base, &prev_manifest, prepared, &next_base)?;
        verify_observed_fast(&root, &next_manifest, Some(&observed), verify_meta.as_ref())?;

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

    #[test]
    fn sha1_and_git_blob_hash_match_known_vectors() {
        let mut s = Sha1::new();
        s.update(b"abc");
        assert_eq!(
            hex_digest(&s.finalize()),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        // Empty blob and "hello\n" match canonical git hash-object outputs.
        assert_eq!(git_blob_abbrev7(b""), "e69de29");
        assert_eq!(git_blob_abbrev7(b"hello\n"), "ce01362");
        assert_eq!(git_blob_abbrev7(b"bye\n"), "b023018");
    }

    #[test]
    fn submodules_fast_matches_git_for_plain_and_submodule_repos() -> Result<()> {
        let fixture = fixture()?;
        let root = fixture.path().canonicalize()?;
        // Plain repo: zero submodules via pure-Rust index parser.
        let fast = submodules_fast(&root).expect("fast index parse");
        assert!(fast.is_empty());
        assert_eq!(submodules(&root)?, fast);

        // Add a gitlink (mode 160000) directly into the index like a submodule.
        let head = String::from_utf8(git(&root, &["rev-parse", "--verify", "HEAD"])?)?;
        let head = head.trim();
        git(
            &root,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{head},vendor/sub"),
            ],
        )?;
        let expected = parse_staged(&git(&root, &["ls-files", "--stage", "-z"])?)?.1;
        let fast_with_sub = submodules_fast(&root).expect("fast index parse with submodule");
        assert_eq!(fast_with_sub, expected);
        assert!(fast_with_sub.contains(Path::new("vendor/sub")));
        assert_eq!(submodules(&root)?, expected);
        Ok(())
    }

    fn assert_trees_byte_identical(a: &Path, b: &Path) -> Result<()> {
        let mut diffs = Vec::new();
        diff_paths(a, b, Path::new(""), &mut diffs)?;
        assert!(
            diffs.is_empty(),
            "expected identical trees, found differences: {diffs:?}"
        );
        Ok(())
    }

    #[test]
    fn fast_diff_handles_edits_adds_deletes_multihunk_and_no_eof_newline() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().join("base");
        let result = tmp.path().join("result");
        fs::create_dir_all(base.join("src"))?;
        fs::create_dir_all(result.join("src"))?;

        // 1. Multi-hunk edit (two edits separated by > 6 unchanged lines) + unchanged hardlinked file.
        let mut orig_multi = String::new();
        let mut edit_multi = String::new();
        for i in 1..=25 {
            orig_multi.push_str(&format!("line {i}\n"));
            if i == 2 {
                edit_multi.push_str("line 2 edited\nextra inserted line\n");
            } else if i == 22 {
                edit_multi.push_str("line 22 updated\n");
            } else {
                edit_multi.push_str(&format!("line {i}\n"));
            }
        }
        fs::write(base.join("src/multi.ts"), &orig_multi)?;
        fs::write(result.join("src/multi.ts"), &edit_multi)?;

        fs::write(base.join("src/unchanged.ts"), "export const x = 1;\n")?;
        fs::hard_link(
            base.join("src/unchanged.ts"),
            result.join("src/unchanged.ts"),
        )?;

        // 2. Single-line edit with no trailing newline on either side.
        fs::write(base.join("single.txt"), "old")?;
        fs::write(result.join("single.txt"), "new")?;

        // 3. No-newline context line + adding/removing trailing newlines.
        fs::write(base.join("ctx_nonl.txt"), "a\nb")?;
        fs::write(result.join("ctx_nonl.txt"), "x\nb")?;
        fs::write(base.join("add_nl.txt"), "a\nb")?;
        fs::write(result.join("add_nl.txt"), "a\nb\n")?;
        fs::write(base.join("rm_nl.txt"), "a\nb\n")?;
        fs::write(result.join("rm_nl.txt"), "a\nb")?;

        // 4. Empty <-> non-empty modification.
        fs::write(base.join("empty_to_text.txt"), "")?;
        fs::write(result.join("empty_to_text.txt"), "hello\n")?;
        fs::write(base.join("text_to_empty.txt"), "hello\n")?;
        fs::write(result.join("text_to_empty.txt"), "")?;

        // 5. Executable modified file (preserves 100755 in index header).
        fs::write(base.join("run.sh"), "#!/bin/sh\necho a\n")?;
        fs::write(result.join("run.sh"), "#!/bin/sh\necho b\n")?;
        fs::set_permissions(base.join("run.sh"), fs::Permissions::from_mode(0o755))?;
        fs::set_permissions(result.join("run.sh"), fs::Permissions::from_mode(0o755))?;

        // 6. Added file (without trailing newline) & deleted file (with trailing newline).
        fs::write(result.join("src/added.txt"), "brand new")?;
        fs::set_permissions(
            result.join("src/added.txt"),
            fs::Permissions::from_mode(0o755),
        )?;
        fs::write(base.join("src/deleted.txt"), "gone 1\ngone 2\n")?;

        let mut changed = Vec::new();
        diff_paths(&base, &result, Path::new(""), &mut changed)?;
        let patch_path = tmp.path().join("fast.patch");
        assert!(
            try_fast_diff(&base, &result, &changed, &patch_path)?,
            "expected pure-Rust fast diff path"
        );
        let patch_text = fs::read_to_string(&patch_path)?;
        assert!(patch_text.contains("index e69de29..ce01362 100644\n"));
        assert!(patch_text.contains("new file mode 100755\n"));
        assert!(patch_text.contains("deleted file mode 100644\n"));
        assert!(patch_text.contains("\\ No newline at end of file\n"));
        // Verify two distinct hunks were emitted for src/multi.ts.
        assert_eq!(patch_text.matches("@@ -").count(), 11);

        // Apply the generated patch to a copy of base using real `git apply` and verify byte-identical tree!
        let applied = tmp.path().join("applied");
        copy_tree(&base, &applied)?;
        let out = Command::new("git")
            .current_dir(&applied)
            .env("GIT_CEILING_DIRECTORIES", tmp.path())
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .args([
                "apply",
                "--no-index",
                "--binary",
                "--whitespace=nowarn",
                "--numstat",
                "-z",
                "--apply",
                "--",
            ])
            .arg(&patch_path)
            .output()?;
        assert!(
            out.status.success(),
            "git apply failed: {}\npatch:\n{patch_text}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_trees_byte_identical(&applied, &result)?;
        // Also verify public source::diff produces byte-identical output.
        let pub_patch = tmp.path().join("pub.patch");
        diff(&base, &result, &pub_patch)?;
        assert_eq!(fs::read(&pub_patch)?, fs::read(&patch_path)?);
        Ok(())
    }

    #[test]
    fn fast_diff_falls_back_cleanly_for_binary_mode_change_symlink_and_special_paths() -> Result<()>
    {
        type SetupFn = fn(&Path, &Path) -> Result<()>;
        let cases: &[(&str, SetupFn)] = &[
            ("binary", |a, b| {
                fs::write(a.join("bin.dat"), [0u8, 1, 2])?;
                fs::write(b.join("bin.dat"), [0u8, 1, 3])?;
                Ok(())
            }),
            ("mode_change", |a, b| {
                fs::write(a.join("script.sh"), "echo hi\n")?;
                fs::write(b.join("script.sh"), "echo hi\n")?;
                fs::set_permissions(a.join("script.sh"), fs::Permissions::from_mode(0o644))?;
                fs::set_permissions(b.join("script.sh"), fs::Permissions::from_mode(0o755))?;
                Ok(())
            }),
            ("symlink", |a, b| {
                fs::write(a.join("target.txt"), "ok\n")?;
                fs::write(b.join("target.txt"), "ok\n")?;
                symlink("target.txt", b.join("link.txt"))?;
                Ok(())
            }),
            ("space_path", |a, b| {
                fs::write(a.join("picker button"), "old\n")?;
                fs::write(b.join("picker button"), "new\n")?;
                Ok(())
            }),
            ("empty_add", |_a, b| {
                fs::write(b.join("empty.txt"), "")?;
                Ok(())
            }),
        ];
        for (name, setup) in cases {
            let tmp = tempfile::tempdir()?;
            let a = tmp.path().join("a");
            let b = tmp.path().join("b");
            fs::create_dir(&a)?;
            fs::create_dir(&b)?;
            setup(&a, &b)?;
            let mut changed = Vec::new();
            diff_paths(&a, &b, Path::new(""), &mut changed)?;
            let fast_out = tmp.path().join("fast.patch");
            assert!(
                !try_fast_diff(&a, &b, &changed, &fast_out)?,
                "case {name} should fall back to git diff"
            );
            assert!(!fast_out.exists());
            let patch = tmp.path().join("fallback.patch");
            diff(&a, &b, &patch)?;
            let applied = tmp.path().join("applied");
            copy_tree(&a, &applied)?;
            let status = Command::new("git")
                .current_dir(&applied)
                .env("GIT_CEILING_DIRECTORIES", tmp.path())
                .env_remove("GIT_DIR")
                .env_remove("GIT_WORK_TREE")
                .env_remove("GIT_INDEX_FILE")
                .args([
                    "apply",
                    "--no-index",
                    "--binary",
                    "--whitespace=nowarn",
                    "--",
                ])
                .arg(&patch)
                .status()?;
            assert!(status.success(), "case {name}: git apply failed");
            assert_trees_byte_identical(&applied, &b)?;
        }
        Ok(())
    }

    #[test]
    fn parse_index_stage_fast_matches_git_ls_files_stage_byte_for_byte() -> Result<()> {
        let fx = fixture()?;
        let root = fx.path().canonicalize()?;

        // Regular, executable, symlink, tabbed path, and nested directory file.
        fs::write(root.join("exec.sh"), "#!/bin/sh\necho ok\n")?;
        fs::set_permissions(root.join("exec.sh"), fs::Permissions::from_mode(0o755))?;
        symlink("old", root.join("sym-link"))?;
        fs::write(root.join("weird\tfile"), "tab\n")?;
        fs::create_dir_all(root.join("deep/sub"))?;
        fs::write(root.join("deep/sub/mod.ts"), "export const x = 1\n")?;
        git(&root, &["add", "."])?;
        commit(&root)?;

        // Create a 3-stage merge conflict (stages 1, 2, 3) on `picker button`.
        git(&root, &["branch", "conflict-side"])?;
        fs::write(root.join("picker button"), "ours\n")?;
        git(&root, &["add", "picker button"])?;
        commit(&root)?;
        git(&root, &["checkout", "--quiet", "conflict-side"])?;
        fs::write(root.join("picker button"), "theirs\n")?;
        git(&root, &["add", "picker button"])?;
        commit(&root)?;
        let _ = Command::new("git")
            .args(["--no-optional-locks", "-C"])
            .arg(&root)
            .args(["merge", "-"])
            .output()?;

        // Add a gitlink submodule (160000) and a very long path (> 4095 bytes,
        // forcing Git's 0x0FFF name-length sentinel in the index header).
        let head = String::from_utf8(git(&root, &["rev-parse", "--verify", "HEAD"])?)?;
        let head = head.trim();
        let blob_oid = String::from_utf8(git(&root, &["hash-object", "-w", "exec.sh"])?)?;
        let blob_oid = blob_oid.trim();
        let long_path = format!(
            "{}leaf.txt",
            "abcdefghij0123456789/".repeat(200) // 4208 bytes > 4095
        );
        assert!(long_path.len() > 0x0FFF);
        git(
            &root,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{head},vendor/sub"),
                "--cacheinfo",
                &format!("100644,{blob_oid},{long_path}"),
            ],
        )?;

        let raw_stage = git(&root, &["ls-files", "--stage", "-z"])?;
        let (expected_digest, expected_subs) = parse_staged(&raw_stage)?;
        let raw_index = fs::read(root.join(".git/index"))?;
        let parsed = parse_index_stage_fast(&raw_index).expect("v2 index should parse fast");
        assert_eq!(parsed.index_digest, expected_digest);
        assert_eq!(parsed.submodules, expected_subs);
        assert!(parsed.submodules.contains(Path::new("vendor/sub")));
        assert!(parsed.tracked_paths.contains(&PathBuf::from(&long_path)));
        // Conflict stages on `picker button` must be deduplicated in `tracked_paths`.
        assert_eq!(
            parsed
                .tracked_paths
                .iter()
                .filter(|p| *p == Path::new("picker button"))
                .count(),
            1
        );

        // Public API and `stamp` match git (including after `pack-refs --all` and detached HEAD).
        assert_eq!(
            index_digest_and_submodules(&root)?,
            (expected_digest.clone(), expected_subs.clone())
        );
        assert_eq!(
            stamp(&root)?,
            (
                head.to_owned(),
                expected_digest.clone(),
                expected_subs.clone()
            )
        );
        git(&root, &["pack-refs", "--all"])?;
        assert_eq!(head_oid_fast_with_packed(&root).as_deref(), Some(head));
        assert_eq!(
            stamp(&root)?,
            (
                head.to_owned(),
                expected_digest.clone(),
                expected_subs.clone()
            )
        );

        // Corrupted checksum and truncated buffer return None cleanly.
        let mut corrupted = raw_index.clone();
        *corrupted.last_mut().unwrap() ^= 0xFF;
        assert!(parse_index_stage_fast(&corrupted).is_none());
        assert!(parse_index_stage_fast(&raw_index[..16]).is_none());

        // Extended v3 flag (intent-to-add `git add -N`): parser returns None
        // and `index_digest_and_submodules` falls back cleanly to git.
        let ita_fixture = fixture()?;
        let ita_root = ita_fixture.path().canonicalize()?;
        fs::write(ita_root.join("intent.txt"), "hi\n")?;
        git(&ita_root, &["add", "-N", "intent.txt"])?;
        let ita_raw = fs::read(ita_root.join(".git/index"))?;
        assert!(parse_index_stage_fast(&ita_raw).is_none());
        let expected_ita = parse_staged(&git(&ita_root, &["ls-files", "--stage", "-z"])?)?;
        assert_eq!(index_digest_and_submodules(&ita_root)?, expected_ita);
        Ok(())
    }

    #[test]
    fn list_with_stage_fast_matches_git_across_gitignore_deletions_conflicts_and_fallbacks()
    -> Result<()> {
        let fixture = fixture()?;
        let root = fixture.path().canonicalize()?;

        // Set up tracked files, unstaged deletion, root .gitignore with every
        // supported simple rule form, force-tracked file inside an ignored dir,
        // dangling symlink, symlink-to-dir matching a dir-only rule, empty dir,
        // and a valid nested git repository.
        fs::write(
            root.join(".gitignore"),
            "# comment\r\n\r\n   \nnode_modules/\ndist\n*.log\n/target/\nweb/out/\nsdir/\n.DS_Store\n",
        )?;
        fs::create_dir_all(root.join("node_modules/pkg"))?;
        fs::write(root.join("node_modules/pkg/index.js"), "ignored\n")?;
        fs::create_dir_all(root.join("dist"))?;
        fs::write(root.join("dist/keep.txt"), "force tracked\n")?;
        fs::write(root.join("dist/untracked.txt"), "ignored\n")?;
        // Nested .gitignore INSIDE an ignored dir must NOT prevent the fast path
        // and must NOT un-ignore files inside `dist/` (matching Git).
        fs::write(root.join("dist/.gitignore"), "!untracked.txt\n")?;
        git(&root, &["add", "-f", "dist/keep.txt"])?;

        fs::write(root.join("a.log"), "ignored\n")?;
        fs::write(root.join(".log"), "ignored dotlog\n")?;
        fs::write(root.join(".DS_Store"), "ignored\n")?;
        fs::create_dir_all(root.join("target"))?;
        fs::write(root.join("target/bin"), "ignored at root\n")?;
        fs::create_dir_all(root.join("sub/target"))?;
        fs::write(root.join("sub/target/keep.txt"), "kept in subdir\n")?;
        fs::create_dir_all(root.join("web/out"))?;
        fs::write(root.join("web/out/bundle.js"), "ignored at web/out\n")?;
        fs::create_dir_all(root.join("sub/web/out"))?;
        fs::write(root.join("sub/web/out/keep.js"), "kept in sub/web/out\n")?;
        fs::create_dir_all(root.join("realdir"))?;
        fs::write(root.join("realdir/a.txt"), "a\n")?;
        symlink("realdir", root.join("sdir"))?; // symlink must NOT match `sdir/`
        symlink("missing-target", root.join("dangling"))?;
        fs::create_dir_all(root.join("empty-dir"))?;
        fs::remove_file(root.join("old"))?; // unstaged deletion

        let nested_repo = root.join("nested-repo");
        fs::create_dir(&nested_repo)?;
        git(&nested_repo, &["init", "--quiet"])?;
        fs::write(nested_repo.join("inner.txt"), "nested repo file\n")?;

        // Helper comparing pure-Rust fast path against real git ls-files.
        let git_expected = |r: &Path| -> Result<(String, BTreeSet<PathBuf>, Vec<PathBuf>)> {
            let raw_stage = git(r, &["ls-files", "--stage", "-z"])?;
            let (idx, subs) = parse_staged(&raw_stage)?;
            let mut files = Vec::new();
            list(r, Path::new(""), &mut files)?;
            files.sort_unstable();
            files.dedup();
            Ok((idx, subs, files))
        };

        let expected = git_expected(&root)?;
        let fast = list_with_stage_fast(&root, true).expect("simple gitignore repo uses fast path");
        assert_eq!(
            (
                fast.index_digest.clone(),
                fast.submodules.clone(),
                fast.files.clone()
            ),
            expected
        );
        assert!(fast.files.contains(&PathBuf::from("dist/keep.txt")));
        assert!(!fast.files.contains(&PathBuf::from("dist/untracked.txt")));
        assert!(!fast.files.contains(&PathBuf::from(".log")));
        assert!(!fast.files.contains(&PathBuf::from("a.log")));
        assert!(!fast.files.contains(&PathBuf::from("target/bin")));
        assert!(fast.files.contains(&PathBuf::from("sub/target/keep.txt")));
        assert!(!fast.files.contains(&PathBuf::from("web/out/bundle.js")));
        assert!(fast.files.contains(&PathBuf::from("sub/web/out/keep.js")));
        assert!(fast.files.contains(&PathBuf::from("sdir")));
        assert!(fast.files.contains(&PathBuf::from("dangling")));
        assert!(!fast.files.contains(&PathBuf::from("old")));
        assert!(!fast.files.contains(&PathBuf::from("nested-repo/inner.txt")));

        let dirs = fast.dir_stats.expect("dir_stats should be complete");
        let dir_set: HashSet<PathBuf> = dirs.into_iter().map(|(p, _)| p).collect();
        assert!(dir_set.contains(Path::new("")));
        assert!(dir_set.contains(Path::new("empty-dir")));
        assert!(dir_set.contains(Path::new("sub/target")));
        assert!(dir_set.contains(Path::new("nested-repo")));
        assert!(!dir_set.contains(Path::new("node_modules")));
        assert!(!dir_set.contains(Path::new("dist")));

        // Verify fallback cases cleanly return None from `list_with_stage_fast`
        // while `list_with_stage` still returns the exact Git result.
        // 1. Nested .gitignore in a non-ignored directory.
        fs::write(root.join("sub/.gitignore"), "keep.txt\n")?;
        assert!(list_with_stage_fast(&root, true).is_none());
        assert_eq!(list_with_stage(&root)?, git_expected(&root)?);
        fs::remove_file(root.join("sub/.gitignore"))?;
        assert!(list_with_stage_fast(&root, true).is_some());

        // 2. Complex root .gitignore patterns (`!`, `**`, `[...]`, `?`).
        let simple_gitignore = fs::read_to_string(root.join(".gitignore"))?;
        for complex in ["!a.log\n", "**/tmp\n", "*.[oa]\n", "?.txt\n"] {
            fs::write(root.join(".gitignore"), complex)?;
            assert!(
                list_with_stage_fast(&root, true).is_none(),
                "pattern {complex:?} must fall back to git"
            );
            assert_eq!(list_with_stage(&root)?, git_expected(&root)?);
        }
        // Removing root `.gitignore` un-ignores `dist/`, making `dist/.gitignore` active -> fallback!
        fs::remove_file(root.join(".gitignore"))?;
        assert!(list_with_stage_fast(&root, true).is_none());
        assert_eq!(list_with_stage(&root)?, git_expected(&root)?);
        fs::write(root.join(".gitignore"), simple_gitignore)?;
        assert!(list_with_stage_fast(&root, true).is_some());

        // 3. Active rule in `.git/info/exclude`.
        let exclude_path = root.join(".git/info/exclude");
        let orig_exclude = fs::read_to_string(&exclude_path)?;
        fs::write(&exclude_path, format!("{orig_exclude}\n*.log\n"))?;
        assert!(list_with_stage_fast(&root, true).is_none());
        assert_eq!(list_with_stage(&root)?, git_expected(&root)?);
        fs::write(&exclude_path, orig_exclude)?;
        assert!(list_with_stage_fast(&root, true).is_some());

        // 4. Invalid empty `.git` directory inside a subdirectory (Git descends into it).
        fs::create_dir_all(root.join("fake-repo/.git"))?;
        fs::write(root.join("fake-repo/y.txt"), "y\n")?;
        assert!(list_with_stage_fast(&root, true).is_none());
        assert_eq!(list_with_stage(&root)?, git_expected(&root)?);
        fs::remove_dir_all(root.join("fake-repo"))?;
        assert!(list_with_stage_fast(&root, true).is_some());

        // 5. `core.fsmonitor` in `.git/config`.
        git(&root, &["config", "core.fsmonitor", "false"])?;
        assert!(list_with_stage_fast(&root, true).is_none());
        git(&root, &["config", "--unset", "core.fsmonitor"])?;
        assert!(list_with_stage_fast(&root, true).is_some());

        Ok(())
    }

    #[test]
    fn project_many_creates_independent_inodes_preserving_modes_symlinks_and_large_files()
    -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let src = tmp.path().join("src");
        fs::create_dir_all(src.join("nested/sub"))?;
        fs::write(src.join("empty.txt"), "")?;
        fs::write(src.join("small.txt"), "hello world\n")?;
        fs::set_permissions(src.join("small.txt"), fs::Permissions::from_mode(0o755))?;
        let large_data = "x".repeat(120 * 1024);
        fs::write(src.join("nested/large.json"), &large_data)?;
        fs::write(src.join("nested/sub/mod.ts"), "export const a = 1;\n")?;
        symlink("../small.txt", src.join("nested/link.txt"))?;

        let dests: Vec<PathBuf> = (0..4).map(|i| tmp.path().join(format!("d{i}"))).collect();
        let dest_refs: Vec<&Path> = dests.iter().map(PathBuf::as_path).collect();
        project_many(&src, &dest_refs, None)?;

        let src_small_ino = fs::metadata(src.join("small.txt"))?.ino();
        let mut seen_inos = HashSet::from([src_small_ino]);
        for d in &dests {
            assert_eq!(fs::read_to_string(d.join("empty.txt"))?, "");
            assert_eq!(fs::read_to_string(d.join("small.txt"))?, "hello world\n");
            assert_eq!(
                fs::metadata(d.join("small.txt"))?.permissions().mode() & 0o777,
                0o755
            );
            assert!(seen_inos.insert(fs::metadata(d.join("small.txt"))?.ino()));
            assert_eq!(fs::read_to_string(d.join("nested/large.json"))?, large_data);
            assert_eq!(
                fs::read_to_string(d.join("nested/sub/mod.ts"))?,
                "export const a = 1;\n"
            );
            assert_eq!(
                fs::read_link(d.join("nested/link.txt"))?,
                PathBuf::from("../small.txt")
            );
        }

        // Mutating dest[0] must not affect src or dest[1..4].
        fs::write(dests[0].join("small.txt"), "mutated\n")?;
        assert_eq!(fs::read_to_string(src.join("small.txt"))?, "hello world\n");
        for d in &dests[1..] {
            assert_eq!(fs::read_to_string(d.join("small.txt"))?, "hello world\n");
        }
        Ok(())
    }

    #[test]
    fn verify_captured_rejects_concurrent_edit_or_new_file() -> Result<()> {
        let fx = fixture()?;
        let root = fx.path().canonicalize()?;
        let out = tempfile::tempdir()?;

        // Concurrent same-length edit during capture is rejected.
        let c1 = capture_unverified(&root, &out.path().join("s1"))?;
        fs::write(root.join("old"), "MOD!\n")?;
        assert!(verify_captured(&root, &c1).is_err());
        fs::write(root.join("old"), "base\n")?;

        // Concurrent new untracked file during capture is rejected.
        let c2 = capture_unverified(&root, &out.path().join("s2"))?;
        fs::write(root.join("race.txt"), "new\n")?;
        assert!(verify_captured(&root, &c2).is_err());
        fs::remove_file(root.join("race.txt"))?;

        // Clean capture succeeds and yields a FreshnessSeed.
        let c3 = capture_unverified(&root, &out.path().join("s3"))?;
        let seed = verify_captured(&root, &c3)?;
        assert!(seed.is_some());
        Ok(())
    }
}
