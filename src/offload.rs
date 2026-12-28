//! Build placement is a local user grant, never a setting supplied in the
//! checkout, a portable session, or an agent request.
use crate::{
    model::{Revision, Task},
    store::Store,
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Deserialize, PartialEq)]
pub struct Target {
    id: String,
    checkout: PathBuf,
    pub server: String,
    profile: String,
}

pub fn target(home: &Path, checkout: &Path) -> Result<Option<Target>> {
    let path = home.join("network/builds").join(format!(
        "{:x}",
        Sha256::digest(checkout.as_os_str().as_encoded_bytes())
    ));
    let file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.uid() == unsafe { libc::geteuid() }
            && meta.mode() & 0o077 == 0
            && meta.len() <= 8192,
        "Expected private project build settings"
    );
    let config: Target =
        serde_json::from_reader(file.take(8193)).context("Invalid project build settings")?;
    ensure!(
        config.checkout == checkout && !config.id.is_empty(),
        "Project build settings do not match this checkout"
    );
    Ok(Some(config))
}

pub fn describe(home: &Path, checkout: &Path, view: &mut Value) -> Result<()> {
    if let Some(target) = target(home, checkout)? {
        view["previewBuild"] = json!({"server":target.server,"profile":target.profile});
    }
    Ok(())
}

impl Target {
    pub fn command(
        &self,
        store: &Store,
        task: &Task,
        revision: &Revision,
        folder: &Path,
        options: &Value,
    ) -> Result<Command> {
        fs::write(
            folder.join("build.json"),
            serde_json::to_vec(&json!({
                "permission":self.id,"checkout":task.checkout,"taskId":task.id,
                "revisionId":revision.id,"attempt":revision.attempt,"story":task.story,"options":options
            }))?,
        )?;
        let mut cmd = Command::new("node");
        cmd.env_clear()
            .env("DESIGN_HOME", &store.home)
            .env(
                "DESIGN_REQUEST_ID",
                crate::logs::request_id().unwrap_or_else(crate::model::id),
            )
            .env("DESIGN_PARENT_PID", std::process::id().to_string());
        for key in [
            "PATH",
            "NODE_EXTRA_CA_CERTS",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        cmd.arg("--experimental-strip-types")
            .arg(crate::runtime::worker("scripts/network-offload.ts"));
        Ok(cmd)
    }

    // Refresh stages a new manifest privately and verifies it in the final
    // transaction. Ordinary builds must still match the active checkout.
    pub fn check(
        &self,
        store: &Store,
        task: &Task,
        revision: &Revision,
        snapshot: &Path,
    ) -> Result<()> {
        ensure!(
            target(&store.home, &task.checkout)?.as_ref() == Some(self),
            "Project build permission changed"
        );
        if task.refresh["buildingId"] != task.revisions[0].id {
            ensure!(
                revision
                    .base_id
                    .as_ref()
                    .is_none_or(|base| base == &task.revisions[0].id)
                    && store.get(&task.id)?.revisions[0].id == task.revisions[0].id,
                "The draft belongs to an earlier baseline"
            );
            crate::freshness::ensure_current(store, task)?;
        }
        crate::source::verify_projection(
            &store.working_copy(task, revision),
            snapshot,
            revision
                .working_copy
                .as_ref()
                .and_then(|d| d.scope.as_ref()),
        )
    }
}
