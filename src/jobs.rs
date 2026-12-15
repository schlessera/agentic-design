use crate::logs::process::{JobOutput, LoggedCommand, ProcessLog};
use crate::{
    model::{Revision, Task, arg, id},
    source,
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fmt, fs,
    io::{Seek, Write},
    os::unix::{
        fs::FileExt,
        process::{CommandExt, ExitStatusExt},
    },
    path::Path,
    process::{Command, ExitStatus, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Jobs(Mutex<HashMap<String, (u32, bool)>>);

enum Step<'a> {
    Adapter(&'a str),
    Server(&'a crate::offload::Target),
    Capture,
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

// A catalog can exceed the OS limit for a single command-line argument.
fn render_input(folder: &Path, bytes: &[u8]) -> Result<fs::File> {
    let mut settings = tempfile::tempfile_in(folder)?;
    settings.write_all(bytes)?;
    settings.rewind()?;
    Ok(settings)
}

impl Jobs {
    pub fn shutdown(&self) {
        for (attempt, &(pid, docker)) in self.0.lock().unwrap().iter() {
            stop(pid);
            if docker {
                crate::container::stop(attempt)
            }
        }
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
            ensure!(r.status == "building", "No build to cancel");
            r.status = "interrupted".into();
            r.error = Some("Preview canceled. Retry when ready.".into());
            r.attempt.clone().context("Missing attempt")
        })?;
        if let Some(&(pid, docker)) = self.0.lock().unwrap().get(&attempt) {
            stop(pid);
            if docker {
                crate::container::stop(&attempt)
            }
        }
        Ok(json!({"status":"interrupted","attempt":attempt}))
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
        let log = folder.join("worker.log");
        let result = folder.join("result");
        let (script, execution) = match step {
            Step::Capture => ("scripts/render.ts", "native"),
            Step::Adapter(script) => (
                script,
                crate::policy::execution_for_source(store, &t.id, &folder.join("src"))?,
            ),
            Step::Server(_) => {
                crate::policy::execution_for_source(store, &t.id, &folder.join("src"))?;
                ("", "container")
            }
        };
        let remote = matches!(step, Step::Server(_));
        let docker = !remote && execution == "container";
        let mut stdin = Stdio::null();
        let mut cmd = if let Step::Server(target) = step {
            target.command(store, t, r, folder)?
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
                .arg(crate::worker(script));
            if matches!(step, Step::Capture) {
                let (settings, paths) = args.split_last().context("Missing render settings")?;
                stdin = render_input(folder, settings.as_bytes())?.into();
                cmd.args(paths).arg("-");
            } else {
                // Copies omit .git. Stop Storybook and Vue's TS service from
                // walking into an unrelated repo that contains DESIGN_HOME.
                // A tsconfig inside the copy still takes precedence.
                cmd.env("STORYBOOK_PROJECT_ROOT", folder.join("src"));
                if crate::logs::enabled() {
                    cmd.env("DESIGN_BUILD_TIMINGS", "1");
                }
                fs::write(
                    folder.join("tsconfig.json"),
                    br#"{"files":[],"include":[]}"#,
                )?;
                cmd.args(args);
            }
            cmd
        };
        let mut running = self.0.lock().unwrap();
        let current = store.get(&t.id)?;
        // A refresh stages an entire comparison before publishing any tiles.
        // Its proposed baseline ID owns all of those otherwise private builds.
        let staged = current.refresh["buildingId"] == t.revisions[0].id;
        ensure!(
            staged
                || current.revision(&r.id).is_ok_and(|rev| {
                    rev.attempt == r.attempt && rev.status == "building" && !rev.superseded
                }),
            "Build superseded"
        );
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
            Step::Server(_) => "offload",
            Step::Capture => "capture",
        };
        let (mut child, trace) = ProcessLog::new(&cmd, action)
            .task(
                &t.id,
                Some(&r.id),
                if remote { "server" } else { execution },
            )
            .spawn(&mut cmd)
            .context("Starting preview adapter")?;
        running.insert(attempt.clone(), (child.id(), docker));
        drop(running);
        let start = Instant::now();
        let (status, reason) = loop {
            if let Some(status) = child.try_wait()? {
                break (status, None);
            }
            output.trim();
            if start.elapsed() > Duration::from_secs(if remote { 690 } else { 600 }) {
                stop(child.id());
                break (child.wait()?, Some("timeout"));
            }
            std::thread::sleep(Duration::from_millis(75));
        };
        self.0.lock().unwrap().remove(attempt);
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
    ) -> Result<Value> {
        let attempt = id();
        let t = store.claimed(task, claim, Some(rid), |t| {
            let r = t.edit(rid)?;
            ensure!(
                !r.superseded && r.editable(),
                "This revision already has a build"
            );
            // An editor retry can contain new work, even after a failed
            // automatic replay. Only a source refresh can reveal before review.
            r.refreshed = false;
            r.status = "building".into();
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
                store.claimed(task, claim, Some(rid), |task| {
                    if built.build_server.is_some() {
                        ensure!(
                            task.revisions[0].id == t.revisions[0].id
                                && task.refresh["status"] != "building",
                            "Server preview is stale. The baseline changed during this build."
                        );
                    }
                    let rev = task.edit(rid)?;
                    ensure!(
                        !rev.superseded && rev.attempt == r.attempt && rev.status == "building",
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
                if r.attempt.as_ref() == Some(&attempt) && r.status == "building" {
                    Self::record_failure(r, container, e);
                }
                Ok(())
            })?;
        }
        result
    }

    pub fn record_failure(r: &mut Revision, container: bool, error: &anyhow::Error) {
        r.status = if error.is::<AdapterInterrupted>()
            || error.to_string().starts_with("Server preview")
            || (container
                && (error
                    .to_string()
                    .starts_with("Container preview unavailable")
                    || error.to_string().starts_with("Docker could not start")))
        {
            "interrupted"
        } else {
            "failed"
        }
        .into();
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
        revision.status = "building".into();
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
        let result = self.build_attempt(store, t, r, &folder, target);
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
        if folder.join("build.json").exists() {
            let _ = fs::remove_file(folder.join("build.json"));
            if result.is_err() {
                let _ = fs::remove_dir_all(folder.join("site"));
            }
        }
        // Keep only the sealed input, published site, captures and logs.
        let _ = fs::remove_dir_all(folder.join("src"));
        let _ = fs::remove_dir_all(folder.join("container-site"));
        result
    }

    fn build_attempt(
        &self,
        store: &Store,
        t: &Task,
        r: &Revision,
        folder: &Path,
        target: Option<&crate::offload::Target>,
    ) -> Result<(Revision, Value)> {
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
        source::copy_tree(&store.working_copy(t, r), &snapshot)?;
        let mut diff = None;
        if r.id != current.id {
            let path = archive.join("changes.patch");
            source::diff(&base, &snapshot, &path)?;
            diff = Some(path);
        }
        let work = folder.join("src");
        source::copy_tree(&snapshot, &work)?;
        let site = folder.join("site");
        let adapter = std::env::var("DESIGN_STORYBOOK_ADAPTER")
            .unwrap_or_else(|_| "adapters/explorers/build.ts".into());
        let step = if let Some(server) = target {
            server.check(store, t, r, &snapshot).context(
                "Server preview inputs changed. Refresh the checkout or retry the draft.",
            )?;
            Step::Server(server)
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
                &t.options.to_string(),
            ],
        )?;
        let mut result: Value = serde_json::from_slice(output.trim_ascii())?;
        if target.is_none() {
            crate::logs::process::adapter_commands(&mut result, execution, Some((&t.id, &r.id)));
        }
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
        if let Some(values) = display.as_object_mut() {
            values.retain(|key, _| matches!(key.as_str(), "width" | "height" | "theme" | "touch"));
        }
        let mut images = vec![];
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
                let capture = folder.join(if name == "component" {
                    "render.png"
                } else {
                    "screen.png"
                });
                let (rendered, _) = self.run(
                    store,
                    t,
                    r,
                    folder,
                    Step::Capture,
                    &[
                        &store.preview_url(attempt, preview),
                        as_str(&capture)?,
                        &settings.to_string(),
                    ],
                )?;
                let url = String::from_utf8(rendered)?;
                let actual = url
                    .strip_prefix(&store.preview_url(attempt, ""))
                    .context("Unexpected render origin")?;
                context["path"] = json!(route(actual)?);
                images.push((name, url, context, store.put_image(t, &fs::read(capture)?)?));
            }
        }
        if let Some(server) = target {
            server
                .check(store, t, r, &snapshot)
                .context("Server preview is stale. Refresh the checkout or retry the draft.")?;
        }
        let mut rev = r.clone();
        rev.build_server = target.map(|server| server.server.clone());
        rev.preview = Some(path.into());
        rev.screen_preview = screen.map(String::from);
        rev.explorer = result["explorer"].as_str().map(String::from);
        rev.framework = result["framework"].as_str().map(String::from);
        rev.simulated = result["simulated"] == true;
        rev.status = if r.label == "Current" {
            "ready"
        } else {
            "pending"
        }
        .into();
        let mut reply = json!({"revisionId":rev.id,"attempt":attempt,"status":rev.status,"diffPath":diff,"execution":execution});
        if let Some(server) = &rev.build_server {
            reply["buildServer"] = json!(server);
        }
        for (name, url, context, hash) in images {
            rev.observe("render", Some(hash))?;
            let obs = rev.observations.last_mut().unwrap();
            obs.context = context.as_object().cloned().unwrap_or_default();
            if name == "screen" {
                reply["screenUrl"] = json!(url);
                reply["screenObservationId"] = json!(obs.id);
                reply["screenImagePath"] = json!(store.image(t, obs)?);
            } else {
                reply["url"] = json!(url);
                reply["observationId"] = json!(obs.id);
                reply["imagePath"] = json!(store.image(t, obs)?);
            }
        }
        rev.catalog = catalog;
        rev.describe_review(&mut reply);
        Ok((rev, reply))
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
        let settings = render_input(temp.path(), &serde_json::to_vec(&rendering)?)?;
        let out = Command::new("node")
            .arg("--experimental-strip-types")
            .arg(crate::worker("scripts/render.ts"))
            .arg(&url)
            .arg(&file)
            .arg("-")
            .stdin(settings)
            .logged_output("capture")?;
        ensure!(
            out.status.success(),
            "Capture failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        if foundations {
            let details: Value = serde_json::from_slice(&fs::read(file)?)?;
            return Ok(json!({"revisionId":rid,"url":url,"view":view,"foundations":details}));
        }
        let hash = store.put_image(t, &fs::read(&file)?)?;
        let url = String::from_utf8(out.stdout)?;
        context.insert("view".into(), json!(view));
        store.update(&t.id,|task|{
            let rev=task.edit(rid)?;
            ensure!(rev.attempt==r.attempt && !rev.superseded,"The preview changed. Capture again");
            rev.observe(if case.is_some(){"render"}else{"replay"},Some(hash))?;
            let obs=rev.observations.last_mut().unwrap();
            obs.context=context;
            Ok(json!({"observationId":obs.id,"revisionId":rid,"observation":obs,"imagePath":store.image(t,obs)?,"url":url}))
        })
    }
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
