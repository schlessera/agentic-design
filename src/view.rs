//! What the API shows of a task: the full view, a project row and a comparison.
use crate::{
    catalog, implementation,
    model::{PERMISSIONS, Revision, Task, round_number},
    offload, origin, policy, project,
    source::FileMetaKey,
    status::RevisionStatus,
    store::Store,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, RwLock},
};

struct CachedView {
    boot: String,
    home: PathBuf,
    checkout: PathBuf,
    standalone: bool,
    version: u64,
    connected: bool,
    offers: usize,
    auto_active: bool,
    task_root_path: PathBuf,
    builds_dir_path: Option<PathBuf>,
    grant_path: Option<PathBuf>,
    project_policy_path: PathBuf,
    personal_policy_path: PathBuf,
    task_root_meta: Option<FileMetaKey>,
    offload_meta: Option<FileMetaKey>,
    project_policy_meta: Option<FileMetaKey>,
    personal_policy_meta: Option<FileMetaKey>,
    bytes: Arc<Vec<u8>>,
}

#[inline]
fn meta_key(path: &Path) -> Option<FileMetaKey> {
    fs::symlink_metadata(path)
        .ok()
        .map(|m| FileMetaKey::from_meta(&m))
}

type ViewSlots = [Option<Arc<CachedView>>; 4];

static VIEW_BYTES_CACHE: LazyLock<RwLock<HashMap<String, ViewSlots>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

pub fn full_cached_bytes(
    store: &Store,
    t: &Task,
    version: u64,
    private: bool,
    compact: bool,
) -> Result<Arc<Vec<u8>>> {
    let (connected, offers) = store.connection(t);
    let static_automation = t.automation.is_null()
        || (t.automation["active"] != true && t.automation["usage"]["startedAtMs"].is_null());
    let cacheable = static_automation
        && !t.integration.is_object()
        && !(private
            && !connected
            && t.host == "pi"
            && t.mode == "persistent"
            && t.handoff.is_none());
    if !cacheable {
        let mut v = full(store, t, private)?;
        if !compact {
            catalog::expand(&mut v);
        }
        return Ok(Arc::new(serde_json::to_vec(&v)?));
    }
    let auto_active = t.auto_origin.is_some() && origin::active(&store.home, t);
    let slot = (usize::from(private) << 1) | usize::from(compact);
    let candidate = VIEW_BYTES_CACHE
        .read()
        .unwrap()
        .get(t.id.as_str())
        .and_then(|slots| slots[slot].clone());
    if let Some(entry) = candidate
        && entry.version == version
        && entry.connected == connected
        && entry.offers == offers
        && entry.auto_active == auto_active
        && entry.standalone == t.standalone
        && entry.boot == store.boot()
        && entry.home == store.home
        && entry.checkout == t.checkout
        && meta_key(&entry.task_root_path) == entry.task_root_meta
        && meta_key(&entry.project_policy_path) == entry.project_policy_meta
        && meta_key(&entry.personal_policy_path) == entry.personal_policy_meta
    {
        let offload_matches = match (&entry.builds_dir_path, &entry.grant_path) {
            (None, _) => true,
            (Some(builds), Some(grant)) => {
                let current = fs::symlink_metadata(builds)
                    .ok()
                    .and_then(|_| meta_key(grant));
                current == entry.offload_meta
            }
            (Some(builds), None) => {
                fs::symlink_metadata(builds).is_err() && entry.offload_meta.is_none()
            }
        };
        if offload_matches {
            return Ok(Arc::clone(&entry.bytes));
        }
    }
    let task_root_path = store.root(t);
    let task_root_meta = meta_key(&task_root_path);
    let (builds_dir_path, grant_path, offload_meta) = if t.standalone {
        (None, None, None)
    } else {
        let builds = store.home.join("network/builds");
        let grant = builds.join(format!(
            "{:x}",
            Sha256::digest(t.checkout.as_os_str().as_encoded_bytes())
        ));
        let meta = fs::symlink_metadata(&builds)
            .ok()
            .and_then(|_| meta_key(&grant));
        (Some(builds), Some(grant), meta)
    };
    let project_policy_path = t.checkout.join(".agentic-design/project.json");
    let project_policy_meta = meta_key(&project_policy_path);
    let personal_policy_path = store.home.join("settings.json");
    let personal_policy_meta = meta_key(&personal_policy_path);
    let mut v = full(store, t, private)?;
    if !compact {
        catalog::expand(&mut v);
    }
    let bytes = Arc::new(serde_json::to_vec(&v)?);
    let entry = Arc::new(CachedView {
        boot: store.boot().to_owned(),
        home: store.home.clone(),
        checkout: t.checkout.clone(),
        standalone: t.standalone,
        version,
        connected,
        offers,
        auto_active,
        task_root_path,
        builds_dir_path,
        grant_path,
        project_policy_path,
        personal_policy_path,
        task_root_meta,
        offload_meta,
        project_policy_meta,
        personal_policy_meta,
        bytes: Arc::clone(&bytes),
    });
    let mut cache = VIEW_BYTES_CACHE.write().unwrap();
    if cache.len() >= 64 && !cache.contains_key(t.id.as_str()) {
        cache.clear();
    }
    cache.entry(t.id.clone()).or_default()[slot] = Some(entry);
    Ok(bytes)
}

/// Each story list is there once. The service puts all of them back for a
/// client that needs that, see `catalog::expand`.
pub fn full(store: &Store, t: &Task, private: bool) -> Result<Value> {
    let shown = |r: &Revision| private || t.baseline || r.label != "Current";
    let short = t.compact(shown);
    let mut v = json!(short);
    v["implementationVersion"] = json!(1);
    v.as_object_mut().unwrap().remove("implementationHistory");
    if t.implementation.is_object() {
        v["implementation"] = implementation::public(store, t)?;
    }
    v.as_object_mut().unwrap().remove("autoOrigin");
    if t.auto_origin.is_some() && origin::active(&store.home, t) {
        v["autoDelivery"] = json!(true);
    }
    v.as_object_mut().unwrap().remove("handoff");
    v.as_object_mut().unwrap().remove("listenerKey");
    if !private {
        v.as_object_mut().unwrap().remove("originCheckout");
    }
    if t.handoff.is_some() {
        v["transferred"] = json!(true);
    }
    if !private || t.handoff.is_some() {
        v.as_object_mut().unwrap().remove("marker");
    }
    for event in v["events"].as_array_mut().unwrap() {
        event.as_object_mut().unwrap().remove("receivedBy");
        event.as_object_mut().unwrap().remove("requestHash");
        event.as_object_mut().unwrap().remove("requestAliases");
    }
    let (connected, offers) = store.connection(t);
    v["connected"] = json!(connected);
    if t.host != "cli" && !connected && t.unfinished() {
        v["nextAction"] = json!("host.reconnect");
        v["offerCount"] = json!(offers);
    }
    if private && !connected && t.host == "pi" && t.mode == "persistent" && t.handoff.is_none() {
        v["hasAssignedWork"] = json!(store.has_assigned_work(&t.id)?);
    }
    v["permissions"] = json!(PERMISSIONS);
    let task_root = store.root(t);
    let mut image_exists: std::collections::HashMap<String, bool> =
        std::collections::HashMap::new();
    for (row, r) in v["revisions"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .zip(&t.revisions)
    {
        row.as_object_mut().unwrap().remove("workingCopy");
        row.as_object_mut().unwrap().remove("rejectedDigest");
        if r.visible()
            && let (Some(a), Some(path)) = (&r.attempt, &r.preview)
        {
            row["url"] = json!(store.preview_url(a, path));
            if let Some(p) = &r.screen_preview {
                row["screenUrl"] = json!(store.preview_url(a, p));
            }
        }
        if private {
            r.describe_review(row);
        }
        for (item, obs) in row["observations"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .zip(&r.observations)
        {
            if let Some(hash) = &obs.hash {
                let present = *image_exists
                    .entry(hash.clone())
                    .or_insert_with(|| task_root.join(format!("{hash}.png")).is_file());
                if !present {
                    item["kind"] = json!("unavailable");
                }
            }
        }
        if !private {
            for key in ["attempt", "preview"] {
                row.as_object_mut().unwrap().remove(key);
            }
            if !r.visible() {
                row["observations"] = json!([]);
            } else {
                // Rejected attempts are useful for agent diagnostics,
                // but must never become options in the canvas picker.
                row["observations"]
                    .as_array_mut()
                    .unwrap()
                    .retain(|o| o["attempt"].as_str() == r.attempt.as_deref());
            }
        }
    }
    let current = t
        .locked_id
        .as_deref()
        .and_then(|k| t.revision(k).ok())
        .or_else(|| {
            t.revisions
                .iter()
                .rev()
                .find(|r| r.role != "implementation" && r.visible() && !r.superseded)
        });
    if let Some(r) = current {
        v["catalog"] = json!(if shown(r) {
            short.revision(&r.id)?.catalog.link(&r.id)
        } else {
            r.catalog.clone()
        });
        v["framework"] = json!(r.framework);
        v["explorer"] = json!(r.explorer);
        v["simulated"] = json!(r.simulated);
        if t.locked_id.as_ref() == Some(&r.id) && !r.superseded && r.status == RevisionStatus::Ready
        {
            v["coverage"] = t.coverage(r);
        }
    }
    v["cases"] = json!(store.cases(t));
    let mut keep = t.revisions.iter().map(shown);
    v["revisions"]
        .as_array_mut()
        .unwrap()
        .retain(|_| keep.next().unwrap_or_default());
    v["gaps"] = if t.options["archive"].is_object() {
        t.options["archive"]["gaps"].clone()
    } else {
        json!(t.gaps())
    };
    if !t.automation.is_null() {
        v["automation"] = policy::view(store, t)?;
    }
    if !t.standalone && offload::describe(&store.home, &t.checkout, &mut v).is_err() {
        // A damaged grant blocks new builds, but should never make the
        // saved comparison or unrelated projects unavailable in Studio.
        v["previewBuildError"] = json!(
            "Cannot read this checkout's private build settings. Check the build permission on the checkout machine."
        );
    }
    project::describe(store, t, private, &mut v)?;
    Ok(v)
}

// Include the live host lease and receiver offers as well as durable task
// state. An unchanged database row alone can't describe a connected agent.
pub fn cursor(store: &Store, t: &Task, private: bool, activity: &Option<Value>) -> Result<String> {
    let (connected, offers) = store.connection(t);
    let mut hash = Sha256::new();
    let auto = origin::active(&store.home, t);
    serde_json::to_writer(
        &mut hash,
        &(
            store.boot(),
            t.compact(|_| true),
            private,
            connected,
            offers,
            activity,
            auto,
        ),
    )?;
    Ok(format!("{:x}", hash.finalize()))
}

// The Studio picker needs a name, first brief and live project status.
// Do not materialize captures, preview grants or the remaining conversation.
pub fn row(store: &Store, t: &Task) -> Result<Value> {
    let connected = store.connection(t).0;
    let mut row = json!({
        "id":t.id,"name":t.name,"checkout":t.checkout,"story":t.story,"host":t.host,
        "standalone":t.standalone,"connected":connected,"lockedId":t.locked_id,
        "autoDelivery":origin::active(&store.home, t),
        "events":t.events.first().map(|e|json!({"text":e.text})).into_iter().collect::<Vec<_>>(),
    });
    if t.integration.is_object() {
        row["integration"] = json!({
            "targetTaskId":t.integration["targetTaskId"],"active":t.integration["active"],
            "missing":t.integration["missing"]
        });
        project::describe_status(store, t, &mut row)?;
    }
    if !t.standalone {
        // A missing build profile must not hide an otherwise readable project.
        let _ = offload::describe(&store.home, &t.checkout, &mut row);
    }
    Ok(row)
}

/// Captures retain the observation's settings and revision. A different live
/// viewport is never inferred from the current state of the workspace.
pub fn comparison(store: &Store, t: &Task, input: &Value) -> Result<Value> {
    let round = input["round"]
        .as_u64()
        .map(|n| n as usize)
        .or_else(|| {
            t.revisions
                .iter()
                .filter(|r| !r.superseded)
                .filter_map(|r| round_number(&r.label))
                .max()
        })
        .unwrap_or(1);
    let view = input["view"].as_str().unwrap_or(&t.view);
    ensure!(
        matches!(view, "screen" | "component"),
        "Choose Screen or Component"
    );
    let screen = view == "screen";
    let mut tiles = Vec::new();
    let mut focus = None;
    let mut found = false;
    for r in &t.revisions {
        let baseline = r.label == "Current";
        if r.role == "implementation"
            || r.superseded
            || (baseline && !t.baseline)
            || (!baseline && round_number(&r.label) != Some(round))
        {
            continue;
        }
        found |= !baseline;
        let mut tile = json!({"revisionId":r.id,"label":r.label,"title":r.title,"intent":r.intent,"status":r.status});
        if r.visible() {
            if !baseline {
                focus.get_or_insert(&r.id);
            }
            let observed = if screen { &r.screen_review } else { &r.review };
            let observation = r.observations.iter().rev().find(|o| {
                Some(&o.attempt) == r.attempt.as_ref()
                    && (o.context.get("view") == Some(&json!("screen"))) == screen
                    && (observed.as_ref() == Some(&o.id)
                        || observed.is_none()
                            && o.kind == "render"
                            && !o.context.contains_key("caseId"))
            });
            tile["reviewed"] = json!(observed.is_some());
            if let Some(obs) = observation
                && let Ok(path) = store.image(t, obs)
            {
                tile["imagePath"] = json!(path);
                tile["observationId"] = json!(obs.id);
                tile["context"] = json!(obs.context);
                tile["kind"] = json!(obs.kind);
            } else {
                tile["kind"] = json!("unavailable");
            }
            let path = observation
                .and_then(|o| o.context.get("path")?.as_str())
                .or_else(|| r.route(view, None));
            if let (Some(a), Some(path)) = (&r.attempt, path) {
                tile["previewUrl"] = json!(store.preview_url(a, path));
            }
        }
        tiles.push(tile);
    }
    ensure!(
        found || round == 1 && t.revisions.len() == 1,
        "Unknown round"
    );
    tiles.sort_by_key(|r| {
        (
            r["label"] != "Current",
            r["label"].as_str().unwrap_or_default().to_owned(),
        )
    });
    Ok(
        json!({"taskId":t.id,"round":round,"view":view,"kind":"captures","tiles":tiles,"focus":focus,
        "openCommand":format!("design compare {} {round}",t.id)}),
    )
}
