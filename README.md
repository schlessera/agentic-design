<div align="center">

<img src="assets/icon.svg" width="76" height="76" alt="Agentic Design logo">

# Agentic Design

**A local spatial design workspace driven by your coding agent.**  
Explore real UI directions side by side, cover every state in place, and land one verified Git patch—without throwaway mockups or design handoffs.

[![Version](https://img.shields.io/badge/version-0.4.0-2f56d9?style=flat-square)](https://www.npmjs.com/package/@schlessera/agentic-design)
[![License](https://img.shields.io/badge/license-Apache--2.0-14825b?style=flat-square)](LICENSE)
[![Stack](https://img.shields.io/badge/React_%26_Vue-Storybook_%26_Histoire-334155?style=flat-square)](docs/product-spec.md)
[![Platforms](https://img.shields.io/badge/macOS_%C2%B7_Linux_%C2%B7_WSL2-local--first-64748b?style=flat-square)](packaging/README.md)

[How it works](#how-it-works) ·
[Workflows](#workflows) ·
[How it compares](#how-it-compares) ·
[Quick start](#quick-start) ·
[Private server](packaging/server.md) ·
[Connect an agent](#connect-your-coding-agent) ·
[Architecture](#architecture-and-security) ·
[Docs](#documentation)

<br>

<img src="assets/readme/hero.png" width="100%" alt="Agentic Design flow: source code expands into live numbered UI alternatives (1a–1d), combines selected parts into a locked direction (2b), and lands as a verified Git patch">

</div>

Ask a coding agent for five ways to improve a screen. Try the live results side by side, tell the agent which parts work, then lock a direction. The same task carries your choice through edge cases, responsive breakpoints, component stories, and tests—leaving your working tree untouched until you review and apply one clean patch.

Working on UI with coding agents usually pulls you between two awkward extremes. Editing in place inside a chat loop lets you judge only one version at a time and tangles experiments with unfinished work. Moving out to a vector editor or hosted AI prototype builder gives you a visual surface, but only over simulated components that someone later has to rebuild by hand in the real repository.

Agentic Design bridges that gap locally:

- **Your real code from round one.** Every tile (`Current`, `1a–1e`, `2a–2c`) runs your project’s actual **React or Vue** components, **Storybook** stories, **Histoire** variants, or application screens in isolated browser previews, including your uncommitted changes.
- **Conversation instead of pixel nudging.** Click through live alternatives with synchronized interactions, point to a region when words aren’t enough, and say *"Keep the header of `1b` and the footer of `1d`."* Your agent edits the source, visually reviews each render before revealing it, and preserves every revision.
- **Bring your own coding agent.** Drive the same local session from the browser canvas or directly inside **Pi**, **Codex in T3 Code**, **MCP**, or the **CLI**. It uses your agent’s existing model access, stores everything locally, and is licensed under **Apache-2.0**.

---

## How it works

<p align="center">
  <img src="assets/readme/workflow-loop.svg" width="100%" alt="Workflow diagram: 1. Explore live directions in Round 1, 2. Combine and converge in Round 2, 3. Lock direction and complete every state on Canvas 2, 4. Verify checks and land one Git patch">
</p>

> Want to click through a complete example offline first? Open the interactive [Brain Kit model picker walkthrough](docs/research/brain-kit-walkthrough.html).

### 1. Explore and combine live directions

Start from the canvas or your coding conversation with a plain brief—for example: *"Make it obvious which model this chat uses and which changes apply only to the next message. Give me four directions."*

The agent builds each direction in a disposable copy of your project, visually inspects the render before it appears, and mounts the live results beside **Current UI**. Switch the entire comparison between **Component** (isolated story) and **Screen** (surrounding app), change viewports and themes together, and test controls synchronously across every tile—or disable sync to poke at one preview on its own.

When you see pieces worth keeping, refer to them by label or select a region to attach exact preference and constraint tags. The next round appears below with traceable lineage:

<p align="center">
  <img src="assets/readme/workspace-explore.png" width="100%" alt="Agentic Design Explore Canvas showing Current UI beside Round 2 alternatives 2a, locked 2b, and 2c with dashed lineage curves from Round 1 and conversation reference tags for 1b header and 1d footer">
</p>

- Switch to **Ask only** for critique, tradeoffs, or a recommendation without spending a round.
- Capture an exact frame (via `design browser TASK_ID`) whenever transient state like an open menu or hover matters, or run `design compare TASK_ID 2` from the terminal for labeled captures and a link to round 2.
- Lock a single region (such as a footer) while keeping exploration open, or lock the whole direction (`2b`) to move on to state coverage.

### 2. Lock a direction and complete every state

Locking **2b** (`design lock TASK_ID 2b` or the **Lock** button) opens the **State Canvas**. The agent inventories your existing stories, call sites, breakpoints, themes, keyboard paths, and failure cases into fixed tile positions.

Feedback here refines states *in place* rather than spawning throwaway rounds—for instance, *"In the unavailable state, explain why I can’t switch. Keep everything else as it is."* Earlier revisions stay attached for side-by-side before/after comparison. If the underlying checkout changes while the task is open, active previews rebuild against the new snapshot and mark themselves **Awaiting review** without waking the agent or spending model tokens.

<p align="center">
  <img src="assets/readme/workspace-states.png" width="100%" alt="Agentic Design State Canvas showing verified live states of direction 2b across Dark Desktop, Pending Override, and Paper Phone Handoff Unavailable sheet">
</p>

### 3. Verify and land one patch

Once every required state passes visual review in both **Component** and **Screen** views, switch to **Review**. Toggle between **Design changes** (diffed against the working snapshot captured when exploration began) and **Full feature** (diffed against the base Git commit), run project verification checks against the replayed patch, and apply or undo with explicit confirmation (`design apply TASK_ID PATCH_ID` / `design undo TASK_ID PATCH_ID`). If your coding task has Git authority, your agent can commit, push, and open a PR using its own tools.

<p align="center">
  <img src="assets/readme/workspace-review.png" width="100%" alt="Agentic Design Patch Review showing verified status, passing visual and project checks, Design changes vs Full feature diff toggle, and Apply patch confirmation">
</p>

---

## Workflows

- **Redesigning a feature mid-stream.** Open any local checkout with zero repository configuration, even with staged and unstaged changes in progress. Explore live alternatives on top of your current working files, verify stories and interaction tests, and land a clean patch without stashing or losing unrelated edits.
- **Starting from a blank brief, then moving into a repo.** Begin standalone—no Git repository required—with HTML+CSS, React, Vue, React/Vue + [UI SDK](https://ui-sdk.dev/), or any trusted Git template. Explore visual identity alongside your screens, refine states locally, export a source ZIP or interactive HTML prototype, or click **Adapt to a checkout** to compare your approved design side by side against a target repository’s own components.
- **Launching “Design this” from a running app or explorer.** Drop the optional dev-only [inspector](sdk/inspector.ts) into a Vite app, Storybook, or Histoire. Select any live element and click **Design this** to open the workspace already anchored to that component, viewport, theme, and state.
- **Delegating routine UI work with guardrails.** Let a connected agent pick among reversible visual directions unattended, bounded by configurable round, variation, time, and hard spending-ceiling limits ([Automation & Budgets](docs/automation.md)). Saying *"Let me choose"* or *"Show me another round"* immediately reserves the next decision for you.
- **Checking visual review evidence in CI.** Repositories can mandate visual checks on user-visible changes—including data or copy edits that subtly break layout—and verify unsigned local review records against the proposed merge with `design ci -`, requiring no model access or API keys in CI.
- **Scripting, embedding, or recovering Claude Design archives.** Operate every workflow headlessly via `design mcp`, `design call`, or the framework-independent TypeScript SDK; embed the full workspace inside another web app ([React example](examples/embedded-react/EmbeddedWorkspace.jsx)); or import downloaded standalone **Claude Design** HTML/ZIP archives locally to inspect and run recovered pages.

---

## How it compares

| | Vector Design Tools *(Figma, Penpot)* | Hosted AI UI Builders *(v0, Lovable, Claude Design)* | Chat-Only Coding Agents | Storybook / Histoire Alone | **Agentic Design** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Real components, tokens & dirty checkout** | — | Partial / sync | Yes (1 at a time) | Yes (1 at a time) | **Yes — isolated copy per variant** |
| **Live side-by-side rounds & synced clicks** | Static frames | Single preview | — | — | **Yes (`Current` + `1a–1e` → `2a–2c`)** |
| **Visual self-review before reveal** | — | — | Manual | — | **Yes — Component & Screen views** |
| **In-place State Canvas for edge cases** | Manual variants | — | Manual | Catalog only | **Yes — stable grid & history** |
| **Zero-handoff patch (app + stories + tests)** | Handoff needed | Copy / export | Direct edit | — | **Yes — Design vs. Full-feature diff** |
| **Local-first, Apache-2.0, BYO agent** | Cloud / self-host | Hosted / locked | Local | Local | **Yes — Rust service + SQLite** |

### Design principles

- **Conversation over direct manipulation.** Direct editing of a separate design representation always creates drift from production code. Here, clicking a tile or region only attaches an exact `(task, revision, view, state, region)` reference so the agent changes the real source.
- **Two canvases for two phases.** Divergence and polish behave differently: exploration appends chronological rounds (`1a–1e`, `2a–2c`), while post-lock refinement updates a stable grid of functional states in place. Reopening exploration later never discards your state work.
- **Isolated exploration, explicit delivery.** Every alternative builds in a private copy of your working snapshot. Exploring, locking a direction, or delegating visual choices never mutates your checkout, stages files, or publishes a PR without authorization.

---

## Quick start

Run this in your project on the machine where the coding agent works. Use Node.js 22.18+ and Git on macOS, glibc Linux or WSL2.

```sh
npx @schlessera/agentic-design init
```

Choose your agents and skills, review the proposed files and confirm. Setup can install Chromium. Reload your agent's instructions or start a fresh session in the checkout. Then try asking

> Use Agentic Design to compare three ways of presenting the empty state. Reuse our components, show me the live alternatives and let me choose.

For automatic canvas feedback in **T3 Code**, open a writable Codex conversation in this checkout and run `npx @schlessera/agentic-design connect t3`. Select the design and conversation, approve pairing and keep the terminal open. See [onboarding and lifecycle](packaging/README.md#agent-onboarding) and [guided connections](adapters/hosts/README.md#guided-connection).

To share a workspace across machines, [run a private server](packaging/server.md). The same CLI runs the server, opens a paired client and coordinates updates. Checkouts and builds run on the server by default. A [worker can share a local task](packaging/server.md#a7--review-a-checkout-on-another-machine) for central review while keeping its checkout, builds, agent and patch delivery on the originating machine.

To try Studio without changing your project, [install via npm](#install-via-npm-or-github-releases), start from source or [build a local archive](packaging/README.md#build-from-source). The workspace runs locally without a model provider. Generating new designs requires a coding agent.

### Start from source

**Prerequisites:** Stable Rust with Cargo, a C compiler, Git, Node.js `22.18+`, npm, and system libraries required by Playwright Chromium. Python `3.9+` is also required for ZIP imports, project exports, and private session transfers.

```sh
npm ci
npx playwright install chromium
npm run build
cargo build --locked
export APP="$PWD"
export PATH="$APP/target/debug:$PATH"
design studio
```

Open the private one-use pairing link printed in your terminal to launch the local project chooser:

<p align="center">
  <img src="assets/readme/studio-launch.png" width="88%" alt="Agentic Design Studio project chooser showing Open checkout, Start from scratch, Import tabs and Recent projects list">
</p>

- **Open checkout** inspects React or Vue packages, Storybook stories, and Histoire variants *before running any project code*. Repositories without an explorer can preview components immediately in a temporary Storybook without modifying the checkout.
- **Start from scratch** creates a persistent standalone project (HTML+CSS, React, Vue, React/Vue + [UI SDK](https://ui-sdk.dev/), or a trusted Git template) with no `Current` baseline tile by default. You can also turn off `Current` for greenfield features inside an existing repo. Personal defaults live in `$DESIGN_HOME/settings.json`, for example `{"newProject":{"starter":"react-ui-sdk","explorer":"storybook","execution":"native"}}`.
- **Import** opens a portable Agentic Design session ZIP (standalone or paired with a matching checkout) or a downloaded **Claude Design** HTML/ZIP archive.

### Install via npm or GitHub Releases

Requires Node.js `22.18+` on macOS or glibc Linux (including WSL2). npm installs the prebuilt native Rust binary for your CPU without compiling locally:

```sh
# Run without installing globally
npx @schlessera/agentic-design setup
npx @schlessera/agentic-design

# Or install the `design` CLI globally
npm install --global @schlessera/agentic-design
design setup
design studio
```

Each [GitHub release](https://github.com/schlessera/agentic-design/releases) also includes a [standalone archive](packaging/README.md#install-from-an-archive) containing the same binary.

### From the CLI

Every starting point works directly from your terminal or coding agent:

```sh
# Inspect a checkout before authorizing project code
design discover /path/to/checkout

# Open a trusted checkout with a brief
design open /path/to/checkout --trust '{"brief":"Explore a clearer model picker","count":5}'

# Start a standalone project without Git
design new react-ui-sdk --trust '{"name":"Journal","brief":"Design the saved pages view","count":5,"options":{"explorer":"storybook"}}'

# Open managed Chromium (for exact frame captures) or print a fresh 5-minute pairing link
design browser TASK_ID
design url TASK_ID
```

Pairing links expire in five minutes and should stay private. Any browser can interact with live previews, while exact frame captures require the managed Chromium binding from `design browser TASK_ID` (replayed captures are labeled separately).

---

## Connect your coding agent

Connect an existing agent persistently across sessions or temporarily for a single task:

| Agent / Host | Connection | Guide |
| :--- | :--- | :--- |
| **Pi** | Run `design connect pi` or start a temporary Pi session from the canvas after confirmation. | [Pi setup](adapters/hosts/README.md#pi-terminal) |
| **Codex in T3 Code** | Run `design connect t3`. The listener queues feedback on the selected Codex conversation and holds it during unrelated prompts. | [T3 Code setup](adapters/hosts/README.md#codex-in-t3-code) |
| **Codex, Claude Code and other agents** | Run `design init` for skills and `design connect mcp` for optional stdio registration. Agents can also use the CLI directly. Unclaimed requests stay in the task inbox. | [MCP & SDK](packaging/README.md#agent-tools) |

- **Delegation and takeover:** Projects with a strict [automation policy](docs/automation.md) can require explicit confirmation before an agent locks a direction: `design confirm TASK_ID decision.set '{"decision":"agent"}'` (use `"reviewer"` to reserve the next choice). Delegation never authorizes checkout writes.
- **Session handoff:** If an agent disconnects, run `design resume TASK_ID` or click **Choose another agent** on the canvas to review and confirm a replacement without losing rounds, evidence, or pending feedback.
- **Standalone to repository continuity:** Download a locked standalone design as a source ZIP, or click **Adapt to a checkout** to open a linked task for the target repository. Applying and verifying the adapted patch transitions the project to the live checkout while keeping original standalone revisions accessible in history (reverting the implementation keeps the checkout active and the original available).

---

## Architecture and security

<p align="center">
  <img src="assets/readme/architecture.svg" width="100%" alt="Architecture diagram: Browser Canvas, Coding Agents, and CLI/MCP/SDK all talk to one local Rust service backed by SQLite, isolated disposable source copies, separate-origin native or Docker previews, and confirmation-gated patch delivery">
</p>

- **One local Rust service per OS user.** Coordinates SQLite (WAL) state, SHA-256 evidence storage, task authority, budgets, and TypeScript workers (`Storybook`, `Histoire`, `Playwright`). All state lives privately under `$DESIGN_HOME` (default `~/.local/share/agentic-design`, outside your checkout). Pause edits and run `design call service.backup '{"path":"/absolute/new/directory"}'` for an independent backup (back up external Git checkouts separately).
- **Trust boundary and optional Docker isolation.** **Only run trusted projects.** Native builds run with your OS permissions and network access, copying tracked and non-ignored working files (keep secrets out of those inputs). To isolate builds and project checks in Docker, build the local image and choose **Docker only** in Studio or `"execution": "container"` in settings (Chromium and the agent stay on the host; a missing engine leaves isolated work retryable):
  ```sh
  docker build -f packaging/container/Dockerfile -t agentic-design-preview:1 .
  ```
- **Separate preview origins and remote tunnels.** The service binds to loopback only and assigns each revision its own `*.localhost` origin, keeping service credentials out of preview frames. For remote development over an existing secure tunnel, run `design serve PORT` in the foreground on the checkout machine and forward that loopback port (keeping browser and preview origins distinct). Stop listeners before `design stop`.
- **Portable exports and Claude Design archive recovery.** Export PNG, PDF, or a single interactive HTML ZIP from the canvas (serve extracted HTML over local HTTP), or export a full private session with `design call session.export '{"taskId":"TASK_ID"}'`. **Claude Design archive** import preserves original files, bundles local React, React DOM, Babel, and Lucide scripts for supported pages, opens one interactive page at a time via **Find a page**, and flags missing assets or external dependencies such as fonts *(tested against one standalone HTML export and two 141-page ZIP exports from one project; compatibility with every export format is not established)*.

---

## Integrating with your project

### Open “Design this” from a running app, Storybook, or Histoire

Load the optional development-only [inspector](sdk/inspector.ts) inside the frame rendering your component to add **Inspect** and **Design this** in dev builds. Supply a function that obtains a fresh one-use task URL from your trusted local integration and keep pairing codes and service credentials out of application bundles:

```js
if (import.meta.env.DEV) {
  const { installDesignTools, designURL } = await import('/sdk/inspector.js')
  const dispose = installDesignTools({
    async launch(selection) {
      const link = await freshWorkspaceURL()
      window.location.assign(designURL(link, selection))
    },
  })
  import.meta.hot?.dispose(dispose)
}
```

For custom controls, pass `story`, `variant`, `controls`, or `theme` callbacks; the workspace restores matching inputs and marks missing equivalents as unverified ([browser examples](tests/explorers-browser.test.ts)). For projects without an explorer yet, start with temporary Storybook and optionally propose permanent setup by running `node "$APP/adapters/explorers/adopt.ts" RESERVED_DIR` on an editable reservation (it stops before writing when Docker is required and a lockfile must change).

### Embed the workspace or drive it headlessly

The [TypeScript SDK and full workspace embed](packaging/README.md#headless-sdk-and-full-workspace) share the same operation contract as the CLI and MCP server without adding any UI framework dependency to target applications. See [EmbeddedWorkspace.jsx](examples/embedded-react/EmbeddedWorkspace.jsx) for embedding the Vue workspace inside a React host.

<details>
<summary><strong>Agent operation contract (MCP, CLI, and CI verification)</strong></summary>

<br>

Run `design mcp` for local stdio MCP or `design call OPERATION -` with JSON on stdin (include the active listener’s `claimId` on bound tasks; run `design --help` for the full list). MCP omits trust grants, host controls, and checkout write approvals—use the private CLI for verification and approval commands.

| Step | Service operations | Agent action |
| :--- | :--- | :--- |
| **A5** | `task.get`, `feedback.submit`, `evidence.read`, `feedback.reply` | Read the brief and exact references. Use a stable `requestId` for retries. For advice alone, submit with `ask: true` and reply with `eventId` and `text`. |
| **A6** | `round.reserve` | Pass `taskId` and `eventId`. Edit each returned slot’s private `dir`. A retry returns the same slots. |
| **A7** | `preview.build`, `review.record` | Build each `revisionId`, inspect the PNG and diff, and record `observationId` + `note` (plus `screenObservationId` + `screenNote` for Screen view). On defects before reveal, record `passed: false`, re-reserve, fix the returned copy, and review the new build. |
| **A8** | `direction.lock`, `state.inventory`, `state.capture`, `state.review` | Respect who holds the choice. Review the locked revision against real stories and callers and check gaps before delivery. |
| **A9** | `patch.prepare`, `patch.verify`, `patch.inspect` | Pass `taskId`, `revisionId`, and `patchId` to verification with authorized project checks as argument arrays in `commands`. Inspect before retrying an interrupted write. |

- **Working examples:** [Brain Kit driver](scripts/brain-kit-v1.ts) · [Delivery record checks](tests/delivery-record.test.ts)
- **Unsigned CI verification:** `delivery.record` proposes Markdown rationale or unsigned CI evidence. Run `design ci -` with `checkout`, `repository`, protected `base`, and submitted `head` commit IDs (plus optional external `record`). By default it reads `.agentic-design/review.json` against rules from the protected base’s `.agentic-design/ci.json` ([CI fixture](tests/delivery-ci.test.ts); reviewer identity is self-reported).

</details>

<details>
<summary><strong>Development verification and Brain Kit pilot</strong></summary>

<br>

Build the debug CLI (`cargo build --locked`) before running the Node test suite:

```sh
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
npm run typecheck
npm test
DESIGN_PACKAGE_BROWSER=1 npm run package
DESIGN_PACKAGE_BROWSER=1 npm run package:npm:smoke
```

- Pi tests use offline fixtures and skip if Pi is absent; T3 tests use a local MCP fixture.
- Optional integration flags: `DESIGN_EXPLORER_TESTS=1` (framework builds), `DESIGN_CONTAINER_TESTS=1` (Docker preview image), and `DESIGN_REACT_EMBED_TESTS=1` (React host after packaging). Some integration tests need cached npm dependencies. See the [release guide](packaging/release.md) for cross-platform builds and publication.
- **Brain Kit pilot:** With Bun `1.4.4` and a trusted disposable [Brain Kit checkout at `211bacc`](https://github.com/schlessera/brain-kit/tree/211bacc269cc864a5d32c57a52d5d903e2f08c66), run `npm run pilot:v1 -- "$BRAIN_KIT" --trust`. It builds six live previews, combines references, locks **2b**, and verifies states using scripted edits and real browser checks (private report and captures saved under `.local-tools/native-v1-*`).

</details>

---

## Documentation

| Document | Contents |
| :--- | :--- |
| [Product specification](docs/product-spec.md) | End-to-end workflows (`W1–W7`), acceptance checks, and scope commitments |
| [Architecture](docs/architecture.md) | Local Rust service, operation contract, host bridges, preview isolation, and embedding |
| [Automation and budgets](docs/automation.md) | Mandatory visual checks, delegation policies, exploration limits, and hard spending ceilings |
| [Connecting an agent](adapters/hosts/README.md) | Setup for Pi, managed Pi RPC, Codex in T3 Code, and session handoff |
| [Installation and packaging](packaging/README.md) | npm, standalone archives, SDK and embedded workspace, and macOS/WSL2 release checks |
| [Milestones](docs/milestones.md) | First-release validation criteria and later-release roadmap |
| [Research and decisions](docs/research/README.md) | Decisions `D1–D96`, competitive survey, and the [interactive walkthrough](docs/research/brain-kit-walkthrough.html) |

---

Licensed under the [Apache License 2.0](LICENSE).
