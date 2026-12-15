# A private central workspace

Use one installation of `@schlessera/agentic-design` on each machine that needs the CLI. You can also use a browser alone with private wildcard HTTPS. T3 Connect is optional. No Agentic Design account or public endpoint is required.

| Role | Runs here |
| --- | --- |
| Server | Studio, SQLite, checkouts, preview builds, Chromium, host listeners and patch delivery |
| Client | A browser connection, CLI calls and optional stdio MCP for an agent |
| Worker | A background process that reports its installed version and follows requested releases |

This is centralized execution. Open a checkout on the server, including any uncommitted changes **there**. Run the coding agent with access to that same checkout. Local changes on a separate laptop stay on that laptop. To use a single computer as before, run `design studio`.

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

Use a private HTTPS reverse proxy approved for your network. Point it at `http://127.0.0.1:4545` and preserve the original HTTP Host, Origin and Authorization headers. Forward the entire origin, including POST requests, with at least 12 MiB request capacity and timeouts long enough for previews. Disable caching and keep the service off the public internet. The CLI leaves DNS, TLS, firewall and Tailscale settings unchanged.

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

For automatic feedback, start the listener from the server checkout, using the same profile as the server. The coding conversation must have access to that checkout and the server's task files.

```sh
design connect t3 --url http://127.0.0.1:3773/mcp --task TASK_ID
```

Use the actual local MCP address or a private HTTPS MCP endpoint for your T3 instance. The listener uses the authorized T3 MCP connection. A Tailscale IP served over plain HTTP does not meet the OAuth transport requirement. See [guided connections](../adapters/hosts/README.md#guided-connection) for proxy setup and session selection. For Pi, use `design connect pi --task TASK_ID`. A connected listener can start paid model turns.

For manual review from a paired computer, run `design client office call task.list`. Use `design client office call feedback.submit -` to read JSON from stdin. Register this stdio command in a trusted agent host on the client to expose the same server tasks.

```json
{"mcpServers":{"agentic-design":{"command":"design","args":["client","office","mcp"]}}}
```

Remote agent tools support feedback, comparison, inline evidence, checks and delegated decisions. Draft editing, builds from working directories and host attachment require access on the server. The MCP tools cannot approve checkout writes. Use the paired Studio or a terminal on the server for reviewer decisions. Session imports and source ZIP exports stay local to the server.

## A4 · Keep it running

On Linux with a systemd user manager, preview the service definition, then repeat with `--yes` to enable it now and on user-manager startup. Use a persistent npm or standalone installation. Include the same origin and preview flags as in the foreground test.

```sh
design server install --origin https://design.example.ts.net --auto-update
design server install --origin https://design.example.ts.net --auto-update --yes
design server status
```

The service restarts on exit. Startup before login requires the OS to keep that user's manager running. The installer does not change lingering. To disable and remove only the managed unit, use `design server uninstall --yes`. Profiles and projects remain. On other platforms use foreground mode with your preferred supervisor.

## A5 · Coordinate upgrades from either end

A worker uses a separate invitation with permission to request an update and see versions. It cannot open projects. Pair it on each machine that should follow releases, using the same profile directory as the local installation it will update. Choose a different profile name from the Studio client.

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

Run **one** upgrade command to set the shared target. This also queues the initiating node. Other nodes follow when started with `--auto-update` or wait for local acceptance. Keep the corresponding server or worker running to process its queue. Offline workers catch up on reconnect. A client without a worker can run `design client office sync --yes`. Restart existing client Studio and MCP processes to pick up their new version.

Each machine fetches the official npm CLI and matching native binary, checks SHA-512 integrity and version, and stages the pair in `DESIGN_HOME/network/releases`. No global installation is overwritten. On activation the server and worker restart through the original launcher. Active builds, project refreshes and managed Pi sessions defer activation. Stop a managed Pi session to let the upgrade finish. Downloads require access to the public npm registry. Failed downloads retry and leave the installed release active.

If an upgrade needs recovery, stop the managed processes and use `DESIGN_SKIP_UPGRADE=1 design --version` to check the original installer version. The same override works for other commands. Keep the original installation available. A launcher override does not revert project data. Use `design update` separately to refresh project skills.

## A6 · Manage access

Only issue browser and client codes to trusted operators. Both grant full Studio access to every project in the profile, including permission to authorize server-side builds, paid agent sessions and patch application. A paired client has Studio access even though its agent tools are narrower. Use a dedicated OS user and profile when appropriate.

`design server devices` lists device IDs, roles and expiry. Credentials expire after 30 days. Run `design server revoke DEVICE_ID` to cut access, including previously issued preview links. To renew a client or worker, forget its old local profile and pair a fresh invitation. `design client forget office` and `design worker forget updates` remove only the local copy. **Forget this browser** clears its local session. For a lost device always revoke on the server.
