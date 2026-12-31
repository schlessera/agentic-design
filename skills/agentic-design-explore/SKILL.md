---
name: agentic-design-explore
description: Generate and compare distinct UI directions for an Agentic Design task, including follow-up rounds combining selected parts of earlier alternatives.
---

# Explore alternatives

Use `design` or, if permitted, `npx --yes @schlessera/agentic-design@0.10.0`. Prefer MCP tools (such as `design_round_reserve`, `design_preview_build` and `design_review_record`) over repeated single CLI calls to reuse the persistent keep-alive connection. Replace example IDs with actual values. Add the current host `claimId` to reserve, build and review calls for a bound task. Omit it for CLI tasks.

## Reserve once

Read `task.get` and `policy.get` with `taskId`. Check the brief, checkout, decision holder, limits, part locks and exact references. Use the saved event's `id`. For a new request use `feedback.submit` with `taskId`, unique `requestId`, `text` and any requested `count`. Preserve the same request on retry. Answer questions through `feedback.reply`. Verification events need review without a round.

For a change affecting the surrounding screen, request both views. Honor an explicit count. For open-ended exploration supply a useful `count` within the remaining budget. Set `baseId` if a specific earlier revision should be the starting point.

```sh
design call round.reserve '{"taskId":"TASK_ID","eventId":"EVENT_ID","requireScreen":true}'
```

## Make each direction test a real choice

For “Simplify model selection”, one direction could keep frequent choices inline while another uses a searchable list with a visible current selection. Compare the cost of switching against the space required. Preserve existing behavior, tokens and accessible controls. Inspect the real caller and its data first. Use `evidence.read` for referenced observations and `reference.read` for attached materials. Preserve constraints and explain departures from preferences.

Work through **all** `slots`. Edit only a writable slot's `dir` within the brief's boundaries. A Storybook-only brief can use the existing component API and inline play assertions. If production changes are necessary, report the limitation before widening scope. Keep the checkout, index and sibling drafts unchanged. Each slot's `id` is a separate revision. Batch independent edits across all reserved slots first, then launch `preview.build` calls in parallel across slots (for example `1a`–`1d` simultaneously) rather than serially one by one. Run

```sh
design call preview.build '{"taskId":"TASK_ID","revisionId":"REVISION_ID"}'
```

## Inspect before revealing

Avoid redundant `task.get` or `policy.get` polling between builds: use `imagePath`, `screenImagePath` and `reviewInput` returned directly by `preview.build` (or the returned MCP images). Check label fit, hierarchy, focus and reachability in the real context. Check interactions separately. Use the observed IDs and replace the example title, intent and findings. Omit the screen fields if there is no screen evidence and report the gap.

```sh
design call review.record '{"taskId":"TASK_ID","revisionId":"REVISION_ID","observationId":"IMAGE_ID","screenObservationId":"SCREEN_ID","screenPassed":true,"title":"Inline choices","intent":"Reduce switching effort","note":"The selected model is visible","screenNote":"The picker fits beside the composer"}'
design call comparison.read '{"taskId":"TASK_ID"}'
```

For a defective hidden alternative, submit `passed:false` with the observed defect. Edit the new `correction.dir` and pass `correction.editorId` to the next build. Repeat the same reservation to recover it if needed. On resume skip ready slots, inspect pending images and retry interrupted work in the current draft. A new event creates a different round.

Compare reviewed labels and recommend one with a reason. When the reviewer holds the choice, leave it open or use `design_request_lock` to request their confirmation of an exact revision. To share the interactive comparison privately use `design compare TASK_ID`.
