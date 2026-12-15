//! A delivery is pinned to one reviewed attempt. Its patch is a diff from the
//! captured working tree, never from the user's index. Only the reviewer can
//! write the checkout. The coding agent can also take the patch to its host.
use crate::logs::process::{JobOutput, LoggedCommand, ProcessLog};
use crate::{
    model::{Revision, Task, arg, id},
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{ErrorKind, Write},
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

type Tree = BTreeMap<String, String>;

fn hash(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn digest(file: &Path) -> Result<String> {
    let mut sha = Sha256::new();
    std::io::copy(&mut File::open(file)?, &mut sha)?;
    Ok(format!("{:x}", sha.finalize()))
}

fn validate_path(path: &str) -> Result<()> {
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
fn entry(path: &Path) -> Result<Option<String>> {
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
        digest(path)?
    )))
}

fn tree(root: &Path) -> Result<Tree> {
    fn visit(root: &Path, dir: &Path, files: &mut Tree) -> Result<()> {
        for item in fs::read_dir(dir)? {
            let item = item?;
            let path = item.path();
            let rel = path
                .strip_prefix(root)?
                .to_str()
                .context("Non-UTF8 path in patch")?;
            validate_path(rel)?;
            if item.file_type()?.is_dir() {
                visit(root, &path, files)?;
            } else {
                files.insert(
                    rel.into(),
                    entry(&path)?.context("Missing file in snapshot")?,
                );
            }
        }
        Ok(())
    }
    let mut files = Tree::new();
    visit(root, root, &mut files)?;
    Ok(files)
}

fn tree_hash(files: &Tree) -> Result<String> {
    Ok(hash(serde_json::to_vec(files)?))
}

fn git(at: &Path, args: &[&str]) -> Result<Vec<u8>> {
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

fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().context("Missing delivery directory")?;
    let mut f = tempfile::NamedTempFile::new_in(dir)?;
    f.write_all(bytes)?;
    f.as_file().sync_all()?;
    f.persist(path)?;
    File::open(dir)?.sync_all()?;
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    path: String,
    kind: String,
    before: Option<String>,
    after: Option<String>,
}

fn changes(before: &Tree, after: &Tree) -> Vec<Change> {
    before
        .keys()
        .chain(after.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|&p| before.get(p) != after.get(p))
        .map(|p| Change {
            path: p.clone(),
            kind: (if !before.contains_key(p) {
                "added"
            } else if !after.contains_key(p) {
                "deleted"
            } else {
                "modified"
            })
            .into(),
            before: before.get(p).cloned(),
            after: after.get(p).cloned(),
        })
        .collect()
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    task_id: String,
    revision_id: String,
    baseline_id: String,
    attempt: String,
    patch_id: String,
    head: String,
    index: String,
    branch: String,
    destination: PathBuf,
    design_hash: String,
    before: String,
    after: String,
    files: Vec<Change>,
    status: String,
    checks: Vec<Value>,
    #[serde(default)]
    verification_scope: Option<String>,
    operation_id: Option<String>,
    attribution: Value,
}

struct Inputs {
    dir: PathBuf,
    base: PathBuf,
    result: PathBuf,
}

impl Inputs {
    fn new(store: &Store, task: &Task, revision: &Revision, patch_id: &str) -> Result<Self> {
        ensure!(
            patch_id.len() == 64 && patch_id.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid patch ID"
        );
        Ok(Self {
            dir: store.root(task).join("deliveries").join(patch_id),
            base: store.snapshot(task, &task.revisions[0]),
            result: store.snapshot(task, revision),
        })
    }

    fn save(&self, plan: &Plan) -> Result<()> {
        atomic(&self.dir.join("operation.json"), &serde_json::to_vec(plan)?)
    }

    fn load(store: &Store, task: &Task, input: &Value) -> Result<(Self, Plan)> {
        let patch_id = arg(input, "patchId")?;
        let inputs = Self::new(store, task, &task.revisions[0], patch_id)?;
        let plan: Plan = serde_json::from_slice(
            &fs::read(inputs.dir.join("operation.json")).context("Unknown patch for this task")?,
        )?;
        ensure!(
            plan.task_id == task.id
                && plan.patch_id == patch_id
                && input["revisionId"]
                    .as_str()
                    .is_none_or(|r| r == plan.revision_id),
            "Patch belongs to a different revision"
        );
        let revision = task.revision(&plan.revision_id)?;
        let mut paths = Self::new(store, task, revision, patch_id)?;
        paths.base = store.snapshot(task, task.revision(&plan.baseline_id)?);
        Ok((paths, plan))
    }

    fn validate(&self, plan: &Plan) -> Result<()> {
        ensure!(
            tree_hash(&tree(&self.base)?)? == plan.before
                && tree_hash(&tree(&self.result)?)? == plan.after
                && digest(&self.dir.join("design.patch"))? == plan.design_hash,
            "The reviewed source, base or patch changed. Review a new revision."
        );
        Ok(())
    }
}

fn reviewed<'a>(store: &Store, task: &'a Task, rid: &str) -> Result<&'a Revision> {
    if let Some(replacement) = task.reconciliation["supersededBy"].as_str() {
        bail!(
            "This pending patch was superseded by {replacement} in task {}",
            arg(&task.reconciliation, "ownerId")?
        );
    }
    let r = task.revision(rid)?;
    ensure!(
        task.locked_id.as_deref() == Some(rid) && !r.superseded,
        "Lock the current design before preparing a patch"
    );
    ensure!(
        r.status == "ready" && r.id != task.revisions[0].id,
        "This revision is not ready"
    );
    let obs = r
        .observations
        .iter()
        .find(|o| Some(&o.id) == r.review.as_ref() && Some(&o.attempt) == r.attempt.as_ref())
        .context("The review does not match the current build")?;
    store.image(task, obs)?;
    if let Some(oid) = &r.screen_review {
        let evidence = r
            .observations
            .iter()
            .find(|o| &o.id == oid && Some(&o.attempt) == r.attempt.as_ref())
            .context("The screen review does not match the current build")?;
        store.image(task, evidence)?;
    }
    for case in task
        .cases
        .iter()
        .filter(|case| case.required && case.status == "ready")
    {
        let obs = r
            .observations
            .iter()
            .find(|o| {
                Some(&o.id) == case.observation_id.as_ref()
                    && Some(&o.attempt) == r.attempt.as_ref()
                    && o.context.get("caseId").and_then(Value::as_str) == Some(case.id.as_str())
            })
            .with_context(|| format!("Review {} again on this revision", case.title))?;
        store
            .image(task, obs)
            .with_context(|| format!("Missing visual evidence for {}", case.title))?;
    }
    Ok(r)
}

fn prepare(store: &Store, task: &Task, input: &Value) -> Result<(Inputs, Plan)> {
    let rid = input["revisionId"]
        .as_str()
        .or(task.locked_id.as_deref())
        .context("Choose a locked revision")?;
    let r = reviewed(store, task, rid)?;
    let attempt = r.attempt.as_deref().context("No reviewed build")?;
    let original = store.root(task).join(attempt).join("changes.patch");
    let design_hash = digest(&original)?;
    let patch_id = hash(serde_json::to_vec(&(
        &task.id,
        rid,
        attempt,
        &task.head,
        &task.index,
        &task.branch,
        &design_hash,
    ))?);
    let paths = Inputs::new(store, task, r, &patch_id)?;
    let attribution = json!({"include":input["include"],"exclude":input["exclude"],"taskEdits":input["taskEdits"],"featureFiles":input["featureFiles"]});
    if paths.dir.join("operation.json").is_file() {
        let (_, mut plan) = Inputs::load(store, task, &json!({"patchId":patch_id}))?;
        if attribution
            .as_object()
            .unwrap()
            .values()
            .any(|v| !v.is_null())
        {
            plan.attribution = attribution;
            paths.save(&plan)?;
        }
        return Ok((paths, plan));
    }
    let before = tree(&paths.base)?;
    let after = tree(&paths.result)?;
    let files = changes(&before, &after);
    ensure!(!files.is_empty(), "This design has no changes");
    for file in &files {
        ensure!(
            !file
                .before
                .iter()
                .chain(file.after.iter())
                .any(|s| s.starts_with("link:")),
            "Delivery cannot change symbolic links: {}",
            file.path
        );
        if let (Some(a), Some(b)) = (&file.before, &file.after) {
            let mode = |stamp: &str| u32::from_str_radix(stamp.split_once(':').unwrap().0, 8);
            ensure!(
                (mode(a)? ^ mode(b)?) & !0o111 == 0,
                "Git cannot represent the permission change in {}. Preserve the original read/write bits.",
                file.path
            );
        }
    }
    fs::create_dir_all(&paths.dir)?;
    let patch = paths.dir.join("design.patch");
    source::diff(&paths.base, &paths.result, &patch)?;
    ensure!(
        digest(&patch)? == design_hash,
        "This source no longer matches the reviewed patch"
    );
    let plan = Plan {
        task_id: task.id.clone(),
        revision_id: r.id.clone(),
        baseline_id: task.revisions[0].id.clone(),
        attempt: attempt.into(),
        patch_id,
        head: task.head.clone(),
        index: task.index.clone(),
        branch: if task.standalone {
            String::new()
        } else if task.branch.is_empty() {
            branch(&task.checkout)?
        } else {
            task.branch.clone()
        },
        destination: task.checkout.clone(),
        design_hash,
        before: tree_hash(&before)?,
        after: tree_hash(&after)?,
        files,
        status: "prepared".into(),
        checks: vec![],
        verification_scope: None,
        operation_id: None,
        attribution,
    };
    paths.save(&plan)?;
    Ok((paths, plan))
}

// Called with the checkout lock and both task rows held. The same
// deterministic patch ID is reused if acceptance loses its acknowledgement.
pub(crate) fn combined_patch(store: &Store, task: &Task) -> Result<String> {
    let (paths, plan) = prepare(store, task, &json!({}))?;
    paths.validate(&plan)?;
    ensure!(
        position(&plan)?.0 == Position::Before,
        "The combined delivery target changed"
    );
    Ok(plan.patch_id)
}

// Full feature attribution is deliberately separate from the shippable patch.
// A dirty path is not a task edit until the caller supplies history or resolves
// ownership. Only materialize the affected subset of HEAD to keep Git untouched.
fn dirty_paths(plan: &Plan, base: &Path) -> Result<BTreeSet<String>> {
    let private = tempfile::tempdir()?;
    let common = String::from_utf8(git(
        &plan.destination,
        &["rev-parse", "--absolute-git-dir"],
    )?)?;
    let run = |args: &[&str]| -> Result<Vec<u8>> {
        let output = Command::new("git")
            .current_dir(base)
            .env("GIT_DIR", common.trim())
            .env("GIT_INDEX_FILE", private.path().join("index"))
            .env("GIT_WORK_TREE", base)
            .args(["--no-optional-locks", "-c", "core.fsmonitor=false"])
            .args(args)
            .logged_output(args[0])?;
        ensure!(
            output.status.success(),
            "The original feature base is unavailable"
        );
        Ok(output.stdout)
    };
    run(&["read-tree", &plan.head])?;
    let mut names = run(&[
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--name-only",
        "-z",
    ])?;
    names.extend_from_slice(&run(&["ls-files", "--others", "-z"])?);
    let mut result = BTreeSet::new();
    for path in names.split(|&v| v == 0).filter(|v| !v.is_empty()) {
        let p = std::str::from_utf8(path)?;
        validate_path(p)?;
        result.insert(p.to_owned());
    }
    Ok(result)
}

fn materialize(path: &Path, data: &[u8], executable: bool) -> Result<()> {
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(path, data)?;
    fs::set_permissions(
        path,
        fs::Permissions::from_mode(if executable { 0o700 } else { 0o600 }),
    )?;
    Ok(())
}

fn as_set(v: &Value) -> Result<BTreeSet<String>> {
    if v.is_null() {
        return Ok(BTreeSet::new());
    }
    Ok(serde_json::from_value(v.clone())?)
}

fn replay_edit(body: &mut String, before: &str, after: &str) -> Result<()> {
    ensure!(
        !before.is_empty() && body.matches(before).count() == 1,
        "Edit does not have a unique match"
    );
    *body = body.replacen(before, after, 1);
    Ok(())
}

// When the implementation changed a single span, retain the same change in
// the reconstructed task file without carrying unrelated same-line edits.
fn replay_design(body: &mut String, old: &str, new: &str) -> Result<()> {
    if old == new {
        return Ok(());
    }
    if *body == old {
        *body = new.into();
        return Ok(());
    }
    let n: usize = old
        .chars()
        .zip(new.chars())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum();
    let m: usize = old[n..]
        .chars()
        .rev()
        .zip(new[n..].chars().rev())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum();
    replay_edit(body, &old[n..old.len() - m], &new[n..new.len() - m])
}

fn feature(plan: &Plan, paths: &Inputs) -> Result<(String, Vec<String>, String)> {
    let work = tempfile::tempdir()?;
    let h = work.path().join("head");
    let f = work.path().join("feature");
    fs::create_dir(&h)?;
    fs::create_dir(&f)?;
    let patch = work.path().join("feature.patch");
    if plan.branch.is_empty() {
        source::diff(&h, &paths.result, &patch)?;
        return Ok((fs::read_to_string(patch)?, vec![], String::new()));
    }
    let dirty = dirty_paths(plan, &paths.base)?;
    let include = as_set(&plan.attribution["include"])?;
    let exclude = as_set(&plan.attribution["exclude"])?;
    ensure!(
        include.is_disjoint(&exclude),
        "A file cannot be both included and excluded"
    );
    let mut disputed = Vec::new();
    let mut paths_to_show = dirty.clone();
    paths_to_show.extend(plan.files.iter().map(|c| c.path.clone()));
    let proposed = work.path().join("unfinished");
    fs::create_dir(&proposed)?;
    for path in paths_to_show {
        validate_path(&path)?;
        let current = paths.base.join(&path);
        let final_file = paths.result.join(&path);
        let obj = format!("{}:{}", plan.head, path);
        let mode = git(
            &plan.destination,
            &[
                "--literal-pathspecs",
                "ls-tree",
                "-z",
                &plan.head,
                "--",
                &path,
            ],
        )?;
        let origin = if mode.starts_with(b"100") {
            let bytes = git(&plan.destination, &["cat-file", "blob", &obj])?;
            materialize(&h.join(&path), &bytes, mode.starts_with(b"100755"))?;
            Some(bytes)
        } else {
            ensure!(mode.is_empty(), "Cannot attribute non-file path {path}");
            None
        };
        let write_snapshot = |from: &Path, destination: &Path| -> Result<()> {
            match fs::symlink_metadata(from) {
                Ok(m) => {
                    ensure!(m.is_file(), "Cannot attribute link {path}");
                    materialize(
                        &destination.join(&path),
                        &fs::read(from)?,
                        m.permissions().mode() & 0o111 != 0,
                    )?;
                }
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            Ok(())
        };
        write_snapshot(&current, &proposed)?;
        if !dirty.contains(&path) || include.contains(&path) {
            write_snapshot(&final_file, &f)?;
            continue;
        }
        if let Some(exact) = plan.attribution["featureFiles"].get(&path) {
            if !exact.is_null() {
                materialize(
                    &f.join(&path),
                    exact
                        .as_str()
                        .context("Expected full task-owned file contents")?
                        .as_bytes(),
                    mode.starts_with(b"100755"),
                )?;
            }
            continue;
        }
        let history = plan.attribution["taskEdits"]
            .get(&path)
            .and_then(|e| e.as_array());
        let attributed = history.is_some() || exclude.contains(&path);
        let design = plan.files.iter().any(|c| c.path == path);
        if !attributed {
            disputed.push(path.clone());
        }
        let reconstructed = (|| -> Result<Option<Vec<u8>>> {
            if !design && history.is_none() {
                return Ok(origin.clone());
            }
            let mut body = String::from_utf8(origin.clone().context("The file is new")?)?;
            if let Some(edits) = history {
                for edit in edits {
                    replay_edit(
                        &mut body,
                        arg(edit, "before")?,
                        edit["after"].as_str().context("Missing replacement")?,
                    )?;
                }
            }
            if design {
                replay_design(
                    &mut body,
                    &fs::read_to_string(&current)?,
                    &fs::read_to_string(&final_file)?,
                )?;
            }
            Ok(Some(body.into_bytes()))
        })();
        match reconstructed {
            Ok(Some(bytes)) => materialize(&f.join(&path), &bytes, mode.starts_with(b"100755"))?,
            Ok(None) => {}
            Err(_) => {
                if attributed {
                    disputed.push(path.clone());
                }
                write_snapshot(&final_file, &f)?;
            }
        }
    }
    let difference = |base: &Path, result: &Path| -> Result<String> {
        if tree(base)? == tree(result)? {
            return Ok(String::new());
        }
        source::diff(base, result, &patch)?;
        Ok(fs::read_to_string(&patch)?)
    };
    Ok((difference(&h, &f)?, disputed, difference(&h, &proposed)?))
}

fn check(name: &str, status: &str, detail: &str) -> Value {
    json!({"name":name,"status":status,"detail":detail})
}

// A new ignore rule could hide a file after a successful physical write.
// Check the proposed files against the target index and the replayed rules
// before changing the checkout.
fn ignored_inputs(plan: &Plan, work: &Path) -> Result<()> {
    if plan.branch.is_empty() {
        return Ok(());
    }
    let common = String::from_utf8(git(
        &plan.destination,
        &["rev-parse", "--absolute-git-dir"],
    )?)?;
    let output = Command::new("git")
        .current_dir(work)
        .env("GIT_DIR", common.trim())
        .env("GIT_WORK_TREE", work)
        .env_remove("GIT_INDEX_FILE")
        .args([
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
        ])
        .logged_output("ls-files")?;
    ensure!(
        output.status.success(),
        "Cannot check ignored delivery files"
    );
    ensure!(
        output.stdout.is_empty(),
        "Proposed files would be ignored by Git: {}",
        String::from_utf8_lossy(&output.stdout).replace('\0', " ")
    );
    Ok(())
}

fn replay(paths: &Inputs, work: &Path) -> Result<()> {
    source::copy_tree(&paths.base, work)?;
    let result = Command::new("git")
        .current_dir(work)
        .env("GIT_CEILING_DIRECTORIES", work.parent().unwrap())
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .args(["apply", "--no-index", "--binary", "--whitespace=nowarn"])
        .arg(paths.dir.join("design.patch"))
        .logged_output("apply")?;
    ensure!(
        result.status.success(),
        "Patch does not replay: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    // Git stores only the executable bit. Delivery additionally guards the
    // complete mode, including changes by an editor or a different umask.
    let git_view = |root: &Path| -> Result<Tree> {
        let mut files = tree(root)?;
        for stamp in files.values_mut() {
            if let Some((mode, hash)) = stamp.split_once(':')
                && mode != "link"
            {
                *stamp = format!("{}:{}", u32::from_str_radix(mode, 8)? & 0o100, hash);
            }
        }
        Ok(files)
    };
    ensure!(
        git_view(work)? == git_view(&paths.result)?,
        "Replayed patch differs from the reviewed snapshot"
    );
    Ok(())
}

fn execute(dir: &Path, command: &[String], log: &Path, execution: &str, plan: &Plan) -> Result<()> {
    let program = command
        .first()
        .filter(|s| !s.is_empty())
        .context("Empty verification command")?;
    let output = JobOutput::open(log)?;
    let attempt = id();
    let mut cmd = match execution {
        "container" => crate::container::check_command(dir, command, &attempt)?,
        "native" => {
            let mut cmd = Command::new(program);
            cmd.env_clear();
            for key in ["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"] {
                if let Some(value) = std::env::var_os(key) {
                    cmd.env(key, value);
                }
            }
            cmd.current_dir(dir)
                .args(&command[1..])
                .env("CI", "1")
                .env("STORYBOOK_DISABLE_TELEMETRY", "1");
            cmd
        }
        _ => bail!("Unknown project execution mode"),
    };
    cmd.stdin(Stdio::null())
        .stdout(output.writer()?)
        .stderr(output.writer()?)
        .process_group(0);
    let (mut child, trace) =
        ProcessLog::check(command, execution, &plan.task_id, &plan.revision_id)
            .spawn(&mut cmd)
            .with_context(|| format!("Cannot start {program}"))?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            trace.finish(Some(status), None);
            ensure!(status.success(), "Command failed ({status})");
            return Ok(());
        }
        output.trim();
        if start.elapsed() > Duration::from_secs(600) {
            unsafe {
                libc::killpg(child.id() as i32, libc::SIGKILL);
            }
            if execution == "container" {
                crate::container::stop(&attempt);
            }
            trace.finish(Some(child.wait()?), Some("timeout"));
            bail!("Verification timed out");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn capture_destination(plan: &Plan, work: &Path) -> Result<()> {
    let captured = source::capture(&plan.destination, work)?;
    ensure!(
        captured.head == plan.head
            && captured.index == plan.index
            && branch(&plan.destination)? == plan.branch
            && tree_hash(&tree(work)?)? == plan.after,
        "The captured destination differs from the reviewed source"
    );
    Ok(())
}

fn verify(
    store: &Store,
    paths: &Inputs,
    plan: &mut Plan,
    task: &Task,
    input: &Value,
    private: bool,
    destination: bool,
) -> Result<()> {
    let commands: Vec<Vec<String>> = if input["commands"].is_null() {
        Vec::new()
    } else {
        ensure!(private, "Run project commands from the trusted CLI");
        serde_json::from_value(input["commands"].clone())?
    };
    let scratch = tempfile::tempdir()?;
    let work = scratch.path().join("verification");
    let scope = if destination { "destination" } else { "replay" };
    let same_scope = plan.verification_scope.as_deref() == Some(scope);
    plan.verification_scope = Some(scope.into());
    // Applying a change and passing its destination checks are independent.
    // A failed command must never take away recovery of a completed write.
    if !destination || !matches!(plan.status.as_str(), "applied" | "applying" | "undoing") {
        plan.status = "failed".into();
    }
    // Invalidate a previous pass before any long-running checks. A crash
    // during a retest must not resurrect old authorization.
    let previous = std::mem::take(&mut plan.checks);
    plan.checks.push(check(
        "Project commands",
        "failed",
        "Verification was interrupted. Rerun the project commands.",
    ));
    paths.save(plan)?;
    plan.checks.clear();
    let (name, result) = if destination {
        ("Destination capture", capture_destination(plan, &work))
    } else {
        (
            "Patch replay",
            replay(paths, &work).and_then(|_| ignored_inputs(plan, &work)),
        )
    };
    match result {
        Ok(()) => plan.checks.push(check(
            name,
            "passed",
            "Matches the entire reviewed source copy",
        )),
        Err(e) => {
            plan.checks.push(check(name, "failed", &e.to_string()));
            return paths.save(plan);
        }
    }
    if commands.is_empty() {
        // A browser-only replay cannot clear a failed native check.
        plan.checks.extend(previous.into_iter().filter(|v| {
            same_scope
                && (v["command"].is_array()
                    || v["name"] == "Source integrity"
                    || (v["name"] == "Project commands" && v["status"] == "failed"))
        }));
        if plan.checks.len() == 1 {
            plan.checks.push(check(
                "Project commands",
                "missing",
                "No project commands supplied. Run patch.verify with commands in the CLI.",
            ));
        }
    } else {
        let logs = paths.dir.join("checks");
        fs::create_dir_all(&logs)?;
        for command in commands {
            let name = command.join(" ");
            let file = format!("{}.log", id());
            let execution = crate::policy::execution_for_source(store, &task.id, &work)?;
            let mut item = match execute(&work, &command, &logs.join(&file), execution, plan) {
                Ok(()) => check(
                    &name,
                    "passed",
                    if destination {
                        "Ran in a fresh copy of the destination"
                    } else {
                        "Ran in the replayed copy"
                    },
                ),
                Err(e) => check(&name, "failed", &e.to_string()),
            };
            item["command"] = json!(command);
            item["execution"] = json!(execution);
            item["log"] = json!(file);
            plan.checks.push(item);
        }
        for (path, expected) in tree(&paths.result)? {
            if entry(&work.join(&path))?.as_deref().map(contents) != Some(contents(&expected)) {
                plan.checks.push(check(
                    "Source integrity",
                    "failed",
                    &format!("Project checks modified {path}"),
                ));
            }
        }
    }
    if !destination && !plan.checks.iter().any(|c| c["status"] == "failed") {
        plan.status = "verified".into();
    }
    paths.save(plan)
}

fn contents(stamp: &str) -> &str {
    stamp.split_once(':').map_or(stamp, |(_, data)| data)
}

#[derive(PartialEq, Eq, Debug)]
enum Position {
    Before,
    After,
    Mixed,
    Changed,
    Detached,
}

fn check_head(plan: &Plan) -> Result<bool> {
    let root = &plan.destination;
    Ok(branch(root)? == plan.branch
        && String::from_utf8(git(root, &["rev-parse", "--verify", "HEAD"])?)?.trim() == plan.head
        && hash(git(root, &["ls-files", "--stage", "-z"])?) == plan.index)
}

fn position(plan: &Plan) -> Result<(Position, Vec<String>)> {
    if plan.branch.is_empty() {
        return Ok((Position::Detached, vec![]));
    }
    let manifest = source::inspect(&plan.destination)?;
    if manifest.head != plan.head
        || manifest.index != plan.index
        || branch(&plan.destination)? != plan.branch
    {
        return Ok((
            Position::Changed,
            vec!["Git branch, HEAD or staging changed".into()],
        ));
    }
    let files: Tree = serde_json::from_value(serde_json::to_value(manifest)?["files"].take())?;
    let current = tree_hash(&files)?;
    let mut before = true;
    let mut after = true;
    let mut conflicts = Vec::new();
    let mut completed = Vec::new();
    for edit in &plan.files {
        let actual = entry(&plan.destination.join(&edit.path))?;
        before &= actual == edit.before;
        after &= actual == edit.after;
        if actual == edit.after {
            completed.push(edit.path.clone());
        } else if actual != edit.before {
            conflicts.push(edit.path.clone());
        }
    }
    if before && current == plan.before {
        return Ok((Position::Before, vec![]));
    }
    if after && current == plan.after {
        return Ok((Position::After, vec![]));
    }
    if !conflicts.is_empty() {
        return Ok((Position::Changed, conflicts));
    }
    if !before && !after {
        return Ok((Position::Mixed, completed));
    }
    Ok((
        Position::Changed,
        vec!["Working files changed outside the reviewed patch".into()],
    ))
}

fn inspect_position(plan: &Plan) -> (Position, Vec<String>) {
    position(plan).unwrap_or_else(|e| (Position::Changed, vec![e.to_string()]))
}

// Show what remains of the interrupted operation. Comparing only the paths
// in this patch keeps unrelated working files out of the recovery view.
fn recovery_diff(plan: &Plan, paths: &Inputs) -> Result<String> {
    let scratch = tempfile::tempdir()?;
    let current = scratch.path().join("current");
    let expected = scratch.path().join("expected");
    let undo = matches!(plan.status.as_str(), "undoing" | "undone");
    let target = if undo { &paths.base } else { &paths.result };
    fs::create_dir(&current)?;
    fs::create_dir(&expected)?;
    for edit in &plan.files {
        validate_path(&edit.path)?;
        for (root, dest) in [(&plan.destination, &current), (target, &expected)] {
            let path = root.join(&edit.path);
            match fs::symlink_metadata(&path) {
                Ok(meta) => {
                    ensure!(
                        meta.is_file() && path.canonicalize()? == path,
                        "Inspect changed path {}",
                        edit.path
                    );
                    materialize(
                        &dest.join(&edit.path),
                        &fs::read(path)?,
                        meta.permissions().mode() & 0o100 != 0,
                    )?;
                }
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
    }
    if tree(&current)? == tree(&expected)? {
        return Ok(String::new());
    }
    let patch = scratch.path().join("recovery.patch");
    source::diff(&current, &expected, &patch)?;
    Ok(fs::read_to_string(patch)?)
}

fn observed_status(plan: &Plan, pos: &Position) -> &'static str {
    match (plan.status.as_str(), pos) {
        ("applying" | "applied", Position::After) => "applied",
        ("undoing" | "undone", Position::Before) => "undone",
        ("applying", Position::Before) => "verified",
        ("undoing", Position::After) => "applied",
        ("applied", Position::Before) => "reverted",
        (_, Position::Mixed) => "recovery",
        (_, Position::Changed) | ("undone", Position::After) => "drifted",
        // An external agent may have applied the patch using its own tools.
        // Verify its destination, but never claim authority to undo its work.
        (_, Position::After) => "present",
        ("verified", _) => "verified",
        ("failed", _) => "failed",
        _ => "prepared",
    }
}

fn guard_directory(root: &Path, relative: &Path) -> Result<()> {
    let mut dir = root.to_path_buf();
    for part in relative.components() {
        dir.push(part);
        match fs::symlink_metadata(&dir) {
            Ok(meta) => ensure!(meta.is_dir(), "A parent changed: {}", dir.display()),
            Err(e) if e.kind() == ErrorKind::NotFound => fs::create_dir(&dir)?,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

fn install_one(plan: &Plan, edit: &Change, inputs: &Path, undo: bool) -> Result<()> {
    let (from, to) = if undo {
        (&edit.after, &edit.before)
    } else {
        (&edit.before, &edit.after)
    };
    validate_path(&edit.path)?;
    let rel = Path::new(&edit.path);
    let at = plan.destination.join(rel);
    let parent = at.parent().context("Missing checkout parent")?;
    guard_directory(&plan.destination, rel.parent().unwrap())?;
    let temp = if let Some(expected) = to {
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        std::io::copy(&mut File::open(inputs.join(rel))?, file.as_file_mut())?;
        let (mode, _) = expected.split_once(':').context("Bad file stamp")?;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(u32::from_str_radix(mode, 8)?))?;
        file.as_file().sync_all()?;
        ensure!(
            entry(file.path())?.as_ref() == Some(expected),
            "Stored contents changed for {}",
            edit.path
        );
        Some(file)
    } else {
        None
    };
    ensure!(
        check_head(plan)? && parent.canonicalize()? == parent && entry(&at)? == *from,
        "Checkout changed before writing {}. Inspect recovery.",
        edit.path
    );
    match temp {
        Some(file) if from.is_none() => {
            file.persist_noclobber(&at)?;
        }
        Some(file) => {
            file.persist(&at)?;
        }
        None => fs::remove_file(&at)?,
    }
    File::open(parent)?.sync_all()?;
    ensure!(entry(&at)? == *to, "Check the resulting file {}", edit.path);
    Ok(())
}

fn store_before(paths: &Inputs, plan: &Plan) -> Result<()> {
    let backups = paths.dir.join("before");
    for edit in &plan.files {
        if edit.before.is_some() {
            let target = backups.join(&edit.path);
            fs::create_dir_all(target.parent().unwrap())?;
            atomic(&target, &fs::read(paths.base.join(&edit.path))?)?;
            ensure!(
                Some(digest(&target)?.as_str()) == edit.before.as_deref().map(contents),
                "Missing original contents for {}",
                edit.path
            );
        }
    }
    Ok(())
}

fn write(store: &Store, task: &Task, paths: &Inputs, plan: &mut Plan, undo: bool) -> Result<()> {
    ensure!(
        !task.standalone,
        "Adapt this design in a checkout before applying it"
    );
    ensure!(
        task.checkout == plan.destination && plan.destination.canonicalize()? == plan.destination,
        "Checkout changed"
    );
    let (pos, _) = position(plan)?;
    let status = observed_status(plan, &pos);
    let expected = if undo { "undone" } else { "applied" };
    if status == expected {
        plan.status = status.into();
        return paths.save(plan);
    }
    if undo {
        ensure!(
            status == "applied",
            "Only a verified application from this task can be undone. Inspect changes."
        );
    } else {
        crate::reconcile::can_deliver(store, task)?;
        ensure!(
            status == "verified" && pos == Position::Before,
            "Verify the patch against the current destination first. Inspect changes."
        );
        paths.validate(plan)?;
        store_before(paths, plan)?;
    }
    store.update(&task.id, |current| {
        ensure!(current.checkout == plan.destination, "Destination changed");
        if !undo {
            let r = reviewed(store, current, &plan.revision_id)?;
            ensure!(
                r.attempt.as_ref() == Some(&plan.attempt),
                "Choose the current reviewed build"
            );
            ensure!(
                current.gaps().is_empty(),
                "Resolve delivery gaps before applying: {}",
                current.gaps().join(", ")
            );
        }
        let source = if undo {
            paths.dir.join("before")
        } else {
            paths.result.clone()
        };
        let required = if undo {
            Position::After
        } else {
            Position::Before
        };
        ensure!(
            position(plan)?.0 == required,
            "Checkout changed during preflight"
        );
        plan.operation_id = Some(id());
        plan.status = if undo { "undoing" } else { "applying" }.into();
        paths.save(plan)?;
        for edit in &plan.files {
            install_one(plan, edit, &source, undo)?;
        }
        let result = if undo {
            Position::Before
        } else {
            Position::After
        };
        ensure!(
            position(plan)?.0 == result,
            "The checkout needs inspection after writing. Do not retry blindly."
        );
        plan.status = expected.into();
        paths.save(plan)
    })
}

fn report(store: &Store, task: &Task, plan: &Plan, paths: &Inputs, private: bool) -> Result<Value> {
    let (pos, drift) = inspect_position(plan);
    let status = observed_status(plan, &pos);
    let mut gaps = task.gaps();
    if let Err(e) = crate::reconcile::can_deliver(store, task) {
        gaps.push(e.to_string());
    }
    if let Err(e) = reviewed(store, task, &plan.revision_id) {
        gaps.push(e.to_string());
    }
    if matches!(pos, Position::Changed | Position::Mixed) {
        gaps.push("Checkout changed. Inspect the destination and refresh before applying.".into());
    }
    let can_apply = gaps.is_empty() && status == "verified" && pos == Position::Before;
    let destination_verified = pos == Position::After
        && plan.verification_scope.as_deref() == Some("destination")
        && plan.checks.iter().any(|c| c["command"].is_array())
        && plan.checks.iter().all(|c| c["status"] == "passed");
    if plan.branch.is_empty() {
        gaps.push("Adapt to a checkout to apply this standalone design.".into());
    }
    let patch = paths.dir.join("design.patch");
    ensure!(digest(&patch)? == plan.design_hash, "Stored patch changed");
    let (feature, disputed, unfinished) = feature(plan, paths).unwrap_or_else(|err| {
        (
            String::new(),
            vec![format!("Full feature unavailable: {err}")],
            String::new(),
        )
    });
    let changes: Vec<_> = plan
        .files
        .iter()
        .map(|c| {
            json!({"path":c.path,"kind":c.kind,
        "before":c.before.as_deref().map(contents),"after":c.after.as_deref().map(contents)})
        })
        .collect();
    let mut checks = plan.checks.clone();
    if !private {
        for item in &mut checks {
            if let Some(program) = item["command"][0].as_str() {
                item["name"] = json!(program);
            }
            item.as_object_mut().unwrap().remove("command");
            item.as_object_mut().unwrap().remove("log");
        }
    }
    let mut v = json!({
        "patchId":plan.patch_id,"revisionId":plan.revision_id,"status":status,"files":changes,
        "head":plan.head,"branch":plan.branch,"operationId":plan.operation_id,
        "designDiff":String::from_utf8_lossy(&fs::read(&patch)?),
        "featureDiff":feature,"disputed":disputed,"attributionDiff":unfinished,
        "verificationScope":plan.verification_scope,"destinationVerified":destination_verified,
        "checks":checks,"gaps":gaps,"drift":drift,"canApply":can_apply,
        "canUndo":status=="applied","destination":plan.destination,
    });
    if let Some(replacement) = task.reconciliation["supersededBy"].as_str() {
        v["supersededBy"] = json!(replacement);
        v["ownerId"] = task.reconciliation["ownerId"].clone();
    }
    if matches!(pos, Position::Changed | Position::Mixed) {
        match recovery_diff(plan, paths) {
            Ok(diff) => v["recoveryDiff"] = json!(diff),
            Err(error) => v["recoveryError"] = json!(error.to_string()),
        }
    }
    if private {
        v["patchPath"] = json!(patch);
        v["checkLogs"] = json!(paths.dir.join("checks"));
    }
    Ok(v)
}

pub(crate) struct CheckoutGuard(File);

impl Drop for CheckoutGuard {
    fn drop(&mut self) {
        // A concurrent fork may briefly retain the same file description.
        // Closing our descriptor alone would then leave the lock held.
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

pub(crate) fn checkout_lock(store: &Store, task: &Task) -> Result<CheckoutGuard> {
    let locks = store.home.join("checkout-locks");
    fs::create_dir_all(&locks)?;
    let lock = File::create(locks.join(hash(task.checkout.as_os_str().as_encoded_bytes())))?;
    // Acquire before opening a Store transaction. Serialize normal overlaps
    // with an automatic refresh instead of spuriously rejecting the write.
    fs2::FileExt::lock_exclusive(&lock).context("Cannot lock this checkout")?;
    Ok(CheckoutGuard(lock))
}

pub fn status(store: &Store, task: &Task, patch_id: &str) -> Result<Value> {
    let _guard = checkout_lock(store, task)?;
    let current = store.get(&task.id)?;
    ensure!(current.checkout == task.checkout, "Destination changed");
    let task = &current;
    let (paths, plan) = Inputs::load(store, task, &json!({"patchId":patch_id}))?;
    report(store, task, &plan, &paths, true)
}

// A Git revert advances HEAD and can leave unrelated work in place. Check
// only the delivered paths for an exact reversal. Never infer authority to
// undo or reapply from this display-only check.
pub(crate) fn implementation_missing(store: &Store, task: &Task, patch_id: &str) -> Result<bool> {
    let (_, plan) = Inputs::load(store, task, &json!({"patchId":patch_id}))?;
    if plan.destination != task.checkout || !task.checkout.is_dir() || plan.files.is_empty() {
        return Ok(false);
    }
    for edit in &plan.files {
        validate_path(&edit.path)?;
        let current = entry(&task.checkout.join(&edit.path))?;
        if current == edit.after
            || current.as_deref().map(contents) != edit.before.as_deref().map(contents)
        {
            return Ok(false);
        }
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    title: String,
    rationale: String,
    #[serde(default)]
    patterns: Vec<String>,
    #[serde(default)]
    constraints: Vec<String>,
    #[serde(default)]
    rejected: Vec<String>,
    #[serde(default)]
    links: Vec<String>,
    path: Option<String>,
}

// Only explicitly proposed public text goes in the record. Never derive it
// from a private prompt, review note, session label or local preview path.
fn decision_note(snapshot: &Path, note: Decision) -> Result<Value> {
    ensure!(
        !note.title.trim().is_empty() && !note.rationale.trim().is_empty(),
        "Include a decision title and rationale"
    );
    let files = tree(snapshot)?;
    let mut prefix = String::new();
    if let Some(path) = &note.path {
        validate_path(path)?;
        ensure!(
            path.split('/').all(|part| !matches!(part, "" | "."))
                && matches!(
                    Path::new(path).extension().and_then(|s| s.to_str()),
                    Some("md" | "markdown" | "mdx")
                ),
            "Choose a project Markdown path"
        );
        for dir in Path::new(path)
            .ancestors()
            .skip(1)
            .filter(|p| !p.as_os_str().is_empty())
        {
            ensure!(
                !files.contains_key(dir.to_str().unwrap()),
                "Invalid decision directory"
            );
            prefix.push_str("../");
        }
        ensure!(
            !files
                .keys()
                .any(|f| f != path && Path::new(f).starts_with(path)),
            "Decision path is a directory"
        );
    }
    if prefix.is_empty() {
        prefix.push_str("./");
    }
    let mut links = vec![];
    for path in note.links {
        validate_path(&path)?;
        ensure!(
            files.get(&path).is_some_and(|s| !s.starts_with("link:"))
                && !path.contains(['\n', '\r', '[', ']', '<', '>', '#', '?', '\\']),
            "Link to a file in the reviewed source: {path}"
        );
        links.push(format!("[{path}](<{prefix}{path}>)"));
    }
    let mut text = format!("## {}\n\n{}\n", note.title.trim(), note.rationale.trim());
    for (heading, values) in [
        ("Reusable patterns", note.patterns),
        ("Constraints", note.constraints),
        ("Rejected approaches", note.rejected),
        ("Related files", links),
    ] {
        if values.is_empty() {
            continue;
        }
        text.push_str(&format!("\n### {heading}\n\n"));
        for value in values {
            ensure!(!value.trim().is_empty(), "Empty decision item");
            text.push_str(&format!("- {}\n", value.trim()));
        }
    }
    let Some(path) = note.path else {
        return Ok(json!({"text":text}));
    };
    let tmp = tempfile::tempdir()?;
    let before = tmp.path().join("before");
    let after = tmp.path().join("after");
    let patch = tmp.path().join("decision.patch");
    fs::create_dir(&before)?;
    let mut body = String::new();
    let mut executable = false;
    if let Some(stamp) = files.get(&path) {
        ensure!(
            !stamp.starts_with("link:"),
            "Choose a regular Markdown file"
        );
        body = fs::read_to_string(snapshot.join(&path))?;
        ensure!(!body.contains('\0'), "Expected a Markdown document");
        executable = u32::from_str_radix(stamp.split_once(':').unwrap().0, 8)? & 0o111 != 0;
        materialize(&before.join(&path), body.as_bytes(), executable)?;
        if !body.is_empty() {
            if !body.ends_with('\n') {
                body.push('\n');
            }
            body.push('\n');
        }
    }
    body.push_str(&text);
    materialize(&after.join(&path), body.as_bytes(), executable)?;
    source::diff(&before, &after, &patch)?;
    Ok(json!({"text":text,"path":path,"diff":fs::read_to_string(patch)?}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewTarget {
    repository: String,
    base: String,
    head: String,
    reviewer: String,
    // Protected case ID -> reviewed state ID. A routine review can use
    // the primary story without manufacturing a new direction or state.
    #[serde(default)]
    cases: BTreeMap<String, String>,
}

fn review_record(
    store: &Store,
    task: &Task,
    r: &Revision,
    input: &Value,
    snapshot: &Path,
) -> Result<Value> {
    let target: ReviewTarget = serde_json::from_value(input["ci"].clone())?;
    let current = r.id == task.revisions[0].id;
    ensure!(!task.standalone, "CI needs a Git checkout");
    crate::policy::check_delivery(store, task, &r.id)?;
    ensure!(
        task.automation["inspections"][&r.id]["passed"] != false,
        "Inspection is outstanding"
    );
    let mut checks = json!({"component":"passed","screen":"passed"});
    if !current {
        crate::reconcile::can_deliver(store, task)?;
        let gaps = task.gaps();
        ensure!(gaps.is_empty(), "Outstanding reviews: {}", gaps.join(", "));
        let (paths, plan) = Inputs::load(store, task, input)?;
        paths.validate(&plan)?;
        ensure!(
            Some(&plan.attempt) == r.attempt.as_ref()
                && plan.checks.iter().any(|c| c["command"].is_array())
                && plan.checks.iter().all(|c| c["status"] == "passed"),
            "Run and pass the project checks on this patch"
        );
        checks["project"] = json!("passed");
    } else {
        let manifest: Value =
            serde_json::from_slice(&fs::read(store.root(task).join("manifest.json"))?)?;
        ensure!(
            manifest["files"] == json!(tree(snapshot)?),
            "The reviewed source changed"
        );
    }
    let image = |oid: Option<&String>, view: &str, case: Option<&str>| -> Result<()> {
        let obs = r
            .observations
            .iter()
            .find(|o| {
                Some(&o.id) == oid
                    && o.kind == "render"
                    && o.revision_id == r.id
                    && Some(&o.attempt) == r.attempt.as_ref()
                    && o.context.get("view").and_then(Value::as_str) == Some(view)
                    && o.context.get("caseId").and_then(Value::as_str) == case
            })
            .with_context(|| format!("Review the current {view} render"))?;
        store.image(task, obs)?;
        Ok(())
    };
    image(r.review.as_ref(), "component", None)?;
    image(r.screen_review.as_ref(), "screen", None)?;
    let fixture = if r.simulated || r.explorer.as_deref() == Some("temporary") {
        let site = store
            .home
            .join("jobs")
            .join(r.attempt.as_ref().unwrap())
            .join("site");
        Some(tree_hash(&tree(&site)?)?)
    } else {
        None
    };
    let mut cases = target.cases;
    if cases.is_empty() {
        cases.insert(task.story.clone(), task.story.clone());
        if !current {
            cases.extend(
                task.cases
                    .iter()
                    .filter(|c| c.status == "ready")
                    .map(|c| (c.id.clone(), c.id.clone())),
            );
        }
    }
    let mut results = json!({});
    let mut reviewed_cases = BTreeSet::new();
    for (id, name) in cases {
        ensure!(
            reviewed_cases.insert(name.clone()),
            "One review cannot satisfy multiple protected cases"
        );
        let mut passed = checks.clone();
        let mut app = name == task.story;
        if let Some(case) = task.cases.iter().find(|c| !current && c.id == name) {
            ensure!(
                case.revision_id.as_ref() == Some(&r.id) && case.status == "ready",
                "Case {name} has no passing review on this revision"
            );
            let view = case.view.as_deref().unwrap_or("component");
            image(case.observation_id.as_ref(), view, Some(&name))?;
            passed["case"] = json!("passed");
            app |= view == "screen";
        } else {
            ensure!(app, "Unknown reviewed case {name}");
        }
        let context = if r.simulated {
            "simulated"
        } else if app {
            "app"
        } else {
            "component"
        };
        results[&id] =
            json!({"context":context,"status":"passed","checks":passed,"fixtureDigest":fixture});
    }
    crate::ci::from_review(
        &json!({
            "mode":"record","checkout":task.checkout,"repository":target.repository,
            "base":target.base,"head":target.head,"reviewer":target.reviewer,"results":results
        }),
        snapshot,
    )
}

fn delivery_record(store: &Store, task: &Task, input: &Value) -> Result<Value> {
    let rid = arg(input, "revisionId")?;
    let r = if rid == task.revisions[0].id {
        let r = &task.revisions[0];
        ensure!(
            task.baseline && r.status == "ready" && !r.superseded && r.review.is_some(),
            "Review Current first"
        );
        r
    } else {
        reviewed(store, task, rid)?
    };
    let attempt = r.attempt.as_ref().context("No reviewed build")?;
    let snapshot = store.root(task).join(attempt).join("snapshot");
    let mut out = json!({});
    if !input["decision"].is_null() {
        out["decision"] = decision_note(
            &snapshot,
            serde_json::from_value(input["decision"].clone())?,
        )?;
    }
    if !input["ci"].is_null() {
        out["ci"] = review_record(store, task, r, input, &snapshot)?;
    }
    ensure!(out != json!({}), "Request a decision, CI record or both");
    Ok(out)
}

pub fn call(store: &Store, task: &Task, op: &str, input: &Value, private: bool) -> Result<Value> {
    let apply = matches!(op, "patch.apply" | "patch.authorizeApply");
    let undo = matches!(op, "patch.undo" | "patch.authorizeUndo");
    if apply || undo {
        let interactive = matches!(op, "patch.authorizeApply" | "patch.authorizeUndo");
        ensure!(
            interactive == private && input["confirm"] == true,
            "Apply and undo require explicit reviewer confirmation for the selected patch"
        );
    }
    if private && op == "patch.inspect" && input["revisionId"].is_null() {
        return status(store, task, arg(input, "patchId")?);
    }
    let _guard = checkout_lock(store, task)?;
    let current = store.get(&task.id)?;
    ensure!(current.checkout == task.checkout, "Destination changed");
    let task = &current;
    if op == "delivery.record" {
        ensure!(private, "Request private records through the coding task");
        return delivery_record(store, task, input);
    }
    let (paths, mut plan) = if op == "patch.prepare" {
        prepare(store, task, input)?
    } else {
        Inputs::load(store, task, input)?
    };
    match op {
        "patch.prepare" | "patch.inspect" => {}
        "patch.verify" => {
            reviewed(store, task, &plan.revision_id)?;
            let pos = position(&plan)?.0;
            ensure!(
                matches!(pos, Position::Before | Position::Detached | Position::After),
                "Checkout moved. Inspect it before verifying."
            );
            paths.validate(&plan)?;
            verify(
                store,
                &paths,
                &mut plan,
                task,
                input,
                private,
                pos == Position::After,
            )?;
        }
        _ if apply || undo => write(store, task, &paths, &mut plan, undo)?,
        _ => bail!("Unknown patch operation"),
    }
    report(store, &store.get(&task.id)?, &plan, &paths, private)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Observation;

    #[test]
    fn dirty_feature_replay_apply_recover_and_undo() -> Result<()> {
        let sandbox = tempfile::tempdir()?;
        let root = sandbox.path().canonicalize()?;
        let checkout = root.join("checkout");
        fs::create_dir(&checkout)?;
        git(&checkout, &["init", "--quiet"])?;
        let picker = checkout.join("picker.js");
        let retired = checkout.join("retired.md");
        fs::write(&picker, "title=Model layout=list debug=false\n")?;
        fs::write(&retired, "retired\n")?;
        git(&checkout, &["add", "."])?;
        git(
            &checkout,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=t@example.org",
                "commit",
                "-qm",
                "original",
                "--no-gpg-sign",
            ],
        )?;
        fs::write(&picker, "title=Model layout=list debug=true\n")?;
        git(&checkout, &["add", "picker.js"])?;
        let index = fs::read(checkout.join(".git/index"))?;
        let unfinished = "title=Next message layout=list debug=true\n";
        fs::write(&picker, unfinished)?;
        fs::write(checkout.join("private.txt"), "unrelated\n")?;
        let store = Store::open(root.join("home"), 0)?;
        let mut task = store.bind(&json!({"trusted":true,"checkout":checkout}))?;
        let baseline = store.snapshot(&task, &task.revisions[0]);
        let mut revision = Revision::draft("1b".into(), Some(task.revisions[0].id.clone()));
        let rid = revision.id.clone();
        let attempt = id();
        revision.attempt = Some(attempt.clone());
        let build = store.root(&task).join(&attempt);
        fs::create_dir(&build)?;
        let result = store.snapshot(&task, &revision);
        source::copy_tree(&baseline, &result)?;
        let selected = "title=Next message layout=grid debug=true\n";
        fs::write(result.join("picker.js"), selected)?;
        fs::write(result.join("picker.test.js"), "test\n")?;
        fs::remove_file(result.join("retired.md"))?;
        source::diff(&baseline, &result, &build.join("changes.patch"))?;
        let png = b"\x89PNG\r\n\x1a\n0123456789abcdef0123456789abcdef";
        let digest = store.put_image(&task, png)?;
        for is_screen in [false, true] {
            let oid = id();
            let obs = Observation {
                id: oid.clone(),
                revision_id: rid.clone(),
                attempt: attempt.clone(),
                hash: Some(digest.clone()),
                kind: "render".into(),
                ..Default::default()
            };
            revision.observations.push(obs);
            if is_screen {
                revision.screen_review = Some(oid);
            } else {
                revision.review = Some(oid);
            }
        }
        revision.status = "ready".into();
        task.revisions.push(revision);
        task.locked_id = Some(rid.clone());
        store.update(&task.id, |t| {
            *t = task.clone();
            Ok(())
        })?;
        let initial = call(
            &store,
            &task,
            "patch.prepare",
            &json!({"revisionId":rid}),
            true,
        )?;
        assert_eq!(initial["disputed"], json!(["picker.js", "private.txt"]));
        let input = json!({"revisionId":rid,"patchId":initial["patchId"],"confirm":true,
            "taskEdits":{"picker.js":[{"before":"title=Model","after":"title=Next message"}]},
            "exclude":["private.txt"]});
        let review = call(&store, &task, "patch.prepare", &input, true)?;
        assert_eq!(review["disputed"], json!([]));
        assert!(arg(&review, "designDiff")?.contains("+title=Next message layout=grid debug=true"));
        assert!(
            arg(&review, "featureDiff")?.contains("+title=Next message layout=grid debug=false")
        );
        assert!(!arg(&review, "featureDiff")?.contains("private.txt"));
        assert!(call(&store, &task, "patch.apply", &input, false).is_err());
        let verified = call(&store, &task, "patch.verify", &input, true)?;
        assert_eq!(verified["status"], "verified", "{verified}");
        assert_eq!(verified["canApply"], true);
        assert!(call(&store, &task, "patch.apply", &input, true).is_err());
        fs::write(&picker, "external\n")?;
        assert_eq!(
            call(&store, &task, "patch.inspect", &input, false)?["status"],
            "drifted"
        );
        assert!(call(&store, &task, "patch.apply", &input, false).is_err());
        fs::write(&picker, unfinished)?;
        let (paths, mut plan) = Inputs::load(&store, &task, &input)?;
        store_before(&paths, &plan)?;
        plan.status = "applying".into();
        paths.save(&plan)?;
        install_one(&plan, &plan.files[0], &paths.result, false)?;
        let recovery = call(&store, &task, "patch.inspect", &input, false)?;
        assert_eq!(recovery["status"], "recovery");
        let remaining = arg(&recovery, "recoveryDiff")?;
        assert!(remaining.contains("picker.test.js") && remaining.contains("retired.md"));
        assert!(!remaining.contains("picker.js") && !remaining.contains("private.txt"));
        assert!(call(&store, &task, "patch.apply", &input, false).is_err());
        for file in &plan.files[1..] {
            install_one(&plan, file, &paths.result, false)?;
        }
        drop(store);
        let store = Store::open(root.join("home"), 0)?;
        assert_eq!(
            call(&store, &task, "patch.apply", &input, false)?["status"],
            "applied"
        );
        assert_eq!(fs::read_to_string(&picker)?, selected);
        assert!(!retired.exists());
        assert_eq!(fs::read(checkout.join(".git/index"))?, index);
        let undone = call(&store, &task, "patch.undo", &input, false)?;
        assert_eq!(undone["status"], "undone", "{undone}");
        assert_eq!(fs::read_to_string(&picker)?, unfinished);
        assert!(retired.exists());
        assert!(!checkout.join("picker.test.js").exists());
        assert_eq!(fs::read(checkout.join(".git/index"))?, index);
        assert_eq!(
            fs::read_to_string(checkout.join("private.txt"))?,
            "unrelated\n"
        );
        Ok(())
    }
}
