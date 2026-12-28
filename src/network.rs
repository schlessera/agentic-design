use anyhow::{Context, Result, ensure};
use std::env;
use std::fs;
use std::os::unix::{fs::MetadataExt, process::CommandExt};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

// The updater creates the marker before its last idle check and removes it
// after swapping the active version. A failed updater cannot strand the CLI.
pub fn check_start(home: &Path) -> Result<()> {
    match fs::metadata(home.join("network/switching")) {
        Ok(marker) => ensure!(
            marker.modified()?.elapsed().unwrap_or_default() >= Duration::from_secs(60),
            "Updating the service. Retry shortly."
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

fn stable(version: &str) -> Option<[u32; 3]> {
    version
        .split('.')
        .map(|part| {
            let n = part.parse::<u32>().ok()?;
            (part == n.to_string()).then_some(n)
        })
        .collect::<Option<Vec<_>>>()?
        .try_into()
        .ok()
}

// The installed binary remains the entry point, including for systemd and npm.
// Only an opt-in installation under this user's private profile can supersede it.
pub fn dispatch(home: &Path, args: &[String]) -> Result<()> {
    if env::var_os("DESIGN_SKIP_UPGRADE").is_some() {
        return Ok(());
    }
    let network = home.join("network");
    let active = network.join("active");
    if !active.is_file() {
        return Ok(());
    }
    let version = fs::read_to_string(&active)?;
    let version = version.trim();
    let target = stable(version).context(
        "Invalid managed release. Set DESIGN_SKIP_UPGRADE=1 to use the original installation.",
    )?;
    if Some(target) <= stable(env!("CARGO_PKG_VERSION")) {
        return Ok(());
    }
    // The data folder itself may be a link. Nothing below it may be one.
    let home = &home.canonicalize()?;
    let network = home.join("network");
    let active = network.join("active");
    let releases = network.join("releases");
    let release = releases.join(version);
    let exe = release.join("design");
    let runtime = release.join("runtime");
    for path in [home, &network, &active, &releases, &release, &exe, &runtime] {
        let stat = fs::symlink_metadata(path).context(
            "Managed release missing. Set DESIGN_SKIP_UPGRADE=1 to use the original installation.",
        )?;
        ensure!(
            !stat.is_symlink()
                && stat.uid() == unsafe { libc::geteuid() }
                && stat.mode() & 0o022 == 0,
            "Expected a private managed release owned by this user"
        );
    }
    ensure!(
        runtime.join("scripts/network.js").is_file(),
        "Incomplete managed release"
    );
    let error = Command::new(exe)
        .env("DESIGN_LAUNCHER", env::current_exe()?)
        .env(
            "DESIGN_LAUNCHER_ROOT",
            std::path::absolute(crate::runtime::root())?,
        )
        .env("DESIGN_ROOT", std::path::absolute(runtime)?)
        .args(args)
        .exec();
    Err(error).context(
        "Launch the managed release. Set DESIGN_SKIP_UPGRADE=1 to use the original installation.",
    )
}

pub fn run(home: &Path, args: &[String]) -> Result<()> {
    let error = Command::new("node")
        .arg("--experimental-strip-types")
        .arg(crate::runtime::worker("scripts/network.ts"))
        .env("DESIGN_ROOT", std::path::absolute(crate::runtime::root())?)
        .env("DESIGN_BIN", env::current_exe()?)
        .env("DESIGN_HOME", home)
        .env(
            "DESIGN_REQUEST_ID",
            crate::logs::request_id().unwrap_or_else(crate::model::id),
        )
        .args(args)
        .exec();
    Err(error).context("Start Agentic Design networking with Node.js")
}
