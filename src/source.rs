//! Capture on-disk files, including uncommitted changes, without using the
//! original index as a staging area. A build gets its own disposable copy.
use crate::logs::process::LoggedCommand;
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs, io,
    os::unix::fs::{PermissionsExt, symlink},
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
}

impl Manifest {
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

fn stamp(root: &Path) -> Result<(String, String)> {
    let head = String::from_utf8(git(root, &["rev-parse", "--verify", "HEAD"])?)?;
    let staged = git(root, &["ls-files", "--stage", "-z"])?;
    Ok((head.trim().into(), format!("{:x}", Sha256::digest(staged))))
}

fn digest(path: &Path) -> Result<String> {
    let mut sha = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut sha)?;
    Ok(format!("{:x}", sha.finalize()))
}

fn check_path(path: &Path) -> Result<()> {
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

fn copy_entry(root: &Path, path: &Path, to: Option<&Path>) -> Result<String> {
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
        meta.is_file() && source.canonicalize()? == source,
        "Expected a regular file: {}",
        source.display()
    );
    let file = if let Some(target) = target {
        fs::copy(&source, &target)?;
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
    let (head, index) = stamp(root)?;
    let files = git(
        root,
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ],
    )?;
    let mut entries = BTreeMap::new();
    for raw in files.split(|&v| v == 0).filter(|v| !v.is_empty()) {
        let path = Path::new(std::str::from_utf8(raw).context("Non-UTF8 path in checkout")?);
        match fs::symlink_metadata(root.join(path)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue, // unstaged deletion
            Err(e) => return Err(e.into()),
            Ok(_) => {}
        }
        let hash = copy_entry(root, path, dest)
            .with_context(|| format!("Capturing {}", path.display()))?;
        entries.insert(path.to_owned(), hash);
    }
    ensure!(
        (head.clone(), index.clone()) == stamp(root)?,
        "Git base or index moved during capture. Retry."
    );
    Ok(Manifest {
        head,
        index,
        files: entries,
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

pub fn copy_tree(from: &Path, to: &Path) -> Result<()> {
    fn visit(root: &Path, rel: &Path, to: &Path) -> Result<()> {
        fs::create_dir(to.join(rel))?;
        for entry in fs::read_dir(root.join(rel))? {
            let entry = entry?;
            let path = rel.join(entry.file_name());
            check_path(&path)?;
            if entry.file_type()?.is_dir() {
                visit(root, &path, to)?;
            } else {
                copy_entry(root, &path, Some(to))?;
            }
        }
        Ok(())
    }
    visit(&from.canonicalize()?, Path::new(""), to)
}

// A remote job may be running while an agent continues editing a draft.
// Compare the exact files and modes against the sealed attempt before review.
pub fn verify_tree(draft: &Path, snapshot: &Path) -> Result<()> {
    fn check(draft: &Path, snapshot: &Path, relative: &Path) -> Result<()> {
        let names = |path: &Path| {
            fs::read_dir(path.join(relative))?
                .map(|entry| entry.map(|e| e.file_name()))
                .collect::<io::Result<std::collections::BTreeSet<_>>>()
        };
        let files = names(snapshot)?;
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
                check(draft, snapshot, &path)?;
            } else {
                ensure!(
                    copy_entry(draft, &path, None)? == copy_entry(snapshot, &path, None)?,
                    "Draft changed during the server build"
                );
            }
        }
        Ok(())
    }
    check(draft, snapshot, Path::new(""))
}

/// Compute a checkout-relative binary patch without touching any user Git
/// object store or staging area. Both trees are synthetic and short lived.
pub fn diff(base: &Path, candidate: &Path, file: &Path) -> Result<()> {
    let scratch = tempfile::tempdir()?;
    git(scratch.path(), &["init", "--quiet", "--bare"])?;
    let run = |tree: &Path, args: &[&str]| -> Result<Vec<u8>> {
        let out = Command::new("git")
            .current_dir(tree)
            .env("GIT_DIR", scratch.path())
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
    run(base, &["add", "--force", "--all", "--", "."])?;
    let tree = String::from_utf8(run(base, &["write-tree"])?)?;
    // Reset the private index so matching file timestamps cannot hide an edit.
    run(candidate, &["read-tree", "--empty"])?;
    run(candidate, &["add", "--force", "--all", "--", "."])?;
    let patch = run(
        candidate,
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
