//! The HTTP side of the service: the API endpoint, Studio's files and the
//! previews, each on its own origin.
use crate::{api, logs, model::id, service::Service, store::Store};
use anyhow::{Context, Result};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, FromRequest, Path as Route, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
    serve::ListenerExt,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, LazyLock, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tower::ServiceExt;
use tower_http::services::ServeDir;

const PREVIEW_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;
const PREVIEW_CACHE_MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
const PREVIEW_CACHE_MAX_ENTRIES: usize = 4096;
const BRIDGE_TAG: &str = r#"<script src="/__design-bridge.js" defer></script>"#;

static PROTOCOL_HEADER: LazyLock<HeaderValue> =
    LazyLock::new(|| HeaderValue::from_str(&crate::runtime::SERVICE_PROTOCOL.to_string()).unwrap());
static RELEASE_HEADER_NAME: header::HeaderName =
    header::HeaderName::from_static("x-design-release");
static PROTOCOL_HEADER_NAME: header::HeaderName =
    header::HeaderName::from_static("x-design-protocol");
static RELEASE_HEADER: HeaderValue = HeaderValue::from_static(env!("CARGO_PKG_VERSION"));
static JSON_CONTENT_TYPE: HeaderValue = HeaderValue::from_static("application/json");
static IMMUTABLE_CACHE_CONTROL: HeaderValue =
    HeaderValue::from_static("public, max-age=3600, immutable");
static BRIDGE_JS_BYTES: &[u8] = include_bytes!("../adapters/explorers/bridge.js");
static BRIDGE_CONTENT_TYPE: HeaderValue = HeaderValue::from_static("application/javascript");
static BRIDGE_CONTENT_LENGTH: LazyLock<HeaderValue> =
    LazyLock::new(|| HeaderValue::from(BRIDGE_JS_BYTES.len()));

#[derive(Clone)]
struct ServerState {
    service: Arc<Service>,
    origin: String,
    preview_suffix: String,
    cache: Arc<PreviewCache>,
}

impl ServerState {
    fn new(service: Arc<Service>) -> Self {
        let origin = format!("http://{}", service.host);
        let preview_suffix = service.host.replace("127.0.0.1", "localhost");
        Self {
            service,
            origin,
            preview_suffix,
            cache: Arc::new(PreviewCache::default()),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
struct FileId {
    dev: u64,
    ino: u64,
    len: u64,
    mtime_sec: i64,
    mtime_nsec: i64,
    is_html: bool,
}

struct BlobEntry {
    bytes: Bytes,
    last_used: AtomicU64,
}

struct PathEntry {
    file_id: FileId,
    content_type: &'static str,
    content_length: HeaderValue,
    immutable: bool,
    last_used: AtomicU64,
}

#[derive(Clone)]
struct CachedPreview {
    bytes: Bytes,
    content_type: &'static str,
    content_length: HeaderValue,
    immutable: bool,
}

#[derive(Default)]
struct PreviewCacheInner {
    entries: HashMap<String, HashMap<String, PathEntry>>,
    blobs: HashMap<FileId, BlobEntry>,
    total_bytes: usize,
    entry_count: usize,
}

impl PreviewCacheInner {
    fn evict_lru_blob(&mut self) -> bool {
        let Some(&evict_id) = self
            .blobs
            .iter()
            .min_by_key(|(_, blob)| blob.last_used.load(Ordering::Relaxed))
            .map(|(id, _)| id)
        else {
            return false;
        };
        if let Some(blob) = self.blobs.remove(&evict_id) {
            self.total_bytes -= blob.bytes.len();
        }
        self.entries.retain(|_, paths| {
            let before = paths.len();
            paths.retain(|_, entry| entry.file_id != evict_id);
            self.entry_count -= before - paths.len();
            !paths.is_empty()
        });
        true
    }

    fn evict_lru_path_entry(&mut self) -> bool {
        let victim = self
            .entries
            .iter()
            .flat_map(|(attempt, paths)| {
                paths.iter().map(move |(path, entry)| {
                    (entry.last_used.load(Ordering::Relaxed), attempt, path)
                })
            })
            .min_by_key(|(last_used, _, _)| *last_used)
            .map(|(_, attempt, path)| (attempt.clone(), path.clone()));
        let Some((attempt, path)) = victim else {
            return false;
        };
        if let Some(paths) = self.entries.get_mut(&attempt) {
            if paths.remove(&path).is_some() {
                self.entry_count -= 1;
            }
            if paths.is_empty() {
                self.entries.remove(&attempt);
            }
        }
        true
    }

    fn insert_path_entry(
        &mut self,
        attempt: &str,
        req_path: &str,
        entry: PathEntry,
        max_entries: usize,
    ) {
        let already_exists = self
            .entries
            .get(attempt)
            .is_some_and(|paths| paths.contains_key(req_path));
        if !already_exists {
            while self.entry_count >= max_entries {
                if !self.evict_lru_path_entry() {
                    break;
                }
            }
        }
        if let Some(paths) = self.entries.get_mut(attempt) {
            if paths.insert(req_path.to_owned(), entry).is_none() {
                self.entry_count += 1;
            }
        } else {
            let mut paths = HashMap::new();
            paths.insert(req_path.to_owned(), entry);
            self.entries.insert(attempt.to_owned(), paths);
            self.entry_count += 1;
        }
    }
}

struct PreviewCache {
    max_bytes: usize,
    max_file_bytes: usize,
    max_entries: usize,
    tick: AtomicU64,
    inner: RwLock<PreviewCacheInner>,
}

impl Default for PreviewCache {
    fn default() -> Self {
        Self::with_limits(
            PREVIEW_CACHE_MAX_BYTES,
            PREVIEW_CACHE_MAX_FILE_BYTES,
            PREVIEW_CACHE_MAX_ENTRIES,
        )
    }
}

impl PreviewCache {
    fn with_limits(max_bytes: usize, max_file_bytes: usize, max_entries: usize) -> Self {
        Self {
            max_bytes,
            max_file_bytes,
            max_entries,
            tick: AtomicU64::new(0),
            inner: RwLock::new(PreviewCacheInner::default()),
        }
    }

    #[inline]
    fn next_tick(&self) -> u64 {
        self.tick.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn get_cached(&self, attempt: &str, req_path: &str) -> Option<CachedPreview> {
        let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let entry = inner.entries.get(attempt)?.get(req_path)?;
        let blob = inner.blobs.get(&entry.file_id)?;
        let tick = self.next_tick();
        entry.last_used.store(tick, Ordering::Relaxed);
        blob.last_used.store(tick, Ordering::Relaxed);
        Some(CachedPreview {
            bytes: blob.bytes.clone(),
            content_type: entry.content_type,
            content_length: entry.content_length.clone(),
            immutable: entry.immutable,
        })
    }

    fn link_existing_blob(
        &self,
        attempt: &str,
        req_path: &str,
        file_id: FileId,
        content_type: &'static str,
        immutable: bool,
    ) -> Option<CachedPreview> {
        // Fast check under shared read lock so brand-new blobs skip taking a write lock here.
        if !self
            .inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .blobs
            .contains_key(&file_id)
        {
            return None;
        }
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let tick = self.next_tick();
        let bytes = {
            let blob = inner.blobs.get(&file_id)?;
            blob.last_used.store(tick, Ordering::Relaxed);
            blob.bytes.clone()
        };
        let content_length = HeaderValue::from(bytes.len());
        inner.insert_path_entry(
            attempt,
            req_path,
            PathEntry {
                file_id,
                content_type,
                content_length: content_length.clone(),
                immutable,
                last_used: AtomicU64::new(tick),
            },
            self.max_entries,
        );
        Some(CachedPreview {
            bytes,
            content_type,
            content_length,
            immutable,
        })
    }

    fn insert(
        &self,
        attempt: &str,
        req_path: &str,
        file_id: FileId,
        bytes: Bytes,
        content_type: &'static str,
        immutable: bool,
    ) -> CachedPreview {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let tick = self.next_tick();

        let bytes = if let Some(existing) = inner.blobs.get(&file_id) {
            existing.last_used.store(tick, Ordering::Relaxed);
            existing.bytes.clone()
        } else {
            let new_len = bytes.len();
            while inner.total_bytes + new_len > self.max_bytes
                || inner.blobs.len() >= self.max_entries
            {
                if !inner.evict_lru_blob() {
                    break;
                }
            }
            inner.total_bytes += new_len;
            inner.blobs.insert(
                file_id,
                BlobEntry {
                    bytes: bytes.clone(),
                    last_used: AtomicU64::new(tick),
                },
            );
            bytes
        };

        let content_length = HeaderValue::from(bytes.len());
        inner.insert_path_entry(
            attempt,
            req_path,
            PathEntry {
                file_id,
                content_type,
                content_length: content_length.clone(),
                immutable,
                last_used: AtomicU64::new(tick),
            },
            self.max_entries,
        );

        CachedPreview {
            bytes,
            content_type,
            content_length,
            immutable,
        }
    }

    fn load_and_cache(&self, attempt: &str, base: &Path, req_path: &str) -> Option<CachedPreview> {
        if self.max_bytes == 0 || self.max_entries == 0 {
            return None;
        }
        let rel_path = relative_file_path(req_path)?;
        let content_type = mime_for_path(&rel_path)?;
        let is_html = content_type == "text/html";
        let immutable = req_path.starts_with("/assets/") || req_path.starts_with("/__vendor/");

        let candidate = base.join(&rel_path);
        // Fast path: when neither the file nor any intermediate component under
        // `base` is a symlink, `candidate` is guaranteed inside `base` without
        // walking the full ancestor path via two `fs::canonicalize` calls.
        let (file_path, meta) = match fs::symlink_metadata(&candidate) {
            Ok(sym_meta) if sym_meta.is_file() && parents_are_real_dirs(base, &rel_path) => {
                (candidate, sym_meta)
            }
            Ok(sym_meta) if sym_meta.is_symlink() || sym_meta.is_file() => {
                let canonical_base = fs::canonicalize(base).ok()?;
                let canonical_file = fs::canonicalize(&candidate).ok()?;
                if !canonical_file.starts_with(&canonical_base) {
                    return None;
                }
                let meta = fs::metadata(&canonical_file).ok()?;
                if !meta.is_file() {
                    return None;
                }
                (canonical_file, meta)
            }
            _ => return None,
        };

        let file_len = usize::try_from(meta.len()).ok()?;
        let limit = self.max_file_bytes.min(self.max_bytes);
        let projected_len = if is_html {
            file_len.saturating_add(BRIDGE_TAG.len())
        } else {
            file_len
        };
        if projected_len > limit {
            return None;
        }

        let file_id = FileId {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mtime_sec: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            is_html,
        };

        if let Some(cached) =
            self.link_existing_blob(attempt, req_path, file_id, content_type, immutable)
        {
            return Some(cached);
        }

        let raw = fs::read(&file_path).ok()?;
        if raw.len() as u64 != meta.len() {
            return None;
        }
        let bytes = if is_html {
            inject_bridge(raw)
        } else {
            Bytes::from(raw)
        };
        if bytes.len() > limit {
            return None;
        }

        Some(self.insert(attempt, req_path, file_id, bytes, content_type, immutable))
    }
}

fn parents_are_real_dirs(base: &Path, rel_path: &Path) -> bool {
    let mut cur = base.to_path_buf();
    let mut comps = rel_path.components().peekable();
    while let Some(comp) = comps.next() {
        if comps.peek().is_none() {
            break;
        }
        cur.push(comp.as_os_str());
        let Ok(meta) = fs::symlink_metadata(&cur) else {
            return false;
        };
        if !meta.is_dir() {
            return false;
        }
    }
    true
}

fn is_safe_cache_path(req_path: &str) -> bool {
    if !req_path.starts_with('/')
        || req_path.contains("..")
        || req_path.contains('\\')
        || req_path.contains('%')
        || req_path.contains("//")
        || req_path.chars().any(char::is_control)
    {
        return false;
    }
    let trimmed = req_path.trim_start_matches('/').trim_end_matches('/');
    if trimmed.is_empty() {
        return true;
    }
    trimmed
        .split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn relative_file_path(req_path: &str) -> Option<PathBuf> {
    if !is_safe_cache_path(req_path) {
        return None;
    }
    let rel = &req_path[1..];
    let mut path = PathBuf::new();
    if rel.is_empty() {
        path.push("index.html");
    } else if let Some(prefix) = rel.strip_suffix('/') {
        for seg in prefix.split('/') {
            path.push(seg);
        }
        path.push("index.html");
    } else {
        for seg in rel.split('/') {
            path.push(seg);
        }
    }
    if !path.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    Some(path)
}

fn mime_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?;
    match ext.to_ascii_lowercase().as_str() {
        "html" | "htm" => Some("text/html"),
        "js" | "cjs" => Some("text/javascript"),
        "mjs" => Some("application/javascript"),
        "css" => Some("text/css"),
        "json" => Some("application/json"),
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "avif" => Some("image/avif"),
        "ico" => Some("image/x-icon"),
        "woff" => Some("application/font-woff"),
        "woff2" => Some("font/woff2"),
        "ttf" => Some("font/ttf"),
        "otf" => Some("application/font-sfnt"),
        "wasm" => Some("application/wasm"),
        "txt" => Some("text/plain"),
        "xml" => Some("text/xml"),
        "map" => Some("text/plain"),
        _ => None,
    }
}

fn inject_bridge(raw: Vec<u8>) -> Bytes {
    let mut html = match String::from_utf8(raw) {
        Ok(s) => s,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    };
    let index = html.rfind("</body>").unwrap_or(html.len());
    html.insert_str(index, BRIDGE_TAG);
    Bytes::from(html)
}

fn is_cacheable_request(request: &Request<Body>) -> bool {
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return false;
    }
    let headers = request.headers();
    if headers.contains_key(header::RANGE)
        || headers.contains_key(header::IF_NONE_MATCH)
        || headers.contains_key(header::IF_MODIFIED_SINCE)
        || headers.contains_key(header::IF_MATCH)
        || headers.contains_key(header::IF_UNMODIFIED_SINCE)
        || headers.contains_key(header::IF_RANGE)
    {
        return false;
    }
    is_safe_cache_path(request.uri().path())
}

fn build_cached_response(entry: CachedPreview, is_head: bool) -> Response {
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static(entry.content_type),
        )
        .header(header::CONTENT_LENGTH, entry.content_length);
    if entry.immutable {
        builder = builder.header(header::CACHE_CONTROL, IMMUTABLE_CACHE_CONTROL.clone());
    }
    let body = if is_head {
        Body::empty()
    } else {
        Body::from(entry.bytes)
    };
    builder.body(body).unwrap()
}

fn control(state: &ServerState, headers: &HeaderMap) -> bool {
    headers
        .get(header::HOST)
        .is_some_and(|h| h == state.service.host.as_str())
        && headers
            .get(header::ORIGIN)
            .is_none_or(|h| h == state.origin.as_str())
}

struct SharedBytes(Arc<Vec<u8>>);

impl AsRef<[u8]> for SharedBytes {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

#[allow(clippy::too_many_arguments)]
fn execute_api_call(
    s: &Arc<Service>,
    op: &str,
    name: &'static str,
    input: &Value,
    token: &str,
    compact: bool,
    queued: Instant,
    start: Instant,
) -> Response {
    let mut trace = json!({
        "queueMs": logs::millis(queued),
        "role": if token == s.secret { "private" } else { "workspace" }
    });
    let run = Instant::now();
    let mut reply = api::call_reply(s, op, input, token, compact, &mut trace);
    if !compact && let Ok(api::Reply::Value(data)) = &mut reply {
        crate::catalog::expand(data);
    }
    trace["handlerMs"] = json!(logs::millis(run));
    let encode = Instant::now();
    let (response, log_reply) = match reply {
        Ok(api::Reply::Raw(bytes)) => {
            let len = bytes.len();
            let res = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, JSON_CONTENT_TYPE.clone())
                .header(header::CONTENT_LENGTH, HeaderValue::from(len))
                .header(RELEASE_HEADER_NAME.clone(), RELEASE_HEADER.clone())
                .header(PROTOCOL_HEADER_NAME.clone(), PROTOCOL_HEADER.clone())
                .body(Body::from(Bytes::from_owner(SharedBytes(bytes))))
                .unwrap();
            (res, Ok(Value::Null))
        }
        Ok(api::Reply::Value(data)) => {
            let mut res = Json(&data).into_response();
            let hdrs = res.headers_mut();
            hdrs.insert(RELEASE_HEADER_NAME.clone(), RELEASE_HEADER.clone());
            hdrs.insert(PROTOCOL_HEADER_NAME.clone(), PROTOCOL_HEADER.clone());
            (res, Ok(data))
        }
        Err(err) => {
            let mut res = (
                StatusCode::CONFLICT,
                Json(json!({"error": format!("{err:#}")})),
            )
                .into_response();
            let hdrs = res.headers_mut();
            hdrs.insert(RELEASE_HEADER_NAME.clone(), RELEASE_HEADER.clone());
            hdrs.insert(PROTOCOL_HEADER_NAME.clone(), PROTOCOL_HEADER.clone());
            (res, Err(err))
        }
    };
    trace["encodeMs"] = json!(logs::millis(encode));
    logs::api(name, input, &log_reply, trace, start);
    response
}

async fn call(
    State(state): State<ServerState>,
    Route(op): Route<String>,
    request: Request,
) -> Response {
    let start = Instant::now();
    let name = api::name(&op);
    let headers = request.headers();
    let request_id = headers
        .get("x-design-request-id")
        .and_then(|v| v.to_str().ok())
        .filter(|s| logs::valid_id(s))
        .map(str::to_owned)
        .unwrap_or_else(id);
    let rejected = |status: StatusCode| {
        logs::record(
            "api.request",
            json!({"source":"core","status":status.as_u16(),
            "requestId":request_id, "op":name, "durationMs":logs::millis(start),
            "outcome":if status==StatusCode::FORBIDDEN {"denied"} else {"error"}}),
        );
    };
    if !control(&state, headers) {
        rejected(StatusCode::FORBIDDEN);
        return StatusCode::FORBIDDEN.into_response();
    }
    let s = state.service;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or_default()
        .to_owned();
    // Clients from before this option need all stories in every revision.
    let compact = headers
        .get("x-design-catalogs")
        .is_some_and(|v| v == "compact");
    let input = match Json::<Value>::from_request(request, &s).await {
        Ok(Json(value)) => value,
        Err(err) => {
            rejected(err.status());
            return err.into_response();
        }
    };
    let queued = Instant::now();
    if matches!(
        op.as_str(),
        "service.status"
            | "task.get"
            | "studio.activity"
            | "host.status"
            | "host.next"
            | "host.received"
            | "task.candidates"
            | "policy.get"
            | "reference.list"
            | "feature.inspect"
    ) {
        return logs::scoped(Some(request_id), || {
            execute_api_call(&s, &op, name, &input, &token, compact, queued, start)
        });
    }
    let trace_id = request_id.clone();
    let result = tokio::task::spawn_blocking(move || {
        logs::scoped(Some(trace_id), || {
            execute_api_call(&s, &op, name, &input, &token, compact, queued, start)
        })
    })
    .await;
    result.unwrap_or_else(|_| {
        rejected(StatusCode::INTERNAL_SERVER_ERROR);
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

async fn serve_preview_fallback(base: PathBuf, request: Request<Body>) -> Response {
    let path = request.uri().path().to_owned();
    let is_head = *request.method() == Method::HEAD;
    let mut res = ServeDir::new(base)
        .oneshot(request)
        .await
        .unwrap()
        .into_response();
    if res.status() == StatusCode::OK
        && (path.starts_with("/assets/") || path.starts_with("/__vendor/"))
    {
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=3600, immutable"),
        );
    }
    if !is_head
        && res.status() == StatusCode::OK
        && res
            .headers()
            .get(header::CONTENT_TYPE)
            .is_some_and(|v| v.as_bytes().starts_with(b"text/html"))
    {
        let (mut parts, body) = res.into_parts();
        let Ok(bytes) = axum::body::to_bytes(body, 32 * 1024 * 1024).await else {
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        };
        let html = inject_bridge(bytes.to_vec());
        parts
            .headers
            .insert(header::CONTENT_LENGTH, HeaderValue::from(html.len()));
        res = Response::from_parts(parts, Body::from(html));
    }
    res
}

async fn files(State(state): State<ServerState>, request: Request<Body>) -> Response {
    let s = &state.service;
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if host != s.host {
        let Some((key, suffix)) = host.split_once('.') else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if key.len() != 32
            || !key.bytes().all(|c| c.is_ascii_hexdigit())
            || suffix != state.preview_suffix
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        let req_path = request.uri().path();
        if req_path == "/__design-bridge.js" {
            let is_head = *request.method() == Method::HEAD;
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, BRIDGE_CONTENT_TYPE.clone())
                .header(header::CONTENT_LENGTH, BRIDGE_CONTENT_LENGTH.clone())
                .header(header::CACHE_CONTROL, IMMUTABLE_CACHE_CONTROL.clone())
                .body(if is_head {
                    Body::empty()
                } else {
                    Body::from(Bytes::from_static(BRIDGE_JS_BYTES))
                })
                .unwrap();
        }
        let is_head = *request.method() == Method::HEAD;
        if is_cacheable_request(&request) {
            if let Some(entry) = state.cache.get_cached(key, req_path) {
                return build_cached_response(entry, is_head);
            }
            let base = s.store.home.join("jobs").join(key).join("site");
            let attempt = key.to_owned();
            let path = req_path.to_owned();
            let cache = state.cache.clone();
            let load_base = base.clone();
            if let Ok(Some(entry)) = tokio::task::spawn_blocking(move || {
                cache.load_and_cache(&attempt, &load_base, &path)
            })
            .await
            {
                return build_cached_response(entry, is_head);
            }
            return serve_preview_fallback(base, request).await;
        }
        let base = s.store.home.join("jobs").join(key).join("site");
        return serve_preview_fallback(base, request).await;
    }

    let path = request.uri().path().to_owned();
    if path.starts_with("/downloads/") {
        let segments: Vec<_> = path.split('/').collect();
        if segments.len() != 4
            || segments[2].len() != 32
            || !segments[2].bytes().all(|c| c.is_ascii_hexdigit())
            || segments[3].contains("..")
            || !segments[3]
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        {
            return StatusCode::NOT_FOUND.into_response();
        }
        let mut res = tower_http::services::ServeFile::new(s.store.home.join(&path[1..]))
            .oneshot(request)
            .await
            .unwrap()
            .into_response();
        res.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{}\"", segments[3])
                .parse()
                .unwrap(),
        );
        return res;
    }
    let parent = if request.uri().path() == "/" {
        request
            .uri()
            .query()
            .and_then(|query| s.embed_origin(query))
    } else {
        None
    };
    let mut res = ServeDir::new(crate::runtime::root().join("web/dist"))
        .oneshot(request)
        .await
        .unwrap()
        .into_response();
    res.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        format!(
            "default-src 'self'; frame-src http://*.localhost:*; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors {}",
            parent.as_deref().unwrap_or("'none'")
        )
        .parse()
        .unwrap(),
    );
    res.headers_mut()
        .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    res
}

pub async fn serve(home: &Path, port: u16) -> Result<()> {
    let started = Instant::now();
    let lock = fs::File::create(home.join("service.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock).context("A service is already running")?;
    crate::network::check_start(home)?;
    // A foreground launcher might have crossed a version switch before
    // taking the service lock. Re-resolve the runtime under that lock.
    crate::network::dispatch(home, &["serve".into(), port.to_string()])?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let port = listener.local_addr()?.port();
    let listener = listener.tap_io(|stream| {
        let _ = stream.set_nodelay(true);
    });
    let store = Arc::new(Store::open(home.to_owned(), port)?);
    let service = Arc::new(Service::new(store, port));
    let state = ServerState::new(service.clone());
    let app = Router::new()
        .route("/api/{op}", post(call))
        .layer(DefaultBodyLimit::max(12 * 1024 * 1024))
        .fallback(files)
        .with_state(state);
    let info = home.join("service.json");
    let tmp = home.join("service.tmp");
    fs::write(
        &tmp,
        serde_json::to_vec(&json!({
            "port": port,
            "token": service.secret,
            "releaseVersion": env!("CARGO_PKG_VERSION"),
            "protocol": crate::runtime::SERVICE_PROTOCOL
        }))?,
    )?;
    fs::rename(tmp, &info)?;
    logs::record(
        "service.started",
        json!({"source":"core","version":env!("CARGO_PKG_VERSION"),"durationMs":logs::millis(started),"outcome":"ok"}),
    );
    println!("Workspace running at http://{}", service.host);
    for tid in service.store.origin_tasks()? {
        crate::dispatch::wake(&service, &tid);
    }
    let cloned = service.clone();
    let timings = tokio::spawn(async {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            logs::flush_timings();
        }
    });
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
            tokio::select! { _=tokio::signal::ctrl_c()=>(), _=term.recv()=>() };
            cloned.origins.shutdown();
            cloned.hosts.shutdown(&cloned.store);
            cloned.jobs.shutdown();
        })
        .await?;
    // Keep the service lock until every retired editor has either been
    // reclaimed or returned to its original path with late writes intact.
    let _finished = service.editor_cleanup.write().await;
    timings.abort();
    logs::flush_timings();
    logs::record(
        "service.stopped",
        json!({"source":"core","uptimeMs":logs::millis(started),"outcome":"ok"}),
    );
    let _ = fs::remove_file(info);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn cache_stats(cache: &PreviewCache) -> (usize, usize, usize) {
        let inner = cache.inner.read().unwrap();
        (inner.total_bytes, inner.blobs.len(), inner.entry_count)
    }

    #[tokio::test]
    async fn preview_cache_hits_bridge_injection_and_hardlink_dedup() {
        let dir = tempfile::tempdir().unwrap();
        let site_a = dir.path().join("attempt_a/site");
        let site_b = dir.path().join("attempt_b/site");
        fs::create_dir_all(site_a.join("assets")).unwrap();
        fs::create_dir_all(site_a.join("__vendor")).unwrap();
        fs::create_dir_all(site_b.join("__vendor")).unwrap();

        fs::write(
            site_a.join("index.html"),
            "<!doctype html><html><body><main>hi</main></body></html>",
        )
        .unwrap();
        fs::write(site_a.join("assets/app.js"), "console.log('ok');").unwrap();
        let vendor_src = site_a.join("__vendor/v4.js");
        let vendor_body = "export const v = 42;\n".repeat(64);
        fs::write(&vendor_src, &vendor_body).unwrap();
        fs::hard_link(&vendor_src, site_b.join("__vendor/v4.js")).unwrap();

        let cache = PreviewCache::default();

        // Trailing slash maps to index.html and injects bridge script once.
        let html_loaded = cache.load_and_cache("attempt_a", &site_a, "/").unwrap();
        assert_eq!(html_loaded.content_type, "text/html");
        assert!(!html_loaded.immutable);
        let html_text = std::str::from_utf8(&html_loaded.bytes).unwrap();
        assert_eq!(
            html_text,
            "<!doctype html><html><body><main>hi</main><script src=\"/__design-bridge.js\" defer></script></body></html>"
        );
        assert_eq!(
            html_loaded.content_length.to_str().unwrap(),
            html_loaded.bytes.len().to_string()
        );

        // Removing the file on disk proves subsequent get_cached is served purely from RAM.
        fs::remove_file(site_a.join("index.html")).unwrap();
        let html_hit = cache.get_cached("attempt_a", "/").unwrap();
        assert_eq!(html_hit.bytes, html_loaded.bytes);
        assert_eq!(html_hit.bytes.as_ptr(), html_loaded.bytes.as_ptr());

        // Immutable /assets/ path sets Cache-Control and HEAD returns headers with empty body.
        let js_loaded = cache
            .load_and_cache("attempt_a", &site_a, "/assets/app.js")
            .unwrap();
        assert_eq!(js_loaded.content_type, "text/javascript");
        assert!(js_loaded.immutable);
        let head_res = build_cached_response(js_loaded.clone(), true);
        assert_eq!(head_res.status(), StatusCode::OK);
        assert_eq!(
            head_res.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/javascript"
        );
        assert_eq!(
            head_res.headers().get(header::CONTENT_LENGTH).unwrap(),
            &HeaderValue::from(js_loaded.bytes.len())
        );
        assert_eq!(
            head_res.headers().get(header::CACHE_CONTROL).unwrap(),
            "public, max-age=3600, immutable"
        );
        let head_body = axum::body::to_bytes(head_res.into_body(), 1024)
            .await
            .unwrap();
        assert!(head_body.is_empty());

        // Hardlinked /__vendor/ file across attempts shares the exact same buffer and byte budget.
        let vendor_a = cache
            .load_and_cache("attempt_a", &site_a, "/__vendor/v4.js")
            .unwrap();
        let (bytes_before, blobs_before, entries_before) = cache_stats(&cache);
        let vendor_b = cache
            .load_and_cache("attempt_b", &site_b, "/__vendor/v4.js")
            .unwrap();
        let (bytes_after, blobs_after, entries_after) = cache_stats(&cache);

        assert_eq!(vendor_a.bytes, vendor_b.bytes);
        assert_eq!(vendor_a.bytes.as_ptr(), vendor_b.bytes.as_ptr());
        assert_eq!(bytes_before, bytes_after);
        assert_eq!(blobs_before, blobs_after);
        assert_eq!(entries_after, entries_before + 1);
        assert!(vendor_b.immutable);

        // Request eligibility checks: allow GET/HEAD; reject POST, Range, and conditional headers.
        let get_req = Request::builder()
            .method(Method::GET)
            .uri("/iframe.html?id=btn")
            .body(Body::empty())
            .unwrap();
        assert!(is_cacheable_request(&get_req));
        let head_req = Request::builder()
            .method(Method::HEAD)
            .uri("/__vendor/v4.js")
            .body(Body::empty())
            .unwrap();
        assert!(is_cacheable_request(&head_req));
        let post_req = Request::builder()
            .method(Method::POST)
            .uri("/iframe.html")
            .body(Body::empty())
            .unwrap();
        assert!(!is_cacheable_request(&post_req));
        for hdr in [
            header::RANGE,
            header::IF_NONE_MATCH,
            header::IF_MODIFIED_SINCE,
        ] {
            let req = Request::builder()
                .method(Method::GET)
                .uri("/assets/app.js")
                .header(hdr, "val")
                .body(Body::empty())
                .unwrap();
            assert!(!is_cacheable_request(&req));
        }
    }

    #[test]
    fn preview_cache_rejects_traversal_symlinks_dirs_and_unknown_mime() {
        let dir = tempfile::tempdir().unwrap();
        let site = dir.path().join("site");
        fs::create_dir_all(site.join("subdir")).unwrap();

        let secret = dir.path().join("secret.txt");
        fs::write(&secret, "top-secret").unwrap();
        fs::write(site.join("ok.txt"), "hello").unwrap();
        fs::write(site.join("subdir/index.html"), "<p>nested</p>").unwrap();
        fs::write(site.join("blob.unknownext"), "raw").unwrap();
        symlink(&secret, site.join("escape.txt")).unwrap();
        symlink(site.join("ok.txt"), site.join("inside.txt")).unwrap();

        let cache = PreviewCache::default();

        for bad_path in [
            "/../secret.txt",
            "/..\\secret.txt",
            "/%2e%2e/secret.txt",
            "/ok.txt\0",
            "/ok\n.txt",
            "/escape.txt",
            "/subdir",
            "/blob.unknownext",
            "/missing.js",
            "//ok.txt",
            "/./ok.txt",
        ] {
            assert!(
                cache.load_and_cache("attempt_a", &site, bad_path).is_none(),
                "expected cache rejection for {bad_path:?}"
            );
        }
        assert_eq!(cache_stats(&cache), (0, 0, 0));

        // Symlink remaining inside base and directory with trailing slash are accepted.
        let inside = cache
            .load_and_cache("attempt_a", &site, "/inside.txt")
            .unwrap();
        assert_eq!(inside.bytes.as_ref(), b"hello");
        assert_eq!(inside.content_type, "text/plain");

        let nested = cache
            .load_and_cache("attempt_a", &site, "/subdir/")
            .unwrap();
        assert_eq!(nested.content_type, "text/html");
        assert_eq!(
            std::str::from_utf8(&nested.bytes).unwrap(),
            "<p>nested</p><script src=\"/__design-bridge.js\" defer></script>"
        );
    }

    #[test]
    fn preview_cache_lru_eviction_and_size_limits() {
        let dir = tempfile::tempdir().unwrap();
        let site = dir.path().join("site");
        fs::create_dir_all(&site).unwrap();

        fs::write(site.join("a.js"), "a".repeat(45)).unwrap();
        fs::write(site.join("b.js"), "b".repeat(45)).unwrap();
        fs::write(site.join("c.js"), "c".repeat(45)).unwrap();
        fs::write(site.join("big.js"), "x".repeat(61)).unwrap();

        let cache = PreviewCache::with_limits(100, 60, 16);

        // Single file above max_file_bytes is never cached.
        assert!(
            cache
                .load_and_cache("attempt_a", &site, "/big.js")
                .is_none()
        );
        assert_eq!(cache_stats(&cache), (0, 0, 0));

        // Load a.js and b.js (90 / 100 bytes).
        assert!(cache.load_and_cache("attempt_a", &site, "/a.js").is_some());
        assert!(cache.load_and_cache("attempt_a", &site, "/b.js").is_some());
        assert_eq!(cache_stats(&cache), (90, 2, 2));

        // Touch a.js so b.js becomes the LRU blob.
        assert!(cache.get_cached("attempt_a", "/a.js").is_some());

        // Loading c.js (45 bytes) must evict b.js, keeping a.js and c.js within 100-byte budget.
        assert!(cache.load_and_cache("attempt_a", &site, "/c.js").is_some());
        let (total_bytes, blob_count, entry_count) = cache_stats(&cache);
        assert_eq!(total_bytes, 90);
        assert_eq!(blob_count, 2);
        assert_eq!(entry_count, 2);
        assert!(cache.get_cached("attempt_a", "/a.js").is_some());
        assert!(cache.get_cached("attempt_a", "/c.js").is_some());
        assert!(cache.get_cached("attempt_a", "/b.js").is_none());
    }
}
