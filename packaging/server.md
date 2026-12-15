# A private central workspace

Use one installation of `@schlessera/agentic-design` on each machine that needs the CLI. You can also use a browser alone with private wildcard HTTPS. T3 Connect is optional. No Agentic Design account or public endpoint is required.

| Role | Runs here |
| --- | --- |
| Server | Studio, the shared project list and the full local workflow for server checkouts |
| Client | A browser connection, CLI calls and optional stdio MCP for an agent |
| Worker | Version reporting and updates, with optional task sharing and server builds for a local checkout |

By default, open a checkout on the server and run the coding agent there. [A7](#a7--review-a-checkout-on-another-machine) describes the hybrid workflow for a checkout on another machine. To use a single computer independently, run `design studio`.

## A1 · Start the server

Use Node.js 22.18+ and Git. Install the project toolchain and Chromium on the server. If upgrading from 0.2, finish active work, stop any listeners and run `design stop` before replacing the package.

```sh
npm install --global @schlessera/agentic-design
design setup
design server
```

Open the printed address on this computer. From another terminal under the same user, run `design server invite browser desktop`. Paste the one-use code into Studio within five minutes. Open a trusted checkout or start a project. Leave the foreground server running.

The server listens on `127.0.0.1:4545` by default. It shares the local Rust service and its data with other commands using the same `DESIGN_HOME`. Use a separate private absolute directory for each independent installation. Ctrl+C stops the foreground gateway. After stopping it, use `design stop` to stop the local service too.

## A2 · Connect across a tailnet

Use a private HTTPS reverse proxy approved for your network. Point it at `http://127.0.0.1:4545` and preserve the original HTTP Host, Origin and Authorization headers. Forward the entire origin, including POST requests, with at least 12 MiB request capacity. Allow 64 MiB on `/network/worker/result` for sharing and 161 MiB on `/network/build` for server builds. Allow at least 700 seconds for a build response. Disable caching and keep the service off the public internet. The CLI leaves DNS, TLS, firewall and Tailscale settings unchanged.

**One HTTPS hostname** is sufficient for a paired client, including Studio, MCP and workers. For example, with a private Tailscale Serve route, replace the example hostname with its actual HTTPS name. Stop the foreground test before starting another gateway on the same port.

```sh
# On the server
design server --origin https://design.example.ts.net
# In another terminal on the server
design server invite client laptop
```

```sh
# On the laptop
npm install --global @schlessera/agentic-design
design client pair office https://design.example.ts.net
design client office studio
```

Paste the code when pairing. Open the temporary link printed by the last command and keep that process running. The client handles local browser connections on a random loopback port and relays requests to the paired server over HTTPS. Each preview has its own `*.localhost` origin. The laptop needs no project checkout, browser automation installation or inbound network rule. On WSL2, the Windows browser needs localhost forwarding.

**Browser-only devices** need an additional private wildcard DNS name and matching TLS certificate. Route both the control hostname and wildcard hosts to the same loopback listener. Use a separate preview zone outside the control hostname. A certificate for a single Tailscale hostname does not cover this wildcard.

```sh
design server --origin https://design.example.com --previews 'https://*.previews.example.com'
# In another server terminal
design server invite browser tablet
```

Visit `https://design.example.com` and enter the browser invitation. Each revision has a separate HTTPS origin. Without the wildcard, the single HTTPS address displays instructions for the local client.

## A3 · Use T3 Code, Pi or the CLI

For automatic feedback, start the listener on the machine that owns the checkout, using the same profile as that machine's design task. The coding conversation needs access to its checkout and task files.

```sh
design connect t3 --url http://127.0.0.1:3773/mcp --task TASK_ID
```

Use the actual local MCP address or a private HTTPS MCP endpoint for your T3 instance. The listener uses the authorized T3 MCP connection. A Tailscale IP served over plain HTTP does not meet the OAuth transport requirement. See [guided connections](../adapters/hosts/README.md#guided-connection) for proxy setup and session selection. For Pi, use `design connect pi --task TASK_ID`. A connected listener can start paid model turns.

For manual review from a paired computer, run `design client office call task.list`. Use `design client office call feedback.submit -` to read JSON from stdin. Register this stdio command in a trusted agent host on the client to expose the same server tasks.

```json
{"mcpServers":{"agentic-design":{"command":"design","args":["client","office","mcp"]}}}
```

Remote agent tools support feedback, comparison, inline evidence, checks and delegated decisions. Draft editing, builds from working directories and host attachment require access on the checkout machine. The MCP tools cannot approve checkout writes. Use the paired Studio or a terminal on the checkout machine for reviewer decisions. Session imports and source ZIP exports stay local.

## A4 · Keep it running

On Linux with a systemd user manager, preview the service definition, then repeat with `--yes` to enable it now and on user-manager startup. Use a persistent npm or standalone installation. Include the same origin and preview flags as in the foreground test.

```sh
design server install --origin https://design.example.ts.net --auto-update
design server install --origin https://design.example.ts.net --auto-update --yes
design server status
```

The service restarts on exit. Startup before login requires the OS to keep that user's manager running. The installer does not change lingering. To disable and remove only the managed unit, use `design server uninstall --yes`. Profiles and projects remain. On other platforms use foreground mode with your preferred supervisor.

## A5 · Coordinate upgrades from Studio, the server or a worker

In a paired Studio, hover over the arrow in the header or focus it with the keyboard. A blue dot means an update is available. The panel shows the release notes, a link to the full changelog and each worker and server version. The server checks the stable npm release while Studio is open, normally every 30 minutes. It fetches release notes from the project's public GitHub repository when a newer release is available.

To let a trusted operator start updates, issue a new invitation on the server. Choose the command for the way that operator connects.

```sh
design server invite browser tablet --admin
design server invite client laptop --admin
```

Existing and ordinary invitations can view update status. Only a browser or client paired with an administrator invitation can start an update in Studio. The grant belongs to the device and applies to its Studio sessions. CLI and MCP agent calls cannot start a Studio update.

Click the arrow once to update to the displayed release. On a touchscreen, tap the arrow, then **Update network**. This approves that version on the server and queues connected workers with automatic updates enabled. The server verifies the release again before starting. You can close the tab after the request is accepted.

A worker uses a separate invitation with permission to request an update and see versions. It cannot open server projects. Pair it on each machine that should follow releases, using the same profile directory as the local installation it will update. Choose a different profile name from the Studio client.

```sh
# On the server
design server invite worker laptop-updates

# On the laptop
design worker pair updates https://design.example.ts.net
design worker updates --auto-update
```

For a Linux background worker, replace the last command with `design worker install updates --auto-update --yes`. Use `design worker status` and `design worker uninstall --yes` to manage it.

| Action | Server terminal | Worker terminal |
| --- | --- | --- |
| See the target, versions and last contact | `design server versions` | `design worker updates versions` |
| Check npm without changing the target | `design server upgrade` | `design worker updates upgrade` |
| Request the latest stable release | `design server upgrade --yes` | `design worker updates upgrade --yes` |
| Accept the target once on this machine | `design server sync --yes` | `design worker updates sync --yes` |

Alternatively, run **one** upgrade command. It sets the same shared target and queues the initiating node. If a worker requests the release and the server is in manual mode, approve it in Studio or run `design server sync --yes`. Keep the corresponding server or worker running to process its queue.

Workers update one at a time in pairing order. Each must report back on the requested release before the next machine starts. The server restarts last. A participating worker that goes offline pauses the rollout until it reconnects. A worker already offline when the rollout starts can catch up afterwards. Manual workers need local approval with `design worker updates sync --yes`. A client without a worker can run `design client office sync --yes` after the server finishes. Reopen existing client Studio and MCP processes when convenient to load the new software.

Each machine fetches the official npm CLI and matching native binary, checks SHA-512 integrity and version, and stages the pair in `DESIGN_HOME/network/releases`. No global installation is overwritten. Downloads require access to the public npm registry. Failed downloads retry and leave the installed release active.

Activation waits for idle. The panel shows why a machine is waiting. Active requests, builds, refreshes and agent work can delay the restart. Finish and stop a workspace-managed Pi session when ready. Close any direct local workspace tabs opened with `design studio` or a local task link. Their polling keeps the local service busy for 30 seconds after the last request. CLI edits between commands have a 30-second grace period and draft files remain on disk.

A network Studio tab can stay open. Recent editing pauses activation for 15 seconds. The tab reconnects to the same address after the server restarts, keeping the open project, live previews and unsent feedback in the tab. Leave the tab open to retain unsent changes. Saved work and rollout progress survive closing the tab.

If an upgrade needs recovery, stop the managed processes and use `DESIGN_SKIP_UPGRADE=1 design --version` to check the original installer version. The same override works for other commands. Keep the original installation available. A launcher override does not revert project data. Use `design update` separately to refresh project skills.

## A6 · Manage access

Only issue browser and client codes to trusted operators. Both grant full Studio access to every project in the profile, including permission to authorize server-side builds, paid agent sessions and patch application. A paired client has Studio access even though its agent tools are narrower. Use a dedicated OS user and profile when appropriate.

`design server devices` lists device IDs, roles and expiry. Credentials expire after 30 days. Run `design server revoke DEVICE_ID` to cut access, including previously issued preview links. To renew a client or worker, forget its old local profile and pair a fresh invitation. `design client forget office` and `design worker forget updates` remove only the local copy. **Forget this browser** clears its local session. For a lost device always revoke on the server.

## A7 · Review a checkout on another machine

Task sharing requires version 0.4.0 or later on the server, the checkout machine and any client running Studio. Existing 0.3.1 workers keep their update-only permissions. Pair a new worker with `--share` to enable task sharing.

Suppose your laptop has a local branch with uncommitted changes. Pair the laptop as a worker and share just that design task. Review it beside server projects in the same Studio. The laptop runs Chromium, the coding agent and patch verification. It also builds the previews unless you enable [server builds](#a8--build-worker-previews-on-the-server). Each task has one authoritative checkout and one local design service. You can run the worker behind a firewall because it initiates all requests to the server. Allow up to 64 MiB per POST on `/network/worker/result` for large comparisons and exports. Individual worker preview files and downloads are limited to 32 MiB.

**A7.1 · Pair once.** On the server, issue a separate worker invitation with permission to publish tasks.

```sh
design server invite worker laptop --share
```

On the laptop, use the same private `DESIGN_HOME` for the worker and local coding commands. Paste the invitation at the pairing prompt. The worker can replace an update-only worker on this machine. Keep one running worker per profile.

```sh
design worker pair projects https://design.example.ts.net
design worker projects --auto-update
```

Leave that process running or use `design worker install projects --auto-update --yes` with a Linux user service. Omit `--auto-update` for manual activation. A separate client or browser pairing is needed for Studio access.

**A7.2 · Select a task.** In another terminal on the laptop, open a trusted Git checkout or use an existing local task. Run `design setup` on this machine if you have not installed Chromium. Copy the local ID printed by `design open`.

```sh
design open . --trust
design worker projects share TASK_ID
design worker projects shares
```

Only share with a trusted server. All of its Studio reviewers can see the task, conversation, paths, preview assets, evidence and patch diffs, including uncommitted feature changes. They can request refreshes, make design decisions and run configured verification checks. Feedback can start paid turns when a local agent is connected. The checkout and Git index stay on the laptop.

**A7.3 · Review and deliver.** Open Studio through [A2](#a2--connect-across-a-tailnet). Choose the project marked **Worker · laptop**. Use the shared `id` returned by `share` for paired CLI or MCP calls. On the laptop, keep using the original `taskId` for local calls, drafting and `design connect t3 --task TASK_ID` or `design connect pi --task TASK_ID`. Host attachment, cross-task operations and project administration stay local.

Prepare and verify the patch in Studio. By default run `design apply TASK_ID PATCH_ID` on the laptop to review and approve the change. To allow Studio reviewers to confirm application and undo on the laptop, share with `--allow-apply`. Changing this permission requires unsharing and sharing again. The same source drift, review and delivery checks apply either way.

**A7.4 · Disconnect or withdraw.** The server retains the last reviewer view under its private `DESIGN_HOME/network/shared`. While the worker is offline you can read the last synced conversation and keep drafting in the open tab. Live previews, sending and delivery require the worker. If a response is lost, inspect the task or patch on reconnect. Retrying the same feedback request returns the original receipt. Back up the worker profile and checkout separately.

```sh
design worker projects unshare TASK_ID
```

Unsharing removes local permission immediately. Work already running may finish. If the server is unreachable, reconnect the worker to remove the cached view or revoke the worker on the server. Sharing again gives the task a new network ID. Old links stay invalid.

## A8 · Build worker previews on the server

Use version 0.5.0 or later on both machines. This is optional for trusted Git checkouts. Sharing a task and sending its source for a build require separate permissions. An existing worker keeps its original permissions.

**A8.1 · Prepare the server.** Run the following as the account running the server, with a local Linux Docker engine. Rebuild the image when the packaged adapters change. Only grant build access to machines you trust to run code on this server. Project code has network access for dependency installation.

```sh
APP="$(design runtime)"
docker build -f "$APP/packaging/container/Dockerfile" -t agentic-design-preview:1 "$APP"
design server invite worker laptop --builds --share
```

Omit `--share` for builds alone. For rootless Docker, set `DOCKER_HOST` to the local Unix socket before starting the server or running `design server install`. For example, use `export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"` if that is your engine's socket. The managed server unit records that setting at install time. Preview and reapply the same install command with your existing flags to update an older unit while idle.

**A8.2 · Authorize one checkout.** On the laptop, pair under a fresh profile name. Use the same private `DESIGN_HOME` as the local task. Run these commands at the Git checkout root. The first `server` command previews the grant.

```sh
design worker pair projects https://design.example.ts.net
design worker projects builds . server
design worker projects builds . server --yes
design worker projects builds .
```

This authorizes **all future preview builds for this checkout**, including automatic refreshes and agent drafts. Each sends a snapshot with tracked files, uncommitted changes, non-ignored untracked files, the draft and build settings. Git history and the index stay local. Relative links within the snapshot are supported when they point directly to regular files or directories. External or chained links and common private or generated paths such as `.npmrc`, `.env`, `*.pem` and `node_modules` block a build. There is no secret-content scan. Keep sensitive data out of preview inputs.

**A8.3 · Build and review.** Open a project normally with `design open . --trust` or build a draft from your coding conversation. The checkout service sends the build directly to the paired server. For shared review, also run the worker and share the task as in A7. The server returns the built site. The checkout machine runs Chromium and keeps the evidence. Studio shows the configured server and where each revision was built. Project checks, the agent and patch delivery still run on the checkout machine.

The server accepts two concurrent builds. Each container has a ten-minute deadline, two CPUs, 4 GiB of memory and a 512-process limit. Source snapshots allow 160 MiB compressed and 256 MiB unpacked. Built sites allow 32 MiB compressed and 128 MiB unpacked. Both allow 64 MiB per file and 50,000 entries. The gateway removes the temporary job after completion or cancellation and recovers interrupted jobs on restart. The shared reviewer view from A7 is stored separately.

**A8.4 · Retry or disable.** A busy or unreachable server, missing Docker image or expired permission interrupts the build. There is no automatic local fallback. Restore the connection or permission and retry the draft on the checkout machine. After an interrupted comparison refresh, the last comparison remains available. Choose **Retry refresh** in Studio. To switch future builds back to the checkout machine, run the last command below.

```sh
design call preview.build '{"taskId":"TASK_ID","revisionId":"REVISION_ID"}'
design worker projects builds . local
```

Disabling builds cancels active transfers for this checkout. Unsharing a task affects Studio access only. To change the server or pairing, disable the existing grant first, then authorize the new profile. To withdraw a device's permissions on the server, use `design server revoke DEVICE_ID`.
