//! A build sees only its disposable source and an unpublished output directory.
//! A project check receives only its isolated source, including files installed
//! by earlier checks in the same verification run.
use crate::logs::process::{LoggedCommand, ProcessLog};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags};
use std::{
    env, fs,
    io::{ErrorKind, Read, Seek},
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

const IMAGE: &str = "agentic-design-preview:2";
const ADAPTER: &str = "adapters/explorers/build.ts";
const OUTPUT: &str = "container-site";
const RECEIPT: &str = concat!(env!("CARGO_PKG_VERSION"), ".json");

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ImageReceipt {
    digest: String,
    id: String,
}

fn image_dir(home: &Path) -> Result<PathBuf> {
    let network = home.join("network");
    let images = network.join("preview-images");
    for path in [&network, &images] {
        let stat = match fs::symlink_metadata(path) {
            Ok(stat) => stat,
            Err(e) if e.kind() == ErrorKind::NotFound => break,
            Err(e) => return Err(e.into()),
        };
        ensure!(
            stat.is_dir() && stat.uid() == unsafe { libc::geteuid() } && stat.mode() & 0o077 == 0,
            "Expected private preview image directories"
        );
    }
    Ok(images)
}

fn image_file(path: &Path, create: bool) -> Result<Option<fs::File>> {
    let file = match fs::OpenOptions::new()
        .read(true)
        .write(create)
        .create(create)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if !create && e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let stat = file.metadata()?;
    ensure!(
        stat.is_file()
            && stat.uid() == unsafe { libc::geteuid() }
            && stat.mode() & 0o077 == 0
            && stat.nlink() == 1
            && stat.len() <= 4096,
        "Expected a private preview image record"
    );
    Ok(Some(file))
}

// Older installations have no usage marker. Read the stored JSON directly
// without starting a service or migrating tasks to this release's schema.
pub(crate) fn needed(home: &Path) -> Result<bool> {
    if image_file(&image_dir(home)?.join("used"), false)?.is_some() {
        return Ok(true);
    }
    let path = home.join("design.sqlite");
    let stat = match fs::symlink_metadata(&path) {
        Ok(stat) => stat,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    ensure!(stat.is_file(), "Expected a local task database");
    let mut uri = url::Url::from_file_path(path.canonicalize()?)
        .map_err(|_| anyhow::anyhow!("Invalid task database path"))?;
    // A read-only connection can still create journal files on a closed WAL
    // database. Use the existing WAL when the service is running.
    if !home.join("design.sqlite-wal").try_exists()? {
        uri.set_query(Some("immutable=1"));
    }
    let db = Connection::open_with_flags(
        uri.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    Ok(db.query_row(
        "SELECT EXISTS (
            SELECT 1 FROM tasks AS t, json_each(t.state, '$.revisions') AS rev
            WHERE json_extract(t.state, '$.execution') = 'container'
              AND json_extract(rev.value, '$.attempt') IS NOT NULL
              AND json_extract(rev.value, '$.buildServer') IS NULL
              AND (json_extract(rev.value, '$.preview') IS NOT NULL
                   OR json_extract(rev.value, '$.status') IN ('ready','pending'))
        )",
        [],
        |row| row.get(0),
    )?)
}

fn resolve_image(
    home: &Path,
    server: bool,
    inspect: impl FnOnce(&str, &str) -> Result<Option<String>>,
) -> Result<String> {
    let dir = image_dir(home)?;
    let image = if let Some(file) = image_file(&dir.join(RECEIPT), false)? {
        let receipt: ImageReceipt =
            serde_json::from_reader(file.take(4097)).context("Invalid preview image receipt")?;
        let hash =
            |s: &str| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        ensure!(
            hash(&receipt.digest) && receipt.id.strip_prefix("sha256:").is_some_and(hash),
            "Invalid preview image receipt"
        );
        let format = r#"{{.Id}} {{index .Config.Labels "org.agentic-design.inputs"}}"#;
        let actual =
            inspect(&receipt.id, format)?.context("Managed Docker preview image is missing")?;
        ensure!(
            actual == format!("{} {}", receipt.id, receipt.digest),
            "Docker preview image does not match the managed release"
        );
        receipt.id
    } else {
        ensure!(
            image_file(&dir.join("required"), false)?.is_none(),
            "Missing managed Docker preview image for this release"
        );
        inspect(IMAGE, "{{.Id}}")?.with_context(|| format!(
            "Build the local preview image with docker build -f packaging/container/Dockerfile -t {IMAGE} ."
        ))?
    };
    if !server {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        image_file(&dir.join("used"), true)?;
    }
    Ok(image)
}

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
        script == ADAPTER || Path::new(script) == crate::runtime::root().join(ADAPTER),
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
    let home = crate::runtime::design_home().context("Set DESIGN_HOME")?;
    // Older client-only sync commands activate a release and exit. There is
    // no follower to prepare its image until a local Docker job is requested.
    let dir = image_dir(&home)?;
    if !dir.join(RECEIPT).try_exists()?
        && fs::read_to_string(home.join("network/active"))
            .is_ok_and(|v| v.trim() == env!("CARGO_PKG_VERSION"))
    {
        ensure!(!server, "Waiting for the managed preview image");
        let status = Command::new("node")
            .arg("--experimental-strip-types")
            .arg(crate::runtime::worker("scripts/network.ts"))
            .arg("__preview")
            .env("DESIGN_HOME", &home)
            .env("DESIGN_ROOT", crate::runtime::root())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .status()?;
        ensure!(status.success(), "Cannot prepare the managed preview image");
    }
    let image = resolve_image(&home, server, |id, format| {
        let out = query(&["image", "inspect", "--format", format, id], server)?;
        Ok(out
            .status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned()))
    })?;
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
    cmd.arg(image);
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn detects_local_builds_on_older_releases_without_migrating_tasks() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().join("older release #1");
        assert!(!needed(&home)?);
        assert!(!home.exists());
        fs::create_dir(&home)?;
        let db = Connection::open(home.join("design.sqlite"))?;
        db.execute_batch(
            r#"PRAGMA journal_mode=WAL;
               CREATE TABLE tasks(id TEXT PRIMARY KEY, state TEXT NOT NULL);
               INSERT INTO tasks VALUES
               ('native','{"execution":"native","revisions":[{"attempt":"a","status":"ready"}]}'),
               ('failed','{"execution":"container","revisions":[{"attempt":"b","status":"interrupted"}]}'),
               ('remote','{"execution":"container","revisions":[{"attempt":"c","preview":"/index.html","buildServer":"central"}]}');"#,
        )?;
        assert!(!needed(&home)?);
        db.execute_batch(
            r#"INSERT INTO tasks VALUES ('legacy',
               '{"execution":"container","revisions":[{"attempt":null},{"attempt":"d","preview":"/index.html","status":"pending"}]}');"#,
        )?;
        assert!(needed(&home)?);
        drop(db);
        let before = fs::read(home.join("design.sqlite"))?;
        assert!(needed(&home)?);
        assert_eq!(before, fs::read(home.join("design.sqlite"))?);
        assert_eq!(fs::read_dir(&home)?.count(), 1);
        Ok(())
    }

    #[test]
    fn pins_managed_images_and_remembers_only_local_use() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path();
        let dir = image_dir(home)?;
        let id = "sha256:".to_owned() + &"a".repeat(64);
        let digest = "b".repeat(64);
        let inspect = |reference: &str, format: &str| {
            assert_eq!(reference, id);
            assert!(format.contains("org.agentic-design.inputs"));
            Ok(Some(format!("{id} {digest}")))
        };
        assert_eq!(
            resolve_image(home, true, |reference, format| {
                assert_eq!((reference, format), (IMAGE, "{{.Id}}"));
                Ok(Some(id.clone()))
            })?,
            id
        );
        assert!(!dir.exists());
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        image_file(&dir.join("required"), true)?;
        assert!(resolve_image(home, false, |_, _| unreachable!()).is_err());
        image_file(&dir.join(RECEIPT), true)?;
        fs::write(
            dir.join(RECEIPT),
            serde_json::json!({"digest":digest,"id":id}).to_string(),
        )?;
        assert!(resolve_image(home, false, |_, _| Ok(None)).is_err());
        assert!(
            resolve_image(home, false, |_, _| Ok(Some(format!(
                "{id} {}",
                "c".repeat(64)
            ))))
            .is_err()
        );
        assert!(
            resolve_image(home, false, |_, _| Ok(Some(format!(
                "sha256:{digest} {digest}"
            ))))
            .is_err()
        );
        assert_eq!(resolve_image(home, true, inspect)?, id);
        assert!(!needed(home)?);
        assert_eq!(resolve_image(home, false, inspect)?, id);
        assert!(needed(home)?);
        assert_eq!(fs::metadata(dir.join("used"))?.len(), 0);
        Ok(())
    }

    #[test]
    fn never_falls_back_to_the_manual_image_on_unsafe_receipts() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path();
        let dir = image_dir(home)?;
        let receipt = dir.join(RECEIPT);
        let rejected = || assert!(resolve_image(home, false, |_, _| unreachable!()).is_err());
        assert!(resolve_image(home, false, |_, _| Ok(None)).is_err());
        assert!(!needed(home)?);
        resolve_image(home, false, |_, _| Ok(Some("legacy".into())))?;
        assert!(needed(home)?);
        image_file(&receipt, true)?;
        fs::write(&receipt, r#"{"digest":"abc","id":"latest"}"#)?;
        rejected();
        fs::set_permissions(&receipt, fs::Permissions::from_mode(0o644))?;
        assert!(image_file(&receipt, false).is_err());
        fs::remove_file(&receipt)?;
        symlink("missing", &receipt)?;
        rejected();
        fs::rename(&dir, home.join("moved"))?;
        symlink(home.join("moved"), &dir)?;
        rejected();
        Ok(())
    }
}
