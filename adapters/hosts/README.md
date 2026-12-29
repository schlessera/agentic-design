# Connecting a coding agent

Connect your coding agent so canvas feedback routes directly into the right coding session, carries exact revision and region references, and survives disconnects without losing work.

[Guided connection](#guided-connection) ·
[Codex or Claude in T3 Code](#codex-or-claude-in-t3-code) ·
[Pi terminal](#pi-terminal) ·
[Managed Pi](#managed-pi-process) ·
[Switch agents](#continue-a-saved-design-with-another-agent) ·
[Receipts and leases](#receipts-and-limits)

<p align="center">
  <img src="../../assets/docs/host-connections.svg" width="100%" alt="Host connections diagram: Studio and CLI write requests to a durable task inbox with 30-second renewable leases and saved-received-acted receipts, routing to Codex in T3 Code, Pi terminal, Managed Pi RPC, or Claude Code and MCP">
</p>

> **Trust and billing note:** The host, CLI, and checkout run on the same machine under the same OS user and `DESIGN_HOME`. Binding with `--trust` (or `trusted: true`) authorizes project code execution, and delivering canvas feedback can start paid model turns using your agent's own access. The host bridge never exposes checkout apply or Git publish operations.

---

## Guided connection

Run one of these commands **from the root of your checkout** (for a standalone project, use the directory shown inside the **Connect agent** dialog in Studio):

```sh
design connect t3
design connect pi
design connect mcp
```

If you ran `design init` and chose a preferred feedback host, running `design connect` with no arguments selects that host automatically.

<p align="center">
  <img src="../../assets/docs/connect-agent-dialog.png" width="90%" alt="Studio Connect a coding agent dialog showing guided commands for Codex in T3 Code, Pi, manual CLI or MCP pickup, and temporary Pi launch">
</p>

**What the guided flow does:**
- Pick an existing design by name and brief, or choose **Start a new design here** (asks permission to run project code and prints a private 5-minute canvas link; run `design url TASK_ID` later if it expires).
- Skip interactive selection anytime with `--task TASK_ID` or `--new --trust`.
- Connections default to **temporary** (ending with the session). Pass `--persistent` on the first connection to remember the binding across sessions. A listener still needs to run to route feedback.
- Existing designs may already have queued requests; connecting can start paid turns right away. If a previously bound session is gone, use [session handoff](#continue-a-saved-design-with-another-agent).
- For agents that pick up work on demand (such as Claude Code or other MCP clients), `design connect mcp` prints stdio registration details. Saved requests remain safely in the task inbox until the agent checks them.

> **Building from source or running an installed package?** Put `design` on `PATH` and run `export APP="$(design runtime)"` (or set `APP` to the repository root and put `$APP/target/debug` on `PATH`; listeners also accept `DESIGN_BIN`). Source checkouts and standalone archives use `.ts` adapter entry points, while npm installs use `.js` (as shown in `$APP/adapters/hosts/README.md`).

---

## Codex or Claude in T3 Code

Connect a writable Codex or Claude conversation in T3 Code so canvas feedback queues cleanly onto that thread and pauses automatically while T3 has an open question or approval waiting.

1. **Open the thread and run the wizard.** Open a writable Codex or Claude conversation for this checkout in T3 Code, then run `design connect t3` from the checkout root and pick the design. In that thread's terminal, or when the thread's agent runs it, the listener defaults to that thread and, when T3 listens on loopback, to its server. Otherwise give the environment's **MCP URL** when prompted or set `T3_MCP_URL`, with no credentials embedded. It must use HTTPS or plain HTTP on loopback: `mcp-remote` refuses to request sign-in tokens over plain HTTP anywhere else, including a Tailscale address. For a T3 server on another machine of your tailnet, publish it over HTTPS with Tailscale Serve, for example `tailscale serve --bg --https=8445 http://100.x.y.z:3773`, and use `https://MACHINE.TAILNET.ts.net:8445/mcp`.
2. **Sign in through `mcp-remote`.** The listener uses your installed `mcp-remote` (or offers to run `mcp-remote@0.18.3` via `npx` after your approval in an interactive terminal). Follow the proxy's sign-in prompts to allow reading projects/threads and queuing turns at the thread's permission level. T3 refuses requests to a thread with a higher permission mode than the access that you approve here. To change it, remove the sign-in in T3 under **Settings → Sharing & access** and connect again. The proxy waits for the sign-in redirect on `localhost` of the machine running the listener. When you approve from a browser on another machine, such as for a headless worker, the browser ends on a `localhost` address that fails to load. Copy that full address and run `design connect t3 --callback 'ADDRESS'` on the listener's machine, or paste it to the agent that started the listener. The command hands it only to a waiting `mcp-remote` on that machine; the code in it is useless without the verifier `mcp-remote` keeps. Forwarding the port (`ssh -L PORT:127.0.0.1:PORT`) also works.
3. **Confirm pairing.** Verify the environment, project, and thread, then resolve any open questions or approvals in T3. Type `yes` to queue a short pairing message into the thread (which can start a paid turn), press `Enter` to paste the displayed marker yourself, or type `q` to cancel.
4. **Keep the listener open.** Wait for the connected confirmation (if T3 takes more than 15 seconds, check whether the message is already queued before pasting manually). Leave the terminal open while reviewing on the canvas; press `Ctrl+C` to disconnect.

**Flags for scripted or repeatable connections:**
- Supply `--url URL` or set `T3_MCP_URL` to skip the URL prompt, or pass your own authorized stdio proxy executable and arguments after `--`.
- Scripted runs can pass `--environment ID`, `--project ID`, `--thread ID`, and `--marker VALUE` (the marker must already appear on its own line in the thread as `[agentic-design:VALUE]`), or `--pair` to queue the pairing message without asking.
- An agent can start `design connect t3 --task ID --pair` in the background from its own thread. The pairing message then runs after the agent's current turn ends, so the listener waits up to 30 minutes for it.
- Reconnecting reuses the saved thread and marker automatically on the same endpoint and environment.

<details>
<summary><strong>Manual T3 Code setup (low-level adapter commands)</strong></summary>

<br>

Uses T3 Code's [outside-agent MCP interface](https://github.com/pingdotgg/t3code/blob/25673d88e3d1f98103ba8bc3e561832bb9e1203f/docs/user/outside-agents.md). Select a writable Codex or Claude thread owning this checkout (provider instance ID `codex` or `claudeAgent`), its environment ID, and project ID.

Generate a unique task marker (`node -p 'crypto.randomUUID()'`) and put `[agentic-design:YOUR_MARKER]` on its own line near the start of a message in that thread (the marker is a task identifier, never a secret). Set `THREAD` and `MARKER` without brackets.

Attach to an existing task (`TASK`):

```sh
node "$APP/adapters/hosts/t3.ts" attach "$TASK" "$ENVIRONMENT" "$PROJECT" "$THREAD" "$MARKER" temporary -- mcp-remote "$T3_MCP_URL"
```

Or bind a new task first, keep the printed one-use URL private, and start the listener with its returned `id`:

```sh
node -e 'console.log(JSON.stringify({
  checkout: process.cwd(), trusted: true, host: "t3",
  sessionId: process.argv[1], marker: process.argv[2], mode: "temporary"
}))' "$THREAD" "$MARKER" | design call task.bind -

node "$APP/adapters/hosts/t3.ts" "$TASK" "$ENVIRONMENT" "$PROJECT" -- mcp-remote "$T3_MCP_URL"
```

The adapter calls `t3_project_read`, `t3_thread_read`, and `t3_thread_send` with explicit queue and stable client request IDs (it fails setup rather than falling back to generic sends that could answer an unrelated pending question). It also reads `t3_queue` when available, to notice a request that you removed from the queue before the agent read it. Replace `temporary` with `persistent` and run under your own process supervisor for long-lived tasks. The adapter installs no background service, changes no T3 settings, and never creates or unarchives threads.

</details>

---

## Pi terminal

`design connect pi` launches your installed `pi` with the Agentic Design extension loaded for that session, attaching your chosen design or resuming its bound session after verifying the branch and task marker. Keep Pi open while reviewing (note that an empty session cannot be resumed after closing until Pi records at least one message).

### In-session slash commands and manual setup

Start Pi manually from the checkout root with the extension loaded:

```sh
pi -e "$APP/adapters/hosts/pi.ts"
```

| Slash command | What it does |
| :--- | :--- |
| `/design-attach TASK_ID temporary` (or `persistent`) | Attach an existing canvas to this Pi session. |
| `/design-bind temporary --trust` (or `persistent`) | Create a new design task on the active branch and print its `TASK_ID`. Append `verified` after `--trust` to require direct confirmation for delegated choices (default `reported`). |
| `/design-disconnect` | Stop the listener and pause automatic delivery on this branch (watchers cannot override this pause). |
| `/design-connect` | Explicitly reconnect on the active branch. |

After `/design-bind`, open the canvas in another terminal with `design browser TASK_ID`, or submit a brief from the CLI using a fresh `requestId`:

```sh
design call feedback.submit '{"taskId":"TASK_ID","requestId":"brief-1","text":"Try a more compact picker"}'
```

You can also launch a temporary Pi session directly from the **Connect agent** dialog inside Studio after confirming model/tool access; stop it via **Manage Pi** or by shutting down the service (unfinished feedback stays saved). Passing `-e` applies to that launch only, or you can load the extension permanently through Pi's own extension config.

---

## Managed Pi process

For headless supervision or persistent auto-wake watchers, run Pi in RPC mode from the checkout root:

```sh
node "$APP/adapters/hosts/pi-rpc.ts" bind temporary --trust
node "$APP/adapters/hosts/pi-rpc.ts" bind persistent --trust
node "$APP/adapters/hosts/pi-rpc.ts" resume TASK_ID
node "$APP/adapters/hosts/pi-rpc.ts" watch TASK_ID
```

- **`resume TASK_ID`** explicitly resumes a saved session.
- **`watch TASK_ID`** arms a listener for a **persistent** task, waiting for disconnected unfinished work before launching Pi after verifying the full session ID, checkout, and active branch marker (if the session is missing, empty, or on a different branch, feedback stays safely pending). Stop with `Ctrl+C`.
- The extension injects referenced PNGs directly and sends follow-ups when a session is busy. It never answers interactive Pi UI dialogs (RPC reports pending questions on `stderr`; use the interactive Pi terminal for tasks requiring dialogs).

---

## Continue a saved design with another agent

If the original coding conversation closes or disappears, leave the saved design open. Once its listener disconnects or its lease expires, Studio shows **Choose another agent** for unfinished requests.

1. Connect a Pi session or T3 Code thread in the same checkout.
2. Optionally flag it in the chooser from the CLI:
   ```sh
   design offer CONNECTED_TASK_ID SAVED_TASK_ID
   ```
3. Verify the host, full session ID, and lifetime, then click **Confirm transfer** in Studio (or run `design resume SAVED_TASK_ID` in a terminal, enter the session number, and type `yes`).

**What transfers and what stays bounded:**
- The saved task keeps its ID, brief, images, reviewed work, and unfinished rounds, while the new agent's own task stays separate.
- Control of the next decision returns to the reviewer until delegated again, the stricter delegation policy applies, and permitted operations stay scoped to preview and review.
- If either connection is temporary, confirm again after that session ends; otherwise restart the chosen listener with its original binding.

---

## Receipts and limits

- **Receipt progression (`saved → received → acted on`):** A host transport queue leaves requests `saved`. The bridge marks a request `received` only after confirming it appeared in the bound conversation (or when the agent reserves the round), and `acted on` only after a reviewed result lands. If a host queue is cleared before reaching history, the request remains `saved`.
- **Reports on open work:** An agent that stops an implementation or a state check, or needs an answer, sends the reason with `feedback.reply`. Studio shows it, and the request stays open. For an implementation, your answer in the **Implement** view starts a new turn on the same draft. The time limit of the implementation does not run while the question is open.
- **Renewable 30-second leases:** Each listener renews a 30-second lease and passes the active `claimId` on `round.reserve`, `preview.build`, `job.cancel`, and `review.record`. When another agent takes over, expired claims can no longer publish results, and drafts are copied into a fresh directory so late saves cannot overwrite new work. Repeating a reservation recovers drafts or already-built evidence safely (a `ready` reservation means the request is already done).

<details>
<summary><strong>Running host adapter tests and the Pi pilot (contributors)</strong></summary>

<br>

From the repository root:

```sh
node scripts/test.ts adapters/hosts/*.test.ts
```

Tests exercise an MCP stdio fixture and, when Pi is installed, an offline input hook in a disposable Pi profile (consuming prompts before inference). With Pi, the compiled Rust CLI, and Playwright Chromium installed, tests also run a two-turn loopback provider checking PNG hashes, receipts, review recording, and idempotent retries.

To run the real Brain Kit canvas test with Pi (append `replacement` to test closing Pi after `1a`, offering a replacement session, confirming via CLI, and continuing to `2a`):

```sh
npm run pilot:pi -- CHECKOUT --trust
```

Real T3 queue behavior, live visual reasoning, and autonomous edits require separate live runs.

</details>
