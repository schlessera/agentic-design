//! The states of stored work. Their text is part of the saved format and of the
//! API, so a name here may change but its text may not.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fmt,
    marker::PhantomData,
    ops::{Deref, DerefMut, Index, IndexMut},
};

macro_rules! states {
    ($($(#[$doc:meta])* $name:ident { $($state:ident = $text:literal,)+ })+) => {$(
        $(#[$doc])*
        #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(from = "String", into = "String")]
        pub enum $name {
            $($state,)+
            /// Not set yet, or set by a newer version. The text is kept.
            Other(String),
        }

        impl $name {
            pub fn as_str(&self) -> &str {
                match self {
                    $(Self::$state => $text,)+
                    Self::Other(text) => text,
                }
            }
        }

        impl Default for $name {
            fn default() -> Self {
                Self::Other(String::new())
            }
        }

        impl From<String> for $name {
            fn from(text: String) -> Self {
                match text.as_str() {
                    $($text => Self::$state,)+
                    _ => Self::Other(text),
                }
            }
        }

        impl From<$name> for String {
            fn from(state: $name) -> Self {
                state.as_str().into()
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }

        /// For a status inside a report or a journal row.
        impl PartialEq<$name> for Value {
            fn eq(&self, state: &$name) -> bool {
                self.as_str() == Some(state.as_str())
            }
        }
    )+};
}

states! {
    RevisionStatus {
        Draft = "draft",
        Building = "building",
        Pending = "pending",
        Ready = "ready",
        Interrupted = "interrupted",
        Failed = "failed",
        Rejected = "rejected",
        Superseded = "superseded",
    }
    /// Whether an agent has a request, not whether the request succeeded.
    EventStatus {
        Saved = "saved",
        Received = "received",
        Acted = "acted",
    }
    /// How far a saved request came on its way to the original conversation.
    OriginStatus {
        Pending = "pending",
        Queued = "queued",
        Waiting = "waiting",
        Retrying = "retrying",
        Paused = "paused",
        Received = "received",
        Disconnected = "disconnected",
    }
    CaseStatus {
        Missing = "missing",
        Pending = "pending",
        Ready = "ready",
        Failed = "failed",
    }
    ImplementationStatus {
        Queued = "queued",
        Implementing = "implementing",
        Candidate = "candidate",
        Verifying = "verifying",
        Blocked = "blocked",
        Verified = "verified",
        Cancelled = "cancelled",
        Stale = "stale",
    }
    RefreshStatus {
        Building = "building",
        Ready = "ready",
        Failed = "failed",
    }
    ReconciliationStatus {
        Proposed = "proposed",
        Accepted = "accepted",
        Conflict = "conflict",
    }
    /// The first seven are saved. The others describe a saved patch together
    /// with its destination or its current run.
    PatchStatus {
        Prepared = "prepared",
        Verified = "verified",
        Failed = "failed",
        Applying = "applying",
        Applied = "applied",
        Undoing = "undoing",
        Undone = "undone",
        Replayed = "replayed",
        Verifying = "verifying",
        Interrupted = "interrupted",
        Recovery = "recovery",
        Drifted = "drifted",
        Present = "present",
        Reverted = "reverted",
    }
    CheckStatus {
        Missing = "missing",
        Pending = "pending",
        Passed = "passed",
        Failed = "failed",
        Interrupted = "interrupted",
    }
    /// One case in a pull request's review evidence.
    EvidenceStatus {
        Unaffected = "unaffected",
        Passed = "passed",
        Blocked = "blocked",
    }
    SpendStatus {
        Reserved = "reserved",
        Settled = "settled",
    }
}

/// A stored workflow: a typed status and free-form details, or `null` before it
/// starts. It is saved as one plain JSON object.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Flow<S>(Value, PhantomData<S>);

impl<S> Flow<S>
where
    S: From<String> + Serialize,
{
    pub fn start(status: S, details: Value) -> Self {
        let mut flow = Self(details, PhantomData);
        flow.set_status(status);
        flow
    }

    pub fn status(&self) -> Option<S> {
        self.0["status"].as_str().map(|text| text.to_owned().into())
    }

    pub fn set_status(&mut self, status: impl Into<Option<S>>) {
        self.0["status"] = json!(status.into());
    }
}

impl<S> Flow<S> {
    pub fn is_null(&self) -> bool {
        self.0.is_null()
    }

    pub fn into_value(self) -> Value {
        self.0
    }
}

impl<S> Default for Flow<S> {
    fn default() -> Self {
        Self(Value::Null, PhantomData)
    }
}

impl<S> Deref for Flow<S> {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.0
    }
}

impl<S> DerefMut for Flow<S> {
    fn deref_mut(&mut self) -> &mut Value {
        &mut self.0
    }
}

impl<S> Index<&str> for Flow<S> {
    type Output = Value;
    fn index(&self, key: &str) -> &Value {
        debug_assert!(key != "status", "Use status()");
        &self.0[key]
    }
}

impl<S> IndexMut<&str> for Flow<S> {
    fn index_mut(&mut self, key: &str) -> &mut Value {
        debug_assert!(key != "status", "Use set_status()");
        &mut self.0[key]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_state_from_a_newer_version_survives() {
        for text in ["ready", "", "archived"] {
            let state: RevisionStatus = serde_json::from_value(json!(text)).unwrap();
            assert_eq!(json!(state), json!(text));
        }
        let saved = json!({"status":"deferred","requestId":"a","notes":[1]});
        let flow: Flow<ImplementationStatus> = serde_json::from_value(saved.clone()).unwrap();
        assert_eq!(
            flow.status(),
            Some(ImplementationStatus::Other("deferred".into()))
        );
        assert_eq!(json!(flow), saved);
    }

    #[test]
    fn a_flow_is_saved_as_its_plain_object() {
        let mut flow = Flow::<RefreshStatus>::default();
        assert_eq!((json!(flow), flow.status()), (Value::Null, None));
        flow = Flow::start(RefreshStatus::Building, json!({"blocked":true}));
        assert_eq!(json!(flow), json!({"status":"building","blocked":true}));
        flow.set_status(None);
        assert_eq!(json!(flow), json!({"status":null,"blocked":true}));
    }

    #[test]
    #[should_panic(expected = "Use status()")]
    fn a_flow_status_is_never_read_as_text() {
        let _ = &Flow::<RefreshStatus>::default()["status"];
    }
}
