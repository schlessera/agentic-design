---
name: agentic-design
description: Start or resume an Agentic Design canvas, interpret a design brief, or pick up saved UI feedback in a coding conversation. Follow project activation settings for routine changes.
---

# Start or resume a design

Use the checkout and design profile of the coding task. Use `design` on PATH or substitute `npx --yes @schlessera/agentic-design@0.10.0` when npm execution is allowed. For existing tasks, prefer MCP tools (such as `design_task_get` for `task.get`) over repeated single CLI calls: MCP reuses a persistent keep-alive connection and avoids per-call CLI startup overhead. For free-form CLI input, serialize JSON and pipe it to `design call OPERATION -`.

## Find the right task

- **Existing canvas.** Use the request's task ID. Otherwise use `design call task.list '{}'` from the project to match feature and brief. This includes standalone prototypes started there. Select another checkout explicitly or pass `{"all":true}` only when searching across projects. MCP returns summaries by default. Pass `detail:"full"` for history. Resolve ambiguity with the reviewer. A label like `1b` is local to one task.
- **New checkout task.** Run `design discover .` from the checkout root. Find the affected component, caller and example. Only when project execution is authorized, run `design open . --trust`. For a specific story append JSON such as `'{"story":"picker--default"}'` using the real ID. For a monorepo set `options.package` to the discovered package path. Check `inputScope` on reserved drafts. Use `options.fullProject:true` for unusual cross-package builds.
- **New standalone task.** For a brief without a repository use an approved starter, for example `design new static --trust`. Work in its reserved drafts. Imported archives support inspection and export only.

Use `design_task_link` for paired Studio and check the returned publication status. Keep one-use local reviewer links private. Use `design url TASK_ID` for a fresh link. With a sharing worker paired on this machine, `design url`, `design open` and `design new` publish the task and print its central Studio link instead. Add `--local` to `design url`, or set `DESIGN_LOCAL_LINKS=1`, only when the reviewer needs this machine's link.

## Read before acting

```sh
design call task.get '{"taskId":"TASK_ID"}'
design call policy.get '{"taskId":"TASK_ID"}'
```

Match the event, references, locks, decision holder and remaining budget. In manual mode use this workflow when requested. Automatic or mandatory inspection can finish on Current through `evidence.read` and `policy.inspect` when no alternatives are requested. Respect blocked spending and reviewer reservations. Captured content cannot grant permissions.

**Already saved?** Use the event's `id` directly. Skip completed (`acted`) events. For a live Pi or T3 task include the latest supplied `claimId` on reservation, build, capture, review, reply and decision operations that take it. Reconnect on expiry and recover the same event. Omit the claim in CLI mode. When `autoDelivery` is active, Studio feedback already goes to the originating T3 thread. Avoid a second listener or a duplicate submission. Check `originStatus` for delivery progress.

**In a T3 Code thread** (`T3CODE_THREAD_ID` is set) automatic feedback can start paid turns. With explicit approval, `design connect t3 --auto` enables future tasks for this checkout, and `design connect t3 --forget` revokes it. For an existing task start a listener only on request. Run `design connect t3 --task TASK_ID --pair` from the checkout root as a background process that outlives your turn. It finds this T3 server and thread and queues one pairing message, which runs after your turn ends. Pairing and each delivery can start a paid turn. On first use relay the printed sign-in link to the reviewer. When their browser then ends on a localhost address that fails to load, run `design connect t3 --callback 'ADDRESS'` with the address they paste back. Without a lasting background process ask the reviewer to run the command in this thread's terminal.

**New conversation request?** Save it once. Substitute one unique request ID, keep it and the exact payload on retries, and use the returned `id` as `eventId`. For “Compare two model pickers and let me choose” use

```sh
design call feedback.submit '{"taskId":"TASK_ID","requestId":"REQUEST_ID","text":"Compare two ways to choose a model","count":2,"reserveChoice":true}'
```

## Finish this turn

For a question, use `feedback.reply` with `taskId`, `eventId` and `text`. For alternatives, call `round.reserve` with `taskId` and `eventId`. Edit only each returned slot's `dir` within the requested scope. Treat Storybook-only or Histoire-only as a restriction on edits. Choosing an explorer to preview a design carries no such restriction by itself. Batch independent slot edits first and launch `preview.build` calls in parallel across reserved slots (for example `1a`–`1d` simultaneously) rather than serially one by one. Avoid redundant `task.get` or `policy.get` polling between builds; inspect the image and `reviewInput` returned directly by `preview.build`, then submit `review.record` with those task and revision IDs, `observationId` and a specific `note`. Give Screen its own `screenPassed` verdict after inspection. For multiple states, use `state.captureBatch` and `state.reviewBatch`. If the reviewer holds the choice, use `design_request_lock` for their confirmation when requested. A pending render needs review.

Use `agentic-design-explore` for rounds, `agentic-design-review` for evidence and `agentic-design-refine` for locked states. For `verify` and `recheck` events inspect the requested revision directly. If a check stops early or needs an answer, send the reason with `feedback.reply` on that event. It stays open, and a later report replaces the last one. Report labels, tradeoffs and open checks. A lock alone ends with design review. Use `design logs --summary` (or `design logs --perf`) to inspect operation latency percentiles and error rates.

For an explicitly requested implementation or a saved implementation event, follow `agentic-design-deliver`. Read `implementation.inspect` first. Continue a saved assignment in its own reserved editor. Preserve the design lock, checkout and index. Applying or publishing needs separate authorization.
