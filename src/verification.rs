//! Project commands belong to the local, trusted verification plan. Browser
//! requests select registered checks by ID and never supply a command line.
use crate::status::CheckStatus;
use crate::{
    model::{Task, id},
    policy,
    store::Store,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

mod evidence;
mod runner;
pub(crate) use runner::execute;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Evidence {
    NodeTest,
    Tap,
    Assertion,
    Exit,
}

fn root() -> String {
    ".".into()
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Requirement {
    pub id: String,
    pub purpose: String,
    #[serde(default = "root")]
    cwd: String,
    argv: Vec<String>,
    #[serde(default)]
    case_ids: Vec<String>,
    origin: Option<String>,
    expected_test: Option<String>,
    evidence: Option<Evidence>,
    review: Option<String>,
}

fn relative(value: &str) -> bool {
    !value.is_empty()
        && Path::new(value)
            .components()
            .all(|c| matches!(c, Component::Normal(name) if name != ".git"))
}

impl Requirement {
    fn evidence(&self) -> Evidence {
        self.evidence
            .clone()
            .unwrap_or(if self.expected_test.is_some() {
                Evidence::NodeTest
            } else {
                Evidence::Exit
            })
    }

    #[cfg(test)]
    fn validate(&self, source: &Path, task: &Task) -> Result<()> {
        self.validate_with_canon(source, None, task)
    }

    fn validate_with_canon(
        &self,
        source: &Path,
        source_canon: Option<&Path>,
        task: &Task,
    ) -> Result<()> {
        ensure!(
            (1..=128).contains(&self.id.len())
                && self
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                && !self.purpose.trim().is_empty(),
            "Specify a stable check ID and purpose"
        );
        ensure!(
            self.cwd == "." || relative(&self.cwd),
            "Use a repository-relative working directory for {}",
            self.id
        );
        let dir = if self.cwd == "." {
            let canon_ok = match source_canon {
                Some(canon) => canon == source,
                None => source.canonicalize()? == source,
            };
            ensure!(
                source.is_dir() && canon_ok,
                "Unknown or linked working directory for {}",
                self.id
            );
            source.to_path_buf()
        } else {
            let dir = source.join(&self.cwd);
            ensure!(
                dir.is_dir() && dir.canonicalize()? == dir,
                "Unknown or linked working directory for {}",
                self.id
            );
            dir
        };
        ensure!(
            self.case_ids
                .iter()
                .all(|key| task.cases.iter().any(|c| &c.id == key)),
            "Unknown case for check {}",
            self.id
        );
        ensure!(
            self.argv.first().is_some_and(|s| !s.trim().is_empty())
                && !self.argv.iter().any(|s| s.contains('\0'))
                && !self
                    .argv
                    .iter()
                    .any(|s| matches!(s.as_str(), "--version" | "-v" | "--help" | "-h"))
                && !matches!(self.argv[0].as_str(), "true" | "echo" | ":"),
            "Expected an executable project check for {}",
            self.id
        );
        if let Some(name) = &self.expected_test {
            ensure!(
                self.evidence() != Evidence::Exit,
                "Check {} requires test evidence for expectedTest",
                self.id
            );
            ensure!(relative(name), "Expected a repository test path");
            let file = dir.join(name);
            ensure!(
                file.is_file() && file.canonicalize()? == file && self.argv.contains(name),
                "Check {} must run the expected test file",
                self.id
            );
        }
        match self.evidence() {
            Evidence::NodeTest => {
                let name = self
                    .expected_test
                    .as_deref()
                    .context("Specify expectedTest for node-test")?;
                ensure!(
                    self.argv == ["node", "--test", name],
                    "Use node --test with exactly the expected test file"
                );
            }
            Evidence::Assertion => {
                ensure!(
                    self.review.as_deref().is_some_and(|s| !s.trim().is_empty()),
                    "Describe the reviewed assertion for {}",
                    self.id
                );
                evidence::validate_assertion(self, &dir)?;
            }
            Evidence::Tap | Evidence::Exit => {}
        }
        Ok(())
    }

    fn summary(&self) -> Value {
        json!({"id":self.id,"purpose":self.purpose,"caseIds":self.case_ids,
            "evidence":self.evidence(),"origin":self.origin.as_deref().unwrap_or("local")})
    }
}

fn hash(value: impl Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(&value)?)))
}

// A repair retires the prior evidence, but remains subject to the same
// requirements. Changing the policy or scope permits a different check set.
fn authority_with(
    task: &Task,
    design: &str,
    request: &Value,
    personal: &Value,
    project: &Value,
) -> Result<String> {
    let cases: Vec<_> = task
        .cases
        .iter()
        .filter(|c| c.required)
        .map(|c| json!([c.id, c.story, c.view, c.width, c.height, c.theme, c.steps]))
        .collect();
    hash(json!({
        "version":1,"task":task.id,"base":task.revisions[0].id,"head":task.head,
        "branch":task.branch,"index":task.index,"design":design,
        "designAttempt":task.revision(design)?.attempt,"execution":task.execution,
        "request":request,"scope":task.implementation["scope"],
        "scopeDigest":task.implementation["scopeDigest"],"constraints":task.part_locks,
        "cases":cases,"policy":task.policy,"autoDesign":personal["autoDesign"],
        "project":project,
    }))
}

fn binding_with(
    store: &Store,
    task: &Task,
    target: &str,
    authority: &str,
    project: &Value,
) -> Result<String> {
    let revision = task.revision(target)?;
    let source = store.snapshot(task, revision);
    let checkout_mode = match (task.execution.as_str(), project.get("execution")) {
        ("container", None) => "container",
        ("container", Some(v)) if v == "native" || v == "container" => "container",
        ("native", None) => "native",
        ("native", Some(v)) if v == "native" => "native",
        ("native", Some(v)) if v == "container" => "container",
        _ => policy::execution(&task.checkout, &task.execution)?,
    };
    let mode = policy::execution(&source, checkout_mode)?;
    hash((
        authority,
        target,
        &revision.attempt,
        mode,
        &task.implementation["sourceIdentity"],
        &task.implementation["privateFacts"]["impact"]["after"],
        &task.implementation["requirements"],
    ))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Registry {
    pub plan_id: String,
    authority: String,
    target: String,
    binding: String,
    generation: String,
    pub checks: Vec<Requirement>,
}

fn location(store: &Store, task: &Task, request: &str) -> PathBuf {
    let key = Sha256::digest(request.as_bytes());
    store.root(task).join(format!("verification-{key:x}.json"))
}

impl Registry {
    fn digest(&self) -> Result<String> {
        hash((
            &self.authority,
            &self.target,
            &self.binding,
            &self.generation,
            &self.checks,
        ))
    }

    fn read(path: &Path) -> Result<Option<Self>> {
        let bytes = match fs::read(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let plan: Self = serde_json::from_slice(&bytes)?;
        ensure!(plan.plan_id == plan.digest()?, "Verification plan changed");
        Ok(Some(plan))
    }

    pub fn load(store: &Store, task: &Task, design: &str, target: &str) -> Result<Option<Self>> {
        let request = &task.implementation["requestId"];
        let path = location(store, task, request.as_str().unwrap_or(target));
        let Some(plan) = Self::read(&path)? else {
            return Ok(None);
        };
        if plan.target != target {
            return Ok(None);
        }
        let personal = policy::settings(&store.home, "settings.json")?;
        let project = policy::settings(&task.checkout, ".agentic-design/project.json")?;
        let current = authority_with(task, design, request, &personal, &project)?;
        ensure!(
            plan.authority == current
                && plan.binding == binding_with(store, task, target, &current, &project)?,
            "Verification inputs changed. Register a new plan."
        );
        Ok(Some(plan))
    }

    pub fn register(
        store: &Store,
        task: &Task,
        design: &str,
        target: &str,
        input: &Value,
    ) -> Result<Value> {
        let checks: Vec<Requirement> = serde_json::from_value(input["checks"].clone())
            .context("Specify named project checks")?;
        ensure!(
            (1..=128).contains(&checks.len()),
            "Specify 1 to 128 project checks"
        );
        let source = store.snapshot(task, task.revision(target)?);
        let source_canon = source.canonicalize().ok();
        let mut ids = BTreeSet::new();
        for check in &checks {
            ensure!(ids.insert(&check.id), "Duplicate check ID {}", check.id);
            check.validate_with_canon(&source, source_canon.as_deref(), task)?;
        }
        ensure!(
            checks.iter().any(|c| c.evidence() != Evidence::Exit),
            "Include a test with assertion evidence"
        );
        let required = if target == design {
            crate::write_scope::requirements(&store.snapshot(task, &task.revisions[0]))?
        } else {
            task.implementation["requirements"].clone()
        };
        if !required.is_null() {
            let protected: Vec<Requirement> = serde_json::from_value(required)?;
            for item in protected {
                ensure!(
                    checks.contains(&item),
                    "Missing or changed required check {}",
                    item.id
                );
            }
        }
        let request = &task.implementation["requestId"];
        let path = location(store, task, request.as_str().unwrap_or(target));
        let personal = policy::settings(&store.home, "settings.json")?;
        let project = policy::settings(&task.checkout, ".agentic-design/project.json")?;
        let mut plan = Self {
            authority: authority_with(task, design, request, &personal, &project)?,
            binding: String::new(),
            target: target.to_string(),
            plan_id: String::new(),
            generation: id(),
            checks,
        };
        plan.binding = binding_with(store, task, target, &plan.authority, &project)?;
        // A fresh request retires evidence, not the obligations under the
        // same approved scope. Find the last plan with those inputs.
        for info in
            std::iter::once(&task.implementation).chain(task.implementation_history.iter().rev())
        {
            let prior = &info["requestId"];
            let file = location(store, task, prior.as_str().unwrap_or(target));
            let Some(previous) = Self::read(&file)? else {
                continue;
            };
            let expected_authority = if prior == request {
                plan.authority.clone()
            } else {
                authority_with(task, design, prior, &personal, &project)?
            };
            if previous.authority != expected_authority {
                continue;
            }
            if previous.binding == plan.binding && previous.checks == plan.checks {
                return Ok(previous.summary(design, target));
            }
            for old in previous.checks {
                ensure!(
                    plan.checks.iter().any(|new| new.id == old.id
                        && new.evidence() == old.evidence()
                        && new.expected_test == old.expected_test
                        && new.case_ids == old.case_ids),
                    "Retain required check {} until scope or policy changes",
                    old.id
                );
            }
            break;
        }
        plan.plan_id = plan.digest()?;
        crate::checkout::atomic(&path, &serde_json::to_vec(&plan)?)?;
        Ok(plan.summary(design, target))
    }

    fn summary(&self, design: &str, target: &str) -> Value {
        json!({"planId":self.plan_id,"revisionId":design,"candidateId":(target != design).then_some(target),
            "requirements":self.checks.iter().map(Requirement::summary).collect::<Vec<_>>()})
    }

    pub fn select(&self, ids: &[String]) -> Result<Vec<Requirement>> {
        let selected = ids.iter().collect::<BTreeSet<_>>();
        let checks = self
            .checks
            .iter()
            .filter(|c| selected.contains(&c.id))
            .cloned()
            .collect::<Vec<_>>();
        ensure!(checks.len() == ids.len(), "Unknown or duplicate check ID");
        Ok(checks)
    }
}

pub fn check(name: &str, status: CheckStatus, detail: &str) -> Value {
    json!({"name":name,"status":status,"detail":detail})
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Receipt {
    pub replay: Option<Value>,
    pub results: BTreeMap<String, Value>,
    pub diagnostics: Vec<Value>,
}

impl Receipt {
    pub fn begin(&mut self, selected: &[Requirement], destination: bool) {
        let name = if destination {
            "Destination capture"
        } else {
            "Patch replay"
        };
        self.replay = Some(check(
            name,
            CheckStatus::Interrupted,
            "Rerun verification to complete this check.",
        ));
        self.diagnostics.clear();
        for c in selected {
            self.results.insert(
                c.id.clone(),
                check(
                    &c.purpose,
                    CheckStatus::Interrupted,
                    "Rerun this project check.",
                ),
            );
        }
    }

    pub fn rows(&self, registry: Option<&Registry>, active: bool) -> Vec<Value> {
        let mut rows = self.replay.iter().cloned().collect::<Vec<_>>();
        if let Some(plan) = registry {
            for c in &plan.checks {
                let mut row = self.results.get(&c.id).cloned().unwrap_or_else(|| {
                    check(
                        &c.purpose,
                        CheckStatus::Missing,
                        "Run this registered project check.",
                    )
                });
                row["id"] = json!(c.id);
                rows.push(row);
            }
        } else {
            rows.push(check(
                "Project commands",
                CheckStatus::Missing,
                "Register named checks with verification.plan on the checkout machine.",
            ));
        }
        rows.extend(self.diagnostics.iter().cloned());
        // The journal defaults unfinished checks to interrupted so losing
        // the worker cannot leave a permanent pending status after restart.
        if active {
            for row in &mut rows {
                if row["status"] == CheckStatus::Interrupted {
                    row["status"] = json!(CheckStatus::Pending);
                    row["detail"] = json!("Verification in progress.");
                }
            }
        }
        rows
    }

    pub fn passed(&self, registry: Option<&Registry>) -> bool {
        self.replay
            .as_ref()
            .is_some_and(|v| v["status"] == CheckStatus::Passed)
            && registry.is_some_and(|p| {
                !p.checks.is_empty()
                    && p.checks.iter().all(|c| {
                        self.results
                            .get(&c.id)
                            .is_some_and(|row| row["status"] == CheckStatus::Passed)
                    })
            })
            && self
                .diagnostics
                .iter()
                .all(|v| v["status"] == CheckStatus::Passed)
    }
}
