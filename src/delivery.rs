//! A delivery is pinned to one reviewed attempt. Its patch is a diff from the
//! captured working tree, never from the user's index. Only the reviewer can
//! write the checkout. The coding agent can also take the patch to its host.
use crate::logs::process::LoggedCommand;
use crate::status::{
    CaseStatus, CheckStatus, EvidenceStatus, ImplementationStatus, PatchStatus, RevisionStatus,
};
use crate::verification::{self, Receipt, Registry, Requirement, check};
use crate::{
    checkout::{self, Tree, atomic, branch, entry, git, hash, tree, tree_hash, validate_path},
    implementation,
    model::{Revision, Task, arg, candidate, id},
    runs::{self, Lease},
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::ErrorKind,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
};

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
    #[serde(default)]
    candidate_id: Option<String>,
    #[serde(default)]
    plan_id: Option<String>,
    #[serde(default)]
    run_id: Option<String>,
    #[serde(default)]
    replay: Receipt,
    #[serde(default)]
    destination_checks: Receipt,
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
    status: PatchStatus,
    // Kept for historical inspection only. Legacy checks cannot authorize a write.
    checks: Vec<Value>,
    #[serde(default)]
    verification_scope: Option<String>,
    operation_id: Option<String>,
    attribution: Value,
}

impl Plan {
    fn target(&self) -> &str {
        self.candidate_id.as_deref().unwrap_or(&self.revision_id)
    }

    fn verifying(&self) -> bool {
        self.run_id.as_deref().is_some_and(runs::running)
    }

    fn receipt(&self) -> &Receipt {
        if self.verification_scope.as_deref() == Some("destination") {
            &self.destination_checks
        } else {
            &self.replay
        }
    }

    fn receipt_mut(&mut self) -> &mut Receipt {
        if self.verification_scope.as_deref() == Some("destination") {
            &mut self.destination_checks
        } else {
            &mut self.replay
        }
    }

    fn registry(&self, store: &Store, board: &Task) -> Result<Option<Registry>> {
        let Some(expected) = &self.plan_id else {
            return Ok(None);
        };
        let current = Registry::load(store, board, &self.revision_id, self.target())?
            .context("Missing verification plan")?;
        ensure!(
            &current.plan_id == expected,
            "The verification plan was replaced. Prepare a new patch."
        );
        Ok(Some(current))
    }

    fn board(&self, store: &Store, task: &Task) -> Result<Task> {
        ensure!(
            task.locked_id.as_ref() == Some(&self.revision_id)
                && task.revisions[0].id == self.baseline_id
                && task.checkout == self.destination,
            "The source or locked design changed"
        );
        let r_design = reviewed(store, task, &self.revision_id)?;
        let (board, attempt) = if self.candidate_id.is_some() {
            crate::policy::check_delivery(store, task, &self.revision_id)?;
            let board = implementation::target(store, task, self.candidate_id.as_deref())?;
            let attempt = reviewed(store, &board, self.target())?.attempt.clone();
            (board, attempt)
        } else {
            (task.clone(), r_design.attempt.clone())
        };
        ensure!(
            attempt.as_ref() == Some(&self.attempt),
            "Choose the current reviewed build"
        );
        crate::policy::check_delivery(store, &board, self.target())?;
        Ok(board)
    }

    fn check_gaps(&self, task: &Task, board: &Task) -> Result<()> {
        let gaps = task.gaps();
        ensure!(
            gaps.is_empty(),
            "Outstanding design reviews: {}",
            gaps.join(", ")
        );
        let gaps = board.gaps();
        ensure!(gaps.is_empty(), "Outstanding reviews: {}", gaps.join(", "));
        if self.candidate_id.is_some() {
            let gaps = candidate::gaps(task);
            ensure!(
                gaps.is_empty(),
                "Outstanding implementation checks: {}",
                gaps.join(", ")
            );
        } else {
            ensure!(
                !implementation::requires_candidate(task),
                "Request and verify an implementation before delivery."
            );
        }
        Ok(())
    }

    // One authorization decision for the report, checkout preflight and CI
    // evidence. Approval to write and the actual checkout position are separate.
    fn requirements(&self, store: &Store, task: &Task) -> Result<Registry> {
        let board = self.board(store, task)?;
        self.check_gaps(task, &board)?;
        self.registry(store, &board)?
            .context("Register project checks with verification.plan on the checkout machine.")
    }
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
        ensure!(
            input["candidateId"]
                .as_str()
                .is_none_or(|c| Some(c) == plan.candidate_id.as_deref())
                && input["planId"]
                    .as_str()
                    .is_none_or(|id| Some(id) == plan.plan_id.as_deref()),
            "Patch belongs to a different candidate or verification plan"
        );
        let revision = task.revision(plan.target())?;
        let mut paths = Self::new(store, task, revision, patch_id)?;
        paths.base = store.snapshot(task, task.revision(&plan.baseline_id)?);
        Ok((paths, plan))
    }

    fn validate_trees(&self, plan: &Plan) -> Result<(Tree, Tree)> {
        let patch = self.dir.join("design.patch");
        let (trees_res, digest_res) = std::thread::scope(|s| {
            let d = s.spawn(|| source::digest(&patch));
            let t = checkout::trees_pair(&self.base, &self.result);
            (t, d.join().unwrap())
        });
        let (before_tree, after_tree) = trees_res?;
        let (before_hash, after_hash) = std::thread::scope(|s| {
            let bh = s.spawn(|| tree_hash(&before_tree));
            let ah = tree_hash(&after_tree);
            (bh.join().unwrap(), ah)
        });
        ensure!(
            before_hash? == plan.before
                && after_hash? == plan.after
                && digest_res? == plan.design_hash,
            "The reviewed source, base or patch changed. Review a new revision."
        );
        Ok((before_tree, after_tree))
    }

    fn validate(&self, plan: &Plan) -> Result<()> {
        self.validate_trees(plan).map(|_| ())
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
        r.status == RevisionStatus::Ready && r.id != task.revisions[0].id,
        "This revision is not ready"
    );
    let mut checked_images: BTreeSet<&'a str> = BTreeSet::new();
    let mut verify_image = |obs: &'a crate::model::Observation| -> Result<()> {
        if let Some(h) = obs.hash.as_deref()
            && !checked_images.insert(h)
        {
            return Ok(());
        }
        store.image(task, obs)?;
        Ok(())
    };
    let obs = r
        .observations
        .iter()
        .find(|o| Some(&o.id) == r.review.as_ref() && Some(&o.attempt) == r.attempt.as_ref())
        .context("The review does not match the current build")?;
    verify_image(obs)?;
    if let Some(oid) = &r.screen_review {
        let evidence = r
            .observations
            .iter()
            .find(|o| &o.id == oid && Some(&o.attempt) == r.attempt.as_ref())
            .context("The screen review does not match the current build")?;
        verify_image(evidence)?;
    }
    for case in task
        .cases
        .iter()
        .filter(|case| case.required && case.status == CaseStatus::Ready)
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
        verify_image(obs).with_context(|| format!("Missing visual evidence for {}", case.title))?;
    }
    Ok(r)
}

fn prepare(store: &Store, task: &Task, input: &Value) -> Result<(Inputs, Plan)> {
    let rid = input["revisionId"]
        .as_str()
        .or(task.locked_id.as_deref())
        .context("Choose a locked revision")?;
    let r_design = reviewed(store, task, rid)?;
    let candidate = input["candidateId"].as_str();
    let projected;
    let (board, r) = if let Some(cid) = candidate {
        projected = implementation::target(store, task, Some(cid))?;
        let r = reviewed(store, &projected, cid)?;
        (&projected, r)
    } else {
        (task, r_design)
    };
    let registry = if candidate.is_none() && implementation::requires_candidate(task) {
        None
    } else {
        Registry::load(store, board, rid, &r.id)?
    };
    let plan_id = registry.map(|p| p.plan_id);
    ensure!(
        input["planId"]
            .as_str()
            .is_none_or(|v| Some(v) == plan_id.as_deref()),
        "Unknown or stale verification plan"
    );
    let attempt = r.attempt.as_deref().context("No reviewed build")?;
    let original = store.root(task).join(attempt).join("changes.patch");
    let design_hash = source::digest(&original)?;
    let patch_id = hash(serde_json::to_vec(&(
        &task.id,
        rid,
        candidate,
        &plan_id,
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
    let manifest = (!task.standalone).then(|| store.manifest(task));
    let (submodules_res, trees_res) = std::thread::scope(|s| {
        let sub = s.spawn(|| -> Result<()> {
            if let Some(manifest) = &manifest {
                source::check_submodules(manifest, &paths.base, &paths.result)?;
            }
            Ok(())
        });
        let pair = checkout::trees_pair(&paths.base, &paths.result);
        (sub.join().unwrap(), pair)
    });
    submodules_res?;
    let (before, after) = trees_res?;
    let (before_hash, after_hash) = std::thread::scope(|s| {
        let bh = s.spawn(|| tree_hash(&before));
        let ah = tree_hash(&after);
        (bh.join().unwrap(), ah)
    });
    let (before_hash, after_hash) = (before_hash?, after_hash?);
    if candidate.is_some() {
        let impact = &task.implementation["privateFacts"]["impact"];
        if impact.is_object() {
            ensure!(
                impact["before"] == before_hash && impact["after"] == after_hash,
                "The approved implementation source changed. Rebuild and review it."
            );
        }
    }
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
        source::digest(&patch)? == design_hash,
        "This source no longer matches the reviewed patch"
    );
    let plan = Plan {
        task_id: task.id.clone(),
        revision_id: rid.into(),
        candidate_id: candidate.map(str::to_owned),
        plan_id,
        run_id: None,
        replay: Receipt::default(),
        destination_checks: Receipt::default(),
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
        before: before_hash,
        after: after_hash,
        files,
        status: PatchStatus::Prepared,
        checks: vec![],
        verification_scope: None,
        operation_id: None,
        attribution,
    };
    paths.save(&plan)?;
    Ok((paths, plan))
}

// Full feature attribution is deliberately separate from the shippable patch.
// A dirty path is not a task edit until the caller supplies history or resolves
// ownership. Only materialize the affected subset of HEAD to keep Git untouched.
fn dirty_paths(plan: &Plan, base: &Path) -> Result<BTreeSet<String>> {
    type DirtyCacheKey = (PathBuf, String, String, PathBuf);
    static DIRTY_CACHE: std::sync::LazyLock<
        std::sync::Mutex<std::collections::HashMap<DirtyCacheKey, BTreeSet<String>>>,
    > = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let cache_key = (
        plan.destination.clone(),
        plan.head.clone(),
        plan.before.clone(),
        base.to_path_buf(),
    );
    if let Some(cached) = DIRTY_CACHE.lock().unwrap().get(&cache_key).cloned() {
        return Ok(cached);
    }
    let git_dir = checkout::git_dir(&plan.destination)?;
    let submodules_from_manifest = (|| -> Option<BTreeSet<PathBuf>> {
        #[derive(Deserialize)]
        struct StoredManifest {
            head: String,
            index: String,
            #[serde(default)]
            submodules: BTreeSet<PathBuf>,
        }
        let path = base.parent()?.join("manifest.json");
        let bytes = fs::read(path).ok()?;
        let stored: StoredManifest = serde_json::from_slice(&bytes).ok()?;
        (stored.head == plan.head && stored.index == plan.index).then_some(stored.submodules)
    })();
    let private = tempfile::tempdir()?;
    let index_file = private.path().join("index");
    let run = |args: &[&str]| -> Result<Vec<u8>> {
        let output = Command::new("git")
            .current_dir(base)
            .env("GIT_DIR", &git_dir)
            .env("GIT_INDEX_FILE", &index_file)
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
    let req_id = crate::logs::request_id();
    let (read_tree_res, live_submodules_res) = if let Some(subs) = submodules_from_manifest {
        (run(&["read-tree", &plan.head]), Ok(subs))
    } else {
        std::thread::scope(|s| {
            let sub = s.spawn(|| {
                crate::logs::scoped(req_id.clone(), || source::submodules(&plan.destination))
            });
            let rt = run(&["read-tree", &plan.head]);
            (rt, sub.join().unwrap())
        })
    };
    read_tree_res?;
    // A submodule belongs to another repository, so it has no edits to attribute.
    let mut submodules = live_submodules_res?;
    let (diff_res, ls_res) = std::thread::scope(|s| {
        let req_d = req_id.clone();
        let req_ls = req_id;
        let run_ref = &run;
        let d = s.spawn(move || {
            crate::logs::scoped(req_d, || {
                run_ref(&[
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--name-only",
                    "-z",
                ])
            })
        });
        let ls = s.spawn(move || {
            crate::logs::scoped(req_ls, || {
                run_ref(&["ls-files", "-t", "--stage", "--others", "-z"])
            })
        });
        (d.join().unwrap(), ls.join().unwrap())
    });
    let diff_names = diff_res?;
    let ls_out = ls_res?;
    let mut raw_paths: Vec<&[u8]> = diff_names
        .split(|&v| v == 0)
        .filter(|v| !v.is_empty())
        .collect();
    for row in ls_out.split(|&v| v == 0).filter(|v| !v.is_empty()) {
        ensure!(
            row.len() >= 3 && row[1] == b' ',
            "The original feature base is unavailable"
        );
        let tag = row[0];
        let rest = &row[2..];
        if tag == b'?' {
            raw_paths.push(rest);
        } else if rest.starts_with(b"160000 ")
            && let Some((_, path)) = std::str::from_utf8(rest)?.split_once('\t')
        {
            submodules.insert(path.into());
        }
    }
    let mut result = BTreeSet::new();
    for path in raw_paths {
        let p = std::str::from_utf8(path)?;
        validate_path(p)?;
        if !Path::new(p).ancestors().any(|dir| submodules.contains(dir)) {
            result.insert(p.to_owned());
        }
    }
    let mut cache = DIRTY_CACHE.lock().unwrap();
    if cache.len() >= 64 {
        cache.clear();
    }
    cache.insert(cache_key, result.clone());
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
    type FeatureCacheKey = (String, String, String, String, String, PathBuf, String);
    type FeatureCacheValue = (String, Vec<String>, String);
    type FeatureCacheMap = std::collections::HashMap<FeatureCacheKey, FeatureCacheValue>;
    static FEATURE_CACHE: std::sync::LazyLock<std::sync::Mutex<FeatureCacheMap>> =
        std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let cache_key = (
        plan.patch_id.clone(),
        plan.before.clone(),
        plan.after.clone(),
        plan.head.clone(),
        plan.branch.clone(),
        plan.destination.clone(),
        plan.attribution.to_string(),
    );
    if paths.dir.join("design.patch").is_file()
        && let Some(cached) = FEATURE_CACHE.lock().unwrap().get(&cache_key).cloned()
    {
        return Ok(cached);
    }
    let computed = compute_feature(plan, paths)?;
    let mut cache = FEATURE_CACHE.lock().unwrap();
    if cache.len() >= 64 {
        cache.clear();
    }
    cache.insert(cache_key, computed.clone());
    Ok(computed)
}

fn compute_feature(plan: &Plan, paths: &Inputs) -> Result<(String, Vec<String>, String)> {
    if plan.branch.is_empty() {
        let work = tempfile::tempdir()?;
        let h = work.path().join("head");
        fs::create_dir(&h)?;
        let patch = work.path().join("feature.patch");
        source::diff(&h, &paths.result, &patch)?;
        return Ok((fs::read_to_string(patch)?, vec![], String::new()));
    }
    let include = as_set(&plan.attribution["include"])?;
    let exclude = as_set(&plan.attribution["exclude"])?;
    ensure!(
        include.is_disjoint(&exclude),
        "A file cannot be both included and excluded"
    );
    let dirty = dirty_paths(plan, &paths.base)?;
    if dirty.is_empty() {
        return Ok((
            fs::read_to_string(paths.dir.join("design.patch"))?,
            vec![],
            String::new(),
        ));
    }
    let work = tempfile::tempdir()?;
    let h = work.path().join("head");
    let f = work.path().join("feature");
    fs::create_dir(&h)?;
    fs::create_dir(&f)?;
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
    let patch_feature = work.path().join("feature.patch");
    let patch_proposed = work.path().join("proposed.patch");
    let difference = |base: &Path, result: &Path, out: &Path| -> Result<String> {
        if tree(base)? == tree(result)? {
            return Ok(String::new());
        }
        source::diff(base, result, out)?;
        Ok(fs::read_to_string(out)?)
    };
    let (feature_diff, proposed_diff) = std::thread::scope(|s| {
        let a = s.spawn(|| difference(&h, &f, &patch_feature));
        let b = s.spawn(|| difference(&h, &proposed, &patch_proposed));
        (a.join().unwrap(), b.join().unwrap())
    });
    Ok((feature_diff?, disputed, proposed_diff?))
}

// A new ignore rule could hide a file after a successful physical write.
// Check the proposed files against the target index and the replayed rules
// before changing the checkout.
fn ignored_inputs(plan: &Plan, work: &Path) -> Result<()> {
    if plan.branch.is_empty() {
        return Ok(());
    }
    let git_dir = checkout::git_dir(&plan.destination)?;
    let output = Command::new("git")
        .current_dir(work)
        .env("GIT_DIR", &git_dir)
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

fn same_git_view(a: &Tree, b: &Tree) -> Result<bool> {
    if a.len() != b.len() {
        return Ok(false);
    }
    for ((ka, va), (kb, vb)) in a.iter().zip(b.iter()) {
        if ka != kb {
            return Ok(false);
        }
        if va == vb {
            continue;
        }
        match (va.split_once(':'), vb.split_once(':')) {
            (Some((ma, ha)), Some((mb, hb))) if ma != "link" && mb != "link" => {
                if ha != hb
                    || (u32::from_str_radix(ma, 8)? & 0o100)
                        != (u32::from_str_radix(mb, 8)? & 0o100)
                {
                    return Ok(false);
                }
            }
            _ => return Ok(false),
        }
    }
    Ok(true)
}

fn replay_work(paths: &Inputs, plan: &Plan, work: &Path) -> Result<(Tree, Result<()>)> {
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
    let req_id = crate::logs::request_id();
    let (work_tree_res, ignored_res) = std::thread::scope(|s| {
        let wt = s.spawn(|| tree(work));
        let ig = s.spawn(|| crate::logs::scoped(req_id, || ignored_inputs(plan, work)));
        (wt.join().unwrap(), ig.join().unwrap())
    });
    Ok((work_tree_res?, ignored_res))
}

fn capture_destination(plan: &Plan, work: &Path) -> Result<Tree> {
    let captured = source::capture(&plan.destination, work)?;
    let cur_branch = branch(&plan.destination)?;
    let work_tree = tree(work)?;
    ensure!(
        captured.head == plan.head
            && captured.index == plan.index
            && cur_branch == plan.branch
            && tree_hash(&work_tree)? == plan.after,
        "The captured destination differs from the reviewed source"
    );
    Ok(work_tree)
}

pub(crate) struct Run {
    lease: Lease,
    task: Task,
    plan: Plan,
    paths: Inputs,
    destination: bool,
    background: bool,
    checks: Vec<Requirement>,
    diagnostics: Vec<Vec<String>>,
    private: bool,
    claim: Option<String>,
}

pub(crate) fn start_verification(
    store: &Store,
    task: &Task,
    input: &Value,
    private: bool,
    background: bool,
) -> Result<(Value, Run)> {
    let _guard = checkout::lock(&store.home, &task.checkout)?;
    let current = store.get(&task.id)?;
    ensure!(current.checkout == task.checkout, "Destination changed");
    let (paths, mut plan) = Inputs::load(store, &current, input)?;
    ensure!(!plan.verifying(), "Verification already running");
    ensure!(
        input.get("argv").is_none() && input.get("checks").is_none(),
        "Register project commands with verification.plan"
    );
    let ids: Vec<String> = input
        .get("checkIds")
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()?
        .unwrap_or_default();
    let diagnostics = if let Some(raw) = input.get("commands") {
        ensure!(private, "Run project commands from the trusted CLI");
        ensure!(
            ids.is_empty(),
            "A registered check cannot accept a replacement command"
        );
        serde_json::from_value(raw.clone())?
    } else {
        Vec::new()
    };
    let pos_result = position(&plan)?;
    ensure!(
        matches!(
            pos_result.0,
            Position::Before | Position::Detached | Position::After
        ),
        "Checkout moved. Inspect it before verifying."
    );
    let destination = pos_result.0 == Position::After;
    let files = plan.files.iter().map(|file| &file.path).collect::<Vec<_>>();
    let lease = Lease::new(&task.id, plan.target(), serde_json::to_string(&files)?);
    plan.run_id = Some(lease.id.clone());
    plan.verification_scope = Some(if destination { "destination" } else { "replay" }.into());
    if !destination {
        plan.status = PatchStatus::Prepared;
        // A reversion followed by another application is a new destination.
        plan.destination_checks = Receipt::default();
    }
    let claim = input["claimId"].as_str();
    let (current, board, registry, checks) =
        store.participant(&task.id, private, claim, |task| {
            let board = plan.board(store, task)?;
            let registry = plan.registry(store, &board)?;
            let checks = if ids.is_empty() {
                Vec::new()
            } else {
                registry
                    .as_ref()
                    .context(
                        "Register project checks with verification.plan before running checks by ID",
                    )?
                    .select(&ids)?
            };
            plan.receipt_mut().begin(&checks, destination);
            paths.save(&plan)?;
            Ok((task.clone(), board, registry, checks))
        })?;
    let report = if background {
        report_with(
            store,
            &current,
            &plan,
            &paths,
            private,
            Some(pos_result),
            false,
            true,
            Some((&board, registry.as_ref())),
        )?
    } else {
        let mut gaps = current.gaps();
        let required = plan.check_gaps(&current, &board).and_then(|()| {
            registry
                .as_ref()
                .context("Register project checks with verification.plan on the checkout machine.")
        });
        let required_reg = match required {
            Ok(reg) => Some(reg),
            Err(e) => {
                gaps.push(e.to_string());
                None
            }
        };
        let checks_plan = required_reg.or(registry.as_ref());
        let rows = plan.receipt().rows(checks_plan, true);
        if required_reg.is_some() {
            for row in &rows {
                if row["status"] != CheckStatus::Passed {
                    gaps.push(format!(
                        "{}: {}",
                        row["name"].as_str().unwrap_or("Check"),
                        row["status"].as_str().unwrap_or("missing")
                    ));
                }
            }
        }
        if let Err(e) = crate::reconcile::can_deliver(store, &current) {
            gaps.push(e.to_string());
        }
        if matches!(pos_result.0, Position::Changed | Position::Mixed) {
            gaps.push(
                "Checkout changed. Inspect the destination and refresh before applying.".into(),
            );
        }
        if plan.branch.is_empty() {
            gaps.push("Adapt to a checkout to apply this standalone design.".into());
        }
        json!({
            "patchId": plan.patch_id,
            "revisionId": plan.revision_id,
            "candidateId": plan.candidate_id,
            "planId": plan.plan_id,
            "runId": plan.run_id,
            "verificationScope": plan.verification_scope,
            "checks": rows,
            "gaps": gaps,
        })
    };
    Ok((
        report,
        Run {
            lease,
            task: current,
            plan,
            paths,
            destination,
            background,
            checks,
            diagnostics,
            private,
            claim: claim.map(str::to_owned),
        },
    ))
}

impl Run {
    // Update a single receipt under a fresh short lock. Re-read the journal
    // because attribution and cancellation can change during project commands.
    fn publish(
        &self,
        store: &Store,
        edit: impl FnOnce(&mut Receipt),
        finish: bool,
        validated: bool,
    ) -> Result<Option<Value>> {
        let _guard = checkout::lock(&store.home, &self.task.checkout)?;
        self.lease.current()?;
        let (paths, mut plan) =
            Inputs::load(store, &self.task, &json!({"patchId":self.plan.patch_id}))?;
        ensure!(
            plan.run_id.as_ref() == Some(&self.lease.id),
            "Verification was superseded"
        );
        let cached_pos = if finish {
            let pos_result = position(&plan)?;
            ensure!(
                if self.destination {
                    pos_result.0 == Position::After
                } else {
                    matches!(pos_result.0, Position::Before | Position::Detached)
                },
                "Checkout changed during verification"
            );
            Some(pos_result)
        } else {
            None
        };
        let (task, board, registry) =
            store.participant(&self.task.id, self.private, self.claim.as_deref(), |task| {
                let board = plan.board(store, task)?;
                let registry = plan.registry(store, &board)?;
                edit(plan.receipt_mut());
                if finish {
                    plan.run_id = None;
                    if !self.destination {
                        plan.status = if plan.replay.passed(registry.as_ref()) {
                            PatchStatus::Verified
                        } else if plan
                            .replay
                            .rows(registry.as_ref(), false)
                            .iter()
                            .any(|c| c["status"] == CheckStatus::Failed)
                        {
                            PatchStatus::Failed
                        } else {
                            PatchStatus::Prepared
                        };
                    }
                } else if task.implementation["runId"] == self.lease.id
                    && task.implementation["patchId"] == plan.patch_id
                    && task.implementation.status() == Some(ImplementationStatus::Verifying)
                {
                    task.implementation["checks"] = json!(
                        plan.receipt()
                            .rows(registry.as_ref(), true)
                            .iter()
                            .filter(|row| row["id"].is_string())
                            .map(|row| json!({"id":row["id"],"status":row["status"]}))
                            .collect::<Vec<_>>()
                    );
                }
                self.lease.current()?;
                paths.save(&plan)?;
                Ok((task.clone(), board, registry))
            })?;
        if finish {
            let mut result = report_with(
                store,
                &task,
                &plan,
                &paths,
                self.private,
                cached_pos,
                validated,
                true,
                Some((&board, registry.as_ref())),
            )?;
            result["runId"] = json!(self.lease.id);
            Ok(Some(result))
        } else {
            Ok(None)
        }
    }
}

fn check_protected<'a>(
    work: &Path,
    protected: &[(&'a str, Option<&str>)],
) -> Result<Option<&'a str>> {
    if protected.len() < 16 {
        for &(path, expected) in protected {
            if entry(&work.join(path))?.as_deref() != expected {
                return Ok(Some(path));
            }
        }
        return Ok(None);
    }
    let threads = std::thread::available_parallelism()
        .map_or(4, |n| n.get())
        .min(8)
        .min(protected.len());
    let chunk_size = protected.len().div_ceil(threads);
    std::thread::scope(|s| {
        let handles: Vec<_> = protected
            .chunks(chunk_size)
            .map(|chunk| {
                s.spawn(move || -> Result<Option<&'a str>> {
                    for &(path, expected) in chunk {
                        if entry(&work.join(path))?.as_deref() != expected {
                            return Ok(Some(path));
                        }
                    }
                    Ok(None)
                })
            })
            .collect();
        let mut first_modified = None;
        for handle in handles {
            let found = handle.join().unwrap()?;
            if first_modified.is_none() && found.is_some() {
                first_modified = found;
            }
        }
        Ok(first_modified)
    })
}

pub(crate) fn finish_verification(store: &Store, run: Run) -> Result<Value> {
    run.lease.current()?;
    let scratch = tempfile::tempdir()?;
    let work = scratch.path().join("verification");
    let result: Result<Tree> = (|| {
        let patch = run.paths.dir.join("design.patch");
        ensure!(
            source::digest(&patch)? == run.plan.design_hash,
            "The reviewed source, base or patch changed. Review a new revision."
        );
        let req_id = crate::logs::request_id();
        let (trees_res, scope_res, work_res) = std::thread::scope(|s| {
            let run_ref = &run;
            let work_ref = &work;
            let req_sc = req_id.clone();
            let req_wk = req_id;
            let t = s.spawn(move || -> Result<(Tree, Tree)> {
                let (before_tree, after_tree) =
                    checkout::trees_pair(&run_ref.paths.base, &run_ref.paths.result)?;
                let (before_hash, after_hash) = std::thread::scope(|s2| {
                    let bh = s2.spawn(|| tree_hash(&before_tree));
                    let ah = tree_hash(&after_tree);
                    (bh.join().unwrap(), ah)
                });
                ensure!(
                    before_hash? == run_ref.plan.before && after_hash? == run_ref.plan.after,
                    "The reviewed source, base or patch changed. Review a new revision."
                );
                Ok((before_tree, after_tree))
            });
            let sc = s.spawn(move || -> Result<()> {
                crate::logs::scoped(req_sc, || {
                    if run_ref.plan.candidate_id.is_some() {
                        crate::write_scope::validate(
                            &run_ref.paths.base,
                            &run_ref.paths.result,
                            &run_ref.task.implementation["scope"],
                        )?;
                    }
                    Ok(())
                })
            });
            let wk = s.spawn(move || -> Result<(Tree, Option<Result<()>>)> {
                crate::logs::scoped(req_wk, || {
                    if run_ref.destination {
                        Ok((capture_destination(&run_ref.plan, work_ref)?, None))
                    } else {
                        let (work_tree, ignored_res) =
                            replay_work(&run_ref.paths, &run_ref.plan, work_ref)?;
                        Ok((work_tree, Some(ignored_res)))
                    }
                })
            });
            (t.join().unwrap(), sc.join().unwrap(), wk.join().unwrap())
        });
        let (_, after_tree) = trees_res?;
        scope_res?;
        let (work_tree, ignored_res) = work_res?;
        if let Some(ignored_res) = ignored_res {
            ensure!(
                same_git_view(&work_tree, &after_tree)?,
                "Replayed patch differs from the reviewed snapshot"
            );
            ignored_res?;
        }
        Ok(work_tree)
    })();
    let name = if run.destination {
        "Destination capture"
    } else {
        "Patch replay"
    };
    let (base, before) = match result {
        Ok(before_tree) => (
            check(
                name,
                CheckStatus::Passed,
                "Matches the entire reviewed source copy",
            ),
            Some(before_tree),
        ),
        Err(e) => (check(name, CheckStatus::Failed, &e.to_string()), None),
    };
    if base["status"] == CheckStatus::Failed
        || (run.checks.is_empty() && run.diagnostics.is_empty())
    {
        return run
            .publish(store, |receipt| receipt.replay = Some(base), true, false)?
            .context("Missing verification report");
    }
    let mut pending_replay = if run.background {
        run.publish(store, |receipt| receipt.replay = Some(base), false, false)?;
        None
    } else {
        if run.claim.is_some() {
            store.claimed(&run.task.id, run.claim.as_deref(), None, |_| Ok(()))?;
        }
        Some(base)
    };
    let logs = run.paths.dir.join("checks");
    fs::create_dir_all(&logs)?;
    let before = before.unwrap();
    // Checks may share generated artifacts, but deleted source files must
    // stay absent from the replay just as on the reviewed candidate.
    let protected = before
        .iter()
        .map(|(path, stamp)| (path.as_str(), Some(stamp.as_str())))
        .chain(
            run.plan
                .files
                .iter()
                .filter(|file| file.after.is_none())
                .map(|file| (file.path.as_str(), None)),
        )
        .collect::<Vec<_>>();
    let checks = run
        .checks
        .iter()
        .map(|c| (Some(c), &[][..]))
        .chain(run.diagnostics.iter().map(|argv| (None, argv.as_slice())));
    let mut checks = checks.peekable();
    while let Some((requirement, argv)) = checks.next() {
        let mut item = verification::execute(&run.lease, store, &work, &logs, requirement, argv)?;
        let last = checks.peek().is_none();
        let (modified, validated_res) = if last {
            std::thread::scope(|s| {
                let v = s.spawn(|| run.paths.validate(&run.plan));
                let m = check_protected(&work, &protected);
                (m, Some(v.join().unwrap()))
            })
        } else {
            (check_protected(&work, &protected), None)
        };
        let mut issue = None;
        if let Some(path) = modified? {
            issue = Some(check(
                "Source integrity",
                CheckStatus::Failed,
                &format!("Project checks modified {path}"),
            ));
            item["status"] = json!(CheckStatus::Failed);
            item["detail"] = json!("The check modified the source");
        }
        // Never save the final pass separately from the generation commit.
        // A crash between those writes would let a replay-only retry earn it.
        let finish = issue.is_some() || last;
        if finish {
            match validated_res {
                Some(res) => res?,
                None => run.paths.validate(&run.plan)?,
            }
        }
        let replay_row = pending_replay.take();
        let report = run.publish(
            store,
            |receipt| {
                if let Some(replay_row) = replay_row {
                    receipt.replay = Some(replay_row);
                }
                if let Some(test) = requirement {
                    receipt.results.insert(test.id.clone(), item);
                } else {
                    receipt.diagnostics.push(item);
                }
                if let Some(failure) = issue {
                    receipt.diagnostics.push(failure);
                }
            },
            finish,
            finish,
        )?;
        if let Some(report) = report {
            return Ok(report);
        }
    }
    bail!("Missing verification report")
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
    let (head, cur_branch) = checkout::head_and_branch(root)?;
    Ok(cur_branch == plan.branch
        && head == plan.head
        && hash(git(root, &["ls-files", "--stage", "-z"])?) == plan.index)
}

fn position(plan: &Plan) -> Result<(Position, Vec<String>)> {
    if plan.branch.is_empty() {
        return Ok((Position::Detached, vec![]));
    }
    if let Ok((head, cur_branch)) = checkout::head_and_branch(&plan.destination)
        && (head != plan.head || cur_branch != plan.branch)
    {
        return Ok((
            Position::Changed,
            vec!["Git branch, HEAD or staging changed".into()],
        ));
    }
    let manifest = source::inspect(&plan.destination)?;
    let cur_branch = branch(&plan.destination)?;
    if manifest.head != plan.head || manifest.index != plan.index || cur_branch != plan.branch {
        return Ok((
            Position::Changed,
            vec!["Git branch, HEAD or staging changed".into()],
        ));
    }
    let files: Tree = manifest
        .files()
        .iter()
        .map(|(p, stamp)| {
            Ok((
                p.to_str().context("Non-UTF-8 manifest path")?.to_owned(),
                stamp.clone(),
            ))
        })
        .collect::<Result<_>>()?;
    let current = tree_hash(&files)?;
    let mut before = true;
    let mut after = true;
    let mut conflicts = Vec::new();
    let mut completed = Vec::new();
    for edit in &plan.files {
        let actual = match files.get(&edit.path) {
            Some(stamp) => Some(stamp.clone()),
            None => entry(&plan.destination.join(&edit.path))?,
        };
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
    let undo = matches!(plan.status, PatchStatus::Undoing | PatchStatus::Undone);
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

fn observed_status(plan: &Plan, pos: &Position) -> PatchStatus {
    match (&plan.status, pos) {
        (PatchStatus::Applying | PatchStatus::Applied, Position::After) => PatchStatus::Applied,
        (PatchStatus::Undoing | PatchStatus::Undone, Position::Before) => PatchStatus::Undone,
        (PatchStatus::Applying, Position::Before) => PatchStatus::Verified,
        (PatchStatus::Undoing, Position::After) => PatchStatus::Applied,
        (PatchStatus::Applied, Position::Before) => PatchStatus::Reverted,
        (_, Position::Mixed) => PatchStatus::Recovery,
        (_, Position::Changed) | (PatchStatus::Undone, Position::After) => PatchStatus::Drifted,
        // An external agent may have applied the patch using its own tools.
        // Verify its destination, but never claim authority to undo its work.
        (_, Position::After) => PatchStatus::Present,
        (PatchStatus::Verified, _) => PatchStatus::Verified,
        (PatchStatus::Failed, _) => PatchStatus::Failed,
        _ => PatchStatus::Prepared,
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
                Some(source::digest(&target)?.as_str()) == edit.before.as_deref().map(contents),
                "Missing original contents for {}",
                edit.path
            );
        }
    }
    Ok(())
}

fn write(
    store: &Store,
    task: &Task,
    paths: &Inputs,
    plan: &mut Plan,
    undo: bool,
) -> Result<(Position, Vec<String>)> {
    ensure!(
        !task.standalone,
        "Adapt this design in a checkout before applying it"
    );
    ensure!(
        task.checkout == plan.destination && plan.destination.canonicalize()? == plan.destination,
        "Checkout changed"
    );
    let (pos, drift) = position(plan)?;
    let status = observed_status(plan, &pos);
    let expected = if undo {
        PatchStatus::Undone
    } else {
        PatchStatus::Applied
    };
    if status == expected {
        plan.status = status;
        paths.save(plan)?;
        return Ok((pos, drift));
    }
    if undo {
        ensure!(
            status == PatchStatus::Applied,
            "Only a verified application from this task can be undone. Inspect changes."
        );
    } else {
        crate::reconcile::can_deliver(store, task)?;
        ensure!(
            plan.run_id.is_none() && status == PatchStatus::Verified && pos == Position::Before,
            "Verify the patch against the current destination first. Inspect changes."
        );
        let required = plan.requirements(store, task)?;
        ensure!(
            plan.replay.passed(Some(&required)),
            "Run and pass the project checks on this patch"
        );
        paths.validate(plan)?;
        store_before(paths, plan)?;
    }
    let (source, start, end) = if undo {
        (paths.dir.join("before"), Position::After, Position::Before)
    } else {
        (paths.result.clone(), Position::Before, Position::After)
    };
    ensure!(
        position(plan)?.0 == start,
        "Checkout changed during preflight"
    );
    // Record the decision against the saved task. The caller's checkout lock
    // covers the writes, so other requests need not wait for them. After an
    // interruption the journal and the files show how far they came.
    store.update(&task.id, |current| {
        ensure!(current.checkout == plan.destination, "Destination changed");
        if !undo {
            let required = plan.requirements(store, current)?;
            ensure!(
                plan.replay.passed(Some(&required)),
                "Run and pass the project checks on this patch"
            );
        }
        if let Some(run) = plan.run_id.take() {
            runs::cancel(&run);
        }
        plan.destination_checks = Receipt::default();
        plan.operation_id = Some(id());
        plan.status = if undo {
            PatchStatus::Undoing
        } else {
            PatchStatus::Applying
        };
        paths.save(plan)
    })?;
    for edit in &plan.files {
        install_one(plan, edit, &source, undo)?;
    }
    let final_pos = position(plan)?;
    ensure!(
        final_pos.0 == end,
        "The checkout needs inspection after writing. Do not retry blindly."
    );
    plan.status = expected;
    paths.save(plan)?;
    Ok(final_pos)
}

fn report(store: &Store, task: &Task, plan: &Plan, paths: &Inputs, private: bool) -> Result<Value> {
    report_with(store, task, plan, paths, private, None, false, true, None)
}

#[allow(clippy::too_many_arguments)]
fn report_with(
    store: &Store,
    task: &Task,
    plan: &Plan,
    paths: &Inputs,
    private: bool,
    cached_position: Option<(Position, Vec<String>)>,
    already_validated: bool,
    include_feature: bool,
    precomputed: Option<(&Task, Option<&Registry>)>,
) -> Result<Value> {
    let ((pos, drift), feature_result) = if include_feature {
        let req_id = crate::logs::request_id();
        std::thread::scope(|s| {
            let feat = s.spawn(|| crate::logs::scoped(req_id, || feature(plan, paths)));
            let pos_val = cached_position.unwrap_or_else(|| inspect_position(plan));
            (pos_val, feat.join().unwrap())
        })
    } else {
        (
            cached_position.unwrap_or_else(|| inspect_position(plan)),
            Ok((String::new(), Vec::new(), String::new())),
        )
    };
    let mut status = observed_status(plan, &pos);
    let mut gaps = task.gaps();
    let owned_board_and_reg = match precomputed {
        Some(_) => None,
        None => Some(plan.board(store, task).map(|board| {
            let reg = plan.registry(store, &board);
            (board, reg)
        })),
    };
    #[allow(clippy::too_many_arguments)]
    fn resolve_required<'a>(
        plan: &Plan,
        paths: &Inputs,
        task: &Task,
        board: &Task,
        reg_opt: Option<&'a Registry>,
        reg_err: Option<&anyhow::Error>,
        already_validated: bool,
        gaps: &mut Vec<String>,
    ) -> Option<&'a Registry> {
        if let Err(e) = plan.check_gaps(task, board) {
            gaps.push(e.to_string());
            return None;
        }
        if let Some(e) = reg_err {
            gaps.push(e.to_string());
            return None;
        }
        let Some(reg) = reg_opt else {
            gaps.push(
                "Register project checks with verification.plan on the checkout machine.".into(),
            );
            return None;
        };
        if !already_validated
            && plan.run_id.is_none()
            && plan.receipt().passed(Some(reg))
            && let Err(e) = paths.validate(plan)
        {
            gaps.push(e.to_string());
            return None;
        }
        Some(reg)
    }
    let (registry, visible_reg) = match precomputed {
        Some((board, reg)) => (
            resolve_required(
                plan,
                paths,
                task,
                board,
                reg,
                None,
                already_validated,
                &mut gaps,
            ),
            reg,
        ),
        None => match owned_board_and_reg.as_ref().unwrap() {
            Ok((board, reg_res)) => {
                let (reg_opt, reg_err) = match reg_res {
                    Ok(opt) => (opt.as_ref(), None),
                    Err(e) => (None, Some(e)),
                };
                (
                    resolve_required(
                        plan,
                        paths,
                        task,
                        board,
                        reg_opt,
                        reg_err,
                        already_validated,
                        &mut gaps,
                    ),
                    reg_opt,
                )
            }
            Err(e) => {
                gaps.push(e.to_string());
                (None, None)
            }
        },
    };
    let active = plan.verifying();
    let replay_passed = plan.run_id.is_none() && plan.replay.passed(registry);
    let destination_verified =
        pos == Position::After && plan.run_id.is_none() && plan.destination_checks.passed(registry);
    if status == PatchStatus::Verified && !replay_passed {
        status = PatchStatus::Prepared;
    }
    let checks_plan = registry.or(visible_reg);
    let mut checks = plan.receipt().rows(checks_plan, active);
    if plan.receipt().replay.is_none() && !plan.checks.is_empty() {
        checks.extend(plan.checks.clone());
    }
    if active {
        if matches!(
            status,
            PatchStatus::Prepared | PatchStatus::Verified | PatchStatus::Failed
        ) {
            status = PatchStatus::Verifying;
        }
    } else if plan.run_id.is_some() {
        if pos == Position::Before {
            status = PatchStatus::Interrupted;
        }
        gaps.push("Verification was interrupted. Rerun the selected checks.".into());
    } else if !replay_passed
        && status == PatchStatus::Prepared
        && plan
            .replay
            .replay
            .as_ref()
            .is_some_and(|r| r["status"] == CheckStatus::Passed)
    {
        status = PatchStatus::Replayed;
    }
    if registry.is_some() {
        for row in &checks {
            if row["status"] != CheckStatus::Passed {
                gaps.push(format!(
                    "{}: {}",
                    row["name"].as_str().unwrap_or("Check"),
                    row["status"].as_str().unwrap_or("missing")
                ));
            }
        }
    }
    if let Err(e) = crate::reconcile::can_deliver(store, task) {
        gaps.push(e.to_string());
    }
    if matches!(pos, Position::Changed | Position::Mixed) {
        gaps.push("Checkout changed. Inspect the destination and refresh before applying.".into());
    }
    if plan.branch.is_empty() {
        gaps.push("Adapt to a checkout to apply this standalone design.".into());
    }
    let can_apply = gaps.is_empty()
        && replay_passed
        && status == PatchStatus::Verified
        && pos == Position::Before
        && !active;
    let patch = paths.dir.join("design.patch");
    let patch_bytes = fs::read(&patch)?;
    ensure!(
        hash(&patch_bytes) == plan.design_hash,
        "Stored patch changed"
    );
    let (feature, disputed, unfinished) = feature_result.unwrap_or_else(|err| {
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
    if !private {
        for item in &mut checks {
            if item["id"].is_null() && item["command"].is_array() {
                item["name"] = json!("Diagnostic");
            }
            if item["command"].is_array() && item["status"] == CheckStatus::Failed {
                item["detail"] = json!("Check failed. Inspect its log on the checkout machine.");
            }
            item.as_object_mut().unwrap().remove("cwd");
            item.as_object_mut().unwrap().remove("command");
            item.as_object_mut().unwrap().remove("log");
            if let Some(tests) = item.get_mut("tests").and_then(Value::as_object_mut) {
                tests.remove("names");
            }
        }
    }
    let mut v = json!({
        "patchId":plan.patch_id,"revisionId":plan.revision_id,"status":status,"files":changes,
        "candidateId":plan.candidate_id,"planId":plan.plan_id,
        "runId":plan.run_id.as_ref().filter(|_|active),
        "checkIds":checks_plan.map(|r|r.checks.iter().map(|c|&c.id).collect::<Vec<_>>()).unwrap_or_default(),
        "head":plan.head,"branch":plan.branch,"operationId":plan.operation_id,
        "designDiff":String::from_utf8_lossy(&patch_bytes),
        "featureDiff":feature,"disputed":disputed,"attributionDiff":unfinished,
        "verificationScope":plan.verification_scope,"destinationVerified":destination_verified,
        "checks":checks,"gaps":gaps,"drift":drift,"canApply":can_apply,
        "canUndo":status==PatchStatus::Applied,"destination":plan.destination,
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

pub fn status(store: &Store, task: &Task, patch_id: &str) -> Result<Value> {
    let _guard = checkout::lock(&store.home, &task.checkout)?;
    let current = store.get(&task.id)?;
    ensure!(current.checkout == task.checkout, "Destination changed");
    let task = &current;
    let (paths, plan) = Inputs::load(store, task, &json!({"patchId":patch_id}))?;
    report(store, task, &plan, &paths, true)
}

// A verdict can be the last outstanding requirement. Re-read the same
// delivery journal as Apply without running project code or issuing a write.
pub fn refresh_readiness(store: &Store, task: &Task) -> Result<()> {
    let info = &task.implementation;
    if candidate::active(task)
        && info.status() != Some(ImplementationStatus::Verifying)
        && let Some(id) = info["patchId"].as_str()
    {
        let report = status(store, task, id)?;
        implementation::record(store, task, implementation::Progress::Reviewed, &report)?;
    }
    Ok(())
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
    original: &Task,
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
        crate::reconcile::can_deliver(store, original)?;
        let (paths, plan) = Inputs::load(store, original, input)?;
        paths.validate(&plan)?;
        let registry = plan.requirements(store, original)?;
        ensure!(
            plan.run_id.is_none()
                && plan.target() == r.id
                && Some(&plan.attempt) == r.attempt.as_ref()
                && plan.replay.passed(Some(&registry))
                && plan.receipt().passed(Some(&registry)),
            "Run and pass the project checks on this patch"
        );
        checks["project"] = json!("passed");
    } else {
        let manifest: Value = serde_json::from_slice(&fs::read(store.manifest(task))?)?;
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
                    .filter(|c| c.status == CaseStatus::Ready)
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
                case.revision_id.as_ref() == Some(&r.id) && case.status == CaseStatus::Ready,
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
        results[&id] = json!({"context":context,"status":EvidenceStatus::Passed,"checks":passed,"fixtureDigest":fixture});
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
    let original = task;
    let projected;
    let mut board = task;
    let r = if rid == task.revisions[0].id {
        ensure!(
            input["candidateId"].is_null() && input["patchId"].is_null(),
            "Current cannot provide evidence for a patch"
        );
        let r = &task.revisions[0];
        ensure!(
            task.baseline
                && r.status == RevisionStatus::Ready
                && !r.superseded
                && r.review.is_some(),
            "Review Current first"
        );
        r
    } else {
        reviewed(store, task, rid)?;
        let candidate = if input["patchId"].is_string() {
            Inputs::load(store, task, input)?.1.candidate_id
        } else {
            input["candidateId"].as_str().map(str::to_owned)
        };
        if !input["ci"].is_null() {
            let gaps = task.gaps();
            ensure!(gaps.is_empty(), "Outstanding reviews: {}", gaps.join(", "));
            ensure!(
                candidate.is_some() || !implementation::requires_candidate(task),
                "Choose a reviewed implementation candidate"
            );
        }
        projected = implementation::target(store, task, candidate.as_deref())?;
        board = &projected;
        reviewed(store, board, candidate.as_deref().unwrap_or(rid))?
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
        out["ci"] = review_record(store, original, board, r, input, &snapshot)?;
    }
    ensure!(out != json!({}), "Request a decision, CI record or both");
    Ok(out)
}

// Hold the checkout and re-read the task, which may have moved while waiting.
fn current(store: &Store, task: &Task) -> Result<(checkout::Guard, Task)> {
    let guard = checkout::lock(&store.home, &task.checkout)?;
    let current = store.get(&task.id)?;
    ensure!(current.checkout == task.checkout, "Destination changed");
    Ok((guard, current))
}

/// Record the decision and review evidence for a delivery.
pub fn record_delivery(store: &Store, task: &Task, input: &Value) -> Result<Value> {
    let (_guard, task) = current(store, task)?;
    delivery_record(store, &task, input)
}

/// Register the project checks that a patch must pass.
pub fn plan_checks(store: &Store, task: &Task, input: &Value) -> Result<Value> {
    let (_guard, task) = current(store, task)?;
    store.claimed(&task.id, input["claimId"].as_str(), None, |task| {
        let design = arg(input, "revisionId")?;
        reviewed(store, task, design)?;
        let candidate = input["candidateId"].as_str();
        ensure!(
            candidate.is_some() || !implementation::requires_candidate(task),
            "Register checks for the reviewed implementation candidate"
        );
        let board = implementation::target(store, task, candidate)?;
        let target = candidate.unwrap_or(design);
        reviewed(store, &board, target)?;
        Registry::register(store, &board, design, target, input)
    })
}

pub fn prepare_patch(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Value> {
    let (_guard, task) = current(store, task)?;
    let (paths, plan) = prepare(store, &task, input)?;
    report(store, &store.get(&task.id)?, &plan, &paths, private)
}

pub fn inspect_patch(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Value> {
    if private
        && input["revisionId"].is_null()
        && input.get("candidateId").is_none()
        && input.get("planId").is_none()
    {
        return status(store, task, arg(input, "patchId")?);
    }
    let (_guard, task) = current(store, task)?;
    let (paths, plan) = Inputs::load(store, &task, input)?;
    report(store, &store.get(&task.id)?, &plan, &paths, private)
}

/// Stop the verification that the caller names.
pub fn cancel_patch(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Value> {
    let (_guard, task) = current(store, task)?;
    let (paths, plan) = Inputs::load(store, &task, input)?;
    let run = arg(input, "runId")?;
    ensure!(
        plan.run_id.as_deref() == Some(run),
        "Verification is no longer current"
    );
    store.participant(&task.id, private, input["claimId"].as_str(), |_| {
        runs::cancel(run);
        Ok(())
    })?;
    report(store, &store.get(&task.id)?, &plan, &paths, private)
}

/// How the reviewer confirmed a write: in Studio, or at the terminal prompt
/// of `design apply` and `design undo`.
#[derive(Clone, Copy, PartialEq)]
pub enum Confirmed {
    Studio,
    Terminal,
}

pub fn apply_patch(
    store: &Store,
    task: &Task,
    input: &Value,
    private: bool,
    by: Confirmed,
) -> Result<Value> {
    change_checkout(store, task, input, private, by, false)
}

pub fn undo_patch(
    store: &Store,
    task: &Task,
    input: &Value,
    private: bool,
    by: Confirmed,
) -> Result<Value> {
    change_checkout(store, task, input, private, by, true)
}

fn change_checkout(
    store: &Store,
    task: &Task,
    input: &Value,
    private: bool,
    by: Confirmed,
    undo: bool,
) -> Result<Value> {
    ensure!(
        private == (by == Confirmed::Terminal) && input["confirm"] == true,
        "Apply and undo require explicit reviewer confirmation for the selected patch"
    );
    let (_guard, task) = current(store, task)?;
    let (paths, mut plan) = Inputs::load(store, &task, input)?;
    let final_pos = write(store, &task, &paths, &mut plan, undo)?;
    report_with(
        store,
        &store.get(&task.id)?,
        &plan,
        &paths,
        private,
        Some(final_pos),
        false,
        true,
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Observation;

    fn fixture() -> Result<(tempfile::TempDir, Store, Task, Value)> {
        let sandbox = tempfile::tempdir()?;
        let root = sandbox.path().canonicalize()?;
        let checkout = root.join("checkout");
        fs::create_dir(&checkout)?;
        git(&checkout, &["init", "--quiet"])?;
        let picker = checkout.join("picker.js");
        let retired = checkout.join("retired.md");
        fs::write(
            &picker,
            "module.exports = 'title=Model layout=list debug=false'\n",
        )?;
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
        fs::write(
            &picker,
            "module.exports = 'title=Model layout=list debug=true'\n",
        )?;
        git(&checkout, &["add", "picker.js"])?;
        let unfinished = "module.exports = 'title=Next message layout=list debug=true'\n";
        fs::write(&picker, unfinished)?;
        fs::write(checkout.join("private.txt"), "unrelated\n")?;
        let store = Store::open(root.join("home"), 0)?;
        let mut task =
            crate::project::open(&store, &json!({"trusted":true,"checkout":checkout}), None)?;
        let baseline = store.snapshot(&task, &task.revisions[0]);
        let mut revision = Revision::draft("1b".into(), Some(task.revisions[0].id.clone()));
        let rid = revision.id.clone();
        let attempt = id();
        revision.attempt = Some(attempt.clone());
        let build = store.root(&task).join(&attempt);
        fs::create_dir(&build)?;
        let result = store.snapshot(&task, &revision);
        source::copy_tree(&baseline, &result)?;
        let selected = "module.exports = 'title=Next message layout=grid debug=true'\n";
        fs::write(result.join("picker.js"), selected)?;
        fs::write(
            result.join("picker.test.js"),
            r#"const test = require('node:test');
            const assert = require('node:assert/strict');
            test('grid layout', () => assert.match(require('./picker.js'), /layout=grid/));
            test('planner inputs', () => assert.deepEqual(JSON.parse(process.env.DESIGN_CHANGED_FILES),
              ['picker.js', 'picker.test.js', 'retired.md']));"#,
        )?;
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
        revision.status = RevisionStatus::Ready;
        let mut candidate = revision.clone();
        let cid = id();
        candidate.id = cid.clone();
        candidate.label = "Implementation".into();
        let candidate_attempt = id();
        candidate.attempt = Some(candidate_attempt.clone());
        for obs in &mut candidate.observations {
            obs.attempt = candidate_attempt.clone();
            obs.revision_id = cid.clone();
            obs.id = id();
        }
        candidate.review = Some(candidate.observations[0].id.clone());
        candidate.screen_review = Some(candidate.observations[1].id.clone());
        source::copy_tree(&build, &store.root(&task).join(&candidate_attempt))?;
        task.revisions.push(revision);
        task.revisions.push(candidate);
        task.locked_id = Some(rid.clone());
        candidate::test_adopt(&mut task, &cid);
        store.update(&task.id, |t| {
            *t = task.clone();
            Ok(())
        })?;
        let registration = json!({"revisionId":rid,"candidateId":cid,"checks":[
            {"id":"picker","purpose":"Grid layout","argv":["node","--test","picker.test.js"],"expectedTest":"picker.test.js"},
            {"id":"old","purpose":"Retire old file","argv":["node","-e","require('node:assert')(!require('node:fs').existsSync('retired.md'))"],
            "evidence":"assertion","review":"Checks the old file was removed"}
        ]});
        Ok((sandbox, store, task, registration))
    }

    fn verify(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Value> {
        let (_, run) = start_verification(store, task, input, private, false)?;
        finish_verification(store, run)
    }

    fn register(store: &Store, task: &Task, input: &Value) -> Result<Value> {
        let registered = plan_checks(store, task, input)?;
        let mut request = json!({"revisionId":input["revisionId"],"candidateId":input["candidateId"],"planId":registered["planId"]});
        let patch = prepare_patch(store, task, &request, true)?;
        request["patchId"] = patch["patchId"].clone();
        request["confirm"] = json!(true);
        Ok(request)
    }

    #[test]
    fn replay_diagnostics_and_substitution_cannot_grant_readiness() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        let inspection = prepare_patch(&store, &task, &json!({"revisionId":task.locked_id}), true)?;
        let legacy = json!({"patchId":inspection["patchId"],"confirm":true});
        let (paths, mut journal) = Inputs::load(&store, &task, &legacy)?;
        journal.status = PatchStatus::Applying;
        journal
            .checks
            .push(json!({"command":["node","--version"],"status":"passed"}));
        paths.save(&journal)?;
        assert_eq!(
            inspect_patch(&store, &task, &legacy, true)?["canApply"],
            false
        );
        assert!(apply_patch(&store, &task, &legacy, true, Confirmed::Terminal).is_err());
        registration["checks"][1]["argv"][2] = json!(
            "require('node:assert').ok(require('node:fs').existsSync('retired.md'),'missing assertion')"
        );
        let mut input = register(&store, &task, &registration)?;
        let replay = verify(&store, &task, &input, false)?;
        assert_eq!(replay["status"], "replayed");
        assert_eq!(replay["checks"][1]["status"], "missing");
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        assert!(apply_patch(&store, &task, &input, true, Confirmed::Terminal).is_err());
        input["checkIds"] = json!(["old"]);
        let failed = verify(&store, &task, &input, false)?;
        assert_eq!(failed["checks"][2]["status"], "failed");
        assert!(!failed.to_string().contains("missing assertion"));
        input["commands"] = json!([["node", "--version"]]);
        assert!(verify(&store, &task, &input, true).is_err());
        input.as_object_mut().unwrap().remove("checkIds");
        let rerun = verify(&store, &task, &input, true)?;
        assert_eq!(rerun["status"], "failed");
        assert_eq!(rerun["checks"][2]["status"], "failed");
        assert_eq!(rerun["checks"][3]["status"], "passed");
        registration["checks"][1]["argv"] = json!(["node", "--version"]);
        assert!(plan_checks(&store, &task, &registration).is_err());
        registration["checks"].as_array_mut().unwrap().pop();
        assert!(plan_checks(&store, &task, &registration).is_err());
        Ok(())
    }

    #[test]
    fn project_checks_cannot_restore_a_deleted_source_file() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        registration["checks"][1]["argv"][2] = json!(
            "const fs=require('node:fs');require('node:assert')(!fs.existsSync('retired.md'));fs.writeFileSync('retired.md','restored')"
        );
        let mut input = register(&store, &task, &registration)?;
        input["checkIds"] = json!(["picker", "old"]);
        let report = verify(&store, &task, &input, true)?;
        assert_eq!(report["canApply"], false);
        assert_eq!(report["checks"][2]["status"], "failed");
        assert!(arg(&report["checks"][3], "detail")?.contains("retired.md"));
        input["checkIds"] = json!(["picker"]);
        let rerun = verify(&store, &task, &input, true)?;
        assert_eq!(rerun["canApply"], false);
        assert_eq!(rerun["checks"][2]["status"], "failed");
        Ok(())
    }

    #[test]
    fn interruptions_and_replacements_retire_the_correct_results() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        let mut input = register(&store, &task, &registration)?;
        input["checkIds"] = json!(["picker", "old"]);
        let checked = verify(&store, &task, &input, false)?;
        assert_eq!(checked["canApply"], true, "{checked}");
        input["checkIds"] = json!(["old"]);
        let (running, run) = start_verification(&store, &task, &input, false, true)?;
        assert_eq!(running["status"], "verifying");
        assert_eq!(running["checks"][2]["status"], "pending");
        assert_eq!(
            inspect_patch(&store, &task, &input, false)?["canApply"],
            false
        );
        drop(run);
        let home = store.home.clone();
        drop(store);
        let store = Store::open(home, 0)?;
        let report = inspect_patch(&store, &task, &input, false)?;
        assert_eq!(report["checks"][1]["status"], "passed");
        assert_eq!(report["checks"][2]["status"], "interrupted");
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        assert_eq!(verify(&store, &task, &input, false)?["canApply"], true);
        let (running, run) = start_verification(&store, &task, &input, false, true)?;
        let mut cancel = input.clone();
        cancel["runId"] = running["runId"].clone();
        cancel_patch(&store, &task, &cancel, false)?;
        assert!(finish_verification(&store, run).is_err());
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        assert_eq!(verify(&store, &task, &input, false)?["canApply"], true);
        registration["checks"][0]["purpose"] = json!("Recheck layout");
        let changed = register(&store, &task, &registration)?;
        assert_ne!(changed["patchId"], input["patchId"]);
        assert_eq!(
            inspect_patch(&store, &task, &input, false)?["canApply"],
            false
        );
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        assert_eq!(
            inspect_patch(&store, &task, &changed, false)?["checks"][0]["status"],
            "missing"
        );
        Ok(())
    }

    #[test]
    fn a_disconnected_host_cannot_start_cancel_or_publish_verification() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        let task = store.update(&task.id, |t| {
            t.host = "t3".into();
            Ok(t.clone())
        })?;
        let host = json!({"host":"t3","sessionId":task.session_id,"marker":task.marker});
        let session = store.connect(&task.id, &host)?;
        assert!(plan_checks(&store, &task, &registration).is_err());
        registration["claimId"] = session["claimId"].clone();
        let mut input = register(&store, &task, &registration)?;
        input["checkIds"] = json!(["picker", "old"]);
        assert!(start_verification(&store, &task, &input, true, true).is_err());
        input["claimId"] = session["claimId"].clone();
        let (response, run) = start_verification(&store, &task, &input, true, true)?;
        store.disconnect(&task.id, &session)?;
        input["runId"] = response["runId"].clone();
        assert!(cancel_patch(&store, &task, &input, true).is_err());
        let error = finish_verification(&store, run).unwrap_err();
        assert!(error.to_string().contains("host claim"), "{error}");
        assert!(start_verification(&store, &task, &input, true, true).is_err());
        input.as_object_mut().unwrap().remove("claimId");
        let stopped = inspect_patch(&store, &task, &input, false)?;
        assert_eq!(stopped["status"], "interrupted");
        assert_eq!(stopped["canApply"], false);
        let reviewer = verify(&store, &task, &input, false)?;
        assert_eq!(reviewer["canApply"], true, "{reviewer}");
        assert_eq!(reviewer["checks"][1]["tests"]["passed"], 2);
        assert!(reviewer["checks"][1]["tests"]["names"].is_null());
        let local = inspect_patch(&store, &task, &input, true)?;
        assert_eq!(
            local["checks"][1]["tests"]["names"],
            json!(["grid layout", "planner inputs"])
        );
        Ok(())
    }

    #[test]
    fn repairs_and_new_requests_cannot_drop_a_failed_check_in_the_same_scope() -> Result<()> {
        let (_sandbox, store, task, mut registration) = fixture()?;
        registration["checks"][1]["argv"][2] =
            json!("require('node:assert').ok(require('node:fs').existsSync('retired.md'))");
        let mut original = register(&store, &task, &registration)?;
        original["checkIds"] = json!(["old"]);
        let failed = verify(&store, &task, &original, true)?;
        assert_eq!(failed["checks"][2]["status"], "failed");
        let replacement = id();
        let repaired = store.update(&task.id, |t| {
            let mut r = t.revision(arg(&registration, "candidateId")?)?.clone();
            t.edit(&r.id)?.superseded = true;
            r.id = replacement.clone();
            for obs in &mut r.observations {
                obs.revision_id = replacement.clone();
            }
            t.revisions.push(r);
            t.implementation["candidateId"] = json!(replacement);
            Ok(t.clone())
        })?;
        registration["candidateId"] = json!(replacement);
        let mut reduced = registration.clone();
        reduced["checks"].as_array_mut().unwrap().pop();
        let err = plan_checks(&store, &repaired, &reduced).unwrap_err();
        assert!(
            err.to_string().contains("Retain required check old"),
            "{err}"
        );
        let repaired = store.update(&task.id, |t| {
            t.implementation_history.push(t.implementation.clone());
            t.implementation["requestId"] = json!(id());
            Ok(t.clone())
        })?;
        let err = plan_checks(&store, &repaired, &reduced).unwrap_err();
        assert!(
            err.to_string().contains("Retain required check old"),
            "{err}"
        );
        let next = register(&store, &repaired, &registration)?;
        assert_ne!(original["planId"], next["planId"]);
        assert_ne!(original["patchId"], next["patchId"]);
        Ok(())
    }

    #[test]
    fn other_requests_continue_while_a_patch_is_written() -> Result<()> {
        let (sandbox, store, task, registration) = fixture()?;
        let mut input = register(&store, &task, &registration)?;
        input["checkIds"] = json!(["picker", "old"]);
        verify(&store, &task, &input, true)?;
        // Git asks this program for changed files before each check of a write.
        // Hold the first one after the journal says that writing has started.
        let (waiting, resume) = (sandbox.path().join("waiting"), sandbox.path().join("go"));
        let monitor = task.checkout.join(".git/monitor");
        let journal = store.root(&task).join("deliveries");
        fs::write(
            &monitor,
            format!(
                r#"#!/bin/sh
if grep -q '"status":"\(applying\|undoing\)"' '{}'/*/operation.json; then
    touch '{}'
    while ! test -f '{}'; do sleep 0.02; done
fi
printf 'token\0/\0'
"#,
                journal.display(),
                waiting.display(),
                resume.display()
            ),
        )?;
        fs::set_permissions(&monitor, fs::Permissions::from_mode(0o700))?;
        git(
            &task.checkout,
            &["config", "core.fsmonitor", ".git/monitor"],
        )?;
        for (undo, status) in [(false, "applied"), (true, "undone")] {
            let (answer, reply) = std::sync::mpsc::channel();
            let result = std::thread::scope(|s| -> Result<Value> {
                let writer = s.spawn(|| {
                    change_checkout(&store, &task, &input, false, Confirmed::Studio, undo)
                });
                while !waiting.exists() && !writer.is_finished() {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                s.spawn(|| answer.send(store.get(&task.id).is_ok()));
                let answered = reply.recv_timeout(std::time::Duration::from_secs(5));
                fs::write(&resume, "")?;
                let result = writer.join().unwrap()?;
                assert_eq!(answered, Ok(true), "{status} blocked another request");
                Ok(result)
            })?;
            assert_eq!(result["status"], status);
            fs::remove_file(&waiting)?;
            fs::remove_file(&resume)?;
        }
        Ok(())
    }

    #[test]
    fn dirty_feature_replay_apply_recover_and_undo() -> Result<()> {
        let (sandbox, store, task, registration) = fixture()?;
        let root = sandbox.path().canonicalize()?;
        let checkout = &task.checkout;
        let picker = checkout.join("picker.js");
        let retired = checkout.join("retired.md");
        let index = fs::read(checkout.join(".git/index"))?;
        let selected = "module.exports = 'title=Next message layout=grid debug=true'\n";
        let unfinished = "module.exports = 'title=Next message layout=list debug=true'\n";
        let mut input = register(&store, &task, &registration)?;
        let initial = inspect_patch(&store, &task, &input, true)?;
        assert_eq!(initial["disputed"], json!(["picker.js", "private.txt"]));
        input["taskEdits"] =
            json!({"picker.js":[{"before":"title=Model","after":"title=Next message"}]});
        input["exclude"] = json!(["private.txt"]);
        input["checkIds"] = json!(["picker", "old"]);
        let review = prepare_patch(&store, &task, &input, true)?;
        assert_eq!(review["disputed"], json!([]));
        assert!(
            arg(&review, "designDiff")?
                .contains("+module.exports = 'title=Next message layout=grid debug=true")
        );
        assert!(
            arg(&review, "featureDiff")?
                .contains("+module.exports = 'title=Next message layout=grid debug=false")
        );
        assert!(!arg(&review, "featureDiff")?.contains("private.txt"));
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        let verified = verify(&store, &task, &input, true)?;
        assert_eq!(verified["status"], "verified", "{verified}");
        assert_eq!(verified["canApply"], true);
        assert!(apply_patch(&store, &task, &input, true, Confirmed::Studio).is_err());
        fs::write(&picker, "external\n")?;
        assert_eq!(
            inspect_patch(&store, &task, &input, false)?["status"],
            "drifted"
        );
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        fs::write(&picker, unfinished)?;
        let (paths, mut plan) = Inputs::load(&store, &task, &input)?;
        store_before(&paths, &plan)?;
        plan.status = PatchStatus::Applying;
        paths.save(&plan)?;
        install_one(&plan, &plan.files[0], &paths.result, false)?;
        let recovery = inspect_patch(&store, &task, &input, false)?;
        assert_eq!(recovery["status"], "recovery");
        let remaining = arg(&recovery, "recoveryDiff")?;
        assert!(remaining.contains("picker.test.js") && remaining.contains("retired.md"));
        assert!(
            !remaining.contains("diff --git a/picker.js") && !remaining.contains("private.txt")
        );
        assert!(apply_patch(&store, &task, &input, false, Confirmed::Studio).is_err());
        for file in &plan.files[1..] {
            install_one(&plan, file, &paths.result, false)?;
        }
        drop(store);
        let store = Store::open(root.join("home"), 0)?;
        assert_eq!(
            apply_patch(&store, &task, &input, false, Confirmed::Studio)?["status"],
            "applied"
        );
        assert_eq!(fs::read_to_string(&picker)?, selected);
        assert!(!retired.exists());
        assert_eq!(fs::read(checkout.join(".git/index"))?, index);
        let mut diagnostic = input.clone();
        diagnostic.as_object_mut().unwrap().remove("checkIds");
        diagnostic["commands"] = json!([["node", "-e", "process.exit(1)"]]);
        let failed = verify(&store, &task, &diagnostic, true)?;
        assert_eq!(failed["destinationVerified"], false);
        assert_eq!(failed["canUndo"], true);
        drop(store);
        let store = Store::open(root.join("home"), 0)?;
        assert_eq!(inspect_patch(&store, &task, &input, true)?["canUndo"], true);
        let undone = undo_patch(&store, &task, &input, false, Confirmed::Studio)?;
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
