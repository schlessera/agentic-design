use crate::status::{
    CaseStatus, EventStatus, Flow, ImplementationStatus, OriginStatus, ReconciliationStatus,
    RefreshStatus, RevisionStatus,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use uuid::Uuid;

pub mod candidate;
mod saved;
mod workflow;
pub use workflow::round_number;

pub fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
pub fn arg<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("Missing {key}"))
}

/// What an agent may do without the reviewer.
pub const PERMISSIONS: [&str; 2] = ["preview", "review"];

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Task {
    pub name: String,
    pub feature: String,
    pub standalone: bool,
    #[serde(default = "yes")]
    pub baseline: bool,
    #[serde(default = "native")]
    pub execution: String,
    pub options: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_scope: Option<crate::scope::Scope>,
    pub automation: Value,
    #[serde(skip_serializing_if = "Flow::is_null")]
    pub implementation: Flow<ImplementationStatus>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub implementation_history: Vec<Flow<ImplementationStatus>>,
    #[serde(skip_serializing_if = "Value::is_null")]
    pub prepared_patch: Value,
    pub locked_id: Option<String>,
    pub lock_history: Vec<Value>,
    pub part_locks: Vec<Value>,
    pub cases: Vec<Case>,
    pub view: String,
    pub view_settings: Value,
    pub reconciliation: Flow<ReconciliationStatus>,
    pub integration: Value,
    pub pending_lock: Value,
    pub materials: Vec<Value>,
    pub refresh: Flow<RefreshStatus>,
    pub id: String,
    pub checkout: PathBuf,
    // Standalone prototypes have an independent working directory. Retain the
    // originating project for discovery without changing the execution root.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_checkout: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_origin: Option<Binding>,
    pub head: String,
    pub branch: String,
    pub index: String,
    pub story: String,
    pub workspace_pi: bool,
    pub host: String,
    pub session_id: String,
    pub marker: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<Handoff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listener_key: Option<String>,
    pub mode: String,
    pub policy: String,
    pub delegation: String,
    pub decision: String,
    pub reserved: bool,
    pub revisions: Vec<Revision>,
    pub events: Vec<Event>,
}

fn yes() -> bool {
    true
}
fn native() -> String {
    "native".into()
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Case {
    pub id: String,
    pub title: String,
    pub story: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub theme: Option<String>,
    pub view: Option<String>,
    #[serde(default = "yes")]
    pub required: bool,
    pub status: CaseStatus,
    pub revision_id: Option<String>,
    pub observation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_observation_id: Option<String>,
    pub history: Vec<String>,
    pub note: Option<String>,
    pub error: Option<String>,
    pub steps: Vec<Value>,
}

/// The T3 thread that a task was created in.
#[derive(Serialize, Deserialize, Clone)]
pub struct Binding {
    pub thread: String,
    pub grant: String,
    // The latest message just before the active delivery. Stop history reads
    // here, even when a long-running T3 turn keeps the message queued.
    pub cursor: Option<(String, i64)>,
}

// A replacement listens on its own binding. It never inherits a second
// task's marker, and transferring the listener's task cannot forward ours.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Handoff {
    pub listener: String,
    pub id: String,
    pub temporary_key: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Revision {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub role: String,
    pub title: Option<String>,
    pub intent: Option<String>,
    pub case_id: Option<String>,
    pub superseded: bool,
    pub previous_id: Option<String>,
    pub references: Vec<Value>,
    pub screen_preview: Option<String>,
    pub screen_review: Option<String>,
    pub screen_note: Option<String>,
    pub catalog: crate::catalog::Catalog,
    pub explorer: Option<String>,
    pub framework: Option<String>,
    pub simulated: bool,
    pub views: Vec<String>,
    pub refreshed: bool,
    pub base_id: Option<String>,
    pub id: String,
    pub label: String,
    pub status: RevisionStatus,
    pub parent: Option<String>,
    pub attempt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_server: Option<String>,
    pub preview: Option<String>,
    pub error: Option<String>,
    pub note: Option<String>,
    pub review: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_copy: Option<WorkingCopy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rejected_digest: Option<String>,
    pub observations: Vec<Observation>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct WorkingCopy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<crate::scope::Scope>,
    pub id: String,
    pub owner: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Observation {
    #[serde(flatten)]
    pub context: serde_json::Map<String, Value>,
    pub id: String,
    pub kind: String,
    pub revision_id: String,
    pub attempt: String,
    pub hash: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Event {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<Reply>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_hash: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub request_aliases: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_status: Option<OriginStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comparison: Option<Value>,
    pub count: Option<usize>,
    pub references: Vec<Value>,
    pub result_ids: Vec<String>,
    pub case_id: Option<String>,
    pub redirect: bool,
    pub status_note: Option<String>,
    pub id: String,
    pub request_id: String,
    pub kind: String,
    pub text: String,
    pub revision_id: Option<String>,
    pub region: Option<String>,
    pub observation_id: Option<String>,
    pub status: EventStatus,
    pub result_id: Option<String>,
    #[serde(default)]
    pub received_by: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Reply {
    pub host: String,
    pub text: String,
}

impl Event {
    pub fn owns(&self, rid: &str) -> bool {
        self.result_id.as_deref() == Some(rid) || self.result_ids.iter().any(|id| id == rid)
    }
    pub fn slots(&self) -> Vec<String> {
        if self.result_ids.is_empty() {
            self.result_id.iter().cloned().collect()
        } else {
            self.result_ids.clone()
        }
    }

    pub fn receipt(&self) -> Value {
        let mut receipt = json!(self);
        receipt.as_object_mut().unwrap().remove("receivedBy");
        receipt.as_object_mut().unwrap().remove("requestHash");
        receipt.as_object_mut().unwrap().remove("requestAliases");
        receipt
    }

    fn receipt_for(&self, request: &str) -> Value {
        let mut receipt = self.receipt();
        if self.request_id != request {
            receipt["requestId"] = json!(request);
            receipt["duplicate"] = json!(true);
        }
        receipt
    }
}

impl Revision {
    // A pending render needs the agent to act. It will never advance by polling.
    pub fn describe_review(&self, reply: &mut Value) {
        if self.status == RevisionStatus::Pending {
            reply["buildComplete"] = json!(true);
            reply["nextAction"] = json!("review.record");
            let evidence = |screen: bool| {
                self.observations.iter().find(|o| {
                    o.kind == "render"
                        && Some(&o.attempt) == self.attempt.as_ref()
                        && !o.context.contains_key("caseId")
                        && (o.context.get("view") == Some(&json!("screen"))) == screen
                })
            };
            if let Some(component) = evidence(false) {
                let mut ids = json!({"revisionId":self.id,"observationId":component.id});
                if let Some(screen) = evidence(true) {
                    ids["screenObservationId"] = json!(screen.id);
                    reply["screenVerdictRequired"] =
                        json!(self.simulated || screen.hash != component.hash);
                }
                reply["reviewInput"] = ids;
                reply["simulated"] = json!(self.simulated);
            }
        }
    }

    pub fn draft(label: String, parent: Option<String>) -> Self {
        Self {
            id: id(),
            label,
            status: RevisionStatus::Draft,
            parent,
            attempt: None,
            preview: None,
            error: None,
            note: None,
            review: None,
            host: None,
            working_copy: None,
            observations: vec![],
            ..Default::default()
        }
    }

    pub fn editable(&self) -> bool {
        matches!(
            self.status,
            RevisionStatus::Draft | RevisionStatus::Interrupted | RevisionStatus::Failed
        )
    }

    pub fn observe(&mut self, kind: &str, hash: Option<String>) -> Result<Observation> {
        let obs = Observation {
            id: id(),
            revision_id: self.id.clone(),
            kind: kind.into(),
            hash,
            attempt: self.attempt.clone().context("No active attempt")?,
            ..Default::default()
        };
        self.observations.push(obs.clone());
        Ok(obs)
    }
}

impl Task {
    pub fn new(input: &Value, checkout: PathBuf, head: String, index: String) -> Result<Self> {
        let host = input["host"].as_str().unwrap_or("cli");
        let mode = input["mode"].as_str().unwrap_or("temporary");
        let policy = input["policy"].as_str().unwrap_or("reported");
        ensure!(matches!(host, "cli" | "pi" | "t3"), "Unknown host");
        ensure!(
            matches!(mode, "persistent" | "temporary"),
            "Unknown connection mode"
        );
        ensure!(
            matches!(policy, "reported" | "verified"),
            "Unknown delegation policy"
        );
        let (session_id, marker) = if host == "cli" {
            (id(), id())
        } else {
            (
                arg(input, "sessionId")?.to_owned(),
                arg(input, "marker")?.to_owned(),
            )
        };
        let story = input["story"].as_str().unwrap_or("auto");
        ensure!(
            !story.is_empty()
                && story.len() <= 512
                && story
                    .chars()
                    .all(|c| c.is_alphanumeric() || "-_.:/ ".contains(c))
                && !story.contains(".."),
            "Invalid story id"
        );
        let execution = input["execution"].as_str().unwrap_or("native");
        ensure!(
            matches!(execution, "native" | "container"),
            "Unknown execution mode"
        );
        let view = input["view"].as_str().unwrap_or("component");
        ensure!(
            matches!(view, "component" | "screen"),
            "Unknown comparison view"
        );
        let name = input["name"]
            .as_str()
            .or_else(|| checkout.file_name()?.to_str())
            .unwrap_or("Design")
            .to_owned();
        let mut task = Self {
            name,
            feature: input["feature"].as_str().unwrap_or(story).to_owned(),
            baseline: input["baseline"].as_bool().unwrap_or(true),
            standalone: input["standalone"].as_bool().unwrap_or(false),
            origin_checkout: if input["standalone"] == true {
                input["originCheckout"].as_str().map(PathBuf::from)
            } else {
                None
            },
            execution: execution.into(),
            options: input["options"]
                .as_object()
                .cloned()
                .unwrap_or_default()
                .into(),
            view: view.into(),
            view_settings: json!({"sync":true}),
            id: id(),
            checkout,
            head,
            index,
            story: story.into(),
            host: host.into(),
            session_id,
            marker,
            handoff: None,
            listener_key: None,
            mode: mode.into(),
            policy: policy.into(),
            delegation: "none".into(),
            decision: "reviewer".into(),
            reserved: false,
            revisions: vec![Revision::draft("Current".into(), None)],
            events: vec![],
            ..Default::default()
        };
        if input["delegate"] == true {
            task.decide("agent", false)?;
        }
        if let Some(brief) = input["brief"].as_str() {
            task.submit(&json!({"requestId":id(),"text":brief,"count":input["count"]}))?;
        }
        Ok(task)
    }

    // The bound session lives only as long as its workspace-owned Pi process.
    // Also run this during store recovery after an unclean service exit.
    pub fn release_pi(&mut self) {
        if !self.workspace_pi {
            return;
        }
        self.workspace_pi = false;
        if self.handoff.is_some() {
            return;
        }
        self.host = "cli".into();
        self.session_id = id();
        self.marker = id();
        self.listener_key = None;
        for event in &mut self.events {
            if event.status == EventStatus::Received {
                event.status = EventStatus::Saved;
                event.received_by = None;
            }
        }
        for revision in self.revisions.iter_mut().skip(1) {
            if revision.status == RevisionStatus::Building {
                revision.status = RevisionStatus::Interrupted;
                revision.error = Some("Pi disconnected. Retry this preview.".into());
            }
        }
    }

    pub fn listener(&self) -> &str {
        self.handoff.as_ref().map_or(&self.id, |h| &h.listener)
    }

    pub fn unfinished(&self) -> bool {
        self.events.iter().any(|e| e.status != EventStatus::Acted)
    }

    pub fn transfer(&mut self, to: &Task) -> Result<()> {
        for revision in &mut self.revisions {
            if revision.review.is_some() && revision.host.is_none() {
                revision.host = Some(self.host.clone());
            }
        }
        for event in &mut self.events {
            if event.status == EventStatus::Received {
                event.status = EventStatus::Saved;
                event.received_by = None;
            }
        }
        if to.mode == "temporary" {
            self.mode = "temporary".into();
        }
        if to.policy == "verified" {
            self.policy = "verified".into();
        }
        self.delegation = "none".into();
        self.decide("reviewer", true)?;
        self.host = to.host.clone();
        self.session_id = to.session_id.clone();
        self.handoff = Some(Handoff {
            listener: to.id.clone(),
            id: id(),
            temporary_key: if self.mode == "temporary" {
                Some(
                    to.listener_key
                        .clone()
                        .context("Reconnect the chosen agent")?,
                )
            } else {
                None
            },
        });
        Ok(())
    }

    pub fn decide(&mut self, choice: &str, user: bool) -> Result<()> {
        match choice {
            "reviewer" => {
                self.decision = "reviewer".into();
                self.reserved = true;
            }
            "agent" if user => {
                self.decision = "agent".into();
                self.delegation = "user".into();
                self.reserved = false;
            }
            "agent" => {
                ensure!(!self.reserved, "The reviewer has reserved this choice");
                if self.delegation != "user" {
                    self.delegation = "agent".into();
                }
                if self.policy == "reported" {
                    self.decision = "agent".into()
                }
            }
            _ => bail!("Expected reviewer or agent"),
        }
        Ok(())
    }

    pub fn revision(&self, id: &str) -> Result<&Revision> {
        self.revisions
            .iter()
            .find(|r| r.id == id)
            .context("Unknown revision in task")
    }

    pub fn edit(&mut self, id: &str) -> Result<&mut Revision> {
        self.revisions
            .iter_mut()
            .find(|r| r.id == id)
            .context("Unknown revision in task")
    }

    pub fn submit(&mut self, input: &Value) -> Result<Value> {
        let text = arg(input, "text")?;
        ensure!(text.len() <= 32768, "Feedback too long");
        let request = arg(input, "requestId")?;
        let revision = input["revisionId"].as_str();
        let observation = input["observationId"].as_str();
        let region = input["region"].as_str();
        let case_id = input["caseId"].as_str();
        let count = if !input["count"].is_null() {
            Some(
                input["count"]
                    .as_u64()
                    .filter(|n| (1..=26).contains(n))
                    .context("Choose 1 to 26 alternatives")? as usize,
            )
        } else {
            None
        };
        let redirect = input["redirect"] == true;
        let ask = input["ask"] == true;
        ensure!(
            !ask || (count.is_none() && !redirect && case_id.is_none()),
            "Questions cannot request variations or state changes"
        );
        let refs = input["references"].as_array().cloned().unwrap_or_default();
        // A saved request acquires inferred references, the displayed step and
        // part locks. Retries must match what the caller sent before enrichment.
        let payload = serde_json::to_vec(&(
            text,
            revision,
            observation,
            region,
            case_id,
            redirect,
            count,
            &refs,
            input["reserveChoice"] == true,
        ))?;
        let request_hash = format!("{:x}", Sha256::digest(payload));
        if let Some(event) = self
            .events
            .iter()
            .find(|e| e.request_id == request || e.request_aliases.iter().any(|id| id == request))
        {
            ensure!(
                ask == (event.kind == "question"),
                "Request ID already used for different feedback"
            );
            if let Some(saved) = &event.request_hash {
                ensure!(
                    saved == &request_hash,
                    "Request ID already used for different feedback"
                );
                return Ok(event.receipt_for(request));
            }
            // Older sessions only retained the resolved request.
            ensure!(
                event.text == text
                    && event.revision_id.as_deref() == revision
                    && event.observation_id.as_deref() == observation
                    && event.region.as_deref() == region
                    && event.case_id.as_deref() == case_id
                    && event.redirect == redirect
                    && (count.is_none() || event.count == count)
                    && (refs.is_empty() || event.references.starts_with(&refs)),
                "Request ID already used for different feedback"
            );
            return Ok(event.receipt());
        }
        let mut view = self.view.clone();
        let mut comparison = self.view_settings.clone();
        if let Some(r) = revision {
            let rev = self.revision(r)?;
            ensure!(
                rev.role != "implementation" && rev.visible(),
                "Select a reviewed design revision"
            );
            if let Some(obs) = observation {
                let observed = rev
                    .observations
                    .iter()
                    .find(|o| o.id == obs && Some(&o.attempt) == rev.attempt.as_ref())
                    .context("Observation does not belong to this revision")?;
                if let Some(source) = observed.context.get("view").and_then(Value::as_str) {
                    view = source.into();
                }
                for field in ["width", "height", "theme", "step"] {
                    if let Some(value) = observed.context.get(field) {
                        comparison[field] = value.clone();
                    }
                }
                if observed.context.contains_key("view") && !observed.context.contains_key("step") {
                    comparison["step"] = Value::Null;
                }
            }
        } else {
            ensure!(
                observation.is_none() && region.is_none(),
                "A visual reference needs a revision"
            );
        }
        if let Some(key) = case_id {
            ensure!(
                self.locked_id.is_some() && self.cases.iter().any(|c| c.id == key),
                "Select a case on the locked design"
            );
            ensure!(
                count.unwrap_or(1) == 1,
                "State refinements update one design in place"
            );
        }
        let references = self.resolve_references(text, refs, &view, &comparison)?;
        // A new submit after a lost response may have a different request ID.
        // Reuse only the same unresolved intent, including its resolved context.
        // Save the alias so a late retry after completion stays idempotent.
        if input["reusePending"] == true
            && input["repeat"] != true
            && !redirect
            && let Some(event) = self.events.iter_mut().rev().find(|e| {
                matches!(e.status, EventStatus::Saved | EventStatus::Received)
                    && e.request_hash.as_ref() == Some(&request_hash)
                    && ask == (e.kind == "question")
                    && e.view.as_ref() == Some(&view)
                    && e.comparison.as_ref() == Some(&comparison)
                    && e.references == references
            })
        {
            event.request_aliases.push(request.into());
            return Ok(event.receipt_for(request));
        }
        if input["reserveChoice"] == true
            || text.to_lowercase().contains("let me choose")
            || text.to_lowercase().contains("show me another round")
        {
            self.decide("reviewer", true)?;
        }
        let mut event = Event {
            request_hash: Some(request_hash),
            view: Some(view),
            comparison: Some(comparison),
            count: if ask {
                None
            } else if case_id.is_some() {
                Some(1)
            } else {
                count.or_else(|| suggested_count(text))
            },
            references,
            case_id: case_id.map(String::from),
            redirect,
            id: id(),
            request_id: request.into(),
            kind: if ask {
                "question"
            } else if self.events.is_empty() {
                "brief"
            } else {
                "feedback"
            }
            .into(),
            text: text.into(),
            revision_id: revision.map(String::from),
            region: region.map(String::from),
            observation_id: observation.map(String::from),
            status: EventStatus::Saved,
            result_id: None,
            received_by: None,
            ..Default::default()
        };
        if case_id.is_some() {
            event.kind = "refine".into()
        }
        if redirect {
            self.redirect(&mut event)?;
        }
        let result = event.receipt();
        self.events.push(event);
        Ok(result)
    }

    pub fn reply(&mut self, input: &Value) -> Result<Value> {
        let event_id = arg(input, "eventId")?;
        let text = arg(input, "text")?;
        ensure!(text.len() <= 32768, "Reply too long");
        let implementing = candidate::active(self) && self.implementation["eventId"] == event_id;
        let event = self
            .events
            .iter_mut()
            .find(|e| e.id == event_id)
            .context("Unknown event in task")?;
        // Implementations and checks end with their evidence. A report says why
        // the agent stopped. It leaves the request open, and a later one replaces it.
        let open = match event.kind.as_str() {
            "implement" => Some(implementing),
            "verify" | "recheck" => {
                Some(event.status != EventStatus::Acted || event.revision_id == self.locked_id)
            }
            _ => None,
        };
        if let Some(open) = open {
            ensure!(open, "This request was cancelled, replaced or completed");
            event.reply = Some(Reply {
                host: self.host.clone(),
                text: text.into(),
            });
            let receipt = event.receipt();
            if receipt["kind"] == "implement" {
                candidate::pause(self);
            }
            return Ok(receipt);
        }
        if let Some(reply) = &event.reply {
            ensure!(
                reply.text == text,
                "This request already has a different reply"
            );
            return Ok(event.receipt());
        }
        ensure!(
            matches!(event.kind.as_str(), "question" | "feedback" | "brief")
                && event.status != EventStatus::Acted
                && event.count.is_none()
                && event.slots().is_empty(),
            "This request needs its design work completed"
        );
        event.reply = Some(Reply {
            host: self.host.clone(),
            text: text.into(),
        });
        event.status = EventStatus::Acted;
        Ok(event.receipt())
    }

    pub fn received(&mut self, event_id: &str, claim: Option<&str>) -> Result<Value> {
        let event = self
            .events
            .iter_mut()
            .find(|e| e.id == event_id)
            .context("Unknown event in task")?;
        if event.status == EventStatus::Acted {
            return Ok(json!({"status":EventStatus::Acted}));
        }
        let changed = event.received_by.as_deref() != claim;
        event.status = EventStatus::Received;
        event.origin_status = None;
        event.received_by = claim.map(String::from);
        let slots = event.slots();
        if changed {
            for rid in slots {
                let revision = self.edit(&rid)?;
                if revision.status == RevisionStatus::Building {
                    revision.status = RevisionStatus::Interrupted;
                    revision.error = Some("The host changed. Retry with this session.".into());
                }
            }
        }
        Ok(json!({"status":EventStatus::Received}))
    }
}

fn suggested_count(text: &str) -> Option<usize> {
    let lowercase = text.to_lowercase();
    let words: Vec<_> = lowercase
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    for (i, pair) in words.windows(2).enumerate() {
        let noun = if pair[1] == "more" || pair[1] == "different" || pair[1] == "new" {
            words.get(i + 2).copied().unwrap_or("")
        } else {
            pair[1]
        };
        if [
            "direction",
            "variation",
            "alternative",
            "option",
            "concept",
            "version",
            "design",
            "idea",
            "layout",
        ]
        .iter()
        .any(|n| noun == *n || noun.strip_suffix('s') == Some(*n))
        {
            return match pair[0] {
                "one" => Some(1),
                "two" => Some(2),
                "few" | "three" => Some(3),
                "four" => Some(4),
                "five" => Some(5),
                "six" => Some(6),
                "seven" => Some(7),
                "eight" => Some(8),
                "nine" => Some(9),
                "ten" => Some(10),
                s => s.parse().ok().filter(|n| (1..=26).contains(n)),
            };
        }
    }
    None
}

impl Revision {
    pub fn visible(&self) -> bool {
        self.status == RevisionStatus::Ready
            || self.refreshed && self.status == RevisionStatus::Pending
    }
    pub fn route(&self, view: &str, story: Option<&str>) -> Option<&str> {
        if let Some(id) = story {
            // The default caller is not evidence for a different named state.
            let field = if view == "screen" {
                "screenPath"
            } else {
                "path"
            };
            return self
                .catalog
                .iter()
                .find(|row| row["id"] == id)
                .and_then(|row| row[field].as_str());
        }
        if view == "screen" {
            return self.screen_preview.as_deref();
        }
        self.preview.as_deref()
    }
}
