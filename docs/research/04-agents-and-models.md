# Headless operations, coding agents, and model providers

Research snapshot dated **December 13–14, 2026 UTC**. The Pi [input](#pi-feedback-and-images) and [session recovery](#resuming-a-closed-task) experiments ran offline without inference. No product integration was built. The first-release workflow under discussion begins with a real checkout and its Storybook or Histoire, explores UI variants, and produces usable code. It runs from a local web app and CLI, with a path to self-hosting. The default operator is the user's existing coding agent with its own model access. Direct model APIs are optional.

## Findings

- **F1** — Separate the tools an agent calls from the way a canvas reaches an agent. The coding agent can invoke product operations over MCP or a checkout-local CLI. For a canvas starting or steering a task, use the host’s supported interface. Examples include T3 Code thread operations, Pi RPC and ACP for compatible agents. [MCP tools][S1] · [ACP overview][S4] · [Pi RPC][S36]
- **F2** — Agent compatibility needs a per-capability test. Claude Code, Codex, and Gemini CLI document MCP and machine-readable execution, while OpenCode documents a native ACP mode and machine-readable CLI. The ACP registry lists packaged Claude and Codex adapters and registered Gemini CLI and OpenCode distributions. Registry inclusion establishes discoverability. Versions, adapter dependencies, and feature availability still need testing. [Claude MCP][S7] · [Codex MCP][S10] · [Gemini MCP][S14] · [OpenCode CLI][S15] · [ACP registry][S6]
- **F3** — The product must own job IDs, variant revisions, progress, and write outcomes across interfaces. Neither an MCP request lifetime nor an agent's session history establishes whether a candidate was built, validated, committed to product state, or applied to the checkout. MCP stream closure semantics also differ across supported spec generations. [MCP progress][S2] · [Current MCP cancellation][S3] · [MCP 2025-11-25 transport][S26] · [ACP prompt turn][S5]
- **F4** — Direct model calls add an execution responsibility. Provider APIs can propose typed tool calls, but the application executes those tools and supplies results. A small optional proposal or comparison loop is feasible. A general coding-agent replacement also needs workspace operations, retries, tool permissions and turn management, which carry a much larger compatibility burden. [OpenAI function calling][S17] · [Claude tool use][S18] · [Gemini function calling][S19] · [Ollama tool calling][S20]
- **F5** — Agent source licenses, hosted model terms, and permission to bundle or host an agent are separate. A local product that lets an existing user-operated agent connect has fewer integration dependencies than a product that embeds, launches, or offers that agent. Anthropic provides explicit rules for the latter and separate Developer Platform terms apply to direct API use. [Claude Code legal and compliance][S21] · [OpenAI Services Agreement][S22] · [Gemini API terms][S23]

## Access choices for discussion

| Option | Execution and ownership | Benefit | Cost and validation |
| --- | --- | --- | --- |
| O1 · Existing agent calls product via CLI or MCP | The user's agent owns model selection, its session, ordinary repo tools and agent-side policy. The product owns Storybook operations, variant state, preview jobs and its own mutations. The local web app watches product state. | Works with a developer's current agent workflow and gives scripts the same operations. | No general protocol lets the app attach to every already-running agent session, display its full activity, or interrupt its conversation. Product cancellation can still stop the specific product job. |
| O2 · Design app launches an external agent as a local client | ACP supplies a generic session and prompt interface. A vendor adapter or SDK can cover gaps. The agent still owns its model access. | Supports launching design work from the web app, live agent activity, and a client approval interface. | Requires lifecycle management, support for multiple agent versions, process supervision and evidence of supported resume, cancellation, permissions and filesystem behavior. Starting an external process from the product can trigger distribution or provider-policy conditions. |
| O3 · App calls model providers directly | The product owns a bounded model loop for operations such as proposing variants or summarizing Storybook differences. Provider adapters translate tool schemas and results. | Gives users an optional model-backed path independent of installing a coding agent, and supports a local inference experiment. | Requires provider schemas, reliable tool-call validation, workflow orchestration, evaluation, and provider-specific UX for unsupported capabilities. A complete coding loop would expand scope considerably. |
| O4 · Host agent execution in a self-hosted or managed worker | The deployment operates the execution environment, checkout, preview build and agent process. | Supports remote repository access and a persistent web workspace where demanded. | Changes the trust, filesystem, process, policy and operational model. A server reachable over the network cannot read a developer's local checkout unless a separate worker or synchronization path exists. |

**Product direction.** O1 and O2 are both required from the first release. The product should support starting in an existing coding session or on the canvas. O3 is optional. A self-hosted product data and preview service is possible independently of O4’s hosted agent execution.

## Protocol mechanics and version expectations

- **P1 · CLI.** The product CLI is the lowest-dependency operation surface. Each command should have stable machine-readable inputs, outputs and exit classes, with diagnostics kept separate. Commands can reference the same checkout and normalized operation IDs as the local app. Use a single status or event contract for short operations and background jobs. Shell compatibility is a way to invoke a defined product operation even with agent clients that cannot load an MCP server. This is a proposed interface shape.
- **P2 · MCP.** Negotiate protocol and capabilities, discover via `tools/list`, invoke via `tools/call`, and return typed `structuredContent` with an output schema where supported. Clients that only pass textual content to the model need a compatibility response or the CLI fallback. Honor `listChanged` only where advertised. Prefer stdio for a checkout-bound process, and evaluate Streamable HTTP for a shared service. MCP progress tokens and notifications are useful while an operation is being observed. In the 2026-07-28 spec, closing a Streamable HTTP request stream signals cancellation, while the 2025-11-25 transport says disconnection should not be interpreted as cancellation. Use a documented transport mapping plus an explicit job cancellation operation so supported clients can recover and query state consistently. [MCP tools][S1] · [MCP progress][S2] · [MCP cancellation][S3] · [Current transports][S25] · [MCP 2025-11-25 transport][S26]
- **P3 · ACP.** Use `initialize` to negotiate protocol versions and capabilities, then `session/new`, `session/prompt`, and streamed `session/update` notifications. Sessions may support `session/load`, resume or other extras, depending on the advertised implementation. During a turn a client can receive `session/request_permission` and send `session/cancel`. Respect the agent's returned stop reason and handle pending permission requests during cancellation. Some filesystem and terminal operations depend on client capabilities. ACP can pass supported MCP server configuration to an agent, so the two interfaces can coexist. It does not establish how the product executes or persists a design operation. [ACP overview][S4] · [ACP prompt turn][S5] · [ACP initialization][S27] · [ACP tool calls][S28] · [ACP session setup][S29]
- **P4 · Vendor-native control.** Codex App Server exposes thread and turn lifecycle, notifications, approvals and interruption via bidirectional JSON-RPC. Claude Code documents print-mode streams and a structured input path, and the Agent SDK supplies native messages and permission callbacks. Gemini CLI documents JSONL from headless mode. OpenCode additionally documents its native ACP capabilities, including stop behavior. Treat richer vendor APIs as optional adapters when a specific workflow needs them. [Codex App Server][S12] · [Claude headless][S8] · [Claude Agent SDK][S9] · [Gemini CLI headless][S13] · [OpenCode ACP][S16]

## Compatibility starting matrix

| Agent | Product-driven operations from existing agent | App-driven control candidate | Evidence to collect |
| --- | --- | --- | --- |
| Claude Code | MCP and CLI through shell. Headless output supports stream JSON and documented permission behavior. | Registered Claude Agent ACP adapter or official Claude Agent SDK. | Which supported modes surface permissions, cancel an active tool, and reuse a prior workspace session. [S6] [S7] [S8] [S9] |
| Codex | MCP and CLI through shell. `codex exec` supports JSONL events and resume. | Registered Codex ACP adapter, Codex App Server, or official Codex SDK. | Adapter parity with App Server for permission requests, interruption, resume, and artifacts. [S6] [S10] [S11] [S12] [S30] |
| Pi | Built-in MCP tools and resources, plus CLI through the shell. A terminal extension can deliver user feedback with images. | Launch `pi --mode rpc` for a workspace-owned process. | Confirm delivery to the selected model, feedback during work, and recovery after the terminal closes. Pi skips interactive MCP App resources. [S36] [S37] [S38] [S39] |
| Gemini CLI | MCP and CLI through shell. Headless mode documents JSONL session, message, tool and final-result events. | Gemini CLI distribution listed in the ACP registry. | Installed version, availability of required capabilities, permission handling and stream behavior. [S6] [S13] [S14] |
| OpenCode | Shell CLI and documented MCP configuration. Its CLI supports machine-readable run output. | Native `opencode acp` documented as a client interface. | Negotiated capabilities, repo context, behavior with and without a local model, and supported commit or apply workflows. [S6] [S15] [S16] [S31] |
| Other shell-capable agents and scripts | Invoke documented product CLI commands with machine-readable output. Add MCP wherever the host supports it. | No app-driven session integration claim until tested. | Test working directory selection, CLI discovery, output integrity and job cancellation. |

Neither the registration record nor the vendors' CLI documentation verifies that an agent chooses the right design tool or produces usable code. That requires an end-to-end fixture.

## Operation coverage for a headless product

Every action a user can take in the web app needs an equivalent in the versioned product operation catalog or an explicitly unsupported status. The app and CLI can share one operation implementation, and MCP can expose schemas over that same catalog. Lower-level transport helpers may stay internal. Preserve input and output contracts, permission checks, preconditions, job metadata, and errors across all public entry points.

| ID | Operation group | Expected observable result |
| --- | --- | --- |
| H01 | Workspace and project | Discover or attach a checkout, select a project or Storybook instance, read capabilities, inspect current repository and project revision, and open, duplicate or archive design work. |
| H02 | Sources and catalog | Inspect Storybook stories, args and variants, read permitted context and component source, reindex, add references and report missing or stale inputs. |
| H03 | Rounds and state coverage | Request a numbered round, see its reserved labels immediately and follow [each candidate’s progress](12-spatial-canvas.md#revealing-a-round). Compare reviewed alternatives as they arrive. [Trace an alternative](12-spatial-canvas.md#tracing-earlier-designs) to earlier revisions, regions or workflow steps. Reference regions in text, optionally attach selections and lock a direction. Enumerate the chosen design’s states and edge cases, request changes to named cases and see in-place revisions with evidence. |
| H04 | Validation and preview | Build and preview a selected revision with stable identifiers. Read and change [interaction synchronization](README.md#trying-alternatives-together), perform an action and inspect the outcome in each live preview. Run supported explorer interactions, visual checks and repository commands. Report job state, test outcomes and artifact locations. |
| H05 | Handoff and repo writes | Request [design changes or the full feature](README.md#reviewing-the-result) for the same selected revision. Return the comparison base, included changes, dependencies and any uncertainty about scope. Preview a dry run and apply to the expected base after authorization. Report conflicts and preserve the repository’s validation and integration workflow. |
| H06 | Jobs and workspace controls | List and inspect jobs, resume observation, cancel work and report whether mutations already occurred. When the self-hosted product exposes sharing, permissions or publication, provide headless operations with the same checks. |

Use operation-specific capabilities so clients can decide whether a feature is supported, disabled for this workspace, or blocked by a missing dependency. Design work requires a vision-capable model and a working image path through the selected agent or direct API. Check both before generation. Report image size limits separately from optional capabilities such as agent turn cancellation and parallel tool calling. Errors should be structured enough for agents to recover without guessing. Examples include a stale Storybook index, an unknown story, a failed build, a changed base revision, an unavailable provider and an approval denial.

### Conceptual CLI only

Names and outputs below illustrate possible product operations. They are proposals and are not commands shipped by this project.

```text
design workspace inspect --cwd . --json
design stories list --workspace ws_1 --json
design rounds create --session s1 --story Chrome/ModelPicker --count 5 --brief-file brief.md --json
design rounds create --session s1 --count 3 --feedback "Header of 1b, footer of 1d" --json
design direction lock --session s1 --candidate 2b --json
design states generate --session s1 --json
design states revise --session s1 --case handoff-unavailable --feedback "Explain why switching is unavailable" --json
design patch preview --session s1 --expect-revision base_1 --json
```

The same logical action through MCP would appear in `tools/list` as a typed operation with equivalent input and output fields. An ACP-started agent could use either interface. Commands such as app-owned cancellation and dry runs should be explicit so they work regardless of transport notifications or the coding-agent's own policy.

## Progress, approval and cancellation

- **L1 · Distinct state owners.** The agent turn can be reasoning, awaiting its own permission, or finished while the product job remains queued, building, or validating. Product job events should use monotonic sequence numbers and stable operation IDs. A reconnecting CLI, UI, or agent should reconstruct progress from persisted events or query a durable terminal result. Report final failure or success explicitly and include revision and artifact references.
- **L2 · Mutations and approval.** Agent/runtime permissions control general code editing and command execution. Product permissions govern operations like applying a selected variant or changing product sharing. Preserve both at their respective boundaries. If an approval channel is unavailable, the product should return the required decision and make the operation resumable, or pause before applying it. A supplied capability or an agent's lack of a prompt is insufficient evidence of approval.
- **L3 · Cancellation.** Agent turn cancellation stops the orchestration in that agent where supported. Product job cancellation stops its separately managed preview, test, or generation job. Return what happened if a write already completed. Build cancellation, pre-apply cancellation and post-commit cancellation have different expected outcomes. Keep writes bounded to the requested revision and protect against duplicate applies when a tool request is retried.
- **L4 · Disconnect and retry.** Specify whether each operation is request-bound or durable before returning a job ID. Use idempotency for retryable writes and optimistic revision checks for changes originating from multiple clients. A dead agent CLI can leave an external command or a product job running. Verify process cleanup and record which jobs are still active rather than deriving state from a process exit alone.

## Unattended exploration budgets

[D41](README.md#budgeting-unattended-exploration) combines project limits with task overrides. The following enforcement details are recommendations. Show the effective limits, consumption, remaining allowance and reason for stopping through both the agent and the canvas.

| Ref | Limit | What the workspace can control |
| --- | --- | --- |
| B1 | Rounds and variations | Count distinct alternatives across the task. Reserve capacity before starting parallel work. Reopening a round or retrying the same request should preserve its count. The baseline, viewport and theme combinations, and required state checks are separate from creative alternatives. |
| B2 | Elapsed exploration time | Check the deadline before starting new exploration. Stop scheduling work at the limit. Report any work still running. Stopping an external agent’s current call depends on the host. |
| B3 | Model expenditure | Count usage attributable to this task. Distinguish reported spend, estimates and unavailable data. An estimate can guide the next decision. A guaranteed spending ceiling requires a way to bound charges before dispatch, including concurrent and in-flight work. |

Carry the same budget through reconnects and agent changes. Keep required validation visible if an exploration limit is reached. If a separate task-wide limit prevents a required check, preserve the incomplete result and state what remains.

**Pi 1.10.0 offline check, 14 December 2026.** A synthetic session with an earlier usage record returned 900 tokens and $0.09 through `get_session_stats`. Adding a second record for design work returned 1,000 tokens and $0.10. Only the additional 100 tokens and $0.01 belonged to design in this controlled case. Interleaved coding work would make subtraction unreliable. Pi’s streaming usage is cumulative for one response and may remain zero until completion. The check used fixture values and made no model call. [Session totals][S43] · [Streaming usage][S44]

**Codex 0.177.3 schema check.** The locally generated App Server schemas matched the pinned release. Token updates carry thread and turn IDs with last and total counts. A thread usage query can return estimated credits, estimated dollars and native dollar usage. Both dollar fields can be absent or null. A thread goal can specify a token budget. These interfaces alone cannot guarantee a design-only dollar ceiling. Availability through T3 Code, actual charges and enforcement during active work remain unverified. [Token updates][S45] · [Thread query][S46] · [Usage response][S47] · [Goal parameters][S48]

## Direct model options and execution locality

| Provider class | Evidence and proposal |
| --- | --- |
| OpenAI API | Function calling defines tool schemas and returns one or more calls for the app to execute. The guide documents strict schema handling and available tool-choice controls. Test which model accepts the selected argument schemas and visual evidence. [S17] |
| Anthropic API | Claude documents client and server tools with distinct execution paths. The optional direct product adapter would use client tools for project operations, executing and returning validated results in the application. Treat the Claude Agent SDK as an agent runtime adapter. [S9] [S18] |
| Gemini API | Gemini documents function declarations, tool responses and single, compositional or parallel function calling depending on model and SDK path. Test supported schema keywords and use the smallest reliable schema for a cross-provider feature. [S19] |
| Local inference | Ollama documents tool calling. It can exercise the same bounded direct-model workflow with selected model and features. Test visual support, parallel calls, latency and schema reliability per model. The project app, agent binary and inference endpoint being local are independent variables. [S20] [S32] |

A portable first adapter can normalize text, image evidence references, typed tool requests and results, usage where reported, and terminal errors. Preserve provider-specific capabilities separately. The generating model must receive and inspect the relevant renders. If an adapter passes only filenames, the agent needs a working way to open those images. If image delivery fails during review, preserve the unreviewed revision and resume once vision is available. Deterministic operations such as listing stories and running tests can still work without inference.

Local offline operation is a useful test with three distinct claims. The product can inspect an existing checkout and Storybook with cached dependencies and local assets. A coding agent only works offline if it supports a local model and all required dependencies are present. A self-hosted app can still use remote inference by design. Record external dependencies during the offline test, including Storybook build assets, registry reads and connected inference. [OpenCode provider documentation][S33] · [Ollama FAQ][S32]

## Licensing and provider policy

- **R1 · Source licensing.** Codex and Gemini CLI publish Apache-2.0 licenses. OpenCode publishes an MIT license. Review notices and the licenses of any shipped adapter and its transitive dependencies separately. The repository license does not govern access to an external model service. [Codex license][S24] · [Gemini CLI license][S34] · [OpenCode license][S35]
- **R2 · External agent vs. bundled or launched agent.** The Claude Code legal page says preinstalling or running Claude Code in a product or service requires its Commercial Terms and documented conditions unless otherwise agreed. Its conditions include the unmodified published binary and limits on intermediating usage. Confirm applicability to each proposed integration posture before promising O2 or O4 support. [Claude Code legal and compliance][S21]
- **R3 · Direct API and plan terms.** API, agent distribution, consumer subscription use and hosted execution are separate scopes. Review applicable organization policy, permitted automation, data-use terms and usage attribution for each tested provider path and deployment claim. Operator-selected providers simplify choice without making their terms interchangeable. [Claude Code legal and compliance][S21] · [OpenAI Services Agreement][S22] · [Gemini API terms][S23]
- **R4 · Local model distribution.** Review the selected model weight license separately from the inference engine, API compatibility, and client licenses. An endpoint claiming tool support provides no evidence that arbitrary model weights may be bundled or redistributed. Record exact model variants when reporting compatibility. [Ollama tool calling][S20] · [Ollama FAQ][S32]

## Equivalence tests before a support claim

| ID | Test | Success criterion |
| --- | --- | --- |
| T01 | Web, CLI and MCP using deterministic fixture inputs | Each surface can produce equivalent state changes, variant and artifact metadata, permissions, and structured validation outcomes. Normalize timestamps and IDs only where they are intentionally generated. |
| T02 | Same live Brain Kit fixture with Codex in T3 Code and Pi independently | Start once in each agent and once from the canvas with each agent. For all four runs, compare the live picker, combine two references, lock a direction and revise an edge case. Each patch must use the expected base, include the app, relevant stories and tests, and pass the project’s checks. Different valid patches are acceptable. |
| T03 | Operation catalog coverage | An inventory maps each exposed web app action to a headless operation and tests for success, denial and unsupported state as appropriate. The app and CLI must not silently skip capabilities when the MCP host rejects a newer schema. |
| T04 | Lifecycle and failures | Pause for approval, reject, approve, disconnect, cancel build before writing, and retry after a transient failure. Query result state from a second caller. Confirm clean or recoverable workspace state and no duplicate mutation. |
| T05 | Protocol and adapter negotiation | Exercise the minimum supported MCP and ACP versions against representative host releases and official or registry adapters. Verify optional capabilities and fallbacks with a missing capability, legacy transport, malformed result, and interrupted stream. |
| T06 | Optional direct providers and offline | Run the same schema and tool-result fixture through two model-provider adapters and one selected local model when applicable. Perform deterministic checkout and Storybook operations without inference. Repeat tests without network after documented local inputs are present. |
| T07 | Vision across the full connection | Test an image-capable model with working image delivery, a text-only model, and a connection that drops images. Only the first can perform design work. Repeat with the web UI closed. Interrupt image delivery mid-review and verify that the revision stays unreviewed and can be resumed. |
| T08 | [Automatic invocation](README.md#two-ways-in-two-ways-to-work) | Enable automatic design and ask each agent to add a model to the catalog without mentioning the UI. Verify that it invokes the workspace, renders the picker with the new entry and inspects the result. Repeat with a name long enough to obscure the selection mark. Verify the agent spots the problem and rechecks its fix. |
| T09 | [Intervene during automation](README.md#two-ways-in-two-ways-to-work) | Give styling feedback on the canvas and verify the agent keeps selection authority. Request another round from the coding conversation. Both surfaces should show that the user will choose. Try a pending automatic lock after the request is saved and verify it cannot replace the user’s choice. Reopen the session and explicitly return selection to the agent. Confirm that the original task permissions still apply. |
| T10 | [Inline review](README.md#reviewing-a-round-in-the-coding-conversation) | Select a model in one candidate and verify the corresponding selection in the baseline and another candidate. Disable synchronization from the coding agent and verify that the canvas reflects the mode and allows independent interaction. Repeat when the session is inactive or live embedding fails. Verify labeled captures, the link to the exact round and the meaning of “keep the footer of 1d” after resuming. |
| T11 | [Resume or choose](README.md#returning-to-a-design) | Close the original agent, start an unrelated task in the same checkout and submit feedback from the canvas. Only the original conversation should receive it. Repeat with missing history and with an empty session that reuses the expected ID. In both cases wait for the user to choose an agent. Retry delivery and check that only one round appears. |
| T12 | [Unattended budget](#unattended-exploration-budgets) | Override one project limit for a task. Request more parallel alternatives than remain, retry one request, then reconnect with the other agent. Check the same remaining allowance on both surfaces. Repeat with delayed and missing cost reports. No unavailable amount appears as zero and no required check is silently skipped. |

## Two entry points into one design session

- **E1 · Start in the agent.** The current task calls the design CLI or MCP service. It selects a workspace and base, creates a session and receives its ID, link, and available operations. When interactive, the agent can wait for a bounded interval or follow design events. With the UI closed it can still generate and compare rounds, reference parts of earlier candidates, lock a direction, refine the state canvas, validate and produce a patch. An automatic run uses the parent task’s effective permissions. It never grants itself publication or merge authority by choosing a design.
- **E2 · Start on the canvas.** Attach to the selected workspace, pick an agent and give it a turn through a supported host. The agent calls the same operations. Feedback should record the design-session ID, referenced candidates or states, expected revisions, and a unique event ID. Selection supplies optional context. Show whether the feedback was saved, received or acted on. Replaying a request should never duplicate a round or replace a newer state. Track a cursor so retries do not duplicate work.
- **E3 · Reopen elsewhere.** A design session can outlive a provider conversation. Persist the brief, candidate sources, comparisons, decisions and pending comments independently. A client with no inbound message support can collect unread events on its next call. Immediate continuation after an agent exits requires an authorized host that can start a new turn. [MCP elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) deals with requesting input during an operation. It provides no universal way for a design tool to inject a new prompt into an arbitrary existing shell agent.

Under [D24](README.md#how-the-design-agent-should-work), the session records who can select the next direction. Before accepting an automatic lock, check for newer feedback. If a request to choose arrives while a candidate is rendering, the agent can finish preparing the comparison. It must leave the choice open even if the user closes the canvas or the host stops waiting. A design selection grants no additional authority over the coding task.

Under [D42](README.md#when-the-agent-should-ask), an unattended agent can settle reversible presentation choices. For an unresolved consequential choice, show one question in the coding conversation and on the canvas. Link the affected cases and explain what each option would do. Keep the question with the saved session so the user can answer from either entry point after a reconnect. Hold the affected decision until the answer arrives.

For [feedback during generation](README.md#watching-a-round-take-shape), tell the user whether the agent saved a preference for a later round or redirected specific unfinished alternatives. Keep the source reference and affected labels with the feedback when moving between the canvas and the coding conversation. Redirecting work alone leaves selection authority unchanged.

### Inline design comparisons

Under [D35](README.md#reviewing-a-round-in-the-coding-conversation), use the same session, round, candidate labels and revisions for an inline comparison and the full canvas. A reviewer can try the prototype and refer to it in ordinary conversation. When only screenshots are available, identify them as captures and keep the live canvas one link away.

Use the [same short titles and intent](README.md#reading-a-design-comparison) beside live previews and screenshots. When asked for advice, compare the named revisions against the brief and explain relevant tradeoffs. A recommendation leaves selection authority unchanged. For unattended work, keep the agent’s actual choice and rationale in the decision record.

[T3 Code’s visual replies and MCP Apps guide](https://github.com/pingdotgg/t3code/blob/25673d88e3d1f98103ba8bc3e561832bb9e1203f/docs/user/html-renders.md) documents interactive MCP Apps for Codex on up-to-date servers. The app can remain visible after a turn, but interaction requires a running agent session. The separate HTML preview mechanism blocks private and local network addresses during preview. A self-contained mockup cannot establish that a checkout’s live preview will load.

The [MCP App frame](https://github.com/pingdotgg/t3code/blob/25673d88e3d1f98103ba8bc3e561832bb9e1203f/apps/web/src/components/chat/McpAppFrame.tsx#L552) is sandboxed. The [host policy](https://github.com/pingdotgg/t3code/blob/25673d88e3d1f98103ba8bc3e561832bb9e1203f/packages/shared/src/mcpApp.ts#L167-L194) restricts network and frame destinations. Test each explorer’s ability to mount, receive keyboard input and report actual state inside the host before offering live mode. Host documentation and source were reviewed. Neither explorer was exercised inside a T3 Code MCP App.

### Candidate host integrations

[D36](README.md#reviewing-a-round-in-the-coding-conversation) selects **Codex in T3 Code and Pi independently**. Use the same [Brain Kit](11-brain-kit.md) scenario for both. The standalone Codex and OpenCode routes remain reference comparisons.

| Ref | Route | What to establish before promising support |
| --- | --- | --- |
| H-A | [T3 Code outside agents and local host scripts](https://github.com/pingdotgg/t3code/blob/25673d88e3d1f98103ba8bc3e561832bb9e1203f/docs/user/outside-agents.md) document project and thread operations, messages and events. | Bind an explicitly selected task to one session. Test busy, idle, waiting-for-input and closed states. The host script’s send operation can answer a pending question. Avoid routing a visual comment as an approval or an answer to an unrelated prompt. Check the installed version and permissions. |
| H-B | Codex App Server has thread resume and turn start, with steering for active turns. [S12] | A standalone Codex adapter must own or be permitted to access the relevant session. In T3 Code use the host route to avoid a second controller driving the same turn. |
| H-C | OpenCode documents native ACP. [S16] ACP has session setup, prompts, updates and cancellation. [S4] [S5] | Prove two-way delivery, permission behavior, cancellation, recovery and headless operation using the installed version. If session resumption is unavailable, supply the saved design context to a new authorized session. |
| H-D | The canvas starts a Pi subprocess and drives it over RPC. [S36] [S37] | Test an idle prompt, feedback while tools run, cancellation, reconnect and model receipt of images. Confirm the selected revision separately from Pi’s run status. |
| H-E | An existing Pi terminal uses the product CLI or MCP. A small optional extension could receive feedback for that session. [S38] [S39] | Bind the correct Pi task even when two terminals share a checkout. Switch or fork sessions and verify that stale feedback stays with the original task. Without a listener, fetch unread events on the next product call. |

A test should start in each direction, switch surfaces mid-edit and finish with the same selected revision and evidence. Repeat unattended with the browser closed and a separately authorized task. Test a stale edit and a duplicated event, and confirm neither consumes unrelated host approval. No production session was connected, configured or messaged.

### Pi feedback and images

**P5 · Start on the canvas.** Pi’s RPC interface controls a child process. A `prompt` can carry text and images. During work, `steer` delivers feedback after current tool calls and before the next model call. Use `follow_up` for work that should wait. A response of `handled` can mean an extension consumed the input without starting a run. For a started run, `agent_settled` accounts for retries and queued work that can follow `agent_end`. Check the design revision to establish what actually changed. [RPC lifecycle][S36] · [Commands][S37]

**P6 · Start in a Pi terminal.** RPC alone gives the canvas no way to attach to an arbitrary running terminal. My recommendation is an optional Pi extension for immediate delivery. Bind it to the selected task and send the user’s submitted feedback through `pi.sendUserMessage` with the referenced images. During streaming, specify the delivery mode. Unbind on session change. Keep the product CLI and MCP usable independently. If the task is disconnected, show that the comment is saved and waiting. [Extension API][S38]

**P7 · Compare designs.** Pi 1.10.0 omits MCP App resources. A terminal that supports inline images can show labeled captures alongside the link to the exact round. Otherwise provide the labels, image paths and link. For the model, Pi’s MCP resource reader supports images. When using Pi’s default codemode tool path, explicitly forward returned image blocks with `image(...)`. Verify model receipt independently of terminal rendering. [MCP resources][S39] · [Terminal support][S40]

**Offline experiment, 14 December 2026.** The installed `@earendil-works/pi-coding-agent` 1.10.0 ran in temporary home and working directories with no provider credentials, persisted sessions, MCP servers or project configuration. A bare RPC `get_state` returned an idle session with zero messages and the process exited cleanly on stdin close. A disposable extension then intercepted a synthetic label, `round-1 / 1d / footer`, and a one-pixel PNG before inference.

| Ref | Input route | Observed result |
| --- | --- | --- |
| I1 | RPC `prompt` with text and image | The input hook received the exact label, PNG MIME type and matching SHA-256 digest. The response was `handled`. |
| I2 | An extension command called `pi.sendUserMessage` in the same RPC process | The hook received the same content and session ID with the extension as the source. Message and pending counts remained zero. |
| I3 | A separate interactive Pi process in a pseudoterminal, with the test extension loaded at startup | A local signal after startup triggered delivery to the idle terminal. The label, image digest and terminal session ID matched. No agent run started. |

These checks establish input delivery in controlled sessions. They leave the actual canvas connection, delivery during active work, terminal image display, model vision and the resulting patch unverified.

### Resuming a closed task

[D37](README.md#returning-to-a-design) calls for automatic resumption when the original task can be recovered. The trigger is a submitted request. Opening the canvas to review earlier rounds leaves the agent idle. Keep a pending request with its design revision until the intended task acknowledges it. If recovery fails, offer a choice of agents and keep the design available for review.

**Offline experiment, 14 December 2026.** Pi 1.10.0 opened two synthetic saved conversations for one temporary working directory. The older one contained a picker reference. The newer one held an unrelated task. Each trial started a separate RPC process and inspected its state and messages. No prompt or provider request was sent. [Session options][S41] · [Session storage and branches][S42]

| Ref | Startup choice | Result |
| --- | --- | --- |
| I4 | `--continue` with the unrelated task most recent | Opened the unrelated task. The result changed after opening the picker session. |
| I5 | `--session` with the picker’s full ID or existing file path | Both restored the expected ID and picker message. |
| I6 | `--session` with the full ID after deleting the picker fixture | Exited with an error indicating no matching session. |
| I7 | `--session` with the missing file path | Opened an empty conversation with a new ID. |
| I8 | `--session-id` with the deleted fixture’s ID | Opened an empty conversation under the original ID. An ID check alone would have accepted it. |

**Pi recommendation.** Resume by full ID with `--session`. Check the returned ID, working directory and a known reference to the design task on the active conversation branch. Pi can retain several branches under one ID. Treat missing or mismatched context as failed recovery. For a closed ephemeral session, go directly to agent choice.

**T3 Code recommendation.** Inspect the linked environment, project and thread before starting a turn. Verify that the thread still represents the intended task and can accept the request under its current permissions. The [host script documentation](https://github.com/pingdotgg/t3code/blob/25673d88e3d1f98103ba8bc3e561832bb9e1203f/docs/user/outside-agents.md#host-scripts-t3-thread) says that sending to a thread awaiting input answers its question. Keep unrelated feedback pending while that question is open. The interface was reviewed without messaging a live thread.

If a user chooses another agent, supply the saved design context and outstanding feedback once. Verify the selected agent can inspect the renders. Respect both the original task’s limits and the new host’s permissions. Recovery through an actual canvas, delivery to a model and continuation through a patch remain untested.

## Remaining questions
- **Q3** — Should the optional direct-model path propose and compare candidates only, or also edit repository code before a coding-agent handoff?
- **Q4** — Does the self-host path require a user-operated web app and preview runtime with local checkouts, a remote worker, or remote agent execution?

## Sources and evidence limits

Public documentation and registry records were read without authenticated sessions. The MCP “latest” source resolved to specification 2026-07-28. Older host behavior, account rules, and actual compatibility have not been tested. Official sources describe available interfaces. Release scope, parity gates and API shapes above remain proposals.

[S1]: https://modelcontextprotocol.io/specification/2026-07-28/server/tools
[S2]: https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/progress
[S3]: https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation
[S4]: https://agentclientprotocol.com/protocol/v1/overview
[S5]: https://agentclientprotocol.com/protocol/v1/prompt-turn
[S6]: https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json
[S7]: https://code.claude.com/docs/en/mcp
[S8]: https://code.claude.com/docs/en/headless
[S9]: https://code.claude.com/docs/en/agent-sdk/overview
[S10]: https://learn.chatgpt.com/docs/extend/mcp?surface=cli
[S11]: https://learn.chatgpt.com/docs/non-interactive-mode
[S12]: https://learn.chatgpt.com/docs/app-server
[S13]: https://geminicli.com/docs/cli/headless/
[S14]: https://geminicli.com/docs/tools/mcp-server/
[S15]: https://opencode.ai/docs/cli/
[S16]: https://opencode.ai/docs/cli/acp/
[S17]: https://developers.openai.com/api/docs/guides/function-calling
[S18]: https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview
[S19]: https://aistudio.google.com/docs/function-calling
[S20]: https://docs.ollama.com/capabilities/tool-calling
[S21]: https://code.claude.com/docs/en/legal-and-compliance
[S22]: https://openai.com/policies/services-agreement/
[S23]: https://aistudio.google.com/docs/terms
[S24]: https://raw.githubusercontent.com/openai/codex/main/LICENSE
[S25]: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports
[S26]: https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
[S27]: https://agentclientprotocol.com/protocol/v1/initialization
[S28]: https://agentclientprotocol.com/protocol/v1/tool-calls
[S29]: https://agentclientprotocol.com/protocol/v1/session-setup
[S30]: https://learn.chatgpt.com/docs/codex-sdk
[S31]: https://opencode.ai/docs/mcp-servers/
[S32]: https://docs.ollama.com/faq
[S33]: https://opencode.ai/docs/providers/
[S34]: https://raw.githubusercontent.com/google-gemini/gemini-cli/main/LICENSE
[S35]: https://raw.githubusercontent.com/anomalyco/opencode/dev/LICENSE
[S36]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/rpc.md
[S37]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/rpc-commands.md
[S38]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md#pisendusermessagecontent-options
[S39]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/mcp.md#use-resources
[S40]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/usage.md
[S41]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/cli.md#session-options
[S42]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/sessions.md
[S43]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/rpc-commands.md#get_session_stats
[S44]: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/json.md#reconstruct-streaming-messages
[S45]: https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server-protocol/schema/json/v2/ThreadTokenUsageUpdatedNotification.json
[S46]: https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server-protocol/schema/json/v2/NullableGetAccountTokenUsageParams.json
[S47]: https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server-protocol/schema/json/v2/GetAccountTokenUsageResponse.json
[S48]: https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server-protocol/schema/json/v2/ThreadGoalSetParams.json
