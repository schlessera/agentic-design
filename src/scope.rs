//! The files that a build gets. The Git baseline and the delivery checks stay
//! complete. A failed upload never falls back to a larger scope.
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Scope {
    pub kind: String,
    pub roots: BTreeSet<PathBuf>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub omitted: BTreeSet<PathBuf>,
    #[serde(default)]
    pub filters: BTreeSet<String>,
}

impl Scope {
    pub fn includes(&self, path: &Path) -> bool {
        !self.omitted.iter().any(|dir| path.starts_with(dir))
            && self
                .roots
                .iter()
                .any(|root| path.starts_with(root) || root.starts_with(path))
    }

    pub fn structural(&self, path: &Path) -> bool {
        self.includes(path)
            && (!self.roots.iter().any(|root| path.starts_with(root))
                || self.omitted.iter().any(|dir| dir.starts_with(path)))
    }
}
