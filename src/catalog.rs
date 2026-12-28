//! The stories of each build. A large project has thousands, and most
//! revisions of a task have the same list. Keep each list once.
//!
//! The first revision with a list has its rows. Each later revision has
//! `[{"sameAs": "<id of the first>"}]` instead. Older releases can read and
//! save this form, and tasks that they saved have all rows in each revision.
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
    pub fn same_as(revision_id: &str) -> Self {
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

    pub fn matches(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0) || self.0 == other.0
    }
}

/// The revision that a list refers to.
pub fn source(rows: &[Value]) -> Option<&str> {
    match rows {
        [Value::Object(row)] if row.len() == 1 => row.get(SAME)?.as_str(),
        _ => None,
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
