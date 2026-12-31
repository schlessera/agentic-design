//! Read and measure a checkout, and hold it while an operation changes it.
use crate::{logs::process::LoggedCommand, source};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File},
    io::{ErrorKind, Write},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Component, Path, PathBuf},
    process::Command,
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

pub type Tree = BTreeMap<String, String>;

pub fn hash(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data))
}

pub fn validate_path(path: &str) -> Result<()> {
    ensure!(
        !path.is_empty()
            && Path::new(path)
                .components()
                .all(|c| matches!(c, Component::Normal(name) if name != ".git")),
        "Unsafe patch path {path}"
    );
    Ok(())
}

// The manifest has exactly the same mode/hash representation as source::capture.
// Keep links as metadata. An operation that would change a link is rejected.
pub fn entry(path: &Path) -> Result<Option<String>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if meta.is_symlink() {
        return Ok(Some(format!("link:{}", fs::read_link(path)?.display())));
    }
    ensure!(meta.is_file(), "Expected a file at {}", path.display());
    Ok(Some(format!(
        "{:o}:{}",
        meta.permissions().mode() & 0o777,
        source::digest_with_meta(path, &meta)?
    )))
}

pub fn tree(root: &Path) -> Result<Tree> {
    fn visit(root: &Path, dir: &Path, items: &mut Vec<(String, PathBuf)>) -> Result<()> {
        for item in fs::read_dir(dir)? {
            let item = item?;
            let path = item.path();
            let rel = path
                .strip_prefix(root)?
                .to_str()
                .context("Non-UTF8 path in patch")?;
            validate_path(rel)?;
            if item.file_type()?.is_dir() {
                visit(root, &path, items)?;
            } else {
                items.push((rel.into(), path));
            }
        }
        Ok(())
    }
    let mut items = Vec::new();
    visit(root, root, &mut items)?;
    let workers = if items.len() < 16 {
        1
    } else {
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(8)
            .min(items.len())
    };
    if workers <= 1 {
        let mut files = Tree::new();
        for (rel, path) in items {
            files.insert(rel, entry(&path)?.context("Missing file in snapshot")?);
        }
        return Ok(files);
    }
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
    let results: Mutex<Vec<(String, String)>> = Mutex::new(Vec::with_capacity(items.len()));
    std::thread::scope(|s| {
        for _ in 0..workers {
            let items = &items;
            let next = &next;
            let failed = &failed;
            let first_err = &first_err;
            let results = &results;
            s.spawn(move || {
                let mut local = Vec::new();
                loop {
                    if failed.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    let Some((rel, path)) = items.get(idx) else {
                        break;
                    };
                    match entry(path).and_then(|v| v.context("Missing file in snapshot")) {
                        Ok(stamp) => local.push((rel.clone(), stamp)),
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
    Ok(results.into_inner().unwrap().into_iter().collect())
}

pub fn tree_hash(files: &Tree) -> Result<String> {
    Ok(hash(serde_json::to_vec(files)?))
}

enum RawTreeEntry {
    Link(String),
    File {
        path: PathBuf,
        inode: (u64, u64),
        meta: fs::Metadata,
    },
}

fn walk_raw_tree(root: &Path) -> Result<Vec<(String, RawTreeEntry)>> {
    fn visit(root: &Path, dir: &Path, out: &mut Vec<(String, RawTreeEntry)>) -> Result<()> {
        for item in fs::read_dir(dir)? {
            let item = item?;
            let path = item.path();
            let rel = path
                .strip_prefix(root)?
                .to_str()
                .context("Non-UTF8 path in patch")?;
            validate_path(rel)?;
            let meta = fs::symlink_metadata(&path)?;
            if meta.is_dir() {
                visit(root, &path, out)?;
            } else if meta.is_symlink() {
                out.push((
                    rel.into(),
                    RawTreeEntry::Link(format!("link:{}", fs::read_link(&path)?.display())),
                ));
            } else {
                ensure!(meta.is_file(), "Expected a file at {}", path.display());
                out.push((
                    rel.into(),
                    RawTreeEntry::File {
                        inode: (meta.dev(), meta.ino()),
                        path,
                        meta,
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

/// Compute two snapshot trees together, deduplicating SHA-256 hashing across
/// hard-linked regular files sharing the same `(dev, ino)` inode.
pub(crate) fn trees_pair(a: &Path, b: &Path) -> Result<(Tree, Tree)> {
    let (raw_a, raw_b) = std::thread::scope(|s| {
        let ha = s.spawn(|| walk_raw_tree(a));
        let rb = walk_raw_tree(b);
        (ha.join().unwrap(), rb)
    });
    let raw_a = raw_a?;
    let raw_b = raw_b?;
    let mut seen = HashSet::new();
    let mut to_hash: Vec<((u64, u64), &Path, &fs::Metadata)> = Vec::new();
    for entries in [&raw_a, &raw_b] {
        for (_, item) in entries {
            if let RawTreeEntry::File { path, inode, meta } = item
                && seen.insert(*inode)
            {
                to_hash.push((*inode, path.as_path(), meta));
            }
        }
    }
    let workers = if to_hash.len() < 16 {
        1
    } else {
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(8)
            .min(to_hash.len())
    };
    let hashed: HashMap<(u64, u64), String> = if workers <= 1 {
        let mut map = HashMap::with_capacity(to_hash.len());
        for (inode, path, meta) in to_hash {
            let stamp = format!(
                "{:o}:{}",
                meta.permissions().mode() & 0o777,
                source::digest_with_meta(path, meta)?
            );
            map.insert(inode, stamp);
        }
        map
    } else {
        let next = AtomicUsize::new(0);
        let failed = AtomicBool::new(false);
        let first_err: Mutex<Option<anyhow::Error>> = Mutex::new(None);
        let results: Mutex<Vec<((u64, u64), String)>> =
            Mutex::new(Vec::with_capacity(to_hash.len()));
        std::thread::scope(|s| {
            for _ in 0..workers {
                let to_hash = &to_hash;
                let next = &next;
                let failed = &failed;
                let first_err = &first_err;
                let results = &results;
                s.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        if failed.load(Ordering::Relaxed) {
                            break;
                        }
                        let idx = next.fetch_add(1, Ordering::Relaxed);
                        let Some(&(inode, path, meta)) = to_hash.get(idx) else {
                            break;
                        };
                        match source::digest_with_meta(path, meta) {
                            Ok(digest) => {
                                local.push((
                                    inode,
                                    format!("{:o}:{digest}", meta.permissions().mode() & 0o777),
                                ));
                            }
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
        results.into_inner().unwrap().into_iter().collect()
    };
    let build = |entries: Vec<(String, RawTreeEntry)>| -> Tree {
        let mut out = Tree::new();
        for (rel, item) in entries {
            let stamp = match item {
                RawTreeEntry::Link(link) => link,
                RawTreeEntry::File { inode, .. } => hashed[&inode].clone(),
            };
            out.insert(rel, stamp);
        }
        out
    };
    Ok((build(raw_a), build(raw_b)))
}

pub fn git(at: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let output = Command::new("git")
        .args(["--no-optional-locks", "-C"])
        .arg(at)
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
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

fn is_oid_hex(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn resolve_git_dirs_fast(at: &Path) -> Option<(PathBuf, PathBuf)> {
    if std::env::var_os("GIT_COMMON_DIR").is_some() {
        return None;
    }
    let dot_git = at.join(".git");
    let meta = fs::symlink_metadata(&dot_git).ok()?;
    let raw_dir = if meta.is_dir() {
        dot_git
    } else if meta.is_file() {
        let raw = fs::read_to_string(&dot_git).ok()?;
        let mut lines = raw.lines();
        let first = lines.next()?.trim_end_matches('\r');
        if lines.any(|l| !l.trim().is_empty()) {
            return None;
        }
        let target = first.strip_prefix("gitdir:")?.trim();
        if target.is_empty() {
            return None;
        }
        let path = Path::new(target);
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            at.join(path)
        }
    } else {
        return None;
    };
    let git_dir = raw_dir.canonicalize().ok()?;
    if !git_dir.is_dir() || !fs::symlink_metadata(git_dir.join("HEAD")).ok()?.is_file() {
        return None;
    }
    let commondir_file = git_dir.join("commondir");
    let common_dir = match fs::symlink_metadata(&commondir_file) {
        Ok(m) if m.is_file() => {
            let rel = fs::read_to_string(&commondir_file).ok()?;
            let trimmed = rel.trim();
            if trimmed.is_empty() {
                return None;
            }
            let path = Path::new(trimmed);
            let joined = if path.is_absolute() {
                path.to_path_buf()
            } else {
                git_dir.join(path)
            };
            joined.canonicalize().ok()?
        }
        Err(e) if e.kind() == ErrorKind::NotFound => git_dir.clone(),
        _ => return None,
    };
    if !common_dir.join("objects").is_dir()
        || (!common_dir.join("refs").is_dir() && !common_dir.join("reftable").is_dir())
    {
        return None;
    }
    Some((git_dir, common_dir))
}

fn read_loose_ref_oid(dir: &Path, refname: &str) -> Result<Option<String>, ()> {
    let path = dir.join(refname);
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if !meta.is_file() {
        return Err(());
    }
    let raw = fs::read_to_string(&path).map_err(|_| ())?;
    let trimmed = raw.trim();
    if is_oid_hex(trimmed) {
        Ok(Some(trimmed.to_owned()))
    } else {
        Err(())
    }
}

fn read_packed_ref_oid(common_dir: &Path, refname: &str) -> Option<String> {
    let raw = fs::read_to_string(common_dir.join("packed-refs")).ok()?;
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

fn head_and_branch_fast(at: &Path) -> Option<(String, String)> {
    let (git_dir, common_dir) = resolve_git_dirs_fast(at)?;
    if git_dir.join("reftable").exists() || common_dir.join("reftable").exists() {
        return None;
    }
    let raw = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let trimmed = raw.trim();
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
    if let Some(oid) = read_loose_ref_oid(&git_dir, refname).ok()? {
        return Some((oid, refname.to_owned()));
    }
    if common_dir != git_dir
        && let Some(oid) = read_loose_ref_oid(&common_dir, refname).ok()?
    {
        return Some((oid, refname.to_owned()));
    }
    let oid = read_packed_ref_oid(&common_dir, refname)?;
    Some((oid, refname.to_owned()))
}

pub(crate) fn git_dir(at: &Path) -> Result<PathBuf> {
    if let Some((dir, _)) = resolve_git_dirs_fast(at) {
        return Ok(dir);
    }
    let raw = String::from_utf8(git(at, &["rev-parse", "--absolute-git-dir"])?)?;
    Ok(PathBuf::from(raw.trim()))
}

pub(crate) fn head_and_branch(at: &Path) -> Result<(String, String)> {
    if let Some(pair) = head_and_branch_fast(at) {
        return Ok(pair);
    }
    let head = String::from_utf8(git(at, &["rev-parse", "--verify", "HEAD"])?)?
        .trim()
        .to_owned();
    let sym = String::from_utf8(git(at, &["rev-parse", "--symbolic-full-name", "HEAD"])?)?
        .trim()
        .to_owned();
    Ok((head, sym))
}

pub fn branch(at: &Path) -> Result<String> {
    if let Some((_, sym)) = head_and_branch_fast(at) {
        return Ok(sym);
    }
    Ok(
        String::from_utf8(git(at, &["rev-parse", "--symbolic-full-name", "HEAD"])?)?
            .trim()
            .to_owned(),
    )
}

pub fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().context("Missing folder")?;
    let mut f = tempfile::NamedTempFile::new_in(dir)?;
    f.write_all(bytes)?;
    f.as_file().sync_all()?;
    f.persist(path)?;
    File::open(dir)?.sync_all()?;
    Ok(())
}

pub struct Guard(File);

impl Drop for Guard {
    fn drop(&mut self) {
        // A concurrent fork may briefly retain the same file description.
        // Closing our descriptor alone would then leave the lock held.
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

/// Let one operation at a time change or measure a checkout. `home` is the
/// data folder.
pub fn lock(home: &Path, checkout: &Path) -> Result<Guard> {
    let locks = home.join("checkout-locks");
    fs::create_dir_all(&locks)?;
    let lock = File::create(locks.join(hash(checkout.as_os_str().as_encoded_bytes())))?;
    // Acquire before opening a Store transaction. Serialize normal overlaps
    // with an automatic refresh instead of spuriously rejecting the write.
    fs2::FileExt::lock_exclusive(&lock).context("Cannot lock this checkout")?;
    Ok(Guard(lock))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn commit(root: &Path, msg: &str) -> Result<()> {
        git(
            root,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--quiet",
                "--no-gpg-sign",
                "-m",
                msg,
            ],
        )?;
        Ok(())
    }

    #[test]
    fn fast_git_metadata_matches_git_across_branches_packed_refs_worktrees_and_unborn() -> Result<()>
    {
        let sandbox = tempfile::tempdir()?;
        let root = sandbox.path().canonicalize()?;
        let repo = root.join("repo");
        fs::create_dir(&repo)?;
        git(&repo, &["init", "--quiet"])?;

        // Unborn branch: fast path falls back to git and returns the same error.
        assert_eq!(head_and_branch_fast(&repo), None);
        assert!(branch(&repo).is_err());

        fs::write(repo.join("a.txt"), "hello\n")?;
        git(&repo, &["add", "."])?;
        commit(&repo, "init")?;

        let check_matches = |dir: &Path| -> Result<()> {
            let expected_head = String::from_utf8(git(dir, &["rev-parse", "--verify", "HEAD"])?)?
                .trim()
                .to_owned();
            let expected_branch =
                String::from_utf8(git(dir, &["rev-parse", "--symbolic-full-name", "HEAD"])?)?
                    .trim()
                    .to_owned();
            let expected_git_dir = PathBuf::from(
                String::from_utf8(git(dir, &["rev-parse", "--absolute-git-dir"])?)?.trim(),
            );
            assert_eq!(
                head_and_branch(dir)?,
                (expected_head.clone(), expected_branch.clone())
            );
            assert_eq!(branch(dir)?, expected_branch);
            assert_eq!(git_dir(dir)?, expected_git_dir);
            Ok(())
        };

        // Regular branch
        assert!(head_and_branch_fast(&repo).is_some());
        check_matches(&repo)?;

        // Symlinked path to repo
        let link = root.join("repo-link");
        symlink(&repo, &link)?;
        assert!(head_and_branch_fast(&link).is_some());
        check_matches(&link)?;

        // Subdirectory fallback
        let sub = repo.join("nested");
        fs::create_dir(&sub)?;
        assert_eq!(head_and_branch_fast(&sub), None);
        check_matches(&sub)?;

        // Detached HEAD
        git(&repo, &["checkout", "--quiet", "--detach", "HEAD"])?;
        assert!(head_and_branch_fast(&repo).is_some());
        check_matches(&repo)?;

        // Packed ref on nested branch name
        git(&repo, &["checkout", "--quiet", "-b", "perf/round-4"])?;
        git(&repo, &["pack-refs", "--all"])?;
        assert!(head_and_branch_fast(&repo).is_some());
        check_matches(&repo)?;

        // Git worktree (.git file + commondir)
        let wt = root.join("wt");
        git(
            &repo,
            &[
                "worktree",
                "add",
                "--quiet",
                "-b",
                "wt/branch",
                wt.to_str().unwrap(),
            ],
        )?;
        assert!(head_and_branch_fast(&wt).is_some());
        check_matches(&wt)?;
        git(&repo, &["pack-refs", "--all"])?;
        assert!(head_and_branch_fast(&wt).is_some());
        check_matches(&wt)?;

        Ok(())
    }

    #[test]
    fn trees_pair_matches_tree_with_hardlinks_edits_and_symlinks() -> Result<()> {
        let sandbox = tempfile::tempdir()?;
        let a = sandbox.path().join("a");
        let b = sandbox.path().join("b");
        fs::create_dir_all(a.join("sub"))?;
        fs::create_dir_all(b.join("sub"))?;
        for i in 0..24 {
            let name = format!("sub/f{i}.txt");
            fs::write(a.join(&name), format!("shared-{i}\n"))?;
            fs::hard_link(a.join(&name), b.join(&name))?;
        }
        fs::write(a.join("changed.txt"), "before\n")?;
        fs::write(b.join("changed.txt"), "after\n")?;
        fs::write(a.join("removed.txt"), "gone\n")?;
        fs::write(b.join("added.txt"), "new\n")?;
        fs::set_permissions(b.join("added.txt"), fs::Permissions::from_mode(0o755))?;
        symlink("changed.txt", a.join("sym"))?;
        symlink("added.txt", b.join("sym"))?;

        let (ta, tb) = trees_pair(&a, &b)?;
        assert_eq!(ta, tree(&a)?);
        assert_eq!(tb, tree(&b)?);
        Ok(())
    }
}
