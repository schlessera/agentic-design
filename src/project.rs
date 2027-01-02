use crate::logs::process::LoggedCommand;
use crate::status::{CheckStatus, ImplementationStatus, PatchStatus};
use crate::{
    checkout, freshness,
    model::{Revision, Task, arg, id},
    origin, packages, policy, source,
    store::Store,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, path::Path, process::Command};

pub fn discover(home: &Path, input: &Value) -> Result<Value> {
    let root = Path::new(arg(input, "checkout")?).canonicalize()?;
    let mut discovery = crate::discover::discover(&root).context("Discovery failed")?;
    discovery["containerRequired"] =
        json!(crate::policy::execution(&root, "native")? == "container");
    crate::offload::describe(home, &root, &mut discovery)?;
    Ok(discovery)
}

pub fn defaults(store: &Store) -> Result<Value> {
    let settings = crate::policy::settings(&store.home, "settings.json")?;
    let project = &settings["newProject"];
    ensure!(
        project.is_null() || project.is_object(),
        "Expected newProject settings"
    );
    let starter = project["starter"].as_str().unwrap_or("vue");
    let explorer = project["explorer"].as_str().unwrap_or("app");
    let execution = project["execution"].as_str().unwrap_or("native");
    ensure!(
        matches!(
            starter,
            "static" | "react" | "react-ui-sdk" | "vue" | "vue-ui-sdk"
        ),
        "Unknown configured starter"
    );
    ensure!(
        matches!(explorer, "app" | "histoire" | "storybook")
            && (starter != "static" || explorer == "app"),
        "Incompatible default explorer for starter"
    );
    ensure!(
        matches!(execution, "native" | "container"),
        "Unknown default build environment"
    );
    Ok(json!({"starter":starter,"explorer":explorer,"execution":execution}))
}

pub fn create(store: &Store, input: &Value) -> Result<Value> {
    ensure!(input["trusted"] == true, "Confirm project execution first");
    let defaults = defaults(store)?;
    let starter = input["starter"]
        .as_str()
        .filter(|s| *s != "default")
        .unwrap_or(arg(&defaults, "starter")?);
    ensure!(
        matches!(
            starter,
            "static" | "react" | "react-ui-sdk" | "vue" | "vue-ui-sdk"
        ) || input["template"].is_string(),
        "Unknown starter"
    );
    let project = store.home.join("projects").join(id());
    fs::create_dir_all(&project)?;
    let dir = project.join("source");
    let mut options = input["options"].as_object().cloned().unwrap_or_default();
    if !input["template"].is_string() {
        let explorer = if starter == "static" {
            json!("app")
        } else {
            defaults["explorer"].clone()
        };
        options.entry("explorer").or_insert(explorer);
        options.insert("starter".into(), json!(starter));
    }
    if let Some(title) = input["name"].as_str() {
        options.insert("title".into(), json!(title));
    }
    if let Some(template) = input["template"].as_str() {
        ensure!(
            !template.starts_with('-')
                && (Path::new(template).is_absolute() || template.starts_with("https://")),
            "Use an absolute local path or HTTPS Git template"
        );
        let tmp = tempfile::tempdir_in(&project)?;
        let dest = tmp.path().join("template");
        let out = Command::new("git")
            .args(["clone", "--depth=1", "--no-local", "--", template])
            .arg(&dest)
            .env("GIT_TERMINAL_PROMPT", "0")
            .logged_output("clone")?;
        ensure!(out.status.success(), "Cannot clone the requested template");
        crate::source::capture(&dest, &dir)?;
    } else {
        let out = Command::new("node")
            .arg("--experimental-strip-types")
            .arg(crate::runtime::worker("starters/create.ts"))
            .arg(&dir)
            .arg(starter)
            .arg(serde_json::to_string(&options)?)
            .logged_output("starter")
            .context("Start project generator")?;
        ensure!(
            out.status.success(),
            "Cannot create starter: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    let mut config = input.clone();
    config["standalone"] = json!(true);
    config["options"] = json!(options);
    if config["execution"].is_null() {
        config["execution"] = defaults["execution"].clone();
    }
    config["checkout"] = json!(dir);
    config["baseline"] = json!(input["baseline"] == true);
    if config["story"].is_null() {
        config["story"] = json!("auto");
    }
    Ok(config)
}

/// Open a design task for a trusted checkout and capture its source.
pub fn open(store: &Store, input: &Value, thread: Option<&str>) -> Result<Task> {
    ensure!(
        input["trusted"] == true,
        "Project execution requires explicit trust"
    );
    let checkout = Path::new(arg(input, "checkout")?).canonicalize()?;
    let mut config = input.clone();
    let automation = policy::resolve(&store.home, &checkout, input)?;
    config["policy"] = automation["delegationPolicy"].clone();
    let mut t = Task::new(&config, checkout, String::new(), String::new())?;
    t.auto_origin = thread.and_then(|id| origin::binding(&store.home, &t, id));
    t.execution = policy::execution(&t.checkout, &t.execution)?.into();
    t.automation = automation;
    let dir = store.root(&t);
    fs::create_dir(&dir)?;
    let rev = dir.join(&t.revisions[0].id);
    fs::create_dir(&rev)?;
    if t.standalone {
        source::copy_tree(&t.checkout, &rev.join("source"))?;
        t.head = "standalone".into();
        store.insert(&t)?;
        return Ok(t);
    }
    let source_dir = rev.join("source");
    let captured = match source::capture_unverified(&t.checkout, &source_dir) {
        Ok(c) => c,
        Err(error) => {
            let _ = fs::remove_dir_all(dir);
            return Err(error);
        }
    };
    let manifest_path = dir.join("manifest.json");
    let req_id = crate::logs::request_id();
    let (verify_res, prep_res) = std::thread::scope(|s| {
        let checkout_ref = &t.checkout;
        let source_ref = &source_dir;
        let manifest_path_ref = &manifest_path;
        let manifest_ref = &captured.manifest;
        let fast_branch = captured.branch.clone();
        let req_m = req_id.clone();
        let mut t_for_scope = t.clone();
        let prep_handle = s.spawn(
            move || -> Result<(Vec<u8>, Option<crate::scope::Scope>, Value, String)> {
                crate::logs::scoped(req_m, || {
                    let manifest_bytes = serde_json::to_vec(manifest_ref)?;
                    fs::write(manifest_path_ref, &manifest_bytes)?;
                    let scope = packages::initial(&mut t_for_scope, source_ref, manifest_ref);
                    let branch = match fast_branch {
                        Some(b) => b,
                        None => checkout::branch(checkout_ref)?,
                    };
                    Ok((manifest_bytes, scope, t_for_scope.options, branch))
                })
            },
        );
        let verify_res = source::verify_captured(checkout_ref, &captured);
        (verify_res, prep_handle.join().unwrap())
    });
    let freshness_seed = match verify_res {
        Ok(seed) => seed,
        Err(error) => {
            let _ = fs::remove_dir_all(dir);
            return Err(error);
        }
    };
    let (manifest_bytes, scope, updated_options, branch) = match prep_res {
        Ok(v) => v,
        Err(error) => {
            let _ = fs::remove_dir_all(dir);
            return Err(error);
        }
    };
    t.options = updated_options;
    t.input_scope = scope;
    t.head = captured.manifest.head;
    t.branch = branch;
    t.index = captured.manifest.index;
    store.insert(&t)?;
    if let Some(seed) = freshness_seed {
        freshness::seed_clean(
            &t.checkout,
            store.manifest(&t),
            &t.branch,
            manifest_bytes,
            seed,
        );
    }
    Ok(t)
}

/// An adaptation starts with an independent checkout capture and fresh authority.
/// The original remains runnable, even if a build or delivery is interrupted.
pub fn adapt(store: &Store, original: &Task, input: &Value, private: bool) -> Result<Task> {
    ensure!(
        original.standalone && original.integration["active"] != true,
        "Choose a standalone project with no active checkout"
    );
    let source = original
        .locked_id
        .as_deref()
        .context("Lock the standalone direction first")?;
    let lock = fs::File::create(store.root(original).join("adapt.lock"))?;
    fs2::FileExt::lock_exclusive(&lock)?;
    let live = store.get(&original.id)?;
    ensure!(
        live.locked_id == original.locked_id && live.integration["active"] != true,
        "The original project changed"
    );
    ensure!(
        live.integration["revisionId"] != source || !live.integration["targetTaskId"].is_string(),
        "This direction already has an adaptation. Open it with project.counterpart."
    );
    let revision = original.revision(source)?;
    ensure!(
        revision.visible() && revision.review.is_some(),
        "Review the original direction first"
    );
    let mut config = json!({
        "name":original.name,"checkout":arg(input,"checkout")?,"trusted":input["trusted"],
        "options":input["options"],"execution":input["execution"].as_str().unwrap_or(&original.execution),
        "story":input["story"].as_str().unwrap_or("auto"),
        "view":original.view,"count":1,
        "brief":format!("Adapt {} of {} to this checkout. Use its components, tokens and required libraries. Compare each state to the original, explain differences and any proposed shared extensions, and include the app, relevant stories and tests. Preserve required behavior. Ask about unresolved consequences.", revision.label,original.name)
    });
    if private {
        for key in [
            "host",
            "mode",
            "marker",
            "sessionId",
            "policy",
            "delegate",
            "limits",
        ] {
            if let Some(value) = input.get(key) {
                config[key] = value.clone()
            }
        }
    }
    let task = open(store, &config, None)?;
    store.update_pair(&original.id, &task.id, |a, b| {
        ensure!(
            a.locked_id == original.locked_id && a.integration["active"] != true,
            "The original project changed"
        );
        b.view_settings = a.view_settings.clone();
        b.integration =
            json!({"sourceTaskId":a.id,"revisionId":source,"active":false,"cases":a.cases});
        a.integration = json!({"targetTaskId":b.id,"revisionId":source,"active":false});
        Ok(b.clone())
    })
}

pub fn counterpart(task: &Task) -> Result<&str> {
    task.integration["sourceTaskId"]
        .as_str()
        .or(task.integration["targetTaskId"].as_str())
        .context("No linked project")
}

fn original_view(
    store: &Store,
    source: &Task,
    revision: &Revision,
    integration: &Value,
    private: bool,
) -> Result<Value> {
    let attempt = revision.attempt.as_deref().context("No original preview")?;
    let mut cases = integration["cases"].clone();
    if let Some(rows) = cases.as_array_mut() {
        for c in rows {
            if let Some(path) = revision.route(
                c["view"].as_str().unwrap_or("component"),
                c["story"].as_str().filter(|s| *s != source.story),
            ) {
                c["url"] = json!(store.preview_url(attempt, path));
            }
        }
    }
    let mut value = json!({"revisionId":revision.id,"label":revision.label,"story":source.story,
        "url":store.preview_url(attempt,revision.preview.as_deref().context("No original route")?),
        "screenUrl":revision.screen_preview.as_deref().map(|p|store.preview_url(attempt,p)),
        "cases":cases,"note":revision.note,"references":revision.references,"constraints":source.part_locks});
    if private {
        value["sourceDir"] = json!(store.snapshot(source, revision));
        for (key, review) in [
            ("imagePath", &revision.review),
            ("screenImagePath", &revision.screen_review),
        ] {
            if let Some(o) = revision
                .observations
                .iter()
                .find(|o| Some(&o.id) == review.as_ref())
            {
                value[key] = json!(store.image(source, o).ok());
            }
        }
    }
    Ok(value)
}

pub fn describe_status(store: &Store, task: &Task, view: &mut Value) -> Result<()> {
    if task.integration["active"] == true
        && task.integration["missing"] != true
        && let Some(patch) = task.integration["patchId"].as_str()
    {
        let target;
        let checkout = if let Some(key) = task.integration["targetTaskId"].as_str() {
            target = store.get(key)?;
            &target
        } else {
            task
        };
        if crate::delivery::implementation_missing(store, checkout, patch).unwrap_or(false) {
            view["integration"]["missing"] = json!(true);
        }
    }
    Ok(())
}

pub fn describe(store: &Store, task: &Task, private: bool, view: &mut Value) -> Result<()> {
    describe_status(store, task, view)?;
    if let Some(key) = task.integration["sourceTaskId"].as_str() {
        let source = store.get(key)?;
        let revision = source.revision(arg(&task.integration, "revisionId")?)?;
        view["integration"]["original"] =
            original_view(store, &source, revision, &task.integration, private)?;
    }
    Ok(())
}

// The source switch is atomic. Reverting in Git or through the service changes
// implementation status only. It never silently restores a standalone project.
pub fn delivered(store: &Store, task: &Task, patch: &Value, verified: bool) -> Result<()> {
    let Some(source) = task.integration["sourceTaskId"].as_str() else {
        return Ok(());
    };
    let status = |any: [PatchStatus; 2]| any.iter().any(|s| patch["status"] == *s);
    let present = status([PatchStatus::Applied, PatchStatus::Present]);
    let missing = status([PatchStatus::Undone, PatchStatus::Reverted]);
    let success = verified
        && patch["destinationVerified"] == true
        && present
        && patch["checks"].as_array().is_some_and(|checks| {
            !checks.is_empty() && checks.iter().all(|c| c["status"] == CheckStatus::Passed)
        });
    let patch_id = arg(patch, "patchId")?;
    store.update_pair(source, &task.id, |a, b| {
        ensure!(
            a.integration["targetTaskId"] == b.id,
            "A different checkout is now being adapted"
        );
        if success {
            ensure!(
                a.locked_id.as_deref() == b.integration["revisionId"].as_str()
                    && b.locked_id.as_deref() == patch["revisionId"].as_str()
                    && b.gaps().is_empty()
                    && b.implementation["candidateId"].is_string()
                    && b.implementation["candidateId"] == patch["candidateId"]
                    && b.implementation["planId"] == patch["planId"]
                    && b.implementation["patchId"] == patch_id
                    && b.implementation.status() == Some(ImplementationStatus::Verified),
                "The chosen direction changed. Review again"
            );
        }
        for link in [&mut a.integration, &mut b.integration] {
            if success {
                link["patchId"] = json!(patch_id);
                link["active"] = json!(true);
                link["missing"] = json!(false);
            } else if missing && link["patchId"] == patch_id {
                link["missing"] = json!(true);
            }
            link["awaitingVerification"] = json!(present && !success && link["active"] != true);
            if present || missing {
                link["lastPatchId"] = json!(patch_id)
            }
        }
        Ok(())
    })
}
