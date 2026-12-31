//! Diagnostics are independent of the task store. The service queues bounded
//! records. CLI processes and Node's pipe reader share the same rotating files.
mod activity;
pub(crate) mod process;
mod query;

pub use activity::{activity, api, cli, flush_timings, reason};
pub use query::{cli_query, query};

use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    env,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{
        OnceLock,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, SyncSender},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const SEGMENTS: usize = 4;
const MAX_LINE: usize = 4096;
const MAX_BYTES: u64 = 256 << 20;
const DEFAULT_BYTES: u64 = 16 << 20;
const BATCH: usize = 64;
// Interactive commands log inline. The background writer can wait through
// a burst of rotations without adding lock latency to the requests it records.
const DIRECT_LOCK_WAIT: Duration = Duration::from_millis(25);
const QUEUED_LOCK_WAIT: Duration = Duration::from_millis(500);
const API_STAGES: [(&str, &str); 3] = [
    ("queueMs", "queueUs"),
    ("handlerMs", "handlerUs"),
    ("encodeMs", "encodeUs"),
];
const RETENTION: Duration = Duration::from_secs(14 * 86400);

fn budget() -> u64 {
    match env::var("DESIGN_LOG_BYTES")
        .ok()
        .and_then(|v| v.parse().ok())
    {
        Some(0) => 0,
        Some(n) => n.clamp(64 << 10, MAX_BYTES),
        None => DEFAULT_BYTES,
    }
}

pub fn millis(start: Instant) -> f64 {
    start.elapsed().as_micros() as f64 / 1000.
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

pub fn valid_id(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit())
}

fn task_id(s: &str) -> bool {
    valid_id(s)
        || s.strip_prefix("w-")
            .and_then(|s| s.split_once('-'))
            .is_some_and(|(device, share)| valid_id(device) && valid_id(share))
}

thread_local! {
    static REQUEST: RefCell<Option<String>> = const { RefCell::new(None) };
}

pub fn request_id() -> Option<String> {
    REQUEST.with_borrow(Clone::clone)
}

pub fn scoped<T>(id: Option<String>, f: impl FnOnce() -> T) -> T {
    struct Reset(Option<String>);
    impl Drop for Reset {
        fn drop(&mut self) {
            REQUEST.replace(self.0.take());
        }
    }
    let _reset = Reset(REQUEST.replace(id));
    f()
}

fn directory(path: &Path) -> Result<()> {
    for dir in [path.parent().unwrap(), path] {
        let stat = fs::symlink_metadata(dir)?;
        ensure!(
            stat.is_dir() && stat.uid() == unsafe { libc::geteuid() } && stat.mode() & 0o077 == 0,
            "Expected private diagnostics directories"
        );
    }
    Ok(())
}

fn file(path: &Path, write: bool) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .append(write)
        .create(write)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let stat = file.metadata()?;
    ensure!(
        stat.is_file()
            && stat.nlink() == 1
            && stat.mode() & 0o077 == 0
            && stat.uid() == unsafe { libc::geteuid() },
        "Expected a private log file"
    );
    Ok(file)
}

fn segment(dir: &Path, slot: usize) -> PathBuf {
    dir.join(format!("events.{slot}.jsonl"))
}

// Open the active file under the lock each time. A different process may
// have rotated it between batches. Readers hold file handles, never the lock
// while scanning records.
struct Writer {
    dir: PathBuf,
    size: u64,
    cleaned: Option<Instant>,
}

impl Writer {
    fn new(home: &Path, bytes: u64) -> Self {
        Self {
            dir: home.join("logs"),
            size: bytes / SEGMENTS as u64,
            cleaned: None,
        }
    }

    fn append(&mut self, lines: &[Vec<u8>], lock_wait: Duration) -> Result<()> {
        if self.size == 0 || lines.is_empty() {
            return Ok(());
        }
        if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&self.dir)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e.into());
        }
        directory(&self.dir)?;
        let lock = file(&self.dir.join("writer.lock"), true)?;
        // A stalled logger must not hang a command or service shutdown.
        let start = Instant::now();
        while let Err(e) = fs2::FileExt::try_lock_exclusive(&lock) {
            if e.kind() != io::ErrorKind::WouldBlock || start.elapsed() >= lock_wait {
                return Err(e.into());
            }
            thread::sleep(Duration::from_millis(1));
        }
        let mut roll = false;
        let run_cleanup = lock_wait != DIRECT_LOCK_WAIT
            && self
                .cleaned
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(3600));
        if run_cleanup {
            for slot in 0..SEGMENTS {
                let path = segment(&self.dir, slot);
                if let Ok(stat) = fs::symlink_metadata(&path)
                    && stat.is_file()
                {
                    let modified = stat.modified()?;
                    // Birth time stays fixed while a low-volume active log
                    // receives new events. Some filesystems lack birth time.
                    let age = stat
                        .created()
                        .unwrap_or(modified)
                        .min(modified)
                        .elapsed()
                        .unwrap_or_default();
                    if stat.len() > self.size || age >= RETENTION {
                        fs::remove_file(path)?;
                    } else if slot == 0 && age >= RETENTION / SEGMENTS as u32 {
                        roll = true;
                    }
                }
            }
            self.cleaned = Some(Instant::now());
        }
        let active = segment(&self.dir, 0);
        let mut output = file(&active, true)?;
        let mut size = output.metadata()?.len();
        let mut buffer = Vec::new();
        for line in lines {
            if roll || size + line.len() as u64 > self.size {
                roll = false;
                output.write_all(&buffer)?;
                buffer.clear();
                for slot in (1..SEGMENTS).rev() {
                    if let Err(e) =
                        fs::rename(segment(&self.dir, slot - 1), segment(&self.dir, slot))
                        && e.kind() != io::ErrorKind::NotFound
                    {
                        return Err(e.into());
                    }
                }
                output = file(&active, true)?;
                size = 0;
            }
            size += line.len() as u64;
            buffer.extend_from_slice(line);
        }
        output.write_all(&buffer)?;
        Ok(())
    }
}

enum Message {
    Line(Vec<u8>),
    Flush(mpsc::Sender<()>),
}

enum Sink {
    Queued(SyncSender<Message>),
    Direct(PathBuf),
}

static SINK: OnceLock<Sink> = OnceLock::new();
static DROPPED: AtomicU64 = AtomicU64::new(0);

pub fn start(home: &Path, buffered: bool) {
    let bytes = budget();
    if bytes == 0 {
        return;
    }
    if !buffered {
        let _ = SINK.set(Sink::Direct(home.to_owned()));
        return;
    }
    let mut writer = Writer::new(home, bytes);
    let (tx, rx) = mpsc::sync_channel(1024);
    let spawned = thread::Builder::new()
        .name("diagnostics".into())
        .spawn(move || {
            let mut batch = Vec::with_capacity(BATCH);
            while let Ok(first) = rx.recv() {
                let mut ack = None;
                for message in std::iter::once(first).chain(rx.try_iter()).take(BATCH) {
                    match message {
                        Message::Line(bytes) => batch.push(bytes),
                        Message::Flush(reply) => {
                            ack = Some(reply);
                            break;
                        }
                    }
                }
                if writer.append(&batch, QUEUED_LOCK_WAIT).is_err() {
                    DROPPED.fetch_add(batch.len() as u64, Ordering::Relaxed);
                }
                batch.clear();
                if let Some(reply) = ack {
                    let _ = reply.send(());
                }
            }
        });
    if spawned.is_ok() {
        let _ = SINK.set(Sink::Queued(tx));
    }
}

pub fn flush() {
    if let Some(Sink::Queued(tx)) = SINK.get() {
        let (reply, rx) = mpsc::channel();
        if tx.send(Message::Flush(reply)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_secs(1));
        }
    }
}

pub fn enabled() -> bool {
    SINK.get().is_some()
}

pub fn record(event: &str, fields: Value) {
    record_at(event, fields, now());
}

fn record_at(event: &str, mut fields: Value, time: u64) {
    if SINK.get().is_none() {
        return;
    }
    fields["event"] = json!(event);
    fields["timeUs"] = json!(time);
    fields["pid"] = json!(std::process::id());
    if let Some(id) = request_id() {
        fields["requestId"] = json!(id);
    }
    submit(fields);
}

// Producers project their inputs to safe enums, identifiers and measurements.
// Enforce a flat schema again at the boundary, including the Node pipe. Never
// allow a payload, serialized exception, raw arguments or nested object.
fn encode(mut row: Value) -> Option<Vec<u8>> {
    let fields = row.as_object_mut()?;
    let symbol = |v: &Value| {
        v.as_str().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= 80
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-/".contains(&c))
        })
    };
    fields.retain(|key, value| match key.as_str() {
        "taskId" => value.as_str().is_some_and(task_id),
        "eventId" | "revisionId" | "requestId" | "deviceId" | "observationId" => {
            value.as_str().is_some_and(valid_id)
        }
        "patchId" => value
            .as_str()
            .is_some_and(|id| id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit())),
        "event" | "source" | "op" | "outcome" | "reason" | "command" | "action" | "phase"
        | "role" | "host" | "execution" | "kind" | "view" | "theme" | "decision" | "provider"
        | "model" | "version" | "state" | "mode" => symbol(value),
        "flags" | "args" => value
            .as_array()
            .is_some_and(|a| a.len() <= 32 && a.iter().all(symbol)),
        "samplesUs" | "sampleTimesUs" | "queueUs" | "handlerUs" | "encodeUs" => {
            value.as_array().is_some_and(|samples| {
                !samples.is_empty() && samples.len() <= BATCH && samples.iter().all(Value::is_u64)
            })
        }
        "revisionIds" => value
            .as_array()
            .is_some_and(|a| a.len() <= 26 && a.iter().all(|id| id.as_str().is_some_and(valid_id))),
        "durationMs" => value.as_f64().is_some_and(|n| n >= 0.),
        _ => value.is_number() || value.is_boolean(),
    });
    if !row["timeUs"].is_u64() || !row["event"].is_string() || !row["source"].is_string() {
        return None;
    }
    let mut bytes = serde_json::to_vec(&row).ok()?;
    bytes.push(b'\n');
    (bytes.len() <= MAX_LINE).then_some(bytes)
}

fn submit(mut fields: Value) {
    let Some(sink) = SINK.get() else { return };
    let lost = DROPPED.swap(0, Ordering::Relaxed);
    if lost > 0 {
        fields["dropped"] = json!(lost.saturating_add(fields["dropped"].as_u64().unwrap_or(0)))
    }
    let Some(line) = encode(fields) else { return };
    let failed = match sink {
        Sink::Queued(tx) => tx.try_send(Message::Line(line)).is_err(),
        Sink::Direct(home) => Writer::new(home, budget())
            .append(&[line], DIRECT_LOCK_WAIT)
            .is_err(),
    };
    if failed {
        DROPPED.fetch_add(lost + 1, Ordering::Relaxed);
    }
}

pub fn pipe(home: &Path) -> Result<()> {
    start(home, true);
    let mut input = io::stdin().lock();
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        let n = input
            .by_ref()
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut bytes)?;
        if n == 0 || n > MAX_LINE {
            break;
        }
        if let Ok(row @ Value::Object(_)) = serde_json::from_slice(&bytes) {
            submit(row);
        }
    }
    flush();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs::FileTimes, os::unix::fs::PermissionsExt};

    #[test]
    fn queued_writer_can_outwait_an_interactive_lock_timeout() -> Result<()> {
        let home = tempfile::tempdir()?;
        fs::set_permissions(home.path(), fs::Permissions::from_mode(0o700))?;
        let mut writer = Writer::new(home.path(), DEFAULT_BYTES);
        let batch = [b"{}\n".to_vec()];
        writer.append(&batch, DIRECT_LOCK_WAIT)?;
        let lock = file(&writer.dir.join("writer.lock"), true)?;
        fs2::FileExt::lock_exclusive(&lock)?;
        let err = writer.append(&batch, DIRECT_LOCK_WAIT).unwrap_err();
        assert_eq!(
            err.downcast_ref::<io::Error>().unwrap().kind(),
            io::ErrorKind::WouldBlock
        );
        thread::scope(|scope| {
            scope.spawn(move || {
                thread::sleep(DIRECT_LOCK_WAIT * 2);
                drop(lock);
            });
            writer.append(&batch, QUEUED_LOCK_WAIT)
        })?;
        assert_eq!(fs::read(segment(&writer.dir, 0))?, b"{}\n{}\n");
        Ok(())
    }

    #[test]
    fn bounded_rotation_survives_concurrent_writers_and_partial_lines() -> Result<()> {
        let home = tempfile::tempdir()?;
        fs::set_permissions(home.path(), fs::Permissions::from_mode(0o700))?;
        let root = home.path();
        let dir = root.join("logs");
        let budget = 64 << 10;
        thread::scope(|scope| {
            for pid in 1..=4 {
                scope.spawn(move || {
                    let mut writer = Writer::new(root,budget);
                    for i in 0..15 {
                        let batch = (0..20).map(|k|encode(json!({"event":"test.run","source":"core",
                            "pid":pid,"timeUs":now(),"durationMs":i*20+k,"outcome":"ok","secret":"canary"})).unwrap()).collect::<Vec<_>>();
                        writer.append(&batch, QUEUED_LOCK_WAIT).unwrap();
                    }
                });
            }
        });
        let mut count = 0;
        for slot in 0..SEGMENTS {
            let path = segment(&dir, slot);
            let bytes = fs::read(&path)?;
            assert!(!bytes.is_empty() && bytes.len() as u64 <= budget / SEGMENTS as u64);
            for line in bytes.lines() {
                let row: Value = serde_json::from_str(&line?)?;
                assert_eq!(row["source"], "core");
                assert!(row.get("secret").is_none());
                count += 1;
            }
        }
        assert!(count < 4 * 15 * 20);
        file(&segment(&dir, 0), true)?.write_all(b"{broken\n")?;
        let summary = query(root, &json!({"summary":true}))?;
        assert_eq!(summary["matched"], count);
        assert_eq!(summary["summary"][0]["maxMs"], 299.);
        assert!(summary["bytes"].as_u64().unwrap() <= budget);
        assert!(query(root, &json!({"limit":501})).is_err());
        let stale = segment(&dir, 3);
        file(&stale, true)?.set_times(FileTimes::new().set_modified(UNIX_EPOCH))?;
        let mut writer = Writer::new(root, budget);
        writer.append(&[b"{}\n".to_vec()], QUEUED_LOCK_WAIT)?;
        assert!(!stale.exists());
        Ok(())
    }

    #[test]
    fn compact_timings_keep_individual_times_stages_and_slow_filters() -> Result<()> {
        let home = tempfile::tempdir()?;
        fs::set_permissions(home.path(), fs::Permissions::from_mode(0o700))?;
        let root = home.path();
        let mut writer = Writer::new(root, DEFAULT_BYTES);
        let end = now();
        let batch = encode(json!({
            "event":"api.timings","source":"core","op":"task.get","timeUs":end,
            "sampleTimesUs":[end-3000,end-2000,end-1000],"samplesUs":[9500,2000,3100],
            "queueUs":[400,250,100],"handlerUs":[9000,1550,2800],"encodeUs":[85,185,170]
        }))
        .unwrap();
        writer.append(&[batch], QUEUED_LOCK_WAIT)?;
        let result = query(root, &json!({"summary":true,"sinceUs":end-2000}))?;
        let group = &result["summary"][0];
        assert_eq!(group["event"], "api.request");
        assert_eq!(group["count"], 2);
        assert_eq!(group["maxMs"], 3.1);
        assert_eq!(group["stages"]["queueMs"]["p95Ms"], 0.25);
        assert_eq!(group["stages"]["handlerMs"]["maxMs"], 2.8);
        let slow = query(root, &json!({"minDurationMs":3.0,"limit":1}))?;
        assert_eq!(slow["events"][0]["timeUs"], end - 1000);
        assert_eq!(slow["events"][0]["encodeMs"], 0.17);
        assert_eq!(slow["more"], true);
        Ok(())
    }

    #[test]
    fn summaries_include_all_matches_before_limiting_and_exclude_old_records() -> Result<()> {
        let home = tempfile::tempdir()?;
        fs::set_permissions(home.path(), fs::Permissions::from_mode(0o700))?;
        let root = home.path();
        let mut writer = Writer::new(root, DEFAULT_BYTES);
        let rows = (0..=100)
            .map(|i| {
                encode(json!({"event":"api.request","source":"core",
            "durationMs":i as f64 + 0.125, "timeUs":if i==0 {1}else{now()},
            "outcome":if i%10==0 {"error"} else {"ok"}}))
                .unwrap()
            })
            .collect::<Vec<_>>();
        writer.append(&rows, QUEUED_LOCK_WAIT)?;
        let summary = query(root, &json!({"summary":true,"limit":1}))?;
        let group = &summary["summary"][0];
        assert_eq!(group["count"], 100);
        assert_eq!(group["errors"], 10);
        assert_eq!(group["p50Ms"], 50.125);
        assert_eq!(group["p95Ms"], 95.125);
        assert_eq!(group["maxMs"], 100.125);
        let slow = query(root, &json!({"minDurationMs":91,"errors":true}))?;
        assert_eq!(slow["events"].as_array().unwrap().len(), 1);
        Ok(())
    }
}
