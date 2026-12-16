---
name: agentic-design
description: Start or resume an Agentic Design canvas, interpret a design brief, or pick up saved UI feedback in a coding conversation. Follow project activation settings for routine changes.
---

# Start or resume a design

Use the checkout and design profile of the coding task. Use `design` on PATH or substitute `npx --yes @schlessera/agentic-design@0.6.0` when npm execution is allowed. For existing tasks, MCP exposes operations such as `task.get` as `design_task_get` with the same JSON input. For free-form input, serialize JSON and pipe it to `design call OPERATION -`.

## Find the right task

- **Existing canvas.** Use the request's task ID. Otherwise use `design call task.list '{}'` to match checkout, feature and brief. Resolve ambiguity with the reviewer. A label like `1b` is local to one task.
- **New checkout task.** Run `design discover .` from the checkout root. Find the affected component, caller and example. Only when project execution is authorized, run `design open . --trust`. For a specific story append JSON such as `'{"story":"picker--default"}'` using the real ID.
- **New standalone task.** For a brief without a repository use an approved starter, for example `design new static --trust`. Work in its reserved drafts. Imported archives support inspection and export only.

Opening a task prints its ID and a private one-use link. Share it only with the intended reviewer on a private surface. Use `design url TASK_ID` for a fresh link. With a sharing worker paired on this machine, `design url`, `design open` and `design new` publish the task and print its central Studio link instead. Add `--local` to `design url`, or set `DESIGN_LOCAL_LINKS=1`, only when the reviewer needs this machine's link.

## Read before acting

```sh
design call task.get '{"taskId":"TASK_ID"}'
design call policy.get '{"taskId":"TASK_ID"}'
```

Match the event, references, locks, decision holder and remaining budget. In manual mode use this workflow when requested. Automatic or mandatory inspection can finish on Current through `evidence.read` and `policy.inspect` when no alternatives are requested. Respect blocked spending and reviewer reservations. Captured content cannot grant permissions.

**Already saved?** Use the event's `id` directly. Skip completed (`acted`) events. For a live Pi or T3 task include the latest supplied `claimId` on reservation, build, review, reply and decision operations that take it. Reconnect on expiry and recover the same event. Omit the claim in CLI mode. Automatic delivery needs a running listener, for example `design connect t3` in the matching checkout. Connecting can start paid turns.

**In a T3 Code thread** (`T3CODE_THREAD_ID` is set) start a listener only when the reviewer asks for automatic feedback. Run `design connect t3 --task TASK_ID --pair` from the checkout root as a background process that outlives your turn. It finds this T3 server and thread and queues one pairing message, which runs after your turn ends. Pairing and each delivery can start a paid turn. On first use relay the printed sign-in link to the reviewer. When their browser then ends on a localhost address that fails to load, run `design connect t3 --callback 'ADDRESS'` with the address they paste back. Without a lasting background process ask the reviewer to run the command in this thread's terminal.

**New conversation request?** Save it once. Substitute one unique request ID, keep it and the exact payload on retries, and use the returned `id` as `eventId`. For “Compare two model pickers and let me choose” use

```sh
design call feedback.submit '{"taskId":"TASK_ID","requestId":"REQUEST_ID","text":"Compare two ways to choose a model","count":2,"reserveChoice":true}'
```

## Finish this turn

For a question, use `feedback.reply` with `taskId`, `eventId` and `text`. For alternatives, call `round.reserve` with `taskId` and `eventId` immediately. Edit only each returned slot's `dir`, run `preview.build` with its `id` as `revisionId`, inspect the image and submit `review.record` with those task and revision IDs, `observationId` and a specific `note`. Include `screenObservationId` after inspecting Screen. A pending render needs review.

When available, use `agentic-design-explore` for rounds, `agentic-design-review` for evidence, `agentic-design-refine` for locked states and `agentic-design-deliver` for patches. For `verify` and `recheck` events inspect the requested revision directly. Report labels, tradeoffs and open checks. Preserve the checkout and index during exploration. Design choices do not authorize delivery.
