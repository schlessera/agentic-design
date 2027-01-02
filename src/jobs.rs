use crate::logs::process::{JobOutput, ProcessLog};
use crate::status::{CaseStatus, RefreshStatus, RevisionStatus};
use crate::{
    limits,
    model::{Revision, Task, arg, candidate, id},
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fmt, fs,
    os::unix::{
        fs::{DirBuilderExt, FileExt},
        process::{CommandExt, ExitStatusExt},
    },
    path::{Path, PathBuf},
    process::{Command, ExitStatus, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Jobs {
    running: Mutex<HashMap<String, (u32, bool)>>,
    renders: crate::render_pool::RenderPool,
    builds: Arc<crate::build_pool::BuildPool>,
}

enum Step<'a> {
    Adapter(&'a str),
    Server(&'a crate::offload::Target, &'a Value),
}

#[derive(Debug)]
struct AdapterInterrupted(ExitStatus);

impl fmt::Display for AdapterInterrupted {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Adapter interrupted ({}). Retry the preview.", self.0)
    }
}

fn stop(group: u32) {
    // Every adapter starts a new process group. Never signal the service's group.
    unsafe {
        libc::killpg(group as i32, libc::SIGKILL);
    }
}

impl Jobs {
    pub fn warmup(&self) {
        self.renders.warmup();
    }

    pub fn warmup_home(&self, home: &Path) {
        self.renders.set_home(home);
        self.renders.warmup();
    }

    pub fn render_pool(&self) -> &crate::render_pool::RenderPool {
        &self.renders
    }

    #[cfg_attr(test, allow(dead_code))]
    pub fn warmup_task(&self, store: &Store, task: &Task) {
        self.renders.set_home(&store.home);
        if task.baseline || task.execution == "container" || task.revisions.is_empty() {
            return;
        }
        let adapter = std::env::var("DESIGN_STORYBOOK_ADAPTER")
            .unwrap_or_else(|_| "adapters/explorers/build.ts".into());
        if adapter != "adapters/explorers/build.ts" {
            return;
        }
        let home = store.home.clone();
        let snapshot = store.snapshot(task, &task.revisions[0]);
        let task = task.clone();
        let builds = self.builds.clone();
        self.builds.spawn_warmup(move || {
            if !snapshot.is_dir() {
                return;
            }
            if !task.standalone
                && !matches!(crate::offload::target(&home, &task.checkout), Ok(None))
            {
                return;
            }
            if crate::policy::execution(&task.checkout, &task.execution).ok() != Some("native")
                || crate::policy::execution(&snapshot, "native").ok() != Some("native")
            {
                return;
            }
            let scope = crate::packages::plan(&task, &snapshot);
            let Ok(options) = build_options(&task, &snapshot, scope.as_ref()) else {
                return;
            };
            builds.warmup_cold_slot(
                &home,
                &task.checkout,
                &snapshot,
                scope.as_ref(),
                &task.story,
                &options,
            );
        });
    }

    pub fn warmup_slots(&self, store: &Store, task: &Task, count: usize) {
        self.renders.set_home(&store.home);
        if count <= 1 || task.execution == "container" || task.revisions.is_empty() {
            return;
        }
        let adapter = std::env::var("DESIGN_STORYBOOK_ADAPTER")
            .unwrap_or_else(|_| "adapters/explorers/build.ts".into());
        if adapter != "adapters/explorers/build.ts" {
            return;
        }
        let home = store.home.clone();
        let snapshot = store.snapshot(task, &task.revisions[0]);
        let task = task.clone();
        let builds = self.builds.clone();
        self.builds.spawn_warmup(move || {
            if !snapshot.is_dir() {
                return;
            }
            if !task.standalone
                && !matches!(crate::offload::target(&home, &task.checkout), Ok(None))
            {
                return;
            }
            if crate::policy::execution(&task.checkout, &task.execution).ok() != Some("native")
                || crate::policy::execution(&snapshot, "native").ok() != Some("native")
            {
                return;
            }
            let scope = crate::packages::plan(&task, &snapshot);
            let Ok(options) = build_options(&task, &snapshot, scope.as_ref()) else {
                return;
            };
            builds.warmup_slots(
                &home,
                &task.checkout,
                &snapshot,
                scope.as_ref(),
                &task.story,
                &options,
                count,
            );
        });
    }

    pub fn shutdown(&self) {
        self.renders.shutdown();
        self.builds.shutdown();
        for (attempt, &(pid, docker)) in self.running.lock().unwrap().iter() {
            stop(pid);
            if docker {
                crate::container::stop(attempt)
            }
        }
    }

    /// Only while no build is running.
    pub(crate) fn stop_idle_workers(&self) {
        self.builds.clear();
    }

    pub fn cancel(
        &self,
        store: &Store,
        task: &str,
        rid: &str,
        claim: Option<&str>,
    ) -> Result<Value> {
        let attempt = store.claimed(task, claim, Some(rid), |t| {
            let r = t.edit(rid)?;
            ensure!(r.status == RevisionStatus::Building, "No build to cancel");
            r.status = RevisionStatus::Interrupted;
            r.error = Some("Preview canceled. Retry when ready.".into());
            r.attempt.clone().context("Missing attempt")
        })?;
        self.stop_attempt(&attempt);
        Ok(json!({"status":RevisionStatus::Interrupted,"attempt":attempt}))
    }

    pub(crate) fn stop_attempt(&self, attempt: &str) {
        self.renders.cancel(attempt);
        self.builds.cancel(attempt);
        if let Some(&(pid, docker)) = self.running.lock().unwrap().get(attempt) {
            stop(pid);
            if docker {
                crate::container::stop(attempt)
            }
        }
    }

    fn verify_active(&self, store: &Store, t: &Task, r: &Revision, cases: bool) -> Result<()> {
        let active = store.inspect(&t.id, |current| {
            // A refresh stages an entire comparison before publishing any tiles.
            // Its proposed baseline ID owns all of those otherwise private builds.
            let staged = current.refresh["buildingId"] == t.revisions[0].id;
            (!cases && staged)
                || current.revision(&r.id).is_ok_and(|rev| {
                    rev.attempt == r.attempt
                        && !rev.superseded
                        && if cases {
                            rev.status == RevisionStatus::Ready
                                && (current.locked_id.as_ref() == Some(&r.id)
                                    || candidate::current(current, &r.id))
                        } else {
                            rev.status == RevisionStatus::Building
                        }
                })
        })?;
        ensure!(active, "Build superseded");
        Ok(())
    }

    fn run(
        &self,
        store: &Store,
        t: &Task,
        r: &Revision,
        folder: &Path,
        step: Step<'_>,
        args: &[&str],
    ) -> Result<(Vec<u8>, &'static str)> {
        let attempt = r.attempt.as_ref().unwrap();
        let process_key = attempt.clone();
        let log = folder.join("worker.log");
        let result = folder.join("result");
        let (script, execution) = match step {
            Step::Adapter(script) => (
                script,
                crate::policy::execution_for_source(store, &t.id, &folder.join("src"))?,
            ),
            Step::Server(..) => {
                crate::policy::execution_for_source(store, &t.id, &folder.join("src"))?;
                ("", "container")
            }
        };
        let remote = matches!(step, Step::Server(..));
        let docker = !remote && execution == "container";
        let stdin = Stdio::null();
        let mut cmd = if let Step::Server(target, options) = step {
            target.command(store, t, r, folder, options)?
        } else if docker {
            crate::container::command(folder, script, args, attempt)
                .context("Container preview unavailable. Retry with Docker ready")?
        } else {
            let mut cmd = Command::new("node");
            cmd.env_clear();
            for key in [
                "PATH",
                "HOME",
                "TMPDIR",
                "PLAYWRIGHT_BROWSERS_PATH",
                "DESIGN_STORYBOOK_TESTS",
            ] {
                if let Some(v) = std::env::var_os(key) {
                    cmd.env(key, v);
                }
            }
            cmd.arg("--experimental-strip-types")
                .arg(crate::runtime::worker(script));
            // Copies omit .git. Stop Storybook and Vue's TS service from
            // walking into an unrelated repo that contains DESIGN_HOME.
            // A tsconfig inside the copy still takes precedence.
            let compile_cache_dir = store.home.join("cache").join("node-compile-cache");
            let _ = fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&compile_cache_dir);
            let compile_cache_dir =
                std::path::absolute(&compile_cache_dir).unwrap_or(compile_cache_dir);
            cmd.env("STORYBOOK_PROJECT_ROOT", folder.join("src"))
                .env("NODE_COMPILE_CACHE", &compile_cache_dir);
            if crate::logs::enabled() {
                cmd.env("DESIGN_BUILD_TIMINGS", "1");
            }
            fs::write(
                folder.join("tsconfig.json"),
                br#"{"files":[],"include":[]}"#,
            )?;
            cmd.args(args);
            cmd
        };
        let mut running = self.running.lock().unwrap();
        self.verify_active(store, t, r, false)?;
        let output = JobOutput::open(&log)?;
        let result_file = fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&result)?;
        cmd.current_dir(folder)
            .stdin(stdin)
            .stdout(result_file.try_clone()?)
            .stderr(output.writer()?)
            .process_group(0);
        let action = match step {
            Step::Adapter(_) => "preview",
            Step::Server(..) => "offload",
        };
        let (mut child, trace) = ProcessLog::new(&cmd, action)
            .task(
                &t.id,
                Some(&r.id),
                if remote { "server" } else { execution },
            )
            .spawn(&mut cmd)
            .context("Starting preview adapter")?;
        running.insert(process_key.clone(), (child.id(), docker));
        drop(running);
        let start = Instant::now();
        let mut poll_ms = 2u64;
        let (status, reason) = loop {
            if let Some(status) = child.try_wait()? {
                break (status, None);
            }
            output.trim();
            // A server build ends itself when it stalls, but a slow upload may
            // keep moving for much longer than a build takes.
            let limit = if remote {
                limits::offload()
            } else {
                limits::build()
            };
            if start.elapsed() > limit {
                stop(child.id());
                break (child.wait()?, Some("timeout"));
            }
            std::thread::sleep(Duration::from_millis(poll_ms));
            let max_poll = if start.elapsed() < Duration::from_millis(500) {
                10
            } else {
                50
            };
            poll_ms = (poll_ms * 2).min(max_poll);
        };
        self.running.lock().unwrap().remove(&process_key);
        drop(output);
        trace.finish(Some(status), reason);
        if !status.success() && matches!(step, Step::Adapter(_)) {
            let mut buf = [0; 8192];
            if let Ok(n) = result_file.read_at(&mut buf, 0)
                && let Ok(mut report) = serde_json::from_slice(&buf[..n])
            {
                crate::logs::process::adapter_commands(
                    &mut report,
                    execution,
                    Some((&t.id, &r.id)),
                );
            }
        }
        if status.signal().is_some() {
            if docker {
                crate::container::stop(attempt)
            }
            bail!(AdapterInterrupted(status));
        }
        if remote && !status.success() {
            let message = fs::read_to_string(&log).unwrap_or_default();
            bail!(
                "Server preview failed. {}",
                message.trim().chars().take(1024).collect::<String>()
            );
        }
        ensure!(
            !docker || status.code() != Some(125),
            "Docker could not start the preview. Retry once available. See {}",
            log.display()
        );
        ensure!(
            status.success(),
            "Adapter failed ({status}). See {}",
            log.display()
        );
        if docker {
            crate::container::publish(folder)?;
        }
        Ok((fs::read(result)?, execution))
    }

    pub fn build(
        &self,
        store: &Store,
        task: &str,
        rid: &str,
        claim: Option<&str>,
        input: &Value,
    ) -> Result<Value> {
        let attempt = id();
        let t = store.claimed(task, claim, Some(rid), |t| {
            let editor = input["editorId"].as_str();
            if t.revision(rid)?.role == "implementation" {
                ensure!(
                    candidate::current(t, rid) && t.revision(rid)?.editable(),
                    "Stale or sealed implementation"
                );
                candidate::unpause(t);
                candidate::check_deadline(t)?;
                ensure!(editor.is_some(), "Provide the implementation editorId");
                t.implementation["rationale"] = json!(arg(input, "rationale")?);
            }
            let r = t.edit(rid)?;
            ensure!(editor.is_none_or(|id| id == r.working_copy.as_ref().map_or(&r.id, |d| &d.id)),
                "Obsolete editor. Use the current correction directory and editorId from round.reserve.");
            ensure!(
                !r.superseded && r.editable(),
                "This revision already has a build"
            );
            if input["requireScreen"] == true && !r.views.iter().any(|v| v == "screen") {
                r.views.push("screen".into());
            }
            // An editor retry can contain new work, even after a failed
            // automatic replay. Only a source refresh can reveal before review.
            r.refreshed = false;
            r.status = RevisionStatus::Building;
            r.error = None;
            r.attempt = Some(attempt.clone());
            Ok(t.clone())
        })?;
        let r = t.revision(rid)?;
        let target = if t.standalone {
            Ok(None)
        } else {
            crate::offload::target(&store.home, &t.checkout)
        };
        let result = target
            .context("Server preview settings are unavailable. Check the local build permission.")
            .and_then(|target| self.render(store, &t, r, target.as_ref()))
            .and_then(|(built, reply)| {
                let impact = if r.role == "implementation" {
                    Some(crate::write_scope::impact(
                        &store.snapshot(&t, &t.revisions[0]),
                        &store.snapshot(&t, &built),
                        &t.implementation["scope"],
                    )?)
                } else {
                    None
                };
                store.claimed(task, claim, Some(rid), |task| {
                    if built.build_server.is_some() {
                        ensure!(
                            task.revisions[0].id == t.revisions[0].id
                                && task.refresh.status() != Some(RefreshStatus::Building),
                            "Server preview is stale. The baseline changed during this build."
                        );
                    }
                    if task.view_settings["width"].is_null()
                        && task.view_settings["height"].is_null()
                        && let Some(viewport) = reply.get("viewport")
                    {
                        task.view_settings["width"] = viewport["width"].clone();
                        task.view_settings["height"] = viewport["height"].clone();
                    }
                    if let Some(impact) = impact {
                        ensure!(candidate::current(task, rid), "Candidate is stale");
                        let info = &mut task.implementation;
                        if impact["reviewRequired"] == true {
                            info["review"]["required"] = json!(true);
                        }
                        // Request requirements also include any contributing
                        // task's protected checks. Candidate facts cannot remove them.
                        info["privateFacts"]["impact"] = impact;
                    }
                    let rev = task.edit(rid)?;
                    ensure!(
                        !rev.superseded
                            && rev.attempt == r.attempt
                            && rev.status == RevisionStatus::Building,
                        "Obsolete attempt"
                    );
                    *rev = built;
                    Ok(reply)
                })
            });
        if let Err(e) = &result {
            store.update(task, |t| {
                let container = t.execution == "container";
                let r = t.edit(rid)?;
                if r.attempt.as_ref() == Some(&attempt) && r.status == RevisionStatus::Building {
                    Self::record_failure(r, container, e);
                }
                Ok(())
            })?;
        }
        result
    }

    pub fn record_failure(r: &mut Revision, container: bool, error: &anyhow::Error) {
        r.status = if error.is::<AdapterInterrupted>()
            || error.is::<crate::render_pool::RenderCanceled>()
            || error.is::<crate::build_pool::BuildCanceled>()
            || error.to_string().starts_with("Server preview")
            || (container
                && (error
                    .to_string()
                    .starts_with("Container preview unavailable")
                    || error.to_string().starts_with("Docker could not start")))
        {
            RevisionStatus::Interrupted
        } else {
            RevisionStatus::Failed
        };
        r.error = Some(format!("{error:#}"));
    }

    pub fn build_refresh(
        &self,
        store: &Store,
        t: &Task,
        revision: &mut Revision,
        target: Option<&crate::offload::Target>,
    ) -> Result<()> {
        revision.attempt = Some(id());
        revision.status = RevisionStatus::Building;
        *revision = self.render(store, t, revision, target)?.0;
        Ok(())
    }

    fn render(
        &self,
        store: &Store,
        t: &Task,
        r: &Revision,
        target: Option<&crate::offload::Target>,
    ) -> Result<(Revision, Value)> {
        let started = Instant::now();
        let folder = store.home.join("jobs").join(r.attempt.as_ref().unwrap());
        let mut used_warm_pool = false;
        let result = self.build_attempt(store, t, r, &folder, target, &mut used_warm_pool);
        crate::logs::record(
            "preview.render",
            json!({
                "source":"core", "taskId":t.id, "revisionId":r.id,
                "eventId":t.events.iter().find(|event| event.owns(&r.id)).map(|event| &event.id),
                "baseline": t.revisions[0].id == r.id,
                "refresh": t.refresh["buildingId"] == t.revisions[0].id,
                "durationMs":crate::logs::millis(started),
                "reason":result.as_ref().err().map(crate::logs::reason),
                "outcome":if result.is_ok() { "ok" } else { "error" }
            }),
        );
        if !used_warm_pool || result.is_err() {
            if folder.join("build.json").exists() {
                let _ = fs::remove_file(folder.join("build.json"));
                if result.is_err() {
                    let _ = fs::remove_dir_all(folder.join("site"));
                }
            }
            // Keep only the sealed input, published site, captures and logs.
            let _ = fs::remove_dir_all(folder.join("src"));
            let _ = fs::remove_dir_all(folder.join("container-site"));
        }
        if result.is_err() {
            // No evidence is published for a failed build. The editor and
            // last rejected snapshot still own the files needed for retry.
            let _ = fs::remove_dir_all(folder.join("site"));
            let _ = fs::remove_dir_all(
                store
                    .root(t)
                    .join(r.attempt.as_ref().unwrap())
                    .join("snapshot"),
            );
        }
        result
    }

    fn build_attempt(
        &self,
        store: &Store,
        t: &Task,
        r: &Revision,
        folder: &Path,
        target: Option<&crate::offload::Target>,
        used_warm_pool: &mut bool,
    ) -> Result<(Revision, Value)> {
        // Warm up Chromium immediately so browser startup overlaps with sealing,
        // diffing, validation, and preview bundling.
        self.renders.set_home(&store.home);
        self.renders.warmup();
        fs::create_dir(folder)?;
        let attempt = r.attempt.as_ref().unwrap();
        let archive = store.root(t).join(attempt);
        fs::create_dir(&archive)?;
        let snapshot = archive.join("snapshot");
        let current = &t.revisions[0];
        let base = store
            .root(t)
            .join(r.base_id.as_ref().unwrap_or(&current.id))
            .join("source");
        store.seal(t, r, &snapshot)?;
        let adapter = std::env::var("DESIGN_STORYBOOK_ADAPTER")
            .unwrap_or_else(|_| "adapters/explorers/build.ts".into());
        let check_warm_pool = target.is_none() && adapter == "adapters/explorers/build.ts";
        let plan_and_options = || -> Result<(Option<crate::scope::Scope>, Value, bool)> {
            let scope = crate::packages::plan(t, &snapshot);
            if target.is_some() {
                for previous in [
                    t.input_scope.as_ref(),
                    r.working_copy.as_ref().and_then(|c| c.scope.as_ref()),
                ]
                .into_iter()
                .flatten()
                {
                    ensure!(
                        scope.as_ref() == Some(previous),
                        "Server preview scope changed. Review dependencies and reopen with options.fullProject to send a broader project."
                    );
                }
            }
            let options = build_options(t, &snapshot, scope.as_ref())?;
            let use_warm_pool = check_warm_pool
                && crate::policy::execution_for_source(store, &t.id, &snapshot)? == "native";
            Ok((scope, options, use_warm_pool))
        };
        let (diff, scope, options, use_warm_pool) = if r.id != current.id {
            let diff_path = archive.join("changes.patch");
            let req_id = crate::logs::request_id();
            let (submodules_res, scope_val_res, diff_res, plan_res) = std::thread::scope(|s| {
                let diff_req_id = req_id.clone();
                let diff_path_ref = &diff_path;
                let base_ref = &base;
                let snapshot_ref = &snapshot;
                let diff_handle = s.spawn(move || -> Result<()> {
                    crate::logs::scoped(diff_req_id, || {
                        source::diff(base_ref, snapshot_ref, diff_path_ref)?;
                        if let Some(rejected) = &r.rejected_digest {
                            ensure!(
                                &source::digest(diff_path_ref)? != rejected,
                                "The rejected draft is unchanged. Edit the new correction directory {} before building again.",
                                store.working_copy(t, r).display()
                            );
                        }
                        Ok(())
                    })
                });
                let writable_res = if r.role == "implementation" {
                    Ok(Some(t.implementation["scope"].clone()))
                } else {
                    crate::write_scope::exploration(&base, t)
                };
                let check_submodules = || {
                    if !t.standalone {
                        source::check_submodules(&store.manifest(t), &base, &snapshot)
                    } else {
                        Ok(())
                    }
                };
                let (submodules_res, scope_val_res, plan_res) = match writable_res {
                    Ok(Some(write_scope)) => {
                        let val_req_id = req_id.clone();
                        let val_handle = s.spawn(move || -> Result<()> {
                            crate::logs::scoped(val_req_id, || {
                                crate::write_scope::validate(base_ref, snapshot_ref, &write_scope)
                            })
                        });
                        let submodules_res = check_submodules();
                        let plan_res = plan_and_options();
                        (submodules_res, val_handle.join().unwrap(), plan_res)
                    }
                    Ok(None) => (check_submodules(), Ok(()), plan_and_options()),
                    Err(err) => (check_submodules(), Err(err), plan_and_options()),
                };
                let diff_res = diff_handle.join().unwrap();
                (submodules_res, scope_val_res, diff_res, plan_res)
            });
            if let Err(err) = submodules_res {
                let _ = fs::remove_file(&diff_path);
                return Err(err);
            }
            if let Err(err) = scope_val_res {
                let _ = fs::remove_file(&diff_path);
                return Err(err);
            }
            diff_res?;
            let (scope, options, use_warm_pool) = plan_res?;
            (Some(diff_path), scope, options, use_warm_pool)
        } else {
            let (scope, options, use_warm_pool) = plan_and_options()?;
            (None, scope, options, use_warm_pool)
        };
        let site = folder.join("site");
        let (result, execution) = if use_warm_pool {
            *used_warm_pool = true;
            let ticket = self.builds.ticket(attempt);
            self.verify_active(store, t, r, false)?;
            let req = crate::build_pool::BuildRequest {
                home: &store.home,
                checkout: &t.checkout,
                task_id: &t.id,
                revision_id: &r.id,
                snapshot: &snapshot,
                scope: scope.as_ref(),
                folder,
                site: &site,
                story: &t.story,
                options: &options,
            };
            (self.builds.build(&req, &ticket)?, "native")
        } else {
            let work = folder.join("src");
            source::project(&snapshot, &work, scope.as_ref())?;
            let step = if let Some(server) = target {
                server.check(store, t, r, &snapshot).context(
                    "Server preview inputs changed. Refresh the checkout or retry the draft.",
                )?;
                Step::Server(server, &options)
            } else {
                Step::Adapter(&adapter)
            };
            let (output, execution) = self.run(
                store,
                t,
                r,
                folder,
                step,
                &[
                    as_str(&work)?,
                    as_str(&site)?,
                    &t.story,
                    &options.to_string(),
                ],
            )?;
            let mut result: Value = serde_json::from_slice(output.trim_ascii())?;
            if target.is_none() {
                crate::logs::process::adapter_commands(
                    &mut result,
                    execution,
                    Some((&t.id, &r.id)),
                );
            }
            (result, execution)
        };
        let path = route(arg(&result, "path")?)?;
        let screen = result["screenPath"]
            .as_str()
            .or_else(|| (result["explorer"] == "app").then_some(path))
            .map(route)
            .transpose()?;
        let catalog = result["catalog"].as_array().cloned().unwrap_or_default();
        for row in &catalog {
            route(arg(row, "path")?)?;
            if let Some(path) = row["screenPath"].as_str() {
                route(path)?;
            }
        }
        let step = t
            .comparison_step()
            .map(|id| {
                catalog
                    .iter()
                    .find(|row| row["id"] == id)
                    .context("No matching step in this preview")
            })
            .transpose()?;
        let component = step.and_then(|row| row["path"].as_str()).unwrap_or(path);
        let caller = match step {
            Some(row) => row["screenPath"].as_str(),
            None => screen,
        };
        if step.is_some() && (t.view == "screen" || r.views.iter().any(|v| v == "screen")) {
            ensure!(caller.is_some(), "No matching step in the screen view");
        }
        let selection = &t.view_settings["selection"];
        if selection["explorer"] == "app" {
            ensure!(
                caller.is_some(),
                "No matching app screen for this selection"
            );
        }
        let mut display = t.view_settings.clone();
        let suggested = &result["viewport"];
        let use_viewport = display["width"].is_null()
            && display["height"].is_null()
            && display["selection"].is_null()
            && ["width", "height"].iter().all(|&key| {
                suggested[key]
                    .as_u64()
                    .is_some_and(|v| (100..=4096).contains(&v))
            });
        if use_viewport {
            for key in ["width", "height"] {
                display[key] = suggested[key].clone();
            }
        }
        if let Some(values) = display.as_object_mut() {
            values.retain(|key, _| matches!(key.as_str(), "width" | "height" | "theme" | "touch"));
        }
        let mut captures = vec![];
        let mut contexts = vec![];
        for (name, preview) in [("component", Some(component)), ("screen", caller)] {
            if let Some(preview) = preview {
                let mut context = display.clone();
                context["view"] = json!(name);
                if let Some(row) = step {
                    context["story"] = row["id"].clone();
                    context["step"] = row["id"].clone();
                }
                if selection.is_object() && (selection["explorer"] == "app") == (name == "screen") {
                    context["selection"] = selection.clone();
                    if selection["story"].is_string() {
                        context["story"] = selection["story"].clone();
                    }
                }
                let mut settings = context.clone();
                if context["selection"].is_object() {
                    settings["catalog"] = json!(catalog);
                    settings["checkSelection"] = json!(r.label == "Current");
                    settings["restore"] =
                        json!(r.label == "Current" || t.view_settings["sync"] != false);
                }
                captures.push(json!({"url":store.preview_url(attempt, preview),"settings":settings,"inspect":name=="component"}));
                contexts.push((name, context));
            }
        }
        // Share browser startup, never cookies, storage or a document between views.
        let tmp = tempfile::tempdir_in(folder)?;
        self.verify_active(store, t, r, false)?;
        // When both views target the exact same URL and render settings (e.g.
        // standalone app previews), capture once and share the resulting PNG.
        let same_view_capture =
            captures.len() == 2 && captures[0]["url"] == captures[1]["url"] && {
                let render_key = |s: &Value| {
                    let mut m = s.as_object().cloned().unwrap_or_default();
                    m.remove("view");
                    m
                };
                render_key(&captures[0]["settings"]) == render_key(&captures[1]["settings"])
            };
        let batch_jobs = if same_view_capture {
            json!([captures[0]])
        } else {
            json!(captures)
        };
        let mut rows = self
            .renders
            .batch(tmp.path(), &batch_jobs, Some(attempt), &t.id, &r.id)?;
        if same_view_capture && rows.len() == 1 {
            let mut second = rows[0].clone();
            if let Some(obj) = second.as_object_mut() {
                obj.remove("features");
            }
            rows.push(second);
        }
        ensure!(rows.len() == contexts.len(), "Missing build capture");
        if let Some(server) = target {
            server
                .check(store, t, r, &snapshot)
                .context("Server preview is stale. Refresh the checkout or retry the draft.")?;
        }
        let mut rev = r.clone();
        rev.rejected_digest = None;
        rev.build_server = target.map(|server| server.server.clone());
        rev.preview = Some(path.into());
        rev.screen_preview = screen.map(String::from);
        rev.explorer = result["explorer"].as_str().map(String::from);
        rev.framework = result["framework"].as_str().map(String::from);
        rev.simulated = result["simulated"] == true;
        rev.status = if r.label == "Current" {
            RevisionStatus::Ready
        } else {
            RevisionStatus::Pending
        };
        let mut reply = json!({"revisionId":rev.id,"attempt":attempt,"status":rev.status,"diffPath":diff,"execution":execution});
        if let Some(s) = &scope {
            reply["inputScope"] = json!(s);
        }
        if use_viewport {
            reply["viewport"] = json!({"width":display["width"],"height":display["height"]});
        }
        if let Some(server) = &rev.build_server {
            reply["buildServer"] = json!(server);
        }
        let mut prepared = Vec::with_capacity(contexts.len());
        let expected_prefix = store.preview_url(attempt, "");
        for ((name, mut context), row) in contexts.into_iter().zip(rows) {
            let url = arg(&row, "url")?.to_owned();
            let actual = url
                .strip_prefix(&expected_prefix)
                .context("Unexpected render origin")?;
            context["path"] = json!(route(actual)?);
            if let Some(features) = row["features"].as_array() {
                context["features"] = json!(features);
            }
            prepared.push((name, context, url));
        }
        let stored_images: Vec<(String, PathBuf)> = if same_view_capture {
            let stored = store.put_image_from_file(t, &tmp.path().join("0.png"))?;
            vec![stored; prepared.len()]
        } else if prepared.len() > 1 {
            let tmp_dir = tmp.path();
            std::thread::scope(|s| -> Result<Vec<(String, PathBuf)>> {
                let handles: Vec<_> = (1..prepared.len())
                    .map(|index| {
                        s.spawn(move || {
                            store.put_image_from_file(t, &tmp_dir.join(format!("{index}.png")))
                        })
                    })
                    .collect();
                let mut out = Vec::with_capacity(prepared.len());
                out.push(store.put_image_from_file(t, &tmp_dir.join("0.png"))?);
                for h in handles {
                    out.push(h.join().unwrap()?);
                }
                Ok(out)
            })?
        } else {
            let mut out = Vec::with_capacity(prepared.len());
            for index in 0..prepared.len() {
                out.push(store.put_image_from_file(t, &tmp.path().join(format!("{index}.png")))?);
            }
            out
        };
        for ((name, context, url), (hash, image_path)) in prepared.into_iter().zip(stored_images) {
            rev.observe("render", Some(hash))?;
            let obs = rev.observations.last_mut().unwrap();
            obs.context = context.as_object().cloned().unwrap_or_default();
            if name == "screen" {
                reply["screenUrl"] = json!(url);
                reply["screenObservationId"] = json!(obs.id);
                reply["screenImagePath"] = json!(image_path);
            } else {
                reply["url"] = json!(url);
                reply["observationId"] = json!(obs.id);
                reply["imagePath"] = json!(image_path);
            }
        }
        rev.catalog = catalog.into();
        reply["coverage"] = t.coverage(&rev);
        rev.describe_review(&mut reply);
        Ok((rev, reply))
    }

    pub fn capture_batch(&self, store: &Store, t: &Task, input: &Value) -> Result<Value> {
        let rid = arg(input, "revisionId")?;
        let ids = input["caseIds"].as_array().context("Expected caseIds")?;
        ensure!((1..=32).contains(&ids.len()), "Select 1 to 32 cases");
        ensure!(
            input.get("includeUnchanged").is_none_or(Value::is_boolean),
            "Expected a boolean includeUnchanged setting"
        );
        let mut unique = std::collections::HashSet::new();
        let mut requests = Vec::new();
        for id in ids {
            let key = id.as_str().context("Expected case ID")?;
            ensure!(unique.insert(key), "Duplicate case in batch");
            requests.push(case_target(store, t, rid, key)?);
        }
        let rev = t.revision(rid)?;
        // Deduplicate identical (url, render settings) entries so duplicate states
        // only render once while preserving original case indices in errors.
        let mut unique_jobs: Vec<Value> = Vec::new();
        let mut dedup_index: HashMap<String, usize> = HashMap::new();
        let mut request_map: Vec<usize> = Vec::with_capacity(requests.len());
        for (orig_idx, req) in requests.iter().enumerate() {
            let mut key_settings = req["settings"].as_object().cloned().unwrap_or_default();
            key_settings.remove("caseId");
            let dedup_key =
                serde_json::to_string(&(req["url"].as_str().unwrap_or(""), &key_settings))?;
            if let Some(&u_idx) = dedup_index.get(&dedup_key) {
                request_map.push(u_idx);
            } else {
                let u_idx = unique_jobs.len();
                dedup_index.insert(dedup_key, u_idx);
                request_map.push(u_idx);
                let mut job = req.clone();
                job["index"] = json!(orig_idx);
                unique_jobs.push(job);
            }
        }
        let temp = tempfile::tempdir_in(&store.home)?;
        let folder = temp.path();
        self.verify_active(store, t, rev, true)?;
        self.renders.set_home(&store.home);
        let rendered = self
            .renders
            .batch(folder, &json!(unique_jobs), None, &t.id, &rev.id)
            .map_err(|e| {
                anyhow::anyhow!(
                    "Case capture failed. {}",
                    e.to_string().trim().chars().take(1024).collect::<String>()
                )
            })?;
        ensure!(rendered.len() == unique_jobs.len(), "Missing batch capture");

        // Stage content-addressed PNGs before acquiring the writer lock.
        // A stale case or failed replay cannot commit a partial board.
        let expected_prefix = store.preview_url(rev.attempt.as_ref().unwrap(), "");
        let store_one = |index: usize, row: &Value| -> Result<(String, PathBuf, usize)> {
            ensure!(
                arg(row, "url")?.starts_with(&expected_prefix),
                "Unexpected render origin"
            );
            store.put_image_from_file_sized(t, &folder.join(format!("{index}.png")))
        };
        let unique_captures: Vec<(String, PathBuf, usize)> = if rendered.len() >= 2 {
            let store_one = &store_one;
            std::thread::scope(|s| -> Result<Vec<(String, PathBuf, usize)>> {
                let handles: Vec<_> = rendered
                    .iter()
                    .enumerate()
                    .skip(1)
                    .map(|(index, row)| s.spawn(move || store_one(index, row)))
                    .collect();
                let mut out = Vec::with_capacity(rendered.len());
                out.push(store_one(0, &rendered[0])?);
                for h in handles {
                    out.push(h.join().unwrap()?);
                }
                Ok(out)
            })?
        } else {
            rendered
                .iter()
                .enumerate()
                .map(|(index, row)| store_one(index, row))
                .collect::<Result<Vec<_>>>()?
        };
        let captures: Vec<(String, PathBuf, usize)> = request_map
            .into_iter()
            .map(|u_idx| unique_captures[u_idx].clone())
            .collect();
        store.claimed(&t.id, input["claimId"].as_str(), None, |task| {
            let board = crate::implementation::review_target(store, task, rid)?;
            let mut results = Vec::new();
            let mut images = HashMap::new();
            let mut remaining = 8 * 1024 * 1024;
            for ((case_id, request), (hash, path, size)) in ids.iter().zip(requests).zip(captures) {
                let key = case_id.as_str().unwrap();
                ensure!(
                    case_target(store, &board, rid, key)? == request,
                    "The case changed. Capture again"
                );
                let context = request["settings"].as_object().unwrap();
                let mut row = json!({"caseId":key,"change":"new"});
                if let Some(prior) = previous_render(&board, key, context) {
                    row["previousObservationId"] = json!(prior.id);
                    row["change"] = json!(if prior.hash.as_ref() == Some(&hash) {
                        "unchanged"
                    } else {
                        "changed"
                    });
                }
                let r = task.edit(rid)?;
                let obs = r.observe("render", Some(hash.clone()))?;
                r.observations.last_mut().unwrap().context = context.clone();
                row["observationId"] = json!(obs.id);
                if row["change"] != "unchanged" || input["includeUnchanged"] == true {
                    if let Some(first) = images.get(&hash) {
                        row["sameImageAs"] = json!(first);
                    } else {
                        if size <= remaining {
                            remaining -= size;
                            row["imagePath"] = json!(path);
                        } else {
                            row["fetchImage"] = json!(true);
                        }
                        images.insert(hash, key);
                    }
                }
                results.push(row);
            }
            Ok(json!({"revisionId":rid,"results":results}))
        })
    }

    pub fn capture(
        &self,
        store: &Store,
        t: &Task,
        input: &Value,
        foundations: bool,
    ) -> Result<Value> {
        let case = t
            .cases
            .iter()
            .find(|c| Some(c.id.as_str()) == input["caseId"].as_str());
        let rid = input["revisionId"]
            .as_str()
            .or_else(|| case?.revision_id.as_deref())
            .context("Choose a revision or case")?;
        let r = t.revision(rid)?;
        let attempt = r.attempt.as_deref().context("No active preview")?;
        let mut context = crate::store::observation_context(t, rid, input)?;
        if case.is_none() {
            if input.get("step").is_none()
                && let Some(step) = t.comparison_step()
            {
                context.insert("step".into(), json!(step));
            }
            for field in ["width", "height", "theme"] {
                if input.get(field).is_none() && !t.view_settings[field].is_null() {
                    context.insert(field.into(), t.view_settings[field].clone());
                }
            }
        }
        let view = context
            .get("view")
            .and_then(Value::as_str)
            .unwrap_or(if case.is_none() { &t.view } else { "component" })
            .to_owned();
        ensure!(
            matches!(view.as_str(), "component" | "screen"),
            "Unknown capture view"
        );
        let route = if let Some(step) = context
            .get("step")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            ensure!(case.is_none(), "Use a case or a step for capture");
            let row = r
                .catalog
                .iter()
                .find(|row| row["id"] == step)
                .context("No matching step in this preview")?;
            let path = row[if view == "screen" {
                "screenPath"
            } else {
                "path"
            }]
            .as_str()
            .context("No matching step in this view")?;
            context.insert("story".into(), row["id"].clone());
            path
        } else {
            r.route(
                &view,
                case.and_then(|c| c.story.as_deref())
                    .filter(|s| *s != t.story),
            )
            .context("No matching case in this preview")?
        };
        let url = store.preview_url(attempt, route);
        let temp = tempfile::tempdir_in(&store.home)?;
        let file = temp.path().join(if foundations {
            "foundations.json"
        } else {
            "capture.png"
        });
        if foundations {
            context.insert("foundations".into(), json!(true));
        }
        if case.is_none()
            && input.get("step").is_none()
            && t.view_settings["selection"].is_object()
            && (t.view_settings["selection"]["explorer"] == "app") == (view == "screen")
        {
            context.insert("selection".into(), t.view_settings["selection"].clone());
        }
        let mut rendering = context.clone();
        if rendering.contains_key("selection") {
            rendering.insert("catalog".into(), json!(r.catalog));
            rendering.insert("checkSelection".into(), json!(r.label == "Current"));
            rendering.insert(
                "restore".into(),
                json!(r.label == "Current" || t.view_settings["sync"] != false),
            );
        }
        self.renders.set_home(&store.home);
        let url = self
            .renders
            .single(&url, &file, &Value::Object(rendering), &t.id, rid)
            .map_err(|e| anyhow::anyhow!("Capture failed: {e}"))?;
        if foundations {
            let details: Value = serde_json::from_slice(&fs::read(file)?)?;
            return Ok(json!({"revisionId":rid,"url":url,"view":view,"foundations":details}));
        }
        let (hash, image_path) = store.put_image_from_file(t, &file)?;
        context.insert("view".into(), json!(view));
        store.claimed(&t.id,input["claimId"].as_str(),None,|task|{
            if let Some(case) = case {
                let current = crate::implementation::review_target(store,task,rid)?;
                ensure!(case_target(store,t,rid,&case.id)? == case_target(store,&current,rid,&case.id)?,
                        "Case changed during capture. Capture again");
            }
            let rev=task.edit(rid)?;
            ensure!(rev.attempt==r.attempt && !rev.superseded,"The preview changed. Capture again");
            rev.observe(if case.is_some(){"render"}else{"replay"},Some(hash))?;
            let obs=rev.observations.last_mut().unwrap();
            obs.context=context;
            let mut result = json!({"observationId":obs.id,"revisionId":rid,"observation":obs,"imagePath":image_path,"url":url});
            if obs.kind == "replay" {
                result["eligibleForReview"] = json!(false);
            }
            Ok(result)
        })
    }
}

fn case_target(store: &Store, t: &Task, rid: &str, key: &str) -> Result<Value> {
    let r = t.revision(rid)?;
    ensure!(
        t.locked_id.as_deref() == Some(rid) && !r.superseded && r.status == RevisionStatus::Ready,
        "Select the current locked revision"
    );
    let attempt = r.attempt.as_deref().context("No active preview")?;
    let mut context = crate::store::observation_context(t, rid, &json!({"caseId":key}))?;
    let view = context
        .entry("view")
        .or_insert(json!("component"))
        .as_str()
        .context("Unknown view")?
        .to_owned();
    let story = context
        .get("story")
        .and_then(Value::as_str)
        .filter(|name| *name != t.story);
    let path = r
        .route(&view, story)
        .context("No matching case in this preview")?;
    Ok(json!({"url":store.preview_url(attempt,path), "settings":context}))
}

fn previous_render<'a>(
    task: &'a Task,
    key: &str,
    context: &serde_json::Map<String, Value>,
) -> Option<&'a crate::model::Observation> {
    let case = task.cases.iter().find(|case| case.id == key)?;
    let id = match case.status {
        CaseStatus::Ready => case.observation_id.as_ref()?,
        CaseStatus::Pending => case.previous_observation_id.as_ref()?,
        _ => return None,
    };
    task.revisions
        .iter()
        .rev()
        .flat_map(|r| &r.observations)
        .find(|obs| {
            &obs.id == id && obs.kind == "render" && obs.hash.is_some() && &obs.context == context
        })
}

fn build_options(t: &Task, snapshot: &Path, scope: Option<&crate::scope::Scope>) -> Result<Value> {
    let mut options = Value::Object(t.options.as_object().cloned().unwrap_or_default());
    for name in [
        "writeScope",
        "workspaceFilters",
        "staticPackage",
        "previewSettings",
    ] {
        options.as_object_mut().unwrap().remove(name);
    }
    let settings = crate::packages::preview(snapshot)?;
    if !settings.is_null() {
        options["previewSettings"] = settings;
    }
    if scope.is_some_and(|s| s.kind == crate::scope::Kind::Static) {
        options["staticPackage"] = json!(true);
    }
    if let Some(s) = scope
        && !s.filters.is_empty()
    {
        options["workspaceFilters"] = json!(s.filters);
    }
    Ok(options)
}

fn route(path: &str) -> Result<&str> {
    ensure!(
        path.starts_with('/')
            && !path.starts_with("//")
            && !path.contains(['\\', '\r', '\n'])
            && !path.contains(".."),
        "Invalid explorer route"
    );
    Ok(path)
}

fn as_str(p: &Path) -> Result<&str> {
    p.to_str().context("Preview paths must use UTF-8")
}
