//! The HTTP side of the service: the API endpoint, Studio's files and the
//! previews, each on its own origin.
use crate::{api, logs, model::id, service::Service, store::Store};
use anyhow::{Context, Result};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, FromRequest, Path as Route, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use tower::ServiceExt;
use tower_http::services::ServeDir;

static PROTOCOL_HEADER: LazyLock<header::HeaderValue> = LazyLock::new(|| {
    header::HeaderValue::from_str(&crate::runtime::SERVICE_PROTOCOL.to_string()).unwrap()
});

fn control(s: &Service, headers: &HeaderMap) -> bool {
    headers
        .get(header::HOST)
        .is_some_and(|h| h == s.host.as_str())
        && headers
            .get(header::ORIGIN)
            .is_none_or(|h| h == format!("http://{}", s.host).as_str())
}

async fn call(
    State(s): State<Arc<Service>>,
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
    if !control(&s, headers) {
        rejected(StatusCode::FORBIDDEN);
        return StatusCode::FORBIDDEN.into_response();
    }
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
    let trace_id = request_id.clone();
    let result = tokio::task::spawn_blocking(move || {
        logs::scoped(Some(trace_id), || {
            let mut trace = json!({
                "queueMs":logs::millis(queued),
                "role":if token==s.secret {"private"} else {"workspace"}
            });
            let run = Instant::now();
            let mut reply = api::call_reply(&s, &op, &input, &token, compact, &mut trace);
            if !compact && let Ok(api::Reply::Value(data)) = &mut reply {
                crate::catalog::expand(data);
            }
            trace["handlerMs"] = json!(logs::millis(run));
            let encode = Instant::now();
            let mut response = match &reply {
                Ok(api::Reply::Value(data)) => Json(data).into_response(),
                Ok(api::Reply::Raw(bytes)) => (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    Body::from(bytes.as_ref().clone()),
                )
                    .into_response(),
                Err(err) => (
                    StatusCode::CONFLICT,
                    Json(json!({"error":format!("{err:#}")})),
                )
                    .into_response(),
            };
            response.headers_mut().insert(
                header::HeaderName::from_static("x-design-release"),
                header::HeaderValue::from_static(env!("CARGO_PKG_VERSION")),
            );
            response.headers_mut().insert(
                header::HeaderName::from_static("x-design-protocol"),
                PROTOCOL_HEADER.clone(),
            );
            trace["encodeMs"] = json!(logs::millis(encode));
            let log_reply = match reply {
                Ok(api::Reply::Value(v)) => Ok(v),
                Ok(api::Reply::Raw(_)) => Ok(Value::Null),
                Err(err) => Err(err),
            };
            logs::api(name, &input, &log_reply, trace, start);
            response
        })
    })
    .await;
    result.unwrap_or_else(|_| {
        rejected(StatusCode::INTERNAL_SERVER_ERROR);
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

async fn files(State(s): State<Arc<Service>>, request: Request<Body>) -> Response {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let control = host == s.host;
    let base = if control {
        crate::runtime::root().join("web/dist")
    } else {
        let Some((key, suffix)) = host.split_once('.') else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if key.len() != 32
            || !key.bytes().all(|c| c.is_ascii_hexdigit())
            || suffix != s.host.replace("127.0.0.1", "localhost")
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        s.store.home.join("jobs").join(key).join("site")
    };
    let bridge = !control && request.uri().path() == "/__design-bridge.js";
    if bridge {
        return (
            [
                (header::CONTENT_TYPE, "application/javascript"),
                (header::CACHE_CONTROL, "public, max-age=3600, immutable"),
            ],
            include_str!("../adapters/explorers/bridge.js"),
        )
            .into_response();
    }
    let path = request.uri().path().to_owned();
    if control && path.starts_with("/downloads/") {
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
    let parent = if control && request.uri().path() == "/" {
        request
            .uri()
            .query()
            .and_then(|query| s.embed_origin(query))
    } else {
        None
    };
    let mut res = ServeDir::new(base)
        .oneshot(request)
        .await
        .unwrap()
        .into_response();
    if !control
        && res.status() == StatusCode::OK
        && (path.starts_with("/assets/") || path.starts_with("/__vendor/"))
    {
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("public, max-age=3600, immutable"),
        );
    }
    if !control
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
        let mut html = String::from_utf8_lossy(&bytes).into_owned();
        let index = html.rfind("</body>").unwrap_or(html.len());
        html.insert_str(
            index,
            r#"<script src="/__design-bridge.js" defer></script>"#,
        );
        parts.headers.remove(header::CONTENT_LENGTH);
        res = Response::from_parts(parts, Body::from(html));
    }
    if control {
        res.headers_mut().insert(header::CONTENT_SECURITY_POLICY,
            format!("default-src 'self'; frame-src http://*.localhost:*; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors {}",parent.as_deref().unwrap_or("'none'")).parse().unwrap());
        res.headers_mut()
            .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    }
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
    let store = Arc::new(Store::open(home.to_owned(), port)?);
    let service = Arc::new(Service::new(store, port));
    let app = Router::new()
        .route("/api/{op}", post(call))
        .layer(DefaultBodyLimit::max(12 * 1024 * 1024))
        .fallback(files)
        .with_state(service.clone());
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
