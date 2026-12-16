//! Narrow only known build boundaries. Keep the Git baseline and delivery
//! checks complete, and never send a fallback tree after a failed upload.
use crate::logs::process::LoggedCommand;
use crate::model::Task;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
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

fn manifest(path: &Path) -> Option<Value> {
    let path = path.join("package.json");
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

impl Scope {
    // Let the explorer resolve an unambiguous checkout exactly once. Bind
    // that result only when the package can actually be built in isolation.
    pub fn initial(task: &mut Task, root: &Path, files: &crate::source::Manifest) -> Option<Self> {
        if task.options.get("package").is_some()
            || task.options["fullProject"] == true
            || !files.has_nested_packages()
            || manifest(&root.join("packages/ui-kit"))
                .is_some_and(|p| p["name"] == "@schlessera/brain-ui-kit")
            || custom_adapter()
        {
            return Self::plan(task, root);
        }
        let output = std::process::Command::new("node")
            .arg("--experimental-strip-types")
            .arg(crate::worker("adapters/explorers/discover.ts"))
            .arg(root)
            .arg("--select")
            .arg(serde_json::json!({"explorer":task.options["explorer"],"component":task.options["component"]}).to_string())
            .logged_output("discover").ok()?;
        if !output.status.success() {
            return None;
        }
        let selected = serde_json::from_slice::<String>(&output.stdout).ok()?;
        let plan = Self::plan_at(task, root, Some(&selected))?;
        task.options["package"] = Value::String(selected);
        Some(plan)
    }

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

    pub fn plan(task: &Task, root: &Path) -> Option<Self> {
        Self::plan_at(task, root, task.options["package"].as_str())
    }

    fn plan_at(task: &Task, root: &Path, package: Option<&str>) -> Option<Self> {
        if task.standalone || task.options["fullProject"] == true || custom_adapter() {
            return None;
        }
        if package.is_none_or(|p| p == "packages/ui-kit")
            && task.options["explorer"]
                .as_str()
                .is_none_or(|e| e == "storybook")
            && (package.is_some()
                || task.story == "auto"
                || task.story.starts_with("chrome-modelpicker--")
                || task.story.starts_with("agentic-composer--")
                || task.story.starts_with("screens-"))
            && manifest(root).is_some_and(|v| {
                v["name"] == "brain-kit-monorepo"
                    && v["workspaces"] == serde_json::json!(["packages/*"])
            })
        {
            return Self::kit(root);
        }
        // A selected nested static site needs no root install. A standalone
        // JS package needs its own lock, with no inherited workspace/config.
        let path = Path::new(package?);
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
            return Self::workspace(root, path, &outer);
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
                        ".npmrc"
                            | ".yarnrc"
                            | ".yarnrc.yml"
                            | "bunfig.toml"
                            | "pnpm-workspace.yaml"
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
        Some(Self {
            kind: if static_app { "static" } else { "package" }.into(),
            roots: BTreeSet::from([path.into()]),
            omitted: BTreeSet::new(),
            filters: BTreeSet::new(),
        })
    }

    // Support simple frozen npm/Bun workspaces. Reuse the same graph for
    // package installation and file selection. Unknown patterns, inherited
    // build settings or non-package imports require the complete project.
    fn workspace(root: &Path, selected: &Path, outer: &Value) -> Option<Self> {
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
        let mut packages = BTreeMap::new();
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
        for (dir, _) in packages.values() {
            if roots.contains(dir) {
                if !independent(&root.join(dir), Some(&omitted)) {
                    return None;
                }
            } else {
                roots.insert(dir.join("package.json"));
            }
        }
        if bun {
            let name = outer["name"].as_str()?;
            if !simple_name(name) || packages.contains_key(name) {
                return None;
            }
            filters.insert(name.to_owned());
        }
        Some(Self {
            kind: "workspace".into(),
            roots,
            filters,
            omitted: BTreeSet::new(),
        })
    }

    fn kit(root: &Path) -> Option<Self> {
        if !root.join("bun.lock").is_file()
            || !root.join("scripts/build.ts").is_file()
            || manifest(&root.join("packages/ui-kit"))?["name"] != "@schlessera/brain-ui-kit"
        {
            return None;
        }
        let mut packages = BTreeMap::new();
        for entry in fs::read_dir(root.join("packages")).ok()? {
            let item = entry.ok()?;
            if !item.file_type().ok()?.is_dir() {
                return None;
            }
            let row = manifest(&item.path())?;
            if packages
                .insert(
                    row["name"].as_str()?.to_owned(),
                    (Path::new("packages").join(item.file_name()), row),
                )
                .is_some()
            {
                return None;
            }
        }
        let mut filters = BTreeSet::from(["brain-kit-monorepo".to_owned()]);
        let mut roots = BTreeSet::from(
            [
                "scripts",
                "tsconfig",
                "tsconfig.json",
                "tsconfig.build.json",
                "tsconfig.check.json",
                "package.json",
                "bunfig.toml",
                "bun.lock",
            ]
            .map(PathBuf::from),
        );
        let mut pending = ["ui-kit", "ui-sdk", "ui-react"]
            .map(|p| format!("@schlessera/brain-{p}"))
            .to_vec();
        closure(&packages, &mut pending, &mut roots, &mut filters)?;
        // Preserve the frozen lock and the build script's package graph.
        // Exclude the two visual test suites' golden PNGs, not their fixtures.
        for (dir, _) in packages.values() {
            if !roots.contains(dir) {
                roots.insert(dir.join("package.json"));
            }
        }
        let omitted = [
            "packages/ui-kit/tests/visual/__screenshots__",
            "packages/ui-react/tests/browser/__screenshots__",
        ]
        .map(PathBuf::from)
        .into_iter()
        .filter(|dir| root.join(dir).is_dir())
        .collect();
        Some(Self {
            kind: "brain-kit".into(),
            roots,
            filters,
            omitted,
        })
    }
}

type Packages = BTreeMap<String, (PathBuf, Value)>;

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
    fn check(base: &Path, dir: &Path, omitted: Option<&BTreeSet<&str>>) -> Option<()> {
        for entry in fs::read_dir(dir).ok()? {
            let entry = entry.ok()?;
            let ty = entry.file_type().ok()?;
            if ty.is_dir() {
                check(base, &entry.path(), omitted)?;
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
                let text = fs::read_to_string(&path).ok()?;
                // Only the package manifest had its workspace edges checked
                // by dependencies(). A bare sibling import outside the
                // declared graph may resolve via hoisting in the full app.
                if text.contains("workspace:")
                    && !(omitted.is_some() && dir == base && name == "package.json")
                {
                    return None;
                }
                if let Some(siblings) = omitted
                    && text.split(['\'', '"', '`']).skip(1).any(|s| {
                        let end = s
                            .match_indices('/')
                            .nth(usize::from(s.starts_with('@')))
                            .map_or(s.len(), |(i, _)| i);
                        siblings.contains(&s[..end])
                    })
                {
                    return None;
                }
                if [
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
                {
                    return None;
                }
            }
        }
        Some(())
    }
    check(base, base, omitted).is_some()
}
