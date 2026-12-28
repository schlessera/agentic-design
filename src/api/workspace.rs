//! Links to Studio, pairing and what a Studio tab shows about its session.
use super::{Operation, Request};
use crate::{
    logs,
    model::{Task, arg},
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

pub(super) const OPERATIONS: &[Operation] = &[
    Operation::service("workspace.pair", pair).access(super::Access::Open),
    Operation::service("workspace.info", info).workspace(),
    Operation::task("workspace.url", url).archived(),
    Operation::task("workspace.embed", embed).archived(),
    Operation::service("studio.url", studio_url),
    Operation::key("studio.activity", |r, key| logs::activity(key, r.input)).workspace(),
];

fn pair(r: &mut Request) -> Result<Value> {
    Ok(json!({"token":r.service.pair(arg(r.input, "code")?)?}))
}

fn info(r: &mut Request) -> Result<Value> {
    let manager = !r.private && r.scope.is_none();
    Ok(json!({"manager":manager,"version":1}))
}

fn url(r: &mut Request, task: &Task) -> Result<Value> {
    Ok(json!({
        "url":r.service.pair_url(&task.id),"archive":task.options["archive"].is_object()
    }))
}

fn embed(r: &mut Request, task: &Task) -> Result<Value> {
    let origin = arg(r.input, "origin")?;
    let host = url::Url::parse(origin)?;
    ensure!(
        matches!(host.scheme(), "http" | "https")
            && host.origin().ascii_serialization() == origin
            && !origin.contains('*')
            && origin != format!("http://{}", r.service.host)
            && !host.host_str().unwrap_or("").ends_with(".localhost"),
        "Choose a distinct, exact HTTP or HTTPS host origin"
    );
    let tool = r.input["tool"].as_str();
    ensure!(
        matches!(tool, Some("comparison" | "feedback")) || r.input["tool"].is_null(),
        "Choose the comparison or feedback tool, or omit it for the full workspace"
    );
    ensure!(
        tool.is_none() || !task.options["archive"].is_object(),
        "A recovered archive opens only in the full workspace"
    );
    Ok(json!({"url":r.service.embed_url(&task.id, origin, tool)?}))
}

fn studio_url(r: &mut Request) -> Result<Value> {
    let url = r.service.issue_url("*", r.input["network"] == true);
    Ok(json!({"url":url.replace("?task=*","?studio=1")}))
}
