//! Export only reviewed static previews to a paired workspace. Session ZIPs
//! additionally contain feedback, evidence and source changes and stay private.
use crate::logs::process::LoggedCommand;
use crate::status::{CaseStatus, EventStatus, RevisionStatus};
use crate::{
    model::{Case, Event, Revision, Task, arg, id},
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    process::Command,
};

// Python's standard library handles deflate and CRC. Inspect the complete
// directory before opening any output files. Never restore links, devices,
// permission bits other than session executability, or archive-owned paths
// outside a new staging directory.
const ZIP: &str = r#"
from pathlib import Path
import hashlib, json, stat, sys, unicodedata, zipfile

op, folder, archive = sys.argv[1:]
root = Path(folder)
session = op.startswith('session')
limit = 512 * 1024**2
hashes, seen, excluded = {}, set(), set()
size = 0

def check(name, length):
    global size
    size += length
    parts = name.split('/')
    key = unicodedata.normalize('NFC', name).casefold()
    if (len(parts) > 64 or len(name) > 2048 or any(p in ('', '.', '..') for p in parts)
        or any(ord(c) < 32 or c in '\\:' for c in name) or key in seen):
        raise ValueError('Unsafe or duplicate ZIP path ' + repr(name))
    seen.add(key)
    if len(seen) > 20000 or size > limit or length > 128 * 1024**2:
        raise ValueError('ZIP exceeds file count or size limits')

def transfer(name, src, dest):
    digest = hashlib.sha256()
    while data := src.read(65536):
        digest.update(data)
        dest.write(data)
    if session and name != 'checksums.json':
        hashes[name] = digest.hexdigest()

if op.endswith('unpack'):
    if Path(archive).stat().st_size > limit:
        raise ValueError('ZIP exceeds 512 MiB')
    with zipfile.ZipFile(archive) as z:
        for i in z.infolist():
            check(i.filename[:-1] if i.is_dir() else i.filename, i.file_size)
            if (i.orig_filename != i.filename or i.flag_bits & 1
                or i.compress_type not in (zipfile.ZIP_DEFLATED, zipfile.ZIP_STORED)
                or stat.S_IFMT(i.external_attr >> 16) not in (0, stat.S_IFREG, stat.S_IFDIR)):
                raise ValueError('Unsupported ZIP entry ' + repr(i.filename))
        root.mkdir()
        for i in z.infolist():
            if i.is_dir(): continue
            file = root / i.filename
            if not session:
                # The original ZIP stays intact, but never publish repository
                # metadata or environment files on a preview origin.
                private = [s for s in i.filename.split('/') if s in ('.git','.env','node_modules') or s.startswith('.env.')]
                if private:
                    excluded.add(private[0])
                    continue
                if '__MACOSX' in file.parts or file.name == '.DS_Store': continue
            file.parent.mkdir(parents=True, exist_ok=True)
            with z.open(i) as src, file.open('xb') as dest:
                transfer(i.filename, src, dest)
            if session and i.external_attr >> 16 & 0o111:
                file.chmod(0o700)
    if session and json.loads((root / 'checksums.json').read_bytes()) != hashes:
        raise ValueError('Session checksum mismatch')
    if not session and excluded:
        print(json.dumps([name + ' was excluded from the preview.' for name in sorted(excluded)]))
else:
    with zipfile.ZipFile(archive, 'x', compression=zipfile.ZIP_DEFLATED) as z:
        for path in sorted(root.rglob('*')):
            if path.is_symlink(): raise ValueError('Links are unsupported in static bundles')
            if path.is_dir(): continue
            name = path.relative_to(root).as_posix()
            check(name, path.stat().st_size)
            info = zipfile.ZipInfo.from_file(path, name)
            info.compress_type = zipfile.ZIP_DEFLATED
            with path.open('rb') as src, z.open(info, 'w') as dest:
                transfer(name, src, dest)
        if session: z.writestr('checksums.json', json.dumps(hashes))
"#;

fn run(action: &str, command: &mut Command) -> Result<Vec<u8>> {
    let output = command.logged_output(action)?;
    ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(output.stdout)
}

fn zip(op: &str, dir: &Path, file: &Path) -> Result<Vec<String>> {
    let output = run(
        "zip",
        Command::new("python3")
            .args(["-I", "-c", ZIP, op])
            .arg(dir)
            .arg(file),
    )
    .context("Processing ZIP with Python 3")?;
    if output.is_empty() {
        Ok(vec![])
    } else {
        Ok(serde_json::from_slice(&output)?)
    }
}

fn render(request: &Value) -> Result<Value> {
    let file = tempfile::NamedTempFile::new()?;
    fs::write(file.path(), serde_json::to_vec(request)?)?;
    let mut command = Command::new("node");
    command.env_clear();
    for key in ["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let data = run(
        "portable",
        command
            .arg("--experimental-strip-types")
            .arg(crate::worker("scripts/portable.ts"))
            .arg(file.path()),
    )?;
    Ok(serde_json::from_slice(&data)?)
}

fn hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|c| c.is_ascii_hexdigit())
}

fn site(store: &Store, revision: &Revision) -> Result<PathBuf> {
    let key = revision
        .attempt
        .as_deref()
        .filter(|key| hex(key, 32))
        .context("Missing preview")?;
    let dir = store.home.join("jobs").join(key).join("site");
    ensure!(
        dir.is_dir() && dir.canonicalize()? == dir,
        "Preview site unavailable"
    );
    Ok(dir)
}

fn route(path: &str) -> Result<&str> {
    ensure!(
        path.starts_with('/')
            && !path.starts_with("//")
            && !path.contains('\\')
            && !path.chars().any(char::is_control),
        "Expected a local preview route"
    );
    Ok(path)
}

fn ids<'a>(input: &'a Value, key: &str) -> Result<Vec<&'a str>> {
    let Some(value) = input.get(key) else {
        return Ok(vec![]);
    };
    value
        .as_array()
        .context("Expected selected IDs")?
        .iter()
        .map(|v| v.as_str().context("Expected a selection ID"))
        .collect()
}

fn tiles(store: &Store, task: &Task, input: &Value, private: bool) -> Result<Vec<Value>> {
    let mut revisions = ids(input, "revisionIds")?;
    let cases = ids(input, "caseIds")?;
    if revisions.is_empty() && cases.is_empty() {
        let default = task.locked_id.as_deref().or_else(|| {
            task.revisions
                .iter()
                .rev()
                .find(|r| r.status == RevisionStatus::Ready && !r.superseded)
                .map(|r| r.id.as_str())
        });
        revisions.push(default.context("Select a reviewed preview")?);
    }
    ensure!(
        revisions.len() + cases.len() <= 100,
        "Select up to 100 previews"
    );
    // An inspector selection owns its story and controls. A caller can
    // explicitly choose another step, or pass null for the default preview.
    let selection = task.view_settings.get("selection").filter(|s| {
        s.is_object() && input.get("step").is_none() && task.options.get("archive").is_none()
    });
    let step = input
        .get("step")
        .or_else(|| selection.is_none().then(|| &task.view_settings["step"]))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let mut result = vec![];
    let mut add = |r: &Revision, case: Option<&Case>, path: &str| -> Result<()> {
        ensure!(
            r.status == RevisionStatus::Ready && (private || task.baseline || r.label != "Current"),
            "Select reviewed previews only"
        );
        let dim = |key: &str, value: Option<u32>, default: u64| -> Result<u64> {
            let number = value
                .map(Value::from)
                .or_else(|| input.get(key).cloned())
                .or_else(|| task.view_settings.get(key).cloned())
                .unwrap_or_else(|| json!(default));
            number
                .as_u64()
                .filter(|n| (1..=8192).contains(n))
                .context("Expected viewport dimensions from 1 to 8192")
        };
        let width = dim("width", case.and_then(|c| c.width), 390)?;
        let height = dim("height", case.and_then(|c| c.height), 640)?;
        ensure!(width * height <= 32_000_000, "Viewport too large");
        let theme = case
            .and_then(|c| c.theme.as_deref())
            .or_else(|| input["theme"].as_str())
            .or_else(|| task.view_settings["theme"].as_str())
            .unwrap_or("system");
        ensure!(
            matches!(theme, "system" | "light" | "dark"),
            "Invalid theme"
        );
        let mut label = match case.map(|c| &c.title).or(r.title.as_ref()) {
            Some(title) if title != &r.label => format!("{} · {title}", r.label),
            _ => r.label.clone(),
        };
        if let Some(c) = case
            && c.status != CaseStatus::Ready
        {
            label.push_str(&format!(" · {}", c.status));
        }
        let mut tile = json!({"label":label,"width":width,"height":height,"theme":theme,
            "site":site(store,r)?,"route":route(path)?, "explorer":r.explorer,
            "state":case.is_some()});
        let key = case.map_or(r.id.as_str(), |c| c.id.as_str());
        let mut steps = case.map(|c| c.steps.clone()).unwrap_or_default();
        if let Some(actions) = input["actionsById"].get(key) {
            steps.extend_from_slice(actions.as_array().context("Expected tile actions")?);
        }
        ensure!(
            steps.len() <= 40,
            "Too many interactions to replay for {label}"
        );
        tile["steps"] = json!(steps);
        if let Some(s) = selection.filter(|_| case.is_none()) {
            if (s["explorer"] == "app") == (task.view == "screen") {
                tile["selection"] = s.clone();
                tile["catalog"] = json!(r.catalog);
                tile["checkSelection"] = json!(r.label == "Current");
                tile["restore"] =
                    json!(r.label == "Current" || task.view_settings["sync"] != false);
            }
        } else if let Some(step) = step.filter(|_| case.is_none()) {
            tile["label"] = json!(format!("{label} · {step}"));
        }
        result.push(tile);
        Ok(())
    };
    for key in revisions {
        let r = task.revision(key)?;
        let path = if let Some(name) = step {
            let field = if task.view == "screen" {
                "screenPath"
            } else {
                "path"
            };
            r.catalog
                .iter()
                .find(|row| row["id"] == name)
                .and_then(|row| row[field].as_str())
                .with_context(|| {
                    format!(
                        "No matching step {name} in the {} view of {}",
                        task.view, r.label
                    )
                })?
        } else {
            r.route(&task.view, None)
                .context("No preview for this view")?
        };
        add(r, None, path)?;
    }
    if !cases.is_empty() {
        let view = store.view(task, true)?;
        for key in cases {
            let c = task
                .cases
                .iter()
                .find(|c| c.id == key)
                .context("Unknown case in task")?;
            ensure!(
                c.status != CaseStatus::Missing,
                "No preview for {}. Supply its missing example first.",
                c.title
            );
            let r = task.revision(c.revision_id.as_deref().context("No revision for case")?)?;
            let origin = store.preview_url(r.attempt.as_deref().context("No case preview")?, "");
            let path = view["cases"]
                .as_array()
                .and_then(|rows| rows.iter().find(|row| row["id"] == key))
                .and_then(|row| row["url"].as_str())
                .and_then(|url| url.strip_prefix(&origin))
                .context("No matching case preview")?;
            add(r, Some(c), path)?;
        }
    }
    Ok(result)
}

fn project_source(store: &Store, task: &Task, input: &Value, output: &Path) -> Result<Value> {
    ensure!(
        task.standalone && task.options.get("archive").is_none(),
        "Project source export is available only for standalone designs"
    );
    let key = task
        .locked_id
        .as_deref()
        .context("Lock a standalone design first")?;
    let revision = task.revision(key)?;
    ensure!(
        ids(input, "revisionIds")? == [key]
            && ids(input, "caseIds")?.is_empty()
            && revision.status == RevisionStatus::Ready
            && !revision.superseded
            && revision.label != "Current"
            && revision.review.is_some(),
        "Select the exact reviewed, locked direction for source export"
    );
    // This immutable source snapshot predates dependency installation and
    // builds. Do not copy the draft, generated site, session or user profile.
    let snapshot = store.snapshot(task, revision);
    ensure!(
        snapshot.is_dir() && snapshot.canonicalize()? == snapshot,
        "Project source unavailable"
    );
    zip("pack", &snapshot, output)?;
    Ok(json!([
        "Includes the locked project source. Review the project files before sharing."
    ]))
}

pub fn call(store: &Store, task: &Task, op: &str, input: &Value, private: bool) -> Result<Value> {
    ensure!(arg(input, "taskId")? == task.id, "Task mismatch");
    if op == "session.export" {
        ensure!(private, "Session export is private");
        return export_session(store, task);
    }
    ensure!(op == "artifact.export", "Unknown export");
    let format = arg(input, "format")?;
    let filename = match format {
        "png" => "design.png",
        "pdf" => "design.pdf",
        "html" => "prototype.zip",
        "source" => "project.zip",
        _ => bail!("Choose png, pdf, html or source"),
    };
    let dir = tempfile::tempdir_in(&store.home)?;
    let output = dir.path().join(filename);
    let warnings = if format == "source" {
        project_source(store, task, input, &output)?
    } else if format == "html" {
        let mut selected = tiles(store, task, input, private)?;
        ensure!(
            selected.len() == 1,
            "Choose one preview for an interactive prototype"
        );
        let copy = tempfile::tempdir_in(&store.home)?;
        let root = copy.path().join("site");
        source::copy_tree(Path::new(arg(&selected[0], "site")?), &root)?;
        selected[0]["site"] = json!(root);
        let warnings = render(&json!({"format":format,"tiles":selected}))?;
        zip("pack", &root, &output)?;
        warnings
    } else {
        let selected = tiles(store, task, input, private)?;
        render(&json!({"format":format,"tiles":selected,"output":output}))?
    };
    let key = id();
    let downloads = store.home.join("downloads");
    fs::create_dir_all(&downloads)?;
    fs::rename(dir.path(), downloads.join(&key))?;
    let mut result = json!({"filename":filename, "downloadUrl":format!("/downloads/{key}/{filename}"),
        "warnings":warnings});
    if private {
        result["path"] = json!(downloads.join(key).join(filename));
    }
    Ok(result)
}

// This schema intentionally has no service IDs, grants, listeners, commands,
// checkout paths, delivery plans, reservations or running operations. Stable
// IDs inside the task keep feedback, case histories and review references valid.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Session {
    version: u32,
    name: String,
    feature: String,
    story: String,
    standalone: bool,
    baseline: bool,
    head: String,
    base_hash: Option<String>,
    options: Value,
    execution: String,
    view: String,
    view_settings: Value,
    locked_id: Option<String>,
    part_locks: Vec<Value>,
    lock_history: Vec<Value>,
    #[serde(default)]
    materials: Vec<Value>,
    cases: Vec<Case>,
    revisions: Vec<Revision>,
    events: Vec<Event>,
}

fn options(value: &Value) -> Value {
    let mut result = json!({});
    for key in [
        "framework",
        "library",
        "starter",
        "explorer",
        "package",
        "fullProject",
        "component",
        "exportName",
        "theme",
        "args",
        "variant",
        "screen",
        "useApp",
    ] {
        if let Some(v) = value.get(key) {
            result[key] = v.clone()
        }
    }
    if value["publicResearch"] == false {
        result["publicResearch"] = json!(false);
    }
    if value["delivery"] == "review-only" {
        result["delivery"] = json!("review-only");
    }
    result
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn export_session(store: &Store, task: &Task) -> Result<Value> {
    ensure!(
        task.options.get("archive").is_none(),
        "Use the preserved archive to reopen recovered pages"
    );
    let scratch = tempfile::tempdir_in(&store.home)?;
    let dir = scratch.path().join("session");
    let evidence = dir.join("evidence");
    fs::create_dir_all(&evidence)?;
    crate::references::export(store, task, &evidence)?;
    let base = store.snapshot(task, &task.revisions[0]);
    let base_hash = if task.standalone {
        source::copy_tree(&base, &dir.join("base"))?;
        None
    } else {
        Some(hash(&fs::read(store.manifest(task))?))
    };
    let mut data = Session {
        version: 1,
        name: task.name.clone(),
        feature: task.feature.clone(),
        story: task.story.clone(),
        standalone: task.standalone,
        baseline: task.baseline,
        head: task.head.clone(),
        base_hash,
        options: options(&task.options),
        execution: task.execution.clone(),
        view: if task.view.is_empty() {
            "component".into()
        } else {
            task.view.clone()
        },
        view_settings: if task.view_settings.is_object() {
            task.view_settings.clone()
        } else {
            json!({"sync":true})
        },
        locked_id: task.locked_id.clone(),
        part_locks: task.part_locks.clone(),
        lock_history: task.lock_history.clone(),
        materials: task.materials.clone(),
        cases: task.cases.clone(),
        revisions: task
            .revisions
            .iter()
            .filter(|r| r.role != "implementation")
            .cloned()
            .collect(),
        events: task
            .events
            .iter()
            .filter(|e| e.kind != "implement")
            .cloned()
            .collect(),
    };
    // A reference can be used by both the design and a private candidate.
    // Preserve the material and only the uses the receiving task can resolve.
    let retained: HashSet<_> = data.revisions.iter().map(|r| r.id.as_str()).collect();
    for material in &mut data.materials {
        if let Some(uses) = material["uses"].as_array_mut() {
            uses.retain(|entry| {
                entry["revisionId"]
                    .as_str()
                    .is_some_and(|id| retained.contains(id))
            });
        }
    }
    for event in &mut data.events {
        event.received_by = None;
        event.origin_status = None;
        if event.status == EventStatus::Received {
            event.status = EventStatus::Saved;
        }
    }
    let mut warnings = vec!["Private archive includes feedback, reference captures, images, static assets and source changes. Review before sharing.".to_owned()];
    if task.reconciliation.status().is_some() || task.reconciliation["supersededBy"].is_string() {
        data.options["delivery"] = json!("review-only");
        warnings.push("Delivery depends on another task. This copy is for review only.".into());
    }
    // Cross-project links, including borrowed examples, cannot acquire a live
    // binding to a task on the receiving installation. Retain the annotation.
    let mut detached = false;
    for item in data
        .part_locks
        .iter_mut()
        .chain(data.events.iter_mut().flat_map(|e| &mut e.references))
        .chain(data.revisions.iter_mut().flat_map(|r| &mut r.references))
    {
        let fields = item.as_object_mut().context("Invalid design reference")?;
        for key in ["imagePath", "patchPath", "source", "url"] {
            fields.remove(key);
        }
        if fields.remove("taskId").is_some_and(|key| key != task.id) {
            let revision = fields.remove("revisionId");
            let observation = fields.remove("observationId");
            fields.insert(
                "externalReference".into(),
                json!({"revisionId":revision, "observationId":observation}),
            );
            fields.insert("evidenceKind".into(), json!("unavailable"));
            detached = true;
        }
    }
    if detached {
        warnings.push("References to other tasks retain their annotations. Other tasks and their images stay on the original installation.".into());
    }
    if !task.standalone {
        warnings.push(format!(
            "Requires matching checkout {} and working files. Rebuilds require local dependencies.",
            task.head
        ));
    }
    for (n, r) in data.revisions.iter_mut().enumerate() {
        ensure!(
            r.status != RevisionStatus::Building,
            "Wait for builds to finish or cancel them before exporting"
        );
        let folder = dir.join(n.to_string());
        fs::create_dir(&folder)?;
        if n > 0 {
            let mut from =
                if r.editable() || r.status == RevisionStatus::Superseded && r.preview.is_none() {
                    store.working_copy(task, r)
                } else {
                    store.snapshot(task, r)
                };
            // A redirected slot may exist before its first reservation copies
            // the parent. Its source is still the parent's sealed snapshot.
            if r.status == RevisionStatus::Draft
                && !from.try_exists()?
                && let Some(parent) = &r.parent
            {
                from = store.snapshot(task, task.revision(parent)?);
            }
            // Capture an editable draft separately from its failed build. An
            // untouched reservation needs only the base, with no patch.
            let temp = tempfile::tempdir_in(&store.home)?;
            let candidate = temp.path().join("source");
            if r.working_copy.as_ref().is_some_and(|c| c.scope.is_some())
                && from == store.working_copy(task, r)
                && from.is_dir()
            {
                store.seal(task, r, &candidate)?;
            } else {
                source::copy_tree(&from, &candidate)?;
            }
            let status = Command::new("git")
                .args(["diff", "--quiet", "--no-index", "--"])
                .arg(&base)
                .arg(&candidate)
                .logged_status("diff-quiet")?;
            match status.code() {
                Some(0) => (),
                Some(1) => source::diff(&base, &candidate, &folder.join("changes.patch"))?,
                _ => bail!("Cannot compare the source for {}", r.label),
            }
        }
        if r.preview.is_some() {
            source::copy_tree(&site(store, r)?, &folder.join("site"))?;
        }
        let mut previous = HashMap::new();
        for obs in &mut r.observations {
            // Older evidence stays historical. It must not be accepted for a
            // pending review of the most recent attempt after a retry.
            if Some(&obs.attempt) == r.attempt.as_ref() && r.preview.is_some() {
                obs.attempt.clear();
            } else {
                obs.attempt = previous
                    .entry(obs.attempt.clone())
                    .or_insert_with(id)
                    .clone();
            }
            if let Some(digest) = &obs.hash {
                ensure!(hex(digest, 64), "Invalid evidence hash");
                let path = store.image(task, obs)?;
                fs::copy(path, evidence.join(format!("{digest}.png")))?;
            }
        }
        r.attempt = None;
        r.working_copy = None;
        r.error = None;
    }
    fs::write(dir.join("session.json"), serde_json::to_vec_pretty(&data)?)?;
    let filename = "session.zip";
    let dest = store.home.join("exports").join(id());
    let file = scratch.path().join(filename);
    zip("session-pack", &dir, &file)?;
    fs::create_dir_all(&dest)?;
    let path = dest.join(filename);
    fs::rename(file, &path)?;
    Ok(json!({"path":path,"filename":filename,"warnings":warnings}))
}

fn check_references(task: &Task) -> Result<()> {
    let revision = |key: &str| task.revision(key);
    let reference = |rid: Option<&str>, oid: Option<&str>| -> Result<()> {
        let r = rid.map(revision).transpose()?;
        if let Some(key) = oid {
            ensure!(
                r.is_some_and(|r| r.observations.iter().any(|o| o.id == key)),
                "Observation outside the referenced revision"
            );
        }
        Ok(())
    };
    if let Some(key) = &task.locked_id {
        ensure!(
            revision(key)?.status == RevisionStatus::Ready,
            "Missing reviewed direction"
        );
    }
    let mut keys = HashSet::new();
    for c in &task.cases {
        ensure!(!c.id.is_empty() && keys.insert(&c.id), "Invalid case ID");
        reference(c.revision_id.as_deref(), c.observation_id.as_deref())?;
        // A combined design may retain historical revision IDs from another
        // task. These are provenance only. The live revision was checked above.
        ensure!(
            c.history.iter().all(|key| hex(key, 32)),
            "Invalid case history"
        );
    }
    for r in &task.revisions {
        for key in [&r.parent, &r.previous_id, &r.base_id]
            .into_iter()
            .flatten()
        {
            revision(key)?;
        }
        for key in [&r.review, &r.screen_review].into_iter().flatten() {
            reference(Some(&r.id), Some(key))?;
        }
    }
    for e in &task.events {
        ensure!(
            hex(&e.id, 32)
                && e.received_by.is_none()
                && matches!(e.status, EventStatus::Saved | EventStatus::Acted)
                && e.count.is_none_or(|n| (1..=26).contains(&n)),
            "Invalid feedback record"
        );
        reference(e.revision_id.as_deref(), e.observation_id.as_deref())?;
        for key in e.result_id.iter().chain(&e.result_ids) {
            revision(key)?;
        }
    }
    for item in task
        .part_locks
        .iter()
        .chain(task.events.iter().flat_map(|e| &e.references))
        .chain(task.revisions.iter().flat_map(|r| &r.references))
    {
        ensure!(
            item.is_object()
                && ["taskId", "imagePath", "patchPath", "source", "url"]
                    .iter()
                    .all(|key| item.get(key).is_none()),
            "Session reference cannot bind to external work"
        );
        reference(item["revisionId"].as_str(), item["observationId"].as_str())?;
    }
    Ok(())
}

// Only remove paths created by this import. Publish the task after the source,
// static sites, evidence and reference checks have all completed.
fn publish(
    store: &Store,
    mut task: Task,
    populate: impl FnOnce(&mut Task, &mut Vec<PathBuf>) -> Result<()>,
) -> Result<Task> {
    let root = store.root(&task);
    fs::create_dir(&root)?;
    let mut dirs = vec![root];
    if let Err(e) = populate(&mut task, &mut dirs).and_then(|_| store.insert(&task)) {
        for dir in dirs {
            let _ = fs::remove_dir_all(dir);
        }
        return Err(e);
    }
    Ok(task)
}

fn job(store: &Store, dirs: &mut Vec<PathBuf>) -> Result<(String, PathBuf)> {
    let key = id();
    let dir = store.home.join("jobs").join(&key);
    fs::create_dir(&dir)?;
    let site = dir.join("site");
    dirs.push(dir);
    Ok((key, site))
}

fn restore_source(base: &Path, patch: &Path, to: &Path) -> Result<()> {
    if !patch.exists() {
        return source::copy_tree(base, to);
    }
    // Never apply archive input in the user's checkout, even for validation.
    // Re-check the resulting tree using the normal capture restrictions.
    let temp = tempfile::tempdir()?;
    let candidate = temp.path().join("candidate");
    source::copy_tree(base, &candidate)?;
    run(
        "apply",
        Command::new("git")
            .current_dir(&candidate)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env("GIT_CEILING_DIRECTORIES", temp.path())
            .args(["apply", "--binary", "--whitespace=nowarn", "--"])
            .arg(patch),
    )
    .context("Cannot restore source changes against this base")?;
    source::copy_tree(&candidate, to)
}

fn import_session(store: &Store, path: &Path, input: &Value) -> Result<Task> {
    let scratch = tempfile::tempdir_in(&store.home)?;
    let dir = scratch.path().join("session");
    zip("session-unpack", &dir, path)?;
    let data: Session = serde_json::from_slice(&fs::read(dir.join("session.json"))?)?;
    ensure!(
        data.version == 1 && !data.revisions.is_empty() && data.view_settings.is_object(),
        "Unsupported or empty session"
    );
    ensure!(
        data.revisions.iter().all(|r| r.role != "implementation")
            && data.events.iter().all(|e| e.kind != "implement"),
        "Request a fresh implementation in the destination checkout"
    );
    let checkout = if data.standalone {
        PathBuf::new()
    } else {
        Path::new(arg(input, "checkout")?).canonicalize()?
    };
    let mut task = Task::new(
        &json!({
            "name":data.name, "feature":data.feature, "story":data.story, "view":data.view,
            "execution":data.execution, "baseline":data.baseline, "standalone":data.standalone,
            "host":input["host"], "sessionId":input["sessionId"], "marker":input["marker"],
            "policy":"verified", "options":options(&data.options)
        }),
        checkout,
        String::new(),
        String::new(),
    )?;
    task.decide("reviewer", true)?;
    task.revisions = data.revisions;
    task.events = data.events;
    task.cases = data.cases;
    task.locked_id = data.locked_id;
    task.lock_history = data.lock_history;
    task.materials = data.materials;
    task.part_locks = data.part_locks;
    task.view_settings = data.view_settings;
    // Refresh prepends a new Current and keeps each historical base. Only
    // this contiguous chain may own a <revision>/source baseline directory.
    let bases = task
        .revisions
        .iter()
        .take_while(|r| r.label == "Current")
        .count();
    ensure!(bases > 0, "Missing current base");
    let base_ids: HashSet<_> = task.revisions[..bases].iter().map(|r| &r.id).collect();
    let mut keys = HashSet::new();
    for (n, r) in task.revisions.iter().enumerate() {
        if n < bases {
            ensure!(
                r.superseded == (n > 0)
                    && r.previous_id.as_ref() == task.revisions[..bases].get(n + 1).map(|r| &r.id)
                    && r.base_id.is_none(),
                "Invalid baseline history"
            );
        }
        ensure!(
            hex(&r.id, 32)
                && keys.insert(&r.id)
                && (n < bases) == (r.label == "Current")
                && r.base_id.as_ref().is_none_or(|key| base_ids.contains(key))
                && r.attempt.is_none()
                && r.working_copy.is_none()
                && r.rejected_digest.as_ref().is_none_or(|d| hex(d, 64))
                && (r.editable()
                    || matches!(
                        r.status,
                        RevisionStatus::Ready
                            | RevisionStatus::Pending
                            | RevisionStatus::Superseded
                    )),
            "Invalid revision record"
        );
        for path in r.preview.iter().chain(&r.screen_preview) {
            route(path)?;
        }
        for row in r.catalog.iter() {
            route(arg(row, "path")?)?;
            if let Some(path) = row["screenPath"].as_str() {
                route(path)?;
            }
        }
        for obs in &r.observations {
            ensure!(
                hex(&obs.id, 32)
                    && keys.insert(&obs.id)
                    && obs.revision_id == r.id
                    && (obs.attempt.is_empty() || hex(&obs.attempt, 32))
                    && obs.hash.as_ref().is_none_or(|v| hex(v, 64)),
                "Invalid session observation"
            );
        }
    }
    check_references(&task)?;
    publish(store, task, |task, dirs| {
        let root = store.root(task);
        crate::references::restore(store, task, &dir.join("evidence"))?;
        let base = store.working_copy(task, &task.revisions[0]);
        fs::create_dir(base.parent().unwrap())?;
        if task.standalone {
            source::copy_tree(&dir.join("base"), &base)?;
            task.checkout = root.join("project");
            source::copy_tree(&base, &task.checkout)?;
            task.head = "standalone".into();
        } else {
            let manifest = source::capture(&task.checkout, &base)?;
            let bytes = serde_json::to_vec(&manifest)?;
            ensure!(
                manifest.head == data.head && data.base_hash == Some(hash(&bytes)),
                "Expected matching checkout {} with the same working files and index",
                data.head
            );
            task.input_scope = crate::scope::Scope::plan(task, &base);
            task.head = manifest.head;
            task.index = manifest.index;
            task.branch = crate::delivery::branch(&task.checkout)?;
            fs::write(root.join("manifest.json"), bytes)?;
        }
        task.execution = crate::policy::execution(&task.checkout, &task.execution)?.into();
        task.automation =
            crate::policy::resolve(&store.home, &task.checkout, &json!({"policy":"verified"}))?;
        for (n, r) in task.revisions.iter_mut().enumerate() {
            let folder = dir.join(n.to_string());
            if r.preview.is_some() {
                let (key, site) = job(store, dirs)?;
                source::copy_tree(&folder.join("site"), &site)?;
                r.attempt = Some(key);
            } else {
                ensure!(
                    r.editable() || r.status == RevisionStatus::Superseded,
                    "Missing static preview"
                );
            }
            if n > 0 {
                let patch = folder.join("changes.patch");
                if n < bases || r.editable() || r.attempt.is_none() {
                    let copy = root.join(&r.id);
                    fs::create_dir(&copy)?;
                    restore_source(&base, &patch, &copy.join("source"))?;
                } else {
                    let snapshot = root.join(r.attempt.as_ref().context("Missing imported build")?);
                    fs::create_dir(&snapshot)?;
                    let candidate = snapshot.join("snapshot");
                    restore_source(&base, &patch, &candidate)?;
                    // ZIP deltas are all relative to today's checkout, but
                    // replay and delivery need this revision's original diff.
                    let original = r.base_id.as_ref().map(|id| root.join(id).join("source"));
                    source::diff(
                        original.as_ref().unwrap_or(&base),
                        &candidate,
                        &snapshot.join("changes.patch"),
                    )?;
                }
            }
            let mut previous = HashMap::new();
            for obs in &mut r.observations {
                obs.attempt = if obs.attempt.is_empty() {
                    r.attempt.clone().context("Evidence without a build")?
                } else {
                    previous
                        .entry(obs.attempt.clone())
                        .or_insert_with(id)
                        .clone()
                };
                if let Some(digest) = &obs.hash {
                    let name = format!("{digest}.png");
                    let bytes = fs::read(dir.join("evidence").join(&name))?;
                    ensure!(
                        bytes.starts_with(b"\x89PNG\r\n\x1a\n") && hash(&bytes) == *digest,
                        "Invalid evidence image"
                    );
                    fs::write(root.join(name), bytes)?;
                }
            }
        }
        Ok(())
    })
}

// Every page receives a fresh preview origin. The read-only sites share
// ordinary files, so recovery doesn't copy every asset once for each page.
fn link_site(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir(to)?;
    for item in fs::read_dir(from)? {
        let item = item?;
        let path = to.join(item.file_name());
        if item.file_type()?.is_dir() {
            link_site(&item.path(), &path)?;
        } else {
            ensure!(
                item.file_type()?.is_file(),
                "Expected an ordinary archive asset"
            );
            fs::hard_link(item.path(), path)?;
        }
    }
    Ok(())
}

fn import_archive(store: &Store, path: &Path, input: &Value) -> Result<Task> {
    let html = path
        .extension()
        .and_then(|v| v.to_str())
        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "html" | "htm"));
    let name = input["name"]
        .as_str()
        .or_else(|| path.file_stem()?.to_str())
        .unwrap_or("Recovered project");
    let task = Task::new(
        &json!({"standalone":true, "name":name, "story":"archive","baseline":true}),
        PathBuf::new(),
        String::new(),
        String::new(),
    )?;
    publish(store, task, |task, dirs| {
        let root = store.root(task);
        let source = store.working_copy(task, &task.revisions[0]);
        fs::create_dir(source.parent().unwrap())?;
        let original = if html {
            "original.html"
        } else {
            "original.zip"
        };
        let saved = root.join(original);
        fs::copy(path, &saved)?;
        let mut gaps = vec!["The standalone archive omits chats and comments.".to_owned()];
        if html {
            fs::create_dir(&source)?;
            fs::copy(&saved, source.join("index.html"))?;
        } else {
            gaps.extend(zip("unpack", &source, &saved)?);
        }
        task.checkout = source.clone();
        task.head = "standalone".into();
        // A ZIP downloaded as a single enclosing folder often uses absolute
        // URLs rooted at that folder. Do not rewrite the archived HTML.
        let children = fs::read_dir(&source)?.collect::<std::io::Result<Vec<_>>>()?;
        let published = match children.as_slice() {
            [child] if child.file_type()?.is_dir() => child.path(),
            _ => source.clone(),
        };
        // The offline runtime is added to a preview copy only. Preserve the
        // original archive and the extracted source byte for byte.
        let preview = tempfile::tempdir_in(&store.home)?;
        let prepared = preview.path().join("site");
        source::copy_tree(&published, &prepared)?;
        let mut pages = render(&json!({"format":"inspect","output":prepared}))?;
        let mut first = true;
        for page in pages.as_array_mut().context("Expected archive pages")? {
            let name = arg(page, "path")?.to_owned();
            for gap in page["gaps"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                gaps.push(if gap.starts_with(&name) {
                    gap.to_owned()
                } else {
                    format!("{name} — {gap}")
                });
            }
            let Some(path) = page["route"].as_str() else {
                continue;
            };
            let (attempt, site) = job(store, dirs)?;
            link_site(&prepared, &site)?;
            let revision = if !first {
                task.revisions.push(Revision::draft(name.clone(), None));
                task.revisions.last_mut().unwrap()
            } else {
                first = false;
                &mut task.revisions[0]
            };
            revision.title = Some(name);
            revision.explorer = Some("archive".into());
            revision.status = RevisionStatus::Ready;
            revision.attempt = Some(attempt);
            revision.preview = Some(route(path)?.into());
            page["revisionId"] = json!(revision.id);
        }
        if first {
            let reason = "No supported HTML pages. The original archive is preserved.";
            gaps.push(reason.into());
            task.revisions[0].status = RevisionStatus::Failed;
            task.revisions[0].error = Some(reason.into());
        }
        task.options = json!({"archive":{"original":original,"pages":pages,"gaps":gaps}});
        Ok(())
    })
}

pub fn import(store: &Store, op: &str, input: &Value) -> Result<Task> {
    ensure!(
        input["trusted"] == true,
        "Confirm trust before opening imported code"
    );
    let path = Path::new(arg(input, "path")?).canonicalize()?;
    ensure!(
        path.is_file() && path.metadata()?.len() <= 512 * 1024 * 1024,
        "Expected an archive up to 512 MiB"
    );
    match op {
        "session.import" => import_session(store, &path, input),
        "archive.import" => import_archive(store, &path, input),
        _ => bail!("Unknown import"),
    }
}
