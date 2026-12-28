//! Where this installation and its data are.
use std::{
    env,
    path::{Path, PathBuf},
};

/// The version of the API between the command line and the service.
pub const SERVICE_PROTOCOL: u64 = 1;

pub fn root() -> PathBuf {
    if let Some(dir) = env::var_os("DESIGN_ROOT") {
        return dir.into();
    }
    if let Ok(exe) = env::current_exe()
        && let Some(parent) = exe.parent()
    {
        for dir in [parent.join("runtime"), parent.join("../runtime")] {
            if dir.join("web/dist/index.html").is_file() {
                return dir;
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

// Node refuses TypeScript entry points inside node_modules. The npm package
// ships compiled JavaScript, while source and standalone installs use .ts.
pub fn worker(script: &str) -> PathBuf {
    let path = root().join(script);
    if !Path::new(script).is_absolute()
        && path.extension().is_some_and(|ext| ext == "ts")
        && !path.exists()
    {
        let compiled = path.with_extension("js");
        if compiled.is_file() {
            return compiled;
        }
    }
    path
}

pub fn design_home() -> Option<PathBuf> {
    env::var_os("DESIGN_HOME").map(PathBuf::from).or_else(|| {
        env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share/agentic-design"))
    })
}
