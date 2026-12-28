//! The files that a build gets. The Git baseline and the delivery checks stay
//! complete. A failed upload never falls back to a larger scope.
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase", from = "String")]
pub enum Kind {
    Static,
    Package,
    Workspace,
}

impl From<String> for Kind {
    fn from(name: String) -> Self {
        match name.as_str() {
            "static" => Self::Static,
            "package" => Self::Package,
            // Older tasks named one project's workspace here.
            _ => Self::Workspace,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Scope {
    pub kind: Kind,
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
