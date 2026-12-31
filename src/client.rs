//! The connection from the command line to the local service.
use crate::{limits, logs, model, network, runtime::SERVICE_PROTOCOL};
use anyhow::{Result, anyhow, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream},
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

const MAX_RESPONSE_HEADERS: usize = 64 * 1024;
const MAX_RESPONSE_BODY: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    port: u16,
    token: String,
    #[serde(default)]
    release_version: Option<String>,
    #[serde(default)]
    protocol: Option<u64>,
    #[serde(skip)]
    home: Option<PathBuf>,
    #[serde(skip)]
    probed: bool,
    #[serde(skip)]
    live: Mutex<Option<(u16, String)>>,
}

struct LoopbackResponse {
    status: u16,
    release: Option<String>,
    protocol: Option<String>,
    body: Vec<u8>,
}

enum LoopbackError {
    Connect(io::Error),
    Timeout,
    Other(anyhow::Error),
}

fn map_io_error(error: io::Error) -> LoopbackError {
    match error.kind() {
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => LoopbackError::Timeout,
        _ => LoopbackError::Other(error.into()),
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn read_chunk(
    stream: &mut TcpStream,
    buf: &mut Vec<u8>,
    scratch: &mut [u8],
    deadline: Instant,
    last_timeout_set: &mut Instant,
    max_len: usize,
) -> std::result::Result<usize, LoopbackError> {
    loop {
        let now = Instant::now();
        let Some(remaining) = deadline.checked_duration_since(now) else {
            return Err(LoopbackError::Timeout);
        };
        if remaining.is_zero() {
            return Err(LoopbackError::Timeout);
        }
        if now.duration_since(*last_timeout_set) >= Duration::from_millis(100) {
            let _ = stream.set_read_timeout(Some(remaining));
            *last_timeout_set = now;
        }
        match stream.read(scratch) {
            Ok(0) => return Ok(0),
            Ok(n) => {
                if buf.len() + n > max_len {
                    return Err(LoopbackError::Other(anyhow!(
                        "Service response exceeded size limit"
                    )));
                }
                buf.extend_from_slice(&scratch[..n]);
                return Ok(n);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(map_io_error(e)),
        }
    }
}

fn decode_chunked(
    stream: &mut TcpStream,
    mut buf: Vec<u8>,
    scratch: &mut [u8],
    deadline: Instant,
    last_timeout_set: &mut Instant,
) -> std::result::Result<Vec<u8>, LoopbackError> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        while find_bytes(&buf[pos..], b"\r\n").is_none() {
            if read_chunk(
                stream,
                &mut buf,
                scratch,
                deadline,
                last_timeout_set,
                MAX_RESPONSE_BODY + 64 * 1024,
            )? == 0
            {
                return Err(LoopbackError::Other(anyhow!(
                    "Truncated chunked response from service"
                )));
            }
        }
        let line_rel = find_bytes(&buf[pos..], b"\r\n").unwrap();
        let line = std::str::from_utf8(&buf[pos..pos + line_rel])
            .map_err(|e| LoopbackError::Other(e.into()))?;
        let size_hex = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| LoopbackError::Other(anyhow!("Invalid chunk size in service response")))?;
        pos += line_rel + 2;
        if size == 0 {
            return Ok(out);
        }
        if out.len() + size > MAX_RESPONSE_BODY {
            return Err(LoopbackError::Other(anyhow!(
                "Service response exceeded size limit"
            )));
        }
        while buf.len() - pos < size + 2 {
            if read_chunk(
                stream,
                &mut buf,
                scratch,
                deadline,
                last_timeout_set,
                MAX_RESPONSE_BODY + 64 * 1024,
            )? == 0
            {
                return Err(LoopbackError::Other(anyhow!(
                    "Truncated chunk body from service"
                )));
            }
        }
        out.extend_from_slice(&buf[pos..pos + size]);
        pos += size + 2;
        if pos > 65536 {
            buf.drain(..pos);
            pos = 0;
        }
    }
}

fn send_loopback(
    port: u16,
    token: &str,
    op: &str,
    body: &[u8],
    limit: Duration,
) -> std::result::Result<LoopbackResponse, LoopbackError> {
    let started = Instant::now();
    let deadline = started + limit;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, limit.min(Duration::from_secs(2))).map_err(
        |e| match e.kind() {
            io::ErrorKind::ConnectionRefused | io::ErrorKind::ConnectionAborted => {
                LoopbackError::Connect(e)
            }
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => LoopbackError::Timeout,
            _ => LoopbackError::Other(e.into()),
        },
    )?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_write_timeout(Some(limit));
    let _ = stream.set_read_timeout(Some(limit));
    let mut last_timeout_set = Instant::now();

    let request_id = logs::request_id().unwrap_or_else(model::id);
    let mut req = Vec::with_capacity(256 + body.len());
    let _ = write!(
        &mut req,
        "POST /api/{op} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nx-design-request-id: {request_id}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    req.extend_from_slice(body);
    stream.write_all(&req).map_err(|e| match e.kind() {
        io::ErrorKind::ConnectionRefused | io::ErrorKind::ConnectionAborted => {
            LoopbackError::Connect(e)
        }
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => LoopbackError::Timeout,
        _ => LoopbackError::Other(e.into()),
    })?;

    let mut scratch = [0u8; 16 * 1024];
    let mut raw = Vec::with_capacity(16 * 1024);
    let mut scan_from = 0usize;
    let header_end = loop {
        if let Some(rel) = find_bytes(&raw[scan_from..], b"\r\n\r\n") {
            break scan_from + rel;
        }
        if raw.len() > MAX_RESPONSE_HEADERS {
            return Err(LoopbackError::Other(anyhow!(
                "Service response headers exceeded limit"
            )));
        }
        scan_from = raw.len().saturating_sub(3);
        if read_chunk(
            &mut stream,
            &mut raw,
            &mut scratch,
            deadline,
            &mut last_timeout_set,
            MAX_RESPONSE_BODY + MAX_RESPONSE_HEADERS,
        )? == 0
        {
            return Err(LoopbackError::Other(anyhow!(
                "Empty response from local service"
            )));
        }
    };

    let head =
        std::str::from_utf8(&raw[..header_end]).map_err(|e| LoopbackError::Other(e.into()))?;
    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| LoopbackError::Other(anyhow!("Missing HTTP status line")))?;
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .ok_or_else(|| LoopbackError::Other(anyhow!("Invalid HTTP status line")))?;

    let mut release = None;
    let mut protocol = None;
    let mut content_length = None;
    let mut chunked = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if name.eq_ignore_ascii_case("x-design-release") {
            release = Some(value.to_owned());
        } else if name.eq_ignore_ascii_case("x-design-protocol") {
            protocol = Some(value.to_owned());
        } else if name.eq_ignore_ascii_case("content-length") {
            content_length = value.parse::<usize>().ok();
        } else if name.eq_ignore_ascii_case("transfer-encoding")
            && value.to_ascii_lowercase().contains("chunked")
        {
            chunked = true;
        }
    }

    let body_start = header_end + 4;
    let body_len = raw.len() - body_start;
    raw.copy_within(body_start.., 0);
    raw.truncate(body_len);
    let mut body_buf = raw;
    let body = if let Some(expected) = content_length {
        if expected > MAX_RESPONSE_BODY {
            return Err(LoopbackError::Other(anyhow!(
                "Service response exceeded size limit"
            )));
        }
        if body_buf.capacity() < expected {
            body_buf.reserve(expected - body_buf.len());
        }
        while body_buf.len() < expected {
            if read_chunk(
                &mut stream,
                &mut body_buf,
                &mut scratch,
                deadline,
                &mut last_timeout_set,
                MAX_RESPONSE_BODY,
            )? == 0
            {
                break;
            }
        }
        body_buf.truncate(expected);
        body_buf
    } else if chunked {
        decode_chunked(
            &mut stream,
            body_buf,
            &mut scratch,
            deadline,
            &mut last_timeout_set,
        )?
    } else {
        while read_chunk(
            &mut stream,
            &mut body_buf,
            &mut scratch,
            deadline,
            &mut last_timeout_set,
            MAX_RESPONSE_BODY,
        )? > 0
        {}
        body_buf
    };

    Ok(LoopbackResponse {
        status,
        release,
        protocol,
        body,
    })
}

fn map_loopback_error(op: &str, limit: Duration, error: LoopbackError) -> anyhow::Error {
    match error {
        // A build on a server can take longer than this request.
        LoopbackError::Timeout => anyhow!(
            "No answer to {op} after {} seconds. The service may still be working on it. Read the task before you try again.",
            limit.as_secs()
        ),
        LoopbackError::Connect(e) => e.into(),
        LoopbackError::Other(e) => e,
    }
}

impl Endpoint {
    fn read_file(home: &Path) -> Option<Self> {
        let mut ep: Self =
            serde_json::from_slice(&fs::read(home.join("service.json")).ok()?).ok()?;
        ep.home = Some(home.to_path_buf());
        Some(ep)
    }

    fn matches_local_version(&self) -> bool {
        self.release_version.as_deref() == Some(env!("CARGO_PKG_VERSION"))
            && self.protocol == Some(SERVICE_PROTOCOL)
    }

    pub fn request_raw(&self, op: &str, body: &[u8]) -> Result<String> {
        ensure!(
            op.chars().all(|c| c.is_ascii_alphabetic() || c == '.'),
            "Invalid operation"
        );
        let limit = if op == "service.status" {
            Duration::from_secs(2)
        } else {
            limits::request()
        };
        let live = self.live.lock().unwrap().clone();
        let (port, token) = match &live {
            Some((p, t)) => (*p, t.as_str()),
            None => (self.port, self.token.as_str()),
        };
        let reply = match send_loopback(port, token, op, body, limit) {
            Ok(reply) => reply,
            Err(LoopbackError::Connect(_))
                if !self.probed && live.is_none() && self.home.is_some() =>
            {
                let fresh = start_verified(self.home.as_deref().unwrap())?;
                let (next_port, next_token) = (fresh.port, fresh.token);
                *self.live.lock().unwrap() = Some((next_port, next_token.clone()));
                send_loopback(next_port, &next_token, op, body, limit)
                    .map_err(|error| map_loopback_error(op, limit, error))?
            }
            Err(error) => return Err(map_loopback_error(op, limit, error)),
        };
        if op != "service.status" {
            let proto_ok = reply
                .protocol
                .as_deref()
                .is_none_or(|p| p.parse::<u64>().ok() == Some(SERVICE_PROTOCOL));
            if let Some(ref ver) = reply.release {
                let proto = reply.protocol.as_deref().unwrap_or("unknown");
                ensure!(
                    ver == env!("CARGO_PKG_VERSION") && proto_ok,
                    "Running service version {ver} (protocol {proto}) is incompatible with design {} (protocol {SERVICE_PROTOCOL}). Finish any active work, run `design stop` and retry.",
                    env!("CARGO_PKG_VERSION")
                );
            } else if let Some(ref proto) = reply.protocol {
                ensure!(
                    proto_ok,
                    "Running service version unknown (protocol {proto}) is incompatible with design {} (protocol {SERVICE_PROTOCOL}). Finish any active work, run `design stop` and retry.",
                    env!("CARGO_PKG_VERSION")
                );
            }
        }
        if !(200..300).contains(&reply.status) {
            let message = serde_json::from_slice::<Value>(&reply.body)
                .ok()
                .and_then(|v| v["error"].as_str().map(str::to_owned))
                .unwrap_or_else(|| "Operation failed".to_owned());
            anyhow::bail!("{message}");
        }
        Ok(String::from_utf8(reply.body)?)
    }

    pub fn request(&self, op: &str, input: &Value) -> Result<Value> {
        let body = serde_json::to_vec(input)?;
        let raw = self.request_raw(op, &body)?;
        Ok(serde_json::from_str(&raw)?)
    }
}

pub fn prompt(question: &str) -> Result<String> {
    println!("{question}");
    io::stdout().flush()?;
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    Ok(line.trim().to_owned())
}

pub fn confirmed(action: &str) -> Result<bool> {
    let answer = prompt(&format!("{action} Type yes to confirm."))?;
    if answer.eq_ignore_ascii_case("yes") {
        Ok(true)
    } else {
        println!("Canceled.");
        Ok(false)
    }
}

pub fn running(home: &Path) -> Option<(Endpoint, Value)> {
    let mut ep = Endpoint::read_file(home)?;
    ep.probed = true;
    let status = ep.request("service.status", &json!({})).ok()?;
    Some((ep, status))
}

// The endpoint is removed before the service drops its store and releases
// the single-instance lock. An immediate restart needs both to be gone.
pub fn shutdown_complete(home: &Path) -> io::Result<bool> {
    Ok(!home.join("service.json").try_exists()? && service_unlocked(home)?)
}

pub fn service_unlocked(home: &Path) -> io::Result<bool> {
    let lock = match fs::File::open(home.join("service.lock")) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(true),
        Err(e) => return Err(e),
    };
    match fs2::FileExt::try_lock_shared(&lock) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(false),
        Err(e) => Err(e),
    }
}

// Never auto-start a service just to drain it. A launcher may already be
// between taking startup.lock and publishing service.json. Foreground serve
// takes only service.lock, so check both before reporting an idle machine.
pub fn drain_service(home: &Path) -> Result<Value> {
    let startup = fs::File::create(home.join("startup.lock"))?;
    match fs2::FileExt::try_lock_exclusive(&startup) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
            return Ok(json!({"ready":false,"reason":"Service is starting"}));
        }
        Err(e) => return Err(e.into()),
    }
    if let Some(ep) = compatible_service(home)? {
        return ep.request("service.drain", &json!({}));
    }
    if service_unlocked(home)? {
        return Ok(json!({"ready":true}));
    }
    Ok(json!({"ready":false,"reason":"Service is starting or stopping"}))
}

pub fn compatible_service(home: &Path) -> Result<Option<Endpoint>> {
    let Some((ep, status)) = running(home) else {
        return Ok(None);
    };
    let version = status["releaseVersion"].as_str().unwrap_or("unknown");
    ensure!(
        version == env!("CARGO_PKG_VERSION") && status["version"] == SERVICE_PROTOCOL,
        "Running service version {version} (protocol {}) is incompatible with design {} (protocol {SERVICE_PROTOCOL}). Finish any active work, run `design stop` and retry.",
        status["version"],
        env!("CARGO_PKG_VERSION")
    );
    Ok(Some(ep))
}

fn start_verified(home: &Path) -> Result<Endpoint> {
    if let Some(ep) = compatible_service(home)? {
        return Ok(ep);
    }
    ensure!(
        env::var("DESIGN_PI_MANAGED").as_deref() != Ok("workspace"),
        "The workspace Pi service stopped"
    );
    let start = fs::File::create(home.join("startup.lock"))?;
    fs2::FileExt::lock_exclusive(&start)?;
    if let Some(ep) = compatible_service(home)? {
        return Ok(ep);
    }
    network::check_start(home)?;
    let log = logs::process::JobOutput::open(&home.join("service.log"))?;
    log.trim();
    let mut child = Command::new(env::current_exe()?)
        .arg("serve")
        .env_remove("DESIGN_REQUEST_ID")
        .env("DESIGN_HOME", home)
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(log.writer()?)
        .stderr(log.writer()?)
        .process_group(0)
        .spawn()?;
    let since = Instant::now();
    let mut delay_ms = 5u64;
    loop {
        if let Some(ep) = compatible_service(home)? {
            return Ok(ep);
        }
        ensure!(
            child.try_wait()?.is_none() && since.elapsed() < Duration::from_secs(10),
            "Service failed to start. See {}",
            home.join("service.log").display()
        );
        std::thread::sleep(Duration::from_millis(delay_ms));
        delay_ms = (delay_ms * 2).min(50);
    }
}

pub fn start(home: &Path) -> Result<Endpoint> {
    if let Some(ep) = Endpoint::read_file(home)
        && ep.matches_local_version()
    {
        return Ok(ep);
    }
    start_verified(home)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn updater_checks_both_startup_paths_before_an_endpoint_exists() -> Result<()> {
        let home = tempfile::tempdir()?;
        for name in ["startup.lock", "service.lock"] {
            let lock = fs::File::create(home.path().join(name))?;
            fs2::FileExt::lock_exclusive(&lock)?;
            assert_eq!(drain_service(home.path())?["ready"], false);
            fs2::FileExt::unlock(&lock)?;
        }
        assert_eq!(drain_service(home.path())?["ready"], true);
        assert!(!home.path().join("service.json").exists());
        Ok(())
    }

    #[test]
    fn loopback_client_handles_content_length_chunked_and_errors() -> Result<()> {
        use std::net::TcpListener;
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        let server = std::thread::spawn(move || {
            for idx in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let resp = match idx {
                    0 => format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nx-design-release: {}\r\nx-design-protocol: {}\r\nContent-Length: 11\r\n\r\n{{\"ok\":true}}",
                        env!("CARGO_PKG_VERSION"),
                        SERVICE_PROTOCOL
                    ),
                    1 => format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nx-design-release: {}\r\nx-design-protocol: {}\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{{\"a\":\r\n6\r\n\"xyz\"}}\r\n0\r\n\r\n",
                        env!("CARGO_PKG_VERSION"),
                        SERVICE_PROTOCOL
                    ),
                    _ => format!(
                        "HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nx-design-release: {}\r\nx-design-protocol: {}\r\nContent-Length: 16\r\n\r\n{{\"error\":\"boom\"}}",
                        env!("CARGO_PKG_VERSION"),
                        SERVICE_PROTOCOL
                    ),
                };
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });
        let ep = Endpoint {
            port,
            token: "tok".into(),
            release_version: Some(env!("CARGO_PKG_VERSION").into()),
            protocol: Some(SERVICE_PROTOCOL),
            home: None,
            probed: true,
            live: Mutex::new(None),
        };
        assert_eq!(ep.request("task.get", &json!({}))?, json!({"ok": true}));
        assert_eq!(ep.request("task.get", &json!({}))?, json!({"a": "xyz"}));
        let err = ep.request("task.get", &json!({})).unwrap_err();
        assert_eq!(err.to_string(), "boom");
        server.join().unwrap();
        Ok(())
    }
}
