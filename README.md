<div align="center">

<img src="assets/icon.svg" width="76" height="76" alt="Agentic Design logo">

# Agentic Design

**A spatial design workspace driven by your coding agent.**  
Compare live UI directions built from your real components, work through every state in place, and land one verified Git patch.

[![Version](https://img.shields.io/badge/version-0.10.0-2f56d9?style=flat-square)](https://www.npmjs.com/package/@schlessera/agentic-design)
[![License](https://img.shields.io/badge/license-Apache--2.0-14825b?style=flat-square)](LICENSE)
[![Stack](https://img.shields.io/badge/React_%26_Vue-Storybook_%26_Histoire-334155?style=flat-square)](docs/product-spec.md)
[![Platforms](https://img.shields.io/badge/macOS_%C2%B7_Linux_%C2%B7_WSL2-local_or_private_server-64748b?style=flat-square)](packaging/README.md)

[How it works](#how-it-works) ·
[Where it fits](#where-it-fits) ·
[Multi-machine Studio](#one-laptop-or-a-private-studio-across-machines) ·
[How it compares](#how-it-compares) ·
[Quick start](#quick-start) ·
[Architecture](#architecture-and-trust-model) ·
[Docs](#documentation)

<br>

<img src="assets/readme/hero.png" width="100%" alt="Agentic Design flow: source code and coding agent expand into live numbered UI alternatives (1a to 1d), combine selected parts into a locked direction (2b), and land as a verified Git patch">

</div>

Ask a coding agent for four ways to rethink a screen. Click through the live results side by side, point at the parts worth keeping, and lock a direction. The same session carries that choice through edge cases, responsive breakpoints, dark and light themes, stories, and tests, while leaving your working tree untouched until you review and apply one clean patch.

Designing UI with coding agents usually traps you between two awkward options. Iterating directly in a chat loop only shows one version at a time and mixes half-baked experiments into your working branch. Moving out to a vector canvas or a hosted AI prototype builder gives you room to compare ideas, but only as mockups that someone still has to rebuild by hand in the actual codebase.

Agentic Design gives you the visual canvas directly on top of your repository:

- **Real code from the first round.** Every tile (`Current`, `1a–1e`, `2a–2c`) runs your project's actual **React or Vue** components, **Storybook** stories, **Histoire** variants, or application screens in isolated browser previews, including your uncommitted changes.
- **Conversation instead of pixel pushing.** Interact with every alternative synchronously, click a region when text alone is vague, and say *"Keep the header of `1b` and the footer of `1d`."* Your agent edits the source, visually checks each render before revealing it, and keeps full revision history.
- **Bring your own coding agent.** Drive the same session from Studio or directly inside **Codex (T3 Code)**, **Claude Code**, **Pi**, **MCP**, or the **CLI**. It uses your agent's existing model access, runs on your own machine or a private server, and is licensed under **Apache-2.0**.

---

## How it works

<p align="center">
  <img src="assets/readme/workflow-loop.svg" width="100%" alt="Workflow diagram: 1. Explore live directions in Round 1, 2. Combine and converge in Round 2, 3. Lock direction and complete every state on Canvas 2, 4. Verify checks and land one Git patch">
</p>

> Want to click through a real example offline first? Open the interactive [Brain Kit model picker walkthrough](docs/research/brain-kit-walkthrough.html).

### 1. Explore and combine live directions

Start from Studio or your coding chat with a plain brief, such as *"Make it obvious which model this chat uses and which changes apply only to the next message. Give me four directions."*

Your agent builds each direction in a disposable copy of your project, inspects the rendered result, and puts the live previews next to **Current UI**. Switch every tile at once between **Component** (isolated story) and **Screen** (full surrounding app), change viewports and themes together, and test interactions in sync across all cards, or turn sync off to inspect one tile on its own.

When specific pieces click, reference them by label or select a region to tag what to keep and what to constrain. The next round appears below with visible lineage linking back to its sources:

<p align="center">
  <img src="assets/readme/workspace-explore.png" width="100%" alt="Agentic Design Explore Canvas showing Current UI beside Round 2 alternatives 2a, locked 2b, and 2c with dashed lineage curves from Round 1 and conversation reference tags for 1b header and 1d footer">
</p>

- Switch to **Ask only** when you want critique, tradeoffs, or a recommendation without generating a new round.
- Lock an individual region (such as a footer) while exploring other parts, or lock the whole direction (`2b`) once you are ready to cover every state.

### 2. Lock a direction and cover every state

Locking **2b** opens the **State Canvas**. Your agent inventories existing stories, call sites, breakpoints, themes, keyboard paths, and failure states into fixed tile positions so nothing gets missed at the end of a redesign.

Feedback here refines states in place instead of creating throwaway rounds. You can say *"In the unavailable state, explain why I can't switch. Keep everything else as it is,"* and compare earlier revisions side by side. If your checkout changes underneath while the task is open, active previews rebuild against the updated files and mark themselves awaiting review without waking your agent or burning tokens.

<p align="center">
  <img src="assets/readme/workspace-states.png" width="100%" alt="Agentic Design State Canvas showing verified live states of direction 2b across Dark Desktop, Pending Override, and Paper Phone Handoff Unavailable sheet">
</p>

### 3. Verify and apply one clean patch

Once every required state passes visual review in both **Component** and **Screen** views, switch to **Review**. Toggle between **Design changes** (diffed against the snapshot taken when exploration started) and **Full feature** (diffed against your base Git commit), run project verification checks against the replayed patch, and apply or undo with explicit confirmation. If your agent has Git permissions, it can then commit, push, and open a PR using its normal tools.

<p align="center">
  <img src="assets/readme/workspace-review.png" width="100%" alt="Agentic Design Patch Review showing verified status, passing visual and project checks, Design changes vs Full feature diff toggle, and Apply patch confirmation">
</p>

---

## Where it fits

<p align="center">
  <img src="assets/readme/workflows-triptych.png" width="100%" alt="Three core workflows: redesigning an existing repository mid-feature, starting from scratch and adapting into a repo, and clicking Design this inside a running app">
</p>

- **Redesigning a feature mid-stream.** Point Studio at any local checkout with zero repository configuration, even with staged and unstaged changes in progress. Explore alternatives on top of your live working files, verify stories and tests, and land one clean patch without stashing or tangling unrelated edits.
- **Starting from a blank brief, then moving into a repo.** Start standalone (no Git repo required) with HTML+CSS, React, Vue, React or Vue with [UI SDK](https://ui-sdk.dev/), or any trusted Git template. Refine the layout, export PNG, PDF, source ZIPs, or interactive HTML prototypes, or click **Adapt to a checkout** later to compare your approved design directly against a target repo's own components. You can also import downloaded **Claude Design** HTML or ZIP archives locally to inspect and recover pages.
- **Launching "Design this" from a running app.** Drop the optional dev-only [inspector](sdk/inspector.ts) into a Vite app, Storybook, or Histoire. Select any live element and click **Design this** to jump straight into a workspace anchored to that exact component, viewport, theme, and state.
- **Delegating routine UI passes with guardrails.** Let a connected agent iterate and choose among reversible visual directions unattended, bounded by round, variation, time, and hard spending ceilings ([Automation and budgets](docs/automation.md)). Saying *"Let me choose"* or *"Show me another round"* takes the next decision back immediately.
- **Enforcing visual review in CI and embedding headlessly.** Repositories can require visual review records on user-visible changes and verify them in CI with `design ci` (no model access or API keys needed in CI), or drive and embed the entire workspace through the CLI, stdio MCP, and [TypeScript SDK](packaging/README.md#headless-sdk-and-full-workspace).

---

## One laptop or a private Studio across machines

Agentic Design runs cleanly on one machine out of the box with `design studio`. When you work across a desktop, a laptop, a tablet, or a dedicated dev box, you can also run a **private central Studio** (`design server`) behind your own HTTPS reverse proxy or Tailscale Serve, with no third-party account and no public endpoint.

<p align="center">
  <img src="assets/readme/hybrid-studio.png" width="100%" alt="Hybrid multi-machine Studio: a local developer workstation keeps code, builds, and coding agent behind a local boundary while sharing tasks over an outbound encrypted connection to a private central Studio reviewed from laptops and tablets">
</p>

- **Review from any paired device.** Connect from a laptop using `design client` (no local checkout, Chromium install, or open inbound ports needed on the reviewing machine), or pair a tablet browser directly using private wildcard HTTPS previews.
- **Share local checkouts without moving your code.** With hybrid workers, your laptop can keep an active Git branch, uncommitted changes, local builds, Chromium, and its coding agent right where they live, while sharing just that design task into central Studio over an **outbound** connection. Shared worker tasks appear side by side with server projects:

<p align="center">
  <img src="assets/readme/studio-hybrid.png" width="100%" alt="Private central Studio showing server projects alongside live shared worker checkouts from macbook-pro and linux-dev, plus task-sharing commands">
</p>

- **Build previews on the server when you choose.** Preview builds stay on your laptop by default. With a `--builds` invitation and [explicit permission for a specific checkout](packaging/server.md#build-worker-previews-on-the-server), the worker sends source snapshots (including uncommitted edits and drafts) to Docker on the server, while Chromium, the coding agent, patch verification, and delivery remain on the checkout machine.

- **Local approval by default and idle-aware rolling updates.** Central reviewers can inspect live previews, leave feedback, lock directions, and verify patches on a shared worker task, while applying or undoing changes on disk still requires explicit confirmation on the originating machine by default (unless you opt in with `--allow-apply`). From the same Studio header, paired administrators can inspect new releases and roll out updates across connected workers one at a time while busy preview builds and agent turns finish; the server restarts last without dropping open tabs or unsent drafts:

<p align="center">
  <img src="assets/readme/studio-worker-updates.png" width="100%" alt="Shared worker patch review showing remote preview build provenance and local approval command for macbook-pro alongside the Studio network update panel with v0.5.0 changelog and per-machine rollout status">
</p>

See the [private central workspace guide](packaging/server.md) for Tailscale Serve setup, Linux background services, worker task sharing, and access revocation.

---

## How it compares

| | Vector Design Tools *(Figma, Penpot)* | Hosted AI UI Builders *(v0, Lovable, Claude Design)* | Chat-Only Coding Agents | Storybook / Histoire Alone | **Agentic Design** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Real components, tokens, and dirty checkout** | No | Partial / sync | Yes (1 at a time) | Yes (1 at a time) | **Yes (isolated copy per variant)** |
| **Live side-by-side rounds and synced clicks** | Static frames | Single preview | No | No | **Yes (`Current` + `1a–1e` → `2a–2c`)** |
| **Visual self-review before reveal** | No | No | Manual | No | **Yes (Component and Screen views)** |
| **In-place State Canvas for edge cases** | Manual variants | No | Manual | Catalog only | **Yes (stable grid and history)** |
| **Zero-handoff patch (app, stories, tests)** | Handoff needed | Copy / export | Direct edit | No | **Yes (Design vs. Full-feature diff)** |
| **Local-first or private server, BYO agent** | Cloud / self-host | Hosted / locked | Local | Local | **Yes (Apache-2.0, Rust + SQLite)** |

### Core principles

- **Conversation over direct manipulation.** Editing a separate design file always drifts from production code. Clicking a tile or region in Studio attaches an exact reference to that revision, view, state, and region so your agent updates the real source.
- **Two canvases for two phases.** Early exploration appends chronological rounds (`1a–1e`, `2a–2c`), while post-lock refinement updates a fixed grid of functional states in place. Reopening exploration later never discards your state work.
- **Isolated exploration, explicit delivery.** Every alternative builds in a private copy of your snapshot. Exploring, locking a direction, or delegating visual choices never modifies your working tree, stages files, or opens a PR without your approval.

---

## Quick start

Requires **Node.js 22.18+** and **Git** on macOS, glibc Linux, or WSL2. npm downloads the prebuilt native binary for your platform with no local compilation.

### 1. Set up a repository for your coding agent

Run this inside your project on the machine where your coding agent works:

```sh
npx @schlessera/agentic-design init
```

The wizard inspects your framework and component explorer without running project code, lets you pick your agents and built-in skills (`design`, `explore`, `refine`, `review`, `deliver`), shows the exact files it will add, and offers to install Chromium. Reload your agent's instructions or start a fresh session, then try asking:

> Use Agentic Design to compare three ways of presenting the empty state. Reuse our components, show me the live alternatives, and let me choose.

### 2. Connect your agent for live canvas feedback

| Agent / Host | How to connect | Guide |
| :--- | :--- | :--- |
| **Codex or Claude in T3 Code** | Open a writable Codex or Claude conversation in the checkout and run `design connect t3`. Feedback queues automatically and waits during unrelated turns. | [T3 Code setup](adapters/hosts/README.md#codex-or-claude-in-t3-code) |
| **Pi** | Run `design connect pi` in the checkout, or start a temporary Pi session straight from Studio after confirmation. | [Pi setup](adapters/hosts/README.md#pi-terminal) |
| **Claude Code, Codex, and other agents** | `design init` installs project skills directly; run `design connect mcp` if you also want stdio MCP registration. Unclaimed requests stay safely in the task inbox. | [Onboarding & MCP](packaging/README.md#agent-onboarding) |

### 3. Or run Studio standalone first

If you want to try Studio without adding files to a project, install the CLI globally (or run with `npx`) and launch the local project chooser:

```sh
npm install --global @schlessera/agentic-design
design setup
design studio
```

Open the private one-use link printed in your terminal to open a local checkout, start a standalone project from scratch, or import an archive. Want to build from source or install a standalone release archive instead? See [Installation and packaging](packaging/README.md).

---

## Architecture and trust model

<p align="center">
  <img src="assets/readme/architecture.svg" width="100%" alt="Architecture diagram: Studio UI, coding agents, and CLI/MCP/SDK connect to one Rust service with SQLite storage, disposable source snapshots, separate-origin native or Docker previews, confirmation-gated patches, and optional private central server plus outbound workers">
</p>

- **One Rust service backed by SQLite.** Coordinates revision lineage, SHA-256 visual evidence, task authority, automation budgets, preview builds, and fleet updates under a private data directory outside your checkout.
- **Strict preview isolation.** Each revision builds in a disposable source copy and renders on its own separate origin (`*.localhost` locally or `*.previews.*` on a server), keeping service credentials out of preview frames. Only open projects you trust; for extra build isolation, choose **Docker only** in Studio ([container setup](packaging/README.md#run-and-upgrade)).
- **Explicit write boundaries.** Exploration never touches your checkout. Patch application, undo, host changes, and delegated locks require explicit confirmation, and shared worker checkouts keep builds, agents, and patch approval on the originating machine by default.

---

## Documentation

| Document | Contents |
| :--- | :--- |
| [Private central Studio and workers](packaging/server.md) | Private server over HTTPS or Tailscale, paired clients, tablet previews, outbound worker checkouts, server Docker builds, and rolling updates |
| [Installation and packaging](packaging/README.md) | npm setup, `design init` onboarding options, standalone archives, Docker previews, SDK/embedding, and building from source |
| [Connecting an agent](adapters/hosts/README.md) | Guided setup for Codex or Claude in T3 Code, Pi terminal, managed Pi sessions, and task handoff |
| [Automation and budgets](docs/automation.md) | Mandatory visual checks, delegation policies, exploration limits, and hard spending ceilings |
| [Product specification](docs/product-spec.md) | End-to-end workflows, acceptance checks, and scope commitments |
| [Architecture](docs/architecture.md) | How the service stores state, isolates source, builds previews, and delivers patches |
| [Milestones](docs/milestones.md) | What each release added and what comes next |
| [Changelog](CHANGELOG.md) | Changes per release |
| [Contributing](CONTRIBUTING.md) | Setup, test suites, and code structure |
| [Security](SECURITY.md) | What the tool trusts and how to report a vulnerability |
| [Research and decisions](docs/research/README.md) | Design decisions, competitive survey, and the [interactive Brain Kit walkthrough](docs/research/brain-kit-walkthrough.html) |

---

Licensed under the [Apache License 2.0](LICENSE).
