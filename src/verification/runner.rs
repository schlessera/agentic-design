use super::{Evidence, Requirement, check, evidence};
use crate::status::CheckStatus;
use crate::{
    limits,
    logs::process::{JobOutput, ProcessLog},
    model::id,
    policy,
    runs::Lease,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    os::unix::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[cfg(target_os = "linux")]
struct PidFd(libc::c_int);

#[cfg(target_os = "linux")]
impl PidFd {
    fn open(pid: u32) -> Option<Self> {
        let fd =
            unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0 as libc::c_uint) };
        if fd >= 0 {
            Some(Self(fd as libc::c_int))
        } else {
            None
        }
    }

    fn wait_ms(&self, timeout_ms: libc::c_int) {
        let mut pfd = libc::pollfd {
            fd: self.0,
            events: libc::POLLIN,
            revents: 0,
        };
        unsafe {
            libc::poll(&mut pfd, 1, timeout_ms);
        }
    }
}

#[cfg(target_os = "linux")]
impl Drop for PidFd {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.0);
        }
    }
}

pub fn execute(
    lease: &Lease,
    store: &Store,
    work: &Path,
    logs: &Path,
    requirement: Option<&Requirement>,
    command: &[String],
) -> Result<Value> {
    lease.current()?;
    let execution = policy::execution_for_source(store, &lease.task, work)?;
    let file = format!("{}.log", id());
    let log = logs.join(&file);
    let mut argv = command.to_owned();
    let mut name = "Diagnostic";
    let mut cwd = ".";
    if let Some(c) = requirement {
        name = &c.purpose;
        cwd = &c.cwd;
        argv = c.argv.clone();
        if c.evidence() == Evidence::NodeTest {
            argv.insert(2, "--test-reporter=tap".into());
        }
    }
    let mut result = run(lease, work, cwd, &argv, &log, execution);
    lease.current()?;
    let mut tests = None;
    if let Some(requirement) = requirement {
        match evidence::read(requirement, &log) {
            Ok(summary) => {
                if result.is_ok() && summary.as_ref().is_some_and(|s| !s.passing()) {
                    result = Err(anyhow::anyhow!(
                        "Expected passing tests with no skipped, missing or failed cases"
                    ));
                }
                tests = summary;
            }
            Err(error) if result.is_ok() => result = Err(error),
            Err(_) => {}
        }
    }
    let mut row = match result {
        Ok(()) => check(name, CheckStatus::Passed, "Ran in an isolated copy."),
        Err(error) => check(name, CheckStatus::Failed, &error.to_string()),
    };
    if let Some(tests) = tests {
        row["tests"] = json!(tests);
    }
    row["execution"] = json!(execution);
    row["log"] = json!(file);
    row["command"] = json!(argv);
    row["cwd"] = json!(cwd);
    Ok(row)
}

fn run(
    lease: &Lease,
    root: &Path,
    cwd: &str,
    argv: &[String],
    log: &Path,
    execution: &str,
) -> Result<()> {
    let program = argv
        .first()
        .filter(|s| !s.is_empty())
        .context("Empty verification command")?;
    let output = JobOutput::open(log)?;
    let attempt = id();
    let dir = if cwd == "." {
        ensure!(
            root.canonicalize()?.is_dir(),
            "Linked verification working directory"
        );
        root.to_path_buf()
    } else {
        let dir = root.join(cwd);
        ensure!(
            dir.canonicalize()? == root.canonicalize()?.join(cwd),
            "Linked verification working directory"
        );
        dir
    };
    let mut cmd = match execution {
        "container" => {
            // Project planners get the same repository-relative delta in
            // both execution modes, without mounting the checkout's Git
            // directory. All paths and command arguments stay positional.
            let mut args = vec![
                "sh".into(),
                "-c".into(),
                r#"export DESIGN_CHANGED_FILES="$1" && cd "./$2" && shift 2 && exec "$@""#.into(),
                "check".into(),
                lease.changed_files.clone(),
                cwd.into(),
            ];
            args.extend_from_slice(argv);
            crate::container::check_command(root, &args, &attempt)?
        }
        "native" => {
            let mut cmd = Command::new(program);
            cmd.env_clear();
            for key in ["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"] {
                if let Some(value) = std::env::var_os(key) {
                    cmd.env(key, value);
                }
            }
            cmd.current_dir(&dir)
                .args(&argv[1..])
                .env("CI", "1")
                .env("DESIGN_CHANGED_FILES", &lease.changed_files)
                .env("STORYBOOK_DISABLE_TELEMETRY", "1");
            cmd
        }
        _ => bail!("Unknown project execution mode"),
    };
    cmd.stdin(Stdio::null())
        .stdout(output.writer()?)
        .stderr(output.writer()?)
        .process_group(0);
    lease.current()?;
    let (mut child, trace) = ProcessLog::check(argv, execution, &lease.task, &lease.revision)
        .spawn(&mut cmd)
        .with_context(|| format!("Cannot start {program}"))?;
    #[cfg(target_os = "linux")]
    let pidfd = PidFd::open(child.id());
    let start = Instant::now();
    let mut last_trim = start;
    loop {
        if let Some(status) = child.try_wait()? {
            trace.finish(Some(status), None);
            ensure!(status.success(), "Command failed ({status})");
            return Ok(());
        }
        let elapsed = start.elapsed();
        if last_trim.elapsed() >= Duration::from_millis(25) {
            output.trim();
            last_trim = Instant::now();
        }
        let timeout = elapsed > limits::build();
        if timeout || lease.cancelled() {
            unsafe {
                libc::killpg(child.id() as i32, libc::SIGKILL);
            }
            if execution == "container" {
                crate::container::stop(&attempt);
            }
            trace.finish(
                Some(child.wait()?),
                Some(if timeout { "timeout" } else { "cancelled" }),
            );
            lease.current()?;
            bail!("Verification timed out");
        }
        #[cfg(target_os = "linux")]
        if let Some(pfd) = &pidfd {
            let wait_ms = if elapsed < Duration::from_millis(400) {
                15
            } else {
                25
            };
            pfd.wait_ms(wait_ms);
            continue;
        }
        let poll_ms = if elapsed < Duration::from_millis(150) {
            1
        } else if elapsed < Duration::from_millis(400) {
            2
        } else if elapsed < Duration::from_millis(1000) {
            5
        } else {
            25
        };
        std::thread::sleep(Duration::from_millis(poll_ms));
    }
}
