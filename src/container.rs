//! A build sees only its disposable source and an unpublished output directory.
//! A project check receives only its isolated source, including files installed
//! by earlier checks in the same verification run.
use crate::logs::process::{LoggedCommand, ProcessLog};
use anyhow::{Context, Result, ensure};
use std::{
    env, fs,
    io::{Read, Seek},
    os::unix::process::CommandExt,
    path::Path,
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

const IMAGE: &str = "agentic-design-preview:2";
const ADAPTER: &str = "adapters/explorers/build.ts";
const OUTPUT: &str = "container-site";

fn docker() -> Result<Command> {
    let mut cmd = Command::new("docker");
    // Docker's own config can inject authenticated proxy settings into a run.
    cmd.env_clear().env("DOCKER_CONFIG", "/var/empty");
    for key in ["PATH", "XDG_RUNTIME_DIR"] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    if let Some(host) = env::var_os("DOCKER_HOST") {
        ensure!(
            host.as_encoded_bytes().starts_with(b"unix:///"),
            "Use a local Docker socket"
        );
        cmd.env("DOCKER_HOST", host);
    }
    Ok(cmd)
}

// A stalled daemon must not tie up the remote build queue or prevent the
// gateway from recovering an interrupted job. Bound each short CLI request.
fn query(args: &[&str], server: bool) -> Result<Output> {
    let mut command = docker()?;
    command.args(args);
    if !server {
        return Ok(command.logged_output(args[0])?);
    }
    let mut output = tempfile::tempfile()?;
    command
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(Stdio::null());
    let (mut child, log) = ProcessLog::new(&command, args[0]).spawn(&mut command)?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            log.finish(Some(status), None);
            output.rewind()?;
            let mut stdout = Vec::new();
            output.take(8192).read_to_end(&mut stdout)?;
            return Ok(Output {
                status,
                stdout,
                stderr: vec![],
            });
        }
        if start.elapsed() >= Duration::from_secs(5) {
            unsafe {
                libc::killpg(child.id() as i32, libc::SIGKILL);
            }
            log.finish(child.wait().ok(), Some("timeout"));
            anyhow::bail!("Server Docker did not respond");
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn user(server: bool) -> Result<String> {
    let info = query(
        &["info", "--format", "{{.OSType}} {{json .SecurityOptions}}"],
        server,
    )
    .context("Start a local Linux Docker engine and install the Docker CLI")?;
    ensure!(
        info.status.success(),
        "Docker unavailable: {}",
        String::from_utf8_lossy(&info.stderr).trim()
    );
    let info = String::from_utf8(info.stdout)?;
    ensure!(info.starts_with("linux "), "Use a Linux Docker engine");
    // Rootless Docker maps namespace uid 0 to the unprivileged daemon owner.
    // A conventional daemon needs the caller's numeric IDs for both binds.
    if info.contains("\"name=rootless\"") {
        Ok("0:0".into())
    } else {
        let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
        ensure!(uid != 0, "Run Agentic Design as an unprivileged user");
        Ok(format!("{uid}:{gid}"))
    }
}

pub(crate) fn valid_attempt(attempt: &str) -> bool {
    attempt.len() == 32 && attempt.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn command(folder: &Path, script: &str, args: &[&str], attempt: &str) -> Result<Command> {
    ensure!(
        script == ADAPTER || Path::new(script) == crate::root().join(ADAPTER),
        "Unsupported container adapter"
    );
    ensure!(
        args.len() == 4
            && Path::new(args[0]) == folder.join("src")
            && Path::new(args[1]) == folder.join("site"),
        "Expected local preview paths"
    );
    preview(folder, attempt, args[2], args[3], false)
}

pub(crate) fn preview(
    folder: &Path,
    attempt: &str,
    story: &str,
    options: &str,
    server: bool,
) -> Result<Command> {
    ensure!(
        valid_attempt(attempt)
            && folder.is_absolute()
            && fs::symlink_metadata(folder.join("src"))?.is_dir()
            && !folder.join("src/.git").try_exists()?
            && !folder.join("site").try_exists()?,
        "Expected a disposable preview source and fresh output"
    );
    fs::create_dir(folder.join(OUTPUT))?;
    let mut cmd = isolated(
        attempt,
        &[(&folder.join("src"), "src"), (&folder.join(OUTPUT), "site")],
        None,
        server,
    )?;
    cmd.args(["/tmp/src", "/tmp/site", story, options]);
    Ok(cmd)
}

pub fn check_command(work: &Path, command: &[String], attempt: &str) -> Result<Command> {
    let program = command
        .first()
        .filter(|s| !s.is_empty())
        .context("Empty verification command")?;
    ensure!(
        valid_attempt(attempt)
            && work.is_absolute()
            && fs::symlink_metadata(work)?.is_dir()
            && !work.join(".git").try_exists()?,
        "Expected a disposable verification copy"
    );
    let mut cmd = isolated(attempt, &[(work, "src")], Some(program), false)?;
    cmd.args(&command[1..]);
    Ok(cmd)
}

fn isolated(
    attempt: &str,
    mounts: &[(&Path, &str)],
    program: Option<&str>,
    server: bool,
) -> Result<Command> {
    let user = user(server)?;
    let image = query(&["image", "inspect", "--format", "{{.Id}}", IMAGE], server)?;
    ensure!(
        image.status.success(),
        "Build the local preview image with docker build -f packaging/container/Dockerfile -t {IMAGE} ."
    );
    let mut cmd = docker()?;
    cmd.args([
        "run",
        "--pull=never",
        "--rm",
        "--init",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--tmpfs",
        if server {
            "/tmp:exec,size=2g"
        } else {
            "/tmp:exec"
        },
        "--user",
        &user,
        "--name",
        &format!("agentic-design-{attempt}"),
        "--label",
        &if server {
            format!("org.agentic-design.server-attempt={attempt}")
        } else {
            format!("org.agentic-design.attempt={attempt}")
        },
    ]);
    if server {
        // Keep concurrent remote builds bounded. No project output goes into
        // the daemon's persistent log, even if a build prints source files.
        cmd.args([
            "--memory=4g",
            "--memory-swap=4g",
            "--pids-limit=512",
            "--cpus=2",
            "--log-driver=none",
        ]);
    }
    // --mount uses CSV fields. Quote the full source field even for paths
    // containing commas. Never mount the job root, logs, or service state.
    for (path, target) in mounts {
        let source = path
            .to_str()
            .context("Expected UTF-8 preview path")?
            .replace('"', "\"\"");
        cmd.arg("--mount").arg(format!(
            r#"type=bind,"source={source}",target=/tmp/{target}"#
        ));
    }
    if let Some(program) = program {
        cmd.args([
            "--workdir",
            "/tmp/src",
            "--env",
            "STORYBOOK_DISABLE_TELEMETRY=1",
        ])
        .arg(format!("--entrypoint={program}"));
    } else if crate::logs::enabled() {
        cmd.args(["--env", "DESIGN_BUILD_TIMINGS=1"]);
    }
    cmd.arg(String::from_utf8(image.stdout)?.trim());
    Ok(cmd)
}

// Only expose files to the host's static server after the container exits.
pub fn publish(folder: &Path) -> Result<()> {
    let output = folder.join(OUTPUT);
    let mut dirs = vec![output.clone()];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_dir() {
                dirs.push(entry.path());
            } else {
                ensure!(
                    kind.is_file(),
                    "Preview output must contain only regular files"
                );
            }
        }
    }
    fs::rename(output, folder.join("site"))?;
    Ok(())
}

// Killing the attached CLI does not necessarily stop the daemon's container.
// Check the attempt label, then remove by immutable ID to avoid name reuse.
pub fn stop(attempt: &str) {
    if !valid_attempt(attempt) {
        return;
    }
    let Ok(mut inspect) = docker() else { return };
    let Ok(out) = inspect
        .args([
            "container",
            "inspect",
            "--format",
            r#"{{.Id}} {{index .Config.Labels "org.agentic-design.attempt"}}"#,
            &format!("agentic-design-{attempt}"),
        ])
        .logged_output("container")
    else {
        return;
    };
    let identity = String::from_utf8_lossy(&out.stdout);
    if out.status.success()
        && let Some((id, label)) = identity.trim().split_once(' ')
        && label == attempt
        && let Ok(mut remove) = docker()
    {
        let _ = remove
            .args(["container", "rm", "--force", id])
            .logged_output("container");
    }
}

// Server recovery must distinguish a missing container from a missing
// daemon. Match both the server-only label and the exact generated name.
fn server_id(attempt: &str) -> Result<Option<String>> {
    let list = query(
        &[
            "container",
            "ls",
            "--all",
            "--quiet",
            "--no-trunc",
            "--filter",
            &format!("name=^/agentic-design-{attempt}$"),
            "--filter",
            &format!("label=org.agentic-design.server-attempt={attempt}"),
        ],
        true,
    )
    .context("Query server Docker for preview cleanup")?;
    ensure!(
        list.status.success(),
        "Check server Docker before recovering this preview"
    );
    let id = String::from_utf8(list.stdout)?;
    let id = id.trim();
    if id.is_empty() {
        return Ok(None);
    }
    ensure!(
        id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid server container ID"
    );
    Ok(Some(id.to_owned()))
}

pub(crate) fn stop_server(attempt: &str) -> Result<()> {
    ensure!(valid_attempt(attempt), "Invalid server preview attempt");
    if let Some(id) = server_id(attempt)? {
        let removed = query(&["container", "rm", "--force", &id], true)?;
        // A recovering gateway and the previous runner can race to remove
        // the same container. Confirm absence before declaring success.
        ensure!(
            removed.status.success() || server_id(attempt)?.is_none(),
            "Docker could not remove the server preview"
        );
    }
    Ok(())
}
