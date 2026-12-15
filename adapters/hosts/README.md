# Connecting a coding task

Use a trusted checkout. For development, build Agentic Design first. Set
`APP` to this repository's absolute path and put `$APP/target/debug` on
`PATH` for the coding agent and any listener. The listener also accepts
`DESIGN_BIN` with the full path to the executable. Use the same `DESIGN_HOME`
everywhere. The host, CLI and checkout run on the same machine. For an
installed package, put the directory containing `design` on `PATH` and run
`export APP="$(design runtime)"`. The source and standalone archives use
`.ts` entry points. For npm use `.js` as shown in the installed copy of
`$APP/adapters/hosts/README.md`.

Binding with `--trust` or `trusted: true` authorizes project execution.
Sending a brief or feedback can start an agent turn using the host's model
access. The bridge has no apply or publish operation.

## Guided connection

Run one of these commands **from the checkout root**. Use the same environment,
OS user and design profile as the coding agent. For a standalone task, use the
directory shown by **Connect agent**. If the project has a feedback preference
from `design init`, running `design connect` selects that host.

```sh
design connect t3
design connect pi
```

Select an existing design by its name and brief, or choose **Start a new
design here**. Creating a design asks permission to run project code and
prints a private, single-use canvas link. If the link expires, run
`design url TASK_ID`. A saved design can have pending requests. Connecting
may start paid turns immediately. The default lifetime is temporary. Add
`--persistent` to the first connection to remember the selection across
sessions. A listener still has to run to deliver feedback.

To skip task selection, pass `--task TASK_ID` or `--new --trust`. The latter
authorizes project execution. A saved binding reconnects to its original
session. If it is gone, use the [handoff flow](#continue-a-saved-design-with-another-agent).

For agents that pick up work when prompted, `design connect mcp` prints
instructions for giving existing tasks to an MCP client. Registering those
tools alone leaves saved feedback in the inbox until the agent checks it.

## Pi terminal

`design connect pi` starts the installed `pi` with the extension for this
launch. It attaches your selection or resumes the bound session after
checking its branch and task marker. Keep Pi running. An empty session
may be unavailable after closing until Pi has recorded a conversation.

### Manual Pi setup

Start Pi from the checkout root with the extension.

```sh
pi -e "$APP/adapters/hosts/pi.ts"
```

If the canvas already exists, use `/design-attach TASK_ID temporary` or
`/design-attach TASK_ID persistent` from its checkout. For a standalone
project the Connect agent dialog shows the source directory. The dialog
also offers to launch a temporary Pi process for that task. It uses Pi's
configured tools and model access after your confirmation. Stop it through
**Manage Pi** or shut down the service. Unfinished feedback stays saved.

To create a new design inside Pi, enter `/design-bind temporary --trust` or
`/design-bind persistent --trust`. The command records a unique task marker on
the active branch and prints the task ID. In another terminal run
`design browser TASK_ID`. Submit the brief on the canvas or from the coding
task with `design call feedback.submit '{"taskId":"TASK_ID","requestId":"brief-1","text":"Try a more compact picker"}'`.
Use a fresh request ID for each distinct request. Append `verified` after
`--trust` at bind time to require direct confirmation of delegated design
choices. The default `reported` policy accepts a reported instruction.
The same options apply to managed Pi. Both leave checkout permissions unchanged.

A temporary connection ends on session shutdown. Use `/design-connect` to
explicitly reconnect on that branch. A persistent connection reconnects
when the same branch opens with the extension loaded. The extension flag
applies to this launch only. A regular Pi setup can also load the extension
through Pi's extension configuration. `/design-disconnect` stops the
listener and pauses automatic delivery on this branch. Use `/design-connect`
or managed `resume` to reconnect explicitly. A watcher cannot undo the pause.

## Managed Pi process

From the checkout root, choose one of the following commands.

```sh
node "$APP/adapters/hosts/pi-rpc.ts" bind temporary --trust
node "$APP/adapters/hosts/pi-rpc.ts" bind persistent --trust
node "$APP/adapters/hosts/pi-rpc.ts" resume TASK_ID
node "$APP/adapters/hosts/pi-rpc.ts" watch TASK_ID
```

The supervisor runs Pi in RPC mode with the same extension. It prints the
task ID and the command for opening the canvas. Ctrl+C ends the managed
process. Use `resume` for an explicitly selected saved session. Use `watch`
to arm a listener for a **persistent** task. It waits for disconnected,
unfinished work before starting Pi. It verifies the full session ID,
checkout and saved marker on the active branch. A missing session or a
different branch leaves feedback pending. Pi 1.10.0 writes a session file
only after a conversation starts, so closing an empty session can leave
nothing to resume. Stop the watcher to disarm it.

The extension injects a user message with the referenced PNG when available.
Busy sessions get a follow-up. This never answers a Pi UI dialog. The RPC
supervisor reports outstanding interactive questions on stderr. Use the
terminal route for tasks requiring interactive dialogs.

## Codex in T3 Code

**A1** Open a writable Codex conversation for this checkout in T3 Code. Run
`design connect t3` and choose the design. Copy the environment's **MCP URL**
from **Settings → Sharing & access** into the terminal prompt. Use HTTPS
or a loopback URL. Leave credentials out of the URL.

**A2** The listener uses an installed `mcp-remote`. In an interactive terminal
without that executable, the listener can offer to run `mcp-remote@0.18.3`
via `npx` after your approval. The proxy handles sign-in and stores its own
credentials. Follow its instructions and grant access to read projects and
threads and queue new turns at the chosen thread's permission level.

**A3** Check the environment, select the project if prompted, then choose the
thread. Type `yes` to queue a short pairing message there. This can start a
paid turn. The listener checks the worktree and outstanding questions before
sending, then waits for the message to appear in that thread. Press Enter
instead to paste the displayed message yourself. Use `q` to cancel. Resolve
open questions or approvals in T3 before pairing.

**A4** Wait for the connection message. If T3 takes longer than 15 seconds,
check for a queued message before posting manually. You can cancel, wait
for it to arrive, then retry with the same design and thread. Keep the
terminal open for canvas feedback. Ctrl+C disconnects.

For a fixed endpoint, supply `--url URL` or set `T3_MCP_URL`. To use your own
authorized stdio proxy, supply its executable and arguments after `--` instead.
Scripted connections can specify `--environment ID`, `--project ID`,
`--thread ID` and `--marker VALUE`. The marker must already appear on its own
line in that thread as `[agentic-design:VALUE]`. On reconnect the saved thread
and marker are reused automatically. Use the same endpoint and environment.

### Manual T3 setup

Use T3's [outside-agent MCP interface](https://github.com/pingdotgg/t3code/blob/25673d88e3d1f98103ba8bc3e561832bb9e1203f/docs/user/outside-agents.md).
Select a writable Codex thread, its environment ID and project ID. The
thread must own this checkout. Connect with a stdio proxy authorized to
read the project and thread and queue a new turn. For example, an installed
`mcp-remote` can use the environment's OAuth MCP URL from T3. Sign-in and
transport configuration belong to the proxy.

Generate a unique marker with `node -p 'crypto.randomUUID()'`. Put
`[agentic-design:YOUR_MARKER]` on a line of its own near the start of a
message in that thread. The marker is a task identifier, never a secret.
From the checkout root, set `THREAD` to the thread ID and `MARKER` to that
same value without brackets or prefix. For an existing canvas, set
`TASK` to its ID and attach the listener directly.

```sh
node "$APP/adapters/hosts/t3.ts" attach "$TASK" "$ENVIRONMENT" "$PROJECT" "$THREAD" "$MARKER" temporary -- mcp-remote "$T3_MCP_URL"
```

To create a new task from the conversation, bind it first.

```sh
node -e 'console.log(JSON.stringify({
  checkout: process.cwd(), trusted: true, host: "t3",
  sessionId: process.argv[1], marker: process.argv[2], mode: "temporary"
}))' "$THREAD" "$MARKER" | design call task.bind -
```

Keep the returned one-use canvas URL private. Set `TASK` to the returned
`id`, then run the listener with the chosen IDs and MCP proxy.

```sh
node "$APP/adapters/hosts/t3.ts" "$TASK" "$ENVIRONMENT" "$PROJECT" -- mcp-remote "$T3_MCP_URL"
```

The listener uses `t3_project_read`, `t3_thread_read` and
`t3_thread_send` with an explicit queue and stable client request ID. It
holds work while T3 reports a pending question or approval. A proxy without
explicit queue and retry keys fails setup. The generic `t3 thread send`
command can answer an unrelated question, so the listener never falls back
to it. The target agent opens the verified image path with its image tool.

Use Ctrl+C to disconnect. End a temporary listener with the coding session.
For a persistent task, replace `temporary` with `persistent` at bind time
and run the listener under the user's existing process supervisor. The
adapter installs no background service and makes no T3 configuration
changes. It can start a new turn on the bound idle thread. It cannot create
a new thread or restore an archived one. The pinned host integration
expects the standard provider instance ID `codex`.

## Continue a saved design with another agent

If the original conversation is gone, leave its saved design open. Once its
listener disconnects or expires, the canvas offers **Choose another agent**
for unfinished requests. Connect a Pi session or Codex thread in the same
checkout using the steps above. It can offer to help from the CLI.

```sh
design offer CONNECTED_TASK_ID SAVED_TASK_ID
```

An offer only flags the session in the chooser. You can also select a
connected session directly. Check the host, full session ID and connection
lifetime, then choose **Confirm transfer** on the saved canvas. From a
terminal, run `design resume SAVED_TASK_ID`, enter the session number and
type `yes`. If the task or connection changes, review the choices again.

The saved task keeps its ID, brief, images, reviewed work and unfinished
rounds. The recipient's own task stays separate. The reviewer holds the next
choice until they delegate again. The stricter delegation policy applies
and allowed operations remain preview and review. If either connection is
temporary, select and confirm again after that session ends. Otherwise
restart the chosen listener with its own original binding.

## Receipts and limits

Each listener polls its bound task and any tasks explicitly assigned to that
session. Use the request's `taskId` for all work. A queued transport response leaves
the request saved. The bridge acknowledges after seeing the event in the
bound conversation. An agent reserving its round can also acknowledge it.
Only a reviewed result establishes that the request was acted on. If a
queue is cleared before a message reaches history, the request stays saved.
Check the host before reconnecting.

Each listener renews a 30-second lease. Use the event's `claimId` for
`round.reserve`, `preview.build`, `job.cancel` and `review.record` on a bound
task. A new connection can resume unfinished feedback. The previous claim
can no longer publish a result. Repeat the reservation to recover a draft
or the image and observation of an already built revision. Use the directory
returned by the current reservation. On a change of agent the service copies
the draft into a new directory so a late save cannot overwrite the new work.
If an unreviewed image is lost, the reservation returns the original build
inputs for another attempt. A `ready` reservation means the request is complete.

Run `node --test adapters/hosts/*.test.ts` from the project root. The tests
exercise an MCP stdio fixture and, when Pi is installed, an offline input
hook in a disposable Pi profile. The hook consumes the prompt before
inference.

With Pi, the compiled CLI and Playwright Chromium installed, the tests
include two tool turns. An isolated Pi profile uses a scripted loopback
provider and a small preview fixture. The provider checks the PNG hash and
waits for the independent host receipt before directing Pi to edit, build,
read the resulting PNG and record a fixture review. Retrying must return
the same revision. Run `npm run pilot:pi -- CHECKOUT --trust` to use the
real Brain Kit preview and canvas for this test. Append `replacement` to
close Pi after 1a, connect a new Pi session and exercise an offer and CLI
confirmation before continuing to 2a. Real T3 queue behavior,
visual reasoning and autonomous code changes require separate live runs.
