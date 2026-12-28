# From approved design to verified implementation

**Design record · Implemented in 0.8.0** · [Current architecture](../architecture.md#implementation-and-delivery) · [Product requirements AC13–AC17](../product-spec.md#w4--review-and-land-usable-code) · [Verified delivery](17-architecture-plan.md#a9--verified-delivery) · [Brain Kit pilot](11-brain-kit.md)

> **This is the plan that led to 0.8.0, written against 0.7.2.** It is kept for its reasons and its evaluation method. The [current architecture](../architecture.md#implementation-and-delivery) describes what exists.

**Give the selected design one dedicated engineering pass.** Keep exploration fast. A reviewer can stop with an approved design or request implementation in the same task. The result is one reviewable patch, evidence for the behavior it changes, and a comparison with the approved design. Applying it remains a separate decision.

The first end-to-end demonstration should be small. Ask for a phone example of Brain Kit’s picker **in Storybook only**. The agent should use the existing story factory, supply the existing phone input, add a meaningful interaction check, and run it in both themes. The diff should contain only the authorized story file. If the requested behavior needs a new production API, show the limitation and the smallest proposed scope change. Keep the approved design available either way.

## Delivery sequence

Treat each R1.1–R6.4 item as a reviewable change. Pair failing regression tests with their fixes before merging. Land the correctness fixes first. Keep intermediate CLI-only work available for development until Studio and connected agents can complete the workflow.

| Phase | Deliverable | Dependency | Exit demonstration |
| --- | --- | --- | --- |
| [R1](#r1--correct-verification-before-changing-generation) | Verification and named checks | Existing delivery engine | Replay alone and an unrelated successful command both leave Apply disabled. |
| [R2](#r2--enforce-the-requested-scope) | Enforced write scope | R1 readiness rules | A widget can build against shared tokens without gaining permission to edit them. |
| [R3](#r3--implement-one-approved-direction-locally) | Separate implementation revision and local agent workflow | R1, R2 | Finish the Storybook-only example from a locked design without changing its source or case history. |
| [R4](#r4--make-the-implementation-fit-the-repository) | Repository discovery and change-specific tests | Start discovery alongside R2. Integrate with R3. | Implement a production change in the owning layer and prove it through a real caller. |
| [R5](#r5--run-asynchronously-and-expose-progress) | Background execution, Studio and host integration | Start job handling after R1. Enable the complete path after R3 and R4. | Close Studio, reconnect, repair a failed check and review one current candidate. |
| [R6](#r6--evaluate-actual-implementations) | Engineering review and release evaluation | Define evaluation fixtures in R1. Run with R4 and R5. | Independent checks distinguish good generated implementations from visually convincing regressions. |

## Decisions and invariants

### D1 · Preserve the design and create a separate implementation

| Artifact | Identity and ownership | Contribution to review |
| --- | --- | --- |
| **B · Baseline** | Matching captured working snapshot, including staged, unstaged and untracked inputs. Retain Git head, index, branch and manifest digest. | Starting point for an isolated editor and patch replay. |
| **D · Design** | The approved revision, its build attempt, part locks, case definitions, decisions and observations. Keep `lockedId` pointing here. | Read-only design reference. Preserve the exploratory diff B → D. |
| **I · Implementation** | A distinct revision under the same task, tied to B and D. Each repair creates a new revision. | Deliver B → I. Compare D and I visually under matching conditions. |

Keep the existing **Full feature** comparison from the original commit with attributable edits only. Include/exclude choices resolve earlier work. They cannot change which implementation files ship. Preserve the working tree and index through implementation and verification.

### D2 · Separate what can be seen, changed and tested

| Scope | Rule |
| --- | --- |
| S1 · Read and build | Use the project inputs needed to understand and run the change. Existing preview projection and upload permissions still apply. |
| S2 · Write | Record repository-relative paths, owning packages, allowed file roles and explicit exclusions. Intersect the task request with project restrictions. A larger build or test scope never grants writes. |
| S3 · Verify | Follow consumers and shared inputs. When impact is uncertain, broaden checks to the affected package and report the reason. |

Choosing Storybook as the preview target says where to render. A **Storybook-only** request constrains S2. Use the same distinction for Histoire. An explicit restriction on all edits also applies to exploration drafts. Keep temporary preview infrastructure outside the sealed source.

### D3 · Use the target repository’s conventions

Resolve the installed framework and explorer versions, project instructions, package ownership, adjacent implementations, native checks and real callers. Cite a source for each consequential decision. Prefer existing components and public APIs. A new component or shared API change needs a concrete reason and an impact assessment. Keep setup optional.

### D4 · Give implementation its own lifecycle

Use the existing host, SQLite task, reservations and execution policy. Give the implementer a self-contained assignment suitable for a fresh context. Keep it resumable by the bound host or local CLI. Implementation authority, spending, design decisions and checkout writes remain separate.

### D5 · Verify the exact candidate

Keep separate results for design approval, candidate completion, verification, application and destination verification. A successful replay proves source equivalence. Delivery additionally requires current scope, required project checks, visual evidence and any required engineering review. Never silently remove files from a reviewed diff or carry a verdict across changed inputs.

## R1 · Correct verification before changing generation

**R1.1 — Reproduce the two readiness failures.** Extend [delivery tests](../../tests/delivery.test.ts) and the Rust tests in [delivery.rs](../../src/delivery.rs). Use a fixture with a real behavior assertion.

| Test | Sequence | Required result |
| --- | --- | --- |
| T1 | Complete visual review, prepare, then call `patch.verify` without commands through the SDK. | Replay passes. Project checks are missing. Inspect and download work. Apply through both Studio and the interactive CLI is denied. |
| T2 | Fail a required assertion, replay without commands, then run `node --version` successfully. | The original failure remains visible and blocking. Only a passing rerun of that requirement on the same inputs can resolve it. |
| T3 | Pass two checks, rerun one, interrupt it and restart the service. | The interrupted check remains outstanding. The other result survives if its inputs match. |
| T4 | Apply a checked patch, fail destination verification and restart. | The write remains recoverable and undoable. Destination verification stays false. |
| T5 | Run the registered picker test, then try substituting a version command under the same ID. | The real assertion can earn a pass. Reject the substitution. A different plan cannot inherit that pass. |

**R1.2 — Centralize readiness.** Extract the decision from `verify`, `report`, `observed_status`, `write` and `review_record` into a shared evaluator in a proposed `src/verification.rs`. Return the replay result, missing or failed requirements, verification scope, and reasons a write is blocked. Derive `canApply` from current evidence, destination position, policy and owner authority. Re-evaluate immediately before writing, including patch-ID-only requests. A review-only task may finish with a verified result and no write permission.

**R1.3 — Bind checks to a plan.** Persist versioned requirements before executing them. Each needs a stable ID, purpose, applicable cases, origin, working directory, authorized runner and expected evidence. Compute a digest over the resolved requirements and execution inputs. Keep command arrays and logs on the checkout machine. The trusted CLI can register project commands. Studio and MCP may request permitted check IDs only. During the transition, use the reviewed design as the check target until R3 supplies I.

Store results by target, plan digest, check ID and replay or destination scope. Invalidate the selected result before launch. Merge reruns by ID. Ad hoc commands remain diagnostic. Changing a runner requires a new plan, patch ID and verification. Removing a failed requirement also needs an authorized change of policy or scope. Retire the prior approval. A missing plan, an empty plan or an interrupted run cannot produce `verified`.

Ship the minimal trusted CLI operation `verification.plan` in R1. Use the existing [picker skill fixture](../../tests/skills.test.ts) to exercise the proposed sequence below. Substitute the returned IDs. In R3 also pass `candidateId`. Bind the runner and expected test file at registration. Require the named test to execute and pass. Reject a runner that produces no expected test result.

```sh
design call verification.plan '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","checks":[{"id":"picker-label","purpose":"Render the approved label","cwd":".","argv":["node","--test","picker.test.mjs"],"expectedTest":"picker.test.mjs"}]}'
design call patch.prepare '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","planId":"PLAN_ID"}'
design call patch.verify '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","patchId":"PATCH_ID","checkIds":["picker-label"]}'
```

**R1.4 — Migrate existing paths.** Read old operation records with defaulted fields. Preserve their original IDs for inspection, before-images, mixed-write recovery and undo. Require fresh evidence before any new application or patch-backed CI record, including interrupted writes that currently map back to `verified`. Preserve the independent Current-only review path. Update [reconciliation](../../tests/reconcile.test.ts), [hybrid Studio](../../tests/network-hybrid.test.ts) and [remote build](../../tests/network-build.test.ts) fixtures to run named checks locally before expecting Apply. Keep the [destination and CI record tests](../../tests/delivery-record.test.ts) green.

Update the delivery skill, SDK, local operation schemas and Studio check labels in this change. Migrate the skill, scoped-design, Studio and container fixtures to the new positive path. Retain negative tests for ad hoc commands. An older client can still inspect an unverified diff. Show how to register missing checks on the checkout machine.

Until X2 lands, reconciliation can still prepare a provisional diff. When attaching the first named plan, replace the provisional patch reference and contributor supersession reference together after rechecking both tasks. An unplanned or superseded patch ID remains inspectable only. Test a retry between registration and preparation.

## R2 · Enforce the requested scope

**R2.1 — Capture intent.** Add a typed scope to task input and the implementation request. Support an explicit story or variant, component, application feature, or shared design-system change. Derive a narrow proposal from the brief, selected source and ownership. Carry explicit constraints forward through refinement and handoff. Show unresolved ownership or contradictory requirements before editing. Never default an ambiguous request to unrestricted project writes.

**R2.2 — Validate the actual change.** Keep [scope.rs](../../src/scope.rs) responsible for build inputs. Add a separate validator over the full baseline and sealed candidate manifests. Check additions, edits, deletions, mode changes and both paths of a move, including files outside a projected package. Retain existing path and symlink guards. Enforce at sealing, before expensive checks, and at readiness. Apply delivery-only restrictions to the proposed patch in R2 and to I in R3. Report each offending path, the rule and the owner. Return the draft for repair. Recompute the complete B → I delta after each repair.

**R2.3 — Check dependency direction.** Apply existing workspace boundary rules, export maps and repository lint or purity checks. Check new edges even when both changed paths are authorized. Flag unresolved import aliases and dynamic dependencies for wider verification or review. A file allowlist alone cannot establish ownership of state or transport.

**R2.4 — Exercise the boundary.** Extend the [workspace fixture](../../tests/scoped-design.test.ts) with an app, a presentational kit, shared tokens and stories. Add a failure for changing a token from a widget-only task. For a story-only task, reject edits to components, global explorer configuration, manifests and lockfiles. Also reject an app import from shipped kit source. An explicitly authorized scope expansion must record the reason, affected consumers and a new scope digest before retrying.

Distinguish a file grant from a named story or variant grant. For the latter, compare declarations and shared setup against B using the supported framework parser. Allow the selected example, its inline test and necessary imports. Test a sibling edit and a shared decorator change **inside the allowed file**. Reject known violations. When shared effects cannot be resolved, require a scope decision before passing G1.

## R3 · Implement one approved direction locally

**R3.1 — Persist an implementation request.** Extend [Task, Revision and Event](../../src/model.rs) with defaulted fields so existing SQLite task rows still load. Give revisions an explicit role. Keep public progress and IDs in task state, private execution details in the task’s local storage, and the existing file recovery journal in delivery. Use one active implementation per delivering task and retain previous attempts for inspection.

Use the [J1–J7 lifecycle](#r5--run-asynchronously-and-expose-progress) from the start. Exclude implementation events from generic slot completion, `host.next` and automatic origin dispatch during the local pilot. A ready preview must never close this request. Enable dispatch only for compatible, authorized hosts in R5.

| Record | Minimum durable fields |
| --- | --- |
| K1 · Request | Request ID and payload digest, owner, B and D IDs and hashes, constraints and case-definition digest, effective S2, authorization reference, budget, state and event ID. |
| K2 · Candidate | Implementation revision ID, request ID, parent, build attempt, sealed tree digest, changed paths, implementation rationale, required case definitions and fresh observations. |
| K3 · Verification | Candidate and baseline digests, plan and policy digests, execution generation, individual check results, evidence references, review findings and outstanding gaps. |
| K4 · Patch | Existing destination and recovery metadata, plus request ID, design ID, candidate ID and attempt, scope and plan digests. Bind these to the patch ID. |

**R3.2 — Add a thin local workflow.** Implement the proposed operations in `src/implementation.rs`, route them through [server.rs](../../src/server.rs) and expose them through `design call`. Reuse the current revision, editor, capture and delivery primitives. Prove this path with the CLI before wiring paid dispatch.

| Step | Operation and owner | Behavior |
| --- | --- | --- |
| L1 | `implementation.request` · reviewer or previously authorized task | Require a current approved design and completed required design cases. Pin K1. Same request ID and payload returns the existing request. Reject conflicting reuse. |
| L2 | `implementation.inspect` · task participants | Return status, scope, revision IDs, checks, gaps and next action. Give the local implementer the complete brief and permitted source and evidence references. |
| L3 | `implementation.reserve` · local implementer | Return one editor ID and directory for B. A retry recovers the reservation. Supply D separately. Reuse sound changes from D selectively or adopt its full delta if it passes the same rules. |
| L4 | `preview.build`, `review.record`, `state.*` · implementer and reviewer | Seal I, validate the delta, build the candidate and collect its own reviews. Compare D and I. The design lock stays in place. |
| L5 | `verification.plan`, `patch.prepare`, `patch.verify` · trusted planner and permitted callers | Finalize named requirements against the actual delta. Prepare B → I without starting an agent. Run checks on a clean replay. Publish readiness through R1. |
| L6 | `implementation.repair` · implementer | Reference the failed candidate, findings and retry ID. Reserve a new editor from that candidate, retaining B as the diff base. Repeat L4–L5. |
| L7 | `implementation.cancel` · authorized task participant | Retire the active generation, stop owned processes and keep the last sealed result inspectable. Disallow late publication. |

**R3.3 — Keep design and candidate state independent.** Extract editor allocation and recovery from [store.rs](../../src/store.rs). The first editor uses B for both parent and base. A repair uses the previous I as parent. Exclude implementation revisions from round numbering, implicit parent selection, design locks, refresh replay and [canvas grouping](../../web/board.ts). Reject implementation events in `round.reserve`. Never alter a sealed candidate.

Introduce one review-target resolver for design, combined proposal and implementation. Route single and batch capture, commit-time case validation, review, policy inspection and delivery evidence through it in [jobs.rs](../../src/jobs.rs), [workflow.rs](../../src/model/workflow.rs) and [server.rs](../../src/server.rs). Copy case definitions only. Rebuild and inspect required views on I, even when its code matches D. A material visual or behavioral deviation goes back to the design decision holder with both renders. Preserve D until a replacement is approved.

**R3.4 — Switch delivery to I.** Keep `revisionId` on patch requests as the expected design lock for compatibility. Add `candidateId` for the implementation revision. Candidate build and review operations use I as their `revisionId`. Reject mismatched IDs. Once enabled, a raw B → D comparison is inspectable only. A missing candidate cannot fall back to shipping D. Check K1–K4 in preparation, verification, application and patch-backed `delivery.record`.

**R3.5 — Handle existing workflows before enabling new delivery.**

| Path | Required behavior | Regression suites |
| --- | --- | --- |
| X1 · [Refresh](../../src/refresh.rs) and refinement | Baseline drift, a new lock, changed constraints or required case definitions invalidate pending results. Keep history and recovery. No automatic paid restart. | `refresh`, `refinement`, `state-batch` |
| X2 · [Reconciliation](../../src/reconcile.rs) | Atomically accept the combined design and assign a stable reconciliation ID to both tasks. Supersede contributor delivery immediately. Run one owner implementation outside the transaction under both tasks’ restrictions. Attach the patch ID to both only if ownership and inputs still match. Read old patch-based supersession records. | `reconcile`, `recovery-cli`, `recovery-ui` |
| X3 · [Adaptation](../../src/project.rs) | Keep standalone design export. Implement in the target checkout task. Activate the target only after destination checks pass for the exact I and both design locks still match. | `studio`, `delivery` |
| X4 · [Portable sessions](../../src/portable.rs) | Initially omit implementation revisions, events and dependent references together from portable sessions. Retain D and re-request implementation on the destination. Never transfer execution grants or commands. Archive imports remain inspection-only. | `portable-outputs`, `explorers-portable` |

## R4 · Make the implementation fit the repository

**R4.1 — Discover once, refine on demand.** Extend [static discovery](../../adapters/explorers/discover.ts) to identify workspace membership, public exports, framework and explorer versions, scripts, existing checks and relevant instruction files without executing project code. Cache the facts per baseline and input digest. Do cheap discovery before exploration. Defer tracing callers, reading neighboring implementations and planning expensive checks until a direction is selected. Invalidate affected facts after refresh.

**R4.2 — Produce the implementation brief.** Include the original request, latest constraints, D source and observations, case inputs and interactions, S1–S3, relevant project instructions, comparable local implementations, owners and known consumer contracts. Distinguish facts with file references from assumptions. Ask the implementer to identify the smallest viable change and map each changed behavior to an existing or proposed test before editing. Include the confirmed decisions and omit rejected design alternatives unless they explain a constraint.

**R4.3 — Derive required checks.** Start with protected project requirements and the brief. Prefer the repository’s affected-test planner. Reconcile the proposed checks with the actual B → I change, considering dependencies in both trees as [the CI verifier](../../src/ci.rs) does. Widen requirements when the implementation introduces additional impact. Candidate edits cannot relax their own checks. Keep policy, runner definitions and evidence expectations pinned outside the editable candidate.

| Gate | What passes | What stays outstanding |
| --- | --- | --- |
| G1 · Scope | All changed paths and modes satisfy S2. | Unapproved paths, hidden fixture edits or unresolved ownership. |
| G2 · Architecture | Allowed dependency edges, public APIs and repository boundary checks hold. | A reversed import or an unexplained move of application state into the kit. |
| G3 · Code quality | Applicable native build, type, lint and formatting checks succeed. | Missing tooling, unrun required commands or source mutations during checks. |
| G4 · Behavior | Each affected invariant maps to an executed assertion. Add regression coverage when existing tests miss changed behavior. | Empty suites, skipped required cases or a test file with no relevant assertion. |
| G5 · Visual fidelity | Inspect I under D’s required state, theme, viewport and interaction conditions. Record observations and explain differences. | Stale evidence, missing states or material deviations awaiting a decision. |
| G6 · Integration | Exercise affected real callers when shipping production changes. For a library without a consumer use a labeled simulation where permitted. | A fixture presented as proof of production wiring. Story-only work makes no app-change claim. |
| G7 · Engineering review | Resolve findings about conventions, reuse, ownership and maintainability against I. | A required review is absent or has unresolved blocking findings. |

**R4.4 — Run on a clean replay.** Install dependencies using project conventions in an isolated copy with the configured native or container runner. Provide a disposable Git baseline or an explicit changed-file list where the project planner requires Git. Preserve the checkout index. Keep preview harnesses out of the replay. Store test IDs, counts, skips and assertion evidence when a runner supplies them. A zero exit code alone proves only that the command succeeded. Require an explicit review of relevance when machine-readable coverage is unavailable.

For a project with no test runner, use an authorized, external interaction check against the built result when it can cover the requirement. Keep its harness out of the delivered files. Report the missing runner and any unproved behavior. A project requirement for a native regression test remains binding. Record why a gate is inapplicable before running checks and prevent a failed check from being relabeled as inapplicable by the candidate.

## R5 · Run asynchronously and expose progress

**R5.1 — Move slow work outside locks.** Today [delivery](../../src/delivery.rs) holds the checkout lock through command execution. Reserve an execution generation under a short checkout lock and task transaction. Invalidate prior readiness, persist the input identities and release both locks. Run builds and tests in isolated copies. Reacquire locks in the same order, validate ownership, current generation, policy and K1–K4, then publish. Discard a late result if any identity changed. Include active work in service drain and worker idle reporting.

Add a background option to `patch.verify` that returns a run ID immediately. Repeated requests with the same ID resume observation of that run. Use `implementation.inspect` for progress and `implementation.cancel` to revoke publication. Keep the synchronous CLI response available over the same runner. Persist a summary on the task so Studio’s change cursor advances without reading private logs.

| State | Transition and recovery |
| --- | --- |
| J1 · Queued | An explicit request or prior authorization creates exactly one event. Leave it pending if the host is offline. Opening Review, locking or refreshing alone starts no paid implementation work. |
| J2 · Implementing | Acquire the current editor under the active host claim where required. Recover the same reservation on retry. Reject obsolete claims and editor IDs. |
| J3 · Candidate ready | The agent has sealed a candidate and recorded the implementation rationale. Visual review and project checks may still be outstanding. Keep the implementation event open. |
| J4 · Verifying | Persist progress by check ID. A failure can start a bounded repair under the original scope. A restart marks in-flight work interrupted and permits explicit resume. |
| J5 · Blocked | Report the unmet requirement, affected files or cases, evidence and next authorized action. Pause for a decision, missing execution capability or exhausted budget. Avoid repeated agent wake-ups. |
| J6 · Verified | All applicable gates pass on the same candidate. Close the event. Expose the patch for review. Apply and destination verification retain separate states. |
| J7 · Cancelled or stale | Retire the event and generation. Preserve evidence and any recovery journal. A new request must pin current inputs. |

**R5.2 — Connect the existing hosts.** Enable dispatch of R3’s implementation event while retaining its separate completion rule in [workflow.rs](../../src/model/workflow.rs). Use the existing [inbox](../../adapters/hosts/inbox.ts) for bound Pi and T3 sessions and the [origin path](../../src/origin.rs) for CLI-originated T3 work. Wake the host after the request commits. Follow the same request ID through claim renewal, handoff and lost acknowledgments. Check authorization and [spend limits](../../src/policy.rs) before dispatch and retry. Track implementation time, attempts and spend separately from exploration rounds while respecting the overall task ceiling. Never imply that cancellation stops an external host turn the service cannot control.

**R5.3 — Update agent guidance and clients.** Remove the blanket instruction to edit app, stories and tests during convergence. Keep design verification focused on D. Add the L1–L7 workflow to the [delivery skill](../../skills/agentic-design-deliver/SKILL.md) and route to it from the root and refinement skills. Keep existing installations usable. Exercise the shipped examples in [skills tests](../../tests/skills.test.ts).

Add request, status and patch types to [the SDK](../../sdk/client.ts). Register strict local schemas in [network-agent.ts](../../scripts/network-agent.ts) and summaries in [mcp.ts](../../scripts/mcp.ts). Keep editor access on the checkout machine. Expose only authorized reviewer operations over [the gateway](../../scripts/network-gateway.ts) and [worker relay](../../scripts/network-origin.ts). Remote agents receive no new editor or shell access. Redact commands, private paths, grants and logs from public views. Older workers lacking candidate verification support must present an upgrade requirement before new delivery.

**R5.4 — Add Implement between States and Review.** In [Workspace](../../web/Workspace.vue), show the intended scope, owners, expected checks, budget and explicit start control. Expose progress, cancel, resume, repair and blocked decisions. Show D and I side by side for matching cases. In [Patch Review](../../web/PatchReview.vue), replace automatic preparation on mount with inspection of durable task state. Key responses by request, candidate and patch. Ignore stale responses across tabs. Show B → I, Full feature, check evidence and the existing destination confirmation. Keep worker-local approval as the default.

**Exit tests.** Exercise duplicate requests, host disconnect, cancellation during a long check, a changed lock during review, source drift during verification, restart after a write and concurrent tabs. Verify that progress changes the task cursor and that an old completion cannot reinstate readiness. Cover both host paths, no-host CLI, local and shared Studio, and offloaded previews with verification on the checkout worker.

## R6 · Evaluate actual implementations

**R6.1 — Review the diff independently.** Require the implementer to explain how the diff follows local conventions and covers behavior. For shared APIs, dependency changes or cross-package ownership changes, request an independent engineering review within the authorized budget. Give the reviewer B → I, the brief, representative code, affected callers and test evidence. Require file-level findings, impact and a reproducible check where applicable. A human can provide this review. A required review stays pending if no reviewer is available. Route confirmed failures through L6 and recheck the new revision.

**R6.2 — Add a deterministic fixture suite.** Extend [the starter matrix](../../tests/explorers.test.ts) across React and Vue with Storybook and Histoire. Preserve native story or variant IDs. Exercise React context and `onSelect`, Vue’s named label slot and `select` event, parent state, keyboard behavior and disabled options. Use independent browser assertions against the caller. In a disposable copy remove the callback and require the regression test to fail. Check that temporary explorer files never enter the patch.

**R6.3 — Add an opt-in real-agent evaluation.** Retain [the scripted Brain Kit pilot](../../scripts/brain-kit-v1.ts) as a control. Use its pinned checkout and fictional data. Give a connected agent the approved design, brief and repository. Use a prototype without the scripted winner’s implementation and coverage patches in D. Keep the independent acceptance checks outside the agent’s checkout and run them against the delivered replay. Compare outcomes, never textual similarity to a reference patch.

| Evaluation | Brief and expected ownership | Independent acceptance check |
| --- | --- | --- |
| E1 · Story only | Add an unavailable phone example in the named picker story. | Only that file changes. Use the existing factory, explicit phone input and a play assertion. Verify focus and non-activation in Dark and Paper. |
| E2 · Kit only | Improve the picker’s presentation while retaining its current API and application behavior. | Presentation stays in the kit. No app state, transport or story tooling enters shipped code. Exercise the real composer unchanged. |
| E3 · Integrated feature | Show the pending one-message override in the composer using the existing application-owned state. | Rejection retains the override. Acceptance clears the matching override. Open the picker through the actual caller at phone and desktop widths. |
| E4 · Shared change | Exercise a shared component with two different consumers in the workspace fixture. | Identify both consumers before expansion. Verify both after the change. A deliberate regression in the less obvious consumer must fail. |

Use [Brain Kit’s native checks](../../scripts/brain-kit-verify.ts), both `storybook` and `storybook-light` Vitest projects and the applicable [BK1–BK4 behaviors](../product-spec.md#brain-kit-behavior-that-must-survive). Separate reusable caller assertions from the scripted winner’s grid, copy and story names. A 390 px story alone does not demonstrate the [composer breakpoint](11-brain-kit.md#why-matching-the-viewport-is-insufficient).

**R6.4 — Record the tradeoff.** For each run retain baseline, brief, scope, host and model, check plan, resulting diff, evidence, first-pass outcome, repairs, unresolved findings, elapsed time and reported cost where available. Measure time to first reviewed alternative separately from time between implementation request and verified patch. Compare the same briefs and checkout under the existing and proposed flows. Report failed and blocked attempts alongside successes.

## Validation and release

| Stage | Enablement and exit criteria |
| --- | --- |
| V1 · Correctness | Ship R1 together with a working trusted CLI path and clear Studio instructions for outstanding checks. T1–T5 pass. Confirm legacy inspection, recovery and undo. Never roll back to replay-only approval. |
| V2 · Local pilot | Enable R2–R4 for explicit implementation requests. Complete E1 and E2 with existing uncommitted changes. Verify exact replay, clean scope and unchanged checkout and index. No candidate can fall back to the old Apply path. |
| V3 · Connected pilot | Enable R5 for compatible hosts and workers. Complete E3 and E4, the starter matrix and interruption tests. Verify both T3 and Pi, including a closed Studio tab. |
| V4 · Default | Require the implementation path for new checkout delivery after R6. All four evaluations must pass their independent checks. No unresolved scope violations, missing required evidence, stale approvals or unauthorized writes. Keep design-only use available. |

If a pilot fails, disable new implementation dispatch, retain inspection and recovery, and leave affected deliveries blocked with a reason. Do not retry paid work automatically on upgrade.

Pull requests run the [checks workflow](../../.github/workflows/checks.yml), including real explorers, Bun and Docker. To run the same checks yourself, start from the checkout root with the documented toolchain and Chromium installed. Real explorers, Bun and Docker need the separate commands below. Keep live paid-agent evaluation outside the default test suite.

```sh
npm ci
cargo build --locked
cargo test --locked
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
npm run typecheck
npm test

DESIGN_EXPLORER_TESTS=1 npm test -- tests/explorers*.test.ts tests/preview-warm.test.ts tests/scoped-design.test.ts
DESIGN_CONTAINER_TESTS=1 npm test -- tests/container.test.ts tests/delivery-container.test.ts tests/network-build.test.ts
```

## Pilot results · 2026-12-17

The four exercises passed the [independent evaluator](../../scripts/brain-kit-evaluate.ts). E1–E3 used Brain Kit at `211bacc269cc864a5d32c57a52d5d903e2f08c66`. E4 used the React starter with two callers. The agents worked through the local CLI using GPT-6.3-astra. A separate agent reviewed E3 and E4 through the paired reviewer path. No checkout patch was applied. No provider cost was available.

For the control, the original 0.7.2 service from `e8b7a1c` received copies of the same captured baselines, design locks and reviews. It prepared and replayed each prototype with no project commands. All four controls enabled Apply with project checks marked missing. The control measures the original delivery step only. It makes no claim that every prototype was defective.

| Exercise | First reviewed design | Original prepare + replay | Implementation request to verified | Independent check | Outcome |
| --- | ---: | ---: | ---: | ---: | --- |
| E1 · Named story | 83 s | 61 s | 414 s | 73 s | One story file. Focus and non-activation passed in Dark and Paper. |
| E2 · Kit | 173 s | 50 s | 271 s | 81 s | Picker presentation and native story only. The unchanged composer passed at both widths in both themes. |
| E3 · Integrated | 139 s | 39 s | 635 s | 98 s | React caller and regression tests only. Refusal retained the override, matching acceptance cleared it and a newer choice survived. |
| E4 · Shared | 57 s | 0.13 s | 146 s | 0.59 s | Picker stylesheet only. Both callers passed. Removing the second caller's update failed the independent test. |

These are single observations on a shared test machine. First review starts at task binding. Implementation time includes repository discovery, editing, reviews, retries and waiting for the reviewer. Independent evaluation is additional. E2 took 134 seconds on a repeat independent run.

**E1** initially rejected a leading documentation comment as shared setup. The corrected scope parser has a regression test. The first verification lacked the repository's pinned font cache and skipped 14 tests. Restoring the checked cache allowed all 14 to run. The evaluator also needed to wait for the requested theme before reading computed styles.

**E2** passed on the first implementation. **E3** needed one repair after an assertion overlooked the higher-priority streaming notice. The replacement assertion verifies both the queue notice and the retained accessible effort label. **E4** needed a narrower layout during exploration before design approval. Its first implementation passed. Host reconnect and dispatch used scripted Pi and T3 fixtures. The [live delivery](#live-delivery--2026-12-28) came later.

## Live delivery · 2026-12-28

Paid turns through `design connect t3` with a separate data folder, the packaged build, the static starter and a Claude Sonnet 5.6 thread in T3 Code. A script acted as the reviewer through the paired SDK. No patch was applied, and the checkout and index stayed unchanged.

| Ref | Step | Time until the agent had it | Outcome |
| --- | --- | ---: | --- |
| LD1 | Brief for two directions | 11 s | Both built, inspected and reviewed. The agent replaced one render that cut off the image. |
| LD2 | Feedback whose queued message a person removed in T3 | – | Offered again after 30 s. After the second removal the listener stopped offering it and said so. The feedback stayed saved. |
| LD3 | The same feedback after a reconnect | 2 s | Delivered once and answered with a new revision. |
| LD4 | State check of the approved design | 4 s | 4 of 14 states failed, because the picker cut off its longest option. After one more revision all 18 states passed. |
| LD5 | Implementation | 2 s | All 18 renders matched. The agent stopped, because the project had no test, and asked for a wider scope. |
| LD6 | Implementation with a wider scope | 2 s | One failed check, one repair, then a passed check. Verified after the engineering review. |

The turns used 73 model calls, 0.27 million tokens written to the cache, 7.3 million read from the cache and 48,000 output tokens. That is at most 8 USD at 5 USD per million input tokens and 25 USD per million output tokens.

**Found and fixed:** T3 refuses every message to a thread whose permission mode is higher than the sign-in allows. The connection hid that reason. **Found and open:** a question of the agent about an implementation appears in T3 but not in Studio ([#82](https://github.com/schlessera/agentic-design/issues/82)).

Pi 1.12.0 loads the packaged extension and connects to a new design. Paid Pi turns are not exercised yet ([#65](https://github.com/schlessera/agentic-design/issues/65)).
