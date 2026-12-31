//! Read and measure a checkout, and hold it while an operation changes it.
use crate::{logs::process::LoggedCommand, source};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{ErrorKind, Write},
    os::unix::fs::PermissionsExt,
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

pub fn branch(at: &Path) -> Result<String> {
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
