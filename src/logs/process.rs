//! Describe commands at the launch site. Never stringify Command: it can
//! contain the checkout, host credentials, browser grants and private inputs.
use super::{millis, record};
use crate::limits;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, Write},
    os::unix::{
        fs::{FileExt, MetadataExt, OpenOptionsExt},
        process::ExitStatusExt,
    },
    path::Path,
    process::{Child, Command, ExitStatus, Output},
    time::Instant,
};

// Keep build/check output as a private job artifact, separate from the
// structured log. Check it on each existing wait tick and once after exit.
// Both descriptors use O_APPEND so a child keeps writing at the new EOF.
const OUTPUT_LIMIT: u64 = 1024 * 1024;
pub struct JobOutput(File);

impl JobOutput {
    pub fn open(path: &Path) -> io::Result<Self> {
        let file = File::options()
            .create(true)
            .read(true)
            .append(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        Ok(Self(file))
    }

    pub fn writer(&self) -> io::Result<File> {
        self.0.try_clone()
    }

    pub fn write_bytes(&self, bytes: &[u8]) {
        let mut file = &self.0;
        let _ = file.write_all(bytes);
        self.trim();
    }

    pub fn trim(&self) {
        if let Ok(meta) = self.0.metadata()
            && meta.is_file()
            && meta.nlink() == 1
            && meta.len() > OUTPUT_LIMIT
        {
            let mut tail = vec![0; (OUTPUT_LIMIT / 2) as usize];
            if self
                .0
                .read_exact_at(&mut tail, meta.len() - OUTPUT_LIMIT / 2)
                .is_ok()
                && self.0.set_len(0).is_ok()
            {
                let mut file = &self.0;
                let _ = file.write_all(b"[Earlier output truncated]\n");
                let _ = file.write_all(&tail);
            }
        }
    }
}

impl Drop for JobOutput {
    fn drop(&mut self) {
        self.trim();
    }
}

fn program(name: &str) -> &str {
    match Path::new(name).file_name().and_then(|s| s.to_str()) {
        Some(
            name @ ("git" | "node" | "npm" | "pnpm" | "yarn" | "bun" | "npx" | "docker" | "python"
            | "python3" | "cargo" | "go" | "make" | "sh" | "bash" | "zsh" | "ssh" | "scp"
            | "sftp" | "rsync" | "vite" | "vitest" | "histoire" | "storybook" | "pi"),
        ) => name,
        _ => "other",
    }
}

// A build runs project code. Accept only expected command measurements, and
// strip the private field before forwarding the result to a remote worker.
pub fn adapter_commands(result: &mut Value, execution: &str, job: Option<(&str, &str)>) {
    let Some(Value::Array(rows)) = result
        .as_object_mut()
        .and_then(|v| v.remove("designCommands"))
    else {
        return;
    };
    let now = super::now();
    // Ignore times that cannot belong to this build.
    let longest = limits::build().as_micros() as u64;
    let recent = limits::request().as_micros() as u64;
    for row in rows.iter().take(16) {
        let Some(
            command @ ("npm" | "pnpm" | "yarn" | "bun" | "vite" | "vitest" | "storybook"
            | "histoire"),
        ) = row["command"].as_str()
        else {
            continue;
        };
        let Some(action @ ("install" | "ci" | "build" | "run")) = row["action"].as_str() else {
            continue;
        };
        let Some(us) = row["durationUs"].as_u64().filter(|n| *n <= longest) else {
            continue;
        };
        let Some(time) = row["timeUs"]
            .as_u64()
            .filter(|t| *t <= now && now - *t <= recent)
        else {
            continue;
        };
        let flags: Vec<_> = row["flags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|s| {
                matches!(
                    *s,
                    "--quiet" | "--ignore-scripts" | "--frozen-lockfile" | "--preview-only"
                )
            })
            .take(4)
            .collect();
        let code = row["exitCode"].as_u64().filter(|n| *n <= 255);
        let mut fields = json!({"source":"adapter","command":command,"action":action,"op":format!("{command}/{action}"),
            "execution":execution,"argCount":row["argCount"].as_u64().filter(|n| *n<=64),
            "flags":flags,"exitCode":code,"durationMs":us as f64/1000.,
            "outcome":if code==Some(0) {"ok"} else {"error"}});
        if let Some((task, revision)) = job {
            fields["taskId"] = json!(task);
            fields["revisionId"] = json!(revision);
        }
        super::record_at("shell.exit", fields, time);
    }
}

fn details<'a>(
    program_name: &str,
    action: &str,
    args: impl ExactSizeIterator<Item = &'a str>,
) -> Value {
    // The shared Git runners take an argument slice; only trust known verbs.
    let action = match action {
        "init" | "add" | "apply" | "cat-file" | "clone" | "diff" | "diff-quiet" | "ls-files"
        | "ls-tree" | "merge-tree" | "read-tree" | "remote" | "rev-parse" | "status"
        | "write-tree" | "container" | "image" | "info" | "preview" | "capture" | "offload"
        | "verify" | "reference" | "portable" | "discover" | "starter" | "pi" | "list-models"
        | "zip" | "browser" => action,
        _ => "other",
    };
    const FLAGS: &str = "--quiet --no-index --binary --cached --stage --no-optional-locks
        --experimental-strip-types --rm --read-only --ignore-scripts --frozen-lockfile
        --offline --list-models --locked --ci --version -c -C -T -t -p -i -o -J -v -q";
    let command = program(program_name);
    let mut data = json!({"source":"core","command":command,"action":action,"argCount":args.len()});
    let mut flags = vec![];
    let mut verbs = vec![];
    for (index, arg) in args.take(64).enumerate() {
        if arg == "--" {
            break;
        }
        if flags.len() < 12
            && arg.starts_with('-')
            && FLAGS.split_ascii_whitespace().any(|flag| flag == arg)
        {
            flags.push(arg);
        }
        if index == verbs.len()
            && index < 2
            && matches!(
                command,
                "npm" | "pnpm" | "yarn" | "bun" | "cargo" | "go" | "make"
            )
            && [
                "run",
                "check",
                "build",
                "test",
                "lint",
                "ci",
                "install",
                "typecheck",
                "fmt",
                "clippy",
            ]
            .contains(&arg)
        {
            verbs.push(arg);
        }
    }
    if !verbs.is_empty() {
        data["args"] = json!(verbs);
    }
    if !flags.is_empty() {
        data["flags"] = json!(flags);
    }
    data
}

pub struct ProcessLog {
    started: Instant,
    fields: Value,
}

impl ProcessLog {
    pub fn new(command: &Command, action: &str) -> Self {
        Self {
            started: Instant::now(),
            fields: details(
                command.get_program().to_str().unwrap_or_default(),
                action,
                command.get_args().map(|arg| {
                    if arg.len() <= 32 {
                        arg.to_str().unwrap_or_default()
                    } else {
                        ""
                    }
                }),
            ),
        }
    }

    pub fn check(command: &[String], execution: &str, task: &str, revision: &str) -> Self {
        let fields = details(
            &command[0],
            "verify",
            command[1..].iter().map(String::as_str),
        );
        Self {
            started: Instant::now(),
            fields,
        }
        .task(task, Some(revision), execution)
    }

    pub fn task(mut self, task: &str, revision: Option<&str>, execution: &str) -> Self {
        self.fields["taskId"] = json!(task);
        if let Some(revision) = revision {
            self.fields["revisionId"] = json!(revision);
        }
        self.fields["execution"] = json!(execution);
        self
    }

    pub fn spawn(mut self, command: &mut Command) -> io::Result<(Child, Self)> {
        match command.spawn() {
            Ok(child) => {
                self.fields["childPid"] = json!(child.id());
                // Long-running jobs can outlive a service crash.
                if matches!(
                    self.fields["action"].as_str(),
                    Some("verify" | "preview" | "capture" | "offload" | "pi")
                ) {
                    record("shell.start", self.fields.clone());
                }
                Ok((child, self))
            }
            Err(error) => {
                self.failed(&error);
                Err(error)
            }
        }
    }

    fn failed(mut self, error: &io::Error) {
        self.fields["errno"] = json!(error.raw_os_error());
        self.finish(None, Some("spawn"));
    }

    pub fn finish(mut self, status: Option<ExitStatus>, reason: Option<&'static str>) {
        let duration = millis(self.started);
        let reason = reason.or_else(|| {
            let status = status?;
            if status.success()
                || (self.fields["action"] == "diff-quiet"
                    || (self.fields["action"] == "diff"
                        && self.fields["flags"]
                            .as_array()
                            .is_some_and(|flags| flags.iter().any(|f| f == "--no-index"))))
                    && status.code() == Some(1)
            {
                None
            } else if status.signal().is_some() {
                Some("signal")
            } else {
                Some("exit")
            }
        });
        // The service polls the checkout even during idle periods.
        if reason.is_none()
            && duration < 1000.0
            && matches!(super::SINK.get(), Some(super::Sink::Queued(_)))
            && let Some(action @ ("status" | "rev-parse" | "ls-files")) =
                self.fields["action"].as_str()
        {
            super::activity::sample("shell.timings", action, duration, &self.fields);
            return;
        }
        self.fields["durationMs"] = json!(duration);
        self.fields["outcome"] = json!(match reason {
            None => "ok",
            Some("cancelled") => "cancelled",
            Some(_) => "error",
        });
        if let Some(reason) = reason {
            self.fields["reason"] = json!(reason);
        }
        if let Some(status) = status {
            if let Some(code) = status.code() {
                self.fields["exitCode"] = json!(code);
            } else {
                self.fields["signal"] = json!(status.signal());
            }
        }
        record("shell.exit", self.fields);
    }

    fn result<T>(self, result: &io::Result<T>, status: impl FnOnce(&T) -> ExitStatus) {
        match result {
            Ok(out) => self.finish(Some(status(out)), None),
            Err(error) => self.failed(error),
        }
    }
}

pub trait LoggedCommand {
    fn logged_output(&mut self, action: &str) -> io::Result<Output>;
    fn logged_status(&mut self, action: &str) -> io::Result<ExitStatus>;
}

impl LoggedCommand for Command {
    fn logged_output(&mut self, action: &str) -> io::Result<Output> {
        let log = ProcessLog::new(self, action);
        let result = self.output();
        log.result(&result, |out| out.status);
        result
    }

    fn logged_status(&mut self, action: &str) -> io::Result<ExitStatus> {
        let log = ProcessLog::new(self, action);
        let result = self.status();
        log.result(&result, |status| *status);
        result
    }
}

#[test]
fn arguments_are_counted_but_only_known_flags_and_programs_survive() {
    let line = details(
        "/private/bin/ssh",
        "verify",
        [
            "-i",
            "private-key",
            "-T",
            "user@host",
            "echo x",
            "--token=secret",
        ]
        .into_iter(),
    );
    assert_eq!(
        line,
        json!({"source":"core","command":"ssh","action":"verify","argCount":6,"flags":["-i","-T"]})
    );
    let private = details(
        "/home/name/private",
        "confidential",
        ["--token", "abc", "--password=123"].into_iter(),
    );
    assert_eq!(
        private,
        json!({"source":"core","command":"other","action":"other","argCount":3})
    );
    let npm = details(
        "npm",
        "verify",
        ["run", "test", "--", "--token", "secret", "--quiet"].into_iter(),
    );
    assert_eq!(
        npm,
        json!({"source":"core","command":"npm","action":"verify","argCount":6,"args":["run","test"]})
    );
}

#[test]
fn output_keeps_its_tail_and_accepts_more_writes_after_rotation() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("worker.log");
    let output = JobOutput::open(&path)?;
    let mut child = output.writer()?;
    child.write_all(&vec![b'X'; OUTPUT_LIMIT as usize])?;
    child.write_all(b"last line")?;
    output.trim();
    child.write_all(b" and next")?;
    drop(output);
    let bytes = std::fs::read(path)?;
    assert!(bytes.len() < OUTPUT_LIMIT as usize);
    assert!(bytes.starts_with(b"[Earlier output truncated]\n"));
    assert!(bytes.ends_with(b"last line and next"));
    Ok(())
}
