# Agentic Design Performance & Telemetry

**Describes the code on `main`** · [README](../README.md) · [Architecture](architecture.md) · [Product specification](product-spec.md)

Agentic Design ships a dedicated end-to-end performance & effectiveness benchmark suite, live production telemetry built into `design logs`, and a multi-stage optimization pipeline covering every phase from repository discovery to browser capture and patch verification.

---

## Benchmarking (`npm run bench`)

[`scripts/perf-bench.ts`](../scripts/perf-bench.ts) benchmarks every stage of a realistic workflow against both a multi-package TypeScript/React monorepo fixture (with workspace dependencies, barrel exports, path aliases, and a 350-package lockfile) and a real React + Vite app starter. Every run also audits functional correctness and isolation (effectiveness checks and cache metrics).

### Common commands

```sh
# Full default benchmark (16 core stages, iterations=3, files=400)
npm run bench

# Fast smoke / CI benchmark (16 core stages, iterations=1, files=120; ~15s)
npm run bench -- --quick

# Full explorer & export benchmark covering all 10 slowest operations
# (27 stages: default 16 + PNG/PDF/HTML export + session ZIP roundtrip
# + React Storybook & Vue Histoire cold/warm/parallel, plus Top-10 ranking)
npm run bench -- --all

# Fast full-suite smoke run (iterations=1, files=120, all 27 stages)
npm run bench -- --quick --all

# Record a baseline JSON snapshot
npm run bench -- --save baseline.json

# Compare current build against baseline with an 80% reduction target,
# show the Top-10 slowest stages, and export a Markdown scorecard
npm run bench -- --all --compare baseline.json --target 80 --top 10 --markdown perf-report.md

# Enforce regression checks in CI (fails if any stage slows >15% and >10ms,
# or if any effectiveness check fails)
npm run bench -- --compare baseline.json --check-regression
```

You can also invoke the script directly with Node:

```sh
node --experimental-strip-types scripts/perf-bench.ts --binary target/release/design --all --top 10 --json
```

### CLI flags

| Flag | Default | Purpose |
| --- | --- | --- |
| `--save <path>` | — | Save the complete JSON `BenchmarkReport` to `<path>` |
| `--compare <path>` | — | Compare current results against a previously saved JSON baseline |
| `--markdown <path>` | — | Write a Markdown scorecard (stage table, category rollups, optional top-N slowest, effectiveness, regressions) |
| `--target <pct>` | — | Highlight per-stage and overall progress against a latency reduction target (e.g. `80`) |
| `--check-regression` | `false` | Exit non-zero if any matched stage regresses by `>15%` and `>10ms` |
| `--all`, `--explorers` | `false` | Run the full 27-stage explorer & export suite (adds portable PNG/PDF/HTML exports, session ZIP export/import, React Storybook, and Vue Histoire) while keeping the default 16 stages untouched |
| `--top <n>` | `10` with `--all`, else off | Rank and print the `<n>` slowest stages (with share of total workflow time) in console output, `--markdown`, and `--json` |
| `--quick` | `false` | Fast profile (`iterations=1`, `files=120`) unless overridden by `--iterations` / `--files`. Does **not** implicitly enable `--all` unless both flags are passed |
| `--iterations <n>` | `3` | Timed samples per stage (`1` with `--quick`) |
| `--files <n>` | `400` | Generated source modules in the monorepo fixture (`120` with `--quick`) |
| `--binary <path>` | `target/debug/design` | Path to the compiled `design` binary |
| `--json` | `false` | Print machine-readable JSON (including `comparison` when `--compare` is set and `topSlowest` when `--top` / `--all` is active) |

When comparing against an older baseline that does not include newly added stages (such as `task_refresh_4` or the `--all` explorer/export stages), `compareReports` keeps matched-stage totals strictly aligned with the baseline stages and reports added or missing stages in separate sections so comparisons stay apples-to-apples.

### Measured stages

#### Default suite (16 stages — baseline-compatible)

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

#### Extended explorer & export suite (`--all` / `--explorers` — +11 stages, 27 total)

Passing `--all` (or its alias `--explorers`) keeps the 16 core stages identical and appends full coverage of the remaining heaviest operations in Agentic Design:

| Stage | Category | What it measures |
| --- | --- | --- |
| `artifact_export_png_4` | `export` | 4-tile PNG board export (`artifact.export`, `format: "png"`) with PNG signature & dimension check |
| `artifact_export_pdf_4` | `export` | 4-tile PDF board export (`artifact.export`, `format: "pdf"`) with `%PDF-` signature check |
| `artifact_export_html` | `export` | Interactive HTML prototype ZIP export (`artifact.export`, `format: "html"`) with ZIP signature check |
| `session_export_zip` | `export` | Full session archive export (`session.export`) with ZIP signature check |
| `session_import_zip` | `export` | Full session archive import (`session.import`) verifying fresh task ID & restored revisions |
| `storybook_cold` | `preview` | Cold React Storybook starter `preview.build` (install + bundle + capture) |
| `storybook_warm` | `preview` | Warm React Storybook edit `preview.build` with strict bundle isolation verification |
| `storybook_parallel_4` | `preview` | 4 concurrent React Storybook `preview.build` calls with zero cross-slot leakage |
| `histoire_cold` | `preview` | Cold Vue Histoire starter `preview.build` (install + bundle + capture) |
| `histoire_warm` | `preview` | Warm Vue Histoire edit `preview.build` with strict bundle isolation verification |
| `histoire_parallel_4` | `preview` | 4 concurrent Vue Histoire `preview.build` calls with zero cross-slot leakage |

Every benchmark run also validates effectiveness invariants:
- Exact package discovery and transitive consumer counts
- Zero cross-slot leakage across warm edits, parallel 4-slot rounds, 4-tile refreshes, and (under `--all`) React Storybook and Vue Histoire explorer + companion `__app` bundles
- Zero package installs during warm iterative builds across **any** package manager (`npm/install`, `npm/ci`, `bun/install`, `pnpm/install`, `yarn/install`, or any `*/install` / `*/ci` `shell.exit` event) via `warmBuildSkippedInstall`
- Non-empty, header-verified portable exports (PNG, PDF, HTML prototype ZIP) and verified `session.export` -> `session.import` roundtrip (under `--all`)
- Zero service errors or dropped diagnostic events in `design logs --summary`

Unit tests for benchmark statistics, CLI flag parsing, top-N slowest ranking, multi-package-manager install detection, comparison math, target scoring, regression detection, and Markdown formatting live in [`tests/perf-bench.test.ts`](../tests/perf-bench.test.ts).

---

## Profiling the Slowest Operations

To identify and track the slowest operations across both core workflows and heavy explorer/export paths:

```sh
# 1. Run the full 27-stage suite and rank the Top-10 slowest operations
npm run bench -- --all --top 10 --save before-all.json --markdown top10-before.md

# 2. For rapid edit-test-profile loops on the full suite (~1 sample per stage)
npm run bench -- --quick --all --top 10

# 3. Inspect live sub-stage timings (installMs, syncMs, bundleMs, captureMs, handlerMs)
design logs --perf --since 1h
design logs --slow-ms 500 --since 30m
design logs --op preview.build --since 1h

# 4. Compare after optimizing while preserving apples-to-apples totals
npm run bench -- --all --compare before-all.json --top 10 --markdown top10-after.md --check-regression
```

Use `--top N` on any run (with or without `--all`) to highlight the highest-leverage bottlenecks by median latency and percentage share of total workflow time.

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

---

## Round-2 Architectural Optimizations (Top-10 Slowest Operations)

Building on the core pipeline above, Round-2 optimizations specifically target the 10 slowest end-to-end operations measured by `npm run bench -- --all`:

1. **Bun Fast-Install for Unlocked Manifests (`preview_build_cold`, `storybook_cold`, `histoire_cold`)**
   - For projects with a `package.json` but no explicit lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`), the explorer adapter prefers `bun install --ignore-scripts` when Bun is available on the host (automatically falling back to offline/prefer-offline `npm install` when absent or incompatible).
   - Projects with an existing lockfile continue to run their exact lockfile package manager (`npm ci`, `pnpm --frozen-lockfile`, `yarn --frozen-lockfile`, `bun --frozen-lockfile`) for reproducibility, while starters and unlocked repositories gain substantially faster cold dependency resolution and installation.

2. **Top-Level Package Symlink Dependency Cloning (`preview_build_parallel_4`, `storybook_parallel_4`, `histoire_parallel_4`, `task_refresh_4`)**
   - When hydrating parallel build slots (`slot-1`..`slot-3`) from a warm peer slot or cached dependency snapshot, `build_pool` links top-level `node_modules` entries (unscoped packages, `@scope/*` packages, and `.bin` executables) instead of recursively copying or hard-linking tens of thousands of deep package files per slot.
   - Each slot retains its own writable source tree, Vite/Storybook/Histoire caches, and output directory so concurrent builds stay strictly isolated without paying O(files) dependency cloning overhead.

3. **Proactive Slot Pre-Warming on `round.reserve` (`preview_build_parallel_4`, `storybook_parallel_4`, `histoire_parallel_4`)**
   - When `round.reserve` materializes draft directories (`1a`–`1d`), the service proactively kicks off background slot hydration and persistent build-worker warmup for the reserved slots while the agent is still writing edits.
   - By the time parallel `preview.build` calls arrive, sibling slots already have dependencies linked and persistent Node/Vite workers booted, hiding slot-setup latency behind agent edit time.

4. **Storybook & Histoire Persistent `__vendor/` Pre-Bundling & Warm Bypass (`storybook_warm`, `storybook_parallel_4`, `histoire_warm`, `histoire_parallel_4`)**
   - Heavy, rarely changing framework and explorer dependencies (`react`, `react-dom`, `vue`, `@storybook/*`, `histoire`, `@ui-sdk/*`) are pre-bundled into a content-addressed `__vendor/` directory cached across revisions.
   - Warm incremental builds bypass redundant vendor re-bundling and unchanged story work, recompiling only edited component/story modules while referencing the cached `__vendor/` assets and preserving strict per-revision isolation.

5. **Warm `RenderPool` Portable PNG/PDF/HTML Export (`artifact_export_png_4`, `artifact_export_pdf_4`, `artifact_export_html`)**
   - Portable exports (`artifact.export` for `png`, `pdf`, and `html`) route through the persistent warm Chromium `RenderPool` instead of cold-spawning a fresh Playwright browser process on every export call.
   - Reusing the warm browser and spare contexts eliminates Playwright launch overhead across multi-tile PNG/PDF boards and offline HTML prototype verification.

6. **Pure-Rust Fast ZIP Packing & Unpacking (`artifact_export_html`, `session_export_zip`, `session_import_zip`, `archive.import`)**
   - Archive packing and unpacking in [`src/portable.rs`](../src/portable.rs) run natively in pure Rust rather than spawning a Python `zipfile` subprocess, removing interpreter startup and pipe overhead while preserving all path-normalization, traversal, symlink, size-limit, and SHA-256 `checksums.json` integrity checks.

---

## Round-3 Deep-Pipeline Optimizations

Round-3 eliminates remaining CPU, I/O, browser, and subprocess overhead across the preview server, worker boot, archive roundtrips, explorer bundles, Chromium capture, and source/refresh paths:

1. **Immutable Preview RAM Cache ([`src/server.rs`](../src/server.rs))**
   - Published preview assets (`jobs/<attempt>/site`) are served through a bounded in-memory cache (`16 MiB` total, `2 MiB` per file, `4,096` entries) deduplicated by `(dev, ino, len, mtime)` with pre-injected `/__design-bridge.js` HTML and immutable cache headers, cutting repeated disk reads and syscalls when Chromium captures multiple viewports/themes or exports multi-tile boards.

2. **`NODE_COMPILE_CACHE` & `task.bind` Standby Worker Warmup ([`src/build_pool.rs`](../src/build_pool.rs), [`src/render_pool.rs`](../src/render_pool.rs), [`src/api/tasks.rs`](../src/api/tasks.rs))**
   - Both persistent build workers and the `RenderPool` Chromium daemon share a private `NODE_COMPILE_CACHE` directory under `DESIGN_HOME/cache/node-compile-cache`, accelerating V8 bytecode compilation for TypeScript workers and Vite/Storybook/Histoire modules across cold starts.
   - `task.bind` (`baseline: false`) proactively pre-creates, syncs, and boots a clean standby `slot-0` worker in the background (without invoking a package installer), hiding Node/worker boot latency before the first `preview.build`.

3. **Dev-Build `sha2` Optimization & Fast `session.import` ([`Cargo.toml`](../Cargo.toml), [`src/portable.rs`](../src/portable.rs))**
   - `[profile.dev.package.sha2] opt-level = 3` removes unoptimized SHA-256 bottlenecks in debug binaries used by local development and default `npm run bench`.
   - [`src/portable.rs`](../src/portable.rs) accelerates `session.export` and `session.import` with slice-by-8 IEEE CRC-32, bounded parallel file extraction/hashing, verified in-place site directory moves (`move_site`) and hardlinked tree copies instead of full recursive byte copies, and deduplicated evidence/checksum verification.

4. **Exact Static `modulepreload` Pruning & Parallel Explorer Static Copy ([`adapters/explorers/fast.ts`](../adapters/explorers/fast.ts))**
   - `__vendor/` pre-bundling computes the exact transitive static-import graph per entry chunk so `<link rel="modulepreload">` tags only preload statically reachable vendor chunks—keeping lazy dynamic-import chunks (such as Histoire's large JSON editor) out of the critical first-paint path—while copying static explorer assets in parallel.

5. **Fused CDP Replay, Foundations & Pipelined Emulation ([`scripts/render.ts`](../scripts/render.ts), [`scripts/portable.ts`](../scripts/portable.ts))**
   - [`scripts/render.ts`](../scripts/render.ts) pipelines CDP emulation and navigation commands in FIFO order, fuses state replay, image/font settling, animation freeze, error checks, and foundation extraction into a single post-load evaluation roundtrip (`REPLAY_POST_FN`), and right-sizes spare browser contexts per slot for concurrent captures and portable board exports.

6. **Single-Pass Delta `task.refresh` & Streamlined Git/Filesystem Source Core ([`src/refresh.rs`](../src/refresh.rs), [`src/source.rs`](../src/source.rs))**
   - `task.refresh` probes the checkout once (`source::probe_refresh`), materializes the new baseline snapshot by hardlinking unchanged files directly from the previous immutable baseline snapshot (`source::materialize_refresh_unverified`), overlaps snapshot verification with `packages::plan`, and writes/syncs `manifest.json` concurrently with the parallel tile builds—cutting `git` subprocess spawns on a refresh from 19 down to 3 (and 7 down to 1 when unchanged) while preserving exact race/conflict/branch-change rejection.
   - [`src/source.rs`](../src/source.rs) combines `git ls-files --stage` and `ls-files --cached --others` into a single `ls-files -t --cached --stage --others --exclude-standard -z` call, combines `rev-parse --show-toplevel --verify HEAD`, uses fast loose-ref/detached `HEAD` + raw `.git/index` checks with automatic Git fallback, shards `DIGEST_CACHE` across 16 locks, reuses thread-local 64 KiB I/O buffers in `digest_with_meta`/`stream_copy_and_hash`/`same_bytes`, short-circuits `check_submodules` when no submodules exist, avoids redundant `lstat` calls in `copy_tree`/`project`, and stages `source::diff` on the same filesystem so hardlinks succeed without cross-device copies.

---

## Round-4 Cold-Build, Parallel-Slot, Export & Core-Pipeline Optimizations

Round-4 targets the remaining Top-10 bottlenecks—cold explorer/app builds, 4-way parallel explorer bursts, offline PNG/PDF board exports, verification/refresh latency, and remaining `git` / SQLite I/O:

1. **Rolldown Tree-Shaking, Hook Filters & 4-Way Parallel Storybook Bypass ([`adapters/explorers/fast.ts`](../adapters/explorers/fast.ts), [`adapters/explorers/app-worker.ts`](../adapters/explorers/app-worker.ts))**
   - Enables Rolldown `treeshake: true` and production `NODE_ENV` dead-branch folding (dropping ~1.15 MiB of dead `react-dom-client.development.js` from cold builds), attaches native Rolldown `resolveId` hook filters to vendor observation/externalization plugins, drops Storybook's unused 398 KiB `entry-preview-argtypes` annotation and webpack-stats/components-manifest overhead, and overlaps vendor hardlinking with Vite builds.
   - Persists Storybook's static catalog assets (`sb-static`) and adds config-only `captureStorybookViteConfig` preloading so peer slots (`slot-1..3`) return `warmReady = true` and execute 4-way parallel Storybook warm-bypass builds.

2. **Dedicated Fast Histoire Pipeline & Parallel Tinypool Pre-Spawn ([`adapters/explorers/histoire-fast.ts`](../adapters/explorers/histoire-fast.ts), [`adapters/explorers/build.ts`](../adapters/explorers/build.ts))**
   - Strips unnecessary multi-entry `codeSplitting` on sandbox-only Histoire builds, enables Rolldown `treeshake: true` on cold builds with production `NODE_ENV`, filters out dev-only test-eligibility transforms, and caches the reusable build Vite config across warm iterations.
   - Pre-spawns Histoire's Tinypool `worker.js` at `t = 0` in parallel with `loadHistoireModules` and `createContext` (hiding ~175–220 ms of `jsdom` worker boot), overlaps `createBuildViteConfig` with initial story collection, skips redundant re-collection on zero-change builds, and implements `preloadHistoire` (`warmReady = true`) for 4-way parallel Histoire builds.

3. **Idle-Deferred Peer Warmup, Parallel Deps Snapshot & Pre-Build Concurrency ([`src/build_pool.rs`](../src/build_pool.rs), [`src/jobs.rs`](../src/jobs.rs), [`src/api/tasks.rs`](../src/api/tasks.rs))**
   - Upgrades `snapshot_deps_to_cache` to `d_type`-based dynamic work-stealing across 8 threads with early readiness notification before cache eviction, overlaps `WorkerHandle::spawn` with `sync_tree` and deps restoration, defers background peer-slot `warmup_slots` while foreground builds are actively running (eliminating CPU contention on immediate bursts while warming all 4 slots during real edit gaps), and calibrates `acquire_slot` hot-waiter waves against `HOT_SLOT_WAIT_BUDGET`.
   - Parallelizes post-seal `source::diff`, `check_submodules`, `write_scope::validate`, and `packages::plan` in `Jobs::build_attempt` (starting `RenderPool::warmup()` upfront) and parallelizes post-render image storage across captures.

4. **Raw CDP Offline Portable Export, Canvas Board Compositing & Contention-Free Browser Scaling ([`scripts/render.ts`](../scripts/render.ts), [`scripts/portable.ts`](../scripts/portable.ts))**
   - Defers multi-browser scaling (`ensureScaled`) on single-capture builds until a brief idle gap (or multi-job request), gates background spare refills on `inFlight === 0`, pre-caches `frameId` during spare creation, load-balances by active pixel area, and pipelines CDP replay `Fetch.enable` + evaluation.
   - Replaces Playwright `context.route` in `scripts/portable.ts` with pipelined raw CDP `Fetch.enable` backed by a stat-validated base64 asset cache (preserving strict offline blocking and all warning/security invariants) and composites PNG boards via pixel-exact HTML5 `<canvas>` + SVG `<foreignObject>` instead of full-page `Page.captureScreenshot`.

5. **Fast Delivery Verification, Pure-Rust Git Metadata & Refresh Patch Replay ([`src/delivery.rs`](../src/delivery.rs), [`src/verification.rs`](../src/verification.rs), [`src/verification/runner.rs`](../src/verification/runner.rs), [`src/refresh.rs`](../src/refresh.rs), [`src/checkout.rs`](../src/checkout.rs))**
   - Tightens verification subprocess exit polling (`1–5 ms` in the first second), skips discarded intermediate `report_with` / `feature()` computation on synchronous `patch.verify`, overlaps `trees_pair` validation with replay/destination capture, and adds pure-Rust `.git/HEAD` / `gitdir:` metadata readers in `src/checkout.rs` and pure-Rust unified patch replay in `src/refresh.rs`.

6. **Lock-Free-of-DB Task Cache, Skip-Unchanged Writes & Pure-Rust Unified Diff ([`src/store.rs`](../src/store.rs), [`src/source.rs`](../src/source.rs))**
   - Adds a bounded `RwLock<TaskCache>` in `src/store.rs` so `Store::get` / `get_versioned` avoid SQLite locks on cache hits, skips SQLite transactions when serialized task JSON is unchanged, short-circuits handoff queries via `AtomicBool`, and caches verified evidence image checks safely.
   - Adds pure-Rust Myers unified diff (`try_fast_diff` with exact Git blob SHA-1 headers and `git apply` compatibility, falling back to `git diff --no-index --binary` for binary/mode/symlink/large diffs) and a pure-Rust `.git/index` v2/v3 submodule reader in `src/source.rs`—cutting total `git` spawns in the full workflow from 86 down to 36 (`git diff`: `31 -> 1`, `git rev-parse`: `17 -> 0`, `git apply`: `4 -> 1`).

---

## Round-5 Explorer Internals, Zero-`git` Freshness, Native PDF & Low-Latency Transport Optimizations

Round-5 attacks the remaining top bottlenecks across Histoire/Storybook framework boot, worker startup, Git subprocess spawns, capture storage/export, and CLI/MCP transport—delivering a **-21.0% avg / -32.7% best-pass total workflow reduction** over Round 4 in interleaved head-to-head A/B testing while reducing total workflow `git` spawns from 36 down to **1** (`-97.2%`):

1. **Lean Histoire Cold/Warm Engine, Dead Controls Pruning & Static Collection ([`adapters/explorers/histoire-fast.ts`](../adapters/explorers/histoire-fast.ts), [`adapters/explorers/histoire-collect-worker.js`](../adapters/explorers/histoire-collect-worker.js))**
   - Eliminates unused cold ESM imports (`markdown.js` + `shiki` when no `.story.md`/`<docs>` exist, `collect/index.js`, `context.js`, `config/load.js` + `jiti`/Babel) via a native-ESM `createSandboxContext` with clean fallback to Histoire's `createContext` for CJS/exotic configs.
   - Prunes unused `@histoire/controls` (`800 KB`) and `HstJsonEditor` (`426 KB`) pulled into `bundle-sandbox` via `BuiltinIcon` when no story declares `#controls`/`<Hst*>` (slashing cold sandbox JS by **-66.7%** while keeping full controls whenever stories use them).
   - Adds conservative static story metadata parsing for simple static `.story.vue`/`.story.tsx` files (0 ms collection on cold/warm non-story edits, dynamically booting the collection server if a story becomes dynamic) plus a reusable-JSDOM Tinypool worker (`histoire-collect-worker.js`) for dynamic stories—cutting `histoire_cold` by **-39.6% avg (-55.5% best)**, `histoire_parallel_4` by **-37.9% avg (-59.8% best)**, and `histoire_warm` by **-23.6% avg (-57.3% best)**.

2. **Direct Vite Preview-Only Storybook Builder ([`adapters/explorers/fast.ts`](../adapters/explorers/fast.ts))**
   - Bypasses `storybook/dist/core-server`'s `buildStaticStandalone` for Vite-backed Storybook frameworks (skipping `@storybook/builder-manager`, double `loadAllPresets`, open services, and duplicate root font copies) while running `previewBuilder.build`, `writeIndexJson`, `staticDirs`, and `__vendor/` copies in parallel (with full fallback to `buildStaticStandalone` for webpack/custom builders), and reuses the direct path in `captureStorybookViteConfig` for peer-slot preloading.
   - Removes 460+ lines of dead duplicate Histoire code from `fast.ts` and injects `<link rel="modulepreload">` for entry static imports and small local story chunks—cutting `storybook_cold` by **-12.1% avg (-26.1% best)**, `storybook_parallel_4` by **-29.9% avg**, and `storybook_warm` by **-19.4% avg (-39.9% best)**.

3. **Lean `vite-app-fast.ts`, Slim `AppBuildWorker` & Lazy Worker Boot ([`adapters/explorers/vite-app-fast.ts`](../adapters/explorers/vite-app-fast.ts), [`adapters/explorers/app-worker.ts`](../adapters/explorers/app-worker.ts), [`adapters/explorers/worker.ts`](../adapters/explorers/worker.ts), [`adapters/explorers/build.ts`](../adapters/explorers/build.ts))**
   - Splits Vite application bundling and `AppBuildWorker` out of 2,900-line `fast.ts` into a self-contained `vite-app-fast.ts` importing only Node built-ins + `commands.ts`, lazy-imports `fast.ts` and `histoire-fast.ts` on demand in `build.ts`, and responds to `ping` immediately in `worker.ts` before preloading `build.ts` asynchronously (`worker.ts` cold boot `-24%`, `29.8 ms` with `NODE_COMPILE_CACHE`).

4. **Pure-Rust `.git/index` Stage Hashing, Zero-`git` Freshness & Load-Resilient `BuildPool` ([`src/source.rs`](../src/source.rs), [`src/freshness.rs`](../src/freshness.rs), [`src/build_pool.rs`](../src/build_pool.rs))**
   - Extends the pure-Rust `.git/index` v2/v3 parser to produce the exact SHA-256 of `git ls-files --stage -z` (`index_digest_and_submodules`), adds a pure-Rust `list_with_stage_fast` tree walker with verified `SimpleIgnoreRules` (automatically falling back to `git` on merge conflicts, submodules, complex `.gitignore` rules, nested `.gitignore`, or global excludes), and adds a zero-`git` directory/file-stat `FastCleanState` cache in `src/freshness.rs`—slashing workflow `git` spawns from **36 -> 1** (`task_bind_monorepo` **-34.8%**, `freshness_check_monorepo` **-25.8%**, `review_record` **-48.0%**).
   - Replaces the brittle `280 ms` hot-slot cutoff in `BuildPool::acquire_slot` with adaptive `cold_build_ms`-relative budgeting (`ms <= 650` or `ms * 2 < cold_ms`, wait budget `65%` of cold build clamped to `750..1500 ms`), preventing peer worker cold-boot storms under host CPU load.

5. **Zero-Copy Capture Storage, Pure-Node PDF 1.4 Board Builder & Direct Canvas Export ([`src/store.rs`](../src/store.rs), [`src/jobs.rs`](../src/jobs.rs), [`src/portable.rs`](../src/portable.rs), [`scripts/portable.ts`](../scripts/portable.ts), [`scripts/render.ts`](../scripts/render.ts))**
   - Adds `Store::put_image_from_file` to move validated PNG captures directly via `fs::rename` (eliminating double disk writes on every capture) and `stage_html_site` to hardlink immutable `.js`/`.css`/font assets during HTML export (`artifact_export_html` **-24.6%**).
   - Adds a zero-copy pure-Node PDF 1.4 board builder (`buildFastPdf`) that embeds raw PNG `IDAT` zlib streams directly with `/Predictor 15` in **0.4 ms** (falling back to Chromium `Page.printToPDF` for wrapped/non-WinAnsi/non-RGB tiles), replaces SVG `<foreignObject>` in `BOARD_CANVAS_FN` with direct Canvas text rendering + streaming tile decode, removes redundant `context.setOffline(true)` IPC on CDP-isolated contexts, and fuses single-eval pipelined replay in `render.ts`—cutting `artifact_export_pdf_4` by **-26.4% avg (-33.5% best)**, `artifact_export_png_4` by **-18.8% avg (-25.4% best)**, and `capture_batch_8` by **-34.2% best**.

6. **Low-Latency Refresh, Delivery & Raw-Socket MCP/Server Transport ([`src/refresh.rs`](../src/refresh.rs), [`src/delivery.rs`](../src/delivery.rs), [`src/server.rs`](../src/server.rs), [`src/view.rs`](../src/view.rs), [`src/client.rs`](../src/client.rs), [`scripts/mcp.ts`](../scripts/mcp.ts))**
   - Removes the redundant pre-build `verify_observed` pass on local `task.refresh` (`task_refresh_4` **-24.0% best**, down to `167–198 ms`), adds fast `ls-tree` + SHA-1 `dirty_paths`, pure-Rust patch replay for modify/add/delete, and pure-Rust `check_head` in `src/delivery.rs` (`deliver_prepare_verify` **-34.6% best**, `patch.prepare` `6.8–8.8 ms`).
   - Enables server-side `TCP_NODELAY`, zero-copy `Bytes::from_owner` raw replies, inline Tokio execution for read-only `task.get`/`service.status`, zero-allocation `RwLock` view caching (`src/view.rs`), stack-optimized `src/client.rs` loopback reads, and a pooled raw `net.Socket` keep-alive client with pre-warmed endpoint/socket + content-keyed `task.get` memoization in `scripts/mcp.ts` (`mcp_roundtrip_15` **-31.7% avg / -47.8% best**, down to `2.25 ms/call`; `cli_roundtrip_15` **-29.4% best**).

---

## Round-6 Zero-`git` Core, Direct Rolldown Builders, Externalized Explorer Runtimes & Zero-IPC Capture

Round-6 eliminates the final remaining workflow `git` subprocess, bypasses Vite's plugin pipeline on standard apps via direct Rolldown, externalizes Storybook and Histoire framework runtimes, removes Chromium VSync stalls and post-DCL capture IPC round-trips, and composites PNG boards natively in Node—delivering a **-35.3% total workflow reduction (`6,211.3 ms -> 4,021.4 ms`, 1.54x; interleaved A/B -14.1% avg / -14.5% best)** with **0 workflow `git` spawns** and **26/26 (100%)** effectiveness:

1. **Lean Histoire Cold Engine & Pre-Compiled CSS/Runtime Externalization ([`adapters/explorers/histoire-fast.ts`](../adapters/explorers/histoire-fast.ts))**
   - Eliminates heavy cold ESM imports (`postcss`/Tailwind v4 via `config/defaults.js`, `zod/v4` via `config/process.js` & `virtual/vite-plugin.js`, and duplicate `viteMod.resolveConfig`/`loadConfigFromFile`) via a native-ESM `loadViteConfigFast` + lean config/sandbox virtual plugins.
   - Hardlinks static CSS & `.woff2` fonts directly into `__vendor/_hst/css-<hash>/` (skipping LightningCSS on pre-compiled CSS and removing the second CSS build), trims dead workbench sections and `variant-test-session`, deduplicates `@histoire/vendors/vue` onto project Vue 3.5+, prebundles `@histoire/app/sandbox` (`hst-vendor-v7`), and injects `<link rel="modulepreload">`—cutting `histoire_cold` by **-53.5%** (`1,589.7 -> 739.9 ms`), `histoire_warm` by **-43.9%** (`203.1 -> 113.9 ms`), and `histoire_parallel_4` by **-34.3%** (`413.9 -> 272.1 ms`).

2. **Pre-Built Storybook Preview Runtime Externalization & Lazy `storybook/test` ([`adapters/explorers/fast.ts`](../adapters/explorers/fast.ts))**
   - Externalizes verified zero-bare-import `storybook/dist/preview/runtime.js` + `_chunks/runtime-*.js` into `/__vendor/sb-runtime/` (slashing cold `assets/iframe-*.js` from `1,688 KB -> 30 KB`, `-98.2%`), runs background parallel OXC minification (`sb-runtime-v4`), defers `storybook/test` (~900 KB) behind lazy proxies until `play()`/`canvas`/`userEvent` runs, skips duplicate Vite config reloads, and injects `index.json` + story closure preloads—cutting `storybook_cold` by **-36.0%** (`1,326.7 -> 848.9 ms`), `storybook_warm` by **-27.0%** (`187.5 -> 136.8 ms`), and `storybook_parallel_4` by **-31.4%** (`416.2 -> 285.7 ms`).

3. **Direct Rolldown Vite-App Path & Async Install Overlap ([`adapters/explorers/vite-app-fast.ts`](../adapters/explorers/vite-app-fast.ts), [`adapters/explorers/build.ts`](../adapters/explorers/build.ts), [`adapters/explorers/app-worker.ts`](../adapters/explorers/app-worker.ts), [`adapters/explorers/worker.ts`](../adapters/explorers/worker.ts))**
   - Adds non-blocking `installAsync()` (`bun install --no-progress --no-summary`) overlapped via `Promise.all` with dynamic adapter imports and eager `AppBuildWorker` thread startup.
   - Adds a verified direct Rolldown build path (`tryRunRolldownAppBuild`) with native hook filters and clean `viteMod.build` bailout for custom plugins/CSS preprocessors/`.env`/`public/`, plus direct Rolldown `prebundleVendorWithRolldown` (`minify: true` preserved)—cutting `vite/build` p50 from `20.5 -> 8.1 ms` (total `-56.8%`), `preview_build_cold` by **-30.7%** (`702.8 -> 487.3 ms`), and `preview_build_parallel_4` by **-21.3%** (`204.1 -> 160.7 ms`).

4. **VSync-Free Zero-IPC CDP Capture, Slot Balancing & Pure-Node PNG Board Compositor ([`scripts/render.ts`](../scripts/render.ts), [`scripts/portable.ts`](../scripts/portable.ts))**
   - Removes 60Hz compositor VSync stalls (`--disable-frame-rate-limit`), pre-installs `Runtime.addBinding('__designReady')` + `READY_HARNESS_SCRIPT` on warm blank spares to eliminate the post-DCL `Runtime.evaluate` IPC hop, and fixes synchronous slot load reservation in `acquireBlank`/`pickBrowser` (preserving `maxWorkers <= 4` and fresh isolated `BrowserContext` per capture/tile)—cutting total `core/shell.exit:capture` across 32 captures by **~22–28%**.
   - Adds pure-Node zero-copy PNG board compositing (`buildFastPng` with overlapped libuv `zlib.inflate`, 5-filter scanline unfiltering, proportional bitmap headers, `deflateSync(level: 1)`, and automatic Chromium fallback for non-ASCII/wrapping/unsupported PNGs) plus in-flight `globalAssetCache` deduplication—eliminating the 5th Chromium board context and cutting `artifact_export_png_4` by **-15.6%** (`151.4 -> 127.8 ms`).

5. **Freshness Cache Seeding, Single-Read `project_many` & Hardlink-Inode `BuildPool` Sync ([`src/freshness.rs`](../src/freshness.rs), [`src/source.rs`](../src/source.rs), [`src/project.rs`](../src/project.rs), [`src/rounds.rs`](../src/rounds.rs), [`src/build_pool.rs`](../src/build_pool.rs))**
   - Seeds `FRESHNESS_CACHE` directly from `project::open` with zero-`git` racy-window verification (`freshness_check_monorepo` **-55.4%**, `18.7 -> 8.3 ms`), overlaps `source::verify_captured` with `manifest.json` + `packages::initial`, adds single-read `source::project_many` (`round_reserve_4` **-40.6%**, `18.4 -> 10.9 ms`), and skips unchanged immutable snapshot syncs via hardlink `(dev, ino)` tracking in `src/build_pool.rs`.

6. **Zero-`git` Delivery (`inflate_zlib` + Loose Git Trees), Concurrent Refresh, Fast `discover` & Fast `impact` ([`src/delivery.rs`](../src/delivery.rs), [`src/refresh.rs`](../src/refresh.rs), [`src/discover.rs`](../src/discover.rs), [`adapters/explorers/impact.ts`](../adapters/explorers/impact.ts))**
   - Adds a pure-Rust RFC 1950/1951 DEFLATE decoder and loose Git commit/tree reader (`try_ls_tree_loose`) eliminating the final workflow `git ls-tree` spawn (`1 -> 0` total workflow `git` spawns) and overlaps delivery/refresh preparation (`deliver_prepare_verify` **-13.0%**, `task_refresh_4` **-41.8%**, `195.0 -> 113.5 ms`).
   - Adds targeted byte-level `package-lock.json` scanning + typed `PackageManifest` parsing in `src/discover.rs` (`discover_cli` **-71.9%**, `24.7 -> 6.9 ms`) and removes cold ICU `localeCompare` + adds single-pass `discoverForImpact` and cached resolution in `adapters/explorers/impact.ts` (`impact_full` **-36.8%**, `38.8 -> 24.5 ms`).

---

## Round-7 Direct Rolldown Storybook & Histoire Engines, Zero-Stall Vendor/Spares & Fast Transport/ZIP

Round-7 brings the Direct Rolldown zero-Vite architecture to both Storybook and Histoire, eliminates warm vendor stalls and peer-slot contention, optimizes Chromium capture & offline portable export, removes Zod/SDK overhead on MCP hot calls, and adds zero-staging session ZIP roundtrips—delivering a **-11.0% quiet reduction (`4,021.4 ms -> 3,580.7 ms`; 3-pass interleaved A/B -12.4% median / -13.4% avg / -13.1% best down to `3,550.3 ms`)** with **0 workflow `git` spawns** and **26/26 (100%)** effectiveness:

1. **Direct Rolldown Storybook Engine ([`adapters/explorers/fast.ts`](../adapters/explorers/fast.ts))**
   - Adds static eligibility inspection (`inspectRolldownStorybook`), a pure-JS CSF3 static `index.json` indexer (`indexStorybookStatic`), and direct Rolldown preview + `sb-vendor-v6` (`minify: true` preserved) bundling bypassing `storybook/dist/core-server`, `loadAllPresets`, `@storybook/builder-vite`, and `vite.build` on standard Vite-backed React/Vue Storybooks (with automatic `RolldownStorybookBailoutError` fallback for `viteFinal`, MDX, custom addons, CSS preprocessors, `.env`, or dynamic CSF)—cutting `storybook/build` total by **-50.2%** (`731.5 -> 364.4 ms`, p50 `39.7 -> 10.0 ms`), `storybook_cold` by **-27.5%** (`848.9 -> 615.4 ms`, `582.1 ms` A/B best), `storybook_parallel_4` by **-20.3%** (`285.7 -> 227.6 ms`), and `storybook_warm` by **-19.0%** (`136.8 -> 110.8 ms`).

2. **Direct Rolldown Histoire Engine ([`adapters/explorers/histoire-fast.ts`](../adapters/explorers/histoire-fast.ts))**
   - Adds direct Rolldown sandbox bundling (`tryRunRolldownHistoireBuild`) and a cached direct `vue/compiler-sfc` plugin with direct Rolldown `hst-vendor-v7` prebundling (`minify: true` preserved), sandbox protocol pruning, empty setup chunk inlining, and automatic Vite fallback for `#controls`/`<Hst*>`, `<docs>`/`.story.md`, dynamic stories, or custom Vite plugins—cutting `histoire/build` total by **-26.1%** (`702.8 -> 519.5 ms`, p50 `41.4 -> 16.1 ms`), `histoire_parallel_4` by **-34.5%** (`272.1 -> 178.3 ms`), and `histoire_warm` by **-24.8%** (`113.9 -> 85.7 ms`).

3. **Zero-Stall Vite-App Prebundling & Overlapped Build Setup ([`adapters/explorers/vite-app-fast.ts`](../adapters/explorers/vite-app-fast.ts), [`adapters/explorers/build.ts`](../adapters/explorers/build.ts), [`adapters/explorers/app-worker.ts`](../adapters/explorers/app-worker.ts), [`adapters/explorers/worker.ts`](../adapters/explorers/worker.ts))**
   - Defers static imports of `vite-app-fast.ts`, `catalog.ts`, and `settings.ts` from `build.ts`, overlaps `prepareRolldownAppPlan` + version-matched `preloadHostRolldown` with `installAsync()`, adds static CJS export extraction (`extractCjsExportsStatic`), starts `prebundleVendorWithRolldown` in `buildEnd` (`minify: true` preserved), and pre-warms Rolldown on peer slots—cutting `preview_build_cold` (`487.3 -> 410.8–457.5 ms`), `preview_build_parallel_4` (`160.7 -> 149.4 ms`), and eliminating the `vendorPending` stall on `preview_build_warm`.

4. **Capture Pool Tuning & Zero-Threadpool-Queue Portable Exports ([`scripts/render.ts`](../scripts/render.ts), [`scripts/portable.ts`](../scripts/portable.ts))**
   - Configures asymmetric warm spares (`3` on `primarySlot`, `2` on slots 1–3 = 9 total) with `onlyWhenEmpty` immediate refill + `100 ms` idle top-up, skips redundant `'light'` `Emulation.setEmulatedMedia`, narrows `MutationObserver` scopes, and removes `READY_HARNESS_SCRIPT` on portable spares.
   - Replaces libuv-queued `realpath`/`stat`/`inflateAsync` in `scripts/portable.ts` with synchronous `localFileSync`/`statSync`/`inflateSync` + in-place scanline unfiltering, single base64 PNG decode, lean `PORTABLE_VISUAL_CHECK_FN`, and single-allocation PNG assembly—cutting `artifact_export_html` by **-20.8%** (`63.8 -> 50.5 ms`), `artifact_export_pdf_4` by **-14.2%** (`108.7 -> 93.3 ms`), and `core/shell.exit:portable` p50 by **-13.7%** (`100.9 -> 87.1 ms`).

5. **Fast MCP/CLI Transport, Lock-Free `PreviewCache` & Smart `BuildPool` Warmup ([`scripts/mcp.ts`](../scripts/mcp.ts), [`src/main.rs`](../src/main.rs), [`src/client.rs`](../src/client.rs), [`src/server.rs`](../src/server.rs), [`src/build_pool.rs`](../src/build_pool.rs), [`src/jobs.rs`](../src/jobs.rs), [`src/render_pool.rs`](../src/render_pool.rs), [`src/store.rs`](../src/store.rs))**
   - Compiles structural tool-input validators in `scripts/mcp.ts` bypassing per-call Zod/SDK overhead on valid `tools/call` requests with persistent `PoolSocket` wrappers and `Buffer`-level `task.get` memo hits (`mcp_roundtrip_15` **-24.0%**, `31.5 -> 23.9 ms`; `4.4 ms` on release).
   - Adds passthrough JSON validation and zero-copy `request_to_writer` streaming in `src/client.rs` (`cli_roundtrip_15` **-15.3%**, `91.3 -> 77.3 ms`), upgrades `PreviewCache` to `RwLock` + symlink-free cache loads and expands inline fast API handlers in `src/server.rs`, caches `deps_fingerprint` and short-circuits peer `warmup_slots` when an existing hot slot already builds in `<= 80 ms` in `src/build_pool.rs`, and adds zero-clone `Store::inspect` + `prepare_cached` in `src/store.rs`.

6. **Zero-Staging Session ZIPs, `pidfd` Verification, Parallel Source & Fast Impact ([`src/portable.rs`](../src/portable.rs), [`src/delivery.rs`](../src/delivery.rs), [`src/verification.rs`](../src/verification.rs), [`src/verification/runner.rs`](../src/verification/runner.rs), [`src/refresh.rs`](../src/refresh.rs), [`src/source.rs`](../src/source.rs), [`adapters/explorers/impact.ts`](../adapters/explorers/impact.ts))**
   - Adds direct zero-staging `export_session` with inode read deduplication and in-memory `try_import_session_direct` overlapped with `source::capture` (`session_export_zip` **-10.8% to -25.4%**, `session_import_zip` **-13.0%**).
   - Adds Linux `SYS_pidfd_open`+`poll` wait, single-pass `source::copy_tree_and_hash`, `source::diff_known`, chunked parallel `source::verify_with_fast_meta`, unrolled debug `Sha1::compress`, and fixed `extractObjectVersion` + zero-closure `scanJsImports` in `adapters/explorers/impact.ts` (`impact_full` **-11.5%**, `task_bind_monorepo` **-6.6%**, `review_record` **-14.4%**, `freshness_check_monorepo` **-13.0%**).
