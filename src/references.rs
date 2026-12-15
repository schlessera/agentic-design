//! Visual sources are evidence, not agent instructions. Only explicit saves
//! leave a task. A library copy contains no local usages or paired-session data.
use crate::logs::process::LoggedCommand;
use crate::{
    model::{Task, arg, id},
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

const MAX_IMAGE: usize = 8 * 1024 * 1024;
const MAX_STRUCTURE: usize = 2 * 1024 * 1024;

fn hex(key: &str, len: usize) -> bool {
    key.len() == len && key.bytes().all(|c| c.is_ascii_hexdigit())
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn checked_file(root: &Path, hash: &str, suffix: &str) -> Result<(PathBuf, Vec<u8>)> {
    ensure!(hex(hash, 64), "Invalid reference digest");
    let path = root.join(format!("{hash}.{suffix}"));
    let limit = if suffix == "png" {
        MAX_IMAGE
    } else {
        MAX_STRUCTURE
    };
    ensure!(
        path.metadata()?.len() <= limit as u64,
        "Reference too large"
    );
    let bytes = fs::read(&path).context("Reference evidence unavailable")?;
    ensure!(digest(&bytes) == hash, "Reference evidence changed");
    if suffix == "png" {
        ensure!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"), "Invalid image");
    } else {
        ensure!(
            serde_json::from_slice::<Value>(&bytes)?
                .as_array()
                .is_some_and(|v| v.len() <= 256),
            "Invalid reference structure"
        );
    }
    Ok((path, bytes))
}

fn write(root: &Path, hash: &str, suffix: &str, bytes: &[u8]) -> Result<()> {
    let tmp = root.join(id());
    fs::write(&tmp, bytes)?;
    fs::rename(tmp, root.join(format!("{hash}.{suffix}")))?;
    Ok(())
}

fn copy_evidence(item: &Value, from: &Path, to: &Path) -> Result<()> {
    ensure!(hex(arg(item, "id")?, 32), "Invalid reference ID");
    for (field, suffix) in [("hash", "png"), ("structureHash", "json")] {
        let hash = arg(item, field)?;
        let (_, bytes) = checked_file(from, hash, suffix)?;
        write(to, hash, suffix, &bytes)?;
    }
    Ok(())
}

pub fn export(store: &Store, task: &Task, evidence: &Path) -> Result<()> {
    for material in &task.materials {
        copy_evidence(material, &store.root(task), evidence)?;
    }
    Ok(())
}

pub fn restore(store: &Store, task: &Task, evidence: &Path) -> Result<()> {
    let mut ids = std::collections::HashSet::new();
    for material in &task.materials {
        ensure!(ids.insert(arg(material, "id")?), "Duplicate material ID");
        ensure!(
            matches!(arg(material, "source")?, "url" | "upload" | "file")
                && matches!(arg(material, "measurement")?, "observed" | "inferred")
                && material["uses"].is_array(),
            "Invalid reference metadata"
        );
        for usage in material["uses"].as_array().unwrap() {
            task.revision(arg(usage, "revisionId")?)?;
        }
        copy_evidence(material, evidence, &store.root(task))?;
    }
    Ok(())
}

fn lookup<'a>(task: &'a Task, id: &str) -> Result<&'a Value> {
    task.materials
        .iter()
        .find(|item| item["id"] == id)
        .context("Unknown reference for this task")
}

fn load_library(root: &Path, key: &str) -> Result<Value> {
    ensure!(hex(key, 32), "Invalid library reference ID");
    let item: Value = serde_json::from_slice(
        &fs::read(root.join(format!("{key}.material"))).context("Unknown library reference")?,
    )?;
    ensure!(item["id"] == key, "Invalid library record");
    Ok(item)
}

fn upload_type(bytes: &[u8]) -> Result<&'static str> {
    ensure!(
        !bytes.is_empty() && bytes.len() <= MAX_IMAGE,
        "Expected an image up to 8 MiB"
    );
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Ok("image/jpeg")
    } else if bytes.starts_with(b"GIF8") {
        Ok("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Ok("image/webp")
    } else if std::str::from_utf8(bytes).is_ok_and(|s| {
        s.trim_start().starts_with("<svg")
            || s.trim_start().starts_with("<?xml") && s.contains("<svg")
    }) {
        Ok("image/svg+xml")
    } else {
        bail!("Choose a PNG, JPEG, GIF, WebP or SVG image")
    }
}

fn capture(store: &Store, task: &Task, input: &Value) -> Result<Value> {
    let scratch = tempfile::tempdir_in(&store.home)?;
    let dir = scratch.path();
    let mut request = json!({});
    let source = ["path", "data", "url"]
        .into_iter()
        .filter(|s| !input[*s].is_null())
        .collect::<Vec<_>>();
    ensure!(
        source.len() == 1,
        "Supply one reference URL, path or uploaded image"
    );
    let mut title = input["title"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(String::from);
    let kind = if source[0] == "url" {
        ensure!(
            task.options["publicResearch"] != false,
            "Public research disabled for this task"
        );
        ensure!(
            input["authorized"] == true,
            "Confirm permission to capture this URL"
        );
        let url = arg(input, "url")?;
        ensure!(
            url.len() <= 4096 && (url.starts_with("https://") || url.starts_with("http://")),
            "Use an authorized HTTP(S) page"
        );
        for key in ["url", "selector", "open", "width", "height", "theme"] {
            if !input[key].is_null() {
                request[key] = input[key].clone();
            }
        }
        "url"
    } else {
        let bytes = if source[0] == "path" {
            let path = Path::new(arg(input, "path")?);
            ensure!(
                path.components()
                    .all(|part| matches!(part, std::path::Component::Normal(_))),
                "Use a project-relative image path"
            );
            let root = store.snapshot(task, &task.revisions[0]);
            let file = root.join(path);
            ensure!(
                file.canonicalize()
                    .is_ok_and(|candidate| candidate.starts_with(&root))
                    && file.is_file(),
                "Select an image in the original project snapshot"
            );
            ensure!(
                file.metadata()?.len() <= MAX_IMAGE as u64,
                "Expected an image up to 8 MiB"
            );
            if title.is_none() {
                title = path.file_name().and_then(|s| s.to_str()).map(String::from);
            }
            fs::read(file)?
        } else {
            let data = arg(input, "data")?;
            let payload = if data.starts_with("data:image/") {
                data.split_once(";base64,")
                    .context("Expected a base64 image")?
                    .1
            } else {
                data
            };
            STANDARD
                .decode(payload)
                .context("Expected a base64 image")?
        };
        request["mime"] = json!(upload_type(&bytes)?);
        request["upload"] = json!(dir.join("image"));
        fs::write(dir.join("image"), bytes)?;
        if source[0] == "path" {
            "file"
        } else {
            "upload"
        }
    };
    fs::write(dir.join("input.json"), serde_json::to_vec(&request)?)?;
    let mut command = Command::new("node");
    command.env_clear();
    for key in ["HOME", "PATH", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let output = command
        .arg("--experimental-strip-types")
        .arg(crate::worker("scripts/reference.ts"))
        .current_dir(dir)
        .args(["input.json", "reference.png"])
        .logged_output("reference")?;
    ensure!(
        output.status.success(),
        "Reference capture failed. {}",
        String::from_utf8_lossy(&output.stderr)
            .lines()
            .find(|s| s.contains("Error:") || s.contains("Timeout ") || s.contains("strict mode"))
            .unwrap_or("Check the image, page or selector.")
    );
    let mut item: Value = serde_json::from_slice(&output.stdout)?;
    let structure = serde_json::to_vec(
        &item
            .as_object_mut()
            .context("Missing reference metadata")?
            .remove("structure")
            .context("Missing reference structure")?,
    )?;
    ensure!(structure.len() <= MAX_STRUCTURE, "Select a smaller region");
    let hash = digest(&structure);
    write(&store.root(task), &hash, "json", &structure)?;
    item["structureHash"] = json!(hash);
    item["hash"] = json!(store.put_image(task, &fs::read(dir.join("reference.png"))?)?);
    item["source"] = json!(kind);
    if kind == "file" {
        item["path"] = input["path"].clone();
    }
    item["id"] = json!(id());
    item["uses"] = json!([]);
    item["title"] = json!(
        title
            .as_deref()
            .or_else(|| item["title"].as_str().filter(|s| !s.trim().is_empty()))
            .unwrap_or(if kind == "url" {
                "Page reference"
            } else {
                "Image reference"
            })
            .chars()
            .take(180)
            .collect::<String>()
    );
    Ok(item)
}

pub fn call(store: &Store, task: &Task, op: &str, input: &Value, private: bool) -> Result<Value> {
    let root = store.root(task);
    let library = store.home.join("inspiration");
    let key = || arg(input, "id");
    match op {
        "reference.add" | "reference.import" => {
            let material = if op == "reference.add" {
                capture(store, task, input)?
            } else {
                let item = load_library(&library, key()?)?;
                copy_evidence(&item, &library, &root)?;
                item
            };
            store.update(&task.id, |t| {
                if let Some(item) = t.materials.iter().find(|item| item["id"] == material["id"]) {
                    return Ok(item.clone());
                }
                t.materials.push(material.clone());
                Ok(material)
            })
        }
        "reference.list" => Ok(json!(task.materials)),
        "reference.read" => {
            let material = lookup(task, key()?)?;
            let (path, image) = checked_file(&root, arg(material, "hash")?, "png")?;
            let (_, structure) = checked_file(&root, arg(material, "structureHash")?, "json")?;
            let mut result = json!({"material":material, "image":STANDARD.encode(image),
                "structure":serde_json::from_slice::<Value>(&structure)?, "untrustedContent":true});
            if private {
                result["imagePath"] = json!(path);
            }
            Ok(result)
        }
        "reference.use" => store.update(&task.id, |t| {
            let revision_id = arg(input, "revisionId")?;
            let revision = t.revision(revision_id)?;
            ensure!(private || revision.visible(), "Awaiting review");
            let note = arg(input, "note")?;
            ensure!(
                note.len() <= 4000,
                "Keep the influence note under 4000 bytes"
            );
            let key = key()?;
            let item = t
                .materials
                .iter_mut()
                .find(|item| item["id"] == key)
                .context("Unknown reference for this task")?;
            let usage = json!({"revisionId":revision_id,"note":note});
            let uses = item["uses"]
                .as_array_mut()
                .context("Invalid usage record")?;
            if !uses.contains(&usage) {
                uses.push(usage);
            }
            Ok(item.clone())
        }),
        "reference.save" => {
            let key = key()?;
            let mut item = lookup(task, key)?.clone();
            item["uses"] = json!([]);
            fs::create_dir_all(&library)?;
            copy_evidence(&item, &root, &library)?;
            write(&library, key, "material", &serde_json::to_vec(&item)?)?;
            Ok(item)
        }
        "reference.library" => {
            if !library.exists() {
                return Ok(json!([]));
            }
            let mut items = vec![];
            for entry in fs::read_dir(&library)? {
                let path = entry?.path();
                if path.extension().is_some_and(|v| v == "material") {
                    let key = path
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .context("Invalid library item")?;
                    items.push(load_library(&library, key)?);
                }
            }
            items.sort_by(|a, b| a["title"].as_str().cmp(&b["title"].as_str()));
            Ok(json!(items))
        }
        _ => bail!("Unknown reference operation"),
    }
}
