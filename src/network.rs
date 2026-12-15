use anyhow::{Context, Result, ensure};
use std::env;
use std::fs;
use std::os::unix::{fs::MetadataExt, process::CommandExt};
use std::path::Path;
use std::process::Command;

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
        .env("DESIGN_LAUNCHER_ROOT", std::path::absolute(crate::root())?)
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
        .arg(crate::worker("scripts/network.ts"))
        .env("DESIGN_ROOT", std::path::absolute(crate::root())?)
        .env("DESIGN_BIN", env::current_exe()?)
        .env("DESIGN_HOME", home)
        .args(args)
        .exec();
    Err(error).context("Start Agentic Design networking with Node.js")
}
