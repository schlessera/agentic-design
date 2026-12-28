//! The form in which a task is stored and sent: each list of stories once.
use super::{Revision, Task};
use crate::catalog::{Catalog, source};
use std::collections::HashMap;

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::expand;
    use serde_json::json;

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
