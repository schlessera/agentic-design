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
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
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
const TASK_CACHE_MAX_ENTRIES: usize = 128;

#[derive(Clone, PartialEq, Eq)]
struct ImageMetaKey {
    path: PathBuf,
    dev: u64,
    ino: u64,
    len: u64,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
}

impl ImageMetaKey {
    fn from_meta(path: &Path, meta: &fs::Metadata) -> Self {
        Self {
            path: path.to_path_buf(),
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mtime: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            ctime: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        }
    }
}

fn is_racy_clean(meta: &fs::Metadata) -> bool {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .is_some_and(|now| meta.ctime() < now.as_secs() as i64 - 2)
}

struct ImageEntry {
    meta: Option<ImageMetaKey>,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct ImageCache {
    entries: HashMap<String, ImageEntry>,
    total_bytes: usize,
}

impl ImageCache {
    fn insert(&mut self, hash: String, meta: Option<ImageMetaKey>, bytes: Vec<u8>) {
        if bytes.len() > 2 * 1024 * 1024 {
            return;
        }
        if let Some(prev) = self.entries.remove(&hash) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes.len());
        }
        if self.entries.len() >= IMAGE_CACHE_MAX_ENTRIES
            || self.total_bytes + bytes.len() > IMAGE_CACHE_MAX_BYTES
        {
            self.entries.clear();
            self.total_bytes = 0;
        }
        self.total_bytes += bytes.len();
        self.entries.insert(hash, ImageEntry { meta, bytes });
    }
}

#[derive(Clone)]
struct CachedTask {
    version: u64,
    raw: Arc<String>,
    task: Task,
}

#[derive(Default)]
struct TaskCache {
    entries: HashMap<String, CachedTask>,
}

impl TaskCache {
    fn get(&self, id: &str) -> Option<&CachedTask> {
        self.entries.get(id)
    }

    fn insert(&mut self, id: String, version: u64, raw: Arc<String>, task: Task) {
        if self.entries.len() >= TASK_CACHE_MAX_ENTRIES
            && !self.entries.contains_key(&id)
            && let Some(evict) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.version)
                .map(|(k, _)| k.clone())
        {
            self.entries.remove(&evict);
        }
        self.entries.insert(id, CachedTask { version, raw, task });
    }

    fn remove(&mut self, id: &str) {
        self.entries.remove(id);
    }
}

pub struct Store {
    pub home: PathBuf,
    db: Mutex<Connection>,
    cache: RwLock<TaskCache>,
    next_version: AtomicU64,
    has_handoffs: AtomicBool,
    image_cache: Mutex<ImageCache>,
    boot: String,
    port: u16,
    links: Mutex<HashMap<String, Link>>,
    cli_work: Mutex<HashMap<String, Instant>>,
}

fn load_with_raw(db: &Connection, id: &str) -> Result<(String, Task)> {
    let mut stmt = db.prepare_cached("SELECT state FROM tasks WHERE id=?1")?;
    let raw: String = stmt
        .query_row([id], |row| row.get(0))
        .context("Unknown task")?;
    let task = Task::parse(&raw)?;
    Ok((raw, task))
}

fn load(db: &Connection, id: &str) -> Result<Task> {
    load_with_raw(db, id).map(|(_, task)| task)
}

fn serialize_compact(task: &Task) -> Result<String> {
    let non_empty_catalogs = task
        .revisions
        .iter()
        .filter(|r| !r.catalog.is_empty())
        .count();
    if non_empty_catalogs <= 1 {
        Ok(serde_json::to_string(task)?)
    } else {
        Ok(serde_json::to_string(&task.compact(|_| true))?)
    }
}

fn save_raw(db: &Connection, id: &str, raw: &str) -> Result<()> {
    let mut stmt = db.prepare_cached(
        "INSERT INTO tasks(id,state) VALUES(?1,?2)
        ON CONFLICT(id) DO UPDATE SET state=excluded.state",
    )?;
    stmt.execute([id, raw])?;
    Ok(())
}

fn save(db: &Connection, task: &Task) -> Result<()> {
    save_raw(db, &task.id, &serialize_compact(task)?)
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
            PRAGMA temp_store=MEMORY; PRAGMA cache_size=-8000; PRAGMA busy_timeout=5000;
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
        let has_handoffs: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM tasks WHERE json_extract(state,'$.handoff.listener') IS NOT NULL)",
            [],
            |r| r.get(0),
        )?;
        let store = Self {
            home,
            db: Mutex::new(db),
            cache: RwLock::default(),
            next_version: AtomicU64::new(1),
            has_handoffs: AtomicBool::new(has_handoffs),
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

    fn note_handoff(&self, task: &Task) {
        if task.handoff.is_some() {
            self.has_handoffs.store(true, Ordering::Release);
        }
    }

    fn cache_get(&self, id: &str) -> Option<CachedTask> {
        self.cache.read().unwrap().get(id).cloned()
    }

    fn cache_put(&self, id: String, version: u64, raw: Arc<String>, task: Task) {
        self.cache.write().unwrap().insert(id, version, raw, task);
    }

    fn load_cached(&self, db: &Connection, id: &str) -> Result<Task> {
        if let Some(entry) = self.cache_get(id) {
            return Ok(entry.task);
        }
        let (raw, task) = load_with_raw(db, id)?;
        self.note_handoff(&task);
        let ver = self.next_ver();
        self.cache_put(id.to_owned(), ver, Arc::new(raw), task.clone());
        Ok(task)
    }

    fn save_cached(&self, db: &Connection, task: &Task) -> Result<u64> {
        let raw = serialize_compact(task)?;
        save_raw(db, &task.id, &raw)?;
        self.note_handoff(task);
        let ver = self.next_ver();
        self.cache_put(task.id.clone(), ver, Arc::new(raw), task.clone());
        Ok(ver)
    }

    pub fn insert(&self, t: &Task) -> Result<()> {
        ensure!(
            t.id.len() == 32 && t.id.bytes().all(|v| v.is_ascii_hexdigit()),
            "Invalid new task ID"
        );
        let raw = serialize_compact(t)?;
        let db = self.db.lock().unwrap();
        db.execute("INSERT INTO tasks(id,state) VALUES(?1,?2)", [&t.id, &raw])?;
        self.note_handoff(t);
        let ver = self.next_ver();
        self.cache_put(t.id.clone(), ver, Arc::new(raw), t.clone());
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
        if let Some(cached) = self.cache_get(task) {
            let mut current = cached.task;
            if !candidate::expire(&mut current) {
                return Ok((current, cached.version));
            }
            // Rare deadline expiration: persist under the DB lock against the latest state.
            let db = self.db.lock().unwrap();
            let (mut ver, mut latest) = match self.cache_get(task) {
                Some(entry) => (entry.version, entry.task),
                None => {
                    let (raw, parsed) = load_with_raw(&db, task)?;
                    let ver = self.next_ver();
                    self.cache_put(task.to_owned(), ver, Arc::new(raw), parsed.clone());
                    (ver, parsed)
                }
            };
            if candidate::expire(&mut latest) {
                ver = self.save_cached(&db, &latest)?;
            }
            return Ok((latest, ver));
        }

        let db = self.db.lock().unwrap();
        let (mut ver, mut current) = match self.cache_get(task) {
            Some(entry) => (entry.version, entry.task),
            None => {
                let (raw, parsed) = load_with_raw(&db, task)?;
                self.note_handoff(&parsed);
                let ver = self.next_ver();
                self.cache_put(task.to_owned(), ver, Arc::new(raw), parsed.clone());
                (ver, parsed)
            }
        };
        if candidate::expire(&mut current) {
            ver = self.save_cached(&db, &current)?;
        }
        Ok((current, ver))
    }

    pub fn get(&self, task: &str) -> Result<Task> {
        self.get_versioned(task).map(|(t, _)| t)
    }

    /// Borrow a cached task directly without cloning when its implementation
    /// deadline has not expired. Falls back to `get` on cache miss or expiry.
    pub(crate) fn inspect<R>(&self, task: &str, f: impl FnOnce(&Task) -> R) -> Result<R> {
        {
            let cache = self.cache.read().unwrap();
            if let Some(entry) = cache.get(task) {
                let maybe_expired = entry
                    .task
                    .implementation
                    .get("deadlineMs")
                    .and_then(Value::as_u64)
                    .is_some_and(|deadline| deadline <= candidate::now());
                if !maybe_expired {
                    return Ok(f(&entry.task));
                }
            }
        }
        let current = self.get(task)?;
        Ok(f(&current))
    }

    /// Every task except this one.
    pub fn others(&self, task: &str) -> Result<Vec<Task>> {
        let db = self.db.lock().unwrap();
        let mut query = db.prepare("SELECT id FROM tasks WHERE id<>?1 ORDER BY rowid")?;
        let ids: Vec<String> = query
            .query_map([task], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            out.push(self.load_cached(&db, &id)?);
        }
        Ok(out)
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
        let check_assigned = self.has_handoffs.load(Ordering::Acquire);
        for listener in [key, task.listener()] {
            if let Some(link) = links.get(listener).filter(|link| link.active()) {
                busy |= link.busy(&task)
                    || (listener == key
                        && check_assigned
                        && assigned(&tx, key)?.iter().any(|t| link.busy(t)));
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
                let raw = serialize_compact(&other)?;
                save_raw(&tx, &other.id, &raw)?;
                updated_others.push((other, raw));
            }
        }
        tx.execute("DELETE FROM tasks WHERE id=?1", [key])?;
        tx.commit()?;
        {
            let mut cache = self.cache.write().unwrap();
            cache.remove(key);
            for (other, raw) in updated_others {
                let ver = self.next_ver();
                cache.insert(other.id.clone(), ver, Arc::new(raw), other);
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
        let check_assigned = self.has_handoffs.load(Ordering::Acquire);
        for (id, link) in links.iter().filter(|(_, link)| link.active()) {
            let task = self.load_cached(&db, id)?;
            if link.busy(&task)
                || (check_assigned && assigned(&db, id)?.iter().any(|t| link.busy(t)))
            {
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
        let db = self.db.lock().unwrap();
        let (was_cached, old_raw, mut t) = match self.cache_get(task) {
            Some(entry) => (true, entry.raw, entry.task),
            None => {
                let (raw, parsed) = load_with_raw(&db, task)?;
                self.note_handoff(&parsed);
                (false, Arc::new(raw), parsed)
            }
        };
        let result = change(&mut t)?;
        retire_stale(&mut t);
        let new_raw = serialize_compact(&t)?;
        if new_raw != *old_raw {
            save_raw(&db, &t.id, &new_raw)?;
            self.note_handoff(&t);
            let ver = self.next_ver();
            self.cache_put(task.to_owned(), ver, Arc::new(new_raw), t);
        } else if !was_cached {
            let ver = self.next_ver();
            self.cache_put(task.to_owned(), ver, old_raw, t);
        }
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
        let (cached_a, cached_b) = (self.cache_get(first), self.cache_get(second));
        let (was_a, old_a, mut a) = match cached_a {
            Some(entry) => (true, entry.raw, entry.task),
            None => {
                let (raw, parsed) = load_with_raw(&db, first)?;
                self.note_handoff(&parsed);
                (false, Arc::new(raw), parsed)
            }
        };
        let (was_b, old_b, mut b) = match cached_b {
            Some(entry) => (true, entry.raw, entry.task),
            None => {
                let (raw, parsed) = load_with_raw(&db, second)?;
                self.note_handoff(&parsed);
                (false, Arc::new(raw), parsed)
            }
        };
        let result = change(&mut a, &mut b)?;
        retire_stale(&mut a);
        retire_stale(&mut b);
        let new_a = serialize_compact(&a)?;
        let new_b = serialize_compact(&b)?;
        let changed_a = new_a != *old_a;
        let changed_b = new_b != *old_b;
        if changed_a || changed_b {
            let tx = db.transaction()?;
            if changed_a {
                save_raw(&tx, &a.id, &new_a)?;
            }
            if changed_b {
                save_raw(&tx, &b.id, &new_b)?;
            }
            tx.commit()?;
            if changed_a {
                self.note_handoff(&a);
            }
            if changed_b {
                self.note_handoff(&b);
            }
        }
        if changed_a || !was_a || changed_b || !was_b {
            let mut cache = self.cache.write().unwrap();
            if changed_a {
                let va = self.next_ver();
                cache.insert(first.to_owned(), va, Arc::new(new_a), a);
            } else if !was_a {
                let va = self.next_ver();
                cache.insert(first.to_owned(), va, old_a, a);
            }
            if changed_b {
                let vb = self.next_ver();
                cache.insert(second.to_owned(), vb, Arc::new(new_b), b);
            } else if !was_b {
                let vb = self.next_ver();
                cache.insert(second.to_owned(), vb, old_b, b);
            }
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
        let meta = fs::metadata(&path).context("Missing evidence file")?;
        let safe = meta.is_file() && is_racy_clean(&meta);
        let meta_key = safe.then(|| ImageMetaKey::from_meta(&path, &meta));
        if let Some(ref key) = meta_key
            && self
                .image_cache
                .lock()
                .unwrap()
                .entries
                .get(hash)
                .is_some_and(|cached| cached.meta.as_ref() == Some(key))
        {
            return Ok(path);
        }
        let bytes = fs::read(&path).context("Missing evidence file")?;
        let verified_fast = {
            let mut cache = self.image_cache.lock().unwrap();
            if let Some(cached) = cache.entries.get_mut(hash)
                && cached.bytes == bytes
            {
                if let Some(key) = meta_key.clone()
                    && fs::metadata(&path).is_ok_and(|post| {
                        is_racy_clean(&post) && ImageMetaKey::from_meta(&path, &post) == key
                    })
                {
                    cached.meta = Some(key);
                }
                true
            } else {
                false
            }
        };
        if !verified_fast {
            ensure!(
                hash == format!("{:x}", Sha256::digest(&bytes)),
                "Evidence content changed"
            );
            let verified_meta = meta_key.filter(|key| {
                fs::metadata(&path).is_ok_and(|post| {
                    is_racy_clean(&post) && ImageMetaKey::from_meta(&path, &post) == *key
                })
            });
            self.image_cache
                .lock()
                .unwrap()
                .insert(hash.to_owned(), verified_meta, bytes);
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
        let already_stored = match fs::metadata(&path) {
            Ok(meta) if meta.is_file() && meta.len() == bytes.len() as u64 => {
                let fast_hit = is_racy_clean(&meta)
                    && self
                        .image_cache
                        .lock()
                        .unwrap()
                        .entries
                        .get(&hash)
                        .is_some_and(|cached| {
                            cached.meta.as_ref() == Some(&ImageMetaKey::from_meta(&path, &meta))
                                && cached.bytes == bytes
                        });
                fast_hit || fs::read(&path).is_ok_and(|existing| existing == bytes)
            }
            _ => false,
        };
        if !already_stored {
            let tmp = self.root(t).join(id());
            fs::write(&tmp, bytes)?;
            fs::rename(tmp, &path)?;
        }
        let stored_meta = fs::metadata(&path)
            .ok()
            .filter(|m| m.is_file() && is_racy_clean(m))
            .map(|m| ImageMetaKey::from_meta(&path, &m));
        self.image_cache
            .lock()
            .unwrap()
            .insert(hash.clone(), stored_meta, bytes.to_vec());
        Ok((hash, path))
    }

    pub(crate) fn put_image_from_file_sized(
        &self,
        t: &Task,
        src: &Path,
    ) -> Result<(String, PathBuf, usize)> {
        let bytes = fs::read(src)?;
        ensure!(
            bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                && bytes.len() > 32
                && bytes.len() <= 8 * 1024 * 1024,
            "Expected a PNG capture up to 8 MiB"
        );
        let len = bytes.len();
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let path = self.root(t).join(format!("{hash}.png"));
        let existing_meta = match fs::metadata(&path) {
            Ok(meta) if meta.is_file() && meta.len() == len as u64 => {
                let meta_key = is_racy_clean(&meta).then(|| ImageMetaKey::from_meta(&path, &meta));
                let fast_hit = meta_key.as_ref().is_some_and(|key| {
                    self.image_cache
                        .lock()
                        .unwrap()
                        .entries
                        .get(&hash)
                        .is_some_and(|cached| {
                            cached.meta.as_ref() == Some(key) && cached.bytes == bytes
                        })
                });
                if fast_hit || fs::read(&path).is_ok_and(|existing| existing == bytes) {
                    Some(meta_key)
                } else {
                    None
                }
            }
            _ => None,
        };
        let stored_meta = if let Some(meta_key) = existing_meta {
            meta_key
        } else {
            match fs::rename(src, &path) {
                Ok(()) => {}
                Err(err)
                    if err.kind() == std::io::ErrorKind::CrossesDevices
                        || err.raw_os_error() == Some(libc::EXDEV) =>
                {
                    let tmp = self.root(t).join(id());
                    fs::write(&tmp, &bytes)?;
                    fs::rename(tmp, &path)?;
                }
                Err(err) => return Err(err.into()),
            }
            None
        };
        self.image_cache
            .lock()
            .unwrap()
            .insert(hash.clone(), stored_meta, bytes);
        Ok((hash, path, len))
    }

    pub fn put_image_from_file(&self, t: &Task, src: &Path) -> Result<(String, PathBuf)> {
        self.put_image_from_file_sized(t, src)
            .map(|(hash, path, _)| (hash, path))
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
        if !self.has_handoffs.load(Ordering::Acquire) {
            return Ok(false);
        }
        Ok(assigned(&self.db.lock().unwrap(), key)?
            .iter()
            .any(|a| a.mode == "persistent" && a.unfinished()))
    }

    // All binding changes acquire the database before the live connections,
    // just like claimed(). A listener cannot reconnect between checking the
    // old task and committing a different recipient.
    pub fn candidates(&self, task_id: &str) -> Result<Value> {
        let db = self.db.lock().unwrap();
        let task = self.load_cached(&db, task_id)?;
        let links = self.links.lock().unwrap();
        let mut choices = Vec::new();
        if can_transfer(&links, &task) {
            for (key, link) in links.iter().filter(|(_, l)| l.active()) {
                let to = self.load_cached(&db, key)?;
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
        let task = self.load_cached(&db, task_id)?;
        let to = self.load_cached(&db, listener)?;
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
        let mut task = self.load_cached(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        ensure!(
            can_transfer(&links, &task),
            "This task no longer needs a replacement"
        );
        for (key, link) in links.iter() {
            if link.active() && candidate_id(&task, link)? == candidate {
                let to = self.load_cached(&db, key)?;
                ensure!(eligible(&task, &to), "Agent no longer eligible");
                task.transfer(&to)?;
                task.listener_key = None;
                self.save_cached(&db, &task)?;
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
        let mut t = self.load_cached(&db, task_id)?;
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
        self.save_cached(&db, &t)?;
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
        let mut t = self.load_cached(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        self.connected(&mut links, task_id, input)?;
        t.listener_key = Some(id());
        self.save_cached(&db, &t)?;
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
        let mut t = self.load_cached(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        let link = self.connected(&mut links, task_id, input)?;
        let mut routed = if self.has_handoffs.load(Ordering::Acquire) {
            assigned(&db, task_id)?
        } else {
            Vec::new()
        };
        for work in std::iter::once(&mut t).chain(&mut routed) {
            if candidate::expire(work) {
                self.save_cached(&db, work)?;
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
        let t = self.load_cached(&db, task_id)?;
        let mut links = self.links.lock().unwrap();
        let link = self.connected(&mut links, task_id, input)?;
        let target = input["eventTaskId"].as_str().unwrap_or(task_id);
        let mut work = if target == task_id {
            t
        } else {
            self.load_cached(&db, target)?
        };
        ensure!(
            work.listener() == task_id,
            "Event belongs to a different listener"
        );
        let claim = link.claim_for(&work).context("Inactive host connection")?;
        let result = work.received(arg(input, "eventId")?, Some(&claim))?;
        self.save_cached(&db, &work)?;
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

    #[test]
    fn cache_skips_unchanged_writes_and_preserves_version_until_real_mutation() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path().to_owned();
        let store = Store::open(root.clone(), 0)?;
        let task = Task::new(
            &json!({"name":"Alpha"}),
            root.clone(),
            "base".into(),
            "idx".into(),
        )?;
        let other = Task::new(&json!({"name":"Beta"}), root, "base".into(), "idx".into())?;
        store.insert(&task)?;
        store.insert(&other)?;

        // Install a SQLite trigger that counts actual UPDATE executions on `tasks`.
        {
            let db = store.db.lock().unwrap();
            db.execute_batch(
                "CREATE TABLE update_log(id TEXT NOT NULL);
                 CREATE TRIGGER count_updates AFTER UPDATE ON tasks
                 BEGIN INSERT INTO update_log VALUES(new.id); END;",
            )?;
        }
        let update_count = || -> Result<i64> {
            let db = store.db.lock().unwrap();
            Ok(db.query_row("SELECT COUNT(*) FROM update_log", [], |r| r.get(0))?)
        };

        let (_, v0) = store.get_versioned(&task.id)?;
        let (_, v_other0) = store.get_versioned(&other.id)?;

        // No-op update, participant, and claimed skip SQLite write and preserve version.
        store.update(&task.id, |_| Ok(()))?;
        store.participant(&task.id, false, None, |_| Ok(()))?;
        store.claimed(&task.id, None, None, |_| Ok(()))?;
        assert_eq!(update_count()?, 0);
        assert_eq!(store.get_versioned(&task.id)?.1, v0);

        // update_pair with only `task` mutated writes ONLY `task` and leaves `other`'s version untouched.
        store.update_pair(&task.id, &other.id, |a, _b| {
            a.name = "Alpha2".into();
            Ok(())
        })?;
        assert_eq!(update_count()?, 1);
        let (t_after, v1) = store.get_versioned(&task.id)?;
        assert_eq!(t_after.name, "Alpha2");
        assert!(v1 > v0);
        assert_eq!(store.get_versioned(&other.id)?.1, v_other0);

        // Concurrent lock-free reads return the latest cached state without blocking on DB.
        let got_other = store.others(&task.id)?;
        assert_eq!(got_other.len(), 1);
        assert_eq!(got_other[0].id, other.id);
        assert!(!store.has_assigned_work(&task.id)?);
        Ok(())
    }

    #[test]
    fn get_versioned_persists_deadline_expiration_and_detects_image_tampering() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path().to_owned();
        let store = Store::open(root.clone(), 0)?;
        let mut task = Task::new(&json!({}), root.clone(), "base".into(), "idx".into())?;
        task.locked_id = Some(task.revisions[0].id.clone());
        task.implementation = Flow::start(
            ImplementationStatus::Queued,
            json!({"requestId":"r1","deadlineMs":1,"designDigest":candidate::design(&task)?}),
        );
        store.insert(&task)?;

        // Fast-path cache hit detects expired deadline and persists Blocked status to SQLite.
        let (expired, v1) = store.get_versioned(&task.id)?;
        assert_eq!(
            expired.implementation.status(),
            Some(ImplementationStatus::Blocked)
        );
        let (again, v2) = store.get_versioned(&task.id)?;
        assert_eq!(
            again.implementation.status(),
            Some(ImplementationStatus::Blocked)
        );
        assert_eq!(v1, v2);
        // Reopening from disk confirms expiration was persisted.
        let reopened = Store::open(root, 0)?;
        assert_eq!(
            reopened.get(&task.id)?.implementation.status(),
            Some(ImplementationStatus::Blocked)
        );

        // Image verification catches same-second on-disk tampering even after put_image.
        fs::create_dir_all(store.root(&task))?;
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend_from_slice(&[7u8; 64]);
        let (hash, path) = store.put_image_path(&task, &png)?;
        let obs = Observation {
            id: id(),
            kind: "render".into(),
            revision_id: task.revisions[0].id.clone(),
            attempt: id(),
            hash: Some(hash.clone()),
            ..Default::default()
        };
        assert_eq!(store.image(&task, &obs)?, path);
        // Tamper in-place with same length!
        let mut tampered = png.clone();
        tampered[20] ^= 0xff;
        fs::write(&path, &tampered)?;
        let err = store.image(&task, &obs).unwrap_err();
        assert!(
            err.to_string().contains("Evidence content changed"),
            "{err}"
        );
        Ok(())
    }

    #[test]
    fn put_image_from_file_moves_without_copy_dedups_and_caches() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = home.path().to_owned();
        let store = Store::open(root.clone(), 0)?;
        let task = Task::new(&json!({}), root.clone(), "base".into(), "idx".into())?;
        store.insert(&task)?;
        fs::create_dir_all(store.root(&task))?;

        let tmp = tempfile::tempdir_in(&store.home)?;
        let bad = tmp.path().join("bad.png");
        fs::write(
            &bad,
            b"not-a-png-at-all-but-over-32-bytes-long-for-validation",
        )?;
        assert!(store.put_image_from_file(&task, &bad).is_err());
        assert!(bad.exists());

        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend_from_slice(&[42u8; 96]);
        let src1 = tmp.path().join("0.png");
        fs::write(&src1, &png)?;
        let orig_ino = fs::metadata(&src1)?.ino();
        let (hash, path) = store.put_image_from_file(&task, &src1)?;
        assert!(!src1.exists(), "same-filesystem capture should be moved");
        assert_eq!(fs::metadata(&path)?.ino(), orig_ino);
        assert_eq!(fs::read(&path)?, png);

        // Second identical capture deduplicates cleanly without clobbering inode.
        let src2 = tmp.path().join("1.png");
        fs::write(&src2, &png)?;
        let (hash2, path2, len2) = store.put_image_from_file_sized(&task, &src2)?;
        assert_eq!(hash2, hash);
        assert_eq!(path2, path);
        assert_eq!(len2, png.len());
        assert_eq!(fs::metadata(&path)?.ino(), orig_ino);

        let obs = Observation {
            id: id(),
            kind: "render".into(),
            revision_id: task.revisions[0].id.clone(),
            attempt: id(),
            hash: Some(hash),
            ..Default::default()
        };
        assert_eq!(store.image(&task, &obs)?, path);
        // Same-second tampering is still detected.
        let mut tampered = png;
        tampered[24] ^= 0xff;
        fs::write(&path, &tampered)?;
        let err = store.image(&task, &obs).unwrap_err();
        assert!(
            err.to_string().contains("Evidence content changed"),
            "{err}"
        );
        Ok(())
    }
}
