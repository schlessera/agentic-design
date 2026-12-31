---
name: agentic-design-refine
description: Apply specific reviewer feedback to an Agentic Design alternative or locked state. Preserve selected regions, handle conflicting constraints, and verify the replacement revision.
---

# Refine a choice

Use `design` or, if permitted, `npx --yes @schlessera/agentic-design@0.10.0`. Prefer MCP tools (such as `design_feedback_submit`, `design_preview_build` and `design_state_capture_batch`) over repeated single CLI calls to reuse the persistent keep-alive connection. In a bound task use the current notice's `claimId` on reservation, build, capture, review and decision calls that accept it. Omit it in CLI mode.

Read `task.get` with `taskId`. Check the actual request, `lockedId`, `partLocks`, `cases`, `decision`, `reserved` and remaining budget. Resolve each reference to its task, revision, observation, region and view. Inspect `evidence.read` and any `reference.read` materials. If constraints conflict, describe both outcomes and return the decision to the reviewer.

## Identify what should stay fixed

- “I like 1b's header” is a preference. “Keep 1b's header” is a constraint. For a new round include `references` on `feedback.submit`, for example `[{"revisionId":"REVISION_ID","region":"header","role":"constraint"}]`. Use `baseId` on `round.reserve` for the preferred starting point.
- Only lock when delegated and `decision` is `agent` with `reserved:false`. Use `direction.lock` with `taskId`, reviewed `revisionId` and optional `region`. Omitting `region` locks the whole direction. Otherwise leave the next choice to the reviewer. Do not unlock an unrelated choice.
- For a correction to a locked state, use its actual `caseId`. For an existing event, **skip submission** and reuse its `id`. For new feedback use one unique `requestId` and preserve it on retries. For example, “Shorten the label in the compact picker” becomes

```sh
design call feedback.submit '{"taskId":"TASK_ID","requestId":"REQUEST_ID","caseId":"CASE_ID","text":"Shorten the model label at this width"}'
design call round.reserve '{"taskId":"TASK_ID","eventId":"EVENT_ID","requireScreen":true}'
```

## Verify the replacement

Edit only the reserved `dir` within the requested scope. A state correction preserves the label and creates a single replacement revision. Build with `preview.build` using `taskId` and the slot's `id` as `revisionId`. Avoid redundant `task.get` or `policy.get` polling; inspect the returned images and `reviewInput` directly from `preview.build`. Record `review.record` with these IDs, component `observationId`, `note` and the inspected `screenObservationId` with its own `screenPassed` verdict. For a hidden defect, record `passed:false` and use the returned `correction.dir` and `correction.editorId` for the retry.

After review, read `task.get` once to obtain the new `lockedId`. Prefer `state.captureBatch` and `state.reviewBatch` over single `state.capture` / `state.review` calls when verifying multiple required cases against the new `lockedId`. Preserve checkout and index. Report remaining gaps, including missing views. A request to verify or recheck calls for inspection directly, without creating a variation. Use `design logs --summary` to inspect operation latency percentiles and error rates.

For a requested implementation or repair, follow `agentic-design-deliver`. Keep implementation edits in a separate candidate. A changed design invalidates any implementation based on the earlier lock.
