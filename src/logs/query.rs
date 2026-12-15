use super::{MAX_BYTES, MAX_LINE, RETENTION, SEGMENTS, budget, directory, file, now, segment};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io,
    os::unix::fs::FileExt,
    path::Path,
};

const HELP: &str = r#"design logs [--summary] [--errors] [--since 15m] [--slow-ms N] [--limit N]
            [--task ID] [--request ID] [--turn EVENT_ID] [--revision ID]
            [--source SOURCE] [--event EVENT] [--op OPERATION]

Read private JSON diagnostics on this machine, including rotated files.
Last appended first, default 100 records, maximum 500. --summary reports errors
and p50, p95 and max latency by source, event, operation and measured stage.
--since accepts s, m, h or d. Times are Unix microseconds (timeUs) and elapsed
milliseconds (durationMs). Fast reads can take up to 60 seconds to appear.

  design logs --summary --since 1h
  design logs --errors --since 30m
  design logs --slow-ms 1000
  design logs --request REQUEST_ID

Select the service profile with DESIGN_HOME. Local MCP agents can use
design_logs_query. Reading logs never starts a service. Structured logs
contain command and conversation metadata, excluding raw arguments and text.
DESIGN_HOME/logs rotates over four files with a 16 MiB total budget and
14-day retention. Set DESIGN_LOG_BYTES to override (64 KiB to 256 MiB)
or 0 to disable collection. Use the same setting for all writers."#;

pub fn cli_query(home: &Path, args: &[String]) -> Result<()> {
    let mut input = json!({});
    let mut args = args.iter().map(String::as_str);
    while let Some(flag) = args.next() {
        let mut next = || args.next().context(HELP);
        match flag {
            "-h" | "--help" => {
                println!("{HELP}");
                return Ok(());
            }
            "--summary" | "--errors" => input[&flag[2..]] = json!(true),
            "--limit" => input["limit"] = json!(next()?.parse::<usize>()?),
            "--slow-ms" => {
                let ms = next()?.parse::<f64>()?;
                ensure!(ms.is_finite(), "Expected a finite duration");
                input["minDurationMs"] = json!(ms);
            }
            "--since" => {
                let raw = next()?;
                let scale = match raw.as_bytes().last() {
                    Some(b's') => 1,
                    Some(b'm') => 60,
                    Some(b'h') => 3600,
                    Some(b'd') => 86400,
                    _ => bail!(HELP),
                };
                let delta = raw[..raw.len() - 1]
                    .parse::<u64>()?
                    .saturating_mul(scale * 1_000_000);
                input["sinceUs"] = json!(now().saturating_sub(delta));
            }
            _ => {
                let key = match flag {
                    "--task" => "taskId",
                    "--turn" => "eventId",
                    "--request" => "requestId",
                    "--revision" => "revisionId",
                    "--source" | "--event" | "--op" => &flag[2..],
                    _ => bail!(HELP),
                };
                input[key] = json!(next()?);
            }
        }
    }
    println!("{}", query(home, &input)?);
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Filter {
    task_id: Option<String>,
    request_id: Option<String>,
    event_id: Option<String>,
    revision_id: Option<String>,
    event: Option<String>,
    op: Option<String>,
    source: Option<String>,
    errors: bool,
    min_duration_ms: Option<f64>,
    since_us: u64,
    summary: bool,
    limit: Option<usize>,
}

fn error(row: &Value) -> bool {
    matches!(
        row["outcome"].as_str(),
        Some("error" | "denied" | "cancelled" | "failed" | "timeout")
    )
}

fn operation(row: &Value) -> &str {
    ["op", "action", "command", "phase", "provider"]
        .iter()
        .find_map(|k| row[*k].as_str())
        .unwrap_or("")
}

impl Filter {
    fn matches(&self, row: &Value) -> bool {
        row["timeUs"].as_u64().is_some_and(|t| t >= self.since_us)
            && (!self.errors || error(row))
            && self
                .min_duration_ms
                .is_none_or(|min| row["durationMs"].as_f64().is_some_and(|n| n >= min))
            && [
                ("taskId", &self.task_id),
                ("eventId", &self.event_id),
                ("requestId", &self.request_id),
                ("event", &self.event),
                ("source", &self.source),
            ]
            .iter()
            .all(|(key, value)| value.as_ref().is_none_or(|v| row[*key] == *v))
            && self.op.as_ref().is_none_or(|op| operation(row) == op)
            && self.revision_id.as_ref().is_none_or(|rid| {
                row["revisionId"] == *rid
                    || row["revisionIds"]
                        .as_array()
                        .is_some_and(|ids| ids.iter().any(|id| id == rid))
            })
    }
}

#[derive(Default)]
struct Stats {
    count: usize,
    errors: usize,
    dropped: u64,
    durations: BTreeMap<&'static str, Vec<f64>>,
    reasons: BTreeMap<String, usize>,
}

impl Stats {
    fn add(&mut self, row: &Value) {
        self.count += 1;
        if error(row) {
            self.errors += 1;
            if let Some(reason) = row["reason"].as_str() {
                *self.reasons.entry(reason.into()).or_default() += 1;
            }
        }
        self.dropped = self
            .dropped
            .saturating_add(row["dropped"].as_u64().unwrap_or_default());
        for key in [
            "durationMs",
            "queueMs",
            "handlerMs",
            "encodeMs",
            "uploadMs",
            "unpackMs",
            "buildMs",
            "packMs",
            "responseMs",
            "firstOutputMs",
        ] {
            if let Some(ms) = row[key].as_f64() {
                self.durations.entry(key).or_default().push(ms);
            }
        }
    }

    fn report(self, (source, event, op): (String, String, String)) -> Value {
        let mut report = json!({"source":source,"event":event,"op":op,"count":self.count,
            "errors":self.errors,"reasons":self.reasons,"dropped":self.dropped});
        for (key, mut times) in self.durations {
            times.sort_unstable_by(f64::total_cmp);
            let n = times.len();
            let target = if key == "durationMs" {
                &mut report
            } else {
                &mut report["stages"][key]
            };
            target["timed"] = json!(n);
            target["p50Ms"] = json!(times[(n - 1) / 2]);
            target["p95Ms"] = json!(times[(95 * n).div_ceil(100) - 1]);
            target["maxMs"] = json!(times[n - 1]);
        }
        report
    }
}

fn snapshot(home: &Path) -> Result<Vec<(File, u64)>> {
    let dir = home.join("logs");
    if !dir.try_exists()? {
        return Ok(vec![]);
    }
    directory(&dir)?;
    let guard = file(&dir.join("writer.lock"), false)?;
    fs2::FileExt::lock_shared(&guard)?;
    let mut files = vec![];
    for slot in 0..SEGMENTS {
        let path = segment(&dir, slot);
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
            Ok(_) => {}
        }
        let input = file(&path, false)?;
        let size = input.metadata()?.len();
        ensure!(size <= MAX_BYTES / SEGMENTS as u64, "Oversized log segment");
        files.push((input, size));
    }
    Ok(files)
}

// Walk backwards in bounded blocks, even when a file contains a truncated
// write. A tail query normally reads just the end of the active segment.
fn scan(input: File, mut end: u64, mut visit: impl FnMut(Value) -> bool) -> Result<bool> {
    let mut block = vec![0; 64 * 1024];
    let mut line = Vec::new();
    while end != 0 {
        let len = block.len().min(end as usize);
        end -= len as u64;
        input.read_exact_at(&mut block[..len], end)?;
        for byte in block[..len].iter().rev() {
            if *byte != b'\n' {
                if line.len() <= MAX_LINE {
                    line.push(*byte)
                }
                continue;
            }
            line.reverse();
            if let Ok(row) = serde_json::from_slice(&line)
                && !visit(row)
            {
                return Ok(false);
            }
            line.clear();
        }
    }
    line.reverse();
    Ok(serde_json::from_slice(&line)
        .map(&mut visit)
        .unwrap_or(true))
}

// Expand only on demand. An unfiltered tail stays compact even on a busy server.
fn visit_samples(mut row: Value, filter: &Filter, mut include: impl FnMut(&Value) -> bool) -> bool {
    let event = match row["event"].as_str() {
        Some("api.timings") => "api.request",
        Some("network.timings") => "network.request",
        Some("shell.timings") => "shell.exit",
        _ => return include(&row),
    };
    if !filter.summary
        && filter.min_duration_ms.is_none()
        && filter.op.is_none()
        && filter.event.as_deref() != Some(event)
        && !row["sampleTimesUs"].as_array().is_some_and(|times| {
            times
                .iter()
                .any(|t| t.as_u64().is_some_and(|t| t < filter.since_us))
        })
    {
        return include(&row);
    }
    let fields = row.as_object_mut().unwrap();
    let Some(Value::Array(times)) = fields.remove("samplesUs") else {
        return true;
    };
    let timestamps = fields.remove("sampleTimesUs").unwrap_or_default();
    let stages =
        super::API_STAGES.map(|(name, key)| (name, fields.remove(key).unwrap_or_default()));
    row["event"] = json!(event);
    row["outcome"] = json!("ok");
    for (i, sample) in times.iter().enumerate().rev() {
        let Some(us) = sample.as_u64() else { continue };
        row["durationMs"] = json!(us as f64 / 1000.);
        if let Some(t) = timestamps[i].as_u64() {
            row["timeUs"] = json!(t);
        }
        for (name, values) in &stages {
            if let Some(us) = values[i].as_u64() {
                row[*name] = json!(us as f64 / 1000.);
            }
        }
        if !include(&row) {
            return false;
        }
        row["dropped"] = json!(0);
    }
    true
}

pub fn query(home: &Path, input: &Value) -> Result<Value> {
    let mut filter: Filter = serde_json::from_value(input.clone())?;
    let limit = filter.limit.unwrap_or(100);
    ensure!((1..=500).contains(&limit), "Use a limit between 1 and 500");
    ensure!(
        filter.min_duration_ms.is_none_or(|n| n >= 0.),
        "Expected a non-negative duration"
    );
    filter.since_us = filter
        .since_us
        .max(now().saturating_sub(RETENTION.as_micros() as u64));
    let mut groups = BTreeMap::<_, Stats>::new();
    let mut rows = Vec::new();
    let mut matched = 0;
    let files = snapshot(home)?;
    let bytes = files.iter().map(|(_, size)| size).sum::<u64>();
    for (input, size) in files {
        if !scan(input, size, |row| {
            visit_samples(row, &filter, |row| {
                if !filter.matches(row) {
                    return true;
                }
                matched += 1;
                if filter.summary {
                    groups
                        .entry((
                            row["source"].as_str().unwrap_or_default().to_owned(),
                            row["event"].as_str().unwrap_or_default().to_owned(),
                            operation(row).to_owned(),
                        ))
                        .or_default()
                        .add(row);
                } else {
                    if rows.len() == limit {
                        return false;
                    }
                    rows.push(row.clone());
                }
                true
            })
        })? {
            break;
        }
    }
    let mut result = json!({"bytes":bytes, "budgetBytes":budget()});
    if filter.summary {
        let mut summary = groups
            .into_iter()
            .map(|(key, stats)| stats.report(key))
            .collect::<Vec<_>>();
        summary.sort_by(|a, b| {
            b["p95Ms"]
                .as_f64()
                .partial_cmp(&a["p95Ms"].as_f64())
                .unwrap()
        });
        result["matched"] = json!(matched);
        result["more"] = json!(summary.len() > limit);
        summary.truncate(limit);
        result["summary"] = Value::Array(summary);
    } else {
        result["more"] = json!(matched > limit);
        result["events"] = Value::Array(rows);
    }
    Ok(result)
}
