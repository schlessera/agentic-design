---
name: agentic-design-review
description: Inspect rendered UI and record visual evidence in Agentic Design for a requested critique, an active project check, or verification of a locked direction and its states.
---

# Review the actual render

Use `design` or, if permitted, `npx --yes @schlessera/agentic-design@0.10.0`. Prefer MCP tools (such as `design_evidence_read`, `design_state_capture_batch` and `design_state_review_batch`) over repeated single CLI calls to reuse the persistent keep-alive connection. Add the current host `claimId` to `policy.inspect`, `preview.capture`, `review.record`, `state.inventory`, `state.capture`, `state.captureBatch`, `state.review` and `state.reviewBatch` for bound tasks. Omit it in CLI mode.

Use the task for the requested checkout and story. If none exists, identify the affected UI with `design discover .` and, when project execution is authorized, run `design open . --trust` after the change. Read `task.get` and `policy.get` with `taskId`. Include changes to copy, data and configuration. Select a render from the current attempt and requested view. Replace every sample verdict with actual findings.

```sh
design call evidence.read '{"taskId":"TASK_ID","revisionId":"REVISION_ID","observationId":"IMAGE_ID"}'
```

Open the returned image path or MCP image. Check whether the primary action is findable, content fits, controls remain distinguishable and the changed state is understandable. Exercise keyboard interaction, focus and the real caller separately where relevant. Identify simulated screens, replayed captures, missing content and untested behavior explicitly.

## Choose the matching evidence

- **Routine inspection.** When requested or active, use a ready Current render for the affected screen. If the existing UI works, a policy inspection can finish without alternatives. Include `eventId` only for an outstanding Current inspection with no requested alternatives. For example

```sh
design call policy.inspect '{"taskId":"TASK_ID","revisionId":"REVISION_ID","observationId":"IMAGE_ID","choice":"Keep the picker layout","reason":"The active label fits beside the button","uncertainty":"Long translations untested","passed":true}'
```

- **Pending alternative or recheck.** Use `review.record` with `taskId`, `revisionId`, the component `observationId` and a concrete `note`. Use `reviewInput` returned directly by `preview.build` instead of redundant `task.get` or `policy.get` polling. Replays are ineligible. Include `screenObservationId`, `screenNote` and a separate `screenPassed` verdict. Reject a clipped, unrelated or unstyled screen. To add just Screen, use its `observationId` and `view:"screen"`. A rejected hidden draft can be corrected after recording `passed:false`. For a defective refresh, leave the lock pending and report the issue.
- **Locked direction.** Read the existing `cases`. Add missing cases grounded in the component's behavior, such as a narrow picker. Capture each required case against the current `lockedId`. Open the resulting image before reviewing it.

```sh
design call state.inventory '{"taskId":"TASK_ID","cases":[{"id":"compact","title":"Compact picker","width":360,"required":true}]}'
design call state.capture '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","caseId":"CASE_ID"}'
design call state.review '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","caseId":"CASE_ID","observationId":"CASE_IMAGE_ID","passed":true,"note":"The menu fits the narrow viewport"}'
```

For multiple cases, check `coverage.suggestions` for missing widths and themes, and `coverage.interactions` for manual checks. Prefer `state.captureBatch` and `state.reviewBatch` over repeated single `state.capture` / `state.review` calls so Chromium captures all cases in one reused session. Pass `taskId`, `revisionId`, the active claim if bound and up to 32 `caseIds`. Inspect unique images once. Use `evidence.read` for omitted evidence when needed. Submit `state.reviewBatch` with the same task and revision, the active claim if bound, and explicit `reviews` containing each `caseId`, fresh `observationId`, `note` and boolean `passed`. Unchanged pixels never approve a case automatically.

Record failures truthfully with `passed:false` where supported. Leave missing evidence outstanding. If you stop a `verify` or `recheck` event early, send the reason with `feedback.reply` and its `eventId`. The event stays open. After source changes use `task.changes` and inspect the refreshed render before recording a new result. Re-read `gaps` and the policy check before reporting readiness. Use `design logs --summary` to inspect capture and build latency percentiles and error rates.
