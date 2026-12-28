//! The stories of each build. A large project has thousands, and most
//! revisions of a task have the same list. Keep each list once.
//!
//! The first revision with a list has its rows. Each later revision has
//! `[{"sameAs": "<id of the first>"}]` instead. Older releases can read and
//! save this form, and tasks that they saved have all rows in each revision.
use crate::model::{Revision, Task};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Value, json};
use std::{collections::HashMap, ops::Deref, sync::Arc};

const SAME: &str = "sameAs";

#[derive(Deserialize, Clone, Default)]
#[serde(from = "Vec<Value>")]
pub struct Catalog(Arc<Vec<Value>>);

impl Serialize for Catalog {
    fn serialize<S: Serializer>(&self, to: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(to)
    }
}

impl From<Vec<Value>> for Catalog {
    fn from(rows: Vec<Value>) -> Self {
        Self(Arc::new(rows))
    }
}

impl Deref for Catalog {
    type Target = [Value];

    fn deref(&self) -> &[Value] {
        &self.0
    }
}

impl Catalog {
    fn same_as(revision_id: &str) -> Self {
        vec![json!({SAME:revision_id})].into()
    }

    /// How another field can refer to this list of a compact task.
    pub fn link(&self, revision_id: &str) -> Self {
        if source(self).is_some() {
            self.clone()
        } else {
            Self::same_as(revision_id)
        }
    }

    fn matches(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0) || self.0 == other.0
    }
}

/// The revision that a list refers to.
fn source(rows: &[Value]) -> Option<&str> {
    match rows {
        [Value::Object(row)] if row.len() == 1 => row.get(SAME)?.as_str(),
        _ => None,
    }
}

impl Task {
    /// This task with each list once. A list in a revision that is not `shown`
    /// is left out, so that no other revision refers to it.
    pub fn compact(&self, shown: impl Fn(&Revision) -> bool) -> Self {
        let mut task = self.clone();
        let mut lists: Vec<(String, Catalog)> = Vec::new();
        for r in &mut task.revisions {
            if !shown(r) {
                r.catalog = Catalog::default();
            } else if r.catalog.is_empty() {
                continue;
            } else if let Some((id, _)) = lists.iter().find(|(_, rows)| rows.matches(&r.catalog)) {
                r.catalog = Catalog::same_as(id);
            } else {
                lists.push((r.id.clone(), r.catalog.clone()));
            }
        }
        task
    }

    /// Read a saved task, in this form or in that of an older release.
    pub fn parse(raw: &str) -> serde_json::Result<Self> {
        let mut task: Self = serde_json::from_str(raw)?;
        let lists: HashMap<_, _> = task
            .revisions
            .iter()
            .filter(|r| source(&r.catalog).is_none())
            .map(|r| (r.id.clone(), r.catalog.clone()))
            .collect();
        for r in &mut task.revisions {
            if let Some(id) = source(&r.catalog) {
                r.catalog = lists.get(id).cloned().unwrap_or_default();
            }
        }
        Ok(task)
    }
}

/// Put all rows back into each revision of the tasks in a reply, for clients
/// that do not ask for the short form.
pub fn expand(reply: &mut Value) {
    if let Value::Array(tasks) = reply {
        return tasks.iter_mut().for_each(expand);
    }
    let mut lists = HashMap::new();
    let mut fill = |rows: &mut Value, id: Option<&str>| {
        let from = rows.as_array().and_then(|rows| source(rows));
        if let Some(from) = from {
            *rows = lists.get(from).cloned().unwrap_or_else(|| json!([]));
        } else if let Some(id) = id {
            lists.insert(id.to_owned(), rows.clone());
        }
    };
    let Some(Value::Array(revisions)) = reply.get_mut("revisions") else {
        return;
    };
    for r in revisions {
        let id = r["id"].as_str().map(str::to_owned);
        fill(&mut r["catalog"], id.as_deref());
    }
    if let Some(rows) = reply.get_mut("catalog") {
        fill(rows, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(lists: &[&[&str]]) -> Task {
        let rows = |ids: &&[&str]| ids.iter().map(|id| json!({"id":id})).collect::<Vec<_>>();
        Task {
            revisions: lists
                .iter()
                .enumerate()
                .map(|(n, ids)| Revision {
                    id: format!("r{n}"),
                    catalog: rows(ids).into(),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    #[test]
    fn a_task_keeps_each_list_once_and_reads_older_tasks() -> serde_json::Result<()> {
        let (a, b): (&[&str], &[&str]) = (&["picker", "menu"], &["picker"]);
        let task = task(&[a, b, a, &[], b]);
        let full = json!(task);
        let short = json!(task.compact(|_| true));
        let lists: Vec<_> = short["revisions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| &r["catalog"])
            .collect();
        assert_eq!(
            json!(lists),
            json!([[{"id":"picker"},{"id":"menu"}], [{"id":"picker"}], [{"sameAs":"r0"}], [], [{"sameAs":"r1"}]])
        );
        for saved in [&full, &short] {
            assert_eq!(json!(Task::parse(&saved.to_string())?), full);
        }
        // A version that does not know the short form reads and saves it.
        let mut older = short.clone();
        older["revisions"]
            .as_array_mut()
            .unwrap()
            .insert(0, json!({"id":"new","catalog":[{"id":"new"}]}));
        let read = Task::parse(&older.to_string())?;
        assert_eq!(json!(read.revisions[1..]), full["revisions"]);
        Ok(())
    }

    #[test]
    fn a_reply_never_names_a_hidden_revision() {
        let a: &[&str] = &["picker"];
        let task = task(&[a, a, a]);
        let short = task.compact(|r| r.id != "r0");
        assert!(short.revisions[0].catalog.is_empty());
        assert_eq!(short.revisions[1].catalog[0]["id"], "picker");
        let mut reply = json!([{"catalog":short.revisions[2].catalog,"revisions":short.revisions[1..]}, {"id":"other"}]);
        expand(&mut reply);
        assert_eq!(
            reply,
            json!([{"catalog":[{"id":"picker"}],"revisions":task.revisions[1..]}, {"id":"other"}])
        );
    }
}
