---
name: agentic-design-deliver
description: Implement an approved design in a separate candidate, verify a scoped patch, or inspect a destination after an interrupted application.
---

# Implement and verify the approved design

Use `design` or, if permitted, `npx --yes @schlessera/agentic-design@0.10.0`. Prefer local MCP tools (such as `design_implementation_reserve`, `design_preview_build`, `design_state_capture_batch` and `design_state_review_batch`) over repeated single CLI calls to reuse the persistent keep-alive connection. Register verification commands only in the trusted CLI. Design delegation, implementation, application and publication have separate permissions.

## Start or resume

Read `task.get` and `policy.get`. Match the checkout, delivering task, current `lockedId`, constraints and reviewed cases. Resolve competing locks first. For standalone work export the locked source or use **Adapt to a checkout** when requested.

For a **saved implementation event**, go directly to inspection with its `requestId`. For a **new explicitly requested implementation**, use a unique request ID. Reuse it and the same payload on retry. Replace the sample scope with the approved repository-relative files or directories. A story-only request uses `kind:"story"` and the owning story file. Include `story` for a named export or variant. A preview package says what to build. The write scope says what can change.

```sh
design call implementation.request '{"taskId":"TASK_ID","requestId":"REQUEST_ID","revisionId":"LOCKED_ID","scope":{"kind":"feature","paths":["index.html"]}}'
design call implementation.inspect '{"taskId":"TASK_ID","requestId":"REQUEST_ID"}'
```

Check the saved request still matches the design and base. Stop on cancellation or stale inputs. For a bound host, include the current `claimId` on request, resume, cancellation, editor reservations, repairs, builds, `preview.capture`, `state.capture`, `state.captureBatch`, reviews, `verification.plan`, `patch.verify` and `patch.cancel`. Skip completed steps. For a new or interrupted editor, repeat the same reservation to recover it.

```sh
design call implementation.reserve '{"taskId":"TASK_ID","requestId":"REQUEST_ID"}'
```

## Implement the approved behavior

Read the brief, locked source and observations as references. The first editor starts from the captured working files. Reuse sound work selectively. Inspect project instructions, installed framework and explorer versions, neighboring examples, package exports and real callers. Identify ownership and map each changed behavior to an assertion before editing. Explain the smallest change with file references. If the scope cannot support it, report the limitation and the smallest proposed scope change. Keep the checkout, index, approved design and sibling drafts unchanged.

Edit only the returned `dir` within scope. Preserve native components, styling, events, slots, keyboard behavior and accessibility. Keep application state and transport with their owner. Use native story factories, variants and interaction tests. A story-only example can exercise an existing input without claiming a production change. For production edits, test the real caller and affected shared uses. Add regression coverage when existing assertions miss the change.

Use the candidate's `id` for preview and case operations. Supply the actual rationale. Avoid redundant `task.get` or `policy.get` polling; inspect both views and `reviewInput` returned directly by `preview.build`, use `review.record` with an independent screen verdict, then prefer `state.captureBatch` and `state.reviewBatch` over single-case `state.capture` / `state.review` calls for every required candidate case as in `agentic-design-review`. Compare the candidate and approved observations under matching inputs. Return material differences to the decision holder. Keep missing or failed evidence outstanding.

```sh
design call preview.build '{"taskId":"TASK_ID","revisionId":"CANDIDATE_ID","editorId":"EDITOR_ID","rationale":"Use the existing button in index.html and check its visible label in picker.test.mjs."}'
```

## Verify the exact implementation

Use the approved design as `revisionId` and the separate implementation as `candidateId` for the plan and patch. Replace the sample with the project's applicable native build, type, lint, test and integration checks. Use authorized argument arrays and name the expected tests. Keep runner definitions and logs on the checkout machine.

```sh
design call verification.plan '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","candidateId":"CANDIDATE_ID","checks":[{"id":"picker-label","purpose":"Check the approved button label","cwd":".","argv":["node","--test","picker.test.mjs"],"expectedTest":"picker.test.mjs"}]}'
design call patch.prepare '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","candidateId":"CANDIDATE_ID","planId":"PLAN_ID"}'
design call patch.inspect '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","candidateId":"CANDIDATE_ID","patchId":"PATCH_ID"}'
design call patch.verify '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","candidateId":"CANDIDATE_ID","patchId":"PATCH_ID","checkIds":["picker-label"]}'
```

Review `designDiff` against the requested change and `featureDiff` against the complete feature. Check `disputed` files and `attributionDiff` for earlier edits. Clarify uncertain ownership. Check `status`, `checks`, `gaps` and `verificationScope`. Replay alone cannot verify behavior. For slow checks, pass `background:true` and a stable `runId`, then read `implementation.inspect` for progress. Leave any required independent review to the reviewer. Use `design logs --summary` to inspect build and verification latency percentiles and error rates.

## Repair or stop

If you have a question or stop before the patch is verified, use `feedback.reply` with `taskId`, the request's current `eventId` from `implementation.inspect`, `text` and the active `claimId` if bound. Name the smallest change or decision that you need. Studio shows the report, the request stays open and its time limit stops until you continue. A later report replaces it. The reviewer's answer arrives as a new event of the same request, with `repairNote`.

For a failed sealed candidate, inspect the findings, any `repairNote` and remaining attempts. Within the approved budget, use one retry ID per repair. Reuse that ID on retry. Work in the returned editor, repeat the reviews and register a fresh plan for the new candidate. A wider scope needs an approved replacement request with `scopeReason`. Only cancel on request. Cancellation cannot stop a turn outside the service.

```sh
design call implementation.repair '{"taskId":"TASK_ID","requestId":"REQUEST_ID","candidateId":"CANDIDATE_ID","retryId":"RETRY_ID","note":"The label regression test failed."}'
design call implementation.cancel '{"taskId":"TASK_ID","requestId":"REQUEST_ID"}'
```

For review-only work, stop at the patch. Report its ID, path, changes, verification results and open risks. For an authorized application, the reviewer can inspect and confirm `design apply TASK_ID PATCH_ID` when `canApply` is true. Never supply the reviewer's confirmation yourself.

After any application, timeout or restart inspect the existing patch **before retrying**. If the destination changed or is mixed, inspect drift and recovery evidence with the reviewer. If already present, skip application. Rerun the named checks and check `destinationVerified` before claiming the destination passed. Report any difference between what landed and what was checked.
