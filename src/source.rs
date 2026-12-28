//! Capture on-disk files, including uncommitted changes, without using the
//! original index as a staging area. A build gets its own disposable copy.
use crate::logs::process::LoggedCommand;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read},
    os::unix::fs::{MetadataExt, PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::Command,
};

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

#[derive(Serialize, PartialEq, Debug)]
pub struct Manifest {
    pub head: String,
    pub index: String,
    files: BTreeMap<PathBuf, String>,
    /// Folders that belong to another repository. The preview reads their
    /// files. A design must not change them.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    submodules: BTreeSet<PathBuf>,
}

impl Manifest {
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

fn stamp(root: &Path) -> Result<(String, String, BTreeSet<PathBuf>)> {
    let head = String::from_utf8(git(root, &["rev-parse", "--verify", "HEAD"])?)?;
    let staged = git(root, &["ls-files", "--stage", "-z"])?;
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
    let index = format!("{:x}", Sha256::digest(&staged));
    Ok((head.trim().into(), index, submodules))
}

pub fn submodules(root: &Path) -> Result<BTreeSet<PathBuf>> {
    Ok(stamp(root)?.2)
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
        match fs::symlink_metadata(root.join(&path)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {} // unstaged deletion
            Err(e) => return Err(e.into()),
            Ok(meta) if !meta.is_dir() => files.push(path),
            Ok(_) if raw.ends_with(b"/") || !root.join(&path).join(".git").exists() => {}
            Ok(_) => list(root, &path, files)
                .with_context(|| format!("Reading submodule {}", path.display()))?,
        }
    }
    Ok(())
}

/// Reject a design that changes a submodule. `manifest` is the stored record
/// of the source that the design started from.
pub fn check_submodules(manifest: &Path, base: &Path, result: &Path) -> Result<()> {
    #[derive(Deserialize)]
    struct Stored {
        #[serde(default)]
        submodules: BTreeSet<PathBuf>,
    }
    let stored: Stored = serde_json::from_slice(&fs::read(manifest)?)?;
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

pub fn digest(path: &Path) -> Result<String> {
    let mut sha = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut sha)?;
    Ok(format!("{:x}", sha.finalize()))
}

pub(crate) fn same_bytes(a: &Path, b: &Path) -> Result<bool> {
    let mut fa = fs::File::open(a)?;
    let mut fb = fs::File::open(b)?;
    let mut ba = [0u8; 64 * 1024];
    let mut bb = [0u8; 64 * 1024];
    loop {
        let na = fa.read(&mut ba)?;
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
}

pub(crate) fn check_path(path: &Path) -> Result<()> {
    for component in path.components() {
        let std::path::Component::Normal(name) = component else {
            bail!("Unsafe path {}", path.display())
        };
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
    }
    Ok(())
}

fn copy_entry(root: &Path, path: &Path, to: Option<&Path>, fingerprint: bool) -> Result<String> {
    check_path(path)?;
    let source = root.join(path);
    let meta = fs::symlink_metadata(&source)?;
    let target = to.map(|dir| dir.join(path));
    if let Some(target) = &target {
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
        return Ok(format!("link:{}", link.display()));
    }
    ensure!(
        meta.is_file() && (!fingerprint || source.canonicalize()? == source),
        "Expected a regular file: {}",
        source.display()
    );
    let file = if let Some(target) = target {
        independent_copy(&source, &target)?;
        if !fingerprint {
            return Ok(String::new());
        }
        target
    } else {
        source
    };
    Ok(format!(
        "{:o}:{}",
        meta.permissions().mode() & 0o777,
        digest(&file)?
    ))
}

pub fn scan(root: &Path, dest: Option<&Path>) -> Result<Manifest> {
    let before = stamp(root)?;
    let mut paths = Vec::new();
    list(root, Path::new(""), &mut paths)?;
    // During a merge conflict Git lists each version of a file.
    paths.sort_unstable();
    paths.dedup();
    let mut files = BTreeMap::new();
    for path in paths {
        let hash = copy_entry(root, &path, dest, true)
            .with_context(|| format!("Capturing {}", path.display()))?;
        files.insert(path, hash);
    }
    ensure!(
        before == stamp(root)?,
        "Git base or index moved during capture. Retry."
    );
    let (head, index, submodules) = before;
    Ok(Manifest {
        head,
        index,
        files,
        submodules,
    })
}

pub fn inspect(root: &Path) -> Result<Manifest> {
    scan(root, None)
}

pub fn capture(root: &Path, dest: &Path) -> Result<Manifest> {
    let top = String::from_utf8(git(root, &["rev-parse", "--show-toplevel"])?)?;
    ensure!(
        Path::new(top.trim_end()) == root,
        "Select a Git checkout root"
    );
    ensure!(
        !dest.starts_with(root),
        "Place DESIGN_HOME outside the checkout"
    );
    fs::create_dir(dest)?;
    let snapshot = scan(root, Some(dest))?;
    verify(root, &snapshot)?;
    Ok(snapshot)
}

pub fn verify(root: &Path, snapshot: &Manifest) -> Result<()> {
    ensure!(
        scan(root, None)? == *snapshot,
        "Working files, HEAD or staging changed during capture. Retry."
    );
    Ok(())
}

// Writable copies must always own their inodes. Prefer copy-on-write where
// supported and fall back to a normal copy on ext4 and across filesystems.
pub(crate) fn independent_copy(from: &Path, to: &Path) -> Result<()> {
    #[cfg(target_os = "linux")]
    if fs::metadata(from)?.len() >= 65536 {
        use std::os::fd::AsRawFd;
        let src = fs::File::open(from)?;
        let dst = fs::File::create_new(to)?;
        // Both descriptors are held open throughout the ioctl.
        if unsafe { libc::ioctl(dst.as_raw_fd(), libc::FICLONE, src.as_raw_fd()) } == 0 {
            dst.set_permissions(src.metadata()?.permissions())?;
            return Ok(());
        }
    }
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
    fn visit(
        root: &Path,
        rel: &Path,
        to: &Path,
        scope: Option<&crate::scope::Scope>,
        live: bool,
    ) -> Result<()> {
        fs::create_dir(to.join(rel))?;
        for entry in fs::read_dir(root.join(rel))? {
            let entry = entry?;
            let path = rel.join(entry.file_name());
            if scope.is_some_and(|s| !s.includes(&path)) {
                continue;
            }
            check_path(&path)?;
            let copied = entry.file_type().map_err(Into::into).and_then(|kind| {
                if kind.is_dir() {
                    visit(root, &path, to, scope, live)
                } else {
                    copy_entry(root, &path, Some(to), false).map(drop)
                }
            });
            if let Err(error) = copied
                && !(live && gone(&root.join(&path)))
            {
                return Err(error);
            }
        }
        Ok(())
    }
    fn gone(path: &Path) -> bool {
        matches!(path.symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound)
    }
    visit(&from.canonicalize()?, Path::new(""), to, scope, live)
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
    fn visit(
        draft: &Path,
        parent: &Path,
        to: &Path,
        rel: &Path,
        scope: Option<&crate::scope::Scope>,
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
            let path = rel.join(file);
            check_path(&path)?;
            let retained = scope.is_some_and(|s| !s.includes(&path));
            let root = if retained { parent } else { draft };
            let source = root.join(&path);
            let meta = source.symlink_metadata()?;
            if meta.is_dir() {
                visit(draft, parent, to, &path, scope)?;
                continue;
            }
            let original = parent.join(&path);
            let target = to.join(&path);
            if meta.is_file()
                && (retained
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
                continue;
            }
            copy_entry(root, &path, Some(to), false)?;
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
    visit(draft, parent, dest, Path::new(""), scope)
}

// A remote job may be running while an agent continues editing a draft.
// Compare the exact files and modes against the sealed attempt before review.
pub fn verify_projection(
    draft: &Path,
    snapshot: &Path,
    scope: Option<&crate::scope::Scope>,
) -> Result<()> {
    fn check(
        draft: &Path,
        snapshot: &Path,
        relative: &Path,
        scope: Option<&crate::scope::Scope>,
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
                check(draft, snapshot, &path, scope)?;
            } else {
                ensure!(
                    copy_entry(draft, &path, None, true)?
                        == copy_entry(snapshot, &path, None, true)?,
                    "Draft changed during the server build"
                );
            }
        }
        Ok(())
    }
    check(draft, snapshot, Path::new(""), scope)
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
    let mut names = BTreeSet::new();
    for dir in [base.join(rel), candidate.join(rel)] {
        if dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            for entry in fs::read_dir(&dir)? {
                names.insert(entry?.file_name());
            }
        }
    }
    for name in names {
        let path = rel.join(name);
        let a_path = base.join(&path);
        let b_path = candidate.join(&path);
        let a = fs::symlink_metadata(&a_path).ok();
        let b = fs::symlink_metadata(&b_path).ok();
        match (a, b) {
            (Some(ma), Some(mb)) => {
                if ma.is_dir() && mb.is_dir() {
                    diff_paths(base, candidate, &path, out)?;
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
                        || (ma.permissions().mode() & 0o100) != (mb.permissions().mode() & 0o100)
                        || !same_bytes(&a_path, &b_path)?
                    {
                        out.push(path);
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
        independent_copy(&src, &dst)?;
    }
    Ok(())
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
    let scratch = tempfile::tempdir()?;
    let git_dir = scratch.path().join("git");
    let tree_a = scratch.path().join("a");
    let tree_b = scratch.path().join("b");
    fs::create_dir(&git_dir)?;
    fs::create_dir(&tree_a)?;
    fs::create_dir(&tree_b)?;
    for rel in &changed {
        stage_diff_entry(base, &tree_a, rel)?;
        stage_diff_entry(candidate, &tree_b, rel)?;
    }
    git(&git_dir, &["init", "--quiet", "--bare"])?;
    let run = |tree: &Path, args: &[&str]| -> Result<Vec<u8>> {
        let out = Command::new("git")
            .current_dir(tree)
            .env("GIT_DIR", &git_dir)
            .env("GIT_WORK_TREE", tree)
            .env_remove("GIT_INDEX_FILE")
            .args(args)
            .logged_output(args[0])?;
        ensure!(
            out.status.success(),
            "Cannot compute patch: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(out.stdout)
    };
    run(&tree_a, &["add", "--force", "--all", "--", "."])?;
    let tree = String::from_utf8(run(&tree_a, &["write-tree"])?)?;
    // Reset the private index so matching file timestamps cannot hide an edit.
    run(&tree_b, &["read-tree", "--empty"])?;
    run(&tree_b, &["add", "--force", "--all", "--", "."])?;
    let patch = run(
        &tree_b,
        &[
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--binary",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            tree.trim(),
            "--",
        ],
    )?;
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
}
