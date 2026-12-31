# Agentic Design Performance & Telemetry

**Describes the code on `main`** · [README](../README.md) · [Architecture](architecture.md) · [Product specification](product-spec.md)

Agentic Design ships a dedicated end-to-end performance & effectiveness benchmark suite, live production telemetry built into `design logs`, and a multi-stage optimization pipeline covering every phase from repository discovery to browser capture and patch verification.

---

## Benchmarking (`npm run bench`)

[`scripts/perf-bench.ts`](../scripts/perf-bench.ts) benchmarks every stage of a realistic workflow against both a multi-package TypeScript/React monorepo fixture (with workspace dependencies, barrel exports, path aliases, and a 350-package lockfile) and a real React + Vite app starter. Every run also audits functional correctness and isolation (effectiveness checks and cache metrics).

### Common commands

```sh
# Full default benchmark (iterations=3, files=400)
npm run bench

# Fast smoke / CI benchmark (iterations=1, files=120)
npm run bench -- --quick

# Record a baseline JSON snapshot
npm run bench -- --save baseline.json

# Compare current build against baseline with an 80% reduction target
# and export a Markdown scorecard
npm run bench -- --compare baseline.json --target 80 --markdown perf-report.md

# Enforce regression checks in CI (fails if any stage slows >15% and >10ms,
# or if any effectiveness check fails)
npm run bench -- --compare baseline.json --check-regression
```

You can also invoke the script directly with Node:

```sh
node scripts/perf-bench.ts --binary target/release/design --iterations 3 --files 400 --json
```

### CLI flags

| Flag | Default | Purpose |
| --- | --- | --- |
| `--save <path>` | — | Save the complete JSON `BenchmarkReport` to `<path>` |
| `--compare <path>` | — | Compare current results against a previously saved JSON baseline |
| `--markdown <path>` | — | Write a Markdown scorecard (stage table, category rollups, effectiveness, regressions) |
| `--target <pct>` | — | Highlight per-stage and overall progress against a latency reduction target (e.g. `80`) |
| `--check-regression` | `false` | Exit non-zero if any matched stage regresses by `>15%` and `>10ms` |
| `--quick` | `false` | Fast profile (`iterations=1`, `files=120`) unless overridden by `--iterations` / `--files` |
| `--iterations <n>` | `3` | Timed samples per stage (`1` with `--quick`) |
| `--files <n>` | `400` | Generated source modules in the monorepo fixture (`120` with `--quick`) |
| `--binary <path>` | `target/debug/design` | Path to the compiled `design` binary |
| `--json` | `false` | Print machine-readable JSON (including `comparison` when `--compare` is set) |

When comparing against an older baseline that does not include newly added stages (such as `task_refresh_4`), `compareReports` keeps matched-stage totals strictly aligned with the baseline stages and reports added or missing stages in separate sections so comparisons stay apples-to-apples.

### Measured stages

| Stage | Category | What it measures |
| --- | --- | --- |
| `discover_cli` | `explore` | `design discover` on the monorepo fixture |
| `discover_ts` | `explore` | `adapters/explorers/discover.ts` on the monorepo fixture |
| `impact_full` | `understand` | Full package-graph transitive consumer impact analysis |
| `impact_validate` | `understand` | Fast write-scope AST validation |
| `task_bind_monorepo` | `setup` | `task.bind` (source capture, verification, scope) on the monorepo |
| `round_reserve_4` | `iterate` | `round.reserve` materializing 4 isolated parallel working copies |
| `preview_build_cold` | `preview` | Cold React + Vite `preview.build` (install + bundle + capture) |
| `preview_build_warm` | `preview` | Warm edit `preview.build` (seal + diff + sync + bundle + capture) |
| `preview_build_parallel_4` | `preview` | 4 concurrent `preview.build` calls in one exploration round |
| `task_refresh_4` | `preview` | Parallel 4-tile `task.refresh` (`Current` + 3 variations) after a checkout edit |
| `review_record` | `iterate` | `review.record` (freshness, evidence validation, editor cleanup) |
| `freshness_check_monorepo` | `iterate` | `task.changes` freshness scan on the monorepo |
| `capture_batch_8` | `capture` | `state.captureBatch` across 8 viewports and themes in Chromium |
| `deliver_prepare_verify` | `deliver` | `implementation.request` + `patch.prepare` + `patch.verify` |
| `cli_roundtrip_15` | `transport` | 15 sequential CLI `design call task.get` invocations |
| `mcp_roundtrip_15` | `transport` | 15 sequential persistent MCP `design_task_get` calls |

Every benchmark run also validates effectiveness invariants:
- Exact package discovery and transitive consumer counts
- Zero cross-slot leakage across warm edits, parallel 4-slot rounds, and 4-tile refreshes (all tiles include the checkout edit while preserving their distinct variation text)
- Zero package installs during warm iterative builds (`warmBuildSkippedInstall`)
- Zero service errors or dropped diagnostic events in `design logs --summary`

Unit tests for benchmark statistics, comparison math, target scoring, regression detection, and Markdown formatting live in [`tests/perf-bench.test.ts`](../tests/perf-bench.test.ts).

---

## Live Telemetry (`design logs`)

Production latency and reliability telemetry is built directly into the local service and CLI without storing raw user text or secrets (`DESIGN_HOME/logs` rotates over 4 files within a 16 MiB budget and 14-day retention).

```sh
# Concise human-readable performance & effectiveness table
design logs --perf --since 1h

# Machine-readable JSON summary (same metrics, suitable for scripts/dashboards)
design logs --summary --since 1h
design logs --perf --since 1h --json

# Drill down into slow operations or errors
design logs --slow-ms 500 --since 30m
design logs --errors --op preview.build --since 1h
design logs --task TASK_ID
```

Each group in `--summary` / `design_logs_query` reports:
- **Effectiveness:** `count`, `errors`, `successRate` (percentage rounded to 2 decimals), `reasons`, `dropped`
- **Latency:** `timed`, `totalMs`, `avgMs`, `p50Ms`, `p95Ms`, `maxMs`
- **Stage breakdowns (`stages`):** `queueMs`, `handlerMs`, `encodeMs`, `installMs`, `syncMs`, `bundleMs`, `captureMs`, `buildMs`, `uploadMs`, `unpackMs`, `packMs`, `responseMs`, `firstOutputMs`

Local MCP agents can query the same summaries via `design_logs_query` with `{ "summary": true }`.

---

## Performance Architecture Across the 6 Workflow Stages

1. **Initial Project Exploration — Native Discovery**
   - `design discover` runs natively in Rust with minimal filesystem traversal and fast workspace/framework detection, eliminating Node startup overhead on initial repository scans.
   - `adapters/explorers/discover.ts` shares streamlined workspace and config detection to avoid redundant lockfile parsing and directory walks.

2. **Codebase Understanding — Warm Impact Analysis & Fast Import Scanner**
   - `adapters/explorers/impact.ts` uses a fast static import scanner and warm package/graph caching to resolve transitive cross-package consumers without running a full compiler pass on unchanged modules.
   - Write-scope validation (`validateOnly`) short-circuits full consumer graph traversal so pre-edit checks stay sub-tens-of-milliseconds even on large monorepos.

3. **Source Isolation, Diffs & Freshness — Parallel Isolation, Single-Git Diff & Fast Freshness**
   - Parallel slot materialization (`round.reserve`) and snapshot sealing use copy-on-write and hard links for unchanged files so 4-slot rounds avoid duplicating untouched repository trees.
   - Freshness checks (`task.changes`) and baseline tracking use single-pass Git status/diff inspection (`--porcelain=v2` with stat hints) rather than repeatedly hashing the entire tree.
   - `task.refresh` replays and rebuilds `Current` and active variations in parallel while publishing the refreshed comparison atomically in one SQLite transaction.

4. **Preview Build Pipeline — Peer-Slot Dep Cloning, Pre-Bundled Vite Vendor Cache & Warm Workers**
   - Build workspaces in `cache/workspaces` are pooled and reused across revisions so warm iterative builds skip `npm install` entirely (`warmBuildSkippedInstall: true`).
   - Parallel slots clone `node_modules` from peer warm slots and reuse pre-bundled Vite vendor caches, avoiding cold installs and redundant dependency pre-bundling during multi-variation rounds.
   - Warm build workers execute concurrent `preview.build` calls in parallel across isolated slot directories.

5. **Browser Capture & Studio Responsiveness — Spare Chromium Context Pool, Fused Capture & Adaptive Polling**
   - [`scripts/render.ts`](../scripts/render.ts) keeps a warm Chromium browser with a spare context pool and performs fused multi-state capture for `state.captureBatch`, rendering multiple viewports and themes without relaunching browser contexts per case.
   - Studio ([`web/App.vue`](../web/App.vue)) polls at `350ms` while builds, refreshes, verifications, or active events are in flight (down from `1200ms`, ~3.4x faster visual feedback), backs off smoothly up to `6000ms` when idle, and drops to `15s`/`60s` when the tab is hidden.

6. **Agent & Tool Transport — Direct HTTP MCP & Parallel Workflow Skills**
   - [`scripts/mcp.ts`](../scripts/mcp.ts) communicates with the local Rust service over a persistent keep-alive HTTP connection instead of spawning a new `design` CLI process per tool call.
   - Shipped workflow skills ([`skills/`](../skills)) guide agents to prefer MCP tools, batch edits across reserved slots and launch `preview.build` calls in parallel (`1a`–`1d` simultaneously), use `reviewInput` directly without redundant `task.get`/`policy.get` polling, and use `state.captureBatch` / `state.reviewBatch` for multi-state verification.
