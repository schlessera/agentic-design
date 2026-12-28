//! One server-local process per preview. The gateway chooses the directory
//! and attempt ID, and keeps stdin open for the lifetime of the request.
use crate::container;
use crate::limits;
use crate::logs::process::ProcessLog;
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::{
    env, fs,
    io::{self, Read},
    os::unix::process::CommandExt,
    process::{Child, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

const REQUEST_LIMIT: u64 = 128 * 1024;
const RESPONSE_LIMIT: u64 = 4 * 1024 * 1024;
const STOP_PENDING: &str = "stop-pending";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    story: String,
    options: Map<String, Value>,
}

fn read(input: impl Read, limit: u64) -> Result<Vec<u8>> {
    let mut buffer = vec![];
    input.take(limit + 1).read_to_end(&mut buffer)?;
    ensure!(
        buffer.len() as u64 <= limit,
        "Server preview metadata too large"
    );
    Ok(buffer)
}

fn wait(
    child: &mut Child,
    start: Instant,
    lease: &thread::JoinHandle<()>,
) -> Result<(ExitStatus, Vec<u8>)> {
    let stdout = child.stdout.take().context("Missing adapter output")?;
    let output = thread::spawn(move || read(stdout, RESPONSE_LIMIT));
    let check = || -> Result<()> {
        ensure!(!lease.is_finished(), "Server preview canceled");
        ensure!(
            start.elapsed() < limits::build(),
            "Server preview timed out"
        );
        Ok(())
    };
    let mut poll_ms = 2u64;
    while !output.is_finished() {
        check()?;
        thread::sleep(Duration::from_millis(poll_ms));
        poll_ms = (poll_ms * 2).min(50);
    }
    let bytes = output
        .join()
        .map_err(|_| anyhow::anyhow!("Cannot read preview output"))??;
    poll_ms = 2;
    loop {
        check()?;
        if let Some(status) = child.try_wait()? {
            return Ok((status, bytes));
        }
        thread::sleep(Duration::from_millis(poll_ms));
        poll_ms = (poll_ms * 2).min(50);
    }
}

pub fn run(args: &[String]) -> Result<()> {
    let [attempt] = args else {
        bail!("Expected one server preview attempt")
    };
    ensure!(
        container::valid_attempt(attempt),
        "Invalid server preview attempt"
    );
    let start = Instant::now();
    let folder = env::current_dir()?;
    let data = read(fs::File::open("request.json")?, REQUEST_LIMIT)?;
    let request: Request = serde_json::from_slice(&data)
        .map_err(|_| anyhow::anyhow!("Invalid server preview request"))?;
    let options = serde_json::to_string(&request.options)?;
    // Nothing is sent on the lease pipe. A byte, EOF or read failure all
    // mean cancellation, including while waiting for Docker to be ready.
    let lease = thread::spawn(|| {
        let _ = io::stdin().read(&mut [0]);
    });
    // Only the fixed image entrypoint may run project code. Do not copy
    // Docker diagnostics or project logs into the network response.
    let mut cmd =
        container::preview(&folder, attempt, &request.story, &options, true).map_err(|_| {
            anyhow::anyhow!("Check server Docker and the preview image for this release")
        })?;
    ensure!(!lease.is_finished(), "Server preview canceled");
    // The gateway can distinguish a failed preflight from a runner that
    // exited with a possibly live container, even after an abrupt signal.
    fs::File::create_new(STOP_PENDING)?;
    cmd.process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let (mut child, log) = ProcessLog::new(&cmd, "preview")
        .spawn(&mut cmd)
        .inspect_err(|_| {
            let _ = fs::remove_file(STOP_PENDING);
        })
        .context("Starting server preview container")?;
    let completed = wait(&mut child, start, &lease);
    if completed.is_err() {
        // Docker's CLI has its own process group. Its container is owned
        // by the daemon and can outlive that group.
        unsafe {
            libc::killpg(child.id() as i32, libc::SIGKILL);
        }
        let reason = if lease.is_finished() {
            "cancelled"
        } else if start.elapsed() >= limits::build() {
            "timeout"
        } else {
            "wait"
        };
        log.finish(child.wait().ok(), Some(reason));
    } else if let Ok((status, _)) = &completed {
        log.finish(Some(*status), None);
    }
    if !completed.as_ref().is_ok_and(|(status, _)| status.success()) {
        stop(attempt).context("Server preview cleanup pending")?;
    }
    fs::remove_file(STOP_PENDING)?;
    let (status, bytes) = completed?;
    let mut result = serde_json::from_slice::<Value>(&bytes);
    if let Ok(result) = &mut result {
        crate::logs::process::adapter_commands(result, "container", None);
    }
    if !status.success() {
        ensure!(
            status.code() != Some(125),
            "Docker could not start the server preview. Check the image and resource limits."
        );
        bail!(
            "Server preview build failed ({status}). Check the project dependencies and explorer settings."
        );
    }
    let result = result.context("Invalid server preview output")?;
    ensure!(result["path"].is_string(), "Missing server preview path");
    container::publish(&folder)?;
    println!("{result}");
    Ok(())
}

pub fn stop(attempt: &str) -> Result<()> {
    container::stop_server(attempt)
}
