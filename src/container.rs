//! A build sees only its disposable source and an unpublished output directory.
//! A project check receives only its isolated source, including files installed
//! by earlier checks in the same verification run.
use anyhow::{Context, Result, ensure};
use std::{env, fs, path::Path, process::Command};

const IMAGE: &str = "agentic-design-preview:1";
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

fn user() -> Result<String> {
    let info = docker()?
        .args(["info", "--format", "{{.OSType}} {{json .SecurityOptions}}"])
        .output()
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

fn valid_attempt(attempt: &str) -> bool {
    attempt.len() == 32 && attempt.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn command(folder: &Path, script: &str, args: &[&str], attempt: &str) -> Result<Command> {
    ensure!(valid_attempt(attempt), "Invalid preview attempt");
    ensure!(
        script == ADAPTER || Path::new(script) == crate::root().join(ADAPTER),
        "Unsupported container adapter"
    );
    ensure!(
        args.len() == 4
            && folder.is_absolute()
            && Path::new(args[0]) == folder.join("src")
            && Path::new(args[1]) == folder.join("site")
            && fs::symlink_metadata(args[0])?.is_dir()
            && !folder.join("src/.git").try_exists()?
            && !folder.join("site").try_exists()?,
        "Expected a disposable preview source and fresh output"
    );
    fs::create_dir(folder.join(OUTPUT))?;
    let mut cmd = isolated(
        attempt,
        &[(&folder.join("src"), "src"), (&folder.join(OUTPUT), "site")],
        None,
    )?;
    cmd.args(["/tmp/src", "/tmp/site", args[2], args[3]]);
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
    let mut cmd = isolated(attempt, &[(work, "src")], Some(program))?;
    cmd.args(&command[1..]);
    Ok(cmd)
}

fn isolated(attempt: &str, mounts: &[(&Path, &str)], program: Option<&str>) -> Result<Command> {
    let user = user()?;
    let image = docker()?
        .args(["image", "inspect", "--format", "{{.Id}}", IMAGE])
        .output()?;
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
        "/tmp:exec",
        "--user",
        &user,
        "--name",
        &format!("agentic-design-{attempt}"),
        "--label",
        &format!("org.agentic-design.attempt={attempt}"),
    ]);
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
        .output()
    else {
        return;
    };
    let identity = String::from_utf8_lossy(&out.stdout);
    if out.status.success()
        && let Some((id, label)) = identity.trim().split_once(' ')
        && label == attempt
        && let Ok(mut remove) = docker()
    {
        let _ = remove.args(["container", "rm", "--force", id]).output();
    }
}
