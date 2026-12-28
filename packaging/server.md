# Private central Studio and workers

Run a private central Agentic Design workspace for your own machines or team without an Agentic Design account or a public internet endpoint. Every machine that uses the CLI runs the same `@schlessera/agentic-design` package, and browser-only devices like tablets can connect directly when you provide a private wildcard HTTPS preview zone.

> Working on a single computer? You do not need a server. Run `design studio` directly instead.

[Connection topologies](#connection-topologies) ·
[Start the server](#start-the-server) ·
[Connect across a private network](#connect-across-a-private-network) ·
[Share a local checkout](#share-a-local-checkout-from-a-worker) ·
[Server preview builds](#build-worker-previews-on-the-server) ·
[Connect T3 Code, Pi, or MCP](#connect-t3-code-pi-or-mcp) ·
[Keep it running](#keep-it-running-on-linux) ·
[Coordinate updates](#coordinate-updates-from-studio) ·
[Manage access](#manage-device-access)

---

## Connection topologies

<p align="center">
  <img src="../assets/docs/server-topologies.svg" width="100%" alt="Private central Studio topologies: a central server behind private HTTPS connects to paired laptop clients, browser-only tablets over wildcard HTTPS, and outbound hybrid workers that keep local Git checkouts, Chromium, agents, and patch approval on the developer machine with optional Docker preview builds on the server">
</p>

| Role | Runs on that machine | Typical use |
| :--- | :--- | :--- |
| **Server** | Studio UI, shared project list, device invitations, optional Docker preview builder, and the full local workflow for server checkouts | Dedicated Linux box, Mac mini, or team dev host |
| **Client** | Local browser relay (`*.localhost` previews), remote CLI calls, and optional stdio MCP | Laptop reviewing projects with no local checkout or Chromium |
| **Browser** | Direct HTTPS Studio in a browser using a one-use pairing code | Tablet or browser-only machine over wildcard HTTPS |
| **Worker** | Version reporting, idle-aware updates, optional outbound task sharing (`0.4.0+`), and optional server Docker preview builds (`0.5.0+`) | Developer laptop sharing a local branch while keeping code, Chromium, agents, and patch approval local |

By default, checkouts and coding agents run on the server. When you want to review an active branch sitting on another machine, use a [hybrid worker](#share-a-local-checkout-from-a-worker) so the code and agent stay where they live, and optionally offload heavy preview builds to [Docker on the server](#build-worker-previews-on-the-server).

---

## Start the server

Prerequisites on the server: **Node.js 22.18+**, **Git**, your project's own toolchain, and Playwright Chromium (plus a local Linux Docker engine if you plan to run [server preview builds](#build-worker-previews-on-the-server)).

> Upgrading from `0.2.x`? Finish active work, stop any running host listeners, and run `design stop` before installing the newer package.

```sh
npm install --global @schlessera/agentic-design
design setup
design server
```

Leave the foreground server running. By default it listens on `127.0.0.1:4545` and shares the local Rust service and data under the same `DESIGN_HOME` (use a separate private absolute `DESIGN_HOME` directory if you want completely independent installations).

To test it on the same machine, open the printed address in a browser, then generate a one-use browser code from a second terminal under the same OS user and paste it within five minutes:

```sh
design server invite browser desktop
```

<p align="center">
  <img src="../assets/docs/server-pair.png" width="84%" alt="Studio browser pairing screen showing the server invite command and one-use pairing code input">
</p>

Press `Ctrl+C` to stop the foreground gateway, then run `design stop` if you also want to stop the underlying local service.

---

## Connect across a private network

Put an approved private HTTPS reverse proxy (such as Tailscale Serve, Caddy, or Nginx inside your VPN or tailnet) in front of `http://127.0.0.1:4545`. Keep the server off the public internet.

**Reverse proxy checklist:**
- Preserve the original `Host`, `Origin`, and `Authorization` headers.
- Forward the entire origin, including `POST` requests, and disable response caching.
- Allow at least **12 MiB** request bodies for ordinary Studio usage, **64 MiB** on `/network/worker/result` for task sharing, and **161 MiB** on `/network/build` for server preview builds.
- Allow at least **800 seconds** without a response. A preview build answers only when it is done.
- The CLI never modifies your DNS, TLS, firewall, or Tailscale configuration.

### Option A: Paired laptop client (one HTTPS hostname)

One private HTTPS hostname (such as a standard Tailscale Serve route) is all you need for paired clients, remote CLI/MCP, and outbound workers.

On the server:

```sh
design server --origin https://design.example.ts.net
# In a second terminal on the server:
design server invite client laptop
```

On the reviewing laptop:

```sh
npm install --global @schlessera/agentic-design
design client pair office https://design.example.ts.net
design client office studio
```

Paste the invitation code when prompted, open the temporary link printed by `design client office studio`, and keep that process running. The client binds a local browser relay on a random loopback port and tunnels over HTTPS to the server. Each preview runs on its own `*.localhost` origin, so the laptop needs no Git checkout, no Chromium installation, and no inbound firewall rule. On WSL2, make sure Windows localhost forwarding is enabled.

### Option B: Browser-only devices such as tablets (wildcard HTTPS)

To open Studio directly in a browser without installing the CLI on that device, configure a second private wildcard DNS zone and matching TLS certificate outside your control hostname (note that a single-host Tailscale certificate does not cover a wildcard). Route both the control hostname and wildcard preview hosts to `http://127.0.0.1:4545`:

```sh
design server --origin https://design.example.com --previews 'https://*.previews.example.com'
# In a second terminal on the server:
design server invite browser tablet
```

Open `https://design.example.com` on the tablet and paste the browser code. Each revision renders on its own HTTPS origin inside the wildcard zone. Without `--previews`, opening the single HTTPS origin in an unpaired browser displays instructions for connecting via `design client`.

---

## Share a local checkout from a worker

<a id="a7--review-a-checkout-on-another-machine"></a>

Task sharing requires **0.4.0 or later** on the server, the worker machine, and any client running Studio. Existing `0.3.1` workers keep update-only permissions until re-paired with `--share`.

When you have a dirty branch on your laptop, you can share just that design task into central Studio without pushing unfinished commits or opening inbound network ports. The laptop initiates all HTTPS requests outbound to the server and continues to run Chromium, the coding agent, and patch verification locally. It also builds previews locally unless you explicitly opt a checkout into [server preview builds](#build-worker-previews-on-the-server).

<p align="center">
  <img src="../assets/readme/studio-hybrid.png" width="96%" alt="Private central Studio showing server projects alongside live shared worker checkouts from macbook-pro and linux-dev, including remote preview build labels">
</p>

### 1. Pair the worker once

Issue a worker invitation with task-sharing permission on the server (add `--builds` too if you also want optional server Docker builds):

```sh
design server invite worker laptop --share
```

On the laptop, pair using the **same private `DESIGN_HOME`** as your local coding commands and keep one worker running per profile (a shared worker can replace an update-only worker on the same machine):

```sh
design worker pair projects https://design.example.ts.net
design worker projects --auto-update
```

Omit `--auto-update` if you prefer manual upgrade approval, or run `design worker install projects --auto-update --yes` on Linux for a background user service. Note that a worker pairing cannot open Studio itself; pair a separate client or browser for Studio access.

### 2. Share a local task

In another terminal on the laptop, open a trusted Git checkout (run `design setup` first if Chromium is not installed on the laptop yet) and publish the local `TASK_ID`:

```sh
design open . --trust
design worker projects share TASK_ID
design worker projects shares
```

With a sharing worker paired, `design url`, `design open`, `design new` and the `task.bind`, `project.create` and `workspace.url` calls share the task automatically and return its central link, `ORIGIN/?studio=1&task=NETWORK_ID`. Use `design url TASK_ID --local` or set `DESIGN_LOCAL_LINKS=1` for this machine's one-use link. With several sharing workers, set `DESIGN_WORKER=NAME`; otherwise links stay local. Archived tasks always stay local.

> **Trust boundary:** Only share with a trusted server. Every Studio reviewer on that server can see the shared task, conversation, file paths, previews, evidence, and patch diffs (including uncommitted changes), request refreshes, lock directions, and run configured verification checks. Feedback can trigger paid turns when a local agent is connected. Individual worker preview files and downloads are capped at **32 MiB**, and the proxy should allow up to **64 MiB** per `POST` on `/network/worker/result`.

### 3. Review centrally, approve writes locally

In Studio, shared tasks appear labeled **`Worker · laptop`** beside server projects.

- **In central Studio / paired CLI or MCP:** use the shared network `id` returned by `share`.
- **On the laptop:** keep using the local `TASK_ID` for drafting and for `design connect t3 --task TASK_ID` or `design connect pi --task TASK_ID`. Host attachment, cross-task operations, and project administration stay local.
- **Applying patches:** Reviewers can prepare and verify the patch in Studio. By default, applying or undoing changes on disk requires local confirmation on the laptop (`design apply TASK_ID PATCH_ID`). To permit Studio reviewers to apply and undo directly, share with `--allow-apply` (changing this flag requires unsharing and sharing again).

### 4. Disconnect or unshare

While a worker is offline, the server keeps the last synced view under `DESIGN_HOME/network/shared` so reviewers can still read conversation history and draft feedback in an open tab; live previews, sending, and delivery wait until the worker returns. Retrying an interrupted feedback request returns the original receipt safely. Back up the worker profile and checkout separately.

To revoke sharing immediately:

```sh
design worker projects unshare TASK_ID
```

If the server is unreachable when you unshare, reconnect later to purge the cached view or revoke the worker on the server. Sharing the task again later assigns a new network ID and leaves old links invalid.

---

## Build worker previews on the server

<a id="a8--build-worker-previews-on-the-server"></a>

Offloading worker preview builds to Docker on the central server requires **0.5.0 or later** on both machines and is strictly opt-in per trusted Git checkout. Task sharing (`--share`) and remote preview builds (`--builds`) are separate permissions; existing workers keep their original grants.

### 1. Prepare Docker on the server

For a first installation, build the initial image under the account running `design server` with a local Linux Docker engine. Network updates maintain the image from 0.7.1 onward.

```sh
APP="$(design runtime)"
docker build -f "$APP/packaging/container/Dockerfile" -t agentic-design-preview:3 "$APP"
design server invite worker laptop --builds --share
```

Omit `--share` if the worker should offload builds without sharing tasks into Studio.

> **Trust and rootless Docker notes:** Only grant `--builds` to machines you trust to execute code on the server; project build containers have network access for dependency installation. For rootless Docker, export `DOCKER_HOST` to your local Unix socket (for example `export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"`) before starting `design server` or running `design server install`. The `systemd` unit installer records `DOCKER_HOST` at install time (preview and reapply your install command while idle to update an older unit).

### 2. Authorize a specific checkout on the laptop

Pair the worker under a fresh profile name using the same private `DESIGN_HOME` as your local tasks, then authorize the Git checkout root (the first `server` command previews the grant without changing anything):

```sh
design worker pair projects https://design.example.ts.net
design worker projects builds . server
design worker projects builds . server --yes
design worker projects builds .
```

Authorizing a checkout applies to **all future preview builds for that checkout**, including automatic refreshes and agent drafts.

**What gets sent (and what stays blocked):**
- Each build sends a snapshot containing tracked files, uncommitted changes, non-ignored untracked files, the files of Git submodules, the draft, and build settings. Git history and the staging index stay local.
- Relative symlinks inside the snapshot are supported when they point directly to regular files or directories.
- External or chained symlinks and common private or generated paths (`.npmrc`, `.env`, `*.pem`, `node_modules`) block the build automatically. There is no secret-content scanner, so keep sensitive files out of preview inputs.

### 3. Build, review, and container limits

Open the checkout normally with `design open . --trust` or build a draft from your coding agent. The local service sends the snapshot directly to the paired server, which runs the build inside Docker and returns the static preview bundle. **Chromium, visual evidence, the coding agent, patch verification, and patch delivery stay on the checkout machine.** Studio displays both the configured build server and where each individual revision was built.

| Resource | Server build limit |
| :--- | :--- |
| **Concurrency** | 2 concurrent builds per server |
| **Container bounds** | 10-minute deadline · 2 CPUs · 4 GiB RAM · 512 processes |
| **Source snapshot** | 160 MiB compressed · 256 MiB unpacked |
| **Built preview site** | 32 MiB compressed · 128 MiB unpacked |
| **Per-file and entry caps** | 64 MiB per file · 50,000 entries (source and built output) |

Temporary build jobs are cleaned up automatically after completion or cancellation and recovered on gateway restart. Shared reviewer views remain stored separately.

### 4. Retry or switch back to local builds

If the build server is busy or unreachable, the Docker image is missing, or the grant expired, the build stops cleanly with **no automatic local fallback**. Fix the connection or permission and retry on the checkout machine (after an interrupted comparison refresh, the previous comparison stays visible and you can click **Retry refresh** in Studio):

```sh
# Retry an interrupted draft revision on the checkout machine
design call preview.build '{"taskId":"TASK_ID","revisionId":"REVISION_ID"}'

# Switch future builds for this checkout back to the local machine
design worker projects builds . local
```

Switching back to `local` cancels active build transfers for that checkout immediately (unsharing a task only affects Studio access). To move a checkout to a different server or worker profile, run `builds . local` first and then authorize the new profile. To revoke a worker's build access from the server, run `design server revoke DEVICE_ID`.

---

## Connect T3 Code, Pi, or MCP

Run automatic feedback listeners on the **machine that owns the checkout**, using the same profile as that machine's task so the coding conversation has direct access to the checkout and task files:

```sh
# Codex or Claude in T3 Code (HTTPS or loopback MCP URL; plain HTTP over a Tailscale IP cannot complete sign-in)
design connect t3 --url http://127.0.0.1:3773/mcp --task TASK_ID

# Pi terminal
design connect pi --task TASK_ID
```

See the [host connection guide](../adapters/hosts/README.md#guided-connection) for OAuth proxy details and session selection.

From any paired **client** machine, you can also inspect tasks, submit feedback, or expose the server's tasks to a local agent over stdio MCP:

```sh
design client office call task.list
design client office call feedback.submit -
```

```json
{
  "mcpServers": {
    "agentic-design": {
      "command": "design",
      "args": ["client", "office", "mcp"]
    }
  }
}
```

Remote client MCP supports feedback, comparison, inline evidence, checks, and delegated decisions, while draft editing, working-directory builds, host attachment, session imports, and source ZIP exports stay on the checkout machine. MCP tools can never approve checkout writes.

---

## Keep it running on Linux

On Linux with a `systemd` user manager, install a persistent user service from a global npm or standalone installation. Preview the generated unit file first, then pass `--yes` with the exact `--origin` and `--previews` flags you tested in foreground mode:

```sh
design server install --origin https://design.example.ts.net --auto-update
design server install --origin https://design.example.ts.net --auto-update --yes
design server status
```

To remove only the managed service unit while keeping all profiles and projects intact, run `design server uninstall --yes`. Note that starting before user login depends on your OS user-manager lingering settings, which the installer leaves untouched. On macOS or other platforms, run `design server` under your preferred supervisor.

---

## Coordinate updates from Studio

<a id="a5--coordinate-upgrades-from-studio-the-server-or-a-worker"></a>

Central Studio checks the stable npm release roughly every 30 minutes while open and fetches GitHub release notes when a newer version is available. Hover or focus the update arrow in the Studio header to see the changelog and live version status for the server and every paired worker.

<p align="center">
  <img src="../assets/docs/rolling-updates.svg" width="100%" alt="Coordinated rolling updates: an admin approves the release in Studio, each automatic worker waits for idle and verifies SHA-512 in pairing order, and the server restarts last without dropping open Studio tabs or unsent drafts">
</p>

### Enable Studio updates for trusted operators

Every paired device can view update status, while starting an update from Studio requires an **`--admin`** invitation (CLI and MCP agent calls cannot start a Studio update):

```sh
design server invite browser tablet --admin
design server invite client laptop --admin
```

Click the header update arrow (or tap the arrow and **Update network** on touchscreens) to approve the displayed release on the server and queue automatic workers.

<p align="center">
  <img src="../assets/readme/studio-worker-updates.png" width="100%" alt="Shared worker review in Studio showing remote preview build provenance, local approval command, and the v0.5.0 network update popover with Update network button">
</p>

### Pair an update-only worker

If a machine should follow coordinated updates without sharing checkouts or building remotely, pair an update-only worker using a profile name distinct from any Studio client on that machine:

```sh
# On the server:
design server invite worker laptop-updates

# On the laptop (same DESIGN_HOME as the local installation it updates):
design worker pair updates https://design.example.ts.net
design worker updates --auto-update
```

For a Linux background worker, use `design worker install updates --auto-update --yes` (managed with `design worker status` and `design worker uninstall --yes`). If the worker builds local previews with rootless Docker, export its local Unix socket as `DOCKER_HOST` before installation. If an older unit lacks the socket, preview and reapply the install command while idle.

### Terminal update commands

| Action | Server terminal | Worker terminal |
| :--- | :--- | :--- |
| Check target, versions, and last contact | `design server versions` | `design worker updates versions` |
| Check npm without starting a rollout | `design server upgrade` | `design worker updates upgrade` |
| Start rollout to latest stable release | `design server upgrade --yes` | `design worker updates upgrade --yes` |
| Approve target once in manual mode | `design server sync --yes` | `design worker updates sync --yes` |

Running `upgrade --yes` on either the server or a worker sets the same shared target and queues the initiating machine.

### Docker preview updates

Starting with 0.7.1, servers with active `--builds` grants and machines that build locally prepare the image from the verified release. Machines that only send builds elsewhere skip Docker. The updater reuses unchanged images, runs a small offline preview and checks the image ID before switching when idle. It keeps previous images and leaves the tags that you built yourself, such as `:3`, as they are. Studio shows preparation or failure per machine. Failed builds leave the current release running and retry after one minute.

You can upgrade directly from 0.3.0 through 0.7.0. Those updaters switch the binary first, so the new server or worker prepares the image on startup. Studio stays available while Docker previews wait. A client without a running worker prepares its image on the first local Docker preview. Releases before 0.3.0 need a normal installation first.

### How idle-aware activation and recovery work

- **Sequential safety:** Connected automatic workers upgrade one at a time in pairing order and must report back on the target release before the next machine starts. Offline workers at rollout start catch up later; a participating worker that drops offline pauses the rollout until it reconnects. Manual workers wait for `sync --yes`. Clients without a worker can run `design client office sync --yes` after the server finishes and reopen client processes when convenient.
- **No interrupted work:** Each machine stages the verified npm pair (checked with SHA-512) under `DESIGN_HOME/network/releases` without overwriting global npm installs. Activation waits for active requests, preview builds, refreshes, and agent work to settle. Close direct local tabs opened with `design studio` (their polling keeps the local service busy for 30 seconds after the last request), and stop any Studio-managed Pi session when ready. CLI edits have a 30-second grace period while keeping draft files on disk.
- **Zero-disruption Studio tabs:** Network Studio tabs can stay open. Recent editing pauses server activation for 15 seconds, and once the server restarts, open tabs reconnect automatically with open projects, previews, and unsent drafts intact.
- **Instant fallback:** If an upgrade ever needs recovery, stop managed processes and run commands with `DESIGN_SKIP_UPGRADE=1` (for example `DESIGN_SKIP_UPGRADE=1 design --version`) to bypass staged releases and fall back to the original installation. Keep your base installation in place, and run `design update` separately to refresh project skills.
- **Bounded disk use:** Once an updated machine has started and reached its server, it keeps the active release and the one it replaced, and removes older releases. A release that a running MCP server, host listener or other process still uses stays until a later update or restart. Clients clean up when `sync --yes` finishes.

### Continue a stalled rollout

A rollout waits for one machine at a time. While it waits, no newer release can start. This is deliberate: it stops a bad release at the first machine. To continue, find that machine and fix what holds it.

Run `design server versions` on the server. While `running` is `true`, `next` holds the ID of the machine that the rollout waits for, or `server`. Find that ID under `workers`:

| What it shows | Cause | What to do |
| :--- | :--- | :--- |
| `online: false` | The worker process stopped or cannot reach the server. | Start the worker again, or check its network connection. |
| `phase: "failed"` | The download, the check of the package or the Docker preview image failed. The machine tries again every minute. | Read the cause on that machine (see below), fix it and wait for the next try. |
| `phase: "waiting for idle"` | Work is still active. `reason` says which. | Finish or cancel that work, or close the local Studio tab. |
| `phase: "available"` and `automatic: false` | The worker was restarted without `--auto-update`. | Run `design worker NAME sync --yes` on it. |
| `next: "server"` and `serverApproved: false` | The server needs approval. | Run `design server sync --yes`, or start the update from Studio. |

To read the cause of a failure on the machine itself:

```sh
# The full message, for a worker or server installed with systemd
journalctl --user -u agentic-design-worker --since -1h
journalctl --user -u agentic-design-server --since -1h

# A short error code, for every kind of setup
design logs --errors --event update.stage --since 1h
```

Without systemd, the full message is in the terminal that runs the worker or server.

If the machine is gone or cannot be fixed now, remove it from the rollout with `design server revoke DEVICE_ID`. The rollout then continues with the next machine. Revoking also ends that worker's shared tasks and its permission to build on the server. To use it again, unshare its tasks, forget the old profile, pair it with a new invitation, then share its tasks and allow its builds again.

---

## Manage device access

Only issue **browser** and **client** invitations to trusted operators. Both grant full Studio access across every project in that profile, including starting builds, launching paid agent sessions, and applying patches on server checkouts. Use a dedicated OS user and `DESIGN_HOME` profile whenever you want stronger isolation.

Device credentials expire automatically after **30 days**.

```sh
# List active device IDs, roles, and expiry on the server
design server devices

# Immediately revoke a device (invalidates preview links and build grants too)
design server revoke DEVICE_ID

# Remove only the local profile on a client or worker
design client forget office
design worker forget updates
```

To clear a browser session locally, click **Forget this browser** in the Studio header. For any lost or compromised device, always run `design server revoke DEVICE_ID` on the server.
