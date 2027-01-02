//! Persistent Playwright Chromium render daemon managed by the local service.
//! Keeps one Chromium process warm across captures while isolating every
//! capture in its own fresh BrowserContext.
use crate::limits;
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fmt, fs,
    io::{BufRead, BufReader, Write},
    os::unix::{fs::DirBuilderExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError, Sender},
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Debug)]
struct DaemonClosed;

impl fmt::Display for DaemonClosed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Render daemon closed")
    }
}
impl std::error::Error for DaemonClosed {}

#[derive(Debug)]
pub struct RenderCanceled;

impl fmt::Display for RenderCanceled {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Render canceled")
    }
}
impl std::error::Error for RenderCanceled {}

struct RenderDaemon {
    pid: u32,
    stdin: Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<String, Sender<Result<Value>>>>,
    closed: AtomicBool,
}

impl RenderDaemon {
    fn write_bytes(&self, bytes: &[u8]) -> Result<()> {
        let mut guard = self.stdin.lock().unwrap();
        let Some(stdin) = guard.as_mut() else {
            return Err(anyhow::Error::new(DaemonClosed));
        };
        if stdin.write_all(bytes).is_err() || stdin.flush().is_err() {
            *guard = None;
            return Err(anyhow::Error::new(DaemonClosed));
        }
        Ok(())
    }

    fn write_json(&self, payload: &Value) -> Result<()> {
        let mut buf = serde_json::to_vec(payload)?;
        buf.push(b'\n');
        self.write_bytes(&buf)
    }

    fn cancel_target(&self, target_id: &str) {
        let msg = format!("{{\"op\":\"cancel\",\"targetId\":\"{target_id}\"}}\n");
        let _ = self.write_bytes(msg.as_bytes());
    }

    fn send_ping(&self) {
        let msg = format!("{{\"id\":\"{}\",\"op\":\"ping\"}}\n", crate::model::id());
        let _ = self.write_bytes(msg.as_bytes());
    }

    fn kill(&self) {
        self.closed.store(true, Ordering::SeqCst);
        *self.stdin.lock().unwrap() = None;
        unsafe {
            libc::killpg(self.pid as i32, libc::SIGKILL);
        }
        let mut pending = self.pending.lock().unwrap();
        for (_, tx) in pending.drain() {
            let _ = tx.send(Err(anyhow::Error::new(DaemonClosed)));
        }
    }
}

const WARMUP_PING_COOLDOWN: Duration = Duration::from_millis(250);

#[derive(Default)]
pub struct RenderPool {
    daemon: Arc<Mutex<Option<Arc<RenderDaemon>>>>,
    active: Mutex<HashMap<String, (String, Arc<RenderDaemon>)>>,
    cache_dir: OnceLock<PathBuf>,
    last_ping: Mutex<Option<Instant>>,
    shutting_down: AtomicBool,
}

impl RenderPool {
    pub fn set_home(&self, home: &Path) {
        let _ = self
            .cache_dir
            .get_or_init(|| home.join("cache").join("node-compile-cache"));
    }

    fn spawn(&self) -> Result<Arc<RenderDaemon>> {
        let mut guard = self.daemon.lock().unwrap();
        if self.shutting_down.load(Ordering::SeqCst) {
            bail!("Service is shutting down");
        }
        if let Some(existing) = guard.as_ref()
            && !existing.closed.load(Ordering::SeqCst)
        {
            return Ok(existing.clone());
        }
        let mut cmd = Command::new("node");
        cmd.env_clear();
        for key in ["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        if let Some(compile_cache_dir) = self.cache_dir.get() {
            let _ = fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(compile_cache_dir);
            let compile_cache_dir = std::path::absolute(compile_cache_dir)
                .unwrap_or_else(|_| compile_cache_dir.clone());
            cmd.env("NODE_COMPILE_CACHE", &compile_cache_dir);
        }
        cmd.arg("--experimental-strip-types")
            .arg(crate::runtime::worker("scripts/render.ts"))
            .arg("--daemon")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0);
        let mut child: Child = cmd.spawn().context("Starting Playwright render daemon")?;
        let pid = child.id();
        let stdin = child.stdin.take().context("Missing render daemon stdin")?;
        let stdout = child
            .stdout
            .take()
            .context("Missing render daemon stdout")?;
        let daemon = Arc::new(RenderDaemon {
            pid,
            stdin: Mutex::new(Some(stdin)),
            pending: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
        });
        *guard = Some(daemon.clone());
        drop(guard);

        let slot = self.daemon.clone();
        let reader_daemon = daemon.clone();
        thread::Builder::new()
            .name("render-daemon".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let Ok(mut msg) = serde_json::from_str::<Value>(line.trim()) else {
                                continue;
                            };
                            let Some(id) = msg["id"].as_str() else {
                                continue;
                            };
                            let tx = reader_daemon.pending.lock().unwrap().remove(id);
                            if let Some(tx) = tx {
                                let res = if msg["ok"] == true {
                                    Ok(msg["result"].take())
                                } else {
                                    Err(anyhow::anyhow!(
                                        "{}",
                                        msg["error"].as_str().unwrap_or("Render failed")
                                    ))
                                };
                                let _ = tx.send(res);
                            }
                        }
                    }
                }
                reader_daemon.closed.store(true, Ordering::SeqCst);
                *reader_daemon.stdin.lock().unwrap() = None;
                let mut pending = reader_daemon.pending.lock().unwrap();
                for (_, tx) in pending.drain() {
                    let _ = tx.send(Err(anyhow::Error::new(DaemonClosed)));
                }
                drop(pending);
                let _ = child.wait();
                let mut guard = slot.lock().unwrap();
                if guard
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &reader_daemon))
                {
                    *guard = None;
                }
            })
            .ok();

        Ok(daemon)
    }

    /// Start the Chromium daemon lazily in the background so it is already warm
    /// by the time an adapter build finishes.
    pub fn warmup(&self) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let existing = {
            let guard = self.daemon.lock().unwrap();
            guard
                .as_ref()
                .filter(|d| !d.closed.load(Ordering::SeqCst))
                .cloned()
        };
        let (daemon, fresh) = match existing {
            Some(d) => (d, false),
            None => match self.spawn() {
                Ok(d) => (d, true),
                Err(_) => return,
            },
        };
        let should_ping = {
            let mut last = self.last_ping.lock().unwrap();
            if fresh || last.is_none_or(|t| t.elapsed() >= WARMUP_PING_COOLDOWN) {
                *last = Some(Instant::now());
                true
            } else {
                false
            }
        };
        if should_ping {
            // Send an async fire-and-forget ping immediately so Chromium launches
            // and pre-fills its spare context pool right away.
            daemon.send_ping();
        }
    }

    pub fn cancel(&self, attempt_key: &str) {
        let entry = self.active.lock().unwrap().remove(attempt_key);
        if let Some((req_id, daemon)) = entry {
            daemon.cancel_target(&req_id);
            if let Some(tx) = daemon.pending.lock().unwrap().remove(&req_id) {
                let _ = tx.send(Err(anyhow::Error::new(RenderCanceled)));
            }
        }
    }

    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.active.lock().unwrap().clear();
        if let Some(daemon) = self.daemon.lock().unwrap().take() {
            daemon.kill();
        }
    }

    fn call(
        &self,
        mut payload: Value,
        timeout: Duration,
        cancel_key: Option<&str>,
    ) -> Result<Value> {
        for attempt in 0..2 {
            let daemon = self.spawn()?;
            let req_id = crate::model::id();
            payload["id"] = json!(req_id);
            let (tx, rx) = mpsc::channel();
            daemon.pending.lock().unwrap().insert(req_id.clone(), tx);
            if let Some(key) = cancel_key {
                self.active
                    .lock()
                    .unwrap()
                    .insert(key.to_owned(), (req_id.clone(), daemon.clone()));
            }
            let write_res = daemon.write_json(&payload);
            let outcome = match write_res {
                Ok(()) => match rx.recv_timeout(timeout) {
                    Ok(res) => res,
                    Err(RecvTimeoutError::Timeout) => {
                        daemon.pending.lock().unwrap().remove(&req_id);
                        daemon.cancel_target(&req_id);
                        Err(anyhow::anyhow!("Capture timed out"))
                    }
                    Err(RecvTimeoutError::Disconnected) => Err(anyhow::Error::new(DaemonClosed)),
                },
                Err(e) => {
                    daemon.pending.lock().unwrap().remove(&req_id);
                    Err(e)
                }
            };
            if let Some(key) = cancel_key {
                self.active.lock().unwrap().remove(key);
            }
            match outcome {
                Ok(v) => return Ok(v),
                Err(e)
                    if e.is::<DaemonClosed>()
                        && attempt == 0
                        && !self.shutting_down.load(Ordering::SeqCst) =>
                {
                    // Transparently recover from an idle timeout or crash race once.
                    let mut guard = self.daemon.lock().unwrap();
                    if guard.as_ref().is_some_and(|d| Arc::ptr_eq(d, &daemon)) {
                        *guard = None;
                    }
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        bail!("Render daemon unavailable")
    }

    pub fn batch(
        &self,
        folder: &Path,
        jobs: &Value,
        cancel_key: Option<&str>,
        task_id: &str,
        revision_id: &str,
    ) -> Result<Vec<Value>> {
        let started = Instant::now();
        let payload = json!({
            "op": "batch",
            "folder": folder.to_str().context("Capture path must use UTF-8")?,
            "jobs": jobs,
        });
        let result = self.call(payload, limits::capture(), cancel_key);
        record_capture_log(started, task_id, revision_id, result.is_ok());
        let val = result?;
        match val {
            Value::Array(rows) => Ok(rows),
            _ => bail!("Expected array from batch capture"),
        }
    }

    pub fn single(
        &self,
        url: &str,
        destination: &Path,
        settings: &Value,
        task_id: &str,
        revision_id: &str,
    ) -> Result<String> {
        let started = Instant::now();
        let payload = json!({
            "op": "render",
            "url": url,
            "destination": destination.to_str().context("Capture path must use UTF-8")?,
            "settings": settings,
            "inspect": false,
        });
        let result = self.call(payload, limits::capture(), None);
        record_capture_log(started, task_id, revision_id, result.is_ok());
        let val = result?;
        Ok(val["url"].as_str().unwrap_or(url).to_owned())
    }

    pub fn portable(&self, request: &Value) -> Result<Value> {
        let started = Instant::now();
        let payload = json!({
            "op": "portable",
            "request": request,
        });
        let result = self.call(payload, limits::capture(), None);
        crate::logs::record(
            "shell.exit",
            json!({
                "source": "core",
                "command": "node",
                "action": "portable",
                "execution": "native",
                "durationMs": crate::logs::millis(started),
                "outcome": if result.is_ok() { "ok" } else { "error" },
                "exitCode": if result.is_ok() { 0 } else { 1 },
            }),
        );
        result
    }
}

fn record_capture_log(started: Instant, task_id: &str, revision_id: &str, ok: bool) {
    crate::logs::record(
        "shell.exit",
        json!({
            "source": "core",
            "command": "node",
            "action": "capture",
            "execution": "native",
            "taskId": task_id,
            "revisionId": revision_id,
            "durationMs": crate::logs::millis(started),
            "outcome": if ok { "ok" } else { "error" },
            "exitCode": if ok { 0 } else { 1 },
        }),
    );
}
