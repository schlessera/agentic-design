//! The operations that the service offers and the rules for calling them.
//!
//! To add an operation, write its handler in the module for its area and add
//! a line to that module's `OPERATIONS`. An operation is closed to browser
//! sessions until its line opens it.
use crate::{
    model::{Task, arg},
    service::Service,
    store::Store,
    view,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::sync::Arc;

mod delivery;
mod design;
mod evidence;
mod hosts;
mod implementation;
mod maintenance;
mod policy;
mod references;
mod tasks;
mod workspace;

const AREAS: [&[Operation]; 10] = [
    workspace::OPERATIONS,
    maintenance::OPERATIONS,
    tasks::OPERATIONS,
    hosts::OPERATIONS,
    design::OPERATIONS,
    evidence::OPERATIONS,
    references::OPERATIONS,
    policy::OPERATIONS,
    implementation::OPERATIONS,
    delivery::OPERATIONS,
];

const UNAVAILABLE: &str = "This operation is unavailable in the workspace";

pub struct Request<'a> {
    service: &'a Arc<Service>,
    input: &'a Value,
    /// The caller holds the service secret: the CLI or a coding session. A
    /// browser session is not private.
    private: bool,
    /// The only task that this session may use.
    scope: Option<String>,
    /// Extra fields for this request's log record.
    trace: &'a mut Value,
}

impl<'a> Request<'a> {
    fn store(&self) -> &'a Arc<Store> {
        &self.service.store
    }

    fn claim(&self) -> Option<&'a str> {
        self.input["claimId"].as_str()
    }

    /// Log which piece of feedback the revision in this request answers.
    fn trace_event(&mut self, task: &Task) {
        if let Some(rid) = self.input["revisionId"].as_str()
            && let Some(event) = task.events.iter().find(|e| e.owns(rid))
        {
            self.trace["eventId"] = json!(event.id);
        }
    }

    fn view(&self, task: &Task) -> Result<Value> {
        view::full(self.store(), task, self.private)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Access {
    /// The CLI and coding sessions.
    Private,
    /// Also the Studio session that manages every project.
    Manager,
    /// Also a session that is paired with the task.
    Workspace,
    /// Everyone. The handler checks a one-use code.
    Open,
}

#[derive(Clone, Copy)]
enum Handler {
    /// Works on the service, or on tasks that it selects itself.
    Service(fn(&mut Request) -> Result<Value>),
    /// Works on a task ID and loads the task under its own lock.
    Key(fn(&mut Request, &str) -> Result<Value>),
    Task(fn(&mut Request, &Task) -> Result<Value>),
}

#[derive(Clone, Copy)]
struct Operation {
    name: &'static str,
    handler: Handler,
    access: Access,
    refusal: &'static str,
    archived: bool,
    confirmable: bool,
    during_update: bool,
    exclusive: fn(&Value) -> bool,
}

impl Operation {
    const fn new(name: &'static str, handler: Handler) -> Self {
        Self {
            name,
            handler,
            access: Access::Private,
            refusal: UNAVAILABLE,
            archived: false,
            confirmable: false,
            during_update: false,
            exclusive: |_| false,
        }
    }

    const fn service(name: &'static str, run: fn(&mut Request) -> Result<Value>) -> Self {
        Self::new(name, Handler::Service(run))
    }

    const fn key(name: &'static str, run: fn(&mut Request, &str) -> Result<Value>) -> Self {
        Self::new(name, Handler::Key(run))
    }

    const fn task(name: &'static str, run: fn(&mut Request, &Task) -> Result<Value>) -> Self {
        Self::new(name, Handler::Task(run))
    }

    const fn access(mut self, access: Access) -> Self {
        self.access = access;
        self
    }

    const fn workspace(self) -> Self {
        self.access(Access::Workspace)
    }

    const fn manager(self) -> Self {
        self.access(Access::Manager)
    }

    /// Tell a caller without access what to do instead.
    const fn otherwise(mut self, hint: &'static str) -> Self {
        self.refusal = hint;
        self
    }

    /// Also works on an imported archive, which has no project behind it.
    const fn archived(mut self) -> Self {
        self.archived = true;
        self
    }

    /// The reviewer may take this decision with `design confirm`.
    const fn confirmable(mut self) -> Self {
        self.confirmable = true;
        self
    }

    const fn during_update(mut self) -> Self {
        self.during_update = true;
        self
    }

    /// Runs alone when `when` holds for its input. It waits for all other
    /// requests, so it cannot count as one of them.
    const fn exclusive(mut self, when: fn(&Value) -> bool) -> Self {
        self.exclusive = when;
        self
    }
}

fn find(name: &str) -> Option<&'static Operation> {
    AREAS
        .into_iter()
        .flatten()
        .find(|operation| operation.name == name)
}

/// The operation's own name, or `unknown`. Logs must not repeat arbitrary
/// path components or arguments, even for failed calls.
pub fn name(op: &str) -> &'static str {
    find(op).map_or("unknown", |operation| operation.name)
}

/// Whether `design confirm` can take this decision for the reviewer.
pub fn confirmable(op: &str) -> bool {
    find(op).is_some_and(|operation| operation.confirmable)
}

pub enum Reply {
    Value(Value),
    Raw(Arc<Vec<u8>>),
}

pub fn call_reply(
    service: &Arc<Service>,
    op: &str,
    input: &Value,
    token: &str,
    compact: bool,
    trace: &mut Value,
) -> Result<Reply> {
    let private = token == service.secret;
    let operation = find(op);
    let alone = private && operation.is_some_and(|o| (o.exclusive)(input));
    let _guard = if alone {
        None
    } else {
        Some(service.enter(operation.is_some_and(|o| o.during_update))?)
    };
    let open = operation.is_some_and(|o| o.access == Access::Open);
    let session = if private || open {
        None
    } else {
        Some(service.scope(token)?)
    };
    let manager = session.as_deref() == Some("*");
    let operation = match operation {
        Some(operation) => operation,
        None if private => bail!("Unknown operation {op}"),
        None => bail!(UNAVAILABLE),
    };
    ensure!(
        private
            || match operation.access {
                Access::Private => false,
                Access::Manager => manager,
                Access::Workspace | Access::Open => true,
            },
        "{}",
        operation.refusal
    );
    let mut request = Request {
        service,
        input,
        private,
        scope: session.filter(|_| !manager),
        trace,
    };
    if let Handler::Service(run) = operation.handler {
        return run(&mut request).map(Reply::Value);
    }
    let key = arg(input, "taskId")?;
    ensure!(
        request.scope.as_deref().is_none_or(|scope| scope == key),
        "Workspace is paired with another task"
    );
    if operation.name == "task.get" {
        return tasks::get_reply(&mut request, key, compact);
    }
    run(operation, &mut request, key).map(Reply::Value)
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn call(
    service: &Arc<Service>,
    op: &str,
    input: &Value,
    token: &str,
    trace: &mut Value,
) -> Result<Value> {
    match call_reply(service, op, input, token, true, trace)? {
        Reply::Value(v) => Ok(v),
        Reply::Raw(bytes) => Ok(serde_json::from_slice(&bytes)?),
    }
}

fn run(operation: &Operation, request: &mut Request, key: &str) -> Result<Value> {
    match operation.handler {
        Handler::Service(run) => run(request),
        Handler::Key(run) => run(request, key),
        Handler::Task(run) => {
            let task = request.store().get(key)?;
            ensure!(
                operation.archived || !task.options["archive"].is_object(),
                "Imported archives are for inspection and export only"
            );
            run(request, &task)
        }
    }
}

/// Run a decision as the reviewer after `design confirm` asked for it. Keep
/// application, setup and pairing out of the confirmable operations.
fn confirm(request: &mut Request, key: &str) -> Result<Value> {
    let action = arg(request.input, "action")?;
    let operation = find(action)
        .filter(|operation| operation.confirmable && request.input["confirm"] == true)
        .context("Use design confirm to review the selected action")?;
    request.trace["action"] = json!(operation.name);
    request.private = false;
    run(operation, request, key)
}

/// Change a task for the reviewer, or for the agent that holds its claim.
fn change(
    request: &Request,
    task: &Task,
    reviewer: bool,
    mut update: impl FnMut(&mut Task) -> Result<()>,
) -> Result<Task> {
    let change = |t: &mut Task| {
        update(t)?;
        Ok(t.clone())
    };
    if reviewer {
        request.store().update(&task.id, change)
    } else {
        request
            .store()
            .claimed(&task.id, request.claim(), None, change)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashSet, fs};

    struct Fixture {
        _dir: tempfile::TempDir,
        service: Arc<Service>,
        checkout: std::path::PathBuf,
    }

    impl Fixture {
        fn new() -> Result<Self> {
            let dir = tempfile::tempdir()?;
            let checkout = dir.path().join("checkout");
            fs::create_dir(&checkout)?;
            for args in [
                &["init", "--quiet"][..],
                &[
                    "-c",
                    "user.name=test",
                    "-c",
                    "user.email=test@example.invalid",
                    "commit",
                    "--no-gpg-sign",
                    "--allow-empty",
                    "-qm",
                    "fixture",
                ],
            ] {
                let git = std::process::Command::new("git")
                    .current_dir(&checkout)
                    .args(args)
                    .status()?;
                ensure!(git.success(), "fixture git");
            }
            let store = Arc::new(Store::open(dir.path().join("home"), 0)?);
            Ok(Self {
                _dir: dir,
                service: Arc::new(Service::new(store, 0)),
                checkout,
            })
        }

        fn task(&self) -> Result<Task> {
            crate::project::open(
                &self.service.store,
                &json!({"checkout":self.checkout,"trusted":true}),
                None,
            )
        }

        /// A browser session for one task, or for all of them with `*`.
        fn session(&self, scope: &str) -> Result<String> {
            let url = self.service.pair_url(scope);
            self.service.pair(url.split("#pair=").nth(1).unwrap())
        }

        fn call(&self, token: &str, op: &str, input: Value) -> Result<Value> {
            call(&self.service, op, &input, token, &mut json!({}))
        }

        fn refusal(&self, token: &str, op: &str, input: Value) -> String {
            self.call(token, op, input).unwrap_err().to_string()
        }
    }

    #[test]
    fn every_operation_has_one_name() {
        let mut names = HashSet::new();
        for operation in AREAS.into_iter().flatten() {
            assert!(names.insert(operation.name), "{} twice", operation.name);
            assert_eq!(name(operation.name), operation.name);
        }
        assert_eq!(name("../secret"), "unknown");
    }

    #[test]
    fn sessions_only_reach_what_their_access_opens() -> Result<()> {
        let f = Fixture::new()?;
        let task = f.task()?;
        let manager = f.session("*")?;
        let paired = f.session(&task.id)?;
        for operation in AREAS.into_iter().flatten() {
            let closed = |token| {
                f.refusal(
                    token,
                    operation.name,
                    json!({"taskId":task.id,"confirm":true}),
                ) == operation.refusal
            };
            match operation.access {
                Access::Private => {
                    assert!(closed(&manager), "{}", operation.name);
                    assert!(closed(&paired), "{}", operation.name);
                }
                Access::Manager => assert!(closed(&paired), "{}", operation.name),
                Access::Workspace | Access::Open => {}
            }
        }
        assert_eq!(f.refusal(&paired, "no.such", json!({})), UNAVAILABLE);
        let secret = &f.service.secret;
        assert_eq!(
            f.refusal(secret, "no.such", json!({})),
            "Unknown operation no.such"
        );
        assert!(
            f.refusal("guess", "task.list", json!({}))
                .starts_with("Reconnect")
        );
        Ok(())
    }

    #[test]
    fn a_session_stays_with_its_task() -> Result<()> {
        let f = Fixture::new()?;
        let (own, other) = (f.task()?, f.task()?);
        let paired = f.session(&own.id)?;
        f.call(&paired, "policy.get", json!({"taskId":own.id}))?;
        assert_eq!(
            f.refusal(&paired, "policy.get", json!({"taskId":other.id})),
            "Workspace is paired with another task"
        );
        let listed = f.call(&paired, "task.list", json!({}))?;
        assert_eq!(listed.as_array().unwrap().len(), 1);
        assert_eq!(listed[0]["id"], own.id);
        let manager = f.session("*")?;
        f.call(&manager, "policy.get", json!({"taskId":other.id}))?;
        Ok(())
    }

    #[test]
    fn terminal_decisions_count_as_the_reviewers() -> Result<()> {
        let f = Fixture::new()?;
        let task = f.task()?;
        let secret = &f.service.secret;
        let mut input = json!({"taskId":task.id,"action":"decision.set","decision":"reviewer"});
        assert!(
            f.refusal(secret, "reviewer.confirm", input.clone())
                .contains("design confirm")
        );
        input["confirm"] = json!(true);
        f.call(secret, "reviewer.confirm", input.clone())?;
        // The reviewer took the choice back, so the agent cannot take it.
        assert!(
            f.call(
                secret,
                "decision.set",
                json!({"taskId":task.id,"decision":"agent"})
            )
            .is_err()
        );
        input["decision"] = json!("agent");
        f.call(secret, "reviewer.confirm", input.clone())?;
        // Writes to the checkout have their own terminal prompt.
        for action in ["patch.apply", "integration.apply", "reviewer.confirm"] {
            input["action"] = json!(action);
            assert!(
                f.refusal(secret, "reviewer.confirm", input.clone())
                    .contains("design confirm"),
                "{action}"
            );
        }
        Ok(())
    }

    #[test]
    fn archives_are_only_for_inspection() -> Result<()> {
        let f = Fixture::new()?;
        let task = f.task()?;
        f.service.store.update(&task.id, |t| {
            t.options["archive"] = json!({});
            Ok(())
        })?;
        let secret = &f.service.secret;
        for operation in AREAS.into_iter().flatten() {
            if !matches!(operation.handler, Handler::Task(_)) {
                continue;
            }
            let refused = f
                .call(secret, operation.name, json!({"taskId":task.id}))
                .is_err_and(|error| error.to_string().starts_with("Imported archives"));
            assert_eq!(refused, !operation.archived, "{}", operation.name);
        }
        Ok(())
    }

    #[test]
    fn a_drained_service_only_reports_its_status() -> Result<()> {
        let f = Fixture::new()?;
        let secret = &f.service.secret;
        assert_eq!(
            f.call(secret, "service.drain", json!({}))?["ready"],
            json!(true)
        );
        assert!(
            f.refusal(secret, "task.list", json!({}))
                .starts_with("Updating")
        );
        f.call(secret, "service.status", json!({}))?;
        Ok(())
    }
}
