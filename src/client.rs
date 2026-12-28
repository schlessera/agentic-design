//! The connection from the command line to the local service.
use crate::{limits, logs, model, network, runtime::SERVICE_PROTOCOL};
use anyhow::{Result, anyhow, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Write},
    os::unix::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[derive(Deserialize)]
pub struct Endpoint {
    port: u16,
    token: String,
}

impl Endpoint {
    pub fn request(&self, op: &str, input: &Value) -> Result<Value> {
        ensure!(
            op.chars().all(|c| c.is_ascii_alphabetic() || c == '.'),
            "Invalid operation"
        );
        let limit = if op == "service.status" {
            Duration::from_secs(2)
        } else {
            limits::request()
        };
        let agent = ureq::Agent::config_builder()
            .proxy(None)
            .http_status_as_error(false)
            .timeout_global(Some(limit))
            .build()
            .new_agent();
        let mut reply = agent
            .post(format!("http://127.0.0.1:{}/api/{op}", self.port))
            .header("Authorization", format!("Bearer {}", self.token))
            .header(
                "x-design-request-id",
                logs::request_id().unwrap_or_else(model::id),
            )
            .send_json(input)
            .map_err(|error| match error {
                // A build on a server can take longer than this request.
                ureq::Error::Timeout(_) => anyhow!(
                    "No answer to {op} after {} seconds. The service may still be working on it. Read the task before you try again.",
                    limit.as_secs()
                ),
                error => error.into(),
            })?;
        let value: Value = reply
            .body_mut()
            .with_config()
            .limit(64 * 1024 * 1024)
            .read_json()?;
        ensure!(
            reply.status().is_success(),
            "{}",
            value["error"].as_str().unwrap_or("Operation failed")
        );
        Ok(value)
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
    let ep: Endpoint = serde_json::from_slice(&fs::read(home.join("service.json")).ok()?).ok()?;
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

pub fn start(home: &Path) -> Result<Endpoint> {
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
    loop {
        if let Some(ep) = compatible_service(home)? {
            return Ok(ep);
        }
        ensure!(
            child.try_wait()?.is_none() && since.elapsed() < Duration::from_secs(10),
            "Service failed to start. See {}",
            home.join("service.log").display()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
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
}
