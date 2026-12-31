use crate::status::{EventStatus, RevisionStatus};
use crate::{
    model::{Event, Observation, Revision, Task, arg, candidate, id},
    runs, source,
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
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

const LEASE: Duration = Duration::from_secs(30);

struct Link {
    connection: String,
    claim: String,
    last_seen: Instant,
    dispatched: Option<(String, Instant)>,
    offers: HashSet<String>,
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
        // An agent that stopped with a question must not hold up an update.
        let waiting = candidate::paused(task).then(|| &task.implementation["eventId"]);
        task.events.iter().any(|e| {
            if waiting.is_some_and(|id| *id == e.id) {
                return false;
            }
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

const IMAGE_CACHE_MAX_ENTRIES: usize = 64;
const IMAGE_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;

#[derive(Default)]
struct ImageCache {
    entries: HashMap<String, Vec<u8>>,
    total_bytes: usize,
}

impl ImageCache {
    fn insert(&mut self, hash: String, bytes: Vec<u8>) {
        if bytes.len() > 2 * 1024 * 1024 {
            return;
        }
        if let Some(prev) = self.entries.remove(&hash) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
        }
        if self.entries.len() >= IMAGE_CACHE_MAX_ENTRIES
            || self.total_bytes + bytes.len() > IMAGE_CACHE_MAX_BYTES
        {
            self.entries.clear();
            self.total_bytes = 0;
        }
        self.total_bytes += bytes.len();
        self.entries.insert(hash, bytes);
    }
}

pub struct Store {
    pub home: PathBuf,
    db: Mutex<Connection>,
    cache: Mutex<HashMap<String, (u64, Task)>>,
    next_version: AtomicU64,
    image_cache: Mutex<ImageCache>,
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

// A saved task never keeps an implementation request for a changed design.
fn retire_stale(task: &mut Task) {
    if candidate::invalidate(task) {
        runs::cancel_task(&task.id);
    }
}

impl Store {
    pub fn open(home: PathBuf, port: u16) -> Result<Self> {
        fs::create_dir_all(home.join("tasks"))?;
        fs::create_dir_all(home.join("jobs"))?;
        let mut db = Connection::open(home.join("design.sqlite"))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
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
            cache: Mutex::default(),
            next_version: AtomicU64::new(1),
            image_cache: Mutex::default(),
            boot: id(),
            port,
            links: Mutex::default(),
            cli_work: Mutex::default(),
        };
        for key in store.ids()? {
            store.update(&key, |t| {
                t.release_pi();
                candidate::recover(t);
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
                t.release_pi();
            }
            Ok(())
        })
    }

    fn next_ver(&self) -> u64 {
        self.next_version.fetch_add(1, Ordering::Relaxed)
    }

    pub fn insert(&self, t: &Task) -> Result<()> {
        ensure!(
            t.id.len() == 32 && t.id.bytes().all(|v| v.is_ascii_hexdigit()),
            "Invalid new task ID"
        );
        let db = self.db.lock().unwrap();
        db.execute(
            "INSERT INTO tasks(id,state) VALUES(?1,?2)",
            [&t.id, &serde_json::to_string(&t.compact(|_| true))?],
        )?;
        let ver = self.next_ver();
        self.cache
            .lock()
            .unwrap()
            .insert(t.id.clone(), (ver, t.clone()));
        Ok(())
    }

    pub fn ids(&self) -> Result<Vec<String>> {
        let db = self.db.lock().unwrap();
        let mut query = db.prepare("SELECT id FROM tasks ORDER BY rowid DESC")?;
        Ok(query
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn get_versioned(&self, task: &str) -> Result<(Task, u64)> {
        let db = self.db.lock().unwrap();
        let (mut ver, mut current) = match self.cache.lock().unwrap().get(task).cloned() {
            Some(cached) => cached,
            None => {
                let parsed = load(&db, task)?;
                let ver = self.next_ver();
                self.cache
                    .lock()
                    .unwrap()
                    .insert(task.to_owned(), (ver, parsed.clone()));
                (ver, parsed)
            }
        };
        if candidate::expire(&mut current) {
            save(&db, &current)?;
            ver = self.next_ver();
            self.cache
                .lock()
                .unwrap()
                .insert(task.to_owned(), (ver, current.clone()));
        }
        Ok((current, ver))
    }

    pub fn get(&self, task: &str) -> Result<Task> {
        self.get_versioned(task).map(|(t, _)| t)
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
        let mut updated_others = Vec::new();
        for mut other in others(&tx, key)? {
            if unlink(&mut other) {
                retire_stale(&mut other);
                save(&tx, &other)?;
                updated_others.push(other);
            }
        }
        tx.execute("DELETE FROM tasks WHERE id=?1", [key])?;
        tx.commit()?;
        {
            let mut cache = self.cache.lock().unwrap();
            cache.remove(key);
            for other in updated_others {
                let ver = self.next_ver();
                cache.insert(other.id.clone(), (ver, other));
            }
        }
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
        let mut t = match self.cache.lock().unwrap().get(task).map(|(_, t)| t.clone()) {
            Some(cached) => cached,
            None => load(&tx, task)?,
        };
        let result = change(&mut t)?;
        retire_stale(&mut t);
        save(&tx, &t)?;
        tx.commit()?;
        let ver = self.next_ver();
        self.cache.lock().unwrap().insert(task.to_owned(), (ver, t));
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
        let (mut a, mut b) = {
            let cache = self.cache.lock().unwrap();
            let a = match cache.get(first).map(|(_, t)| t.clone()) {
                Some(cached) => cached,
                None => load(&tx, first)?,
            };
            let b = match cache.get(second).map(|(_, t)| t.clone()) {
                Some(cached) => cached,
                None => load(&tx, second)?,
            };
            (a, b)
        };
        let result = change(&mut a, &mut b)?;
        retire_stale(&mut a);
        retire_stale(&mut b);
        save(&tx, &a)?;
        save(&tx, &b)?;
        tx.commit()?;
        {
            let mut cache = self.cache.lock().unwrap();
            let va = self.next_ver();
            let vb = self.next_ver();
            cache.insert(first.to_owned(), (va, a));
            cache.insert(second.to_owned(), (vb, b));
        }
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

    pub fn image(&self, t: &Task, o: &Observation) -> Result<PathBuf> {
        let hash = o.hash.as_deref().context("No image was captured")?;
        let path = self.root(t).join(format!("{hash}.png"));
        let bytes = fs::read(&path).context("Missing evidence file")?;
        let verified_fast = self
            .image_cache
            .lock()
            .unwrap()
            .entries
            .get(hash)
            .is_some_and(|cached| *cached == bytes);
        if !verified_fast {
            ensure!(
                hash == format!("{:x}", Sha256::digest(&bytes)),
                "Evidence content changed"
            );
            self.image_cache
                .lock()
                .unwrap()
                .insert(hash.to_owned(), bytes);
        }
        Ok(path)
    }

    pub fn put_image_path(&self, t: &Task, bytes: &[u8]) -> Result<(String, PathBuf)> {
        ensure!(
            bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                && bytes.len() > 32
                && bytes.len() <= 8 * 1024 * 1024,
            "Expected a PNG capture up to 8 MiB"
        );
        let hash = format!("{:x}", Sha256::digest(bytes));
        let path = self.root(t).join(format!("{hash}.png"));
        let already_stored = fs::metadata(&path)
            .is_ok_and(|m| m.is_file() && m.len() == bytes.len() as u64)
            && fs::read(&path).is_ok_and(|existing| existing == bytes);
        if !already_stored {
            let tmp = self.root(t).join(id());
            fs::write(&tmp, bytes)?;
            fs::rename(tmp, &path)?;
        }
        self.image_cache
            .lock()
            .unwrap()
            .insert(hash.clone(), bytes.to_vec());
        Ok((hash, path))
    }

    pub fn put_image(&self, t: &Task, bytes: &[u8]) -> Result<String> {
        self.put_image_path(t, bytes).map(|(hash, _)| hash)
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

    /// The cases of a task with the address of each one that can be shown.
    pub fn cases(&self, t: &Task) -> Vec<Value> {
        t.cases
            .iter()
            .map(|case| {
                let mut row = json!(case);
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
                row
            })
            .collect()
    }

    pub fn preview_url(&self, attempt: &str, path: &str) -> String {
        format!("http://{attempt}.localhost:{}{path}", self.port)
    }

    /// A value that is different after each start of the service.
    pub fn boot(&self) -> &str {
        &self.boot
    }

    /// Whether an agent is connected to this task, and how many other agents
    /// offer to continue it.
    pub fn connection(&self, t: &Task) -> (bool, usize) {
        let links = self.links.lock().unwrap();
        let offers = links
            .values()
            .filter(|link| link.active() && link.offers.contains(&t.id))
            .count();
        (active_claim(&links, t).is_some(), offers)
    }

    pub fn has_assigned_work(&self, key: &str) -> Result<bool> {
        Ok(assigned(&self.db.lock().unwrap(), key)?
            .iter()
            .any(|a| a.mode == "persistent" && a.unfinished()))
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
                let ver = self.next_ver();
                self.cache
                    .lock()
                    .unwrap()
                    .insert(task.id.clone(), (ver, task.clone()));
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
        let ver = self.next_ver();
        self.cache
            .lock()
            .unwrap()
            .insert(t.id.clone(), (ver, t.clone()));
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
        let ver = self.next_ver();
        self.cache.lock().unwrap().insert(t.id.clone(), (ver, t));
        links.remove(task_id);
        Ok(json!({"status":"disconnected"}))
    }

    /// The next event for this session, from its own or an assigned task.
    /// Returns its task and the claim to answer it with.
    pub fn next_event(
        &self,
        task_id: &str,
        input: &Value,
    ) -> Result<Option<(Task, Event, String)>> {
        let db = self.db.lock().unwrap();
        let mut t = load(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        let link = self.connected(&mut links, task_id, input)?;
        let mut routed = assigned(&db, task_id)?;
        for work in std::iter::once(&mut t).chain(&mut routed) {
            if candidate::expire(work) {
                save(&db, work)?;
                let ver = self.next_ver();
                self.cache
                    .lock()
                    .unwrap()
                    .insert(work.id.clone(), (ver, work.clone()));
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
        Ok(next.map(|(task, event, claim)| (task.clone(), event.clone(), claim)))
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
        let ver = self.next_ver();
        self.cache
            .lock()
            .unwrap()
            .insert(work.id.clone(), (ver, work));
        Ok(result)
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
    use crate::status::{Flow, ImplementationStatus};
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
    fn an_agent_that_waits_for_an_answer_is_not_busy() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path().to_owned();
        let store = Store::open(root.clone(), 0)?;
        let config = json!({"host":"t3","sessionId":"test","marker":"bound","brief":"Design"});
        let mut task = Task::new(&config, root, "base".into(), "index".into())?;
        let event = &mut task.events[0];
        event.kind = "implement".into();
        let event_id = event.id.clone();
        task.locked_id = Some(task.revisions[0].id.clone());
        let deadline = candidate::now() + 60_000;
        task.implementation = Flow::start(
            ImplementationStatus::Implementing,
            json!({"requestId":"label","eventId":event_id,"deadlineMs":deadline,
                "designDigest":candidate::design(&task)?}),
        );
        store.insert(&task)?;
        let mut lease = store.connect(&task.id, &config)?;
        store.next_event(&task.id, &lease)?;
        lease["eventId"] = json!(event_id);
        store.receive_event(&task.id, &lease)?;
        assert!(store.agent_busy()?);
        store.update(&task.id, |t| {
            t.reply(&json!({"eventId":event_id,"text":"Which label?"}))
        })?;
        assert!(!store.agent_busy()?);
        store.update(&task.id, |t| {
            candidate::unpause(t);
            Ok(())
        })?;
        assert!(store.agent_busy()?, "The agent went on");
        assert!(store.get(&task.id)?.implementation["deadlineMs"].as_u64() >= Some(deadline));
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
        let reserve = || crate::rounds::reserve(&store, "picker", event_id, None, &json!({}));
        let second = reserve()?;
        assert_eq!(second, reserve()?);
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
