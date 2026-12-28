# Agentic Design architecture

**Reference architecture · Updated for v0.5.0** · [README](../README.md) · [Product specification](product-spec.md#scope) · [Private central Studio](../packaging/server.md) · [Decision record](research/README.md#what-you-chose) · [Brain Kit evidence](research/11-brain-kit.md#observed-in-a-disposable-public-snapshot)

> **Implementation status (`0.5.0`):** The local Rust service, CLI, Vue workspace, host adapters, SDK/embed, and CI verifier described in `A1` through `A10` are implemented in releases `0.1.0` through `0.5.0`. Releases `0.3.0` through `0.5.0` extend this foundation with a private central Studio gateway, idle-aware fleet updates, outbound worker checkouts, and optional Docker preview builds on the server (documented operationally in [packaging/server.md](../packaging/server.md)). The original engineering records (`T1–T9`, `D79–D96`, and `R1–R5`) remain preserved below for design traceability.

**Run one Rust service that your coding agent, CLI, and visual canvas all operate.** The agent authors designs in real source and reviews its renders. The service tracks exactly which snapshot the reviewer saw, isolates previews and checks, and commits decisions durably so you can close the browser, switch agents, or revisit a feature months later without losing what "the footer of 1d" meant.

**Read by concern** · [Runtime](#a1--local-runtime) · [Agent operations](#a2--one-operation-contract) · [Hosts](#a3--the-return-path-to-the-agent) · [Storage](#a4--durable-design-state) · [Source](#a5--source-isolation) · [Previews](#a6--native-previews) · [Canvas](#a7--live-comparison) · [Decisions](#a8--review-and-reconciliation) · [Delivery](#a9--verified-delivery) · [Portability](#a10--portable-work)

<p align="center">
  <img src="../assets/readme/architecture.svg" width="100%" alt="Agentic Design system architecture: Studio UI, coding agents, and CLI/MCP/SDK connect to one Rust service backed by SQLite, disposable source copies, separate-origin native or Docker previews, confirmation-gated patch delivery, and optional private central Studio plus outbound workers">
</p>

## Follow one picker change

The brief is to make the current chat model, a one-message override and the effect of switching backends clear at a glance. These are illustrative identifiers for one run against the [Brain Kit picker](research/11-brain-kit.md#o1--composer-model-choice-and-cross-backend-handoff).

| Step | What someone does | What the system must remember |
| --- | --- | --- |
| B1 · Start | In T3 Code, ask Codex for five directions. Alternatively open the picker in the workspace and choose a connected agent. | Bind this task to the picker feature. Read the actual caller, stories, design rules and working changes. Reserve **1a–1e** against one source snapshot. |
| B2 · Compare | Try the current picker beside the reviewed alternatives. Open the handoff action in **1d** while **1c** is still being corrected. | Each tile has its own running document. Publishing **1c** changes only its reserved slot. The open **1d** stays mounted and focused. |
| B3 · Combine | “I like the header of 1b. Keep the footer of 1d.” | Save the two exact revisions and regions. The header is a preference. Keeping the footer is a constraint. The agent writes complete new alternatives, then checks the result in the state where that footer appears. |
| B4 · Lock | “Lock 2b. Design all the states and edge cases.” | Pin the direction to the reviewed revision. Inventory the six picker stories plus cases owned by the composer. Create stable state tiles. No checkout or Git write follows from the lock. |
| B5 · Refine | “Make the unavailable reason clearer.” | Revise the shared source, retain the tile’s position and compare the old and new evidence. Check other uses of the same component, including the open picker in the app. |
| B6 · Deliver | Review the patch in either surface. If authorized, let the original task deliver it. | Link the tested source, accepted decisions, affected stories and tests to one patch. Verify the destination after application. The agent follows the repository’s delivery rules. |

With no baseline, B1 starts from a runnable starter and **1a** occupies the first position. An unattended run uses the same operations. A routine change that passes a visual check can skip creative rounds.

## A1 · Local runtime

**D79 · One local service per OS user on each machine.** Start it on demand. The canvas, CLI and connected agents share that service across checkouts and standalone projects. Each project retains its own source, sessions and previews. Each task retains its own agent binding and authority.

**D81 · Rust service and CLI, TypeScript adapters.** The Rust service owns task permissions, durable state, job scheduling and process supervision. The Rust CLI calls the same operations as the canvas. TypeScript adapters handle JavaScript integrations such as Storybook, Histoire and Playwright. The target project retains its own toolchain.

**D82 · Vue, TypeScript, Vite and Histoire for the workspace.** Build the workspace UI in Vue with TypeScript and Vite. Exercise its components in Histoire. Projects being designed use their own components and explorer. The first release supports React and Vue with both Storybook and Histoire.

**Proposed startup.** The first client acquires a per-user startup lock, checks for a compatible running service and starts one only if needed. Concurrent clients wait for readiness and connect to the same instance. The service hosts the bundled web app and owns database writes. The CLI works with the browser closed. Scope requests, subscriptions and jobs to the authorized project and task. Switching the foreground project leaves existing agent bindings intact.

**Related checks** · AC32, AC33, AC35, AC39–AC40, AC55–AC57, AC66–AC69

<p align="center">
  <img src="../assets/docs/architecture-lifecycle.svg" width="100%" alt="Revision dataflow across A5 Source Isolation (S1-S4), A6 Native Previews (E1-E4), A8 Review and Locks (L1-L6), and A9 Verified Delivery (AP1-AP5 and headless CI verification), backed by A4 SQLite WAL state">
</p>

### Engineering choices for planning

**Q82 · O3.** Use the following defaults to plan implementation. The last column names the evidence needed to keep each choice. A failed experiment reopens the corresponding choice while the agreed product behavior still applies.

| Choice | Working default | What to prove |
| --- | --- | --- |
| T1 · Distribution | Ship the Rust CLI, service, built Vue app and compiled TypeScript workers together. Run internal workers on a supported Node.js LTS release. Keep the checkout’s package manager and runtime independent. | Start from a clean installation, run Brain Kit with Bun, stop an owned worker and reconnect. Leave an externally started explorer running. |
| T2 · Canvas | Start with Vue rendering fixed DOM tiles and [UI SDK `createViewport`](research/12-spatial-canvas.md#canvas-options) for pan and zoom. Store positions in the board. Selection adds references only. | Compare Vue Flow on the same six live frames and 100 state tiles in R2. Keep the simpler solution that preserves focus, keyboard order, open controls and preview identity. |
| T3 · Operations | Use versioned JSON Schema for inputs, results, errors and events. Generate Rust and TypeScript types. Use loopback HTTP JSON for requests and server-sent events for progress. Expose the same handlers through the SDK, CLI and stdio MCP. | Replay matching success, denial, stale input and reconnect cases through all clients. A retried write yields one receipt. A disconnected observer can resume from its cursor. |
| T4 · Persistence | Use SQLite in WAL mode through `rusqlite` with one writer on local disk. Store large files by SHA-256 within each project. Commit decisions, receipts and pending notifications together. | Interrupt the Rust service before and after commit, restart and restore a backup. Recover committed work once and identify missing files. The [earlier SQLite probe](#evidence-and-unresolved-risks) covered transaction primitives only. |
| T5 · Execution | Run trusted jobs natively. For isolation, use the Docker CLI with a local Linux container engine, rootless where supported. Use Playwright with Chromium for controlled review alongside project-native checks. | Exercise both modes with Bun, fonts, browser input, file ownership and cancellation. A missing required engine must leave the job pending. Test other engines before claiming compatibility. |
| T6 · Host connections | Give each task a durable inbox. Use the T3 host interface for Codex, Pi RPC for a workspace-launched agent and a [Pi extension](research/04-agents-and-models.md#pi-feedback-and-images) for an existing terminal. | In R1, deliver the exact image to the intended agent despite a lost acknowledgment. Preserve unrelated prompts. A client that only checks its inbox on the next call cannot claim automatic continuation. |
| T7 · Source copies | Capture a manifest of working files and create independent writable copies per revision. Use copy-on-write where available. Share only immutable inputs. | Repeat the [dirty checkout experiment](research/05-editing-and-code.md#capturing-work-in-progress) in Brain Kit during a concurrent save. Detect a moving base and verify the original index, unrelated files and sibling copies. |
| T8 · Preview builds | Establish fidelity with the native explorer first. Prefer immutable, scoped native builds for comparisons after verifying equivalence. Pin a development server per revision when a build cannot reproduce the behavior. | Compare layout, keyboard focus, interactions, assets and theme with the full catalog and actual caller. Discard a faster path if it changes a result. |
| T9 · Embedding | Use the framework-independent TypeScript SDK inside the workspace. Embed the complete workspace in a separate-origin iframe. Keep project previews in their own origins. | In a React host, exercise the entire nested frame chain, including ancestor policies, keyboard focus, reconnect and reserved decisions. A separate window can keep a task usable but cannot satisfy AC59. |

One service keeps both entry points connected after a tab closes and makes concurrent work on the same checkout visible. It also creates a shared failure point. Keep jobs outside the service process and recover from committed state. Native operation requires no separate inference service, message broker, Docker installation or hosted account.

### Installation scope

**D90 · Both host connection modes ship in the first release.** Users can enable automatic canvas feedback for one coding session or keep the connection configured across sessions. Opening a checkout and using the CLI require no host setup. Keep both modes independent of repository configuration.

| Connection | Lifetime | Recovery |
| --- | --- | --- |
| Persistent | Opt in once per user and coding environment. Remember setup until the user removes it. | Reconnect on host restart. Verify the destination and current task permissions before resuming work. |
| Temporary | Connect for one coding session. Leave host configuration unchanged. Closing a canvas tab keeps the connection active. | End routing when the session ends or the user disconnects. Preserve pending feedback in the design session. Resume delivery only through a newly authorized connection to the intended task. |

**Temporary canvas start.** Connect from a running T3 Code or Pi session for this session only. Select it on the canvas and submit the first design brief there. Connecting identifies the recipient and grants no design or delivery authority. Alternatively, the workspace can launch Pi through RPC for this session. End the managed process and binding with the session. Leave no persistent host configuration or credentials in either path.

**D91 · Linux, macOS and WSL2 are first-release targets.** Validate clean installation, concurrent service startup, owned process cleanup, file modes and links, native and container jobs, browser dependencies and recovery on each. Native Windows is outside this scope. See [platform risks](research/06-local-and-self-hosted.md#risks-and-planning-probes).

**Proposed WSL2 test setup.** Run the CLI, service, checkout and project processes inside the same Linux distribution. Open the canvas from a Windows browser using localhost. Exercise preview origins, interaction and event delivery across that boundary. Restart the distribution and verify recovery of the original project and pending feedback without reviving an expired temporary connection.

### Remote development

**D93 · Use an existing secure tunnel.** The checkout, coding host, CLI, service, session data and preview processes stay on the development machine. The browser can run elsewhere. The user’s environment sets up, authenticates and restores the tunnel. Keep the service on loopback and retain browser pairing, origin checks and task permissions. A tunnel grants no additional access.

**Proposed routing experiment.** Try two fixed forwards, one for the workspace and API, one for previews. Give each revision a distinct browser origin through a dedicated hostname on the preview forward. Route only registered preview hosts to their assigned revision. Generate links using the browser-facing addresses. Test name resolution, frame policies, assets, interaction, progress events and live development WebSockets. A new alternative should need no tunnel changes. If a route fails, identify the unavailable preview and keep origins isolated. See [preview constraints](research/06-local-and-self-hosted.md#self-hosted-workers-and-sharing).

**Recovery.** Losing the browser connection leaves the remote agent binding intact. Preserve unconfirmed feedback with its request ID and observation reference. When connectivity returns, verify the service, project and task before resuming the event stream. Look up the receipt or retry the same request ID against the original task. Distinguish an unsent draft from saved feedback. Verify any restored preview state and report lost interactions.

### Project execution

**D80 · Native by default for trusted projects, optional containers.** The local service resolves execution mode for each project before running any project code, including dependency installation and loading executable explorer configuration. A user can request isolation. A project requirement for isolation takes precedence over a native preference. If the selected isolation is unavailable, report the reason and keep the affected job pending without switching to native execution.

**Proposed implementation.** Use the same source snapshot, project commands and verification criteria in both modes. For native jobs, run in a disposable directory with the project’s toolchain. For container jobs, expose only the required working copy, inputs and output locations. Keep the service’s database, host agent credentials and unrelated projects outside the container. Record the execution mode and toolchain with each result. A container runs project commands locally while the existing coding agent stays in its own host.

**Proposed adapter contract.** Rust starts a TypeScript worker in the selected execution environment. Negotiate the protocol version and supported operations before sending work. Exchange structured messages over standard input and output, keeping diagnostics separate. Each result names the job, attempt and source revision. Rust validates the result against the active attempt before recording it. If the worker exits, preserve the session and mark the job interrupted. A retry gets a new attempt ID. The worker has no direct access to the design database through this protocol.

**Trust boundary.** Bind the service to loopback. Verify the host and browser origin, use a one-time local pairing flow and keep task-scoped authorization out of preview frames and shared links. Restrict command access to authorized clients. Serve project content separately from the control UI. Treat every preview message as untrusted data. Only a scoped operation can request a source edit or repository write.

An ordinary child process runs with the user’s OS access. Copies prevent accidental cross-editing, but a repository script can still access that user’s files. Require project execution authority before installing packages or running scripts, limit inherited environment and network access where enforceable, and keep unknown projects in inspection mode until trusted or isolated. A local agent with shell access remains subject to its host’s controls. The workspace cannot grant itself that authority.

### Task authority

**Design decisions (D92).** Bind the verified caller, project, checkout if present and task. Resolve the project’s delegation policy separately from permissions to execute or deliver. By default, accept the bound agent’s report of a user instruction delegating reversible visual choices within the brief. Under the stricter policy, require a trusted host to confirm the instruction or the user to confirm directly for this task. A report alone leaves the choice pending and preserves the work. Record the source as agent-reported, host-confirmed or user-confirmed. Show the policy, source, next decision maker and any pending confirmation through both entry points.

Recheck delegation when choosing, locking or accepting a combined design. A reviewer reservation always takes precedence. Only the reviewer can release it, subject to the project’s confirmation policy. Hold unresolved decisions about product behavior for the user.

**Execution and delivery.** Record permitted operations separately. Recheck the user’s instructions, host permissions and project rules at each side effect. Only the user or a trusted host can authorize the service to execute project code or write to the destination. Neither form of design delegation grants those permissions or authorizes a commit, push, PR or merge. If the service lacks permission to apply a patch, return it for review. Where the original task independently authorizes the agent to apply it through its own tools, inspect the destination afterwards. A review-only task stops at the patch.

### Progressive repository integration

**Open without setup (D74).** Read workspace manifests, lockfiles, scripts, explorer configuration and existing project instructions. List available host connections and their capabilities. Use local project records and disposable copies for discovery and exploration. No repository initialization, dependency changes or hook installation is required to try the picker. Executing project code still follows the user’s permissions.

**Adopt when ready.** From either entry point, propose the selected settings, agent instructions and automatic hooks. Show a diff for repository files and list any machine-specific host changes separately. Preserve unrelated instructions. Use the existing authorization and patch checks for writes. On reopening, show which settings took effect and which hooks actually work. Repeating setup with unchanged choices should produce no changes. Keep local agent credentials and design history outside the repository.

## A2 · One operation contract

**The agent does the creative work.** A request to explore immediately returns a round, reserved slots and the relevant context. The calling agent can work on those slots in the same turn. Waiting for the service to ask that same busy agent to generate a round would deadlock. A canvas-initiated request instead puts the brief in the bound agent’s inbox.

These proposed operation names illustrate the contract. The web app, TypeScript SDK, machine-readable CLI and MCP tools use the same handlers. Every user action that affects a design has an agent equivalent, including selecting by reference, changing sync, answering a question and exporting.

| Group | Representative operations | Result |
| --- | --- | --- |
| G1 · Context | `project.open`, `integration.preview`, `integration.apply`, `feature.find`, `task.bind`, `catalog.query`, `context.read` | Project identity, optional setup changes, available operations, prior work, native examples, constraints and task authority. |
| G2 · Author | `round.reserve`, `source.read`, `source.patch`, `preview.build`, `evidence.read`, `review.record` | An isolated revision, observable job, render bytes and the generating agent’s critique. |
| G3 · Compare | `board.read`, `reference.resolve`, `comparison.configure`, `interaction.perform`, `instance.inspect` | Ordered tiles, original references and observed outcomes for each active preview. |
| G4 · Decide | `feedback.submit`, `inbox.claim`, `decision.reserve`, `direction.lock`, `case.revise`, `reconciliation.accept` | Feedback receipt, authority, locks, case history and the effective direction. |
| G5 · Deliver | `verification.run`, `patch.review`, `patch.apply`, `archive.import`, `export.create` | Checks, scoped changes, destination result and artifact references. |
| G6 · Recover | `capabilities.read`, `events.since`, `job.get`, `job.cancel`, `task.resume` | Progress cursor, limits, recoverable failures and outstanding decisions. |

For example, the CLI or canvas can submit the following feedback after resolving a label within the current task. The transport supplies the authenticated caller. A payload cannot assign itself permission.

```json
{
  "version": 1,
  "operation": "feedback.submit",
  "requestId": "request-140",
  "taskId": "picker-redesign",
  "input": {
    "text": "Keep the footer of 1d",
    "reference": {
      "taskId": "picker-redesign",
      "slotId": "round1-d",
      "revisionId": "rev-18",
      "view": "component",
      "caseId": "pinned-handoff",
      "observationId": "obs-73",
      "region": "footer"
    }
  }
}
```

For feedback about a visible state, resolve the exact observation and check it belongs to the referenced task, revision, view and case. A label alone can still identify a direction. If several observations could match a requested detail, ask which one the reviewer means.

Return a durable receipt such as `{ "eventId": "feedback-91", "sequence": 124, "status": "saved" }`. Repeating an identical write under the same caller and request ID returns its receipt. Reusing the ID with different content fails. References to old revisions remain valid. Operations that replace a current revision must supply its expected version. A mismatch returns the current revision and proposed change for reconciliation.

Long operations return a job ID immediately. The CLI can emit JSON or follow newline-delimited events. MCP returns structured data, readable summaries and actual image blocks for inspection when supported. Reconnect from a persisted cursor, or fetch a fresh snapshot if the event range expired. A transport disconnect ends observation. An explicit cancellation stops new work, marks outstanding attempts obsolete and reports any side effects already completed.

### Embedding Agentic Design

**D83 · Support a framework-independent TypeScript SDK, the complete workspace and individual design tools.** A host can choose its own UI or reuse ours. The comparison viewer belongs to Agentic Design. The picker inside it belongs to Brain Kit and runs in a separate preview. Opening a project adds no workspace code to its application build.

**D84 · Ship L1 and L2 in the first release.** Hosts can use the SDK to find an active task and open it in the embedded workspace. L3 follows in a later release. This timing applies to packaging individual tools for other hosts. Live comparisons inside the workspace and in supported coding conversations remain part of the first release under D35.

L1 and L2 follow T9. L3 describes one option for a later release.

| Integration | Proposed implementation | Boundary to verify |
| --- | --- | --- |
| L1 · Headless SDK | Publish a TypeScript client for the service operations, events and capability checks. Use it in the workspace itself. | A script can operate the service without a browser, Vue or an explorer package in the client. Preview jobs use the target’s tooling. |
| L2 · Full workspace | Load the workspace in a separate-origin iframe in an authorized host. Exchange task navigation and readiness messages with an explicit origin and window check. | The workspace manages its own connection to the service. Check keyboard navigation and focus return across the host, workspace and nested preview. |
| L3 · Individual tools | Package the comparison viewer, state gallery and feedback panel as Web Components. Isolate styles with Shadow DOM and share a scoped SDK client. | A React host can mount a single tool without adopting Vue. Measure the bundled Vue runtime cost, check style isolation and test focus across component boundaries. Shadow DOM provides no permission boundary. |

Use the same project, task and revision identifiers across surfaces. A host may restrict available actions further. The service rechecks authority for every operation and preserves reserved decisions. Embedding a tool grants no additional access to the project or the agent. Keep service credentials out of preview frames.

**Related checks** · AC23, AC32–AC34, [AC58–AC60](product-spec.md#embedding-agentic-design) · [Headless operations](research/04-agents-and-models.md#operation-coverage-for-a-headless-product)

## A3 · The return path to the agent

The ability to call a tool is independent of the ability to wake a coding task. An agent with only CLI access can drive the entire design workflow itself. Full two-way support additionally needs a host connection that can route an incoming request, verify the destination and recover after disconnect.

| Host | Start or attach | Deliver and recover |
| --- | --- | --- |
| H1 · Codex in T3 Code | Use T3’s [outside-agent interface](https://github.com/pingdotgg/t3code/blob/25673d88e3d1f98103ba8bc3e561832bb9e1203f/docs/user/outside-agents.md) for a selected writable thread or a new task requested on the canvas. Bind environment, project, thread, checkout and task marker. T3 owns the Codex turn. | Test explicit queue and steering with a stable request ID. A generic send can answer an unrelated pending question. Require a route that preserves pending prompts even on a state change. Otherwise hold feedback for agent pickup. Recover by checking the exact binding and current authority. |
| H2 · Pi | For a workspace-started task, supervise Pi RPC. For an existing terminal, bind a Pi extension to that session. | Use a prompt when idle, steering for redirection and follow-up for later work. Restore by full session ID and verify working directory and task marker on the active branch. A matching ID can point to an empty conversation. |

Persist feedback before dispatch. Send the **event ID** as a wake-up and let the intended agent fetch the context and exact render. Show **saved → received → acted on**. A host accepting a message proves transport only. Claim with a renewable lease, acknowledge receipt in the product and link the outcome to the event. On ambiguous delivery, reconcile with recorded acknowledgments before retrying.

**One response to a repeated notification.** Bind the response to the task, feedback event and intended action. A retry with a new transport request ID must find the same reserved round. Separate actions within the response, such as creating three different alternatives, retain their own slots. Reject late results from an expired claim. Test delivery, model access to images and inline interaction independently.

If the original task is closed, resume it automatically through an authorized [host connection](#installation-scope) when its identity and permissions can be verified. When disconnected, show feedback as pending. If recovery fails after reconnection, keep the feedback and ask which agent should continue. A replacement gets the saved design context and outstanding feedback, bounded by the original permissions and the new host’s actual capabilities. Never infer the recipient from the most recent conversation in a checkout.

Offer live comparisons in T3 via an MCP App only after verifying frame policy, input and round-trip observation on the installed host. Otherwise return labeled images and a link to the exact round. Use that fallback for Pi terminals. Independently test that the generating model receives the actual image. An inline preview visible to the person cannot establish model vision.

**Activation policy (D75).** Resolve the setting when binding a task and recheck it before delivery. A repository mandate takes precedence over all opt-outs. Otherwise use the task override, then the repository default, then the personal default. This order between ordinary defaults is proposed. Expose the result and its source through the same operation on the canvas, CLI and agent. A mandatory check neither delegates a design choice nor grants execution authority.

**Automatic invocation.** When active, supply the design workflow in the agent’s task context and use a configured completion or pre-delivery hook where available. Inspect the complete task delta, including data, configuration and copy. If impact is unclear, inspect the affected screen. For visible changes, require review evidence matching the current revision before workspace-authorized delivery. Missing or stale evidence leaves the check outstanding.

**Enforcement boundary.** Report separately whether the project requires a check, whether the host can trigger it automatically and whether it passed. A host without enforceable hooks can still cooperate via the CLI or MCP. Instructions alone cannot prevent an independent shell or Git client from delivering an unchecked change.

**Related checks** · AC19, AC20, AC22, AC23, AC32–AC34, AC51–AC52, AC66 · [Host and image probes](research/04-agents-and-models.md#two-entry-points-into-one-design-session) · [Recovery](research/04-agents-and-models.md#resuming-a-closed-task)

## A4 · Durable design state

The checkout owns production behavior and native stories. A Git-free project owns its runnable source locally. The service owns the design conversation, comparison history, decisions, references and evidence in both cases. Agent transcripts and URLs are replaceable ways to reach that work.

| Record | Identity and lifetime |
| --- | --- |
| M1 · Project | Stable project ID, source kind, checkout bindings or local source head, design rules, stack, project preferences and limits. Keep project identity when a standalone design moves into a repository. |
| M2 · Feature | One feature ID per continuing conversation and pair of boards. Link to entry points such as package, component, story and app route. Show candidate matches when several sessions fit. Track a versioned active direction. |
| M3 · Task | Feature ID, task ID, brief, agent binding, original source, delegation policy and source, decision holder, permitted operations, authority version, limits and usage. Multiple tasks can branch from the same feature. Each starts at **1a**. |
| M4 · Direction and revision | Unique slot per task, round and letter. Its current pointer can change. Each immutable revision identifies source, parent revisions, authoring attempt, fixture inputs and intended changes. A visual reference records the source task, revision, comparison view, observation ID, case and any named step or region. |
| M5 · State and case | Stable tile ID and position, functional state, scenario, active revision and evidence history. Store results by direction so parallel tasks can inspect the same case independently. |
| M6 · Decisions and delivery | Feedback, constraints, reservations, approvals, job attempts, receipts, pending notifications and application records. Record who decided, under which task, against which revision, with the authority, delegation policy and source in effect at that moment. |

Use ordinary relational tables for current state. Commit the state change, receipt, ordered event and any pending host notification together. Publish events after commit. A unique task and event pair prevents duplicate inbox entries. Validate version predicates inside the write transaction. Independent slots can finish in any order. Never hold a transaction open while waiting for an agent, test or browser.

Write large source files, images, traces and bundles to temporary files, verify their hashes and atomically place them in the project’s local file store before referencing them. Protect live revisions, locks, evidence and pending jobs from cleanup. Rebuildable previews and disposable directories can expire. Report missing evidence on recovery. Rebuilding an old revision produces a new observation, never a substitute for its original review.

On restart, serve the last committed view, resume pending notifications and inspect interrupted jobs. Expire obsolete worker claims. Retry reproducible builds with new attempt IDs. For checkout writes and host-side effects, inspect the destination before any retry. The database, filesystem and remote host do not share one transaction.

**Related checks** · AC05, AC07, AC11, AC12, AC23, AC29–AC31 · [Parallel work](research/README.md#parallel-work-on-one-feature)

## A5 · Source isolation

**Use immutable file manifests and disposable source directories for active builds.** A plain Git worktree starts from a commit, misses working changes and shares repository metadata. A directory copied from a recorded manifest works for standalone and Git-backed projects. The cost is disk space, installation and setup time. Use copy-on-write copies where available and independent copies elsewhere. Keep writable dependencies, build output and caches separate.

| Step | Operation |
| --- | --- |
| S1 · Observe | Record the original task commit when available, current HEAD and separate index identity. Enumerate tracked paths, relevant nonignored new files, deletions, modes and symlinks. Read actual on-disk bytes. Check changes during capture and retry or flag a moving source. Never stage or stash the user’s work. |
| S2 · Materialize | Recreate the same snapshot for baseline and alternatives. Include the workspace root, lockfile, aliases, build configuration, assets and transitive local packages. Exclude credentials, external links and ignored machine state by default. Report required missing inputs. Use an independent local clone with the snapshot applied if approved project commands need Git history. |
| S3 · Author | Give the agent scoped reads and patch submission against expected file hashes in a slot. Separate harness-only changes from proposed app, story and test changes. Seal a new revision before execution. Store shared bytes once. Keep the original checkout untouched. |
| S4 · Refresh | Watch the original checkout for change hints. Recheck hashes before decisions and delivery. Rebuild the baseline if present and active alternatives against one new snapshot, preserving old references. Show the previous comparison as stale during the build. Switch the comparison together when builds finish. Apply [D96](#a8--review-and-reconciliation) to previously revealed alternatives and identify failed builds separately. |

Build the workspace packages that the previewed package needs. A project names the command for that in its [preview settings](../packaging/README.md#preview-settings-for-a-project). Keep the project's Tailwind entry, themed decorators, renderer deduplication and fixtures. Derive a compact, revision-specific context from the caller, similar components, tokens, documented constraints, relevant stories, tests and permitted references. Cite where each rule came from. Prefer existing components and evaluate wider effects before introducing shared changes.

**Starting from a brief.** Resolve a curated starter, compatible framework and library combination, or a pinned Git template into a new local project. Check peer requirements and the actual render. Honor explicit constraints and report incompatible choices. Keep template sources untouched. When no design system exists, each candidate’s visual sample and screen import the same type, spacing, color and control definitions. After lock, promote the chosen foundations into reusable components and their interaction states.

For projects using [UI SDK](research/03-starters-and-ui-sdk.md#ui-sdk-at-ui-sdkdev), retain the installed adapter, behavior and keyboard contract. The optional agent bridge can expose actions on a mounted instance. Validate effects with actual browser input too. Brain Kit’s similarly named SDK provides application contracts and supplies no evidence for that library integration.

**Related checks** · AC01, AC06, AC13, AC24–AC26, AC30, AC38, AC72 · [Dirty snapshot experiment](research/05-editing-and-code.md#capturing-work-in-progress) · [Starters](research/03-starters-and-ui-sdk.md#three-ways-to-start-a-project)

## A6 · Native previews

Separate **what to render** from **how to render it**. A scenario identifies a native example or app route, initial data, setup actions, theme, viewport, input mode, mocks and expected observations. The adapter resolves the installed explorer version and supported operations. The preview instance reports what actually mounted, including deviations. Keep authored inputs, overrides and observed results separately.

| Target | Discovery and execution | What lands |
| --- | --- | --- |
| E1 · Storybook | Read the package’s versioned `index.json`. Use the direct story iframe, preserving preview annotations, loaders, providers and decorators. Use URL args and globals for supported scalar setup. Run fixture code for callbacks and complex data. Probe the local explorer MCP for additional docs and checks. | Preserve IDs and native CSF format, including Brain Kit’s `preview.meta` and `meta.story` factories. Reindex, render, run interaction tests and verify the source diff. |
| E2 · Histoire | Read `histoire.json` and native story and variant IDs. Use separate SDK sessions and persistence keys. Probe embedding, ready, inspection and reset support. Test development and static builds independently. | Preserve native stories, variants, controls and tests. Verify the actual rendered state after interaction. An MCP screenshot can be a fresh render. |
| E3 · Application | Use a real caller or route with controlled data and repeatable setup. Exercise the project’s actual state transitions. Simulate external effects in a fixture and identify them. | App code and caller tests for outcomes that a component example cannot prove. |
| E4 · Neither explorer | Run temporary Storybook in a sibling directory against the copied source, with the project’s aliases, CSS, renderer and plugins. | Offer permanent adoption. On decline, keep executable examples in the session and portable export. Land the app and native tests. |

If both explorers exist, follow component and package conventions. Ask only if ownership remains ambiguous. Add one native example per functional state to the owning catalog. A width, theme or named alternative alone creates no permanent story. Keep React providers, portal targets and callbacks, and Vue slots, emitted events and Teleport targets, in their own renderers.

**Proposed default for a round.** Use a bounded pool to build revision-specific, interactive preview bundles with the project’s own explorer configuration. Limit the temporary catalog to the selected examples and their required setup where verified equivalent. Serve each immutable bundle on an isolated local origin with its own assets. This lets six documents remain interactive after build processes exit. Verify the real catalog separately. If a target requires a live dev server, pin a dedicated process and source directory to that revision while active. Never reuse a reviewed URL for different code. No silent substitution of a screenshot for an active preview.

**Brain Kit example.** Resolve `chrome-modelpicker--pinned-handoff-unavailable`. Compare the story as authored at 390 CSS pixels, a labeled scenario with `phone: true`, and the open picker in the actual composer. Only the composer proves the breakpoint logic. At the pinned revision the unmodified story showed a desktop popup even at phone width. Test Dark and Paper, 390 and 1280 widths, and real keyboard interaction. A CSS-sized iframe alone cannot establish coarse pointer behavior. Use an appropriately configured browser context for that check.

### Libraries without a consuming application

**D89 · Use a simulated screen for library review.** When a component library has no consuming application, the agent builds a realistic example with the library’s own components. Label the example as simulated in both entry points and in the evidence. It can satisfy D88’s Screen check for the library. An existing app that fails to build still has an outstanding app check.

**Proposed implementation.** Store the runnable fixture with the session. Use the same surrounding layout and data for each alternative, importing the actual component from that tile’s revision. Record the fixture and library revisions together. Keep the fixture out of the default repository patch. If a real consumer becomes available, retain the earlier evidence and verify the consumer separately against its own source.

### Launching from an explorer

**D85 · Offer “Design this” in Storybook and Histoire.** This optional action opens the dedicated workspace on the selected example. The explorer remains available for browsing. The canvas and agent can still discover examples independently under D74.

**Proposed implementation.** Use a Storybook addon and a Histoire integration, verifying the available hooks for each supported version. At activation, capture the project and package, native story and variant IDs, current control values, theme, preview dimensions and observed state. Resolve the example against the connected checkout. Open the workspace with a reference to that context. The launch grants no task permissions.

Restore the inputs and any repeatable fixture interactions, then compare the running preview with the original observation. For example, a [Histoire toggle](research/13-storybook-alternatives.md#what-histoire-adds-for-an-agent) can show **Saved** while its initial input remains `saved: false`. When the result differs or observation is unavailable, show what was restored and what remains unverified. Keep the original inputs intact.

### Selecting a reference in the application

**D86 · Select a component or region in either live app surface.** In the workspace preview, attach the reference to the current task. In the running development app, offer an opt-in inspection mode and **Design this** to open the workspace with the reference. Keep inspection code out of production builds. Selection grants no authority to edit source or trigger the underlying app action.

**Proposed implementation.** Use a temporary preview adapter in the workspace and a development-only integration for the app. Keep normal interaction available outside inspection. During selection, preserve open menus and intercept activation so selecting a button cannot submit a form. Record the selected bounds, viewport, visible state and permitted surrounding context against the observed app revision. Make the same reference available to the canvas and agent.

Resolve the component and caller against the checkout when possible. A [Histoire experiment](research/13-storybook-alternatives.md#what-histoire-adds-for-an-agent) identified the rendered button without identifying its React owner. If ownership is uncertain or the running build differs from the checkout, keep the visual reference, flag the gap and have the agent verify the source before proposing an edit.

**Related checks** · AC04, AC10, AC16, AC35–AC38, AC43, AC61–AC62, AC65 · [Brain Kit observations](research/11-brain-kit.md#why-matching-the-viewport-is-insufficient) · [Four-combination experiment](research/13-storybook-alternatives.md#one-component-four-ways-to-exercise-it)

## A7 · Live comparison

Lay out rounds chronologically and align equivalent steps in multi-screen rows. The state board keeps stable tile positions while evidence changes. Give each tile an accessible name and a keyboard entry and exit path. Scale an outer DOM container for zoom, keeping the inner CSS viewport fixed. Pan on the board and leave keyboard, touch and scrolling to the focused preview. Selection only adds a reference. Showing lineage cannot move or remount previews.

Keep the baseline, compared alternatives and focused or unsaved interactions mounted. Use clearly labeled, revision-specific evidence for inactive tiles on a large board. Restore an evicted tile by replaying its scenario. Identify lost transient state. When capacity is insufficient, expose the limit and let the reviewer select a smaller live group. Measure the required current-plus-five case before claiming support.

### Component and screen views

**D87 · Choose the initial view from the brief.** Compare a component in isolation through its native story or variant, or in the surrounding application screen. Both the reviewer and the agent can switch at any time. The entry point leaves that choice open.

**Proposed implementation.** Use `comparison.configure` to change the view for all compared alternatives and the baseline, if present. Resolve each view against the same source revision for its tile. Keep labels, feedback and sync settings intact. Restore corresponding scenario inputs, theme and viewport. Replay only safe fixture interactions and verify the resulting state. Report differences, including controls that only exist on the screen. A view switch creates no new round or design revision.

Record the view and the actual story, route or fixture with each observation. Label simulated screen context. A component check covers only that rendering. Keep the real caller checks required by D19, including the composer’s phone breakpoint.

### Interaction synchronization

**One live comparison, one controller.** Register each group with its controller, active instance IDs and a generation number. For a canvas comparison the browser controls the frames. A CLI action targeting that group travels through the service to that browser. For a headless comparison Playwright controls the instances. An agent can also request a separate replay for testing. A replay cannot acknowledge actions addressed to a reviewer’s live group.

On disconnect, preserve the last confirmed state and mark any unacknowledged action uncertain. Continue in a new generation by restoring the scenario and replaying confirmed fixture actions. Check the observed state before resuming. Discard old acknowledgments. Never replay a real external effect. When opening a canvas during a headless run, show the current evidence and identify any newly mounted comparison as a restored instance.

| Step | Behavior |
| --- | --- |
| I1 · Observe | A fixture or preview adapter observes a semantic action on the originating instance, such as selecting model `m3`. Bind the event to the group, frame, revision, mount generation and action sequence. Check origin, source window and message schema. |
| I2 · Dispatch | Map the intent to each peer’s actual control or fixture action. Ignore echoes and stale mounts. A reordered list still selects `m3`. A peer needing confirmation stops at confirmation. Keep focus with the reviewer and prevent real sends. |
| I3 · Verify | Read each resulting state and expose matched, pending, unsupported or divergent outcomes. A changed input alone cannot prove success. Switching sync off lets peers diverge. Rejoin using a shared scenario and explicit reset or replay. |

The mapping belongs to the scenario. An agent can author temporary handlers when controls differ. Arbitrary UI semantics cannot be inferred reliably from pointer coordinates. Show where the paths differ.

**Evidence identity matters.** Two observations of the same revision and case can show different focused rows. Give each a durable ID linked to its instance, mount generation, action sequence, observed state and available evidence. Keep the original capture with feedback. A managed browser can capture its exact live instance. A regular tab can send instrumented observations, but the service cannot freely read pixels from cross-origin frames. Request an explicit capture when needed. If unavailable, flag the gap. A Playwright replay gets a new ID linked to the original and a visible replay label. It cannot prove what the user saw.

**Related checks** · AC02, AC04, AC07, AC09, AC11, AC33, AC63 · [Canvas behavior](research/12-spatial-canvas.md#live-comparison-and-repeatable-sharing) · [Live state versus declared input](research/13-storybook-alternatives.md#what-histoire-adds-for-an-agent)

## A8 · Review and reconciliation

The service enforces **which revision can become visible or accepted**. The generating agent interprets the brief and judges visual quality. Show that agent the actual images, constraints and observed behavior, including the baseline where available. Require a short critique, corrections where needed and the reviewed evidence IDs. This records the agent’s assessment. It cannot certify taste or prove that a person will understand the UI.

**D88 · Review each new alternative in the primary view before reveal.** Require both Component and Screen when the surroundings could materially affect layout, interpretation or behavior. After a whole direction is locked, always verify the selected design in both views. This applies equally to interactive and unattended work.

**D96 · Source refresh of a visible alternative.** When S4 rebuilds a previously revealed design against changed project source, keep its slot interactive and show **Awaiting review** on the canvas and through the agent operations. Publish the new revision and outstanding checks to connected clients without waking the agent or starting a model call. On the next authorized turn, review the latest affected revisions under D88. A direct lock request can trigger that review sooner through the ordinary task connection and budget. If review is blocked, retain the request and explain why.

**Proposed implementation.** Record the required views and the agent’s reason per alternative and revision. Keep review status separate from the view currently displayed. Switching views cannot waive a pending check or mark an unseen render reviewed. After direction lock, track evidence for both views against the chosen revision and recheck affected renders as it changes. A simulated composer during exploration cannot prove behavior in Brain Kit’s actual composer.

| Transition | Rule |
| --- | --- |
| L1 · Reserve | Allocate task-local labels and positions once. Ask each alternative to test a different hierarchy, sequence or interaction. Capture the brief version for each slot. A new task has its own **2b**. Ask when a reference cannot be resolved. |
| L2 · Reveal | Render and inspect new alternatives and agent-authored corrections before showing them. In one transaction check the slot’s current attempt and revision against the scenario and reviewed evidence for every required view. A source change cannot expose an unrevealed attempt. For D96, a passing review clears **Awaiting review** only on the matching revision. Show a failed review and block acceptance. |
| L3 · Redirect | Record ordinary feedback for the next round. For “change the remaining ones”, invalidate only the unfinished attempts at receipt, including those in review. Earlier results stay accessible. A late completion cannot release a replacement. |
| L4 · Decide | A part lock is a constraint. A direction lock starts state work. “Show me another round” reserves the next choice immediately. Increment the decision version before notifying the host. Bind each lock request to the revision viewed. After review, check the current revision, passing evidence, decision version, [authority](#task-authority), decision holder, reservations and unresolved requests in the lock transaction. If the revision changed, keep the request with its original and surface the difference. Never retarget a pending lock by label. |
| L5 · Refine | Index states from native stories, types, app transitions, tests and the brief. Add missing cases explicitly. One case revision can affect many states through the same component. Recheck affected cases, mark uncertain dependencies stale and retain previous evidence. |
| L6 · Reconsider | Leave the lock and state canvas intact while exploring a new round. On replacement, carry all known cases forward in place and recheck them. Abandoning the round leaves the previous work available immediately. |

Natural-language feedback and new agent instructions must reach the same decision handler. While the intent of a new instruction is unresolved, hold automatic decisions it could affect. Record preferences, constraints, reserved choices and actual decisions separately. A reviewer can take over without waiting for generation to stop. If a design decision would change product behavior and the brief leaves it unresolved, show one durable question in both surfaces.

**Unattended work.** Default to 3 rounds, 10 alternatives total or 30 minutes per task, whichever comes first. Reserve capacity before parallel work. A retry of the same slot retains its count. Preserve usage across reconnects and agent changes. Stop new exploration at the limit. State coverage and verification still apply. Mark anything that could not run as unverified.

For a hard cost ceiling, account for prior spend and worst-case outstanding charges before dispatch. An agent operating on a subscription may expose no enforceable per-task cap. Automatically continue only through a preapproved, capable fallback that can bound the remainder. Otherwise pause before more paid work. Never interpret missing cost data as zero.

### One delivering task

**D94 · Resolve ownership before spending on the combination.** Identify the requested outcome, included edits and destination. Honor an explicit assignment. Without one, select automatically only when one task clearly owns the work. Its own authority must cover the whole change and the requested action. Check both tasks’ restrictions. Pi can contribute a footer to an authorized Codex PR even if Pi cannot open PRs. An instruction to keep that footer for review only blocks publication by either task. Ask if ownership is unclear, the owner lacks authority or the instructions conflict. Never switch tasks to bypass a restriction or spending ceiling.

**Build and verify.** Pin the owner’s checkout, target branch where applicable, HEAD and working snapshot **B**. Have its agent combine the intended edits in an isolated copy of **B**. Charge combined work and verification to that task alone, preserving prior usage in each task. Link both original revisions. Compare the originals with the proposal at matching viewports in both tasks and recheck the union of cases. A clean merge can still clip a long provider name under a compact header.

**Accept once.** Automatic acceptance requires design authority in both tasks, no reserved choice and satisfaction of both locks and constraints. Preserve both locks while a conflict is unresolved. In one transaction check the lock and authority versions, owner, recorded base, reviewed revision and feature head. On a mismatch, re-evaluate. On success, advance the feature to the combined direction, retain both originals with their evidence and rationale, and record one deliverable against **B**. Link superseded pending changes to it in both tasks. Exclude unrelated edits from supersession. Later tasks resume from the combined direction. Acceptance leaves Git permissions unchanged.

**Related checks** · AC02–AC05, AC07–AC12, AC16, AC19–AC22, AC29–AC31, AC44, AC64, AC68, AC70, AC72 · [Visual review](research/08-design-quality.md#evidence-for-visual-self-review) · [Budget evidence](research/04-agents-and-models.md#unattended-exploration-budgets)

## A9 · Verified delivery

After lock, keep the approved direction as a reference. Refinement creates descendant source revisions. The final patch identifies the exact reviewed and verified descendant. Removing temporary harness code must leave a runnable result in the real target. If integration materially changes the design, compare the result with the approved version, resolve the difference and review the new revision.

| View | Base and result | Picker example |
| --- | --- | --- |
| Design changes | Matching working snapshot **B** → reviewed deliverable **R** | The unfinished feature already says “Next message”. The design changes the list to a grid. The patch changes only the layout. |
| Full feature | Original task commit **H** → replay of known task edits and the design on **H** | Show the heading and grid. Exclude an unrelated staged debug flag, even if it shares a line with both. |

Capture **H** from the original task context when available. If attaching late, recover it from reliable task history or ask for the base. Use attributed changes to reconstruct the feature in an isolated copy. If attribution is uncertain, show the proposed split, ask about the disputed edit and keep the design comparison usable. A raw diff from **H** to **R** would include unrelated work. Verify the replay separately before claiming it stands alone. Changing views never alters staging.

**Verification record.** Link source and harness hashes, scenario and native example, actual browser and fixture conditions, evidence type, observed actions, test commands, outcomes, missing checks and the design decision. Run project-native build, type, accessibility, interaction and caller checks appropriate to the change. Verify the running app with temporary preview instrumentation removed. For a [library without a consuming application](#libraries-without-a-consuming-application), run the saved screen against the deliverable library build.

For the [Brain Kit pilot](product-spec.md#brain-kit-behavior-that-must-survive), run both Vitest projects `storybook` and `storybook-light`. Check keyboard focus, unavailable handoff, the linked-chat consequence, rejection retaining a pending override and acceptance clearing it. Preserve the kit’s presentation boundary and the app’s ownership of transport and state. Use fictional data. Keep consequential decisions in repository-native records and exploration history in the session.

**Apply and recover.** A review-only task returns the verified patch and evidence after preflight. Writing the destination and publishing are separate permissions.

For a combined patch, only the [delivering task](#one-delivering-task) can proceed. Before each write or publication, recheck ownership, both tasks’ restrictions and the destination. Reject stale attempts to deliver a superseded patch and return the replacement link. If the branch or working snapshot moved before application, rebuild on the new base and repeat verification. If delivery was interrupted, inspect the destination and any existing PR before retrying.

| Step | Observable behavior |
| --- | --- |
| AP1 · Preflight | Require passing review for the current deliverable revision. Check the allowed operation, destination and expected path contents. Apply the patch to an isolated copy of that target. Refresh and reverify on drift. Preserve unrelated work and staging. |
| AP2 · Write | Serialize workspace writes per checkout. Record an operation ID, before and intended after hashes, modes and recoverable before images. Recheck destination files and index immediately before writing. Use guarded file replacement and stop on unexpected changes. External editors do not honor the service’s lock. |
| AP3 · Verify | Check the actual target and compare the resulting revision with the reviewed change. For standalone integration, move project authority to the checkout only on success. A failure leaves standalone active and reports any applied edits. No commit is required. A later revert leaves the checkout authoritative and flags the missing implementation. |
| AP4 · Recover | After interruption, compare each affected path with the recorded before and after states. If all match the intended result, resume verification. If unchanged, retry only after revalidating authority and base. For mixed or unexpected contents show a recovery diff. Never reset a checkout to resolve uncertainty. |
| AP5 · Deliver | Return the application result and evidence to the bound coding task. Authorized commits, pushes, PRs and merges go through the agent’s normal tools and repository rules. Reconcile observed Git state before retrying an ambiguous operation. |

### Optional CI verification

Under D76–D78, provide a headless verifier for unsigned review records. It runs without signing keys, the local service, a coding agent or model access. The repository can make its result a required check. Existing builds and tests continue under the repository’s normal rules.

**D95 · Bind the review to the submission and verify the proposed merge.** Use the CI event to identify the repository, submitted commit and current protected base commit. Read the mandate, case rules and evidence path from that base. A proposed policy edit cannot relax its own checks. Verify the tree that would result from merging those commits. If the merge conflicts or the result is unavailable, report the block and withhold a pass. Recompute the result when either commit changes.

**One record, two delivery paths.** Propose a versioned JSON record containing the repository identity, required case results, self-reported reviewer and the paths and hashes reviewed for each case. Keep private conversations, credentials and exploration history local. The delivery path establishes which record belongs to the submitted commit.

**Separate repository inputs from local evidence.** CI can recompute hashes for files in the merge result. For a temporary story or D89 screen, record the fixture digest, simulated context and reported outcome separately. CI cannot independently reproduce a private fixture from its digest. If policy requires a real app check, a simulated screen leaves it outstanding. Exercise this distinction with AC53 and AC65.

| Path | How CI finds the record |
| --- | --- |
| External · preferred where supported | The authorized delivery workflow attaches the record to the submitted revision through the repository host or CI platform. Retrieve the attachment for that exact repository and commit. A branch’s latest successful review cannot substitute for a missing attachment. |
| Repository file | Read the configured evidence file from the exact submitted commit. Exclude that file from its own input hashes. The file can travel in the same commit as the reviewed code because it never needs to predict its enclosing commit ID. |

| Step | Proposed behavior |
| --- | --- |
| CI1 · Determine scope | Compare the protected base with the proposed merge. Use the base rules and dependencies in both trees to map changed, added and deleted paths to affected cases. Include indirect inputs such as a model catalog change with no component edit. Apply the package fallback below when the mapping is uncertain. Determine the required cases independently of the submitted record. |
| CI2 · Verify | For each required case, derive the expected inputs from the merge result using the rules below. Retrieve the record through the configured path. Check repository identity, complete input coverage, matching paths and hashes and passing outcomes. A missing record, omitted input or unsubmitted local dependency leaves the check outstanding. |
| CI3 · Report | Bind the result to the tested base and submitted commit. Report the scope, any fallback reason, changed inputs and missing, stale or failed evidence by case in human-readable and machine-readable form. Reuse matching case results when inputs and requirements remain unchanged. |

**Proposed dependency rules.** Use the same calculation locally and in CI. Start with the case’s component, callers and story. Follow transitive dependencies and include shared inputs identified by the protected rules, such as catalog data, theme tokens, assets and build configuration. Use this precise set only when the verifier can account for the inputs. A record cannot narrow the set.

When dynamic imports or runtime data make coverage uncertain, cover all potentially affected cases in the relevant packages. Include all tracked files in those packages plus shared inputs outside them. In file mode, exclude the configured evidence file from its own hashes. Compare the complete list of paths and content hashes so additions and deletions count. If the verifier cannot bound the affected packages or shared inputs, report the uncertainty and withhold a pass.

Report reviewer identity as self-reported in both machine-readable and human-readable results. A matching unsigned record can still contain fabricated outcomes. CI cannot authenticate the reviewer or independently confirm that the review happened.

**Related checks** · AC13–AC18, AC27–AC28, AC30–AC31, AC42, AC53–AC54, AC70–AC72 · [Same-line experiment](research/05-editing-and-code.md#reviewing-design-and-feature-changes) · [Verification in Brain Kit](research/11-brain-kit.md#preserve-and-reuse-the-repos-checks)

## A10 · Portable work

Give each output its own fidelity check. Reuse the revision and scenario records in A4–A6 so a reviewer can trace an exported result to the selected source.

| Output or input | Proposed mechanism and proof |
| --- | --- |
| X1 · Session | Versioned ZIP with a JSON manifest, hashes, tasks, conversation, revisions, both boards, cases, provisional fixtures, feedback, constraints, evidence and permitted assets. Include standalone sources. For a checkout, record the base and required deltas, identify external dependencies and preview sensitive inclusions before export. Reopen on another installation, report missing bases and rebind the local agent. No credentials, active permissions or pending executions transfer. |
| X2 · PNG and PDF | Render the selected revision, comparison or board at its intended sizes with Playwright. Wait for fonts, use deterministic fixtures and paginate large boards at legible scale. Verify labels, inclusion and clipping outside the workspace. |
| X3 · Interactive HTML | Produce a portable static bundle of the selected prototype with assets, scripts and fixture data. Exclude the workspace bridge and unrelated catalog entries. Serve locally in a clean environment with external networking disabled. Verify bundled interactions and list any live dependencies. Test direct file opening separately before promising it. |
| X4 · Claude Design recovery | Inspect the supplied archive before extraction. Validate paths, sizes and file types. Preserve originals, render supported pages on an isolated origin and report per-page failures. Check nested assets and actual interactions against a real export. Absent chats, comments and design lineage stay absent. |
| X5 · Reference capture | With research permission, use a dedicated browser context to capture a page or region, URL, viewport, visible state, rendered DOM and selected computed styles. Store observations separately from inferences. Link to the influenced direction. Apply the project’s controls and tokens. A screenshot by itself cannot establish source structure. |

Keep reference material and inferred preferences within the project unless a person explicitly saves a reusable reference or setting. Treat external pages, archives and rendered content as data, never as agent instructions. Copy only permitted assets and identify any substitutions.

**Related checks** · AC18, AC26, AC37, AC46–AC49 · [Portability evidence and fixtures](research/07-portability-and-outputs.md#discriminating-test-fixtures)

## Release boundaries

**First release.** Support [both connection modes on Linux, macOS and WSL2](#installation-scope) and [remote development through an existing secure tunnel](#remote-development). Both entry points use an existing coding agent. A team can install the local product in a checkout, or start a Git-free project from a brief. Hosts can use the [TypeScript SDK and embed the complete workspace](#embedding-agentic-design) under D84. Distribute the project’s software under Apache-2.0 with required notices. No hosted service or direct model key is required.

**Later releases.** D68 adds shared sessions, review and delivery of feedback to local agents. Keep project execution local and preserve task authority on reconnect. D64 adds direct model APIs and requires the workspace to perform the coding and delivery responsibilities the host takes today. Test against the same permission cases. Individual design tools for embedding, presentation authoring and editable PowerPoint are also later commitments. These decisions do not require a network service or a second agent runtime in the local product.

**Dogfooding.** Once the Brain Kit picker workflow reliably completes a real React and Storybook change and the workspace can preview its own Vue components in Histoire, keep a working installation available while designing changes to a separate copy. Use the proposed “find states needing review” exercise and measure missed cases and time to the first unresolved case. Keep Brain Kit as the independent check.

**Related checks** · AC34, AC39–AC41, AC45, AC50, AC58–AC60 · [Release decisions](research/README.md#distribution)

## Evidence and unresolved risks

**What has been exercised.** In the [public Brain Kit snapshot](research/11-brain-kit.md#observed-in-a-disposable-public-snapshot), the native Storybook exposed 2,327 stories and all 18 focused checks passed on unchanged code. A [small UI SDK fixture](research/13-storybook-alternatives.md#one-component-four-ways-to-exercise-it) exercised all four renderer and explorer combinations. Neither experiment ran this proposed product.

**Local transaction probe · 14 December 2026.** A disposable SQLite 3.54.0 database on Node.js 26.13.0 used two connections in WAL mode. After one connection reserved the reviewer’s choice and replaced the pending **1b** attempt, conditional updates from the other rejected the old automatic lock and stale reveal. **1d** could still finish. A rollback discarded an update and its event together. After a successful commit and reopen, a unique operation key suppressed a duplicate event. This tested database primitives in a controlled order. Host delivery, hardware failures and checkout recovery remain untested.

| Risk | Decisive experiment | What would change the design |
| --- | --- | --- |
| R1 · Feedback reaches the wrong task | With Codex in T3 Code and Pi independently, start from each entry point. Submit feedback while busy, idle, waiting on an unrelated question and closed. Drop an acknowledgment. Switch agents. Verify the referenced image reaches the intended model and the design changes once. | If the host cannot safely wake the task, require a bound host extension or a supported inbox pickup mechanism. Do not claim immediate two-way support on that route. |
| R2 · Six live previews are too expensive | Compare a scoped native build with pinned development servers on the picker. Test Vue Flow and a custom DOM board with the same six frames. Record cold and warm time to first and sixth reviewed design, peak memory, disk, focus loss and interaction latency. Repeat with 100 state tiles and a delayed **1c**. Compare layout and behavior with the full native explorer. | Reject any approach that changes native behavior, remounts an active frame or loses focus when another design appears. Use the measurements to choose the board and set resource limits. |
| R3 · Sync hides behavioral differences | Reorder choices, require confirmation in one direction, drop a control in another and exercise a connected attachment flow. Verify supported outcomes and explicit divergence in all four framework and explorer combinations. | Expand scenario-specific actions and observations. Mark unsupported mappings explicitly. |
| R4 · A clean patch changes the wrong thing | Start with unrelated staged and overlapping task edits. Change a shared button during review. Reconcile two competing locks and interrupt application between writes. Verify preserved staging, both historical references, actual app behavior and recovery without overwrites. | Narrow automatic application to cases with proven ownership and matching target contents. Preserve the reviewable result when a conflict blocks delivery. |
| R5 · Portable output depends on the originating machine | Open each output on a clean installation, remove a linked dependency and inspect a real standalone archive. Compare assets, supported interactions, exact selected revisions and reported gaps. | Publish only demonstrated format and runtime support. Keep the original material available for recovery. |

**[First technical proof](milestones.md#ms1--feedback-reaches-the-original-task).** Use the existing picker and one changed alternative to exercise R1 before scaling to R2. Close the canvas, reopen it, send “keep this footer” to the original task and verify one corrected source revision through the actual composer. This tests the part of the design that removes the manual issue handoff. The full five-way comparison and remaining acceptance checks still apply.
