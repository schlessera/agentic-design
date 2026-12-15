<div align="center">

<img src="assets/icon.svg" width="68" height="68" alt="Agentic Design icon">

# Agentic Design

**A local spatial design workspace driven by your coding agent.**  
Explore real UI directions side by side, refine every state in place, and land one verified Git patch—without throwaway mockups or design handoffs.

[![Version](https://img.shields.io/badge/version-0.1.0_RC-2f56d9?style=flat-square)](docs/milestones.md)
[![License](https://img.shields.io/badge/license-Apache--2.0-14825b?style=flat-square)](LICENSE)
[![Stack](https://img.shields.io/badge/React_%26_Vue-Storybook_%26_Histoire-334155?style=flat-square)](docs/product-spec.md)
[![Platforms](https://img.shields.io/badge/macOS_%C2%B7_Linux_%C2%B7_WSL2-local--first-64748b?style=flat-square)](packaging/README.md)

[Why It’s Different](#why-agentic-design-is-different) ·
[Use Cases](#what-you-can-use-it-for) ·
[Visual Walkthrough](#how-it-works-one-conversation-two-canvases) ·
[Quick Start](#quick-start) ·
[Architecture](#architecture-and-local-first-security) ·
[Docs](#documentation)

<br>

<img src="assets/readme/hero.png" width="100%" alt="Agentic Design flow: source code expands into live numbered UI alternatives (1a–1d), combines selected parts into a locked direction (2b), and lands as a verified Git patch">

</div>

---

## The Point

Designing UI with coding agents usually leaves you stuck between two bad options:

- **Chatting with a coding agent in place** lets you try one edit at a time in your working tree—hard to compare layout tradeoffs, easy to tangle experiments with real work, and exhausting to steer through screenshots.
- **Standalone design tools & hosted AI builders** generate disposable mockups outside your codebase—fake components, missing states and keyboard behavior, no awareness of uncommitted edits, and a painful handoff where an engineer or second agent has to rebuild everything from scratch.

**Agentic Design puts your coding agent in charge of a live, local spatial canvas backed by your real code.**

- **Real components from Round 1** — Every preview (`Current`, `1a–1e`, `2a–2c`) runs your project’s actual **React or Vue** components, **Storybook** stories, **Histoire** variants, or application screens—including uncommitted working changes—without touching your Git tree or staging area.
- **Steer in words, not drag-and-drop** — Interact with live previews side by side, click any region to attach an exact reference, and say *"Keep the header of `1b` and the footer of `1d`."* Your agent authors the source, visually self-reviews each candidate before reveal, and tracks every revision.
- **One session, zero lock-in** — Work from the visual canvas or directly inside **Pi**, **Codex in T3 Code**, **MCP**, or the **CLI**. Uses your coding agent’s existing model access, runs locally on your machine, and ships under **Apache-2.0**.

---

## Why Agentic Design Is Different

| Capability | Vector Design Tools *(Figma, Penpot)* | Hosted AI UI Builders *(v0, Lovable, Claude Design)* | Chat-Only Coding Agents | Storybook / Histoire Alone | **Agentic Design** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Runs your **real components, tokens & dirty checkout** | — | Partial / sync | Yes (1 at a time) | Yes (1 at a time) | **Yes — isolated copy per variant** |
| **Live side-by-side rounds** with synchronized clicks | Static frames | Single preview | — | — | **Yes (`Current` + `1a–1e` → `2a–2c`)** |
| **Visual self-review gate** before alternatives appear | — | — | Manual | — | **Yes — Component & Screen views** |
| **In-place State Canvas** for edge cases, themes & widths | Manual variants | — | Manual | Catalog only | **Yes — stable positions & history** |
| **Zero-handoff verified Git patch** (app + stories + tests) | Handoff needed | Copy / export | Direct edit | — | **Yes — Design vs. Full-feature diff** |
| **Local-first, Apache-2.0**, bring your own agent & model | Cloud / self-host | Hosted / locked | Local | Local | **Yes — Rust service + SQLite** |

### Three deliberate product bets

1. **No direct manipulation of pixels.** You never waste time nudging layers in a parallel design document that drifts from production. Clicking a region on the canvas never mutates code—it attaches an exact `(task, revision, view, state, region)` reference to your next message so the agent updates the real source.
2. **Two canvases, one continuous thread.** Exploring ideas adds chronological rounds (`1a–1e`, then `2a–2c`). Locking a direction (`2b`) switches to a dedicated **State Canvas** where every functional state, theme, and viewport updates *in place* with before/after comparison—never cluttering the board with throwaway duplicates.
3. **Your working tree stays untouched until you confirm.** Every alternative builds in a disposable snapshot of your tracked and non-ignored working files. Exploring, locking, and delegating design choices never write to your checkout, stage files, commit, or open PRs without explicit authorization.

---

## What You Can Use It For

| Use Case | How Agentic Design Helps |
| :--- | :--- |
| **Redesign an existing UI in an active repo** | Open any local checkout with zero repo config—even with uncommitted edits in progress. Compare 5 live layouts against your `Current` UI, combine the best pieces, verify stories & tests, and inspect a clean diff separating *Design changes* from the *Full feature*. |
| **Prototype from a blank brief—then adapt to a repo** | Start standalone with **HTML+CSS**, **React**, **Vue**, either framework with **[UI SDK](https://ui-sdk.dev/)**, or any trusted **Git template**—no Git repo needed. Explore visual identity alongside your screens, then export a source ZIP / interactive HTML prototype or **Adapt to a checkout** while comparing side by side. |
| **Point-and-design from your running app or explorer** | Drop the dev-only inspector (`sdk/inspector.ts`) into your app, Storybook, or Histoire. Click **Inspect → Design this** on any live element to open the workspace anchored to that exact component, viewport, theme, and state. |
| **Delegate routine UI work unattended** | Let your agent pick among reversible visual directions within configurable **round, alternative, time, and hard spending-ceiling budgets** ([Automation & Budgets](docs/automation.md)). Intervene anytime—saying *"Let me choose"* immediately reserves the decision for you. |
| **Enforce visual review discipline in CI** | Require automatic visual checks on user-visible changes (even catalog/copy edits that subtly break layouts) and validate unsigned local review evidence in CI with `design ci -`—no model API keys required in CI. |
| **Embed in developer tools or recover archives** | Drive every workspace operation headlessly via `design mcp`, `design call`, or the framework-independent **TypeScript SDK**, embed the complete workspace in a React/web host, or import downloaded **Claude Design** HTML/ZIP archives locally. |

---

## How It Works: One Conversation, Two Canvases

<p align="center">
  <img src="assets/readme/workflow-loop.svg" width="100%" alt="Workflow diagram: 1. Explore live directions in Round 1, 2. Combine and converge in Round 2, 3. Lock direction and complete every state on Canvas 2, 4. Verify checks and land one Git patch">
</p>

> Want to click through the full flow offline first? Open the interactive [Brain Kit Model Picker walkthrough](docs/research/brain-kit-walkthrough.html).

### 1. Explore & Combine Live Directions

Ask for several directions from either the canvas or your coding conversation—for example: *"Make it obvious which model this chat uses and which changes apply only to the next message. Give me four directions."*

The agent builds each alternative in an isolated copy of your project, visually inspects the render before revealing it, and mounts live previews side by side next to **Current UI**. Toggle **Component** (isolated story) vs. **Screen** (full app context), switch themes and viewports together, and interact across all tiles synchronously (or turn sync off for independent testing).

When you spot parts you like, name them in plain English—or click a region to attach exact preference and constraint tags—and generate the next round with clickable lineage:

<p align="center">
  <img src="assets/readme/workspace-explore.png" width="100%" alt="Agentic Design Explore Canvas showing Current UI beside Round 2 alternatives 2a, locked 2b, and 2c with dashed lineage curves from Round 1 and conversation reference tags for 1b header and 1d footer">
</p>

- Choose **Ask only** when you want critique, tradeoffs, or a recommendation without spending a round.
- Take **exact frame captures** (via `design browser TASK_ID`) whenever transient hover/open menu state matters, or run `design compare TASK_ID 2` from the terminal for labeled captures and a direct link to round 2.
- Lock a single part (like a footer) while keeping exploration open, or lock the whole direction (`2b`) to move to state coverage.

### 2. Lock a Direction & Complete Every State

Locking **2b** (`design lock TASK_ID 2b` or the **Lock** button) opens the **State Canvas**. The agent inventories your stories, app call sites, breakpoints, themes, keyboard flows, and error/empty cases into stable tile positions.

Refine any case in place—for instance, *"In the unavailable state, explain why I can’t switch. Keep everything else as it is."*—while keeping its position, comments, and previous revision available for before/after comparison. If the underlying repository changes while the task is open, previews automatically refresh and mark themselves **Awaiting review** without waking the agent or spending model tokens.

<p align="center">
  <img src="assets/readme/workspace-states.png" width="100%" alt="Agentic Design State Canvas showing verified live states of direction 2b across Dark Desktop, Pending Override, and Paper Phone Handoff Unavailable sheet">
</p>

### 3. Verify & Land One Clean Patch

Once every required state passes visual review in both **Component** and **Screen** views, switch to **Review**. Inspect the exact **Design changes** (against your captured working snapshot) or the **Full feature** (against the base Git commit), run project verification checks (typecheck, unit/interaction tests, explorer builds) against the replayed patch, and apply or undo with explicit confirmation (`design apply TASK_ID PATCH_ID` / `design undo TASK_ID PATCH_ID`)—or let your coding agent handle commits and PRs under its original permissions.

<p align="center">
  <img src="assets/readme/workspace-review.png" width="100%" alt="Agentic Design Patch Review showing verified status, passing visual and project checks, Design changes vs Full feature diff toggle, and Apply patch confirmation">
</p>

---

## Quick Start

> **Status (`0.1.0` local release candidate):** Public npm packages are pending publication. You can run the full release candidate today from source (below) or [build a local archive](packaging/README.md#build-from-source). Linux x64 and WSL2 (including Windows Edge session recovery after service restart) have been exercised; [native macOS validation](packaging/README.md#native-macos-release-check) and [WSL2 distribution-restart recovery](packaging/README.md#native-wsl2-release-check) remain pending. The local workspace runs independently of any model provider; generating designs requires a coding agent.

### Start from source (available now)

**Prerequisites:** Stable Rust + Cargo, a C compiler, Git, Node.js `22.18+`, npm, and Playwright Chromium system libraries. Python `3.9+` is also needed for ZIP imports, project exports, and private session transfers.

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

- **Open checkout** — Discovers React or Vue packages, Storybook stories, and Histoire variants *before running any project code*. Projects without an explorer can preview components immediately using a temporary Storybook without touching the checkout.
- **Start from scratch** — Create a persistent standalone project with HTML+CSS, React, Vue, React/Vue + [UI SDK](https://ui-sdk.dev/), or a trusted Git template (no `Current` baseline tile by default; you can also disable `Current` for greenfield features inside an existing repo). Personal defaults live in `$DESIGN_HOME/settings.json`, e.g. `{"newProject":{"starter":"react-ui-sdk","explorer":"storybook","execution":"native"}}`.
- **Import** — Reopen a portable Agentic Design session ZIP (standalone or paired with a matching checkout) or inspect a downloaded **Claude Design** HTML/ZIP archive.

### Install via npm or GitHub Release *(once published)*

Requires Node.js `22.18+` on macOS or glibc Linux (including WSL2). npm installs the prebuilt native Rust binary for your platform with no compile step:

```sh
# Try without global install
npx @schlessera/agentic-design setup
npx @schlessera/agentic-design

# Or install the `design` CLI globally
npm install --global @schlessera/agentic-design
design setup
design studio
```

Standalone archives are also planned for each [GitHub release](https://github.com/schlessera/agentic-design/releases) ([archive instructions](packaging/README.md#install-from-an-archive)).

### Prefer the CLI?

Every starting point is available directly from your terminal or coding agent:

```sh
# Inspect a checkout before authorizing code execution
design discover /path/to/checkout

# Open a trusted checkout with an initial design brief
design open /path/to/checkout --trust '{"brief":"Explore a clearer model picker","count":5}'

# Start a standalone project without Git
design new react-ui-sdk --trust '{"name":"Journal","brief":"Design the saved pages view","count":5,"options":{"explorer":"storybook"}}'

# Open a managed Chromium window (supports exact frame captures) or print a fresh 5-min pairing link
design browser TASK_ID
design url TASK_ID
```

> **Note:** Pairing links expire in 5 minutes and should stay private. Regular browsers work for live previews, while exact frame captures require the managed Chromium binding from `design browser TASK_ID` (replayed captures are identified separately).

---

## Connect Your Coding Agent

Agentic Design works with your coding agent’s existing model access—either persistently across sessions or temporarily for a single task:

| Agent / Host | How to Connect | Details |
| :--- | :--- | :--- |
| **Pi (terminal or canvas-launched)** | Run Pi with the extension (`pi -e "$APP/adapters/hosts/pi.ts"`) and enter `/design-attach TASK_ID`, or launch a temporary Pi session directly from the canvas after confirmation. | [Pi setup guide](adapters/hosts/README.md#pi-terminal) |
| **Codex in T3 Code** | Attach the T3 listener via T3’s outside-agent MCP interface so canvas feedback queues safely on the bound Codex thread without answering unrelated prompts. | [T3 Code setup guide](adapters/hosts/README.md#codex-in-t3-code) |
| **Any MCP or CLI agent** | Run `design mcp` as a local stdio MCP server, or call `design call OPERATION -` with JSON on stdin. Unclaimed requests wait durably in the task inbox. | [MCP & SDK guide](packaging/README.md#agent-tools) |

- **Delegating decisions:** For unattended runs, delegate reversible choices in the task; projects with a strict [automation policy](docs/automation.md) can require explicit confirmation via `design confirm TASK_ID decision.set '{"decision":"agent"}'` (use `"reviewer"` to reserve the next choice). Delegation never authorizes checkout writes.
- **Recovering a disconnected agent:** Run `design resume TASK_ID` or click **Choose another agent** on the canvas to review and confirm a replacement session without losing rounds, images, or pending feedback.
- **Standalone → Checkout continuity:** Download a locked standalone design as a source ZIP, or click **Adapt to a checkout** to open a linked task for your repository. Once the adapted patch is applied and verified in the destination checkout, the project transitions cleanly while keeping original revisions in history.

---

## Architecture and Local-First Security

<p align="center">
  <img src="assets/readme/architecture.svg" width="100%" alt="Architecture diagram: Browser Canvas, Coding Agents, and CLI/MCP/SDK all talk to one local Rust service backed by SQLite, isolated disposable source copies, separate-origin native or Docker previews, and confirmation-gated patch delivery">
</p>

- **One local Rust service per OS user** — Coordinates durable SQLite (WAL) state, SHA-256 evidence storage, task authority, budgets, and TypeScript worker processes (`Storybook`, `Histoire`, `Playwright`). All data lives privately under `$DESIGN_HOME` (default `~/.local/share/agentic-design`, outside your repository). Back up cleanly with `design call service.backup '{"path":"/absolute/new/directory"}'`.
- **Trust boundary & optional Docker isolation** — **Only run trusted projects.** Native builds execute with your OS permissions and copy tracked plus non-ignored working files (keep secrets out of working inputs). To isolate builds and project checks in Docker, build the preview image and select **Docker only** in the UI or `"execution": "container"` in settings (Chromium and your coding agent stay on the host; a missing engine leaves isolated work safely retryable):
  ```sh
  docker build -f packaging/container/Dockerfile -t agentic-design-preview:1 .
  ```
- **Isolated preview origins & remote tunnels** — Binds to loopback only and serves each revision on its own `*.localhost` origin with zero service credentials inside preview frames. For remote dev machines, run `design serve PORT` in the foreground over your existing secure tunnel (keeping browser and preview origins distinct). Stop listeners before `design stop`.
- **Portable exports & Claude Design archive recovery** — Export PNG, PDF, or a runnable single-HTML ZIP from the canvas (serve extracted HTML over local HTTP), or transfer a full private session with `design call session.export '{"taskId":"TASK_ID"}'`. **Claude Design archive** import preserves original files, bundles local React, React DOM, Babel, and Lucide runtimes for supported pages, opens one interactive page at a time via **Find a page**, and reports missing assets or unsupported external dependencies *(exercised on a standalone HTML export and two 141-page ZIP exports from one project; not guaranteed for every export format)*.

---

## Integrating With Your App, Explorer, or Tools

### Launch “Design this” from a running app, Storybook, or Histoire

Add the optional development-only [inspector](sdk/inspector.ts) inside the frame rendering your component to enable **Inspect** and **Design this** in dev builds (excluded from production; keep pairing codes and service credentials out of application bundles):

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

Supply `story`, `variant`, `controls`, or `theme` callbacks for custom controls—the workspace restores matching state and flags unverified differences ([browser examples](tests/explorers-browser.test.ts)). For repositories with no explorer yet, start with temporary Storybook and optionally propose permanent setup with `node "$APP/adapters/explorers/adopt.ts" RESERVED_DIR` on an editable reservation (it stops before writing if Docker is required and a lockfile must change).

### Embed the workspace or script it headlessly

The [TypeScript SDK and full workspace embed](packaging/README.md#headless-sdk-and-full-workspace) share the same service contract as the CLI and MCP server—with zero UI framework dependency in target applications. See [EmbeddedWorkspace.jsx](examples/embedded-react/EmbeddedWorkspace.jsx) for embedding the Vue workspace inside a React host.

<details>
<summary><strong>Agent operation contract (MCP, CLI &amp; CI verification)</strong></summary>

<br>

Run `design mcp` for stdio MCP or `design call OPERATION -` with JSON on stdin (include the active listener’s `claimId` on bound tasks; run `design --help` for the full operation list). MCP intentionally omits trust grants, host controls, and checkout write approvals—use the private CLI for verification and approval commands.

| Step | Service operations | Agent action |
| :--- | :--- | :--- |
| **A5** | `task.get`, `feedback.submit`, `evidence.read`, `feedback.reply` | Read the brief and exact references. Use a stable `requestId` for retries. For advice only, submit with `ask: true` and reply with `eventId` and `text`. |
| **A6** | `round.reserve` | Pass `taskId` and `eventId`. Edit each returned slot’s private `dir`. Retrying returns the same slots. |
| **A7** | `preview.build`, `review.record` | Build each `revisionId`, inspect the PNG and diff, and record `observationId` + `note` (plus `screenObservationId` + `screenNote` for Screen view). On defects before reveal, record `passed: false`, re-reserve, fix the returned copy, and review the new build. |
| **A8** | `direction.lock`, `state.inventory`, `state.capture`, `state.review` | Respect who holds the choice. Review the locked revision against real stories and callers and check gaps before delivery. |
| **A9** | `patch.prepare`, `patch.verify`, `patch.inspect` | Pass `taskId`, `revisionId`, and `patchId` to verification with authorized project checks in `commands`. Inspect before retrying an interrupted write. |

- **Working examples:** [Brain Kit driver](scripts/brain-kit-v1.ts) · [Delivery record checks](tests/delivery-record.test.ts)
- **Unsigned CI verification:** `delivery.record` proposes Markdown rationale or unsigned CI evidence. Run `design ci -` with `checkout`, `repository`, protected `base`, and submitted `head` commits (plus optional external `record`). By default it reads `.agentic-design/review.json` against rules from the protected base’s `.agentic-design/ci.json` ([CI fixture](tests/delivery-ci.test.ts); reviewer identity is self-reported).

</details>

<details>
<summary><strong>Development verification &amp; Brain Kit pilot</strong></summary>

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
- Optional integration flags: `DESIGN_EXPLORER_TESTS=1` (framework builds), `DESIGN_CONTAINER_TESTS=1` (Docker preview image), and `DESIGN_REACT_EMBED_TESTS=1` (React host after packaging). Some integration tests require cached npm dependencies. See the [release guide](packaging/release.md) for cross-platform builds and publication.
- **Brain Kit pilot:** With Bun `1.4.4` and a trusted disposable [Brain Kit checkout at `211bacc`](https://github.com/schlessera/brain-kit/tree/211bacc269cc864a5d32c57a52d5d903e2f08c66), run `npm run pilot:v1 -- "$BRAIN_KIT" --trust`. It builds six live previews, combines references, locks **2b**, and verifies states with scripted edits and real browser checks (private report and captures saved under `.local-tools/native-v1-*`).

</details>

---

## Documentation

| Document | What’s Inside |
| :--- | :--- |
| [Product Specification](docs/product-spec.md) | Complete workflows (`W1–W7`), acceptance criteria, and scope commitments |
| [Architecture](docs/architecture.md) | Local Rust service, operation contract, host bridges, preview isolation, and embedding |
| [Automation & Budgets](docs/automation.md) | Mandatory visual checks, delegation policies, exploration limits, and hard spending ceilings |
| [Connecting an Agent](adapters/hosts/README.md) | Step-by-step setup for Pi, managed Pi RPC, Codex in T3 Code, and session handoff |
| [Installation & Packaging](packaging/README.md) | npm, standalone archives, SDK & embedded workspace, and macOS/WSL2 release checks |
| [Milestones](docs/milestones.md) | First-release validation criteria and later-release roadmap |
| [Research & Decisions](docs/research/README.md) | Decisions `D1–D96`, competitive survey, and the [interactive walkthrough](docs/research/brain-kit-walkthrough.html) |

---

Licensed under the [Apache License 2.0](LICENSE).
