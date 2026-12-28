//! Offline verification of unsigned review records. All coverage decisions
//! come from the protected base. Neither checkout contents nor a submitted
//! policy file are trusted to choose what needs review.
use crate::logs::process::LoggedCommand;
use crate::model::arg;
use crate::status::EvidenceStatus;
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Component, Path},
    process::Command,
};

const RULES: &str = ".agentic-design/ci.json";
const SUBMODULE: &str = "160000 commit ";
type Tree = BTreeMap<String, String>; // path -> executable mode and Git object digest

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    version: u8,
    evidence_file: Option<String>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Case {
    id: String,
    #[serde(alias = "inputs")]
    roots: Vec<String>,
    #[serde(default)]
    shared: Vec<String>,
    #[serde(default)]
    packages: Vec<String>,
    #[serde(default)]
    real_app: bool,
    #[serde(default)]
    package_wide: bool,
}

fn path_ok(p: &str) -> bool {
    !p.is_empty()
        && Path::new(p)
            .components()
            .all(|c| matches!(c, Component::Normal(name) if name != ".git"))
}

fn oid(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn git(at: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let output = Command::new("git")
        .args(["--no-optional-locks", "--no-replace-objects", "-C"])
        .arg(at)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args(args)
        .logged_output(args[0])?;
    ensure!(
        output.status.success(),
        "git {} failed. Check both commits are available and merge cleanly. {}",
        args[0],
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(output.stdout)
}

// merge-tree may create objects. Keep them out of the checkout and disable
// its merge drivers by working in a disposable bare repository.
fn proposed_merge(root: &Path, git_dir: &Path, base: &str, head: &str) -> Result<String> {
    ensure!(
        oid(base) && oid(head),
        "Use exact protected base and submitted commit IDs"
    );
    let objects = String::from_utf8(git(
        root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ],
    )?)?;
    let format = String::from_utf8(git(root, &["rev-parse", "--show-object-format"])?)?;
    ensure!(
        !objects.trim_end().contains(['\n', '\r']),
        "Invalid object store"
    );
    git(
        git_dir,
        &[
            "init",
            "--quiet",
            "--bare",
            &format!("--object-format={}", format.trim()),
        ],
    )?;
    fs::write(git_dir.join("objects/info/alternates"), objects)?;
    for rev in [base, head] {
        ensure!(
            git(git_dir, &["cat-file", "-t", rev])? == b"commit\n",
            "Expected an exact commit"
        );
    }
    let merge = String::from_utf8(git(git_dir, &["merge-tree", "--write-tree", base, head])?)?;
    let result = merge.lines().next().context("Missing merge tree")?;
    ensure!(oid(result), "Missing merge tree");
    Ok(result.into())
}

fn read_tree(root: &Path, rev: &str) -> Result<Tree> {
    let mut files = Tree::new();
    let entries = git(root, &["ls-tree", "-rz", "--full-tree", rev])?;
    for bytes in entries.split(|&v| v == 0).filter(|e| !e.is_empty()) {
        let (metadata, path) = std::str::from_utf8(bytes)?
            .split_once('\t')
            .context("Invalid Git entry")?;
        files.insert(path.into(), metadata.into());
    }
    Ok(files)
}

fn blob(root: &Path, rev: &str, path: &str) -> Result<Vec<u8>> {
    git(root, &["cat-file", "blob", &format!("{rev}:{path}")])
}

fn normalize(from: &str, target: &str) -> Option<String> {
    if !target.starts_with('.') {
        return None;
    }
    let mut parts = from.split('/').collect::<Vec<_>>();
    parts.pop();
    for part in target.split('/') {
        match part {
            "." | "" => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    Some(parts.join("/"))
}

fn resolve(files: &Tree, from: &str, target: &str) -> Option<String> {
    let name = normalize(from, target)?;
    if files.contains_key(&name) {
        return Some(name);
    }
    // A submodule is one input, pinned by its commit.
    if let Some((folder, _)) = files
        .iter()
        .find(|(path, entry)| entry.starts_with(SUBMODULE) && Path::new(&name).starts_with(path))
    {
        return Some(folder.clone());
    }
    let mut candidates = Vec::new();
    for base in [name.as_str(), name.strip_suffix(".js").unwrap_or(&name)] {
        for suffix in [
            ".tsx",
            ".ts",
            ".jsx",
            ".js",
            ".vue",
            ".json",
            ".css",
            "/index.ts",
            "/index.tsx",
            "/index.js",
            "/index.jsx",
        ] {
            let path = format!("{base}{suffix}");
            if files.contains_key(&path) && !candidates.contains(&path) {
                candidates.push(path);
            }
        }
    }
    if candidates.len() == 1 {
        candidates.pop()
    } else {
        None
    }
}

// Follow unambiguous relative module and stylesheet references. Unknown
// syntax, runtime loads, aliases and generated references use the protected
// package boundary. They must never silently narrow the review.
fn references<'a>(path: &str, text: &'a str) -> (Vec<&'a str>, bool) {
    let mut targets = Vec::new();
    // Whitespace, comments and multiline syntax can separate a keyword
    // from its argument. Only a recognized static statement can narrow it.
    let tokens = |s: &'a str| s.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '$');
    let mut uncertain = tokens(text).any(|s| {
        matches!(
            s,
            "require" | "fetch" | "URL" | "url" | "src" | "srcset" | "Worker" | "importScripts"
        )
    }) || text.contains("@use")
        || text.contains("@forward");
    for statement in text.split(['\n', ';']) {
        let s = statement.trim();
        let import =
            s.starts_with("import ") || s.starts_with("import{") || s.starts_with("@import ");
        let reexport = s.starts_with("export ") && (s.contains(" from") || s.contains("}from"));
        if !import && !reexport {
            if tokens(s).any(|word| matches!(word, "import" | "from"))
                || s.starts_with("export{")
                || s.starts_with("export*")
            {
                uncertain = true;
            }
            continue;
        }
        let Some(n) = s.find(['\'', '"']) else {
            uncertain = true;
            continue;
        };
        let Some((target, tail)) = s[n + 1..].split_once(&s[n..n + 1]) else {
            uncertain = true;
            continue;
        };
        if !tail.trim().is_empty()
            || !target.starts_with('.')
            || s[..n].contains(['(', '/', '"', '\''])
        {
            uncertain = true;
        }
        if target.starts_with('.') {
            targets.push(target);
        }
    }
    if path.ends_with(".vue") && text.contains("<script") && text.contains("src=") {
        uncertain = true;
    }
    (targets, uncertain)
}

struct Coverage {
    paths: BTreeSet<String>,
    uncertain: Option<String>,
}

fn coverage(root: &Path, rev: &str, tree: &Tree, rule: &Case) -> Result<Coverage> {
    let mut paths = BTreeSet::new();
    let mut pending = rule
        .roots
        .iter()
        .chain(&rule.shared)
        .cloned()
        .collect::<Vec<_>>();
    let mut uncertain = rule
        .package_wide
        .then(|| "Package coverage required by protected policy".to_string());
    while let Some(p) = pending.pop() {
        if !paths.insert(p.clone()) {
            continue;
        }
        let Some(mode) = tree.get(&p) else {
            uncertain = Some(format!("Input unavailable: {p}"));
            continue;
        };
        if !mode.starts_with("100") {
            uncertain = Some(format!("Linked or generated input: {p}"));
            continue;
        }
        let ext = Path::new(&p)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or_default();
        match ext {
            "js" | "ts" | "jsx" | "tsx" | "vue" | "css" | "mjs" | "cjs" | "scss" => {
                let text = String::from_utf8(blob(root, rev, &p)?)?;
                let (refs, dynamic) = references(&p, &text);
                if dynamic {
                    uncertain = Some(format!("Static dependency coverage is uncertain in {p}"));
                }
                for target in refs {
                    if let Some(dep) = resolve(tree, &p, target) {
                        pending.push(dep);
                    } else {
                        uncertain = Some(format!("Unresolved import {target} in {p}"));
                    }
                }
            }
            "json" | "woff" | "woff2" | "jpg" | "jpeg" | "png" | "webp" | "gif" | "ico" | "svg" => {
            }
            _ => uncertain = Some(format!("No dependency resolver for {p}")),
        }
    }
    Ok(Coverage { paths, uncertain })
}

fn widen(coverage: &mut Coverage, tree: &Tree, rule: &Case) -> Result<()> {
    ensure!(
        !rule.packages.is_empty(),
        "{} has uncertain inputs and no protected package boundary",
        rule.id
    );
    for pkg in &rule.packages {
        ensure!(pkg == "." || path_ok(pkg), "Invalid package path {pkg}");
        let prefix = format!("{}/", pkg.trim_end_matches('/'));
        let in_package = tree.keys().filter(|p| pkg == "." || p.starts_with(&prefix));
        coverage.paths.extend(in_package.cloned());
    }
    Ok(())
}

fn record_for(input: &Value, root: &Path, head: &str, evidence: &str) -> Result<Value> {
    if !input["record"].is_null() {
        ensure!(
            input["record"]["submitted"] == head,
            "External record belongs to a different submitted commit"
        );
        return Ok(input["record"].clone());
    }
    let data = blob(root, head, evidence).context("No submitted review evidence")?;
    Ok(serde_json::from_slice(&data)?)
}

// The files that a submodule's commit puts below `folder`, with those of any
// submodules inside it.
fn submodule_files(dir: &Path, folder: &str, commit: &str, files: &mut Tree) -> Result<()> {
    for (path, entry) in read_tree(dir, commit)? {
        let name = format!("{folder}/{path}");
        if let Some(commit) = entry.strip_prefix(SUBMODULE) {
            submodule_files(&dir.join(path), &name, commit, files)?;
        } else {
            files.insert(name, entry);
        }
    }
    Ok(())
}

// Index the reviewed files in the same disposable object database as the
// proposed merge. This includes untracked dependencies used by the preview.
fn reviewed_tree(
    root: &Path,
    checkout: &Path,
    snapshot: &Path,
    evidence: &str,
    merged: &Tree,
) -> Result<(String, Tree)> {
    let dir = format!("--git-dir={}", root.display());
    let work = format!("--work-tree={}", snapshot.display());
    git(
        snapshot,
        &[&dir, &work, "add", "--force", "--all", "--", "."],
    )?;
    let id = String::from_utf8(git(root, &["write-tree"])?)?
        .trim()
        .to_owned();
    let mut files = read_tree(root, &id)?;
    files.remove(evidence);
    // The snapshot holds a submodule's files, the merge only its commit. They
    // are the same input when the reviewer saw exactly the files of that commit.
    for (folder, entry) in merged {
        let Some(commit) = entry.strip_prefix(SUBMODULE) else {
            continue;
        };
        let inside = |path: &String| Path::new(path).starts_with(folder);
        let mut expected = Tree::new();
        let known = submodule_files(&checkout.join(folder), folder, commit, &mut expected).is_ok();
        if known && files.iter().filter(|(path, _)| inside(path)).eq(&expected) {
            files.retain(|path, _| !inside(path));
            files.insert(folder.clone(), entry.clone());
        }
    }
    Ok((id, files))
}

fn verify(input: &Value, snapshot: Option<&Path>) -> Result<Value> {
    let checkout = Path::new(arg(input, "checkout")?).canonicalize()?;
    let repository = arg(input, "repository")?;
    let base = arg(input, "base")?;
    let head = arg(input, "head")?;
    let mode = input["mode"].as_str().unwrap_or("verify");
    ensure!(matches!(mode, "record" | "verify"), "Use record or verify");
    let generate = mode == "record";
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let merge = proposed_merge(&checkout, root, base, head)?;
    let policy: Policy = serde_json::from_slice(
        &blob(root, base, RULES).context("No protected .agentic-design/ci.json")?,
    )?;
    ensure!(
        policy.version == 1 && !policy.cases.is_empty(),
        "Expected a version 1 policy with required cases"
    );
    let evidence = policy
        .evidence_file
        .as_deref()
        .unwrap_or(".agentic-design/review.json");
    ensure!(
        path_ok(evidence) && evidence != RULES,
        "Invalid evidence path"
    );
    let mut before = read_tree(root, base)?;
    let mut after = read_tree(root, &merge)?;
    before.remove(evidence);
    after.remove(evidence);
    let reviewed = snapshot
        .map(|path| reviewed_tree(root, &checkout, path, evidence, &after))
        .transpose()?;
    let mut report = json!({"passed":true,"base":base,"head":head,"merge":merge,"repository":repository,
        "reviewerSource":"self-reported","cases":[],"errors":[]});
    let mut out = json!({"version":1,"repository":repository,"submitted":head,"cases":{}});
    let existing = if !generate {
        record_for(input, root, head, evidence)
    } else {
        Ok(Value::Null)
    };
    let mut ids = BTreeSet::new();
    for rule in &policy.cases {
        ensure!(
            !rule.id.is_empty() && ids.insert(&rule.id) && !rule.roots.is_empty(),
            "Expected unique case IDs with roots"
        );
        for p in rule.roots.iter().chain(&rule.shared) {
            ensure!(
                path_ok(p) && p != evidence,
                "Invalid protected case path {p}"
            );
        }
        let mut a = coverage(root, base, &before, rule)?;
        let mut b = coverage(root, &merge, &after, rule)?;
        let reason = a.uncertain.clone().or_else(|| b.uncertain.clone());
        if reason.is_some() {
            widen(&mut a, &before, rule)?;
            widen(&mut b, &after, rule)?;
        }
        let scope = if reason.is_some() {
            "package"
        } else {
            "precise"
        };
        let changed = a
            .paths
            .union(&b.paths)
            .filter(|p| before.get(*p) != after.get(*p))
            .cloned()
            .collect::<Vec<_>>();
        let mut row = json!({"id":rule.id,"scope":scope,"reason":reason,"changed":changed,"required":!changed.is_empty()});
        let inputs: Tree = b
            .paths
            .iter()
            .filter_map(|p| after.get(p).map(|id| (p.clone(), id.clone())))
            .collect();
        if changed.is_empty() {
            row["status"] = json!(EvidenceStatus::Unaffected);
        } else {
            let result = (|| -> Result<()> {
                for p in rule.roots.iter().chain(&rule.shared) {
                    ensure!(after.contains_key(p), "Missing required input {p}");
                }
                let item = if generate {
                    if let Some((id, files)) = &reviewed {
                        let mut local = coverage(root, id, files, rule)?;
                        if reason.is_some() {
                            widen(&mut local, files, rule)?;
                        } else {
                            ensure!(
                                local.uncertain.is_none(),
                                "Reviewed input coverage is uncertain"
                            );
                        }
                        let stale: BTreeSet<_> = local
                            .paths
                            .union(&b.paths)
                            .filter(|p| {
                                local.paths.contains(*p) != b.paths.contains(*p)
                                    || files.get(*p) != after.get(*p)
                            })
                            .collect();
                        ensure!(
                            stale.is_empty(),
                            "Reviewed inputs differ from proposed merge: {stale:?}"
                        );
                    }
                    let result = &input["results"][&rule.id];
                    let reviewer = arg(input, "reviewer")?;
                    let mut record = json!({"reviewer":reviewer,"status":result["status"],"context":result["context"],
                        "fixtureDigest":result["fixtureDigest"],"inputs":inputs,"scope":scope});
                    if reviewed.is_some() {
                        record["checks"] = result["checks"].clone();
                    }
                    out["cases"][&rule.id] = record.clone();
                    record
                } else {
                    let evidence = existing.as_ref().map_err(|e| anyhow::anyhow!("{e}"))?;
                    ensure!(
                        evidence["repository"] == repository && evidence["version"] == 1,
                        "Wrong repository or evidence version"
                    );
                    evidence["cases"][&rule.id].clone()
                };
                ensure!(item.is_object(), "Missing case");
                row["reviewer"] = json!(arg(&item, "reviewer")?);
                row["context"] = item["context"].clone();
                ensure!(
                    item["status"] == EvidenceStatus::Passed,
                    "Missing or failed review"
                );
                if let Some(checks) = item.get("checks") {
                    ensure!(
                        checks["component"] == "passed"
                            && checks["screen"] == "passed"
                            && checks
                                .as_object()
                                .is_some_and(|c| c.values().all(|v| v == "passed")),
                        "Missing or failed review checks"
                    );
                }
                ensure!(
                    matches!(
                        item["context"].as_str(),
                        Some("app" | "component" | "simulated")
                    ),
                    "Specify app, component or simulated review context"
                );
                if rule.real_app {
                    ensure!(item["context"] == "app", "Requires a real app check");
                }
                if item["context"] == "simulated" {
                    let fixture = arg(&item, "fixtureDigest")?;
                    ensure!(
                        fixture.len() == 64 && oid(fixture),
                        "Missing fixture digest"
                    );
                    row["fixture"] = json!("Private simulation, self-reported only");
                }
                ensure!(item["scope"] == scope, "Review scope changed");
                let recorded: Tree = serde_json::from_value(item["inputs"].clone())
                    .context("Missing or invalid input list")?;
                let stale = recorded
                    .keys()
                    .chain(inputs.keys())
                    .filter(|p| recorded.get(*p) != inputs.get(*p))
                    .collect::<BTreeSet<_>>();
                row["stale"] = json!(stale);
                ensure!(stale.is_empty(), "Stale or incomplete inputs");
                Ok(())
            })();
            if let Err(e) = result {
                report["passed"] = json!(false);
                row["status"] = json!(EvidenceStatus::Blocked);
                row["error"] = json!(e.to_string());
                report["errors"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!(format!("{}: {e}", rule.id)));
            } else {
                row["status"] = json!(EvidenceStatus::Passed);
            }
        }
        report["cases"].as_array_mut().unwrap().push(row);
    }
    if generate {
        report["record"] = out;
    }
    Ok(report)
}

pub(crate) fn from_review(input: &Value, snapshot: &Path) -> Result<Value> {
    let report = verify(input, Some(snapshot))?;
    ensure!(
        report["passed"] == true,
        "Review evidence blocked: {}",
        report["errors"]
    );
    Ok(report)
}

pub fn run(input: &Value) -> Result<Value> {
    Ok(verify(input, None).unwrap_or_else(|e|json!({
        "passed":false,"repository":input["repository"],"base":input["base"],"head":input["head"],
        "reviewerSource":"self-reported","errors":[format!("{e:#}")]
    })))
}
