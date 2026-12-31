//! Choose the packages that a build needs. Narrow only known build boundaries.
//! Anything else gets the complete project.
use crate::{
    model::Task,
    policy, runtime,
    scope::{Kind, Scope},
};
use anyhow::Result;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

fn manifest(path: &Path) -> Option<Value> {
    let path = path.join("package.json");
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// What only the project knows about its previews: the `preview` part of its
/// settings, or the ones that ship for a project without them. A build gets
/// them as an option. adapters/explorers/settings.ts reports mistakes.
pub fn preview(root: &Path) -> Result<Value> {
    let mut own = policy::settings(root, policy::PROJECT)?;
    if own.get("preview").is_some() {
        return Ok(own["preview"].take());
    }
    let shipped = || {
        let pkg = manifest(root)?;
        let name = pkg["name"].as_str()?;
        if !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        {
            return None;
        }
        let path = runtime::root().join(format!("adapters/projects/{name}.json"));
        let mut file: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        Some(file["preview"].take())
    };
    Ok(shipped().unwrap_or_default())
}

// A named component can belong to another package. Discovery finds its owner.
fn default_package(task: &Task, root: &Path) -> Option<String> {
    if !task.options["component"].is_null() {
        return None;
    }
    preview(root).ok()?["package"].as_str().map(str::to_owned)
}

// Let the project or the explorer select a package exactly once. Bind that
// result only when the package can actually be built in isolation.
pub fn initial(task: &mut Task, root: &Path, files: &crate::source::Manifest) -> Option<Scope> {
    if task.options.get("package").is_some()
        || task.options["fullProject"] == true
        || custom_adapter()
    {
        return plan(task, root);
    }
    let selected = match default_package(task, root) {
        Some(package) => package,
        None if files.has_nested_packages() => discover(task, root)?,
        None => return None,
    };
    let scope = plan_at(task, root, &selected)?;
    task.options["package"] = Value::String(selected);
    Some(scope)
}

fn discover(task: &Task, root: &Path) -> Option<String> {
    crate::discover::select_package_path(
        root,
        task.options["explorer"].as_str(),
        task.options["component"].as_str(),
    )
}

pub fn plan(task: &Task, root: &Path) -> Option<Scope> {
    match task.options["package"].as_str() {
        Some(package) => plan_at(task, root, package),
        None => plan_at(task, root, &default_package(task, root)?),
    }
}

fn plan_at(task: &Task, root: &Path, package: &str) -> Option<Scope> {
    if task.standalone || task.options["fullProject"] == true || custom_adapter() {
        return None;
    }
    let settings = preview(root).unwrap_or_default();
    if settings["package"] == package && settings.get("include").is_some() {
        return configured(root, Path::new(package), &settings);
    }
    // A selected nested static site needs no root install. A standalone
    // JS package needs its own lock, with no inherited workspace/config.
    let path = Path::new(package);
    if path
        .components()
        .any(|c| !matches!(c, std::path::Component::Normal(_)))
        || path.as_os_str().is_empty()
    {
        return None;
    }
    let base = root.join(path);
    if base.canonicalize().ok()? != base {
        return None;
    }
    let pkg = manifest(&base)?;
    let static_app = base.join("index.html").is_file()
        && task.options["explorer"].as_str().is_none_or(|e| e == "app")
        && !base.join(".storybook").exists()
        && [
            "scripts",
            "dependencies",
            "devDependencies",
            "peerDependencies",
            "optionalDependencies",
            "workspaces",
        ]
        .iter()
        .all(|key| pkg.get(key).is_none());
    let locked = [
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "bun.lock",
        "bun.lockb",
    ]
    .iter()
    .any(|k| base.join(k).is_file());
    if !locked
        && let Some(outer) = manifest(root)
        && outer.get("workspaces").is_some()
        && (!static_app
            || root.join("bun.lock").exists()
            || root.join("package-lock.json").exists())
    {
        return workspace(root, path, &outer);
    }
    if !static_app && !locked {
        return None;
    }
    for parent in base.ancestors().skip(1) {
        for item in fs::read_dir(parent).ok()? {
            let item = item.ok()?;
            let name = item.file_name();
            let name = name.to_str()?;
            if name == "package.json" {
                let outer = manifest(parent)?;
                if (!static_app && outer.get("workspaces").is_some())
                    || ["postcss", "browserslist", "babel"]
                        .iter()
                        .any(|k| outer.get(k).is_some())
                {
                    return None;
                }
                if ["dependencies", "devDependencies", "optionalDependencies"]
                    .iter()
                    .any(|k| outer[k].get("vite").is_some())
                {
                    return None;
                }
            } else if inherited_config(name)
                || matches!(
                    name,
                    ".npmrc" | ".yarnrc" | ".yarnrc.yml" | "bunfig.toml" | "pnpm-workspace.yaml"
                )
            {
                return None;
            }
        }
        if parent == root {
            break;
        }
    }
    if !independent(&base, None) {
        return None;
    }
    Some(Scope {
        kind: if static_app {
            Kind::Static
        } else {
            Kind::Package
        },
        roots: BTreeSet::from([path.into()]),
        omitted: BTreeSet::new(),
        filters: BTreeSet::new(),
    })
}

// Support simple frozen npm/Bun workspaces. Reuse the same graph for
// package installation and file selection. Unknown patterns, inherited
// build settings or non-package imports require the complete project.
fn workspace(root: &Path, selected: &Path, outer: &Value) -> Option<Scope> {
    let bun = root.join("bun.lock").is_file();
    let npm = root.join("package-lock.json").is_file();
    if bun == npm
        || [
            "yarn.lock",
            "pnpm-lock.yaml",
            "pnpm-workspace.yaml",
            "bunfig.toml",
            ".npmrc",
            "bun.lockb",
            "npm-shrinkwrap.json",
        ]
        .iter()
        .any(|name| root.join(name).exists())
    {
        return None;
    }
    let packages = members(root, outer)?;
    for item in fs::read_dir(root).ok()? {
        let item = item.ok()?;
        let name = item.file_name();
        let name = name.to_str()?;
        if inherited_config(name) {
            return None;
        }
    }
    let mut pending = vec![
        packages
            .iter()
            .find(|(_, (dir, _))| dir == selected)?
            .0
            .clone(),
    ];
    dependencies(outer, &packages, &mut pending)?;
    let mut roots = BTreeSet::from([
        PathBuf::from("package.json"),
        PathBuf::from(if bun { "bun.lock" } else { "package-lock.json" }),
    ]);
    let mut filters = BTreeSet::new();
    closure(&packages, &mut pending, &mut roots, &mut filters)?;
    if filters.len() == packages.len() {
        return None;
    }
    let omitted: BTreeSet<_> = packages
        .keys()
        .filter(|name| !filters.contains(*name))
        .map(String::as_str)
        .collect();
    let included: Vec<_> = packages
        .values()
        .filter_map(|(dir, _)| roots.contains(dir).then_some(dir))
        .collect();
    let all_independent = if included.len() <= 1 {
        included
            .iter()
            .all(|dir| independent(&root.join(dir), Some(&omitted)))
    } else {
        let failed = AtomicBool::new(false);
        let total_budget = std::thread::available_parallelism()
            .map_or(4, |n| n.get())
            .clamp(2, 8);
        let per_pkg_budget = (total_budget / included.len()).max(1);
        std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(included.len() - 1);
            for dir in &included[1..] {
                let failed = &failed;
                let omitted = &omitted;
                handles.push(s.spawn(move || {
                    if !failed.load(Ordering::Relaxed)
                        && !independent_with_budget(
                            &root.join(dir),
                            Some(omitted),
                            failed,
                            per_pkg_budget,
                        )
                    {
                        failed.store(true, Ordering::Relaxed);
                    }
                }));
            }
            if !independent_with_budget(
                &root.join(included[0]),
                Some(&omitted),
                &failed,
                per_pkg_budget,
            ) {
                failed.store(true, Ordering::Relaxed);
            }
            for handle in handles {
                let _ = handle.join();
            }
        });
        !failed.load(Ordering::Relaxed)
    };
    if !all_independent {
        return None;
    }
    for (dir, _) in packages.values() {
        if !roots.contains(dir) {
            roots.insert(dir.join("package.json"));
        }
    }
    if bun {
        filters.insert(root_filter(outer, &packages)?);
    }
    Some(Scope {
        kind: Kind::Workspace,
        roots,
        filters,
        omitted: BTreeSet::new(),
    })
}

// The project lists what its preview needs besides the workspace dependencies.
// Trust that list instead of inspecting scripts and shared configuration.
fn configured(root: &Path, selected: &Path, settings: &Value) -> Option<Scope> {
    let outer = manifest(root)?;
    let packages = members(root, &outer)?;
    let mut roots = BTreeSet::new();
    for item in fs::read_dir(root).ok()? {
        let name = item.ok()?.file_name();
        if name.to_str().is_some_and(is_deps_file) {
            roots.insert(PathBuf::from(name));
        }
    }
    if root.join(policy::PROJECT).is_file() {
        roots.insert(policy::PROJECT.into());
    }
    let mut pending = Vec::new();
    dependencies(&outer, &packages, &mut pending)?;
    for path in [selected.to_owned()]
        .into_iter()
        .chain(paths(&settings["include"])?)
    {
        match packages.iter().find(|(_, (dir, _))| *dir == path) {
            Some((name, _)) => pending.push(name.clone()),
            None if path == selected => return None,
            None => {
                roots.insert(path);
            }
        }
    }
    let mut filters = BTreeSet::new();
    closure(&packages, &mut pending, &mut roots, &mut filters)?;
    // A frozen lockfile needs the manifest of every package.
    for (dir, _) in packages.values() {
        if !roots.contains(dir) {
            roots.insert(dir.join("package.json"));
        }
    }
    if root.join("bun.lock").is_file() {
        filters.insert(root_filter(&outer, &packages)?);
    }
    let omitted = match settings.get("exclude") {
        Some(list) => paths(list)?,
        None => vec![],
    };
    Some(Scope {
        kind: Kind::Workspace,
        roots,
        filters,
        omitted: omitted
            .into_iter()
            .filter(|dir| root.join(dir).is_dir())
            .collect(),
    })
}

fn paths(list: &Value) -> Option<Vec<PathBuf>> {
    let inside = |path: &Path| {
        path.components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
            && !path.as_os_str().is_empty()
    };
    list.as_array()?
        .iter()
        .map(|v| v.as_str().map(PathBuf::from).filter(|p| inside(p)))
        .collect()
}

type Packages = BTreeMap<String, (PathBuf, Value)>;

// Read the packages of a workspace that only uses patterns such as packages/*.
fn members(root: &Path, outer: &Value) -> Option<Packages> {
    let mut packages = Packages::new();
    for pattern in outer["workspaces"].as_array()? {
        let pattern = pattern.as_str()?;
        let group = pattern.strip_suffix("/*")?;
        if !simple_name(group) || group.contains('/') {
            return None;
        }
        let folder = root.join(group);
        if folder.canonicalize().ok()? != folder {
            return None;
        }
        for entry in fs::read_dir(folder).ok()? {
            let item = entry.ok()?;
            if !item.file_type().ok()?.is_dir() {
                return None;
            }
            let pkg = manifest(&item.path())?;
            let name = pkg["name"].as_str()?;
            if !simple_name(name) || pkg.get("workspaces").is_some() {
                return None;
            }
            if packages
                .insert(
                    name.to_owned(),
                    (Path::new(group).join(item.file_name()), pkg),
                )
                .is_some()
            {
                return None;
            }
        }
    }
    Some(packages)
}

// Bun installs the root's own tools only when a filter names the root.
fn root_filter(outer: &Value, packages: &Packages) -> Option<String> {
    let name = outer["name"].as_str()?;
    (simple_name(name) && !packages.contains_key(name)).then(|| name.to_owned())
}

fn custom_adapter() -> bool {
    std::env::var("DESIGN_STORYBOOK_ADAPTER").is_ok_and(|s| s != "adapters/explorers/build.ts")
}

fn inherited_config(name: &str) -> bool {
    name.contains(".config.")
        || name.starts_with("tsconfig")
        || name.starts_with(".postcssrc")
        || name.starts_with(".babelrc")
        || matches!(
            name,
            "jsconfig.json" | ".storybook" | ".browserslistrc" | "browserslist"
        )
}

/// Files that decide which dependencies an installation gets.
pub fn is_deps_file(name: &str) -> bool {
    matches!(
        name,
        "package.json"
            | "package-lock.json"
            | "bun.lock"
            | "bun.lockb"
            | "pnpm-lock.yaml"
            | "yarn.lock"
            | "npm-shrinkwrap.json"
            | ".npmrc"
            | "bunfig.toml"
            | ".yarnrc"
            | ".yarnrc.yml"
            | "pnpm-workspace.yaml"
    )
}

fn simple_name(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '@')
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"@./_-".contains(&c))
        && !name.contains("..")
}

fn dependencies(pkg: &Value, packages: &Packages, pending: &mut Vec<String>) -> Option<()> {
    for group in [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
    ] {
        if let Some(deps) = pkg.get(group) {
            for (key, spec) in deps.as_object()? {
                let spec = spec.as_str()?;
                if ["file:", "link:", "patch:", "portal:", "../", "./"]
                    .iter()
                    .any(|s| spec.starts_with(s))
                {
                    return None;
                }
                if packages.contains_key(key) {
                    pending.push(key.clone())
                } else if spec.starts_with("workspace:") {
                    return None;
                }
            }
        }
    }
    Some(())
}

fn closure(
    packages: &Packages,
    pending: &mut Vec<String>,
    roots: &mut BTreeSet<PathBuf>,
    filters: &mut BTreeSet<String>,
) -> Option<()> {
    while let Some(name) = pending.pop() {
        if !simple_name(&name) {
            return None;
        }
        if !filters.insert(name.clone()) {
            continue;
        }
        let (path, row) = packages.get(&name)?;
        roots.insert(path.clone());
        dependencies(row, packages, pending)?;
    }
    Some(())
}

// Be conservative about path aliases, parent-relative imports and scripts
// that read outside the package. Dynamic configs require the full checkout.
fn independent(base: &Path, omitted: Option<&BTreeSet<&str>>) -> bool {
    let cancel = AtomicBool::new(false);
    let budget = std::thread::available_parallelism()
        .map_or(4, |n| n.get())
        .clamp(2, 8);
    independent_with_budget(base, omitted, &cancel, budget)
}

fn independent_with_budget(
    base: &Path,
    omitted: Option<&BTreeSet<&str>>,
    cancel: &AtomicBool,
    max_threads: usize,
) -> bool {
    fn collect(
        base: &Path,
        dir: &Path,
        has_omitted: bool,
        cancel: &AtomicBool,
        files: &mut Vec<(PathBuf, bool)>,
    ) -> Option<()> {
        if cancel.load(Ordering::Relaxed) {
            return None;
        }
        for entry in fs::read_dir(dir).ok()? {
            let entry = entry.ok()?;
            let ty = entry.file_type().ok()?;
            if ty.is_dir() {
                collect(base, &entry.path(), has_omitted, cancel, files)?;
                continue;
            }
            if !ty.is_file() {
                return None;
            }
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if name.contains(".config.") || name == "pnpm-workspace.yaml" {
                return None;
            }
            if matches!(
                name,
                "LICENSE" | "README" | "COPYING" | "NOTICE" | "CHANGELOG"
            ) {
                continue;
            }
            if matches!(
                path.extension()?.to_str()?,
                "html"
                    | "json"
                    | "js"
                    | "mjs"
                    | "cjs"
                    | "ts"
                    | "jsx"
                    | "tsx"
                    | "vue"
                    | "css"
                    | "scss"
                    | "less"
                    | "mdx"
                    | "svg"
                    | "yaml"
                    | "lock"
            ) {
                let allow_workspace = has_omitted && dir == base && name == "package.json";
                files.push((path, allow_workspace));
            }
        }
        Some(())
    }

    let mut files = Vec::new();
    if collect(base, base, omitted.is_some(), cancel, &mut files).is_none() {
        return false;
    }

    let sibling_filter = omitted.filter(|s| !s.is_empty()).map(|siblings| {
        let mut first_bytes = [false; 256];
        for name in siblings {
            if let Some(&b0) = name.as_bytes().first() {
                first_bytes[usize::from(b0)] = true;
            }
        }
        (siblings, first_bytes)
    });

    let check_file = |(path, allow_workspace): &(PathBuf, bool)| -> bool {
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        let Ok(text) = fs::read_to_string(path) else {
            return false;
        };
        // Only the package manifest had its workspace edges checked
        // by dependencies(). A bare sibling import outside the
        // declared graph may resolve via hoisting in the full app.
        if !allow_workspace && text.contains("workspace:") {
            return false;
        }
        if let Some((siblings, first_bytes)) = sibling_filter
            && text.split(['\'', '"', '`']).skip(1).any(|s| {
                let Some(&b0) = s.as_bytes().first() else {
                    return false;
                };
                if !first_bytes[usize::from(b0)] {
                    return false;
                }
                let end = s
                    .match_indices('/')
                    .nth(usize::from(b0 == b'@'))
                    .map_or(s.len(), |(i, _)| i);
                siblings.contains(&s[..end])
            })
        {
            return false;
        }
        ![
            "../",
            "..\\",
            "file:",
            "link:",
            "import.meta.glob",
            "process.cwd(",
            "node:fs",
        ]
        .iter()
        .any(|s| text.contains(s))
    };

    if max_threads <= 1 || files.len() <= 8 {
        return files.iter().all(check_file);
    }

    let workers = max_threads.min(files.len() / 8).max(2);
    let chunk_size = files.len().div_ceil(workers);
    let chunks: Vec<&[(PathBuf, bool)]> = files.chunks(chunk_size).collect();
    let local_failed = AtomicBool::new(false);
    std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(chunks.len() - 1);
        for chunk in &chunks[1..] {
            let local_failed = &local_failed;
            let check_file = &check_file;
            handles.push(s.spawn(move || {
                for item in *chunk {
                    if local_failed.load(Ordering::Relaxed) || !check_file(item) {
                        local_failed.store(true, Ordering::Relaxed);
                        break;
                    }
                }
            }));
        }
        for item in chunks[0] {
            if local_failed.load(Ordering::Relaxed) || !check_file(item) {
                local_failed.store(true, Ordering::Relaxed);
                break;
            }
        }
        for handle in handles {
            let _ = handle.join();
        }
    });
    !local_failed.load(Ordering::Relaxed)
}
