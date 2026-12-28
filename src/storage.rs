//! Show what uses disk space, remove what can be rebuilt, and delete a design.
//! Every change runs while no request, build or refresh can use the same files.
//! Trees move to a trash folder first, so nothing waits for slow deletion.
use crate::status::{PatchStatus, ReconciliationStatus, RevisionStatus};
use crate::{
    client::{Endpoint, confirmed},
    model::{Revision, Task, arg, id},
    scope::Scope,
    service::Service,
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    time::Duration,
};

const TRASH: &str = ".trash-";
const TEMPORARY: &str = ".tmp";
const LEFTOVER_AGE: Duration = Duration::from_secs(24 * 60 * 60);

type Inode = (u64, u64);

fn walk(path: &Path, visit: &mut dyn FnMut(&Path, &fs::Metadata)) {
    let Ok(meta) = path.symlink_metadata() else {
        return;
    };
    visit(path, &meta);
    if meta.is_dir() {
        for entry in entries(path) {
            walk(&entry, visit);
        }
    }
}

fn entries(dir: &Path) -> Vec<PathBuf> {
    let mut paths: Vec<_> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .collect();
    paths.sort();
    paths
}

fn name(path: &Path) -> &str {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
}

/// A folder itself, never a link to one.
fn is_dir(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|meta| meta.is_dir())
}

/// Disk space in use. A file with several links counts for its first owner.
fn used(path: &Path, seen: &mut HashSet<Inode>) -> u64 {
    let mut bytes = 0;
    walk(path, &mut |_, meta| {
        if seen.insert((meta.dev(), meta.ino())) {
            bytes += meta.blocks() * 512;
        }
    });
    bytes
}

/// Disk space that removing these trees returns. A file stays on disk while
/// another tree still links to it.
fn freed(paths: &[PathBuf]) -> u64 {
    let mut files: HashMap<Inode, (u64, u64, u64)> = HashMap::new();
    let mut bytes = 0;
    for path in paths {
        walk(path, &mut |_, meta| {
            if meta.is_dir() {
                bytes += meta.blocks() * 512;
            } else {
                files
                    .entry((meta.dev(), meta.ino()))
                    .or_insert((0, meta.nlink(), meta.blocks() * 512))
                    .0 += 1;
            }
        });
    }
    bytes
        + files
            .values()
            .filter(|(found, links, _)| found == links)
            .map(|(.., size)| size)
            .sum::<u64>()
}

/// Detached files on their way out. Leftovers of a stopped service are removed
/// by the next prune.
struct Trash(PathBuf);

impl Trash {
    fn new(home: &Path) -> Result<Self> {
        let dir = home.join(format!("{TRASH}{}", id()));
        fs::create_dir(&dir)?;
        Ok(Self(dir))
    }

    fn slot(&self) -> PathBuf {
        self.0.join(id())
    }

    fn take(&self, path: &Path) -> Result<()> {
        fs::rename(path, self.slot()).with_context(|| format!("Removing {}", path.display()))
    }

    fn empty(&self) {
        for path in entries(&self.0) {
            let _ = fs::remove_dir_all(&path).or_else(|_| fs::remove_file(&path));
        }
    }
}

impl Drop for Trash {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn report(store: &Store) -> Result<Value> {
    let home = &store.home;
    let mut seen = HashSet::new();
    let mut tasks = vec![];
    let mut designs = 0;
    let mut owned = HashSet::new();
    for key in store.ids()? {
        let task = store.get(&key)?;
        let mut bytes = 0;
        for path in belongings(store, &task, &store.others(&key)?) {
            bytes += used(&path, &mut seen);
            owned.insert(path);
        }
        designs += bytes;
        let changed = store
            .root(&task)
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| time.elapsed().ok());
        tasks.push(
            json!({"id":task.id,"name":task.name,"checkout":task.checkout,"bytes":bytes,
            "idleDays":changed.map(|age| age.as_secs() / 86400)}),
        );
    }
    tasks.sort_by_key(|task| std::cmp::Reverse(task["bytes"].as_u64()));
    let mut sizes = |paths: Vec<PathBuf>| -> u64 {
        paths
            .iter()
            .filter(|path| !owned.contains(*path))
            .map(|path| used(path, &mut seen))
            .sum()
    };
    let unowned = ["tasks", "jobs", "projects"]
        .iter()
        .flat_map(|dir| entries(&home.join(dir)))
        .collect();
    let categories = json!([
        {"id":"designs","bytes":designs},
        {"id":"caches","bytes":sizes(vec![home.join("cache")])},
        {"id":"releases","bytes":sizes(vec![home.join("network/releases")])},
        {"id":"exports","bytes":sizes(vec![home.join("exports"), home.join("downloads")])},
        {"id":"logs","bytes":sizes(vec![home.join("logs"), home.join("service.log")])},
        {"id":"unowned","bytes":sizes(unowned)},
        {"id":"other","bytes":sizes(vec![home.clone()])},
    ]);
    let total: u64 = categories
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["bytes"].as_u64())
        .sum();
    Ok(json!({"home":home,"bytes":total,"categories":categories,"tasks":tasks}))
}

/// Everything that only this task uses.
fn belongings(store: &Store, task: &Task, others: &[Task]) -> Vec<PathBuf> {
    let root = store.root(task);
    let mut attempts: BTreeSet<_> = task
        .revisions
        .iter()
        .flat_map(|r| {
            r.attempt
                .iter()
                .chain(r.observations.iter().map(|o| &o.attempt))
        })
        .filter(|attempt| !attempt.is_empty())
        .cloned()
        .collect();
    // A failed build leaves its patch and log without an observation.
    attempts.extend(entries(&root).iter().map(|path| name(path).to_owned()));
    let mut paths: Vec<_> = attempts
        .iter()
        .map(|attempt| store.home.join("jobs").join(attempt))
        .filter(|path| is_dir(path))
        .collect();
    paths.insert(0, root);
    paths.extend(project(store, task, others));
    paths
}

/// The generated source of a standalone design. Other checkouts are the user's.
fn project(store: &Store, task: &Task, others: &[Task]) -> Option<PathBuf> {
    let projects = store.home.join("projects");
    let folder = task.checkout.strip_prefix(&projects).ok()?.iter().next()?;
    let dir = projects.join(folder);
    let shared = others.iter().any(|other| {
        other.checkout.starts_with(&dir)
            || other
                .origin_checkout
                .as_ref()
                .is_some_and(|path| path.starts_with(&dir))
    });
    (task.standalone && !shared && is_dir(&dir)).then_some(dir)
}

#[derive(Default)]
struct Saving {
    count: u64,
    bytes: u64,
}

impl Saving {
    fn add(&mut self, count: usize, bytes: u64) {
        self.count += count as u64;
        self.bytes += bytes;
    }
}

#[derive(Default)]
struct Savings {
    caches: Saving,
    working_copies: Saving,
    replaced_builds: Saving,
    duplicates: Saving,
    leftovers: Saving,
    kept: Vec<Value>,
}

/// Without a confirmation, only report what a prune would remove.
pub fn prune(service: &Service, confirm: bool) -> Result<Value> {
    let store = &service.store;
    let trash = confirm.then(|| Trash::new(&store.home)).transpose()?;
    let mut savings = Savings::default();
    // Release the service between steps so an open Studio stays responsive.
    let step = |savings: &mut Savings, work: &dyn Fn(&mut Savings) -> Result<()>| {
        let guard = confirm.then(|| service.pause()).transpose()?;
        let result = work(savings);
        drop(guard);
        if let Some(trash) = &trash {
            trash.empty();
        }
        result
    };
    step(&mut savings, &|savings| {
        caches(service, trash.as_ref(), savings)
    })?;
    for key in store.ids()? {
        if let Err(error) = step(&mut savings, &|savings| {
            clean(store, &key, trash.as_ref(), savings)
        }) {
            savings
                .kept
                .push(json!({"taskId":key,"reason":format!("{error:#}")}));
        }
    }
    step(&mut savings, &|savings| {
        leftovers(store, trash.as_ref(), savings)
    })?;
    let items = [
        ("caches", &savings.caches),
        ("workingCopies", &savings.working_copies),
        ("replacedBuilds", &savings.replaced_builds),
        ("duplicates", &savings.duplicates),
        ("leftovers", &savings.leftovers),
    ];
    Ok(json!({
        "removed":confirm,
        "bytes":items.iter().map(|(_, saving)| saving.bytes).sum::<u64>(),
        "items":items.iter().filter(|(_, saving)| saving.count > 0)
            .map(|(kind, saving)| json!({"kind":kind,"count":saving.count,"bytes":saving.bytes}))
            .collect::<Vec<_>>(),
        "kept":savings.kept,
    }))
}

fn caches(service: &Service, trash: Option<&Trash>, savings: &mut Savings) -> Result<()> {
    let cache = service.store.home.join("cache");
    if !is_dir(&cache) {
        return Ok(());
    }
    savings.caches.add(1, used(&cache, &mut HashSet::new()));
    if let Some(trash) = trash {
        service.jobs.stop_idle_workers();
        trash.take(&cache)?;
    }
    Ok(())
}

/// A sealed tree that a finished editor can be compared with.
type Sealed = (PathBuf, Option<Scope>);

/// Files of one task, sorted by what a prune may do with them.
#[derive(Default)]
struct Plan {
    /// Editors no draft uses. Remove one only if a sealed tree has all of it.
    editors: Vec<(PathBuf, Vec<Sealed>)>,
    /// Sources and previews of builds that a later build replaced.
    replaced: Vec<PathBuf>,
    /// Trees that no code writes to again.
    sealed: Vec<PathBuf>,
}

impl Plan {
    fn new(store: &Store, task: &Task, others: &[Task]) -> Result<Self> {
        let root = store.root(task);
        let mut plan = Self::default();
        let mut state = serde_json::to_value(task.compact(|_| true))?;
        for revision in state["revisions"].as_array_mut().into_iter().flatten() {
            for observation in revision["observations"]
                .as_array_mut()
                .into_iter()
                .flatten()
            {
                observation["attempt"].take();
            }
        }
        // Keep a build that any record still names, whatever the record is for.
        let mut records = state.to_string();
        records.push_str(&serde_json::to_string(others)?);
        for file in entries(&root).into_iter().chain(
            entries(&root.join("deliveries"))
                .iter()
                .flat_map(|dir| entries(dir)),
        ) {
            if file.extension().is_some_and(|ext| ext == "json") {
                records.push_str(&fs::read_to_string(file)?);
            }
        }
        for revision in &task.revisions {
            for attempt in attempts(revision) {
                if !records.contains(attempt) && rebuildable(&root, task, revision, attempt) {
                    for path in [
                        root.join(attempt).join("snapshot"),
                        store.home.join("jobs").join(attempt).join("site"),
                    ] {
                        if is_dir(&path) && !plan.replaced.contains(&path) {
                            plan.replaced.push(path);
                        }
                    }
                }
            }
        }
        for dir in entries(&root) {
            let snapshot = dir.join("snapshot");
            if is_dir(&snapshot) && !plan.replaced.contains(&snapshot) {
                plan.sealed.push(snapshot);
            }
            let editor = dir.join("source");
            if !is_dir(&editor) {
                continue;
            }
            let key = name(&dir);
            let owner = task.revisions.iter().find(|r| {
                r.id == key || r.working_copy.as_ref().is_some_and(|copy| copy.id == key)
            });
            let matches = match owner {
                Some(r) if r.label == "Current" => {
                    plan.sealed.push(editor);
                    continue;
                }
                Some(r) if store.working_copy(task, r) == editor => {
                    if r.preview.is_none()
                        || !matches!(r.status, RevisionStatus::Ready | RevisionStatus::Superseded)
                    {
                        continue;
                    }
                    vec![(store.snapshot(task, r), copy_scope(r))]
                }
                // A correction moved this revision to a new editor.
                Some(r) => sealed(&root, r),
                None => task
                    .revisions
                    .iter()
                    .filter(|r| r.label != "Current")
                    .flat_map(|r| sealed(&root, r))
                    .collect(),
            };
            plan.editors.push((editor, matches));
        }
        Ok(plan)
    }
}

fn copy_scope(revision: &Revision) -> Option<Scope> {
    revision.working_copy.as_ref()?.scope.clone()
}

fn attempts(revision: &Revision) -> BTreeSet<&String> {
    revision
        .observations
        .iter()
        .map(|o| &o.attempt)
        .chain(&revision.attempt)
        .filter(|attempt| !attempt.is_empty())
        .collect()
}

fn sealed(root: &Path, revision: &Revision) -> Vec<Sealed> {
    attempts(revision)
        .into_iter()
        .map(|attempt| root.join(attempt).join("snapshot"))
        .filter(|path| is_dir(path))
        .map(|path| (path, copy_scope(revision)))
        .collect()
}

/// The baseline and the saved patch give back the exact source of a build.
fn rebuildable(root: &Path, task: &Task, revision: &Revision, attempt: &str) -> bool {
    let current = revision.label == "Current";
    let base = if current {
        Some(&revision.id)
    } else {
        // Early revisions name no baseline. They are clear while there is one.
        let mut baselines = task.revisions.iter().filter(|r| r.label == "Current");
        let only = baselines.next().filter(|_| baselines.next().is_none());
        revision.base_id.as_ref().or(only.map(|r| &r.id))
    };
    base.is_some_and(|base| is_dir(&root.join(base).join("source")))
        && (current || root.join(attempt).join("changes.patch").is_file())
}

fn clean(store: &Store, key: &str, trash: Option<&Trash>, savings: &mut Savings) -> Result<()> {
    let task = store.get(key)?;
    let plan = Plan::new(store, &task, &store.others(key)?)?;
    for (editor, matches) in &plan.editors {
        let mut matches = matches.iter();
        let found = if trash.is_some() {
            matches.find_map(|(tree, scope)| source::retire_editor(editor, tree, scope.as_ref()))
        } else {
            matches
                .any(|(tree, scope)| {
                    source::verify_projection(editor, tree, scope.as_ref()).is_ok()
                })
                .then(|| editor.clone())
        };
        let Some(path) = found else {
            savings.kept.push(json!({"taskId":key,"path":editor,
                "reason":"No saved revision has all of this working copy."}));
            continue;
        };
        savings
            .working_copies
            .add(1, freed(std::slice::from_ref(&path)));
        if let Some(trash) = trash {
            trash.take(&path)?;
        }
    }
    savings
        .replaced_builds
        .add(plan.replaced.len(), freed(&plan.replaced));
    if let Some(trash) = trash {
        for path in &plan.replaced {
            trash.take(path)?;
        }
    }
    share(&plan.sealed, trash, &mut savings.duplicates)
}

/// Store identical files at the same place in several sealed trees once.
/// A build already links the files it did not change. Baselines and builds
/// from older releases hold full copies.
fn share(trees: &[PathBuf], trash: Option<&Trash>, saving: &mut Saving) -> Result<()> {
    let mut originals: HashMap<(PathBuf, u64, u32), Vec<(Inode, PathBuf)>> = HashMap::new();
    let mut remaining: HashMap<Inode, u64> = HashMap::new();
    for tree in trees {
        let mut files = vec![];
        walk(tree, &mut |path, meta| {
            if meta.is_file() && meta.len() > 0 {
                files.push((path.to_owned(), meta.clone()));
            }
        });
        for (path, meta) in files {
            let inode = (meta.dev(), meta.ino());
            let place = path.strip_prefix(tree)?.to_owned();
            let known = originals
                .entry((place, meta.len(), meta.mode()))
                .or_default();
            if known.iter().any(|(other, _)| *other == inode) {
                continue;
            }
            // An estimate does not read every file.
            let same = known.iter().find(|(_, original)| {
                trash.is_none() || source::same_bytes(original, &path).unwrap_or(false)
            });
            let Some((_, original)) = same else {
                known.push((inode, path));
                continue;
            };
            if let Some(trash) = trash {
                let link = trash.slot();
                if fs::hard_link(original, &link).is_err() {
                    continue;
                }
                fs::rename(link, &path)?;
            }
            // Its space returns once the last link to the copy is replaced.
            let left = remaining.entry(inode).or_insert(meta.nlink());
            *left = left.saturating_sub(1);
            saving.add(1, if *left == 0 { meta.blocks() * 512 } else { 0 });
        }
    }
    Ok(())
}

/// Files of interrupted work. A task or project folder without a record may
/// hold the only copy of a design, so the report lists it and a prune keeps it.
fn leftovers(store: &Store, trash: Option<&Trash>, savings: &mut Savings) -> Result<()> {
    let old = |path: &PathBuf| {
        path.symlink_metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|time| time.elapsed().is_ok_and(|age| age > LEFTOVER_AGE))
    };
    let records = serde_json::to_string(&store.others("")?)?;
    let folders: HashSet<_> = entries(&store.home.join("tasks"))
        .iter()
        .flat_map(|task| entries(task))
        .map(|path| name(&path).to_owned())
        .collect();
    let mut found: Vec<_> = entries(&store.home.join("jobs"))
        .into_iter()
        .filter(|job| old(job) && !records.contains(name(job)) && !folders.contains(name(job)))
        .collect();
    found.extend(entries(&store.home).into_iter().filter(|path| {
        name(path).starts_with(TRASH) && trash.is_none_or(|trash| trash.0 != *path)
            || name(path).starts_with(TEMPORARY) && old(path)
    }));
    savings.leftovers.add(found.len(), freed(&found));
    if let Some(trash) = trash {
        for path in &found {
            trash.take(path)?;
        }
    }
    Ok(())
}

/// Without a confirmation, only report what deleting this design removes.
pub fn delete(service: &Service, input: &Value, confirm: bool) -> Result<Value> {
    let store = &service.store;
    let key = arg(input, "taskId")?;
    let guard = confirm.then(|| service.pause()).transpose()?;
    let task = store.get(key)?;
    let others = store.others(key)?;
    ensure!(
        !service.hosts.launched(key),
        "Workspace Pi is running in this design. Stop it first."
    );
    let mut applied = 0;
    for dir in entries(&store.root(&task).join("deliveries")) {
        // An interrupted preparation leaves no record. It never wrote to a checkout.
        let record = dir.join("operation.json");
        if !record.is_file() {
            continue;
        }
        let plan: Value = serde_json::from_slice(&fs::read(record)?)?;
        ensure!(
            plan["status"] != PatchStatus::Applying && plan["status"] != PatchStatus::Undoing,
            "Patch {} did not finish writing to {}. Inspect it before deleting this design.",
            name(&dir),
            plan["destination"]
        );
        applied += u64::from(plan["status"] == PatchStatus::Applied);
    }
    let mut linked = vec![];
    for other in &others {
        ensure!(
            other.reconciliation.status() != Some(ReconciliationStatus::Accepted)
                || other.reconciliation["ownerId"] != other.id
                || other.reconciliation["contributorId"] != key,
            "\"{}\" ({}) delivers a combination that includes this design. Delete that design first.",
            other.name.escape_debug(),
            other.id
        );
        if links(other, key) != (false, false) {
            linked.push(json!({"id":other.id,"name":other.name}));
        }
    }
    let paths = belongings(store, &task, &others);
    let report = json!({
        "taskId":key,"name":task.name,"checkout":task.checkout,"revisions":task.revisions.len(),
        "project":project(store, &task, &others),"linked":linked,"appliedPatches":applied,
        "bytes":freed(&paths),"deleted":confirm,
    });
    if !confirm {
        return Ok(report);
    }
    let trash = Trash::new(&store.home)?;
    store.delete(key, |other| {
        let (project, combination) = links(other, key);
        if project {
            other.integration = Value::Null;
        }
        if combination {
            other.reconciliation = Default::default();
        }
        project || combination
    })?;
    service.forget(key);
    // The record is gone. A failure from here only leaves files to report.
    let failed: Vec<_> = paths
        .iter()
        .filter_map(|path| trash.take(path).err())
        .collect();
    for share in entries(&store.home.join("network/shares")) {
        if name(&share).ends_with(&format!("-{key}")) {
            fs::remove_file(share)?;
        }
    }
    drop(guard);
    drop(trash);
    if let Some(error) = failed.into_iter().next() {
        return Err(error.context("The design is deleted, but some of its files remain"));
    }
    Ok(report)
}

/// Whether another task points to this one as a linked project or as part of
/// a combined design.
fn links(other: &Task, key: &str) -> (bool, bool) {
    let has = |value: &Value, fields: [&str; 2]| fields.iter().any(|field| value[field] == key);
    (
        has(&other.integration, ["sourceTaskId", "targetTaskId"]),
        has(&other.reconciliation, ["ownerId", "contributorId"]),
    )
}

fn size(bytes: &Value) -> String {
    let bytes = bytes.as_u64().unwrap_or_default() as f64;
    match bytes {
        b if b >= 1e9 => format!("{:.1} GB", b / 1e9),
        b if b >= 1e6 => format!("{:.0} MB", b / 1e6),
        b => format!("{:.0} kB", b / 1e3),
    }
}

fn rows(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or_default()
        .escape_debug()
        .to_string()
}

pub(crate) fn cli(service: &Endpoint, command: &str, args: &[String]) -> Result<()> {
    match (command, args) {
        ("storage", []) => {
            let report = service.request("storage.report", &json!({}))?;
            println!("{} in {}\n", size(&report["bytes"]), text(&report["home"]));
            for row in rows(&report["categories"]) {
                let label = match row["id"].as_str().unwrap_or_default() {
                    "designs" => "Designs",
                    "caches" => "Build caches",
                    "releases" => "Installed releases",
                    "exports" => "Exports and downloads",
                    "logs" => "Logs",
                    "unowned" => "Folders without a design",
                    _ => "Other",
                };
                println!("{:>9}  {label}", size(&row["bytes"]));
            }
            println!("\nDesigns");
            for task in rows(&report["tasks"]) {
                println!(
                    "{:>9}  {}  {} · {} days idle",
                    size(&task["bytes"]),
                    text(&task["id"]),
                    text(&task["name"]),
                    task["idleDays"].as_u64().unwrap_or_default()
                );
            }
            println!("\nRun design prune to remove what can be rebuilt, or design delete TASK_ID.");
        }
        ("prune", []) => {
            let plan = service.request("storage.prune", &json!({}))?;
            print_kept(&plan, &Value::Null);
            if plan["items"].as_array().is_none_or(Vec::is_empty) {
                println!("Nothing to remove.");
                return Ok(());
            }
            for item in rows(&plan["items"]) {
                let count = &item["count"];
                let label = match item["kind"].as_str().unwrap_or_default() {
                    "caches" => {
                        "Build caches. The next preview of each project installs again.".into()
                    }
                    "workingCopies" => {
                        format!("{count} finished working copies that match a saved revision")
                    }
                    "replacedBuilds" => {
                        format!("{count} sources and previews of builds that were replaced")
                    }
                    "duplicates" => format!("{count} duplicate files, stored once"),
                    _ => format!("{count} leftovers of interrupted work"),
                };
                println!("{:>9}  {label}", size(&item["bytes"]));
            }
            println!("Every revision keeps its source, preview, evidence and delivery record.");
            if confirmed(&format!("Remove about {}?", size(&plan["bytes"])))? {
                let result = service.request("storage.prune", &json!({"confirm":true}))?;
                print_kept(&result, &plan["kept"]);
                println!("Removed {}.", size(&result["bytes"]));
            }
        }
        ("delete", [key]) => {
            let plan = service.request("task.delete", &json!({"taskId":key}))?;
            println!(
                "{} in {}\n{} revisions with their previews and evidence, {}",
                text(&plan["name"]),
                text(&plan["checkout"]),
                plan["revisions"],
                size(&plan["bytes"])
            );
            if plan["project"].is_string() {
                println!(
                    "Its project files in {} are deleted too.",
                    text(&plan["project"])
                );
            } else {
                println!("The checkout does not change.");
            }
            for task in rows(&plan["linked"]) {
                println!("{} loses its link to this design.", text(&task["name"]));
            }
            if plan["appliedPatches"] != 0 {
                println!(
                    "Patches it applied stay in the checkout. design undo cannot revert them."
                );
            }
            if confirmed("Delete this design permanently?")? {
                let result =
                    service.request("task.delete", &json!({"taskId":key,"confirm":true}))?;
                println!("Deleted {}.", text(&result["taskId"]));
            }
        }
        _ => bail!("Use design storage, design prune or design delete TASK_ID"),
    }
    Ok(())
}

fn print_kept(result: &Value, printed: &Value) {
    for row in rows(&result["kept"]).filter(|row| !rows(printed).any(|old| old == *row)) {
        let place = if row["path"].is_string() {
            "path"
        } else {
            "taskId"
        };
        println!("Kept {}. {}", text(&row[place]), text(&row["reason"]));
    }
}
