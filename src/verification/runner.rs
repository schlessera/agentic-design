use super::{Evidence, Requirement, check, evidence};
use crate::status::CheckStatus;
use crate::{
    logs::process::{JobOutput, ProcessLog},
    model::id,
    policy,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    os::unix::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

struct Active {
    task: String,
    cancelled: Arc<AtomicBool>,
}

static RUNS: LazyLock<Mutex<HashMap<String, Active>>> = LazyLock::new(Mutex::default);

pub(crate) fn busy() -> bool {
    !RUNS.lock().unwrap().is_empty()
}

pub(crate) fn running(generation: &str) -> bool {
    RUNS.lock()
        .unwrap()
        .get(generation)
        .is_some_and(|r| !r.cancelled.load(Ordering::Acquire))
}

pub(crate) fn cancel(generation: &str) {
    if let Some(run) = RUNS.lock().unwrap().get(generation) {
        run.cancelled.store(true, Ordering::Release);
    }
}

pub(crate) fn cancel_task(task: &str) {
    for active in RUNS.lock().unwrap().values().filter(|r| r.task == task) {
        active.cancelled.store(true, Ordering::Release);
    }
}

// A persisted generation without its live lease is an interrupted run.
// Process IDs are intentionally never restored from a previous service.
pub(crate) struct Lease {
    pub id: String,
    pub task: String,
    pub revision: String,
    changed_files: String,
    cancelled: Arc<AtomicBool>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        RUNS.lock().unwrap().remove(&self.id);
    }
}

impl Lease {
    pub fn new(task: &str, revision: &str, changed_files: String) -> Self {
        let run = Self {
            id: id(),
            task: task.to_owned(),
            revision: revision.to_owned(),
            changed_files,
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        RUNS.lock().unwrap().insert(
            run.id.clone(),
            Active {
                task: run.task.clone(),
                cancelled: run.cancelled.clone(),
            },
        );
        run
    }

    pub fn current(&self) -> Result<()> {
        ensure!(
            !self.cancelled.load(Ordering::Acquire),
            "Verification cancelled"
        );
        Ok(())
    }

    pub fn execute(
        &self,
        store: &Store,
        work: &Path,
        logs: &Path,
        requirement: Option<&Requirement>,
        command: &[String],
    ) -> Result<Value> {
        self.current()?;
        let execution = policy::execution_for_source(store, &self.task, work)?;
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
        let mut result = self.run(work, cwd, &argv, &log, execution);
        self.current()?;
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
        &self,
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
        let dir = root.join(cwd);
        ensure!(
            dir.canonicalize()? == root.canonicalize()?.join(cwd),
            "Linked verification working directory"
        );
        let mut cmd = match execution {
            "container" => {
                // Project planners get the same repository-relative delta in
                // both execution modes, without mounting the checkout's Git
                // directory. All paths and command arguments stay positional.
                let mut args = vec![
                    "sh".into(),
                    "-c".into(),
                    r#"export DESIGN_CHANGED_FILES="$1" && cd "./$2" && shift 2 && exec "$@""#
                        .into(),
                    "check".into(),
                    self.changed_files.clone(),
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
                    .env("DESIGN_CHANGED_FILES", &self.changed_files)
                    .env("STORYBOOK_DISABLE_TELEMETRY", "1");
                cmd
            }
            _ => bail!("Unknown project execution mode"),
        };
        cmd.stdin(Stdio::null())
            .stdout(output.writer()?)
            .stderr(output.writer()?)
            .process_group(0);
        self.current()?;
        let (mut child, trace) = ProcessLog::check(argv, execution, &self.task, &self.revision)
            .spawn(&mut cmd)
            .with_context(|| format!("Cannot start {program}"))?;
        let start = Instant::now();
        loop {
            if let Some(status) = child.try_wait()? {
                trace.finish(Some(status), None);
                ensure!(status.success(), "Command failed ({status})");
                return Ok(());
            }
            output.trim();
            let timeout = start.elapsed() > Duration::from_secs(600);
            if timeout || self.cancelled.load(Ordering::Acquire) {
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
                self.current()?;
                bail!("Verification timed out");
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}
