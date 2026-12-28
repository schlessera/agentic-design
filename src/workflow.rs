//! Task-scoped lineage, decisions and verification. Every mutation here runs
//! inside the same transaction as the event or review which caused it.
use crate::model::{Case, Event, Task, arg, id};
use crate::status::{CaseStatus, EventStatus, ReconciliationStatus, RefreshStatus, RevisionStatus};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

fn match_region(words: &[&str]) -> Option<String> {
    words
        .iter()
        .rev()
        .take(6)
        .find(|s| {
            matches!(
                **s,
                "header"
                    | "footer"
                    | "navigation"
                    | "toolbar"
                    | "layout"
                    | "typography"
                    | "spacing"
                    | "title"
                    | "body"
                    | "colors"
                    | "sidebar"
                    | "annotation"
                    | "confirmation"
            )
        })
        .map(|s| (*s).into())
}

pub fn round_number(label: &str) -> Option<usize> {
    let number = label.strip_suffix(|c: char| c.is_ascii_lowercase())?;
    number.parse().ok()
}

impl Task {
    // The canvas gives an imported selection precedence over a previously
    // visited step until the reviewer clears it.
    pub fn comparison_step(&self) -> Option<&str> {
        if self.view_settings["selection"].is_object() {
            return None;
        }
        self.view_settings["step"]
            .as_str()
            .filter(|s| !s.is_empty())
    }

    pub fn resolve_references(
        &self,
        text: &str,
        mut refs: Vec<Value>,
        view: &str,
        comparison: &Value,
    ) -> Result<Vec<Value>> {
        ensure!(refs.len() <= 64, "Too many references");
        for reference in &refs {
            let r = self.revision(arg(reference, "revisionId")?)?;
            ensure!(
                r.role != "implementation" && r.visible(),
                "Select a reviewed revision"
            );
            if let Some(key) = reference["observationId"].as_str() {
                ensure!(
                    r.observations
                        .iter()
                        .any(|o| o.id == key && Some(&o.attempt) == r.attempt.as_ref()),
                    "Observation does not belong to this revision"
                );
            }
            ensure!(
                matches!(
                    reference["role"].as_str(),
                    None | Some("constraint" | "preference")
                ),
                "Unknown reference role"
            );
        }
        let text = text.to_lowercase();
        let words: Vec<_> = text
            .split(|c: char| !c.is_alphanumeric())
            .filter(|s| !s.is_empty())
            .collect();
        for (i, word) in words.iter().enumerate() {
            if round_number(word).is_none() {
                continue;
            }
            let Some(r) = self
                .revisions
                .iter()
                .rev()
                .find(|r| r.label == *word && !r.superseded && r.visible())
            else {
                continue;
            };
            if refs.iter().any(|reference| reference["revisionId"] == r.id) {
                continue;
            }
            // Both "header of 1b and footer of 1d" and "1b header and
            // 1d footer" bind a part to its own label, within the clause.
            let before = &words[i.saturating_sub(6)..i];
            let boundary = before
                .iter()
                .rposition(|w| round_number(w).is_some() || matches!(*w, "and" | "but" | "then"));
            let previous = &before[boundary.map_or(0, |n| n + 1)..];
            let after = &words[i + 1..(i + 3).min(words.len())];
            let region = match_region(previous).or_else(|| match_region(after));
            let role = if previous
                .iter()
                .rev()
                .take_while(|w| round_number(w).is_none())
                .any(|w| matches!(*w, "keep" | "must" | "require" | "lock" | "preserve"))
            {
                "constraint"
            } else {
                "preference"
            };
            refs.push(json!({"revisionId":r.id,"region":region,"role":role,"view":view}));
        }
        if !comparison["selection"].is_object()
            && let Some(step) = comparison["step"].as_str().filter(|s| !s.is_empty())
        {
            for reference in &mut refs {
                if reference.get("step").is_none() && reference.get("observationId").is_none() {
                    reference["step"] = json!(step);
                }
            }
        }
        for r in &self.part_locks {
            if !refs.contains(r) {
                refs.push(r.clone());
            }
        }
        Ok(refs)
    }

    pub fn redirect(&mut self, event: &mut Event) -> Result<()> {
        let last = self
            .revisions
            .iter()
            .filter_map(|r| round_number(&r.label))
            .max()
            .context("No round to update")?;
        let ids: Vec<_> = self
            .revisions
            .iter()
            .filter(|r| {
                !r.superseded
                    && r.case_id.is_none()
                    && !r.visible()
                    && round_number(&r.label) == Some(last)
            })
            .map(|r| r.id.clone())
            .collect();
        ensure!(!ids.is_empty(), "No unfinished alternatives");
        event.count = Some(ids.len());
        event.kind = "redirect".into();
        for key in ids {
            let old = self.edit(&key)?;
            old.superseded = true;
            old.status = RevisionStatus::Superseded;
            let mut r = crate::model::Revision::draft(old.label.clone(), old.parent.clone());
            r.previous_id = Some(key);
            r.references = event.references.clone();
            r.base_id = old.base_id.clone();
            event.result_ids.push(r.id.clone());
            self.revisions.push(r);
        }
        event.result_id = event.result_ids.first().cloned();
        self.complete_events();
        Ok(())
    }

    pub fn complete_events(&mut self) {
        let complete = self.locked_id.is_some() && self.gaps().is_empty();
        for e in &mut self.events {
            if e.kind == "implement" {
                continue;
            }
            if e.kind == "verify" {
                if complete || e.revision_id != self.locked_id {
                    e.status = EventStatus::Acted;
                }
            } else if e.kind == "recheck" {
                if self.pending_lock["revisionId"] != e.revision_id.as_deref().unwrap_or("") {
                    e.status = EventStatus::Acted;
                }
            } else if e.result_id.is_some()
                && e.slots().iter().all(|rid| {
                    self.revisions.iter().any(|r| {
                        r.id == *rid && (r.status == RevisionStatus::Ready || r.superseded)
                    })
                })
            {
                e.status = EventStatus::Acted;
            }
        }
    }

    pub fn gaps(&self) -> Vec<String> {
        let mut gaps = vec![];
        if self.reconciliation["supersededBy"].is_string() {
            gaps.push("Another task owns the combined patch".to_string());
        }
        if self.reconciliation.status() == Some(ReconciliationStatus::Proposed)
            || self.reconciliation.status() == Some(ReconciliationStatus::Conflict)
        {
            gaps.push("Resolve the competing directions before delivery".into());
        }
        if !self.pending_lock.is_null() || self.refresh["blocked"] == true {
            gaps.push("Refresh is waiting for review".into());
        }
        let Some(key) = &self.locked_id else {
            gaps.push("Choose a direction".into());
            return gaps;
        };
        if let Ok(r) = self.revision(key) {
            if r.status != RevisionStatus::Ready || r.review.is_none() || r.superseded {
                gaps.push("Review the current component".into());
            }
            if r.screen_review.is_none() {
                gaps.push("Review the screen".into());
            }
        } else {
            gaps.push("The locked revision is missing".into());
        }
        for c in &self.cases {
            if c.required && (c.revision_id.as_ref() != Some(key) || c.status != CaseStatus::Ready)
            {
                gaps.push(format!("Check {}", c.title));
            }
        }
        gaps
    }

    // Suggestions stay outside the required inventory until the reviewer
    // or agent chooses them. Never invent replay steps or change an existing case.
    pub fn coverage(&self, revision: &crate::model::Revision) -> Value {
        let render = revision.observations.iter().rev().find(|o| {
            o.kind == "render"
                && o.context.get("view") == Some(&json!("component"))
                && !o.context.contains_key("caseId")
                && Some(&o.attempt) == revision.attempt.as_ref()
        });
        let field = |key: &str| render.and_then(|o| o.context.get(key));
        let has = |feature: &str| {
            field("features")
                .and_then(Value::as_array)
                .is_some_and(|items| items.iter().any(|name| name == feature))
        };
        let dimension = |key: &str, fallback| {
            field(key)
                .or_else(|| field("selection")?.get(key))
                .and_then(Value::as_u64)
                .unwrap_or(fallback) as u32
        };
        let width = dimension("width", 390);
        let height = dimension("height", 640);
        let story = field("story").and_then(Value::as_str);
        let path = revision.route("component", story.filter(|s| *s != self.story));
        let mut suggestions = Vec::new();
        let mut suggest = |label: &str, w: u32, h: u32, theme: &str| {
            let id = format!("coverage-{w}x{h}-{theme}");
            if self.cases.iter().any(|c| {
                c.id == id
                    || (c.steps.is_empty()
                        && c.width.unwrap_or(390) == w
                        && c.height.unwrap_or(640) == h
                        && c.theme.as_deref() == Some(theme)
                        && c.view.as_deref().unwrap_or("component") == "component"
                        && revision
                            .route("component", c.story.as_deref().filter(|s| *s != self.story))
                            == path)
            }) || suggestions.iter().any(|row: &Value| row["id"] == id)
            {
                return;
            }
            let mut item = json!({"id":id,"title":format!("{label} · {w}px · {theme}"),"view":"component",
                "width":w,"height":h,"theme":theme,"required":true});
            if let Some(selected) = story {
                item["story"] = json!(selected);
            }
            suggestions.push(item);
        };
        for theme in ["light", "dark"] {
            suggest("Default", width, height, theme);
        }
        suggest("Narrow phone", 320, 640, "light");
        if has("choice") || has("disclosure") {
            suggest("Compact panel", 480, 720, "light");
        }
        suggest("Expanded", 640, 720, "dark");
        suggest("Wide", 960, 720, "light");
        if has("table") || has("navigation") || width >= 960 {
            suggest("Desktop", 1280, 800, "dark");
        }
        let interactions: Vec<_> = [
            (
                "text",
                "Check focus, empty input, long text and validation.",
            ),
            (
                "choice",
                "Navigate by keyboard, choose an option and clear the selection.",
            ),
            ("toggle", "Check both states and disabled behavior."),
            (
                "disclosure",
                "Open and dismiss the panel, then check focus returns.",
            ),
            (
                "form",
                "Check required fields, submission errors and recovery using fixtures.",
            ),
            ("table", "Check long rows, overflow and the empty state."),
            (
                "navigation",
                "Check the collapsed menu and keyboard traversal.",
            ),
            (
                "action",
                "Check focus visibility, disabled actions and progress feedback.",
            ),
        ]
        .into_iter()
        .filter_map(|(kind, hint)| has(kind).then_some(hint))
        .collect();
        json!({"suggestions":suggestions,"interactions":interactions})
    }

    pub(crate) fn set_cases(&mut self, key: &str) -> Result<()> {
        let r = self
            .revisions
            .iter()
            .find(|r| r.id == key)
            .context("Unknown revision in task")?;
        let catalog = &r.catalog;
        if self.cases.is_empty() {
            // A native catalog can contain the whole project. Seed the
            // component's examples and its caller, leaving the full catalog
            // available to the reviewer and agent for additional coverage.
            let selected = self.view_settings["selection"]["story"]
                .as_str()
                .or_else(|| self.comparison_step())
                .or_else(|| {
                    r.observations
                        .iter()
                        .find(|o| r.review.as_ref() == Some(&o.id))?
                        .context
                        .get("story")?
                        .as_str()
                })
                .and_then(|id| catalog.iter().find(|row| row["id"] == id))
                .or_else(|| {
                    catalog
                        .iter()
                        .find(|row| row["path"].as_str() == r.preview.as_deref())
                });
            let relevant = |row: &&Value| {
                if !row["id"].is_string() {
                    return false;
                }
                let Some(target) = selected else { return true };
                if r.explorer.as_deref() == Some("app") || target["id"] == row["id"] {
                    return true;
                }
                let sibling = if target["storyId"].is_string() {
                    row["storyId"] == target["storyId"]
                } else {
                    target["source"].is_string() && row["source"] == target["source"]
                };
                let caller = row["path"].as_str().is_some_and(|path| {
                    r.screen_preview
                        .as_deref()
                        .and_then(|s| s.strip_prefix(path))
                        .is_some_and(|rest| rest.is_empty() || rest.starts_with(['&', '?', '#']))
                });
                sibling || caller
            };
            let mut cases = vec![];
            for row in catalog.iter().filter(relevant) {
                let key = arg(row, "id")?.to_owned();
                cases.push(Case {
                    id: key.clone(),
                    title: row["title"].as_str().unwrap_or(&key).into(),
                    story: Some(key),
                    required: true,
                    ..Default::default()
                });
            }
            self.cases = cases;
        }
        for c in &mut self.cases {
            if c.revision_id.as_deref() == Some(key) {
                continue;
            }
            if let Some(old) = c.revision_id.replace(key.into()) {
                c.history.push(old);
            }
            // A pixel comparison may point back to a passing inspection,
            // but it never carries the verdict to a new revision.
            if c.status == CaseStatus::Ready {
                c.previous_observation_id = c.observation_id.clone();
            } else if c.status == CaseStatus::Failed {
                c.previous_observation_id = None;
            }
            c.note = None;
            c.observation_id = None;
            let available = r
                .route(
                    c.view.as_deref().unwrap_or("component"),
                    c.story.as_deref().filter(|s| *s != self.story),
                )
                .is_some();
            c.status = if available {
                CaseStatus::Pending
            } else {
                CaseStatus::Missing
            };
            c.error = (!available).then(|| "No matching preview in this revision".into());
        }
        Ok(())
    }

    pub fn inventory(&mut self, input: &Value) -> Result<()> {
        let key = self
            .locked_id
            .clone()
            .context("Lock a direction before state work")?;
        if let Some(expected) = input.get("expectedLockedId") {
            ensure!(
                *expected == key,
                "The direction changed. Check the current cases."
            );
        }
        let rows = input["cases"].as_array().context("Expected cases")?;
        ensure!(rows.len() <= 500, "Too many cases");
        for row in rows {
            let id = arg(row, "id")?;
            let title = arg(row, "title")?;
            ensure!(id.len() <= 512 && title.len() <= 1024, "Case name too long");
            let mut c: Case = serde_json::from_value(row.clone())?;
            validate_display(row)?;
            c.revision_id = None;
            c.history.clear();
            c.status = CaseStatus::default();
            c.note = None;
            c.error = None;
            c.observation_id = None;
            c.previous_observation_id = None;
            if let Some(old) = self.cases.iter_mut().find(|s| s.id == id) {
                if old.width == c.width
                    && old.height == c.height
                    && old.view == c.view
                    && old.theme == c.theme
                    && old.story == c.story
                    && old.steps == c.steps
                {
                    old.title = c.title;
                    old.required = c.required;
                    continue;
                }
                c.history = old.history.clone();
                if let Some(r) = &old.revision_id {
                    c.history.push(r.clone());
                }
                *old = c;
            } else {
                self.cases.push(c);
            }
        }
        self.set_cases(&key)
    }

    pub fn lock_direction(&mut self, input: &Value, reviewer: bool) -> Result<()> {
        let key = arg(input, "revisionId")?;
        ensure!(
            reviewer || self.decision == "agent" && !self.reserved,
            "The reviewer holds the next design choice"
        );
        let r = self.revision(key)?;
        ensure!(
            r.role != "implementation" && r.label != "Current" && !r.superseded && r.visible(),
            "Choose a current, reviewed alternative"
        );
        ensure!(
            self.refresh.status() != Some(RefreshStatus::Building)
                && r.base_id
                    .as_ref()
                    .is_none_or(|id| id == &self.revisions[0].id),
            "The source changed. Review the refreshed alternative"
        );
        if r.status != RevisionStatus::Ready {
            self.pending_lock =
                json!({"revisionId":key,"region":input["region"],"reviewer":reviewer});
            return self.queue_check(
                key,
                "recheck",
                "Inspect the refreshed revision and record a new visual review before locking.",
            );
        }
        let region = input["region"].as_str().filter(|s| !s.trim().is_empty());
        if let Some(region) = region {
            self.part_locks.retain(|p| p["region"] != region);
            let mut part =
                json!({"revisionId":key,"region":region,"role":"constraint","view":self.view});
            if let Some(step) = self.comparison_step() {
                part["step"] = json!(step);
            }
            self.part_locks.push(part);
        } else {
            if self.locked_id.as_deref() == Some(key) {
                return Ok(());
            }
            self.set_cases(key)?;
            self.locked_id = Some(key.into());
        }
        self.pending_lock = Value::Null;
        self.lock_history.push(json!({"revisionId":key,"region":region,"by":if reviewer{"reviewer"}else{"agent"},"reason":input["reason"]}));
        self.complete_events();
        if region.is_none() && input["notify"] != false {
            self.queue_verification(key)?;
        }
        Ok(())
    }

    fn queue_verification(&mut self, key: &str) -> Result<()> {
        if self.host != "cli" && !self.gaps().is_empty() {
            self.queue_check(key,"verify","Complete the locked direction. Inventory and visually verify every state and edge case, in both component and screen views.")?;
        }
        Ok(())
    }

    fn queue_check(&mut self, key: &str, kind: &str, text: &str) -> Result<()> {
        if !self.events.iter().any(|e| {
            e.kind == kind
                && e.revision_id.as_deref() == Some(key)
                && e.status != EventStatus::Acted
        }) {
            self.events.push(Event {
                id: id(),
                request_id: id(),
                text: text.into(),
                kind: kind.into(),
                revision_id: Some(key.into()),
                status: EventStatus::Saved,
                ..Default::default()
            });
        }
        Ok(())
    }

    pub fn review(&mut self, input: &Value) -> Result<Value> {
        let key = arg(input, "revisionId")?;
        let note = arg(input, "note")?;
        let passed = input
            .get("passed")
            .map_or(Some(true), Value::as_bool)
            .context("Expected a boolean review result")?;
        let host = self.host.clone();
        let current_lock = self.locked_id.clone();
        let r = self.edit(key)?;
        ensure!(
            !r.superseded && matches!(r.status, RevisionStatus::Pending | RevisionStatus::Ready),
            "No completed build waiting for review"
        );
        let image = |id: &str, screen: bool| -> Result<_> {
            r.observations.iter().find(|o| o.id == id
                    && o.kind == "render"
                    && o.attempt == r.attempt.as_deref().unwrap_or("")
                    && o.hash.is_some()
                    && (o.context.get("view") == Some(&json!("screen"))) == screen
                    && !o.context.contains_key("caseId"))
                    .context("Expected the current attempt's rendered image for the selected view. Use reviewInput from preview.build or task.get, not a replay or case capture.")
        };
        let screen_only = input["view"] == "screen";
        let oid = arg(input, "observationId")?;
        let primary = image(oid, screen_only)?;
        let sid = if screen_only {
            Some(oid)
        } else {
            input["screenObservationId"].as_str()
        };
        ensure!(
            input
                .get("screenPassed")
                .is_none_or(|v| sid.is_some() && v.is_boolean()),
            "screenPassed needs a screen observation and a boolean verdict"
        );
        if let Some(s) = sid {
            let screen = image(s, true)?;
            ensure!(
                !passed
                    || screen_only
                    || !r.simulated && primary.hash == screen.hash
                    || input["screenPassed"].is_boolean(),
                "Inspect the screen independently and set screenPassed, or review the component alone first"
            );
        }
        if !passed || input["screenPassed"] == false {
            ensure!(
                r.status == RevisionStatus::Pending && !r.refreshed && r.label != "Current",
                "Only an unrevealed alternative may be corrected in place"
            );
            r.status = RevisionStatus::Failed;
            r.error = Some(
                if input["screenPassed"] == false {
                    input["screenNote"].as_str().unwrap_or(note)
                } else {
                    note
                }
                .into(),
            );
            return Ok(json!({"status":RevisionStatus::Failed,"nextAction":"round.reserve"}));
        }
        if !screen_only {
            ensure!(
                r.review.is_none()
                    || r.review.as_deref() == Some(oid) && r.note.as_deref() == Some(note),
                "Review is already recorded"
            );
            r.review = Some(oid.into());
            r.note = Some(note.into());
            r.host = Some(host);
            for (field, slot) in [("title", &mut r.title), ("intent", &mut r.intent)] {
                if let Some(text) = input[field].as_str() {
                    *slot = Some(text.to_owned());
                }
            }
        }
        if let Some(s) = sid {
            r.screen_review = Some(s.into());
            r.screen_note = Some(input["screenNote"].as_str().unwrap_or(note).into());
        }
        if r.review.is_none() || r.views.iter().any(|v| v == "screen") && r.screen_review.is_none()
        {
            return Ok(
                json!({"status":RevisionStatus::Pending,"nextAction":"review.record","view":if r.review.is_none(){"component"}else{"screen"}}),
            );
        }
        let refine = r.case_id.clone();
        if refine.is_some() {
            ensure!(
                r.parent == current_lock || current_lock.as_deref() == Some(key),
                "The direction changed. Reapply the refinement to its current revision"
            );
        }
        r.status = RevisionStatus::Ready;
        let replaced_lock = refine.is_some() && current_lock.as_deref() != Some(key);
        if replaced_lock {
            if let Some(id) = current_lock {
                self.edit(&id)?.superseded = true;
            }
            self.set_cases(key)?;
            self.locked_id = Some(key.into());
            self.lock_history
                .push(json!({"revisionId":key,"caseId":refine,"reason":"State refinement"}));
        }
        if self.pending_lock["revisionId"] == key {
            let pending = self.pending_lock.take();
            if pending["reviewer"] == true || self.decision == "agent" && !self.reserved {
                self.lock_direction(&pending, pending["reviewer"] == true)?;
            }
        }
        self.complete_events();
        if replaced_lock {
            self.queue_verification(key)?;
        }
        Ok(json!({"status":RevisionStatus::Ready}))
    }

    pub fn review_cases(&mut self, rid: &str, entries: &[Value]) -> Result<Value> {
        let mut results = Vec::new();
        for entry in entries {
            let status = if entry["passed"] == true {
                CaseStatus::Ready
            } else {
                CaseStatus::Failed
            };
            let key = arg(entry, "caseId")?;
            if let Some(case) = self.cases.iter().find(|c| c.id == key)
                && let Some(previous) = &case.observation_id
            {
                ensure!(
                    case.status == status
                        && entry["note"] == case.note.as_deref().unwrap_or("")
                        && entry["observationId"] == *previous,
                    "A case has already been reviewed. Inspect it individually before changing its verdict"
                );
            }
            self.review_case(entry)?;
            results.push(json!({"caseId":key,"status":status}));
        }
        Ok(json!({"revisionId":rid,"results":results,"gaps":self.gaps()}))
    }

    pub fn review_case(&mut self, input: &Value) -> Result<()> {
        let key = arg(input, "revisionId")?;
        ensure!(
            self.locked_id.as_deref() == Some(key),
            "Review the current locked revision"
        );
        let case_id = arg(input, "caseId")?;
        let oid = arg(input, "observationId")?;
        let r = self.revision(key)?;
        ensure!(!r.superseded, "Case belongs to a superseded revision");
        let o = r
            .observations
            .iter()
            .find(|o| {
                o.id == oid
                    && o.hash.is_some()
                    && o.context.get("caseId").and_then(Value::as_str) == Some(case_id)
                    && Some(&o.attempt) == r.attempt.as_ref()
            })
            .context("Use the current image for this case")?
            .clone();
        let c = self
            .cases
            .iter_mut()
            .find(|c| c.id == case_id)
            .context("Unknown case")?;
        ensure!(
            c.status != CaseStatus::Missing && c.revision_id.as_deref() == Some(key),
            "No matching preview"
        );
        ensure!(
            o.context
                .get("steps")
                .map_or(c.steps.is_empty(), |steps| steps.as_array()
                    == Some(&c.steps)),
            "Case steps changed. Capture again"
        );
        for (field, expected) in [
            ("width", json!(c.width)),
            ("height", json!(c.height)),
            ("view", json!(c.view)),
            ("theme", json!(c.theme)),
            ("story", json!(c.story)),
        ] {
            let actual = o.context.get(field);
            let matches = if !expected.is_null() {
                actual == Some(&expected)
            } else if o.kind == "render" {
                // A reset from an explicit override to the case default is a
                // change too. Browser evidence can include resolved settings.
                actual.is_none() || field == "view" && actual == Some(&json!("component"))
            } else {
                true
            };
            ensure!(matches, "Case {field} changed. Capture again");
        }
        c.status = if input["passed"] == false {
            CaseStatus::Failed
        } else {
            CaseStatus::Ready
        };
        c.note = Some(arg(input, "note")?.into());
        c.observation_id = Some(oid.into());
        self.complete_events();
        Ok(())
    }
    pub fn workflow(&mut self, op: &str, input: &Value, reviewer: bool) -> Result<()> {
        if op.starts_with("direction.") {
            ensure!(
                self.reconciliation.status() != Some(ReconciliationStatus::Proposed),
                "Resolve the proposed combination before changing either lock"
            );
        }
        match op {
            "direction.lock" | "direction.confirm" => self.lock_direction(input, reviewer)?,
            "direction.unlock" => {
                ensure!(
                    reviewer || self.decision == "agent" && !self.reserved,
                    "The reviewer holds the next choice"
                );
                if let Some(region) = input["region"].as_str() {
                    self.part_locks.retain(|r| r["region"] != region);
                } else {
                    self.locked_id = None;
                }
                self.pending_lock = Value::Null;
                self.complete_events();
            }
            "state.inventory" => self.inventory(input)?,
            "state.review" => self.review_case(input)?,
            "comparison.set" => {
                validate_display(input)?;
                if let Some(view) = input["view"].as_str() {
                    self.view = view.into();
                }
                for key in [
                    "theme",
                    "width",
                    "height",
                    "sync",
                    "step",
                    "positions",
                    "camera",
                    "selection",
                ] {
                    if let Some(value) = input.get(key) {
                        self.view_settings[key] = value.clone();
                    }
                }
            }
            _ => bail!("Unknown workflow operation"),
        }
        Ok(())
    }
}

fn validate_display(input: &Value) -> Result<()> {
    for name in ["width", "height"] {
        if let Some(value) = input.get(name).filter(|v| !v.is_null()) {
            ensure!(
                value.as_u64().is_some_and(|v| (100..=8192).contains(&v)),
                "Invalid viewport {name}"
            );
        }
    }
    ensure!(
        matches!(input["view"].as_str(), None | Some("component" | "screen")),
        "Invalid comparison view"
    );
    Ok(())
}

/// Captures retain the observation's settings and revision. A different live
/// viewport is never inferred from the current state of the workspace.
pub fn comparison(store: &crate::store::Store, t: &Task, input: &Value) -> Result<Value> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Revision;

    #[test]
    fn feedback_keeps_parts_and_screen_from_an_earlier_observation() -> Result<()> {
        let mut task = Task {
            view: "component".into(),
            view_settings: json!({"width":1280,"step":"start"}),
            ..Task::default()
        };
        for label in ["1b", "1d"] {
            let mut r = Revision::draft(label.into(), None);
            r.status = RevisionStatus::Ready;
            r.attempt = Some(id());
            task.revisions.push(r);
        }
        let header = &mut task.revisions[0];
        let obs = header.observe("capture", Some("image".into()))?;
        let context = json!({"view":"screen","width":390,"step":"review"});
        header.observations[0].context = context.as_object().unwrap().clone();
        let header_id = header.id.clone();
        let footer_id = task.revisions[1].id.clone();
        for (i, text) in [
            "I like the header of 1b and the footer of 1d.",
            "I like 1b's header and 1d's footer.",
            "I like the header of 1b. Keep the footer of 1d.",
        ]
        .into_iter()
        .enumerate()
        {
            let receipt = task.submit(&json!({"requestId":id(), "revisionId":header_id,
                "observationId":obs.id,"text":text}))?;
            assert_eq!(receipt["comparison"], json!({"width":390,"step":"review"}));
            let refs = &receipt["references"];
            assert_eq!(
                refs[0],
                json!({"revisionId":header_id,"region":"header","view":"screen",
                "step":"review","role":"preference"})
            );
            assert_eq!(
                refs[1],
                json!({"revisionId":footer_id,"region":"footer","view":"screen",
                "step":"review","role":if i==2 {"constraint"} else {"preference"}})
            );
        }
        Ok(())
    }
}
