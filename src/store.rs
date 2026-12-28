use crate::status::{EventStatus, RefreshStatus, RevisionStatus};
use crate::{
    model::{Observation, Revision, Task, WorkingCopy, arg, id},
    source,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

const PERMISSIONS: [&str; 2] = ["preview", "review"];
const LEASE: Duration = Duration::from_secs(30);

struct Link {
    connection: String,
    claim: String,
    last_seen: Instant,
    dispatched: Option<(String, Instant)>,
    offers: HashSet<String>,
}

/// A new working copy, made before the transaction that gives it to a
/// revision. Removed if no revision takes it.
pub(crate) struct Editor {
    copy: WorkingCopy,
    from: PathBuf,
    dir: PathBuf,
    taken: bool,
}

impl Drop for Editor {
    fn drop(&mut self) {
        if !self.taken {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

fn fingerprint(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

impl Link {
    fn active(&self) -> bool {
        self.last_seen.elapsed() < LEASE
    }

    fn busy(&self, task: &Task) -> bool {
        let Some(claim) = self.claim_for(task) else {
            return false;
        };
        task.events.iter().any(|e| {
            (e.status == EventStatus::Received && e.received_by.as_ref() == Some(&claim))
                || (e.status != EventStatus::Acted
                    && self
                        .dispatched
                        .as_ref()
                        .is_some_and(|(id, when)| e.id == *id && when.elapsed() < LEASE))
        })
    }

    fn claim_for(&self, task: &Task) -> Option<String> {
        if !self.active() {
            return None;
        }
        let Some(route) = &task.handoff else {
            return Some(self.claim.clone());
        };
        if route
            .temporary_key
            .as_ref()
            .is_some_and(|c| c != &fingerprint(&self.claim))
        {
            return None;
        }
        Some(fingerprint(&format!("{}:{}", route.id, self.claim)))
    }
}

fn active_claim(links: &HashMap<String, Link>, task: &Task) -> Option<String> {
    links.get(task.listener())?.claim_for(task)
}

fn can_transfer(links: &HashMap<String, Link>, task: &Task) -> bool {
    task.host != "cli" && task.unfinished() && active_claim(links, task).is_none()
}

fn eligible(task: &Task, to: &Task) -> bool {
    task.checkout == to.checkout
        && task.id != to.id
        && to.handoff.is_none()
        && to.host != "cli"
        && (task.host != to.host
            || task.session_id != to.session_id
            || (task.listener() == to.id && task.mode == "temporary"))
}

// Scope the selection to this exact saved state and live recipient. A new
// connection, changed request or intervening transfer invalidates it.
fn candidate_id(task: &Task, link: &Link) -> Result<String> {
    Ok(fingerprint(&serde_json::to_string(&(
        task,
        &link.connection,
    ))?))
}

fn assigned(db: &Connection, listener: &str) -> Result<Vec<Task>> {
    let mut query = db.prepare(
        "SELECT state FROM tasks WHERE json_extract(state,'$.handoff.listener')=?1 ORDER BY rowid",
    )?;
    query
        .query_map([listener], |row| row.get::<_, String>(0))?
        .map(|raw| Ok(Task::parse(&raw?)?))
        .collect()
}

fn others(db: &Connection, task: &str) -> Result<Vec<Task>> {
    let mut query = db.prepare("SELECT state FROM tasks WHERE id<>?1 ORDER BY rowid")?;
    query
        .query_map([task], |row| row.get::<_, String>(0))?
        .map(|raw| Ok(Task::parse(&raw?)?))
        .collect()
}

pub struct Store {
    pub home: PathBuf,
    db: Mutex<Connection>,
    boot: String,
    port: u16,
    links: Mutex<HashMap<String, Link>>,
    cli_work: Mutex<HashMap<String, Instant>>,
}

fn load(db: &Connection, id: &str) -> Result<Task> {
    let raw: String = db
        .query_row("SELECT state FROM tasks WHERE id=?1", [id], |row| {
            row.get(0)
        })
        .context("Unknown task")?;
    Ok(Task::parse(&raw)?)
}

fn save(db: &Connection, task: &Task) -> Result<()> {
    db.execute(
        "INSERT INTO tasks(id,state) VALUES(?1,?2)
        ON CONFLICT(id) DO UPDATE SET state=excluded.state",
        [&task.id, &serde_json::to_string(&task.compact(|_| true))?],
    )?;
    Ok(())
}

impl Store {
    pub fn open(home: PathBuf, port: u16) -> Result<Self> {
        fs::create_dir_all(home.join("tasks"))?;
        fs::create_dir_all(home.join("jobs"))?;
        let mut db = Connection::open(home.join("design.sqlite"))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,state TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS profile(id INTEGER PRIMARY KEY, root TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS assigned_tasks ON tasks(json_extract(state,'$.handoff.listener'));",
        )?;
        // A restored profile owns its own standalone source trees. Never move
        // references to an external Git checkout when relocating that profile.
        let here = home.to_str().context("Expected a UTF-8 data directory")?;
        let tx = db.transaction()?;
        tx.execute("INSERT OR IGNORE INTO profile VALUES(1, ?1)", [here])?;
        let previous: String =
            tx.query_row("SELECT root FROM profile WHERE id=1", [], |r| r.get(0))?;
        if previous != here {
            let mut query =
                tx.prepare("SELECT id FROM tasks WHERE json_extract(state,'$.standalone')=1")?;
            let keys = query
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for key in keys {
                let mut task = load(&tx, &key)?;
                if let Ok(path) = task.checkout.strip_prefix(&previous)
                    && (path.starts_with("projects") || path.starts_with("tasks"))
                {
                    task.checkout = home.join(path);
                    save(&tx, &task)?;
                }
            }
            tx.execute("UPDATE profile SET root=?1 WHERE id=1", [here])?;
        }
        tx.commit()?;
        let store = Self {
            home,
            db: Mutex::new(db),
            boot: id(),
            port,
            links: Mutex::default(),
            cli_work: Mutex::default(),
        };
        for key in store.ids()? {
            store.update(&key, |t| {
                crate::hosts::recover(t);
                crate::implementation::recover(t);
                for r in &mut t.revisions {
                    if r.status == RevisionStatus::Building {
                        r.status = RevisionStatus::Interrupted;
                        r.error = Some(
                            "The service stopped during this preview. Retry the build.".into(),
                        );
                    }
                }
                Ok(())
            })?;
        }
        Ok(store)
    }

    pub fn release_pi(&self, key: &str, marker: &str) -> Result<()> {
        self.update(key, |t| {
            if t.workspace_pi && t.marker == marker {
                self.links.lock().unwrap().remove(key);
                crate::hosts::recover(t);
            }
            Ok(())
        })
    }

    pub fn insert(&self, t: &Task) -> Result<()> {
        ensure!(
            t.id.len() == 32 && t.id.bytes().all(|v| v.is_ascii_hexdigit()),
            "Invalid new task ID"
        );
        self.db.lock().unwrap().execute(
            "INSERT INTO tasks(id,state) VALUES(?1,?2)",
            [&t.id, &serde_json::to_string(&t.compact(|_| true))?],
        )?;
        Ok(())
    }

    pub fn ids(&self) -> Result<Vec<String>> {
        let db = self.db.lock().unwrap();
        let mut query = db.prepare("SELECT id FROM tasks ORDER BY rowid DESC")?;
        Ok(query
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn get(&self, task: &str) -> Result<Task> {
        let db = self.db.lock().unwrap();
        let mut current = load(&db, task)?;
        if crate::implementation::expire(&mut current) {
            save(&db, &current)?;
        }
        Ok(current)
    }

    /// Every task except this one.
    pub fn others(&self, task: &str) -> Result<Vec<Task>> {
        others(&self.db.lock().unwrap(), task)
    }

    /// Remove a task that no agent is working on. `unlink` clears what another
    /// task stores about it and reports whether it changed anything.
    pub fn delete(&self, key: &str, unlink: impl Fn(&mut Task) -> bool) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        let task = load(&tx, key)?;
        let mut links = self.links.lock().unwrap();
        let mut cli = self.cli_work.lock().unwrap();
        let mut busy = cli.get(key).is_some_and(|when| when.elapsed() < LEASE);
        for listener in [key, task.listener()] {
            if let Some(link) = links.get(listener).filter(|link| link.active()) {
                busy |= link.busy(&task)
                    || listener == key && assigned(&tx, key)?.iter().any(|t| link.busy(t));
            }
        }
        ensure!(
            !busy,
            "An agent is working on this design. Wait for it to finish or stop it first."
        );
        for mut other in others(&tx, key)? {
            if unlink(&mut other) {
                crate::implementation::invalidate(&mut other);
                save(&tx, &other)?;
            }
        }
        tx.execute("DELETE FROM tasks WHERE id=?1", [key])?;
        tx.commit()?;
        links.remove(key);
        cli.remove(key);
        Ok(())
    }

    pub fn origin_tasks(&self) -> Result<Vec<String>> {
        if !self.home.join("t3").is_dir() {
            return Ok(vec![]);
        }
        let db = self.db.lock().unwrap();
        let mut query = db.prepare(
            "SELECT id FROM tasks WHERE json_extract(state,'$.autoOrigin') IS NOT NULL
             AND EXISTS (SELECT 1 FROM json_each(state,'$.events') WHERE
               json_extract(value,'$.originStatus') IS NOT NULL AND json_extract(value,'$.status')='saved')",
        )?;
        Ok(query
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn agent_busy(&self) -> Result<bool> {
        let db = self.db.lock().unwrap();
        let links = self.links.lock().unwrap();
        for (id, link) in links.iter().filter(|(_, link)| link.active()) {
            if link.busy(&load(&db, id)?) || assigned(&db, id)?.iter().any(|t| link.busy(t)) {
                return Ok(true);
            }
        }
        let mut cli = self.cli_work.lock().unwrap();
        cli.retain(|_, when| when.elapsed() < LEASE);
        Ok(!cli.is_empty())
    }

    // The receipt, inbox entry and response reservation are all in this same
    // transaction. No host wake-up may happen before the commit succeeds.
    pub fn update<R>(&self, task: &str, change: impl FnOnce(&mut Task) -> Result<R>) -> Result<R> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        let mut t = load(&tx, task)?;
        let result = change(&mut t)?;
        crate::implementation::invalidate(&mut t);
        save(&tx, &t)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn update_pair<R>(
        &self,
        first: &str,
        second: &str,
        change: impl FnOnce(&mut Task, &mut Task) -> Result<R>,
    ) -> Result<R> {
        ensure!(first != second, "Choose two distinct tasks");
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        let (mut a, mut b) = (load(&tx, first)?, load(&tx, second)?);
        let result = change(&mut a, &mut b)?;
        crate::implementation::invalidate(&mut a);
        crate::implementation::invalidate(&mut b);
        save(&tx, &a)?;
        save(&tx, &b)?;
        tx.commit()?;
        Ok(result)
    }

    // A reviewer can manage a request independently of the bound coding
    // session. Private changes must still own that session at commit time.
    pub(crate) fn participant<R>(
        &self,
        task: &str,
        private: bool,
        claim: Option<&str>,
        change: impl FnOnce(&mut Task) -> Result<R>,
    ) -> Result<R> {
        if private {
            self.claimed(task, claim, None, change)
        } else {
            self.update(task, change)
        }
    }

    // Validate the listener at each write, including the end of long builds.
    // The automatic Current build and unbound CLI tasks have no host claim.
    pub fn claimed<R>(
        &self,
        task: &str,
        claim: Option<&str>,
        revision: Option<&str>,
        change: impl FnOnce(&mut Task) -> Result<R>,
    ) -> Result<R> {
        self.update(task, |t| {
            ensure!(t.host != "cli" || claim.is_none(), "Expired host claim");
            if t.host != "cli" && revision != Some(&t.revisions[0].id) {
                let links = self.links.lock().unwrap();
                ensure!(
                    claim.is_some() && active_claim(&links, t).as_deref() == claim,
                    "Missing or expired host claim. Resume the original coding task."
                );
                if let Some(rid) = revision {
                    let r = t.revision(rid)?;
                    ensure!(
                        (!r.editable()
                            || r.working_copy.as_ref().and_then(|d| d.owner.as_deref()) == claim)
                            && (r.refreshed && r.status == RevisionStatus::Pending
                                || t.events.iter().any(|e| (e.owns(rid)
                                    || ((r.refreshed || e.kind == "verify")
                                        && e.revision_id.as_deref() == Some(rid)))
                                    && e.received_by.as_deref() == claim)),
                        "Reserve this event in the active host session first"
                    );
                }
                return change(t);
            }
            let result = change(t)?;
            // CLI agents edit durable working copies between requests and do
            // not heartbeat. Give recent reservations a bounded grace period.
            if t.host == "cli" {
                let mut cli = self.cli_work.lock().unwrap();
                if t.events
                    .iter()
                    .any(|event| event.status == EventStatus::Received)
                {
                    cli.insert(t.id.clone(), Instant::now());
                } else {
                    cli.remove(&t.id);
                }
            }
            Ok(result)
        })
    }

    pub fn backup(&self, dest: &Path) -> Result<()> {
        let parent = dest
            .parent()
            .context("Choose a new backup directory")?
            .canonicalize()?;
        ensure!(
            !parent.starts_with(&self.home),
            "Choose a location outside DESIGN_HOME"
        );
        fs::create_dir(dest)?;
        // Other requests continue while the files are copied. The copied
        // database only names files that exist now. Later work adds files.
        let saved = dest.join("design.sqlite");
        self.db
            .lock()
            .unwrap()
            .backup(rusqlite::MAIN_DB, &saved, None)?;
        for folder in ["tasks", "projects", "inspiration"] {
            let original = self.home.join(folder);
            if original.is_dir() {
                source::copy_live_tree(&original, &dest.join(folder))?;
            }
        }
        let settings = self.home.join("settings.json");
        if settings.is_file() {
            fs::copy(settings, dest.join("settings.json"))?;
        }
        let db = Connection::open(saved)?;
        for key in db
            .prepare("SELECT id FROM tasks")?
            .query_map([], |r| r.get::<_, String>(0))?
        {
            for rev in load(&db, &key?)?.revisions {
                if rev.preview.is_some() {
                    let job = rev.attempt.context("Preview missing attempt")?;
                    let target = dest.join("jobs").join(&job);
                    fs::create_dir_all(&target)?;
                    source::copy_tree(
                        &self.home.join("jobs").join(job).join("site"),
                        &target.join("site"),
                    )?;
                }
            }
        }
        Ok(())
    }

    pub fn root(&self, t: &Task) -> PathBuf {
        self.home.join("tasks").join(&t.id)
    }

    /// The files, HEAD and index that the current baseline was captured from.
    /// A refresh keeps this record with its own baseline. The first baseline,
    /// and those from version 0.9.0 and earlier, have one in the task folder.
    pub fn manifest(&self, t: &Task) -> PathBuf {
        let root = self.root(t);
        let own = root.join(&t.revisions[0].id).join("manifest.json");
        if own.is_file() {
            own
        } else {
            root.join("manifest.json")
        }
    }

    pub fn working_copy(&self, t: &Task, r: &Revision) -> PathBuf {
        let dir = r.working_copy.as_ref().map_or(&r.id, |d| &d.id);
        self.root(t).join(dir).join("source")
    }

    pub fn snapshot(&self, t: &Task, r: &Revision) -> PathBuf {
        if r.label != "Current"
            && let Some(a) = &r.attempt
        {
            self.root(t).join(a).join("snapshot")
        } else {
            self.working_copy(t, r)
        }
    }

    pub fn seal(&self, t: &Task, r: &Revision, dest: &Path) -> Result<()> {
        let base = t.revision(r.base_id.as_ref().unwrap_or(&t.revisions[0].id))?;
        let scope = r.working_copy.as_ref().and_then(|d| d.scope.as_ref());
        let parent = if r.refreshed {
            base
        } else {
            r.parent
                .as_ref()
                .and_then(|id| t.revision(id).ok())
                .unwrap_or(base)
        };
        source::seal(
            &self.working_copy(t, r),
            &self.snapshot(t, parent),
            dest,
            scope,
        )
    }

    pub fn bind(&self, input: &Value) -> Result<Task> {
        self.bind_for_thread(input, None)
    }

    pub fn bind_for_thread(&self, input: &Value, thread: Option<&str>) -> Result<Task> {
        ensure!(
            input["trusted"] == true,
            "Project execution requires explicit trust"
        );
        let checkout = Path::new(arg(input, "checkout")?).canonicalize()?;
        let mut config = input.clone();
        let automation = crate::policy::resolve(&self.home, &checkout, input)?;
        config["policy"] = automation["delegationPolicy"].clone();
        let mut t = Task::new(&config, checkout, String::new(), String::new())?;
        t.auto_origin = thread.and_then(|id| crate::origin::binding(&self.home, &t, id));
        t.execution = crate::policy::execution(&t.checkout, &t.execution)?.into();
        t.automation = automation;
        let dir = self.root(&t);
        fs::create_dir(&dir)?;
        let rev = dir.join(&t.revisions[0].id);
        fs::create_dir(&rev)?;
        if t.standalone {
            source::copy_tree(&t.checkout, &rev.join("source"))?;
            t.head = "standalone".into();
            self.insert(&t)?;
            return Ok(t);
        }
        let result = source::capture(&t.checkout, &rev.join("source"));
        let manifest = match result {
            Ok(m) => m,
            Err(error) => {
                let _ = fs::remove_dir_all(dir);
                return Err(error);
            }
        };
        fs::write(dir.join("manifest.json"), serde_json::to_vec(&manifest)?)?;
        t.input_scope = crate::scope::Scope::initial(&mut t, &rev.join("source"), &manifest);
        t.head = manifest.head;
        t.branch = crate::delivery::branch(&t.checkout)?;
        t.index = manifest.index;
        self.insert(&t)?;
        Ok(t)
    }

    fn reservation(&self, t: &Task, r: &Revision) -> Result<Value> {
        let mut reply = json!({"id":r.id,"label":r.label,"status":r.status});
        r.describe_review(&mut reply);
        if r.status == RevisionStatus::Pending {
            let obs = r
                .observations
                .iter()
                .find(|o| o.kind == "render" && Some(&o.attempt) == r.attempt.as_ref())
                .context("Missing review render")?;
            if let Some(screen) = r.observations.iter().find(|o| {
                o.kind == "render"
                    && o.attempt == obs.attempt
                    && o.context.get("view") == Some(&json!("screen"))
            }) {
                reply["screenImagePath"] = json!(self.image(t, screen)?);
                reply["screenObservationId"] = json!(screen.id);
            }
            reply["observationId"] = json!(obs.id);
            reply["imagePath"] = json!(self.image(t, obs)?);
            reply["diffPath"] = json!(self.root(t).join(&obs.attempt).join("changes.patch"));
        } else if r.editable() {
            reply["dir"] = json!(self.working_copy(t, r));
            if let Some(scope) = r.working_copy.as_ref().and_then(|c| c.scope.as_ref()) {
                reply["inputScope"] = json!(scope);
            }
            reply["editorId"] = json!(r.working_copy.as_ref().map_or(&r.id, |c| &c.id));
        }
        Ok(reply)
    }

    pub(crate) fn resume_reserved(
        &self,
        task: &mut Task,
        rid: &str,
        claim: Option<&str>,
        ready: &mut Vec<Editor>,
    ) -> Result<Value> {
        let r = task.revision(rid)?;
        match self.replacement(task, r, claim) {
            Some(from) => self.replace_editor(task, rid, claim, from, ready),
            None => self.reservation(task, r),
        }
    }

    /// The source for a new working copy, if this one cannot be continued.
    fn replacement(&self, task: &Task, r: &Revision, claim: Option<&str>) -> Option<PathBuf> {
        let owner = r.working_copy.as_ref().and_then(|d| d.owner.as_deref());
        if r.status == RevisionStatus::Pending {
            // A lost review image cannot authorize a reveal. Rebuild the
            // sealed input, even if an old editor has since changed the draft.
            self.reservation(task, r)
                .is_err()
                .then(|| self.snapshot(task, r))
        } else if r.editable() && owner != claim {
            // A disconnected agent may still have an editor or command open
            // in the old directory. Keep its saved edits, then isolate writes.
            Some(self.working_copy(task, r))
        } else {
            None
        }
    }

    /// Make the working copies that `resume_reserved` will need. The copy can
    /// take long, so call this before the transaction. It checks each again.
    pub(crate) fn replacements(
        &self,
        task: &Task,
        ids: &[String],
        claim: Option<&str>,
    ) -> Result<Vec<Editor>> {
        let mut ready = Vec::new();
        for rid in ids {
            let r = task.revision(rid)?;
            if let Some(from) = self.replacement(task, r, claim) {
                ready.push(self.copy_editor(task, r, claim, from)?);
            }
        }
        Ok(ready)
    }

    /// The same for `record_review`, which corrects a design that failed.
    pub(crate) fn correction(
        &self,
        task: &Task,
        input: &Value,
        claim: Option<&str>,
    ) -> Vec<Editor> {
        let failed = input["passed"] == false || input["screenPassed"] == false;
        input["revisionId"]
            .as_str()
            .filter(|rid| failed && !crate::implementation::current(task, rid))
            .and_then(|rid| task.revision(rid).ok())
            .filter(|r| r.status == RevisionStatus::Pending && !r.refreshed && r.label != "Current")
            // The transaction explains why a review is not possible.
            .and_then(|r| {
                self.copy_editor(task, r, claim, self.snapshot(task, r))
                    .ok()
            })
            .into_iter()
            .collect()
    }

    pub fn record_review(
        &self,
        task: &mut Task,
        input: &Value,
        claim: Option<&str>,
        ready: &mut Vec<Editor>,
    ) -> Result<Value> {
        let rid = arg(input, "revisionId")?;
        let mut reply = task.review(input)?;
        if reply["status"] == RevisionStatus::Failed {
            if crate::implementation::current(task, rid) {
                // A failed visual review still refers to a sealed candidate.
                // Preserve it as the parent of an explicit, budgeted repair.
                let revision = task.edit(rid)?;
                revision.status = RevisionStatus::Rejected;
                let finding = revision.error.clone().context("Missing review finding")?;
                task.implementation["attempt"] = json!(revision.attempt);
                crate::implementation::block(task, &finding);
                reply["nextAction"] = json!("implementation.repair");
                return Ok(reply);
            }
            // Correct the exact source the agent saw. Late edits to the
            // previous working directory must not sneak into the retry.
            let from = self.snapshot(task, task.revision(rid)?);
            let patch = from.with_file_name("changes.patch");
            task.edit(rid)?.rejected_digest = Some(source::digest(&patch)?);
            reply["correction"] = self.replace_editor(task, rid, claim, from, ready)?;
        }
        Ok(reply)
    }

    fn copy_editor(
        &self,
        task: &Task,
        r: &Revision,
        claim: Option<&str>,
        from: PathBuf,
    ) -> Result<Editor> {
        let copy = WorkingCopy {
            scope: r.working_copy.as_ref().and_then(|c| c.scope.clone()),
            id: id(),
            owner: claim.map(String::from),
        };
        let dir = self.root(task).join(&copy.id);
        fs::create_dir(&dir)?;
        let editor = Editor {
            copy,
            from,
            dir,
            taken: false,
        };
        source::project(
            &editor.from,
            &editor.dir.join("source"),
            editor.copy.scope.as_ref(),
        )?;
        Ok(editor)
    }

    fn replace_editor(
        &self,
        task: &mut Task,
        rid: &str,
        claim: Option<&str>,
        from: PathBuf,
        ready: &mut Vec<Editor>,
    ) -> Result<Value> {
        let r = task.revision(rid)?;
        let scope = r.working_copy.as_ref().and_then(|c| c.scope.as_ref());
        let mut editor = match ready
            .iter()
            .position(|e| e.from == from && e.copy.scope.as_ref() == scope)
        {
            Some(n) => ready.swap_remove(n),
            None => self.copy_editor(task, r, claim, from)?,
        };
        editor.taken = true;
        let r = task.edit(rid)?;
        if r.status == RevisionStatus::Pending {
            r.status = RevisionStatus::Interrupted;
            r.error = Some("Review image unavailable. Rebuild this revision.".into());
        }
        // Even a partially reviewed attempt needs both views inspected
        // again after a correction or a missing-image rebuild.
        r.preview = None;
        r.screen_preview = None;
        r.review = None;
        r.screen_review = None;
        r.note = None;
        r.screen_note = None;
        r.host = None;
        r.working_copy = Some(editor.copy.clone());
        self.reservation(task, task.revision(rid)?)
    }

    // Allocate all labels in the receipt transaction. Copying a large checkout
    // must not block other listeners. A retried reservation can finish any
    // missing copies after a crash, without consuming another round or budget.
    pub fn reserve_round(
        &self,
        task: &str,
        event_id: &str,
        claim: Option<&str>,
        input: &Value,
    ) -> Result<Value> {
        let (snapshot, ids) = self.claimed(task, claim, None, |t| {
            let e = t
                .events
                .iter()
                .find(|e| e.id == event_id)
                .context("Unknown event in task")?
                .clone();
            ensure!(
                e.kind != "question" && e.reply.is_none(),
                "This request is for discussion only"
            );
            ensure!(
                e.kind != "implement",
                "Use implementation.reserve for this request"
            );
            ensure!(
                !matches!(e.kind.as_str(), "verify" | "recheck"),
                "This event needs verification, not a new round"
            );
            t.received(event_id, claim)?;
            let mut ids = e.slots();
            let requested = input["count"].as_u64().map(|n| n as usize);
            if let Some(n) = requested {
                ensure!(
                    (1..=26).contains(&n) && e.count.is_none_or(|v| v == n),
                    "Count differs from the saved request"
                );
            }
            if ids.is_empty() {
                let count = requested.or(e.count).unwrap_or(1);
                ensure!((1..=26).contains(&count), "Choose 1 to 26 alternatives");
                let refinement = e.case_id.is_some();
                // A stale parent could turn a sibling added during refresh
                // into a deletion, even if it is outside this editor's scope.
                let current = &t.revisions[0].id;
                let usable = |r: &Revision| {
                    r.role != "implementation" && !r.superseded && (&r.id == current || r.base_id.as_ref() == Some(current))
                };
                let base = if refinement {
                    t.revision(
                        t.locked_id
                            .as_deref()
                            .context("Lock a direction before state work")?,
                    )?
                } else if let Some(rid) = input["baseId"]
                    .as_str()
                    .or(e.revision_id.as_deref())
                    .or_else(|| e.references.first()?.get("revisionId")?.as_str())
                {
                    let r = t.revision(rid)?;
                    ensure!(r.visible(), "Base revision is not available");
                    r
                } else {
                    t.revisions
                        .iter()
                        .rev()
                        .find(|r| r.visible() && usable(r))
                        .unwrap_or(&t.revisions[0])
                };
                ensure!(
                    usable(base) && t.refresh.status() != Some(RefreshStatus::Building),
                    "The source or direction changed. Choose the refreshed revision as baseId before reserving a round."
                );
                let (parent, prior_label) = (base.id.clone(), base.label.clone());
                let round = t
                    .revisions
                    .iter()
                    .filter_map(|r| crate::workflow::round_number(&r.label))
                    .max()
                    .unwrap_or(0)
                    + 1;
                if !refinement && !t.automation.is_null() {
                    crate::policy::reserve(&mut t.automation, count, t.decision == "agent")?;
                }
                for n in 0..count {
                    let label = if refinement {
                        prior_label.clone()
                    } else {
                        format!("{round}{}", (b'a' + n as u8) as char)
                    };
                    let mut r = Revision::draft(label, Some(parent.clone()));
                    r.references = e.references.clone();
                    r.base_id = Some(t.revisions[0].id.clone());
                    r.case_id = e.case_id.clone();
                    if refinement {
                        r.previous_id = Some(parent.clone());
                    }
                    let info = &input["directions"][n];
                    r.title = info["title"].as_str().map(String::from);
                    r.intent = info["intent"].as_str().map(String::from);
                    r.views = vec!["component".into()];
                    if info["screen"] == true
                        || t.view == "screen"
                        || input["requireScreen"] == true
                    {
                        r.views.push("screen".into())
                    }
                    ids.push(r.id.clone());
                    t.revisions.push(r);
                }
                let event = t.events.iter_mut().find(|e| e.id == event_id).unwrap();
                event.result_ids = ids.clone();
                event.result_id = ids.first().cloned();
                event.count = Some(count);
            }
            ensure!(
                requested.is_none_or(|n| n == ids.len()),
                "A retry must reserve the original number of alternatives"
            );
            for key in &ids {
                let r = t.revision(key)?;
                if r.working_copy.is_none()
                    && r.status == RevisionStatus::Draft
                    && !self.root_for(task).join(key).join("source").exists()
                {
                    let scope = t.input_scope.clone();
                    let r = t.edit(key)?;
                    r.working_copy = Some(WorkingCopy {
                        scope,
                        id: r.id.clone(),
                        owner: claim.map(String::from),
                    });
                }
            }
            Ok((t.clone(), ids))
        })?;
        self.materialize(&snapshot, &ids)?;
        let mut ready = self.replacements(&snapshot, &ids, claim)?;
        self.claimed(task, claim, None, |t| {
            let slots = ids
                .iter()
                .map(|rid| self.resume_reserved(t, rid, claim, &mut ready))
                .collect::<Result<Vec<_>>>()?;
            let mut response = slots.first().context("No reserved alternatives")?.clone();
            response["slots"] = json!(slots);
            Ok(response)
        })
    }

    pub(crate) fn materialize(&self, snapshot: &Task, ids: &[String]) -> Result<()> {
        for key in ids {
            let r = snapshot.revision(key)?;
            if r.status != RevisionStatus::Draft {
                continue;
            }
            let dest = self.working_copy(snapshot, r);
            if dest.is_dir() {
                continue;
            }
            let base = snapshot.revision(r.parent.as_deref().context("Missing parent")?)?;
            let dir = dest.parent().unwrap();
            fs::create_dir_all(dir)?;
            let temp = tempfile::tempdir_in(dir)?;
            let staged = temp.path().join("source");
            source::project(
                &self.snapshot(snapshot, base),
                &staged,
                r.working_copy.as_ref().and_then(|c| c.scope.as_ref()),
            )?;
            if let Err(e) = fs::rename(staged, &dest)
                && !dest.is_dir()
            {
                return Err(e.into());
            }
        }
        Ok(())
    }

    fn root_for(&self, task: &str) -> PathBuf {
        self.home.join("tasks").join(task)
    }

    #[cfg(test)]
    pub fn reserve(&self, task: &str, event_id: &str, claim: Option<&str>) -> Result<Value> {
        self.reserve_round(task, event_id, claim, &json!({}))
    }

    pub fn image(&self, t: &Task, o: &Observation) -> Result<PathBuf> {
        let hash = o.hash.as_deref().context("No image was captured")?;
        let path = self.root(t).join(format!("{hash}.png"));
        let bytes = fs::read(&path).context("Missing evidence file")?;
        ensure!(
            hash == format!("{:x}", Sha256::digest(&bytes)),
            "Evidence content changed"
        );
        Ok(path)
    }

    pub fn put_image(&self, t: &Task, bytes: &[u8]) -> Result<String> {
        ensure!(
            bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                && bytes.len() > 32
                && bytes.len() <= 8 * 1024 * 1024,
            "Expected a PNG capture up to 8 MiB"
        );
        let hash = format!("{:x}", Sha256::digest(bytes));
        let tmp = self.root(t).join(id());
        fs::write(&tmp, bytes)?;
        fs::rename(tmp, self.root(t).join(format!("{hash}.png")))?;
        Ok(hash)
    }

    pub fn observe(&self, t: &Task, input: &Value) -> Result<Value> {
        let rid = arg(input, "revisionId")?;
        let image = input["png"]
            .as_str()
            .map(|s| self.put_image(t, &STANDARD.decode(s)?))
            .transpose()?;
        let kind = match (image.is_some(), input["kind"].as_str()) {
            (false, _) => "unavailable",
            (true, Some("replay")) => "replay",
            (true, _) => "capture",
        };
        self.update(&t.id, |t| {
            let context = observation_context(t, rid, input)?;
            let r = t.edit(rid)?;
            ensure!(r.visible(), "This preview is not ready");
            r.observe(kind, image)?;
            let obs = r.observations.last_mut().unwrap();
            obs.context = context;
            Ok(json!(obs))
        })
    }

    // Include the live host lease and receiver offers as well as durable task
    // state. An unchanged database row alone can't describe a connected agent.
    pub fn view_cursor(&self, t: &Task, private: bool, activity: &Option<Value>) -> Result<String> {
        let links = self.links.lock().unwrap();
        let connected = active_claim(&links, t).is_some();
        let offers = links
            .values()
            .filter(|link| link.active() && link.offers.contains(&t.id))
            .count();
        drop(links);
        let mut hash = Sha256::new();
        let auto = crate::origin::active(&self.home, t);
        serde_json::to_writer(
            &mut hash,
            &(
                &self.boot,
                t.compact(|_| true),
                private,
                connected,
                offers,
                activity,
                auto,
            ),
        )?;
        Ok(format!("{:x}", hash.finalize()))
    }

    // The Studio picker needs a name, first brief and live project status.
    // Do not materialize captures, preview grants or the remaining conversation.
    pub fn project_row(&self, t: &Task) -> Result<Value> {
        let connected = active_claim(&self.links.lock().unwrap(), t).is_some();
        let mut row = json!({
            "id":t.id,"name":t.name,"checkout":t.checkout,"story":t.story,"host":t.host,
            "standalone":t.standalone,"connected":connected,"lockedId":t.locked_id,
            "autoDelivery":crate::origin::active(&self.home, t),
            "events":t.events.first().map(|e|json!({"text":e.text})).into_iter().collect::<Vec<_>>(),
        });
        if t.integration.is_object() {
            row["integration"] = json!({
                "targetTaskId":t.integration["targetTaskId"],"active":t.integration["active"],
                "missing":t.integration["missing"]
            });
            crate::project::describe_status(self, t, &mut row)?;
        }
        if !t.standalone {
            // A missing build profile must not hide an otherwise readable project.
            let _ = crate::offload::describe(&self.home, &t.checkout, &mut row);
        }
        Ok(row)
    }

    /// Each story list is there once. The service puts all of them back for a
    /// client that needs that, see `catalog::expand`.
    pub fn view(&self, t: &Task, private: bool) -> Result<Value> {
        let shown = |r: &Revision| private || t.baseline || r.label != "Current";
        let short = t.compact(shown);
        let mut v = json!(short);
        v["implementationVersion"] = json!(1);
        v.as_object_mut().unwrap().remove("implementationHistory");
        if t.implementation.is_object() {
            v["implementation"] = crate::implementation::public(self, t)?;
        }
        v.as_object_mut().unwrap().remove("autoOrigin");
        if t.auto_origin.is_some() && crate::origin::active(&self.home, t) {
            v["autoDelivery"] = json!(true);
        }
        v.as_object_mut().unwrap().remove("handoff");
        v.as_object_mut().unwrap().remove("listenerKey");
        if !private {
            v.as_object_mut().unwrap().remove("originCheckout");
        }
        if t.handoff.is_some() {
            v["transferred"] = json!(true);
        }
        if !private || t.handoff.is_some() {
            v.as_object_mut().unwrap().remove("marker");
        }
        for event in v["events"].as_array_mut().unwrap() {
            event.as_object_mut().unwrap().remove("receivedBy");
            event.as_object_mut().unwrap().remove("requestHash");
            event.as_object_mut().unwrap().remove("requestAliases");
        }
        let links = self.links.lock().unwrap();
        let connected = active_claim(&links, t).is_some();
        v["connected"] = json!(connected);
        if t.host != "cli" && !connected && t.unfinished() {
            v["nextAction"] = json!("host.reconnect");
            v["offerCount"] = json!(
                links
                    .values()
                    .filter(|link| link.active() && link.offers.contains(&t.id))
                    .count()
            );
        }
        drop(links);
        if private && !connected && t.host == "pi" && t.mode == "persistent" && t.handoff.is_none()
        {
            v["hasAssignedWork"] = json!(
                assigned(&self.db.lock().unwrap(), &t.id)?
                    .iter()
                    .any(|a| a.mode == "persistent" && a.unfinished())
            );
        }
        v["permissions"] = json!(PERMISSIONS);
        for (row, r) in v["revisions"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .zip(&t.revisions)
        {
            row.as_object_mut().unwrap().remove("workingCopy");
            row.as_object_mut().unwrap().remove("rejectedDigest");
            if r.visible()
                && let (Some(a), Some(path)) = (&r.attempt, &r.preview)
            {
                row["url"] = json!(self.preview_url(a, path));
                if let Some(p) = &r.screen_preview {
                    row["screenUrl"] = json!(self.preview_url(a, p));
                }
            }
            if private {
                r.describe_review(row);
            }
            for (item, obs) in row["observations"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .zip(&r.observations)
            {
                if let Some(hash) = &obs.hash
                    && !self.root(t).join(format!("{hash}.png")).is_file()
                {
                    item["kind"] = json!("unavailable");
                }
            }
            if !private {
                for key in ["attempt", "preview"] {
                    row.as_object_mut().unwrap().remove(key);
                }
                if !r.visible() {
                    row["observations"] = json!([]);
                } else {
                    // Rejected attempts are useful for agent diagnostics,
                    // but must never become options in the canvas picker.
                    row["observations"]
                        .as_array_mut()
                        .unwrap()
                        .retain(|o| o["attempt"].as_str() == r.attempt.as_deref());
                }
            }
        }
        let current = t
            .locked_id
            .as_deref()
            .and_then(|k| t.revision(k).ok())
            .or_else(|| {
                t.revisions
                    .iter()
                    .rev()
                    .find(|r| r.role != "implementation" && r.visible() && !r.superseded)
            });
        if let Some(r) = current {
            v["catalog"] = json!(if shown(r) {
                short.revision(&r.id)?.catalog.link(&r.id)
            } else {
                r.catalog.clone()
            });
            v["framework"] = json!(r.framework);
            v["explorer"] = json!(r.explorer);
            v["simulated"] = json!(r.simulated);
            if t.locked_id.as_ref() == Some(&r.id)
                && !r.superseded
                && r.status == RevisionStatus::Ready
            {
                v["coverage"] = t.coverage(r);
            }
        }
        for (row, case) in v["cases"].as_array_mut().unwrap().iter_mut().zip(&t.cases) {
            if let Some(key) = &case.revision_id
                && let Ok(r) = t.revision(key)
                && r.visible()
                && let Some(a) = &r.attempt
                && let Some(path) = r.route(
                    case.view.as_deref().unwrap_or("component"),
                    case.story.as_deref().filter(|s| *s != t.story),
                )
            {
                row["url"] = json!(self.preview_url(a, path));
            }
        }
        let mut keep = t.revisions.iter().map(shown);
        v["revisions"]
            .as_array_mut()
            .unwrap()
            .retain(|_| keep.next().unwrap_or_default());
        v["gaps"] = if t.options["archive"].is_object() {
            t.options["archive"]["gaps"].clone()
        } else {
            json!(t.gaps())
        };
        if !t.automation.is_null() {
            v["automation"] = crate::policy::view(self, t)?;
        }
        if !t.standalone && crate::offload::describe(&self.home, &t.checkout, &mut v).is_err() {
            // A damaged grant blocks new builds, but should never make the
            // saved comparison or unrelated projects unavailable in Studio.
            v["previewBuildError"] = json!(
                "Cannot read this checkout's private build settings. Check the build permission on the checkout machine."
            );
        }
        crate::project::describe(self, t, private, &mut v)?;
        Ok(v)
    }

    pub fn preview_url(&self, attempt: &str, path: &str) -> String {
        format!("http://{attempt}.localhost:{}{path}", self.port)
    }

    // All binding changes acquire the database before the live connections,
    // just like claimed(). A listener cannot reconnect between checking the
    // old task and committing a different recipient.
    pub fn candidates(&self, task_id: &str) -> Result<Value> {
        let db = self.db.lock().unwrap();
        let task = load(&db, task_id)?;
        let links = self.links.lock().unwrap();
        let mut choices = Vec::new();
        if can_transfer(&links, &task) {
            for (key, link) in links.iter().filter(|(_, l)| l.active()) {
                let to = load(&db, key)?;
                if eligible(&task, &to) {
                    let mode = if task.mode == "temporary" {
                        "temporary"
                    } else {
                        &to.mode
                    };
                    choices.push(json!({
                        "id": candidate_id(&task, link)?, "host": to.host,
                        "sessionId": to.session_id, "mode": mode,
                        "offered": link.offers.contains(task_id)
                    }));
                }
            }
        }
        choices.sort_by_cached_key(|c| {
            (
                c["offered"] != true,
                c["host"].to_string(),
                c["sessionId"].to_string(),
            )
        });
        Ok(Value::Array(choices))
    }

    pub fn offer(&self, listener: &str, task_id: &str) -> Result<Value> {
        let db = self.db.lock().unwrap();
        let task = load(&db, task_id)?;
        let to = load(&db, listener)?;
        let mut links = self.links.lock().unwrap();
        ensure!(
            can_transfer(&links, &task) && eligible(&task, &to),
            "Expected disconnected work and a different agent in the same checkout"
        );
        links
            .get_mut(listener)
            .filter(|link| link.active())
            .context("Connect this agent before offering to help")?
            .offers
            .insert(task.id);
        Ok(json!({"status":"offered"}))
    }

    pub fn resume(&self, task_id: &str, candidate: &str) -> Result<Task> {
        let db = self.db.lock().unwrap();
        let mut task = load(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        ensure!(
            can_transfer(&links, &task),
            "This task no longer needs a replacement"
        );
        for (key, link) in links.iter() {
            if link.active() && candidate_id(&task, link)? == candidate {
                let to = load(&db, key)?;
                ensure!(eligible(&task, &to), "Agent no longer eligible");
                task.transfer(&to)?;
                task.listener_key = None;
                save(&db, &task)?;
                links.remove(task_id);
                for l in links.values_mut() {
                    l.offers.remove(task_id);
                }
                return Ok(task);
            }
        }
        bail!("The task or agent connection changed. Choose again.")
    }

    /// Open the inbox of the coding session that a task is attached to.
    pub fn connect(&self, task_id: &str, input: &Value) -> Result<Value> {
        let db = self.db.lock().unwrap();
        let mut t = load(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        ensure!(
            t.handoff.is_none()
                && input["host"] == t.host
                && input["sessionId"] == t.session_id
                && input["marker"] == t.marker
                && t.host != "cli",
            "Host binding mismatch"
        );
        if input["ifDisconnected"] == true {
            ensure!(
                !links.get(&t.id).is_some_and(Link::active),
                "Another host connection is active"
            );
        }
        let connection = format!("{}.{}", self.boot, id());
        // Only a listener surviving a service restart can keep its claim.
        let claim = if let Some(previous) = input["resumeClaimId"].as_str() {
            ensure!(
                !links.contains_key(&t.id)
                    && input["ifDisconnected"] == true
                    && t.listener_key.as_ref() == Some(&fingerprint(previous)),
                "Inactive host connection"
            );
            previous.to_owned()
        } else {
            id()
        };
        t.listener_key = Some(fingerprint(&claim));
        save(&db, &t)?;
        for other in links.values_mut() {
            other.offers.remove(task_id);
        }
        links.insert(
            t.id.clone(),
            Link {
                connection: connection.clone(),
                claim: claim.clone(),
                last_seen: Instant::now(),
                dispatched: None,
                offers: HashSet::new(),
            },
        );
        Ok(json!({"connectionId":connection,"claimId":claim,"mode":t.mode}))
    }

    // Every inbox request keeps the connection alive.
    fn connected<'a>(
        &self,
        links: &'a mut HashMap<String, Link>,
        task_id: &str,
        input: &Value,
    ) -> Result<&'a mut Link> {
        let conn = arg(input, "connectionId")?;
        ensure!(
            conn.split('.').next() == Some(&self.boot),
            "Service restarted"
        );
        let link = links
            .get_mut(task_id)
            .filter(|link| link.connection == conn && link.active())
            .context("Inactive host connection")?;
        link.last_seen = Instant::now();
        Ok(link)
    }

    pub fn disconnect(&self, task_id: &str, input: &Value) -> Result<Value> {
        let db = self.db.lock().unwrap();
        let mut t = load(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        self.connected(&mut links, task_id, input)?;
        t.listener_key = Some(id());
        save(&db, &t)?;
        links.remove(task_id);
        Ok(json!({"status":"disconnected"}))
    }

    /// The next event for this session, from its own or an assigned task.
    pub fn next_event(&self, task_id: &str, input: &Value) -> Result<Value> {
        let db = self.db.lock().unwrap();
        let mut t = load(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        let link = self.connected(&mut links, task_id, input)?;
        let mut routed = assigned(&db, task_id)?;
        for work in std::iter::once(&mut t).chain(&mut routed) {
            if crate::implementation::expire(work) {
                save(&db, work)?;
            }
        }
        let next = std::iter::once(&t).chain(&routed).find_map(|work| {
            let claim = link.claim_for(work)?;
            let event = work.events.iter().find(|e| {
                e.status == EventStatus::Saved
                    || (e.status == EventStatus::Received && e.received_by.as_ref() != Some(&claim))
            })?;
            Some((work, event, claim))
        });
        // Allow delivery to finish before host.received. Repeated polls
        // of a blocked conversation must not renew this window forever.
        if let Some((_, event, _)) = &next
            && link
                .dispatched
                .as_ref()
                .is_none_or(|(id, _)| id != &event.id)
        {
            link.dispatched = Some((event.id.clone(), Instant::now()));
        }
        drop(links);
        drop(db);
        let Some((task, event, claim)) = next else {
            return Ok(json!({"event":null}));
        };
        self.notice(task, event, &claim)
    }

    pub fn receive_event(&self, task_id: &str, input: &Value) -> Result<Value> {
        let db = self.db.lock().unwrap();
        let t = load(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        let link = self.connected(&mut links, task_id, input)?;
        let target = input["eventTaskId"].as_str().unwrap_or(task_id);
        let mut work = if target == task_id {
            t
        } else {
            load(&db, target)?
        };
        ensure!(
            work.listener() == task_id,
            "Event belongs to a different listener"
        );
        let claim = link.claim_for(&work).context("Inactive host connection")?;
        let result = work.received(arg(input, "eventId")?, Some(&claim))?;
        save(&db, &work)?;
        Ok(result)
    }

    fn notice(&self, t: &Task, e: &crate::model::Event, claim: &str) -> Result<Value> {
        crate::policy::can_dispatch(&t.automation)?;
        crate::hosts::check_dispatch(t, e)?;
        let mut value = e.receipt();
        for reference in value["references"].as_array_mut().unwrap() {
            if let Some(fields) = reference.as_object_mut() {
                fields.remove("imagePath");
                fields.remove("evidenceKind");
            }
            if let Some(rid) = reference["revisionId"].as_str()
                && let Ok(r) = t.revision(rid)
            {
                reference["label"] = json!(r.label);
                let obs = r.observations.iter().find(|o| {
                    if let Some(selected) = reference["observationId"].as_str() {
                        return o.id == selected;
                    }
                    // A generic review of a different story is not evidence
                    // for the step the reviewer referenced.
                    if let Some(step) = reference["step"].as_str().filter(|s| !s.is_empty())
                        && !["step", "story"].iter().any(|field| {
                            o.context.get(*field).and_then(Value::as_str) == Some(step)
                        })
                    {
                        return false;
                    }
                    let view = reference["view"]
                        .as_str()
                        .or(e.view.as_deref())
                        .unwrap_or(&t.view);
                    let review = if view == "screen" {
                        r.screen_review.as_deref()
                    } else {
                        r.review.as_deref()
                    };
                    review == Some(o.id.as_str())
                });
                if let Some(obs) = obs
                    && let Ok(path) = self.image(t, obs)
                {
                    reference["imagePath"] = json!(path);
                    reference["evidenceKind"] = json!(obs.kind);
                } else {
                    reference["evidenceKind"] = json!("unavailable");
                }
            }
        }
        value["claimId"] = json!(claim);
        value["pendingReviews"] = json!(
            t.revisions
                .iter()
                .filter(|r| r.refreshed && !r.superseded && r.status == RevisionStatus::Pending)
                .map(|r| &r.id)
                .collect::<Vec<_>>()
        );
        if e.comparison.is_none() {
            value["comparison"] = t.view_settings.clone();
        }
        if e.view.is_none() {
            value["view"] = json!(t.view);
        }
        if t.integration["sourceTaskId"].is_string() {
            value["adaptation"] = t.integration.clone();
        }
        value["materials"] = json!(
            t.materials
                .iter()
                .map(|m| json!({"id":m["id"],"title":m["title"],"source":m["source"]}))
                .collect::<Vec<_>>()
        );
        if t.handoff.is_some() {
            value["taskId"] = json!(t.id);
            value["story"] = json!(t.story);
            value["brief"] = json!(t.events.first().map(|b| &b.text));
        }
        value["authority"] = json!({
            "policy": t.policy, "delegation": t.delegation, "decision": t.decision,
            "reserved": t.reserved, "permissions": PERMISSIONS
        });
        if let Some(rid) = &e.revision_id {
            let r = t.revision(rid)?;
            value["label"] = json!(r.label);
            if let Some(obs) = r
                .observations
                .iter()
                .find(|o| Some(&o.id) == e.observation_id.as_ref())
                && let Ok(path) = self.image(t, obs)
            {
                value["imagePath"] = json!(path);
                value["evidenceKind"] = json!(obs.kind);
            } else {
                value["evidenceKind"] = json!("unavailable");
            }
        }
        Ok(json!({"event":value}))
    }
}

pub fn observation_context(
    t: &Task,
    rid: &str,
    input: &Value,
) -> Result<serde_json::Map<String, Value>> {
    let mut context = serde_json::Map::new();
    if let Some(key) = input["caseId"].as_str() {
        let c = t
            .cases
            .iter()
            .find(|c| c.id == key && c.revision_id.as_deref() == Some(rid))
            .context("Select a current case")?;
        for (field, val) in [
            ("story", json!(c.story)),
            ("theme", json!(c.theme)),
            ("width", json!(c.width)),
            ("height", json!(c.height)),
            ("view", json!(c.view)),
            ("steps", json!(c.steps)),
        ] {
            if !val.is_null() {
                context.insert(field.into(), val);
            }
        }
    }
    for key in [
        "caseId", "view", "width", "height", "region", "step", "theme", "state", "story", "steps",
    ] {
        if let Some(v) = input.get(key).filter(|v| !v.is_null()) {
            context.insert(key.into(), v.clone());
        }
    }
    Ok(context)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, process};

    #[test]
    fn polling_a_blocked_host_does_not_make_saved_work_permanently_busy() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path().to_owned();
        let store = Store::open(root.clone(), 0)?;
        let config = json!({"host":"t3","sessionId":"test","marker":"bound","brief":"Design"});
        let task = Task::new(&config, root, "base".into(), "index".into())?;
        store.insert(&task)?;
        let id = &task.id;
        let mut lease = store.connect(id, &config)?;
        store.next_event(id, &lease)?;
        assert!(store.agent_busy()?);
        {
            let mut links = store.links.lock().unwrap();
            let link = links.get_mut(id).unwrap();
            link.dispatched.as_mut().unwrap().1 -= LEASE;
        }
        store.next_event(id, &lease)?;
        assert!(!store.agent_busy()?);
        lease["eventId"] = json!(task.events[0].id);
        store.receive_event(id, &lease)?;
        assert!(store.agent_busy()?);
        store.connect(id, &config)?;
        assert!(
            !store.agent_busy()?,
            "The new listener has not taken ownership"
        );
        Ok(())
    }

    #[test]
    fn a_backup_lets_other_work_continue() -> Result<()> {
        let sandbox = tempfile::tempdir()?;
        let root = sandbox.path().canonicalize()?;
        let store = Store::open(root.join("home"), 0)?;
        let task = Task::new(&json!({}), root.clone(), "base".into(), "index".into())?;
        store.insert(&task)?;
        let dir = store.root(&task);
        for folder in 0..20 {
            let folder = dir.join(folder.to_string());
            fs::create_dir_all(&folder)?;
            for file in 0..100 {
                fs::write(folder.join(file.to_string()), "saved")?;
            }
        }
        let backup = root.join("backup");
        let free = std::thread::scope(|s| -> Result<bool> {
            let copy = s.spawn(|| store.backup(&backup));
            let mut free = false;
            let mut n = 0;
            while !copy.is_finished() {
                // Another request adds a file and removes it again.
                n += 1;
                let brief = dir.join(format!("brief-{n}"));
                fs::create_dir(&brief)?;
                fs::write(brief.join("file"), "brief")?;
                let unlocked = store.db.try_lock().is_ok();
                free |= unlocked && backup.join("tasks").is_dir() && !copy.is_finished();
                fs::remove_dir_all(brief)?;
            }
            copy.join().unwrap()?;
            Ok(free)
        })?;
        assert!(free, "The database was locked while the files were copied");
        let copied = backup.join("tasks").join(&task.id);
        assert_eq!(fs::read_to_string(copied.join("19/99"))?, "saved");
        assert!(!backup.join("design.sqlite-wal").exists());
        assert_eq!(Store::open(backup, 0)?.ids()?, [task.id]);
        Ok(())
    }

    #[test]
    fn a_new_agent_gets_a_copy_made_before_the_transaction() -> Result<()> {
        let sandbox = tempfile::tempdir()?;
        let root = sandbox.path().canonicalize()?;
        let store = Store::open(root.join("home"), 0)?;
        let mut task = Task::new(&json!({}), root.clone(), "base".into(), "index".into())?;
        let mut revision = Revision::draft("1a".into(), None);
        revision.working_copy = Some(WorkingCopy {
            scope: None,
            id: revision.id.clone(),
            owner: Some("first agent".into()),
        });
        let rid = revision.id.clone();
        task.revisions.push(revision);
        store.insert(&task)?;
        let draft = store.root(&task).join(&rid).join("source");
        fs::create_dir_all(&draft)?;
        fs::write(draft.join("picker.txt"), "unfinished")?;

        let ids = [rid.clone()];
        let agent = Some("second agent");
        assert!(
            store
                .replacements(&task, &ids, Some("first agent"))?
                .is_empty()
        );
        let folders = || fs::read_dir(store.root(&task)).unwrap().count();
        drop(store.replacements(&task, &ids, agent)?);
        assert_eq!(folders(), 1, "An unused copy must not stay");

        let mut ready = store.replacements(&task, &ids, agent)?;
        fs::remove_dir_all(draft)?;
        let editor = store.update(&task.id, |t| {
            store.resume_reserved(t, &rid, agent, &mut ready)
        })?;
        drop(ready);
        let dir = Path::new(arg(&editor, "dir")?);
        assert_eq!(fs::read_to_string(dir.join("picker.txt"))?, "unfinished");
        Ok(())
    }

    #[test]
    fn crash_before_feedback_commit() -> Result<()> {
        const CHILD_HOME: &str = "DESIGN_TEST_PRECOMMIT_HOME";
        const CRASH: i32 = 72;
        let request = json!({
            "requestId": "retry-me",
            "text": "Shorten the heading",
            "revisionId": "first"
        });
        if let Some(home) = env::var_os(CHILD_HOME) {
            let store = Store::open(home.into(), 0)?;
            // Stop inside the real SQLite commit, after save() but before
            // the receipt becomes visible. No rollback or Drop runs here.
            store
                .db
                .lock()
                .unwrap()
                .commit_hook(Some(|| -> bool { process::exit(CRASH) }));
            store.update("picker", |task| task.submit(&request))?;
            bail!("Commit hook did not interrupt the transaction");
        }

        let home = tempfile::tempdir()?;
        let root = home.path().to_owned();
        {
            let store = Store::open(root.clone(), 0)?;
            let mut task = Task::new(&json!({}), root.clone(), "base".into(), "index".into())?;
            task.id = "picker".into();
            let mut first = Revision::draft("1a".into(), Some(task.revisions[0].id.clone()));
            first.base_id = Some(task.revisions[0].id.clone());
            first.id = "first".into();
            first.status = RevisionStatus::Ready;
            first.attempt = Some(id());
            let snapshot = store.snapshot(&task, &first);
            fs::create_dir_all(&snapshot)?;
            fs::write(snapshot.join("picker.txt"), "preserve this footer")?;
            task.revisions.push(first);
            save(&store.db.lock().unwrap(), &task)?;
        }

        let status = process::Command::new(env::current_exe()?)
            .args(["--exact", "store::tests::crash_before_feedback_commit"])
            .env(CHILD_HOME, &root)
            .status()?;
        assert_eq!(status.code(), Some(CRASH));
        let store = Store::open(root, 0)?;
        assert!(store.get("picker")?.events.is_empty());
        let retry = || store.update("picker", |task| task.submit(&request));
        let receipt = retry()?;
        assert_eq!(receipt, retry()?);
        let event_id = arg(&receipt, "id")?;
        let second = store.reserve("picker", event_id, None)?;
        assert_eq!(second, store.reserve("picker", event_id, None)?);
        assert_eq!(second["label"], "2a");
        assert_eq!(
            fs::read_to_string(Path::new(arg(&second, "dir")?).join("picker.txt"))?,
            "preserve this footer"
        );
        let task = store.get("picker")?;
        assert_eq!(task.events.len(), 1);
        assert_eq!(task.revisions.len(), 3);
        assert_eq!(
            task.events[0].result_id.as_ref(),
            Some(&task.revisions[2].id)
        );
        Ok(())
    }
}
