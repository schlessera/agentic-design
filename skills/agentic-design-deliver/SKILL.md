---
name: agentic-design-deliver
description: Prepare, inspect or verify a patch from a locked Agentic Design revision. Use for handoff, approved delivery, or checking a destination after an interrupted application.
---

# Deliver the reviewed revision

Use `design` or, if permitted, `npx --yes @schlessera/agentic-design@0.2.0`. MCP exposes operations such as `patch.prepare` as `design_patch_prepare`. Custom verification commands require the trusted CLI. Design delegation alone grants no permission to write, stage, commit, push or publish.

## Establish scope

Read `task.get` and `policy.get` with `taskId`. Confirm checkout, branch, current `lockedId`, component and screen evidence, required states and outstanding checks. For bound reviews use the active host claim. Keep competing locks intact until resolved. Respect the designated delivering task. For standalone work, export the locked source or use **Adapt to a checkout** when requested.

For a new patch, substitute the latest locked revision. Review the returned `designDiff` against the requested change and `featureDiff` against the complete feature. Check `disputed` files and `attributionDiff` for pre-existing edits. Clarify uncertain ownership. Preserve unrelated work and staging.

```sh
design call patch.prepare '{"taskId":"TASK_ID","revisionId":"LOCKED_ID"}'
design call patch.inspect '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","patchId":"PATCH_ID"}'
```

## Verify in the right place

Use authorized project commands as argument arrays. Replace this example with the actual tests covering the changed behavior and the real caller.

```sh
design call patch.verify '{"taskId":"TASK_ID","revisionId":"LOCKED_ID","patchId":"PATCH_ID","commands":[["node","--test","picker.test.mjs"]]}'
```

Check `status`, `checks`, `gaps` and `verificationScope`. Missing checks remain unverified. For review-only work, stop at the patch. Return its ID, path, changes, verification results and open risks. A successful replay leaves the checkout untouched.

## Respect the delivery boundary

For a requested service application, the reviewer can inspect and confirm `design apply TASK_ID PATCH_ID` when `canApply` is true. Never supply the reviewer's confirmation yourself. If authorized to apply with your own tools, limit edits to the agreed patch.

After any application, timeout or restart, inspect the existing patch **before retrying**. If the destination changed or is mixed, inspect drift and recovery evidence with the reviewer. If already present, skip application. Rerun the relevant verification commands and check `destinationVerified` before claiming the destination passed. Report any difference between what landed and what was checked.
