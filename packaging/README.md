# Installation, onboarding, and SDK

Everything you need to install the `design` CLI, onboard a repository with agent skills, run Docker-isolated previews, embed the workspace via the TypeScript SDK, or build from source.

[Install from npm](#install-from-npm) ·
[Agent onboarding](#agent-onboarding) ·
[Run, Docker, and upgrade](#run-and-upgrade) ·
[MCP agent tools](#agent-tools) ·
[SDK and embedding](#headless-sdk-and-full-workspace) ·
[Standalone archives](#install-from-an-archive) ·
[Build from source](#build-from-source) ·
[Platform checks](#native-macos-release-check)

---

## Requirements

| Requirement | Supported targets |
| :--- | :--- |
| **OS and CPU** | macOS (`x64`, `arm64`) and glibc Linux (`x64`, `arm64`), including **WSL2** on Windows |
| **Runtime** | **Node.js 22.18+** (`24 LTS` recommended) and **Git** |
| **Optional** | **Python 3.9+** (for ZIP imports, session exports, and HTML prototypes), **Docker** (for container-isolated builds), **Rust + Cargo** (only if building from source) |

> **WSL2 note:** Use the Linux build inside WSL2 and keep the installation, project checkout, CLI, and coding agent in the same Linux distribution on its native Linux filesystem.

---

## Install from npm

npm installs a prebuilt native Rust binary for your OS and CPU through optional dependencies with no postinstall download, compilation step, or background daemon startup.

```sh
# Global install (recommended for daily use and persistent listeners)
npm install --global @schlessera/agentic-design
design setup
design studio
```

For occasional use without installing globally:

```sh
npx @schlessera/agentic-design setup
npx @schlessera/agentic-design
```

**Useful commands:**
- `design --version` prints the installed release.
- `export APP="$(design runtime)"` locates the installed runtime directory (npm workers and adapters use `.js` entry points).
- If the native binary is missing because optional dependencies were skipped, reinstall with `--include=optional`.

---

## Agent onboarding

<p align="center">
  <img src="../assets/docs/onboarding-flow.png" width="100%" alt="Onboarding flow: run design init in a terminal to scan the repository read-only without executing project code, install curated agent skills, set up Chromium and optional Docker, and launch live Studio comparisons">
</p>

Run `design init` from the root of a project checkout (or `npx @schlessera/agentic-design init` without a global install). The wizard inspects your frameworks, explorers, and available coding agents **without running any project code**, offers to install Playwright Chromium if needed, shows the exact diff when you press `d`, and writes files only after you type `yes`.

```sh
# Preview non-interactively, then apply
design init --agents t3,claude --mode auto --feedback t3 --dry-run
design init --agents t3,claude --mode auto --feedback t3 --yes

# Verify local environment and start live T3 feedback
design doctor
design connect t3
```

Pass `--setup` to include the Chromium download in non-interactive mode. Running `init` never starts a paid model turn; starting a feedback listener or attaching a task can. See [guided connections](../adapters/hosts/README.md#guided-connection) for host sign-in and delivery behavior.

### Onboarding flags

| Flag | What it configures |
| :--- | :--- |
| `--agents codex,t3,claude,pi,other` | Selects one or more agent hosts. Codex, T3 Code, and other agents use `.agents/skills` and `AGENTS.md`; Claude Code uses `.claude/skills` and `CLAUDE.md`; Pi uses `.pi/skills` (or shares `.agents/skills` in mixed setups). |
| `--skills design,explore,review,refine,deliver` | Picks individual built-in skills, `all` (default), or `none` for instructions only. Reload your agent's instructions after setup. |
| `--mode manual` | Request design exploration explicitly (default for a fresh setup; existing project mandates still apply). |
| `--mode auto` | Instructs cooperating agents to visually check user-visible UI changes. |
| `--mode required` | Requires up-to-date visual review before delivery through Agentic Design (external Git commands remain independent). |
| `--feedback manual`, `t3`, or `pi` | Chooses on-demand inbox pickup or a preferred foreground listener. Run `design connect` later or pass `--connect` during `init`. |
| `--global` | Stores personal defaults under your home directory (`~/.agentic-design/onboarding.json` and `~/.agents/AGENTS.md`) instead of the current repository. Project settings always take precedence. |

To share onboarding across a team, commit the generated skills, instruction files, `.agentic-design/project.json`, and `.agentic-design/onboarding.json` together. Credentials, listener sessions, and personal paths stay out of repository files. Re-run `design init` anytime to adjust your choices.

### Check, update, or remove onboarding

- **`design doctor --json`** checks Chromium, local tools, managed files, and listener status without signing in to a host (exits nonzero on errors; reports optional setup or disconnected listeners as warnings).
- **`design update --dry-run` / `design update`** refreshes managed skills and instruction blocks after upgrading the CLI.
- **`design uninstall`** (add `--global` for personal setup) removes managed skills and instruction blocks and restores prior settings while preserving tasks, unrelated files, and separately registered MCP servers. Stop listeners with `Ctrl+C` first. Remove a global npm install separately with `npm uninstall --global @schlessera/agentic-design`.
- **Safe edits:** Managed files or blocks you edited by hand are never silently overwritten, and nothing is ever staged in Git automatically.

---

## Run and upgrade

Run `design studio` to print a private one-use link to the local project chooser, or `design discover .` to inspect packages and stories before authorizing any code execution.

<p align="center">
  <img src="../assets/docs/studio-local-chooser.png" width="88%" alt="Local Agentic Design Studio chooser showing Open checkout, Start from scratch, and Import tabs beside Recent projects">
</p>

From the CLI in a trusted checkout or standalone folder:

```sh
# Open a trusted checkout (native builds run with your OS permissions)
design open . --trust

# Launch managed Chromium for exact live frame captures, or print a fresh 5-minute link
design browser TASK_ID
design url TASK_ID

# Start a standalone project without Git (static, react, react-ui-sdk, vue, vue-ui-sdk)
design new react-ui-sdk --trust
```

> **Trust boundary:** Only authorize checkouts you trust. Native execution uses your OS permissions and the project's package manager. On WSL2, open `design url TASK_ID` in a Windows browser with localhost forwarding enabled (note that live pixel capture requires managed Chromium via `design browser TASK_ID`).

### Git submodules and nested repositories

- **Submodules:** Previews can read the files of every submodule that is present in your checkout, including your uncommitted changes there. Run `git submodule update --init --recursive` first if a preview needs one that is not downloaded yet.
- **Designs never change a submodule:** Its files belong to another repository. A build that changes one stops and names the submodule, and patches never contain such a change. Edit the submodule in its own repository, and open designs refresh.
- **Other repositories inside the checkout** that Git does not track, such as extra worktrees, are left out of previews.

### Preview settings for a project

Most projects need no configuration. Add `preview` to `.agentic-design/project.json` when a preview needs something that Agentic Design cannot find by itself, such as generated files or shared configuration in a monorepo:

```json
{
  "preview": {
    "package": "packages/ui",
    "story": "button--primary",
    "stories": "requested",
    "include": ["scripts", "tsconfig.json", "packages/theme"],
    "exclude": ["packages/ui/tests/screenshots"],
    "prepare": { "command": ["npm", "run", "build:css"], "ignore": ["packages/ui/stories"] },
    "screens": { "title": "Screens", "width": 448, "height": 912 }
  }
}
```

All paths start at the project root. Only `package` is required.

| Setting | Effect |
| :--- | :--- |
| `package` | The package to preview when a design names no package or component. The other settings apply to this package. |
| `story` | The story to open when a design names none. |
| `stories` | `"requested"` builds only the files of the requested story, which is faster in a large Storybook. The default is `"all"`. |
| `include` | What the package needs besides its workspace dependencies. The build then gets only the package, its dependencies and these paths. A package in this list brings its own dependencies. |
| `exclude` | Folders that the build does not need, such as test screenshots. Needs `include`. |
| `prepare` | A command that runs in the project root after the installation and creates files that are not in Git, such as compiled packages. It runs again when a file changes, except in the paths under `ignore`. |
| `screens` | Stories whose title starts with this name show a complete screen, so they are also the Screen view. `width` and `height` set the size that a new design opens with. |

### Optional Docker build isolation

To run project dependency installs, preview builds, and verification commands inside a local Linux Docker container while keeping Chromium and your coding agent on the host, build the preview image once:

```sh
docker build -f "$APP/packaging/container/Dockerfile" -t agentic-design-preview:3 "$APP"
```

Then select **Docker only** in Studio or set `"execution": "container"` in `.agentic-design/project.json`.

### Data directory and clean upgrades

All private service state lives under `DESIGN_HOME` (default `~/.local/share/agentic-design`). Set the same private `DESIGN_HOME` for your CLI and host listeners to isolate profiles cleanly.

Before replacing an installation:
1. Stop running host listeners and run `design stop` (an older running service stays active until stopped).
2. Reinstall globally via npm or unpack a new archive into a fresh directory.
3. Run `design setup` so Playwright Chromium matches the new release.

Removing an installation leaves your `DESIGN_HOME` data directory untouched.

### See and free disk space

```sh
# Space per category and per design
design storage

# Show what can be rebuilt or is stored twice, then ask before removing it
design prune

# Show what one design owns, then ask before deleting it permanently
design delete TASK_ID
```

- **`design prune`** removes build caches, finished working copies that match a saved revision, the sources and previews of builds that were replaced, and leftovers of interrupted work. It stores identical files once. Every revision keeps its source, preview, evidence and delivery record. A working copy that no saved revision contains in full is kept and listed.
- **`design delete`** removes the design with its revisions, previews, evidence and delivery records. The checkout does not change, and patches the design applied stay in it, but `design undo` can no longer revert them. A project started with `design new` or imported into the data directory is deleted with its last design, so export it first if you need it. Exports and downloads stay.
- Both wait up to 30 seconds for running requests and builds, then stop with the reason. A folder without a design record may be the only copy of something, so `design storage` lists its size and nothing removes it.

---

## Agent tools

Register a local stdio MCP server in any trusted coding agent using the absolute path to `design` as the command and `mcp` as its sole argument (or run `design connect mcp` for copy-ready snippets). Only connect trusted local agents, because MCP can read tasks and evidence in the active profile.

**Core agent loop over MCP:**
1. Find and read the task with `design_task_list` and `design_task_get`.
2. Submit or reply to requests with `design_feedback_submit` using a stable `requestId`, then reserve candidate directories with `design_round_reserve` and the returned `eventId`.
3. Edit each reserved directory, build previews with `design_preview_build`, visually inspect the returned PNG, and record findings via `design_review_record`. For a bound host task, pass the active `claimId` on reserve, build, and review calls.
4. For any additional operation, call `design_call` with `{"operation":"task.get","input":{"taskId":"TASK_ID"}}` (enforces the exact same schemas as named tools).

Trust grants, browser pairing, agent handoff confirmation, and destination checkout writes are intentionally excluded from MCP and require Studio or the private CLI. For automatic canvas-to-agent routing, see the [host connection guide](../adapters/hosts/README.md).

---

## Headless SDK and full workspace

The `$APP/sdk/` directory ships a framework-independent ESM TypeScript client (`index.js` + `.d.ts`) that adds zero UI dependencies to target projects.

### Drive a task from Node.js

Save this script as `feedback.mjs` next to `sdk/` and pipe a fresh one-use task link into it with `design url TASK_ID | node feedback.mjs` (keep the same `requestId` when retrying):

```js
import { readFileSync } from 'node:fs'
import { DesignClient } from './sdk/index.js'

const url = new URL(readFileSync(0, 'utf8').trim())
const code = new URLSearchParams(url.hash.slice(1)).get('pair')
const response = await fetch(url.origin + '/api/workspace.pair', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ code }),
})
if (!response.ok) throw new Error('Request a new pairing link')
const client = new DesignClient(url.origin, (await response.json()).token)

const [task] = await client.tasks()
const revision = task.revisions.find(item => item.label === '1d' && !item.superseded)
if (revision) {
  const receipt = await client.submit(task.id, {
    requestId: 'keep-footer-1d',
    text: 'Keep the footer of 1d',
    references: [{ revisionId: revision.id, region: 'footer', role: 'constraint' }],
  })
  console.log(receipt.id)
}
```

### Embed the full workspace in a web host

On your trusted host backend, request a fresh one-use embed URL scoped to the task and exact host origin:

```sh
design call workspace.embed '{"taskId":"TASK_ID","origin":"https://host.example"}'
```

Keep service credentials on the backend, keep pairing links out of logs, serve the workspace on a separate origin, and mount it in a container with an explicit height (see [EmbeddedWorkspace.jsx](../examples/embedded-react/EmbeddedWorkspace.jsx) for a complete React example):

```js
import { embedWorkspace } from '/sdk/index.js'

const workspace = embedWorkspace(document.querySelector('#workspace'), url, {
  onEvent: ({ type, taskId }) => console.log(type, taskId),
})
workspace.focus()
```

- **Events:** `agentic-design/ready`, `agentic-design/task`, and `agentic-design/error` (scoped to the paired task, validating sender window, origin, and task ID).
- **Controls:** `workspace.navigate()` returns to the paired task; `workspace.navigate(freshUrl)` switches tasks or reconnects; `workspace.dispose()` cleans up on unmount. Preview frames never receive service credentials.

### Embed the comparison or the feedback panel alone

A host with its own conversation can show only the comparison, and add the feedback panel when it needs it. Request one link per tool, with `"tool":"comparison"` or `"tool":"feedback"`:

```sh
design call workspace.embed '{"taskId":"TASK_ID","origin":"https://host.example","tool":"comparison"}'
```

The two tools do not know each other. The host passes the selected design from one to the other (see [SeparateTools.jsx](../examples/embedded-react/SeparateTools.jsx) for React):

```js
import { embedComparison, embedFeedback } from '/sdk/index.js'

const viewer = embedComparison(document.querySelector('#designs'), comparisonUrl, {
  onSelect: design => panel.select(design),
})
const panel = embedFeedback(document.querySelector('#feedback'), feedbackUrl, {
  onSelect: design => viewer.select(design),
})
```

- **Selection:** `onSelect` reports the design that the reviewer selected: `revisionId`, `label` (such as `1d`) and, if known, the saved image, region and view. `select(design)` shows a design, waits until the tool is ready and is repeated after a reconnect to the same task. It does not call `onSelect` of that tool.
- **Feedback keeps its revision:** if the source changes while the reviewer writes, the message still refers to the design that was on the screen, shown as "1d · earlier".
- **Events and controls** are the same as for the full workspace.
- **Permissions:** `tool` selects what the frame shows. It is not a smaller permission: the session behind each link can do on this task what the full workspace can do.
- **Only in the full workspace:** states, exports, approval of a design, and recovered archives.

---

## Install from an archive

Each [GitHub release](https://github.com/schlessera/agentic-design/releases) ships standalone `.tar.gz` archives containing the exact same native binary and runtime modules. Unpack the archive matching your OS and CPU, then run the installer targeting a new directory outside the extracted folder (leaves shell profiles and host configs untouched):

```sh
node install.mjs "$HOME/.local/agentic-design"
export APP="$HOME/.local/agentic-design/runtime"
export PATH="$HOME/.local/agentic-design:$PATH"
design setup
design --help
```

Keep the `design` executable next to `runtime/`. On Linux, make sure Playwright Chromium's system libraries are installed too.

---

## Build from source

Requires npm, stable Rust with Cargo and `rust-docs`, a C compiler, and `tar`. From the repository root:

```sh
npm ci
npm run package
npm run package:npm:smoke
```

This builds the standalone `.tar.gz`, the shared npm CLI, and your local platform's native npm package under `target/package/` (pass `-- path/to/output` to both commands for a custom output directory) and runs isolated smoke tests verifying the binary byte for byte, global install, `npx`, missing-binary diagnostics, and MCP without starting a model session.

- Repeat archive smoke check alone: `node scripts/package-smoke.ts /absolute/path/to/archive.tar.gz` (trusted local builds only).
- Include full Playwright Chromium captures, canvas interaction, restart recovery, and export checks (requires Chromium and Python 3.9+): `DESIGN_PACKAGE_BROWSER=1 npm run package` (or `DESIGN_PACKAGE_BROWSER=1 npm run package:smoke` against an existing archive, and `DESIGN_PACKAGE_BROWSER=1 npm run package:npm:smoke` for npm).

---

## Native macOS release check

<details>
<summary><strong>Run full macOS validation script (maintainers)</strong></summary>

<br>

Use a fresh source checkout on an Intel or Apple Silicon Mac with Xcode Command Line Tools, native Node.js 22.18+ and npm, stable Rust with Cargo, and Python 3.9+.

```sh
bash scripts/mac-check.sh
```

To include the scripted Brain Kit pilot and Docker container tests (requires Bun `1.4.4`, a trusted disposable Brain Kit checkout at `211bacc269cc864a5d32c57a52d5d903e2f08c66`, and the local Docker preview image):

```sh
DESIGN_CONTAINER_TESTS=1 bash scripts/mac-check.sh "$BRAIN_KIT" --trust
```

Outputs `report.txt`, `check.log`, the unsigned archive, and `SHA256SUMS` under `target/mac-check.*/` (plus private pilot evidence under `.local-tools/`). Uses offline fixtures and no live model access; omitted Docker or Brain Kit checks are marked pending.

</details>

## Native WSL2 release check

<details>
<summary><strong>Run two-phase WSL2 validation script (maintainers)</strong></summary>

<br>

Use a fresh source checkout on the WSL2 Linux filesystem with the Linux build prerequisites above, plus Edge and Node.js 22.18+ (`node.exe`) on the Windows side using existing interop and localhost forwarding.

Phase 1 (omitting arguments uses two static alternatives and leaves Brain Kit pending):

```sh
npm ci
npx playwright install chromium
node scripts/wsl-check.cjs "$BRAIN_KIT" --trust
```

Keep the printed `target/wsl-check.XXXXXX` directory and checkout in place, restart the WSL2 distribution, then run Phase 2 from the same source root:

```sh
node scripts/wsl-check.cjs resume target/wsl-check.XXXXXX
```

Phase 2 verifies distribution restart recovery, pairs a fresh Windows browser with the saved task, confirms feedback appears exactly once on the same revision, and writes `result.json`. Uses offline host fixtures with no live model. On Linux, pass `--rehearse` before the arguments in both phases to rehearse service recovery against a local archive and Linux Chromium.

</details>

---

Licensed under the [Apache License 2.0](../LICENSE). See `THIRD_PARTY_NOTICES.txt`, `rust-library.html`, and included dependency license files for third-party notices.
