//! Pure file discovery for repositories, packages, explorers, stories, and lockfiles.
//! Never executes package managers, loads project code, or follows symlinks during
//! pre-trust inspection.

use anyhow::{Context, Result};
use serde::Serialize;
use serde::de::{self, Deserialize, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::Value;
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const STARTERS: &[&str] = &["react", "react-ui-sdk", "vue", "vue-ui-sdk", "static"];

const TOOLS: &[&str] = &[
    "react",
    "react-dom",
    "vue",
    "storybook",
    "histoire",
    "@storybook/react",
    "@storybook/react-vite",
    "@storybook/vue3",
    "@storybook/vue3-vite",
    "@histoire/plugin-vue",
    "@histoire/plugin-react",
    "vite",
    "typescript",
    "vitest",
    "jest",
    "playwright",
    "@playwright/test",
];

// Exact en-US ASCII primary collation weights matching JS String.prototype.localeCompare.
const PRIMARY_WEIGHT: [u8; 128] = {
    let mut table = [0u8; 128];
    let mut i = 0;
    while i < 32 {
        table[i] = i as u8;
        i += 1;
    }
    let order = b" _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789";
    let mut w = 32u8;
    let mut j = 0;
    while j < order.len() {
        table[order[j] as usize] = w;
        w += 1;
        j += 1;
    }
    let mut c = 0;
    while c < 26 {
        table[b'a' as usize + c] = w;
        table[b'A' as usize + c] = w;
        w += 1;
        c += 1;
    }
    table[127] = w;
    table
};

fn locale_cmp(a: &str, b: &str) -> Ordering {
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    let len = ab.len().min(bb.len());
    for i in 0..len {
        let (ca, cb) = (ab[i], bb[i]);
        if ca >= 128 || cb >= 128 {
            return a.cmp(b);
        }
        let ord = PRIMARY_WEIGHT[ca as usize].cmp(&PRIMARY_WEIGHT[cb as usize]);
        if ord != Ordering::Equal {
            return ord;
        }
    }
    if ab.len() != bb.len() {
        return ab.len().cmp(&bb.len());
    }
    for i in 0..len {
        let (ca, cb) = (ab[i], bb[i]);
        if ca != cb {
            // Lowercase sorts before uppercase in en-US localeCompare.
            return cb.cmp(&ca);
        }
    }
    Ordering::Equal
}

#[derive(Serialize)]
struct Discovery {
    packages: Vec<Package>,
    starters: &'static [&'static str],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Package {
    path: String,
    name: String,
    framework: &'static str,
    explorers: Vec<&'static str>,
    application: bool,
    stories: Vec<String>,
    components: Vec<String>,
    ui_sdk: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    config: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    manifest: Option<String>,
    versions: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    lockfile: Option<String>,
    locked_versions: BTreeMap<String, String>,
    scripts: Vec<String>,
    dependencies: Vec<String>,
    development: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exports: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    excluded_exports: Option<Vec<String>>,
    workspaces: Vec<String>,
    instructions: Vec<String>,
    tests: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modules: Option<Vec<String>>,
}

#[derive(Default)]
struct OwnerDelta {
    explorers: Vec<&'static str>,
    stories: Vec<String>,
    components: Vec<String>,
    instructions: Vec<String>,
    tests: Vec<String>,
    modules: Vec<String>,
}

impl OwnerDelta {
    fn extend(&mut self, other: OwnerDelta) {
        for e in other.explorers {
            if !self.explorers.contains(&e) {
                self.explorers.push(e);
            }
        }
        self.stories.extend(other.stories);
        self.components.extend(other.components);
        self.instructions.extend(other.instructions);
        self.tests.extend(other.tests);
        self.modules.extend(other.modules);
    }

    fn apply_to(self, pkg: &mut Package) {
        for e in self.explorers {
            if !pkg.explorers.contains(&e) {
                pkg.explorers.push(e);
            }
        }
        pkg.stories.extend(self.stories);
        pkg.components.extend(self.components);
        pkg.instructions.extend(self.instructions);
        pkg.tests.extend(self.tests);
        if let Some(modules) = pkg.modules.as_mut() {
            modules.extend(self.modules);
        }
    }
}

struct VisitResult {
    delta: OwnerDelta,
    packages: Vec<Package>,
}

#[derive(Clone, Copy)]
enum LockKind {
    Bun,
    BunBinary,
    Pnpm,
    Yarn,
    Npm,
}

enum ParsedLock {
    Empty,
    Unambiguous(HashMap<&'static str, String>),
    Bun(HashMap<String, Option<String>>),
    Npm {
        packages: HashMap<String, Option<String>>,
        dependencies: HashMap<String, Option<String>>,
    },
}

struct LazyLock {
    file: String,
    dir_rel: String,
    abs_path: PathBuf,
    kind: LockKind,
    parsed: OnceLock<ParsedLock>,
}

impl LazyLock {
    fn new(dir: &Path, dir_rel: &str, name: &str, kind: LockKind) -> Self {
        let file = if dir_rel.is_empty() {
            name.to_owned()
        } else {
            format!("{dir_rel}/{name}")
        };
        Self {
            file,
            dir_rel: dir_rel.to_owned(),
            abs_path: dir.join(name),
            kind,
            parsed: OnceLock::new(),
        }
    }

    fn resolve(&self, pkg_path: &str, pkg_name: &str, dep_name: &str) -> Option<&str> {
        if matches!(self.kind, LockKind::BunBinary) {
            return None;
        }
        let parsed = self
            .parsed
            .get_or_init(|| parse_lockfile(&self.abs_path, self.kind));
        match parsed {
            ParsedLock::Empty => None,
            ParsedLock::Unambiguous(map) => map.get(dep_name).map(String::as_str),
            ParsedLock::Bun(packages) => {
                let scoped = format!("{pkg_name}/{dep_name}");
                let entry = packages.get(&scoped).or_else(|| packages.get(dep_name))?;
                let raw = entry.as_deref()?;
                raw.strip_prefix(dep_name)?.strip_prefix('@')
            }
            ParsedLock::Npm {
                packages,
                dependencies,
            } => {
                let pkg_rel = if pkg_path == "." { "" } else { pkg_path };
                let rel_from_lock = if self.dir_rel.is_empty() {
                    pkg_rel
                } else if pkg_rel == self.dir_rel {
                    ""
                } else {
                    pkg_rel
                        .strip_prefix(&self.dir_rel)
                        .and_then(|s| s.strip_prefix('/'))
                        .unwrap_or(pkg_rel)
                };
                let hoisted = format!("node_modules/{dep_name}");
                if !rel_from_lock.is_empty() {
                    let scoped = format!("{rel_from_lock}/node_modules/{dep_name}");
                    if let Some(entry) = packages.get(&scoped) {
                        return entry.as_deref();
                    }
                }
                if let Some(entry) = packages.get(&hoisted) {
                    return entry.as_deref();
                }
                dependencies.get(dep_name).and_then(|v| v.as_deref())
            }
        }
    }
}

fn canonical_tool(name: &str) -> Option<&'static str> {
    TOOLS.iter().copied().find(|&tool| tool == name)
}

fn is_tool(name: &str) -> bool {
    canonical_tool(name).is_some()
}

fn is_ignored_dir(name: &str) -> bool {
    matches!(
        name,
        "node_modules"
            | "coverage"
            | "dist"
            | "build"
            | "target"
            | "storybook-static"
            | "histoire-dist"
            | "__snapshots__"
            | "vendor"
            | "cache"
            | "out"
    )
}

fn is_histoire_config(name: &str) -> bool {
    matches!(
        name,
        "histoire.config.js"
            | "histoire.config.ts"
            | "histoire.config.cjs"
            | "histoire.config.cts"
            | "histoire.config.mjs"
            | "histoire.config.mts"
    )
}

fn is_instruction(name: &str) -> bool {
    matches!(
        name,
        "AGENTS.md"
            | "CLAUDE.md"
            | "CONTRIBUTING.md"
            | "README.md"
            | "CODEOWNERS"
            | ".editorconfig"
    )
}

fn is_js_ts_ext(ext: &str) -> bool {
    let b = ext.as_bytes();
    let b = match b {
        [b'm' | b'c', rest @ ..] => rest,
        _ => b,
    };
    matches!(b, b"js" | b"jsx" | b"ts" | b"tsx")
}

fn is_module_file(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    is_js_ts_ext(ext) || matches!(ext, "vue" | "css" | "scss" | "less")
}

fn is_test_file(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    is_js_ts_ext(ext) && (stem.ends_with(".test") || stem.ends_with(".spec"))
}

fn is_story_file(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    (is_js_ts_ext(ext) || matches!(ext, "vue" | "mdx"))
        && (stem.ends_with(".stories") || stem.ends_with(".story"))
}

fn is_component_file(name: &str) -> bool {
    (name.ends_with(".jsx") || name.ends_with(".tsx") || name.ends_with(".vue"))
        && !name.contains(".test.")
        && !name.contains(".spec.")
}

fn is_explorer_dev_script(dev: &str) -> bool {
    let rest = dev
        .strip_prefix("histoire")
        .or_else(|| dev.strip_prefix("storybook"));
    let Some(rest) = rest else {
        return false;
    };
    rest.as_bytes()
        .first()
        .is_none_or(|b| !(b.is_ascii_alphanumeric() || *b == b'_'))
}

fn is_truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) | Some(Value::Array(_)) | Some(Value::Object(_)) => true,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
    }
}

fn is_version_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'+' | b'-')
}

fn is_semver(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    for part in 0..3 {
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
        if part < 2 {
            if b.get(i) != Some(&b'.') {
                return false;
            }
            i += 1;
        }
    }
    if i == b.len() {
        return true;
    }
    if !matches!(b[i], b'-' | b'+') {
        return false;
    }
    i += 1;
    if i == b.len() {
        return false;
    }
    b[i..].iter().all(|&c| is_version_char(c))
}

fn starts_with_semver_core(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    for part in 0..3 {
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
        if part < 2 {
            if b.get(i) != Some(&b'.') {
                return false;
            }
            i += 1;
        }
    }
    true
}

fn record_unambiguous<'a>(
    seen: &mut HashMap<&'static str, Option<&'a str>>,
    tool: &'static str,
    version: &'a str,
) {
    match seen.get_mut(tool) {
        None => {
            seen.insert(tool, Some(version));
        }
        Some(slot @ Some(_)) if *slot != Some(version) => {
            *slot = None;
        }
        _ => {}
    }
}

fn parse_yarn_lock(src: &str) -> ParsedLock {
    let mut seen: HashMap<&'static str, Option<&str>> = HashMap::new();
    let bytes = src.as_bytes();
    let mut line_start = 0;
    while line_start < bytes.len() {
        let line_end = bytes[line_start..]
            .iter()
            .position(|&b| b == b'\n')
            .map_or(bytes.len(), |off| line_start + off);
        let line = &src[line_start..line_end];
        let mut next_line_start = if line_end < bytes.len() {
            line_end + 1
        } else {
            bytes.len()
        };

        if let Some(&first) = line.as_bytes().first()
            && matches!(
                first,
                b'"' | b'\'' | b'@' | b'h' | b'j' | b'p' | b'r' | b's' | b't' | b'v'
            )
        {
            let rest = line
                .strip_prefix('"')
                .or_else(|| line.strip_prefix('\''))
                .unwrap_or(line);
            let search_from = usize::from(rest.starts_with('@'));
            if let Some(rel_at) = rest.get(search_from..).and_then(|s| s.find('@')) {
                let at = search_from + rel_at;
                if let Some(tool) = canonical_tool(&rest[..at]) {
                    let after_at = &rest[at + 1..];
                    let trimmed = after_at.trim_end();
                    if trimmed.len() >= 2 && trimmed.ends_with(':') {
                        let colon_end =
                            (trimmed.as_ptr() as usize - src.as_ptr() as usize) + trimmed.len();
                        let mut p = colon_end;
                        let mut saw_nl = false;
                        let mut ws_after_nl = false;
                        for ch in src[colon_end..].chars() {
                            if !ch.is_whitespace() {
                                break;
                            }
                            if saw_nl {
                                ws_after_nl = true;
                            }
                            if ch == '\n' {
                                saw_nl = true;
                            }
                            p += ch.len_utf8();
                        }
                        if ws_after_nl && src[p..].starts_with("version") {
                            p += 7;
                            if bytes.get(p) == Some(&b':') {
                                p += 1;
                            }
                            let ws_start = p;
                            for ch in src[p..].chars() {
                                if !ch.is_whitespace() {
                                    break;
                                }
                                p += ch.len_utf8();
                            }
                            if p > ws_start {
                                if matches!(bytes.get(p), Some(b'"' | b'\'')) {
                                    p += 1;
                                }
                                let ver_start = p;
                                while p < bytes.len() && is_version_char(bytes[p]) {
                                    p += 1;
                                }
                                if p > ver_start {
                                    record_unambiguous(&mut seen, tool, &src[ver_start..p]);
                                    next_line_start = bytes[p..]
                                        .iter()
                                        .position(|&b| b == b'\n')
                                        .map_or(bytes.len(), |off| p + off + 1);
                                }
                            }
                        }
                    }
                }
            }
        }
        line_start = next_line_start;
    }
    let resolved = seen
        .into_iter()
        .filter_map(|(k, v)| v.map(|ver| (k, ver.to_owned())))
        .collect();
    ParsedLock::Unambiguous(resolved)
}

fn parse_pnpm_lock(src: &str) -> ParsedLock {
    let mut seen: HashMap<&'static str, Option<&str>> = HashMap::new();
    for raw_line in src.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let Some(rest) = line.strip_prefix("  ") else {
            continue;
        };
        let rest = rest
            .strip_prefix('"')
            .or_else(|| rest.strip_prefix('\''))
            .unwrap_or(rest);
        let rest = rest.strip_prefix('/').unwrap_or(rest);
        let search_from = usize::from(rest.starts_with('@'));
        let Some(rel_at) = rest.get(search_from..).and_then(|s| s.find('@')) else {
            continue;
        };
        let at = search_from + rel_at;
        let Some(tool) = canonical_tool(&rest[..at]) else {
            continue;
        };
        let ver_part = &rest[at + 1..];
        let vb = ver_part.as_bytes();
        let mut vlen = 0;
        while vlen < vb.len() && is_version_char(vb[vlen]) {
            vlen += 1;
        }
        let ver = &ver_part[..vlen];
        if starts_with_semver_core(ver) && matches!(vb.get(vlen), Some(b'(' | b'"' | b'\'' | b':'))
        {
            record_unambiguous(&mut seen, tool, ver);
        }
    }
    let resolved = seen
        .into_iter()
        .filter_map(|(k, v)| v.map(|ver| (k, ver.to_owned())))
        .collect();
    ParsedLock::Unambiguous(resolved)
}

fn strip_trailing_commas(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    let mut in_string = false;
    while i < input.len() {
        let b = input[i];
        if in_string {
            out.push(b);
            if b == b'\\' && i + 1 < input.len() {
                i += 1;
                out.push(input[i]);
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            out.push(b);
            i += 1;
            continue;
        }
        if b == b',' {
            let mut j = i + 1;
            while j < input.len() && matches!(input[j], b' ' | b'\t' | b'\r' | b'\n') {
                j += 1;
            }
            if matches!(input.get(j), Some(b'}' | b']')) {
                i += 1;
                continue;
            }
        }
        out.push(b);
        i += 1;
    }
    out
}

struct BorrowedKey<'de>(Cow<'de, str>);

impl<'de> Deserialize<'de> for BorrowedKey<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct KeyVisitor;
        impl<'de> Visitor<'de> for KeyVisitor {
            type Value = BorrowedKey<'de>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON string key")
            }
            fn visit_borrowed_str<E: de::Error>(self, v: &'de str) -> Result<Self::Value, E> {
                Ok(BorrowedKey(Cow::Borrowed(v)))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(BorrowedKey(Cow::Owned(v.to_owned())))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(BorrowedKey(Cow::Owned(v)))
            }
        }
        deserializer.deserialize_str(KeyVisitor)
    }
}

struct MaybeString(Option<String>);

impl<'de> Deserialize<'de> for MaybeString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct StrVisitor;
        impl<'de> Visitor<'de> for StrVisitor {
            type Value = MaybeString;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(MaybeString(Some(v.to_owned())))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(MaybeString(Some(v)))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(MaybeString(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(MaybeString(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(MaybeString(None))
            }
        }
        deserializer.deserialize_any(StrVisitor)
    }
}

// None => JSON null (does not shadow fallbacks in JS ??);
// Some(opt) => non-null JSON value whose `.version` string is `opt`.
struct VersionObject(Option<Option<String>>);

impl<'de> Deserialize<'de> for VersionObject {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjVisitor;
        impl<'de> Visitor<'de> for ObjVisitor {
            type Value = VersionObject;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a lockfile package entry")
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(VersionObject(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(VersionObject(None))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(VersionObject(Some(None)))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(VersionObject(Some(None)))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(VersionObject(Some(None)))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(VersionObject(Some(None)))
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(VersionObject(Some(None)))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(VersionObject(Some(None)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut version = None;
                while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                    if key.0 == "version" {
                        version = map.next_value::<MaybeString>()?.0;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(VersionObject(Some(version)))
            }
        }
        deserializer.deserialize_any(ObjVisitor)
    }
}

fn is_npm_packages_tool_key(key: &str) -> bool {
    let Some(rest) = key
        .strip_prefix("node_modules/")
        .or_else(|| key.rsplit_once("/node_modules/").map(|(_, tail)| tail))
    else {
        return false;
    };
    is_tool(rest)
}

struct NpmPackagesMap(HashMap<String, Option<String>>);

impl<'de> Deserialize<'de> for NpmPackagesMap {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MapVis;
        impl<'de> Visitor<'de> for MapVis {
            type Value = NpmPackagesMap;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("npm lockfile packages")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = HashMap::new();
                while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                    if is_npm_packages_tool_key(&key.0) {
                        if let Some(version) = map.next_value::<VersionObject>()?.0 {
                            out.insert(key.0.into_owned(), version);
                        }
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(NpmPackagesMap(out))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(NpmPackagesMap(HashMap::new()))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(NpmPackagesMap(HashMap::new()))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(NpmPackagesMap(HashMap::new()))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(NpmPackagesMap(HashMap::new()))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(NpmPackagesMap(HashMap::new()))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(NpmPackagesMap(HashMap::new()))
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(NpmPackagesMap(HashMap::new()))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(NpmPackagesMap(HashMap::new()))
            }
        }
        deserializer.deserialize_any(MapVis)
    }
}

struct NpmDepsMap(HashMap<String, Option<String>>);

impl<'de> Deserialize<'de> for NpmDepsMap {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MapVis;
        impl<'de> Visitor<'de> for MapVis {
            type Value = NpmDepsMap;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("npm lockfile dependencies")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = HashMap::new();
                while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                    if is_tool(&key.0) {
                        if let Some(version) = map.next_value::<VersionObject>()?.0 {
                            out.insert(key.0.into_owned(), version);
                        }
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(NpmDepsMap(out))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(NpmDepsMap(HashMap::new()))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(NpmDepsMap(HashMap::new()))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(NpmDepsMap(HashMap::new()))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(NpmDepsMap(HashMap::new()))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(NpmDepsMap(HashMap::new()))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(NpmDepsMap(HashMap::new()))
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(NpmDepsMap(HashMap::new()))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(NpmDepsMap(HashMap::new()))
            }
        }
        deserializer.deserialize_any(MapVis)
    }
}

struct NpmLockDoc {
    packages: HashMap<String, Option<String>>,
    dependencies: HashMap<String, Option<String>>,
}

impl<'de> Deserialize<'de> for NpmLockDoc {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct DocVis;
        impl<'de> Visitor<'de> for DocVis {
            type Value = NpmLockDoc;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("npm lockfile object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut packages = HashMap::new();
                let mut dependencies = HashMap::new();
                while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                    match &*key.0 {
                        "packages" => packages = map.next_value::<NpmPackagesMap>()?.0,
                        "dependencies" => dependencies = map.next_value::<NpmDepsMap>()?.0,
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(NpmLockDoc {
                    packages,
                    dependencies,
                })
            }
        }
        deserializer.deserialize_map(DocVis)
    }
}

fn is_bun_tool_key(key: &str) -> bool {
    if is_tool(key) {
        return true;
    }
    TOOLS.iter().any(|&tool| {
        key.len() > tool.len()
            && key.ends_with(tool)
            && key.as_bytes()[key.len() - tool.len() - 1] == b'/'
    })
}

struct BunRow(Option<Option<String>>);

impl<'de> Deserialize<'de> for BunRow {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct RowVis;
        impl<'de> Visitor<'de> for RowVis {
            type Value = BunRow;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("bun lockfile package row")
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(BunRow(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(BunRow(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let first = match seq.next_element::<MaybeString>()? {
                    Some(ms) => ms.0,
                    None => None,
                };
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(BunRow(Some(first)))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(BunRow(Some(None)))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(BunRow(Some(None)))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(BunRow(Some(None)))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(BunRow(Some(None)))
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(BunRow(Some(None)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(BunRow(Some(None)))
            }
        }
        deserializer.deserialize_any(RowVis)
    }
}

struct BunPackagesMap(HashMap<String, Option<String>>);

impl<'de> Deserialize<'de> for BunPackagesMap {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MapVis;
        impl<'de> Visitor<'de> for MapVis {
            type Value = BunPackagesMap;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("bun lockfile packages")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = HashMap::new();
                while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                    if is_bun_tool_key(&key.0) {
                        if let Some(first) = map.next_value::<BunRow>()?.0 {
                            out.insert(key.0.into_owned(), first);
                        }
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(BunPackagesMap(out))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(BunPackagesMap(HashMap::new()))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(BunPackagesMap(HashMap::new()))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(BunPackagesMap(HashMap::new()))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(BunPackagesMap(HashMap::new()))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(BunPackagesMap(HashMap::new()))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(BunPackagesMap(HashMap::new()))
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(BunPackagesMap(HashMap::new()))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(BunPackagesMap(HashMap::new()))
            }
        }
        deserializer.deserialize_any(MapVis)
    }
}

struct BunLockDoc(HashMap<String, Option<String>>);

impl<'de> Deserialize<'de> for BunLockDoc {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct DocVis;
        impl<'de> Visitor<'de> for DocVis {
            type Value = BunLockDoc;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("bun lockfile object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut packages = HashMap::new();
                while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                    if key.0 == "packages" {
                        packages = map.next_value::<BunPackagesMap>()?.0;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(BunLockDoc(packages))
            }
        }
        deserializer.deserialize_map(DocVis)
    }
}

fn parse_lockfile(path: &Path, kind: LockKind) -> ParsedLock {
    let Ok(bytes) = fs::read(path) else {
        return ParsedLock::Empty;
    };
    match kind {
        LockKind::BunBinary => ParsedLock::Empty,
        LockKind::Yarn => std::str::from_utf8(&bytes)
            .map(parse_yarn_lock)
            .unwrap_or(ParsedLock::Empty),
        LockKind::Pnpm => std::str::from_utf8(&bytes)
            .map(parse_pnpm_lock)
            .unwrap_or(ParsedLock::Empty),
        LockKind::Bun => {
            let clean = strip_trailing_commas(&bytes);
            serde_json::from_slice::<BunLockDoc>(&clean)
                .map(|doc| ParsedLock::Bun(doc.0))
                .unwrap_or(ParsedLock::Empty)
        }
        LockKind::Npm => serde_json::from_slice::<NpmLockDoc>(&bytes)
            .map(|doc| ParsedLock::Npm {
                packages: doc.packages,
                dependencies: doc.dependencies,
            })
            .unwrap_or(ParsedLock::Empty),
    }
}

fn public_entries(exports: Option<&Value>) -> (Option<Vec<String>>, Option<Vec<String>>) {
    let Some(exports) = exports else {
        return (None, None);
    };
    if exports.is_null() {
        return (Some(Vec::new()), None);
    }
    let Some(map) = exports.as_object() else {
        return (Some(vec![".".to_owned()]), None);
    };
    let dot_entries: Vec<(&String, &Value)> =
        map.iter().filter(|(k, _)| k.starts_with('.')).collect();
    if dot_entries.is_empty() {
        return (
            Some(if map.is_empty() {
                Vec::new()
            } else {
                vec![".".to_owned()]
            }),
            None,
        );
    }
    let mut allowed = Vec::new();
    let mut excluded = Vec::new();
    for (k, v) in dot_entries {
        if v.is_null() {
            excluded.push(k.clone());
        } else {
            allowed.push(k.clone());
        }
    }
    (Some(allowed), Some(excluded))
}

struct DirEntryInfo {
    name: String,
    path: PathBuf,
    is_dir: bool,
    is_file: bool,
}

fn lock_priority(name: &str) -> Option<(usize, LockKind)> {
    match name {
        "bun.lock" => Some((0, LockKind::Bun)),
        "bun.lockb" => Some((1, LockKind::BunBinary)),
        "pnpm-lock.yaml" => Some((2, LockKind::Pnpm)),
        "yarn.lock" => Some((3, LockKind::Yarn)),
        "npm-shrinkwrap.json" => Some((4, LockKind::Npm)),
        "package-lock.json" => Some((5, LockKind::Npm)),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn visit(
    dir: &Path,
    dir_rel: &str,
    owner_rel: &str,
    is_root: bool,
    index_modules: bool,
    resolve_locks: bool,
    inherited_lock: Option<&LazyLock>,
    budget: usize,
) -> Result<VisitResult> {
    let mut entries = Vec::new();
    for raw in fs::read_dir(dir).with_context(|| format!("Read {}", dir.display()))? {
        let entry = raw?;
        let ty = entry.file_type()?;
        let is_dir = ty.is_dir();
        let is_file = ty.is_file();
        if !is_dir && !is_file {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        entries.push(DirEntryInfo {
            name,
            path: entry.path(),
            is_dir,
            is_file,
        });
    }
    entries.sort_by(|a, b| locale_cmp(&a.name, &b.name));

    let mut has_package = false;
    let mut has_index_html = false;
    let mut storybook = false;
    let mut config: Option<String> = None;
    let mut best_lock: Option<(usize, &str, LockKind)> = None;

    for e in &entries {
        if e.is_dir {
            if e.name == ".storybook" {
                storybook = true;
            }
        } else if e.is_file {
            if e.name == "package.json" {
                has_package = true;
            } else if e.name == "index.html" {
                has_index_html = true;
            }
            if config.is_none() && is_histoire_config(&e.name) {
                config = Some(e.name.clone());
            }
            if let Some((prio, kind)) = lock_priority(&e.name)
                && best_lock.is_none_or(|(best, _, _)| prio < best)
            {
                best_lock = Some((prio, e.name.as_str(), kind));
            }
        }
    }

    let local_lock = best_lock.map(|(_, name, kind)| LazyLock::new(dir, dir_rel, name, kind));
    let active_lock = local_lock.as_ref().or(inherited_lock);

    let has_config = config.is_some();
    let creates_owner = is_root || has_package || (!index_modules && (storybook || has_config));
    let mut owned_pkg = if creates_owner {
        let pkg: Value = if has_package {
            let manifest_path = dir.join("package.json");
            let data = fs::read(&manifest_path)
                .with_context(|| format!("Read {}", manifest_path.display()))?;
            serde_json::from_slice(&data)
                .with_context(|| format!("Parse {}", manifest_path.display()))?
        } else {
            Value::Object(serde_json::Map::new())
        };

        let mut runtime: BTreeMap<String, &Value> = BTreeMap::new();
        for group in ["dependencies", "optionalDependencies", "peerDependencies"] {
            if let Some(obj) = pkg.get(group).and_then(Value::as_object) {
                for (k, v) in obj {
                    runtime.insert(k.clone(), v);
                }
            }
        }
        let mut deps = runtime.clone();
        let mut development = Vec::new();
        if let Some(obj) = pkg.get("devDependencies").and_then(Value::as_object) {
            development.reserve(obj.len());
            for (k, v) in obj {
                development.push(k.clone());
                deps.insert(k.clone(), v);
            }
            development.sort();
        }
        let dependencies: Vec<String> = runtime.keys().cloned().collect();
        let mut scripts: Vec<String> = pkg
            .get("scripts")
            .and_then(Value::as_object)
            .map(|obj| obj.keys().cloned().collect())
            .unwrap_or_default();
        scripts.sort();

        let has_vue = is_truthy(deps.get("vue").copied());
        let has_react = is_truthy(deps.get("react").copied());
        let framework = if has_vue && !has_react {
            "vue"
        } else if has_react && !has_vue {
            "react"
        } else if is_truthy(deps.get("@storybook/vue3-vite").copied()) {
            "vue"
        } else if is_truthy(deps.get("@storybook/react-vite").copied()) {
            "react"
        } else if !has_package && has_index_html {
            "static"
        } else {
            "unknown"
        };

        let mut explorers = Vec::new();
        if storybook {
            explorers.push("storybook");
        }
        if config.is_some() {
            explorers.push("histoire");
        }

        let publishes_library = is_truthy(pkg.get("main"))
            || is_truthy(pkg.get("module"))
            || is_truthy(pkg.get("exports"));
        let scripts_obj = pkg.get("scripts").and_then(Value::as_object);
        let dev_val = scripts_obj.and_then(|s| s.get("dev"));
        let dev_is_explorer = dev_val
            .and_then(Value::as_str)
            .is_some_and(is_explorer_dev_script);
        let application = has_index_html
            || (!publishes_library
                && is_truthy(scripts_obj.and_then(|s| s.get("build")))
                && is_truthy(dev_val)
                && !dev_is_explorer);

        let pkg_path = if dir_rel.is_empty() {
            ".".to_owned()
        } else {
            dir_rel.to_owned()
        };
        let pkg_name = pkg
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| {
                dir.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_owned()
            });
        let ui_sdk = is_truthy(deps.get("@ui-sdk/core").copied())
            || is_truthy(deps.get("@ui-sdk/react").copied())
            || is_truthy(deps.get("@ui-sdk/vue").copied());
        let manifest = has_package.then(|| {
            if dir_rel.is_empty() {
                "package.json".to_owned()
            } else {
                format!("{dir_rel}/package.json")
            }
        });

        let mut versions = BTreeMap::new();
        for (k, v) in &deps {
            if is_tool(k)
                && let Some(s) = v.as_str()
            {
                versions.insert(k.clone(), s.to_owned());
            }
        }

        let mut locked_versions = BTreeMap::new();
        if resolve_locks
            && !versions.is_empty()
            && let Some(lock) = active_lock
        {
            for dep_name in versions.keys() {
                if let Some(ver) = lock.resolve(&pkg_path, &pkg_name, dep_name)
                    && is_semver(ver)
                {
                    locked_versions.insert(dep_name.clone(), ver.to_owned());
                }
            }
        }

        let (exports, excluded_exports) = public_entries(pkg.get("exports"));
        let workspace_val = pkg
            .get("workspaces")
            .and_then(|w| w.get("packages").filter(|p| !p.is_null()).or(Some(w)));
        let workspaces = workspace_val
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();

        Some(Package {
            path: pkg_path,
            name: pkg_name,
            framework,
            explorers,
            application,
            stories: Vec::new(),
            components: Vec::new(),
            ui_sdk,
            config,
            manifest,
            versions,
            lockfile: active_lock.map(|l| l.file.clone()),
            locked_versions,
            scripts,
            dependencies,
            development,
            exports,
            excluded_exports,
            workspaces,
            instructions: Vec::new(),
            tests: Vec::new(),
            modules: index_modules.then(Vec::new),
        })
    } else {
        None
    };

    let mut delta = OwnerDelta::default();
    if !creates_owner {
        if storybook {
            delta.explorers.push("storybook");
        }
        if has_config {
            delta.explorers.push("histoire");
        }
    }

    let child_owner_rel = if creates_owner { "" } else { owner_rel };

    // Collect indices of subdirectories to recurse into.
    let subdirs: Vec<usize> = entries
        .iter()
        .enumerate()
        .filter_map(|(idx, e)| {
            (e.is_dir && !e.name.starts_with('.') && !is_ignored_dir(&e.name)).then_some(idx)
        })
        .collect();

    let subdir_results: Vec<Result<VisitResult>> = if subdirs.len() >= 2 && budget > 1 {
        let workers = budget.min(subdirs.len());
        let chunk_size = subdirs.len().div_ceil(workers);
        let child_budget = (budget / workers).max(1);
        let chunks: Vec<&[usize]> = subdirs.chunks(chunk_size).collect();

        let visit_chunk = |chunk: &[usize]| -> Vec<Result<VisitResult>> {
            let mut out = Vec::with_capacity(chunk.len());
            for &idx in chunk {
                let e = &entries[idx];
                let next_dir_rel = if dir_rel.is_empty() {
                    e.name.clone()
                } else {
                    format!("{dir_rel}/{}", e.name)
                };
                let next_owner_rel = if child_owner_rel.is_empty() {
                    e.name.clone()
                } else {
                    format!("{child_owner_rel}/{}", e.name)
                };
                out.push(visit(
                    &e.path,
                    &next_dir_rel,
                    &next_owner_rel,
                    false,
                    index_modules,
                    resolve_locks,
                    active_lock,
                    child_budget,
                ));
            }
            out
        };

        std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(chunks.len() - 1);
            for &chunk in &chunks[1..] {
                let visit_chunk = &visit_chunk;
                handles.push(s.spawn(move || visit_chunk(chunk)));
            }
            let mut merged = visit_chunk(chunks[0]);
            for handle in handles {
                merged.extend(handle.join().expect("discover worker thread panicked"));
            }
            merged
        })
    } else {
        let mut out = Vec::with_capacity(subdirs.len());
        for &idx in &subdirs {
            let e = &entries[idx];
            let next_dir_rel = if dir_rel.is_empty() {
                e.name.clone()
            } else {
                format!("{dir_rel}/{}", e.name)
            };
            let next_owner_rel = if child_owner_rel.is_empty() {
                e.name.clone()
            } else {
                format!("{child_owner_rel}/{}", e.name)
            };
            out.push(visit(
                &e.path,
                &next_dir_rel,
                &next_owner_rel,
                false,
                index_modules,
                resolve_locks,
                active_lock,
                budget,
            ));
        }
        out
    };

    let mut subdir_iter = subdir_results.into_iter();
    let mut sub_packages = Vec::new();

    for e in &entries {
        if e.is_dir && !e.name.starts_with('.') && !is_ignored_dir(&e.name) {
            let res = subdir_iter.next().expect("matching subdir result")?;
            if let Some(pkg) = owned_pkg.as_mut() {
                res.delta.apply_to(pkg);
            } else {
                delta.extend(res.delta);
            }
            sub_packages.extend(res.packages);
        } else if e.is_dir && e.name == ".github" {
            let codeowners = e.path.join("CODEOWNERS");
            if codeowners.symlink_metadata().is_ok_and(|m| m.is_file()) {
                let rel = if child_owner_rel.is_empty() {
                    ".github/CODEOWNERS".to_owned()
                } else {
                    format!("{child_owner_rel}/.github/CODEOWNERS")
                };
                if let Some(pkg) = owned_pkg.as_mut() {
                    pkg.instructions.push(rel);
                } else {
                    delta.instructions.push(rel);
                }
            }
        } else if e.is_file {
            let rel = if child_owner_rel.is_empty() {
                e.name.clone()
            } else {
                format!("{child_owner_rel}/{}", e.name)
            };
            if let Some(pkg) = owned_pkg.as_mut() {
                if let Some(modules) = pkg.modules.as_mut()
                    && is_module_file(&e.name)
                {
                    modules.push(rel.clone());
                }
                if is_instruction(&e.name) {
                    pkg.instructions.push(rel.clone());
                }
                if is_test_file(&e.name) {
                    pkg.tests.push(rel.clone());
                }
                if is_story_file(&e.name) {
                    pkg.stories.push(rel);
                } else if is_component_file(&e.name) {
                    pkg.components.push(rel);
                }
            } else {
                if index_modules && is_module_file(&e.name) {
                    delta.modules.push(rel.clone());
                }
                if is_instruction(&e.name) {
                    delta.instructions.push(rel.clone());
                }
                if is_test_file(&e.name) {
                    delta.tests.push(rel.clone());
                }
                if is_story_file(&e.name) {
                    delta.stories.push(rel);
                } else if is_component_file(&e.name) {
                    delta.components.push(rel);
                }
            }
        }
    }

    if let Some(pkg) = owned_pkg {
        let mut packages = Vec::with_capacity(1 + sub_packages.len());
        packages.push(pkg);
        packages.extend(sub_packages);
        Ok(VisitResult {
            delta: OwnerDelta::default(),
            packages,
        })
    } else {
        Ok(VisitResult {
            delta,
            packages: sub_packages,
        })
    }
}

fn discover_packages(
    checkout: &Path,
    index_modules: bool,
    resolve_locks: bool,
) -> Result<Vec<Package>> {
    let root = checkout.canonicalize()?;
    let budget = std::thread::available_parallelism()
        .map_or(4, |n| n.get())
        .clamp(2, 8);
    let mut packages = visit(
        &root,
        "",
        "",
        true,
        index_modules,
        resolve_locks,
        None,
        budget,
    )?
    .packages;

    for pkg in &mut packages {
        if pkg.framework == "unknown" {
            let vue = pkg
                .components
                .iter()
                .chain(&pkg.stories)
                .any(|f| f.ends_with(".vue"));
            let react = pkg
                .components
                .iter()
                .chain(&pkg.stories)
                .any(|f| f.ends_with(".jsx") || f.ends_with(".tsx"));
            if vue != react {
                pkg.framework = if vue { "vue" } else { "react" };
            } else if !vue && pkg.application {
                pkg.framework = "static";
            }
        }
        if pkg.explorers.is_empty()
            && !pkg.components.is_empty()
            && matches!(pkg.framework, "vue" | "react")
        {
            pkg.explorers.push("temporary");
        }
        if pkg.application {
            pkg.explorers.push("app");
        }
    }

    Ok(packages)
}

/// Inspect a checkout without executing project code or following symlinks.
pub fn discover(checkout: &Path) -> Result<Value> {
    let packages = discover_packages(checkout, false, true)?;
    Ok(serde_json::to_value(Discovery {
        packages,
        starters: STARTERS,
    })?)
}

fn select_package<'a>(
    packages: &'a [Package],
    requested: Option<&str>,
    explorer: Option<&str>,
    component: Option<&str>,
) -> Option<&'a Package> {
    let requested = requested.filter(|s| !s.is_empty());
    let explorer = explorer.filter(|s| !s.is_empty());
    let component = component.filter(|s| !s.is_empty());

    let possible: Vec<&Package> = packages
        .iter()
        .filter(|p| {
            if let Some(req) = requested {
                p.path == req
            } else {
                explorer.is_none_or(|e| p.explorers.contains(&e))
                    && component.is_none_or(|c| {
                        p.components.iter().any(|x| x == c) || p.stories.iter().any(|x| x == c)
                    })
            }
        })
        .collect();
    let native: Vec<&Package> = possible
        .iter()
        .copied()
        .filter(|p| {
            p.explorers
                .iter()
                .any(|&e| e == "storybook" || e == "histoire")
        })
        .collect();
    let targets: Vec<&Package> = if requested.is_some() {
        possible
    } else if !native.is_empty() {
        native
    } else {
        possible
            .into_iter()
            .filter(|p| !p.explorers.is_empty())
            .collect()
    };
    if targets.len() != 1 {
        return None;
    }
    let pkg = targets[0];
    let catalogs = pkg
        .explorers
        .iter()
        .filter(|&&e| e == "storybook" || e == "histoire")
        .count();
    if let Some(exp) = explorer
        && !pkg.explorers.contains(&exp)
    {
        return None;
    }
    if explorer.is_none() && catalogs > 1 {
        let base = component
            .map(|c| {
                c.strip_suffix(".vue")
                    .or_else(|| c.strip_suffix(".jsx"))
                    .or_else(|| c.strip_suffix(".tsx"))
                    .unwrap_or(c)
            })
            .filter(|b| !b.is_empty());
        let mut some_storybook = false;
        let mut some_histoire = false;
        if let Some(base) = base {
            for s in &pkg.stories {
                if s.starts_with(base) && s.as_bytes().get(base.len()) == Some(&b'.') {
                    if s.contains(".stories.") {
                        some_storybook = true;
                    }
                    if s.contains(".story.") {
                        some_histoire = true;
                    }
                }
            }
        }
        if some_storybook == some_histoire {
            return None;
        }
    }
    Some(pkg)
}

/// Select the unambiguous package path matching optional explorer/component constraints.
pub fn select_package_path(
    checkout: &Path,
    explorer: Option<&str>,
    component: Option<&str>,
) -> Option<String> {
    let packages = discover_packages(checkout, false, false).ok()?;
    select_package(&packages, None, explorer, component).map(|pkg| pkg.path.clone())
}
