//! A build projection is a set of readable inputs. Delivery separately pins
//! the allowed delta, including any restrictions inherited from the project.
use crate::{delivery, logs::process::LoggedCommand, model::Task, policy};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    io::{Seek, Write},
    path::Path,
    process::Command,
};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Story,
    Component,
    Feature,
    Shared,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
#[serde(rename_all = "camelCase")]
enum Role {
    Source,
    Story,
    Test,
    Style,
    Asset,
    Config,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Scope {
    kind: Kind,
    paths: BTreeSet<String>,
    #[serde(default)]
    exclude: BTreeSet<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    story: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    packages: Option<BTreeSet<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    roles: Option<BTreeSet<Role>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    all_edits: Option<bool>,
}

fn safe(path: &str) -> bool {
    !path.contains(['\\', '*', '?', '[', ']'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|s| {
            !matches!(
                s,
                "" | "." | ".." | ".git" | "node_modules" | ".agentic-design"
            )
        })
}

fn under(path: &str, paths: &BTreeSet<String>) -> bool {
    paths.iter().any(|p| Path::new(path).starts_with(p))
}

fn role(path: &str) -> Role {
    let name = path.rsplit('/').next().unwrap_or_default();
    let ext = name.rsplit('.').next().unwrap_or_default();
    if path
        .split('/')
        .any(|p| matches!(p, ".storybook" | ".github"))
        || name.contains(".config.")
        || matches!(
            name,
            "package.json"
                | "package-lock.json"
                | "bun.lock"
                | "bun.lockb"
                | "pnpm-lock.yaml"
                | "yarn.lock"
                | "AGENTS.md"
                | "CLAUDE.md"
                | ".npmrc"
        )
        || name.starts_with("tsconfig")
    {
        Role::Config
    } else if matches!(
        ext,
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" | "vue" | "mdx"
    ) && (name.ends_with(&format!(".stories.{ext}"))
        || name.ends_with(&format!(".story.{ext}")))
    {
        Role::Story
    } else if name.contains(".test.")
        || name.contains(".spec.")
        || path
            .split('/')
            .any(|p| matches!(p, "tests" | "test" | "__tests__"))
    {
        Role::Test
    } else if matches!(ext, "css" | "scss" | "sass" | "less") {
        Role::Style
    } else if matches!(
        ext,
        "svg" | "png" | "webp" | "jpeg" | "jpg" | "woff" | "woff2" | "gif" | "ico"
    ) {
        Role::Asset
    } else {
        Role::Source
    }
}

fn owner(root: &Path, path: &str) -> String {
    Path::new(path)
        .ancestors()
        .find(|dir| {
            root.join(dir)
                .join("package.json")
                .symlink_metadata()
                .is_ok_and(|m| m.is_file())
        })
        .and_then(|dir| dir.to_str())
        .filter(|p| !p.is_empty())
        .unwrap_or(".")
        .into()
}

impl Scope {
    fn parse(value: &Value) -> Result<Self> {
        let scope: Self = serde_json::from_value(value.clone())
            .context("Specify write scope kind and repository-relative paths")?;
        ensure!(
            !scope.paths.is_empty() && scope.paths.iter().chain(&scope.exclude).all(|p| safe(p)),
            "Specify explicit repository-relative write paths or directories without globs"
        );
        ensure!(
            scope
                .packages
                .as_ref()
                .is_none_or(|ps| !ps.is_empty() && ps.iter().all(|p| p == "." || safe(p))),
            "Invalid owning package paths"
        );
        ensure!(
            scope.roles.as_ref().is_none_or(|roles| !roles.is_empty()),
            "Specify at least one allowed file role"
        );
        if let Some(name) = &scope.story {
            ensure!(
                scope.kind == Kind::Story
                    && !name.trim().is_empty()
                    && scope.paths.len() == 1
                    && scope.paths.iter().all(|p| role(p) == Role::Story),
                "A named story or variant requires exactly one story file"
            );
        }
        Ok(scope)
    }

    fn restrict(&mut self, limit: &Self) -> Result<()> {
        // Never silently ignore a disjoint request. The caller needs a smaller
        // proposal or an explicit change to the original grant.
        if limit.kind == Kind::Story {
            ensure!(
                self.kind == Kind::Story,
                "Story-only write scope cannot include production changes"
            );
        } else if limit.kind == Kind::Component {
            ensure!(
                matches!(self.kind, Kind::Component | Kind::Story),
                "Component scope cannot expand to application or shared changes"
            );
        } else if limit.kind == Kind::Feature {
            ensure!(
                self.kind != Kind::Shared,
                "A shared change requires an explicit scope expansion"
            );
        }
        if let Some(story) = &limit.story {
            ensure!(
                self.story.as_ref().is_none_or(|s| s == story),
                "Named story conflicts with the approved scope"
            );
            self.story = Some(story.clone());
        }
        ensure!(
            self.paths.iter().all(|p| under(p, &limit.paths)),
            "Requested paths exceed the approved write scope"
        );
        self.exclude.extend(limit.exclude.iter().cloned());
        if let Some(roles) = &limit.roles {
            ensure!(
                self.roles.as_ref().is_none_or(|r| r.is_subset(roles)),
                "File roles exceed the approved scope"
            );
            self.roles.get_or_insert_with(|| roles.clone());
        }
        if let Some(packages) = &limit.packages {
            ensure!(
                self.packages.as_ref().is_none_or(|p| p.is_subset(packages)),
                "Package ownership exceeds the approved scope"
            );
            self.packages.get_or_insert_with(|| packages.clone());
        }
        Ok(())
    }

    fn permits(&self, path: &str, package: &str) -> Result<()> {
        ensure!(
            safe(path) && under(path, &self.paths) && !under(path, &self.exclude),
            "outside the approved write paths"
        );
        ensure!(
            self.packages.as_ref().is_none_or(|p| p.contains(package)),
            "unapproved package owner"
        );
        let file_role = role(path);
        ensure!(
            self.kind != Kind::Story || file_role == Role::Story,
            "story-only requests can only change stories"
        );
        ensure!(
            self.roles.as_ref().is_none_or(|r| r.contains(&file_role)),
            "unapproved {file_role:?} role"
        );
        ensure!(
            file_role != Role::Config || self.paths.contains(path),
            "configuration changes need an exact file grant"
        );
        Ok(())
    }
}

/// Whether the most recent guidance about it limits this task to its stories.
pub(crate) fn story_only(task: &Task) -> bool {
    task.events
        .iter()
        .rev()
        .filter(|e| matches!(e.kind.as_str(), "brief" | "feedback" | "refine"))
        .find_map(|event| limits_to_stories(&event.text))
        .unwrap_or(false)
}

/// Compare whole words, so "chat history only" never reads as "story only".
fn limits_to_stories(text: &str) -> Option<bool> {
    const LIMITS: [&str; 9] = [
        "storybook only",
        "only in storybook",
        "only storybook",
        "story only",
        "stories only",
        "only change stories",
        "histoire only",
        "only in histoire",
        "only histoire",
    ];
    const LIFTS: [&str; 3] = ["not only stories", "not just stories", "not just storybook"];
    let phrases = |list: &[&'static str]| -> Vec<Vec<&str>> {
        list.iter().map(|p| p.split(' ').collect()).collect()
    };
    let (limits, lifts) = (phrases(&LIMITS), phrases(&LIFTS));
    let text = text.to_lowercase();
    let mut lifted = false;
    for clause in text.split(|c: char| ",.;:!?()\n".contains(c)) {
        let words: Vec<_> = clause
            .split(|c: char| !c.is_alphanumeric())
            .filter(|word| !word.is_empty())
            .collect();
        for at in 0..words.len() {
            let starts = |list: &[Vec<&str>]| list.iter().any(|p| words[at..].starts_with(p));
            if !starts(&limits) {
                lifted |= starts(&lifts);
            } else if at > 0 && matches!(words[at - 1], "not" | "longer") {
                lifted = true;
            } else {
                return Some(true);
            }
        }
    }
    lifted.then_some(false)
}

fn inferred(task: &Task, story: bool) -> Result<Scope> {
    let component = task.options["component"].as_str().map(|name| {
        let package = task.options["package"].as_str().unwrap_or(".");
        if package != "." && !Path::new(name).starts_with(package) {
            format!("{package}/{name}")
        } else {
            name.to_string()
        }
    });
    let selected = task.view_settings["selection"]["story"]
        .as_str()
        .unwrap_or(&task.story);
    let source = task
        .revisions
        .iter()
        .find(|r| Some(&r.id) == task.locked_id.as_ref())
        .or_else(|| task.revisions.first())
        .and_then(|r| {
            r.catalog.iter().find(|row| {
                if selected == "auto" {
                    r.preview.as_ref().is_some_and(|path| row["path"] == *path)
                } else {
                    row["id"] == selected
                }
            })
        })
        .and_then(|row| row["source"].as_str())
        .map(|path| path.strip_prefix("./").unwrap_or(path).to_owned());
    let path = if story {
        component
            .filter(|p| role(p) == Role::Story)
            .or(source.filter(|p| role(p) == Role::Story))
    } else {
        component
    };
    let path =
        path.context("Choose an explicit write scope with the owning files before editing")?;
    let kind = if role(&path) == Role::Story {
        "story"
    } else {
        "component"
    };
    Scope::parse(&json!({"kind":kind,"paths":[path]}))
}

fn policy_scope(root: &Path) -> Result<Option<Scope>> {
    let settings = policy::settings(root, ".agentic-design/project.json")?;
    settings.get("writeScope").map(Scope::parse).transpose()
}

fn resolve_limits(root: &Path, task: &Task, input: &Value, explore: bool) -> Result<Option<Value>> {
    let active = |s: &Scope| !explore || s.all_edits.unwrap_or(s.kind == Kind::Story);
    let project = policy_scope(root)?.filter(active);
    let approved = task
        .options
        .get("writeScope")
        .map(Scope::parse)
        .transpose()?
        .filter(active);
    let story = story_only(task);
    if explore && !story && approved.is_none() && project.is_none() {
        return Ok(None);
    }
    let mut scope = if !input.is_null() {
        Scope::parse(input)?
    } else if let Some(grant) = approved
        .as_ref()
        .or(if explore { project.as_ref() } else { None })
    {
        grant.clone()
    } else {
        inferred(task, story)?
    };
    ensure!(
        !story || scope.kind == Kind::Story,
        "This request limits changes to stories only. The reviewer can widen it, for example with \"not just stories\"."
    );
    for limit in [approved, project].iter().flatten() {
        scope.restrict(limit)?;
    }
    let owners = scope
        .paths
        .iter()
        .map(|p| owner(root, p))
        .collect::<BTreeSet<_>>();
    ensure!(
        scope.packages.as_ref().is_none_or(|p| owners.is_subset(p)),
        "Choose paths within the approved owning packages"
    );
    scope.packages = Some(owners);
    for path in &scope.paths {
        ensure!(!under(path, &scope.exclude), "Excluded write path {path}");
        if !root.join(path).is_dir() {
            scope.permits(path, &owner(root, path)).with_context(|| {
                format!(
                    "Invalid write scope for {path} (owner {})",
                    owner(root, path)
                )
            })?;
        }
    }
    Ok(Some(json!(scope)))
}

// Tightening a path, role or package bound is not an expansion. Removing
// a named example restriction or an exclusion increases the write grant.
pub fn expands(previous: &Value, proposed: &Value) -> Result<bool> {
    let mut narrowed = Scope::parse(proposed)?;
    let limit = Scope::parse(previous)?;
    Ok(narrowed.restrict(&limit).is_err() || json!(narrowed) != *proposed)
}

pub fn resolve(root: &Path, task: &Task, input: &Value) -> Result<Value> {
    resolve_limits(root, task, input, false)?.context("Missing write scope")
}

pub fn exploration(root: &Path, task: &Task) -> Result<Option<Value>> {
    resolve_limits(root, task, &Value::Null, true)
}

pub fn requirements(root: &Path) -> Result<Value> {
    let settings = policy::settings(root, ".agentic-design/project.json")?;
    let values = settings
        .get("requirements")
        .cloned()
        .unwrap_or_else(|| json!([]));
    ensure!(
        values.is_array(),
        "Expected an array of project verification requirements"
    );
    Ok(values)
}

fn analyze(base: &Path, result: Option<&Path>, input: Value) -> Result<Value> {
    let mut file = tempfile::tempfile()?;
    serde_json::to_writer(&mut file, &input)?;
    file.flush()?;
    file.rewind()?;
    let mut command = Command::new("node");
    command
        .arg("--experimental-strip-types")
        .arg(crate::worker("adapters/explorers/impact.ts"))
        .arg(base);
    if let Some(candidate) = result {
        command.arg(candidate);
    }
    let output = command.stdin(file).logged_output("discover")?;
    ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}

pub fn discover(root: &Path, scope: &Value) -> Result<Value> {
    let mut facts = analyze(root, None, json!({"scope":scope}))?;
    facts["requirements"] = requirements(root)?;
    Ok(facts)
}

fn delta(base: &Path, result: &Path, scope: &Value, validate_only: bool) -> Result<Value> {
    let grant = Scope::parse(scope)?;
    let before = delivery::tree(base)?;
    let after = delivery::tree(result)?;
    let mut changes = BTreeSet::new();
    let mut violations = vec![];
    for path in before.keys().chain(after.keys()).collect::<BTreeSet<_>>() {
        let a = before.get(path);
        let b = after.get(path);
        if a == b {
            continue;
        }
        changes.insert(path);
        let package = owner(base, path);
        if let Err(error) = grant.permits(path, &package) {
            violations.push(format!("{path} (owner {package}): {error}"));
        }
        if a.iter()
            .chain(b.iter())
            .any(|stamp| stamp.starts_with("link:"))
        {
            violations.push(format!("{path} (owner {package}): symbolic link change"));
        } else if let (Some(a), Some(b)) = (a, b)
            && a.split_once(':').map(|s| s.0) != b.split_once(':').map(|s| s.0)
        {
            violations.push(format!("{path} (owner {package}): unapproved mode change"));
        } else if a.is_none()
            && b.and_then(|s| s.split_once(':'))
                .and_then(|(mode, _)| u32::from_str_radix(mode, 8).ok())
                .is_some_and(|m| m & 0o111 != 0)
        {
            violations.push(format!("{path} (owner {package}): unapproved executable"));
        }
    }
    ensure!(
        violations.is_empty(),
        "Write scope violation(s): {}",
        violations.join("; ")
    );
    if grant.story.is_some() {
        ensure!(
            changes.len() == 1
                && changes.iter().all(|path| before.contains_key(*path)
                    && after.contains_key(*path)
                    && !path.ends_with(".mdx")),
            "A named story grant requires editing an existing native story file"
        );
    }
    if validate_only
        && grant.story.is_none()
        && changes.iter().all(|path| {
            !matches!(
                Path::new(path).extension().and_then(|s| s.to_str()),
                Some(
                    "js" | "jsx"
                        | "mjs"
                        | "cjs"
                        | "ts"
                        | "tsx"
                        | "mts"
                        | "cts"
                        | "vue"
                        | "css"
                        | "scss"
                        | "less"
                )
            )
        })
    {
        return Ok(Value::Null);
    }
    let mut facts = analyze(
        base,
        Some(result),
        json!({"scope":scope,"changes":changes,"validateOnly":validate_only}),
    )?;
    if !validate_only {
        facts["before"] = json!(delivery::tree_hash(&before)?);
        facts["after"] = json!(delivery::tree_hash(&after)?);
        facts["changes"] = json!(changes);
    }
    Ok(facts)
}

pub fn validate(base: &Path, result: &Path, scope: &Value) -> Result<()> {
    delta(base, result, scope, true)?;
    Ok(())
}

pub fn impact(base: &Path, result: &Path, scope: &Value) -> Result<Value> {
    let mut facts = delta(base, result, scope, false)?;
    facts["requirements"] = requirements(base)?;
    Ok(facts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Event, Revision};
    use std::{
        fs,
        os::unix::fs::{PermissionsExt, symlink},
    };

    #[test]
    fn restrict_owner_role_and_complete_delta() -> Result<()> {
        let work = tempfile::tempdir()?;
        let before = work.path().join("before");
        let after = work.path().join("after");
        fs::create_dir_all(before.join("kit/nested"))?;
        fs::create_dir_all(before.join(".agentic-design"))?;
        fs::write(before.join("kit/package.json"), r#"{"name":"@app/kit"}"#)?;
        fs::write(
            before.join("kit/nested/package.json"),
            r#"{"name":"@app/nested"}"#,
        )?;
        fs::write(before.join("kit/style.css"), "a{}")?;
        fs::write(before.join("kit/secret.css"), "p{}")?;
        fs::write(before.join("tokens.css"), "body{}")?;
        fs::write(
            before.join(".agentic-design/project.json"),
            r#"{"writeScope":{"kind":"component","paths":["kit"],"exclude":["kit/secret.css"],"roles":["style"]},"requirements":[{"id":"kit"}]}"#,
        )?;
        crate::source::copy_tree(&before, &after)?;
        let task = Task::default();
        assert!(resolve(&before, &task, &Value::Null).is_err());
        assert!(resolve(&before, &task, &json!({"kind":"feature","paths":["kit"]})).is_err());
        assert!(
            resolve(
                &before,
                &task,
                &json!({"kind":"component","paths":["kit/../other"]})
            )
            .is_err()
        );
        let scope = resolve(&before, &task, &json!({"kind":"component","paths":["kit"]}))?;
        assert_eq!(scope["packages"], json!(["kit"]));
        assert_eq!(scope["roles"], json!(["style"]));
        assert_eq!(requirements(&before)?, json!([{"id":"kit"}]));
        fs::write(after.join("kit/style.css"), "body{}")?;
        validate(&before, &after, &scope)?;
        fs::write(after.join("kit/secret.css"), "a{}")?;
        fs::write(after.join("kit/nested/new.css"), "p{}")?;
        fs::write(after.join("kit/bad.js"), "")?;
        fs::rename(after.join("tokens.css"), after.join("kit/tokens.css"))?;
        fs::set_permissions(
            after.join("kit/style.css"),
            fs::Permissions::from_mode(0o755),
        )?;
        symlink("style.css", after.join("kit/link.css"))?;
        let error = validate(&before, &after, &scope).unwrap_err().to_string();
        for message in [
            "kit/secret.css",
            "kit/nested/new.css",
            "kit/bad.js",
            "tokens.css (owner .)",
            "mode change",
            "symbolic link",
        ] {
            assert!(error.contains(message), "{message} missing in {error}");
        }
        Ok(())
    }

    #[test]
    fn story_limits_need_whole_words_and_can_be_lifted() {
        for text in [
            "Show the picker on a phone in Storybook only.",
            "Storybook-only: add an unavailable example",
            "Only change stories",
            "Not a redesign. Stories only.",
        ] {
            assert_eq!(limits_to_stories(text), Some(true), "{text}");
        }
        for text in [
            "Show chat history only on desktop",
            "Keep the history-only view",
            "Tell the story, only shorter",
            "Make the button larger",
        ] {
            assert_eq!(limits_to_stories(text), None, "{text}");
        }
        for text in [
            "Not Storybook only. Change the component too.",
            "This is no longer story-only",
            "Change the component, not just stories",
        ] {
            assert_eq!(limits_to_stories(text), Some(false), "{text}");
        }
    }

    #[test]
    fn story_only_scope_is_enforced_in_drafts_and_at_delivery() -> Result<()> {
        let work = tempfile::tempdir()?;
        let before = work.path().join("before");
        let after = work.path().join("after");
        let file = "Picker.stories.ts";
        fs::create_dir(&before)?;
        fs::write(before.join(file), "export const Default = {}\n")?;
        crate::source::copy_tree(&before, &after)?;
        let mut task = Task {
            events: vec![Event {
                kind: "brief".into(),
                text: "Add a phone case in Storybook only".into(),
                ..Default::default()
            }],
            story: "picker--default".into(),
            revisions: vec![Revision {
                catalog: vec![json!({"id":"picker--default","source":file})].into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let approved = exploration(&before, &task)?.unwrap();
        assert_eq!(approved["paths"], json!([file]));
        task.story = "auto".into();
        task.revisions[0].preview = Some("/picker".into());
        task.revisions[0].catalog = vec![
            json!({"id":"other","path":"/other","source":"Other.stories.ts"}),
            json!({"id":"picker--default","path":"/picker","source":file}),
        ]
        .into();
        assert_eq!(exploration(&before, &task)?.unwrap(), approved);
        let feature = json!({"kind":"feature","paths":["Picker.tsx"]});
        assert!(resolve(&before, &task, &feature).is_err());
        let mut lifted = task.clone();
        lifted.events.push(Event {
            kind: "feedback".into(),
            text: "Change the component too, not just stories".into(),
            ..Default::default()
        });
        assert!(resolve(&before, &lifted, &feature).is_ok());
        assert_eq!(exploration(&before, &lifted)?, None);
        task.options = json!({"writeScope":{"kind":"story","paths":[file],"story":"Phone"}});
        let grant = resolve(&before, &task, &json!({"kind":"story","paths":[file]}))?;
        assert_eq!(grant["story"], "Phone");
        assert_eq!(exploration(&before, &task)?.unwrap(), grant);
        fs::write(
            after.join(file),
            "export const Default = {}\nexport const Phone = { args:{phone:true} }\n",
        )?;
        validate(&before, &after, &grant)?;
        fs::write(
            after.join(file),
            "export const Default = {hidden:true}\nexport const Phone = { args:{phone:true} }\n",
        )?;
        assert!(
            validate(&before, &after, &grant)
                .unwrap_err()
                .to_string()
                .contains("sibling")
        );
        for path in [
            "package.json",
            "package-lock.json",
            "Picker.tsx",
            "Other.stories.ts",
            ".storybook/main.ts",
        ] {
            fs::create_dir_all(after.join(path).parent().unwrap())?;
            fs::write(after.join(path), "")?;
            assert!(
                validate(&before, &after, &grant)
                    .unwrap_err()
                    .to_string()
                    .contains(path)
            );
        }
        Ok(())
    }
}
