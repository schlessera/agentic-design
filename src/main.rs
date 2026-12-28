mod build_pool;
mod catalog;
mod ci;
mod container;
mod delivery;
mod hosts;
mod implementation;
mod jobs;
mod logs;
mod model;
mod network;
mod offload;
mod origin;
mod policy;
mod portable;
mod project;
mod reconcile;
mod references;
mod refresh;
mod remote_build;
mod render_pool;
mod scope;
mod server;
mod source;
mod status;
mod storage;
mod store;
mod verification;
mod workflow;
mod write_scope;

use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Write},
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const SERVICE_PROTOCOL: u64 = 1;

const HELP: &str = r#"Agentic Design
  design --version                 Print the installed release version
  design init [--global]           Choose agent skills, inspection and feedback
  design connect [t3|pi|mcp]       Connect a coding task or get MCP setup details
  design doctor [--json]           Check dependencies, skills and live connections
  design update [--global]         Refresh installed skills from this release
  design uninstall [--global]      Remove managed onboarding files and settings
  design init --help               Show selection, preview and automation flags
  design logs [--summary] [--errors]  Query local diagnostics and latency (see logs --help)
  design runtime                   Print the runtime directory
  design setup                     Install Chromium for previews and captures
  design studio                    Start a local workspace or reopen a project
  design discover CHECKOUT         Inspect framework, stories and package choices
  design new STARTER --trust [JSON]  Create a local project without Git
  design lock TASK_ID REVISION [PART]  Confirm a direction or part
  design confirm TASK_ID ACTION [JSON]  Review and confirm a canvas decision in the terminal
    decision.set, direction.unlock, reconciliation.propose, reconciliation.accept,
    host.launchPi, host.stopPi
  design apply TASK_ID PATCH_ID    Review and confirm a verified patch
  design undo TASK_ID PATCH_ID     Review and undo an applied patch
  design integrate TASK_ID [JSON]  Review optional project integration
  design ci JSON|-                 Evaluate evidence against the proposed merge
  design mcp                       Run the stdio agent interface
  design open CHECKOUT --trust [JSON]  Build the existing UI in a private copy
  design compare TASK_ID [ROUND] [--local | --worker NAME]
                                   Show labelled captures and a link to this round
  design url TASK_ID [--review REVISION_ID] [--local | --worker NAME]
                                   Link Studio with publication status on stderr.
                                   --local keeps a private one-use browser link.
  design browser TASK_ID           Open a managed Chromium window for exact captures
  design resume TASK_ID            Choose and confirm an agent for a saved task
  design offer CONNECTED_TASK_ID SAVED_TASK_ID
                                   Offer to continue work, subject to confirmation
  design call OPERATION JSON|-     Use JSON input or read stdin, print JSON output
  design server [--port PORT]      Run a central workspace on loopback
  design server --help             Pair devices, enable private HTTPS and manage updates
  design client NAME studio        Open a paired server over a local browser connection
  design client NAME mcp           Connect an agent to a paired server
  design worker NAME               Report versions and follow server updates
  design worker NAME share TASK_ID  Review a local task through the paired server
  design worker NAME builds CHECKOUT  Inspect where a project's previews build
  design serve [PORT]              Run the loopback service in the foreground
  design stop                      Stop this user's local service
  design storage                   Show the disk space each design and cache uses
  design prune                     Review and remove files that can be rebuilt
  design delete TASK_ID            Review and delete a design with all of its files

Operations
  task.bind, task.get, task.list, task.candidates, task.refresh, task.changes
  decision.set, workspace.url, workspace.embed, host.attach, host.status
  project.adapt, project.counterpart, feature.inspect, feature.borrow
  reconciliation.propose, reconciliation.inspect, reconciliation.review, reconciliation.accept
  reference.add, reference.list, reference.read, reference.use, reference.library, reference.save, reference.import
  feedback.submit, feedback.reply, round.reserve, preview.build, job.cancel
  observation.record, evidence.read, review.record
  host.connect, host.next, host.received, host.disconnect, host.offer
  project.defaults, project.discover, project.create, comparison.read, comparison.set, direction.lock, direction.unlock
  state.inventory, state.capture, state.captureBatch, state.review, state.reviewBatch
  implementation.request, implementation.reserve, implementation.repair, implementation.inspect
  implementation.cancel, implementation.resume, verification.plan, patch.cancel
  preview.capture, preview.foundations, patch.prepare
  task.list defaults to the current Git checkout. Use {"all":true} for every project.
  patch.verify, patch.inspect, delivery.record, policy.get, policy.inspect, integration.preview
  artifact.export, session.export, session.import, archive.import
  service.status, service.backup, logs.query, storage.report, storage.prune, task.delete
  Without {"confirm":true}, storage.prune and task.delete only report what they remove.

Set DESIGN_HOME for an isolated local store. Only trust checkouts whose code you
authorize to run. Delivery requires separate approval."#;

pub fn root() -> PathBuf {
    if let Some(dir) = env::var_os("DESIGN_ROOT") {
        return dir.into();
    }
    if let Ok(exe) = env::current_exe()
        && let Some(parent) = exe.parent()
    {
        for dir in [parent.join("runtime"), parent.join("../runtime")] {
            if dir.join("web/dist/index.html").is_file() {
                return dir;
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

// Node refuses TypeScript entry points inside node_modules. The npm package
// ships compiled JavaScript, while source and standalone installs use .ts.
pub fn worker(script: &str) -> PathBuf {
    let path = root().join(script);
    if !Path::new(script).is_absolute()
        && path.extension().is_some_and(|ext| ext == "ts")
        && !path.exists()
    {
        let compiled = path.with_extension("js");
        if compiled.is_file() {
            return compiled;
        }
    }
    path
}

#[derive(Deserialize)]
struct Endpoint {
    port: u16,
    token: String,
}

impl Endpoint {
    fn request(&self, op: &str, input: &Value) -> Result<Value> {
        ensure!(
            op.chars().all(|c| c.is_ascii_alphabetic() || c == '.'),
            "Invalid operation"
        );
        let agent = ureq::Agent::config_builder()
            .proxy(None)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(if op == "service.status" {
                2
            } else {
                700
            })))
            .build()
            .new_agent();
        let mut reply = agent
            .post(format!("http://127.0.0.1:{}/api/{op}", self.port))
            .header("Authorization", format!("Bearer {}", self.token))
            .header(
                "x-design-request-id",
                logs::request_id().unwrap_or_else(model::id),
            )
            .send_json(input)?;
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    id: String,
    host: String,
    session_id: String,
    mode: String,
    offered: bool,
}

impl Candidate {
    fn recipient(&self) -> String {
        let host = match self.host.as_str() {
            "pi" => "Pi",
            "t3" => "T3 Code",
            other => other,
        };
        format!(
            "{host} · session {} · {}",
            self.session_id.escape_debug(),
            self.mode
        )
    }
}

fn prompt(question: &str) -> Result<String> {
    println!("{question}");
    io::stdout().flush()?;
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    Ok(line.trim().to_owned())
}

fn resume(service: &Endpoint, task_id: &str) -> Result<()> {
    let choices: Vec<Candidate> =
        serde_json::from_value(service.request("task.candidates", &json!({"taskId":task_id}))?)?;
    if choices.is_empty() {
        println!(
            "No eligible agent is connected. Connect an agent and run design resume {task_id} again."
        );
        return Ok(());
    }
    println!("Who should continue saved task {task_id}?");
    for (index, candidate) in choices.iter().enumerate() {
        let status = if candidate.offered {
            "Offered to help"
        } else {
            "Already connected"
        };
        println!("  {}. {} · {status}", index + 1, candidate.recipient());
    }
    let choice = prompt("Enter a number or press Enter to cancel.")?;
    if choice.is_empty() {
        println!("Canceled. No agent was selected.");
        return Ok(());
    }
    let selected = choice
        .parse::<usize>()
        .ok()
        .and_then(|n| n.checked_sub(1))
        .and_then(|i| choices.get(i))
        .context("Invalid choice. No agent was selected.")?;
    let recipient = selected.recipient();
    println!(
        "Send the saved design context and unfinished feedback for task {task_id} to {recipient}?"
    );
    println!(
        "Permissions stay limited to preview and review. The reviewer makes the next decision."
    );
    if !prompt("Type yes to confirm this recipient. Anything else cancels.")?
        .eq_ignore_ascii_case("yes")
    {
        println!("Canceled. The saved task is unchanged.");
        return Ok(());
    }
    let task = service.request(
        "task.resume",
        &json!({"taskId":task_id,"candidateId":selected.id}),
    )?;
    println!(
        "Resumed task {} with {recipient}.",
        model::arg(&task, "id")?
    );
    Ok(())
}

fn running(home: &Path) -> Option<(Endpoint, Value)> {
    let ep: Endpoint = serde_json::from_slice(&fs::read(home.join("service.json")).ok()?).ok()?;
    let status = ep.request("service.status", &json!({})).ok()?;
    Some((ep, status))
}

// The endpoint is removed before the service drops its store and releases
// the single-instance lock. An immediate restart needs both to be gone.
fn shutdown_complete(home: &Path) -> io::Result<bool> {
    Ok(!home.join("service.json").try_exists()? && service_unlocked(home)?)
}

fn service_unlocked(home: &Path) -> io::Result<bool> {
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
fn drain_service(home: &Path) -> Result<Value> {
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

fn compatible_service(home: &Path) -> Result<Option<Endpoint>> {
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

fn start(home: &Path) -> Result<Endpoint> {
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

fn json_input(raw: &str) -> Result<Value> {
    Ok(if raw == "-" {
        serde_json::from_reader(io::stdin())?
    } else {
        serde_json::from_str(raw)?
    })
}

fn confirmed(action: &str) -> Result<bool> {
    let answer = prompt(&format!("{action} Type yes to confirm."))?;
    if answer.eq_ignore_ascii_case("yes") {
        Ok(true)
    } else {
        println!("Canceled.");
        Ok(false)
    }
}

fn design_home() -> Option<PathBuf> {
    env::var_os("DESIGN_HOME").map(PathBuf::from).or_else(|| {
        env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share/agentic-design"))
    })
}

fn main() -> Result<()> {
    let started = Instant::now();
    let args: Vec<_> = env::args().skip(1).collect();
    let command = args.first().map(String::as_str).unwrap_or("--help");
    let home = design_home();
    if let Some(home) = &home {
        network::dispatch(home, &args)?;
    }
    match command {
        "--help" | "-h" | "help" => {
            println!("{HELP}");
            return Ok(());
        }
        "--version" | "-V" => {
            println!("design {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        "runtime" => {
            println!("{}", root().display());
            return Ok(());
        }
        "setup" => {
            ensure!(args.len() == 1, "Usage: design setup");
            let installer = root().join("node_modules/playwright/cli.js");
            ensure!(
                installer.is_file(),
                "Missing Playwright in the design runtime"
            );
            let error = Command::new("node")
                .arg(installer)
                .args(["install", "chromium"])
                .exec();
            return Err(error).context("Start the Playwright installer with Node.js");
        }
        _ => {}
    }
    let home = home.context("Set DESIGN_HOME")?;
    if command == "__preview_needed" {
        println!("{}", container::needed(&home)?);
        return Ok(());
    }
    if command == "logs" {
        return logs::cli_query(&home, &args[1..]);
    }
    // Help, discovery and a dry run must not create a service or user profile.
    if matches!(
        command,
        "init" | "update" | "uninstall" | "doctor" | "connect"
    ) {
        let host =
            command == "connect" && matches!(args.get(1).map(String::as_str), Some("t3" | "pi"));
        if home.is_dir() {
            logs::start(&home, false);
            logs::cli(&args, started, "started");
        }
        let mut node = Command::new("node");
        node.arg("--experimental-strip-types")
            .arg(worker(if host {
                "adapters/hosts/connect.ts"
            } else {
                "scripts/onboard.ts"
            }))
            .args(&args[usize::from(host)..])
            .env("DESIGN_ROOT", std::path::absolute(root())?)
            .env("DESIGN_BIN", env::current_exe()?)
            .env("DESIGN_HOME", std::path::absolute(&home)?);
        if command == "doctor" {
            let status = running(&home).map(|(_, info)| info);
            node.env("DESIGN_SERVICE_STATUS", serde_json::to_string(&status)?);
        }
        return Err(node.exec()).context("Start Agentic Design onboarding with Node.js");
    }
    // Private application data including working snapshots, receipts and the
    // loopback API capability must never be readable by other OS users.
    unsafe {
        libc::umask(0o077);
    }
    if matches!(command, "server" | "client" | "worker")
        && (args.iter().any(|a| matches!(a.as_str(), "--help" | "-h"))
            || (command != "client"
                && matches!(
                    args.get(1).map(String::as_str),
                    Some("install" | "status" | "uninstall")
                )))
    {
        let home = home.canonicalize().or_else(|_| std::path::absolute(home))?;
        return network::run(&home, &args);
    }
    if command == "__logs" && !home.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(&home)?;
    let home = home.canonicalize()?;
    ensure!(
        home.metadata()?.permissions().mode() & 0o077 == 0,
        "Use a private DESIGN_HOME (mode 0700)"
    );
    if command == "__logs" {
        return logs::pipe(&home);
    }
    let request_id = env::var("DESIGN_REQUEST_ID")
        .ok()
        .filter(|v| logs::valid_id(v))
        .unwrap_or_else(model::id);
    logs::start(&home, command == "serve");
    let result = logs::scoped(Some(request_id), || {
        if matches!(command, "client" | "worker" | "server" | "mcp" | "serve") {
            logs::cli(&args, started, "started");
        }
        let result = run(&args, command, home);
        logs::cli(&args, started, if result.is_err() { "error" } else { "ok" });
        result
    });
    logs::flush();
    result
}

fn scope_project(op: &str, input: &mut Value) -> Result<()> {
    if matches!(op, "task.bind" | "project.create") {
        input["originThread"] = json!(env::var("T3CODE_THREAD_ID").ok());
    }
    let field = match op {
        "task.list" if input["all"] != true => "checkout",
        "project.create" => "originCheckout",
        _ => return Ok(()),
    };
    if let Some(path) = input[field].as_str() {
        input[field] = json!(Path::new(path).canonicalize()?);
    } else if let Some(root) = env::current_dir()?
        .ancestors()
        .find(|p| p.join(".git").exists())
    {
        input[field] = json!(root);
    }
    Ok(())
}

fn run(args: &[String], command: &str, home: PathBuf) -> Result<()> {
    let second = || args.get(1).context("Missing argument, see design --help");
    match command {
        "__preview_build" => return remote_build::run(&args[1..]),
        "__preview_stop" => return remote_build::stop(second()?),
        "server" | "client" | "worker" => network::run(&home, args)?,
        "serve" => {
            let port = args.get(1).map(|p| p.parse()).transpose()?.unwrap_or(0);
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .worker_threads(4)
                .build()?
                .block_on(server::serve(&home, port))?;
        }
        "stop" => {
            if let Some((_, info)) = running(&home) {
                let pid = info["pid"].as_i64().context("Missing service pid")? as i32;
                ensure!(pid > 1, "Invalid service PID");
                unsafe {
                    libc::kill(pid, libc::SIGTERM);
                }
                let since = Instant::now();
                while !shutdown_complete(&home)? {
                    ensure!(
                        since.elapsed() < Duration::from_secs(12),
                        "Service still shutting down"
                    );
                    std::thread::sleep(Duration::from_millis(30));
                }
            } else if home.join("network/switching").try_exists()? {
                ensure!(
                    service_unlocked(&home)?,
                    "Service did not respond. Retry shortly."
                );
            }
        }
        "studio" => {
            println!(
                "{}",
                start(&home)?.request("studio.url", &json!({}))?["url"]
                    .as_str()
                    .unwrap()
            );
        }
        "mcp" => {
            return Err(Command::new("node")
                .arg("--experimental-strip-types")
                .arg(worker("scripts/mcp.ts"))
                .env("DESIGN_BIN", env::current_exe()?)
                .env("DESIGN_HOME", &home)
                .exec()
                .into());
        }
        "ci" => {
            let value = json_input(second()?)?;
            let result = ci::run(&value)?;
            println!("{result}");
            ensure!(result["passed"] != false, "Outstanding design review");
        }
        "discover" => {
            let path = Path::new(second()?).canonicalize()?;
            println!("{}", project::discover(&home, &json!({"checkout":path}))?);
        }
        "new" => {
            ensure!(
                args.iter().any(|a| a == "--trust"),
                "Use design new STARTER --trust"
            );
            let mut input = if let Some(v) = args.get(3) {
                json_input(v)?
            } else {
                json!({})
            };
            input["starter"] = json!(second()?);
            input["trusted"] = json!(true);
            scope_project("project.create", &mut input)?;
            let task = start(&home)?.request("project.create", &input)?;
            println!(
                "Task {}\n{}",
                task["id"].as_str().unwrap(),
                public_link(&home, &task, task["url"].as_str().unwrap())
            );
        }
        "confirm" => {
            let key = second()?;
            let action = args.get(2).context("Supply an action. See design --help")?;
            ensure!(
                reviewer_action(action),
                "Unsupported decision. See design --help"
            );
            let mut input = args
                .get(3)
                .map_or_else(|| Ok(json!({})), |s| json_input(s))?;
            ensure!(input.is_object(), "Expected an object");
            input["taskId"] = json!(key);
            input["action"] = json!(action);
            input["confirm"] = json!(true);
            let service = start(&home)?;
            let task = service.request("task.get", &json!({"taskId":key}))?;
            println!(
                "Project {} in {}\n{}",
                task["name"], task["checkout"], input
            );
            if action == "host.launchPi" {
                println!("Pi can use its configured model and tools. Charges may apply.");
            }
            if confirmed("Confirm this decision as the reviewer?")? {
                println!("{}", service.request("reviewer.confirm", &input)?);
            }
        }
        "integrate" => {
            let service = start(&home)?;
            let mut what = if let Some(v) = args.get(2) {
                json_input(v)?
            } else {
                json!({"instructions":true})
            };
            what["taskId"] = json!(second()?);
            let plan = service.request("integration.preview", &what)?;
            println!("{}", plan["diff"].as_str().unwrap_or_default());
            if confirmed("Apply exactly these project integration changes?")? {
                what["planId"] = plan["planId"].clone();
                what["confirm"] = json!(true);
                println!("{}", service.request("integration.authorizeApply", &what)?);
            }
        }
        "apply" | "undo" | "lock" => {
            let sid = second()?;
            let key = args.get(2).context("Supply a patch or revision ID")?;
            let service = start(&home)?;
            let mut input = json!({"taskId":sid,"confirm":true});
            let (action, op) = if command == "lock" {
                let task = service.request("task.get", &input)?;
                let target = task["revisions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .rev()
                    .find(|r| r["id"] == *key || r["label"] == *key && r["superseded"] != true)
                    .context("Unknown revision")?;
                input["revisionId"] = target["id"].clone();
                if args.get(3).is_some_and(|s| s == "--if-locked") {
                    let previous = args.get(4).context("Supply a previous lock ID or none")?;
                    input["expectedLockedId"] = json!((previous != "none").then_some(previous));
                } else if let Some(region) = args.get(3) {
                    input["region"] = json!(region);
                }
                (
                    format!("Lock {} {} in task {sid}?", target["label"], target["id"]),
                    "direction.confirm",
                )
            } else {
                input["patchId"] = json!(key);
                let patch = service.request("patch.inspect", &input)?;
                println!("{}", patch["designDiff"].as_str().unwrap_or_default());
                (
                    format!("{command} patch {key} in {}?", patch["destination"]),
                    if command == "apply" {
                        "patch.authorizeApply"
                    } else {
                        "patch.authorizeUndo"
                    },
                )
            };
            if confirmed(&action)? {
                println!("{}", service.request(op, &input)?);
            }
        }
        "open" => {
            ensure!(
                args.get(2).is_some_and(|s| s == "--trust"),
                "Use design open CHECKOUT --trust to authorize native builds"
            );
            let path = Path::new(second()?).canonicalize()?;
            let mut config = if let Some(v) = args.get(3) {
                json_input(v)?
            } else {
                json!({})
            };
            config["trusted"] = json!(true);
            config["checkout"] = json!(path);
            scope_project("task.bind", &mut config)?;
            let task = start(&home)?.request("task.bind", &config)?;
            println!(
                "Task {}\n{}",
                task["id"].as_str().unwrap(),
                public_link(&home, &task, task["url"].as_str().unwrap())
            );
        }
        "compare" => {
            let service = start(&home)?;
            let task_id = second()?;
            let round = args
                .get(2)
                .filter(|s| !s.starts_with("--"))
                .map(|s| s.parse::<usize>())
                .transpose()?;
            let options = link_options(&args[2 + usize::from(round.is_some())..])?;
            let mut result =
                service.request("comparison.read", &json!({"taskId":task_id,"round":round}))?;
            let link = workspace_link(&service, &home, task_id, &options)?;
            let mut url = url::Url::parse(model::arg(&link, "url")?)?;
            url.query_pairs_mut()
                .append_pair("round", &result["round"].to_string());
            result["workspaceUrl"] = json!(url.as_str());
            result["link"] = link["link"].clone();
            println!("{result}");
        }
        "url" | "browser" => {
            let task_id = second()?;
            let service = start(&home)?;
            if command == "url" {
                let review = args.get(2).is_some_and(|arg| arg == "--review");
                let mut flags = &args[2..];
                let revision = if review {
                    let value = args.get(3).context("Use --review REVISION_ID")?;
                    ensure!(
                        value.len() == 32 && value.bytes().all(|v| v.is_ascii_hexdigit()),
                        "Use --review REVISION_ID"
                    );
                    flags = &args[4..];
                    Some(value)
                } else {
                    None
                };
                let options = link_options(flags)?;
                let link = workspace_link(&service, &home, task_id, &options)?;
                let mut url = url::Url::parse(model::arg(&link, "url")?)?;
                if let Some(revision) = revision {
                    url.query_pairs_mut()
                        .append_pair("focus", revision)
                        .append_pair("confirmLock", revision);
                }
                println!("{url}");
            } else {
                ensure!(args.len() == 2, "Use design browser TASK_ID");
                let reply = service.request("workspace.url", &json!({"taskId":task_id}))?;
                let url = model::arg(&reply, "url")?;
                use logs::process::LoggedCommand;
                let status = Command::new("node")
                    .arg("--experimental-strip-types")
                    .arg(worker("scripts/browser.ts"))
                    .arg(url)
                    .logged_status("browser")?;
                ensure!(status.success(), "Browser exited with {status}");
            }
        }
        "storage" | "prune" | "delete" => storage::cli(&start(&home)?, command, &args[1..])?,
        "resume" => {
            ensure!(args.len() == 2, "Use design resume TASK_ID");
            resume(&start(&home)?, second()?)?;
        }
        "offer" => {
            ensure!(
                args.len() == 3,
                "Use design offer CONNECTED_TASK_ID SAVED_TASK_ID"
            );
            let target = &args[2];
            let result = start(&home)?.request(
                "host.offer",
                &json!({"taskId":second()?,"targetTaskId":target}),
            )?;
            ensure!(result["status"] == "offered", "Offer was not recorded");
            println!(
                "Offer sent. Confirm on the original task with design resume {target} or in its canvas."
            );
        }
        "call" => {
            let op = second()?;
            ensure!(
                op != "task.resume",
                "Use design resume TASK_ID to choose and confirm the recipient"
            );
            ensure!(
                !matches!(
                    op.as_str(),
                    "patch.authorizeApply"
                        | "patch.authorizeUndo"
                        | "direction.confirm"
                        | "reviewer.confirm"
                        | "integration.authorizeApply"
                ),
                "Use design apply, design undo, design lock, design confirm or design integrate for explicit reviewer confirmation"
            );
            let mut input: Value = match args.get(2).map(|s| s.as_str()) {
                Some("-") => serde_json::from_reader(io::stdin())?,
                Some(text) => serde_json::from_str(text)?,
                None => json!({}),
            };
            ensure!(
                op != "task.delete" || input["confirm"] != true,
                "Use design delete TASK_ID to review and confirm the deletion"
            );
            if op == "task.bind" {
                input["checkout"] =
                    json!(Path::new(model::arg(&input, "checkout")?).canonicalize()?);
            }
            scope_project(op, &mut input)?;
            let reply = if op == "logs.query" {
                logs::query(&home, &input)?
            } else if op == "service.drain" {
                drain_service(&home)?
            } else if op == "workspace.url" {
                workspace_link(&start(&home)?, &home, model::arg(&input, "taskId")?, &input)?
            } else {
                let service = start(&home)?;
                let mut reply = service.request(op, &input)?;
                if matches!(op.as_str(), "task.bind" | "project.create")
                    && let Some(url) = reply["url"].as_str()
                    && url.starts_with("http://127.0.0.1:")
                    && url.contains("/?")
                {
                    let link = task_link(&home, &reply, url, &Value::Null);
                    reply["url"] = link["url"].clone();
                    reply["link"] = link["link"].clone();
                }
                reply
            };
            println!("{reply}");
        }
        _ => bail!("{HELP}"),
    }
    Ok(())
}

fn sharing_worker(home: &Path) -> bool {
    let Ok(entries) = fs::read_dir(home.join("network/profiles")) else {
        return false;
    };
    entries.flatten().any(|entry| {
        fs::read(entry.path())
            .ok()
            .and_then(|data| serde_json::from_slice::<Value>(&data).ok())
            .is_some_and(|p| p["device"]["role"] == "worker" && p["device"]["share"] == true)
    })
}

fn link_options(args: &[String]) -> Result<Value> {
    match args {
        [] => Ok(json!({})),
        [flag] if flag == "--local" => Ok(json!({"local":true})),
        [flag, name] if flag == "--worker" && !name.is_empty() && !name.starts_with('-') => {
            Ok(json!({"worker":name}))
        }
        _ => bail!("Use --local or --worker NAME"),
    }
}

fn workspace_link(
    service: &Endpoint,
    home: &Path,
    task_id: &str,
    options: &Value,
) -> Result<Value> {
    ensure!(
        (options.get("local").is_none() || options["local"].is_boolean())
            && (options.get("worker").is_none()
                || options["local"] != true
                    && options["worker"].as_str().is_some_and(|s| !s.is_empty())),
        "Specify local: true or a worker name"
    );
    let reply = service.request("workspace.url", &json!({"taskId":task_id}))?;
    let task = if let Some(archive) = reply.get("archive") {
        json!({"id":task_id,"archive":archive})
    } else {
        // A service from before 0.7 may still be running during an update.
        service.request("task.get", &json!({"taskId":task_id,"watch":false}))?
    };
    Ok(task_link(home, &task, model::arg(&reply, "url")?, options))
}

fn public_link(home: &Path, task: &Value, local: &str) -> String {
    task_link(home, task, local, &Value::Null)["url"]
        .as_str()
        .unwrap_or(local)
        .into()
}

fn task_link(home: &Path, task: &Value, local: &str, options: &Value) -> Value {
    let mut fallback = json!({"url":local,"link":{"status":"local"}});
    let keep = env::var("DESIGN_LOCAL_LINKS").is_ok_and(|v| !v.is_empty() && v != "0");
    let worker_name = options["worker"].as_str();
    let Some(id) = task["id"].as_str() else {
        return fallback;
    };
    if options["local"] == true
        || keep && worker_name.is_none()
        || task["archive"] == true
        || task["options"]["archive"].is_object()
        || worker_name.is_none()
            && env::var_os("DESIGN_WORKER").is_none()
            && !home.join("network/gateway.json").exists()
            && !sharing_worker(home)
    {
        return fallback;
    }
    let output = Command::new("node")
        .arg("--experimental-strip-types")
        .arg(worker("scripts/network-links.ts"))
        .arg(id)
        .args(worker_name)
        .env("DESIGN_HOME", home)
        .output();
    let reason = match output {
        Ok(out) if out.status.success() && out.stdout.trim_ascii().is_empty() => return fallback,
        Ok(out) if out.status.success() => match serde_json::from_slice::<Value>(&out.stdout) {
            Ok(result) if result["url"].is_string() => {
                if let Some(message) = result["link"]["message"].as_str() {
                    eprintln!("{message}");
                }
                return result;
            }
            _ => "Invalid Studio link response".into(),
        },
        Ok(out) => String::from_utf8_lossy(out.stderr.trim_ascii()).into_owned(),
        Err(error) => error.to_string(),
    };
    eprintln!("Kept the local link. {reason}");
    fallback["link"]["message"] = json!(reason);
    fallback
}

fn reviewer_action(action: &str) -> bool {
    matches!(
        action,
        "decision.set"
            | "direction.unlock"
            | "reconciliation.propose"
            | "reconciliation.accept"
            | "implementation.review"
            | "host.launchPi"
            | "host.stopPi"
    )
}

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
