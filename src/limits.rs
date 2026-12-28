//! The time limits that more than one process must agree on. The scripts read
//! the same file. tests/limits.test.ts explains the values and their order.
use serde::Deserialize;
use std::{sync::LazyLock, time::Duration};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Seconds {
    build: u64,
    capture: u64,
    upload: u64,
    server_build: u64,
    request: u64,
    switching: u64,
}

static SECONDS: LazyLock<Seconds> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../scripts/limits.json")).expect("Valid scripts/limits.json")
});

/// One preview build, or one command that verifies a patch.
pub fn build() -> Duration {
    Duration::from_secs(SECONDS.build)
}

/// One batch of screenshots.
pub fn capture() -> Duration {
    Duration::from_secs(SECONDS.capture)
}

/// The whole of a build on a server, with some time to pack and unpack it.
pub fn offload() -> Duration {
    Duration::from_secs(SECONDS.upload + SECONDS.server_build + 30)
}

/// One request to the local service.
pub fn request() -> Duration {
    Duration::from_secs(SECONDS.request)
}

/// An update that replaces the service. After this time it has failed.
pub fn switching() -> Duration {
    Duration::from_secs(SECONDS.switching)
}
