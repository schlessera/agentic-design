# Agentic Design installation

Build and use each archive on a compatible OS, CPU architecture and system
library version. Use the Linux build inside WSL2. Keep the installation,
project, CLI and agent in the same Linux distribution, preferably on its
Linux filesystem. macOS requires its own build. Release targets are x64
and arm64 on macOS and glibc Linux. For Windows use WSL2. Both installation
methods need Node.js 22.18+ and Git. Rust is only needed to build from source.

## Install from npm

Run these commands to install the CLI, install Playwright
Chromium and print a private link to the project chooser.

```sh
npm install --global @schlessera/agentic-design
design setup
design studio
```

For occasional use, run `npx @schlessera/agentic-design setup` once and
`npx @schlessera/agentic-design` to print the link. The launcher selects an
exact-version native package through npm optional dependencies. If the
binary is missing, reinstall with `--include=optional`. There is no
postinstall download, compiler step or service startup during installation.
Use `design --version` to see the release and `export APP="$(design runtime)"`
to locate installed files. npm worker and adapter entry points use `.js`.

## Agent onboarding

Run `design init` in the target checkout. Without a global install, use
`npx @schlessera/agentic-design init` and replace `design` in subsequent
commands with `npx @schlessera/agentic-design`. The wizard detects local
tools, frameworks and explorers without executing the project's code.
It offers Chromium setup if needed. Review the proposed files with `d`
and type `yes` to apply, or cancel to keep your checkout unchanged.

```sh
design init --agents t3,claude --mode auto --feedback t3 --dry-run
design init --agents t3,claude --mode auto --feedback t3 --yes
design doctor
design connect t3
```

The second command accepts the selected setup without prompting. It does
not start any model turns. Use `--setup` to include the Chromium download.
The [connection guide](https://github.com/schlessera/agentic-design/blob/main/adapters/hosts/README.md#guided-connection)
explains sign-in and optional automatic delivery. Running a listener or
attaching a task can start paid turns. Keep browser links private.

| Choice | Effect |
| --- | --- |
| `--agents codex,t3,claude,pi,other` | Choose one or more hosts. Codex, T3 and other agents use `.agents/skills` and `AGENTS.md`. Claude Code uses `.claude/skills` and `CLAUDE.md`. Pi uses `.pi/skills` or shares `.agents/skills` in mixed setups. |
| `--skills design,explore,review,refine,deliver` | Choose individual workflows, `all` (default) or `none` for instructions only. Reload agent instructions after setup. |
| `--mode manual` | Request design work explicitly. This is the default for a fresh setup. Existing project mandates still apply. |
| `--mode auto` | Ask the agent to inspect UI changes. This depends on the agent following the installed instructions. |
| `--mode required` | Require up-to-date review for delivery through Agentic Design in this project. External Git operations remain independent. |
| `--feedback manual`, `t3` or `pi` | Choose on-demand pickup or a preferred foreground connection. Run `design connect` to start it, or add `--connect` to init. |

Project setup uses the Git root or current directory. Commit the selected
skills, instruction files, `.agentic-design/project.json` and
`.agentic-design/onboarding.json` together if you want to share them.
The onboarding record tracks selections, hashes and settings to restore.
Credentials, listener sessions and personal paths stay out of project files.
Re-run `init` to change your selection. Opening a task and installing
instructions are independent. Existing sessions retain their own authority.

Use `--global` for personal defaults. Global setup manages files under
your home directory, including `~/.agentic-design/onboarding.json`, and
uses the same `DESIGN_HOME` for personal settings on subsequent runs.
Project settings take precedence. Agents with custom instruction locations
can load the generated workflow directly. For a generic global setup use
`~/.agents/AGENTS.md`.

### Check, update or remove

- `design doctor --json` checks Chromium, local tools, managed files and
  listener status. An error produces a nonzero exit. Warnings include
  optional setup and disconnected listeners. It does not sign in to a host.
- After upgrading the CLI, run `design update --dry-run` and `design update`
  to refresh the saved selection from the installed release.
- Stop listeners with Ctrl+C. `design uninstall` removes managed skills
  and instruction blocks and restores prior settings. It preserves tasks,
  unrelated files and separately registered MCP servers. Add `--global`
  to manage personal setup. Remove a global npm install separately with
  `npm uninstall --global @schlessera/agentic-design`.
- If a managed file or block was edited, save your edits separately
  and restore the managed content before updating or removing it.
  Edited content is never silently overwritten. No files are staged.

## Build from source

Use npm, stable Rust with Cargo and rust-docs, a C compiler and tar. From the
repository root run

```sh
npm ci
npm run package
npm run package:npm:smoke
```

The build produces a standalone `.tar.gz`, the shared npm CLI and the local
platform's native npm package under `target/package/`. An optional
directory argument changes the output location. The build extracts the
archive and tests a fresh installation with an isolated home, including
the CLI, service, web files, static starter, adapter, SDK and MCP. To repeat
that check run `node scripts/package-smoke.ts /absolute/path/to/archive.tar.gz`.
Only run this on trusted local builds. The smoke check never installs browsers
or starts a model session. With Playwright Chromium already installed and
Python 3.9+ available, run `DESIGN_PACKAGE_BROWSER=1 npm run package` for
a clean-install browser run. It builds and inspects a static example,
interacts with the installed canvas, restarts the service and verifies
exports. Use `DESIGN_PACKAGE_BROWSER=1 npm run package:smoke` to repeat
against the existing archive. The npm smoke test serves the generated
packages from a temporary loopback registry and checks global installation,
`npx`, the missing-binary diagnostic and MCP. It checks the Rust binary
against the archive byte for byte. Set `DESIGN_PACKAGE_BROWSER=1` for
Chromium captures. For a custom directory pass `-- path/to/output` to both
`npm run package` and `npm run package:npm:smoke`.

## Install from an archive

Use Node.js 22.18+ and Git on the destination. Extract the archive and run the
installer from the unpacked directory. Choose a new directory outside the
archive. The installer leaves shell profiles and host configuration unchanged.

```sh
node install.mjs "$HOME/.local/agentic-design"
export APP="$HOME/.local/agentic-design/runtime"
export PATH="$HOME/.local/agentic-design:$PATH"
design --help
```

Keep `design` next to `runtime/`. The release includes the runtime modules.
For previews, captures and exports, install Chromium for the included
Playwright version. On Linux, provide the browser's system libraries too.
ZIP import, session export and HTML prototypes require Python 3.9 or newer.

```sh
design setup
```

## Run and upgrade

Use `design studio` to print a private link to the project chooser, or
`design discover .` to inspect a checkout before authorizing a build.
Project builds need their own package manager and may download dependencies.
For Docker-only builds, first run the following command using a local
Linux Docker engine.

```sh
docker build -f "$APP/packaging/container/Dockerfile" -t agentic-design-preview:1 "$APP"
```

Select Docker in the chooser or set `"execution":"container"` in
`.agentic-design/project.json` to require it. The browser runs on the host.
Only authorize code from a checkout you trust. Native execution has your
operating system permissions. From a trusted checkout run

```sh
design open . --trust
design browser TASK_ID
```

To start without Git, use `design new static --trust`. The available
starters are `static`, `react`, `react-ui-sdk`, `vue` and `vue-ui-sdk`.

Replace `TASK_ID` with the returned ID. Use `design url TASK_ID` to open a
fresh private pairing link in another browser. For WSL2, try the link in a
Windows browser with localhost forwarding enabled. A browser without the
managed capture binding cannot capture a live tile.

Set the same private `DESIGN_HOME` directory for the CLI and host to isolate
state. It defaults to `~/.local/share/agentic-design`. Stop listeners and run
`design stop` before switching installations. An older or incompatible
service stays running until you explicitly stop it. Install a new archive
in a fresh directory or repeat the global npm installation. Run
`design setup` again to match the new Playwright version. Removing an
installation leaves the separate data directory in place.

## Agent tools

Configure a local stdio MCP server with the absolute path to `design` as
the command and `mcp` as its only argument. Only connect a trusted
local agent, since it can read tasks and evidence in the selected profile.
The listener instructions in `$APP/adapters/hosts/README.md` also work
with `APP` and `PATH` set as above. The listener routes feedback to a coding
session. MCP lets an agent operate on existing tasks.

Start with `design_task_list` and `design_task_get`. Use a stable request ID
with `design_feedback_submit`, then `design_round_reserve` with the event ID.
Edit each reserved directory and call `design_preview_build`. Inspect the PNG
before `design_review_record`. For a bound host task include its current
`claimId` when reserving, building and reviewing. `design_call` takes an operation name and an input
object, for example `{"operation":"task.get","input":{"taskId":"TASK_ID"}}`.
It enforces the same schemas as the named tools. Grant trust, pair a browser,
confirm agent changes and authorize destination writes outside MCP.

## Headless SDK and full workspace

The `$APP/sdk/` directory is a standalone ESM package with TypeScript
declarations. Import `index.js` directly or serve that directory on your host
as `/sdk/`. It requires no UI framework. Save this example as `feedback.mjs`
beside the SDK directory. In trusted Node code, use a fresh paired session for
one task. Run `design url TASK_ID | node feedback.mjs` to send the request
if 1d exists. Keep the same request ID when retrying the same feedback.

```js
import {readFileSync} from 'node:fs'
import {DesignClient} from './sdk/index.js'

const url = new URL(readFileSync(0,'utf8').trim())
const code = new URLSearchParams(url.hash.slice(1)).get('pair')
const response = await fetch(url.origin + '/api/workspace.pair', {
  method:'POST', headers:{'content-type':'application/json'},
  body:JSON.stringify({code}),
})
if (!response.ok) throw new Error('Request a new pairing link')
const client = new DesignClient(url.origin, (await response.json()).token)
const [task] = await client.tasks()
const revision = task.revisions.find(item => item.label === '1d' && !item.superseded)
if (revision) {
  const receipt = await client.submit(task.id, {
    requestId:'keep-footer-1d', text:'Keep the footer of 1d',
    references:[{revisionId:revision.id, region:'footer', role:'constraint'}],
  })
  console.log(receipt.id)
}
```

For an embedded workspace, have the trusted host backend authorize the task
and exact host origin. Run `design call workspace.embed -` there with JSON
like `{"taskId":"TASK_ID","origin":"https://host.example"}`. Return the fresh
`url` privately to that host. Keep service credentials on the backend, keep
pairing links out of logs and use a separate origin for the workspace. In
the browser, mount into a container with a defined height.

```js
import {embedWorkspace} from '/sdk/index.js'
const workspace = embedWorkspace(document.querySelector('#workspace'), url, {
  onEvent: ({type, taskId}) => console.log(type, taskId),
})
workspace.focus()
```

The host receives `agentic-design/ready`, `agentic-design/task` and
`agentic-design/error` events scoped to the paired task. Call
`workspace.navigate()` to revisit the paired task. Supply a fresh link to
`workspace.navigate(url)` to change tasks or reconnect. Call
`workspace.dispose()` on unmount. Host and workspace validate the sender
window, origin and task ID. Preview frames get no service credentials.

Agentic Design is licensed under Apache-2.0. See `LICENSE`,
`THIRD_PARTY_NOTICES.txt`, `rust-library.html` and the included dependency
license files.

## Native macOS release check

Use a fresh source checkout on an Intel or Apple Silicon Mac with Xcode
Command Line Tools, native Node.js 22.18+ and npm, stable Rust with Cargo,
and Python 3.9+. Run from a native shell with network access for dependencies
and Playwright Chromium.

```sh
bash scripts/mac-check.sh
```

The runner installs dependencies, tests recovery, cancellation and process
cleanup with temporary and persistent offline host fixtures, and builds an
unsigned archive and npm packages. It checks both installation paths, browser interaction,
exports, concurrent startup, private file permissions and reconnection
after a local interruption. Results stay in the printed
`target/mac-check.*/` directory with `report.txt`, `check.log`, the native
archive and `SHA256SUMS`. A failed phase returns a nonzero exit code.

For the full local pilot, install Bun 1.4.4 and supply a trusted disposable
Brain Kit checkout at `211bacc269cc864a5d32c57a52d5d903e2f08c66`. Add
`DESIGN_CONTAINER_TESTS=1` when the local Linux Docker engine and preview
image described above are available.

```sh
DESIGN_CONTAINER_TESTS=1 bash scripts/mac-check.sh "$BRAIN_KIT" --trust
```

The pilot runs scripted edits through the installed CLI, compares the
checkout and index before and after, and prints its private evidence path
under `.local-tools/`. Keep the working copies private. The report marks
omitted Docker and Brain Kit checks pending. No live model access is used.

## Native WSL2 release check

Use a fresh source checkout on the WSL2 Linux filesystem with the Linux
build prerequisites above. The Windows side needs Edge and Node.js 22.18+
available as `node.exe` from WSL. This check uses existing Windows interop
and localhost forwarding. It changes no host settings and never restarts
the distribution.

For the full check, use Bun 1.4.4 and a trusted disposable Brain Kit checkout
at `211bacc269cc864a5d32c57a52d5d903e2f08c66`. Run from the source root
inside WSL2.

```sh
npm ci
npx playwright install chromium
node scripts/wsl-check.cjs "$BRAIN_KIT" --trust
```

The runner tests npm and archive installations, cancellation and recovery,
and runs the scripted Brain Kit pilot. Windows Edge interacts with the six
live previews, submits feedback on **1d** and closes. The runner stops the
service and prints the command for phase two. Omitting both arguments
uses two static alternatives and leaves the Brain Kit check pending.

Keep the private test directory and checkout in place. Once an operator
has restarted the distribution, return to the same source root and use
the printed command, which has this form.

```sh
node scripts/wsl-check.cjs resume target/wsl-check.XXXXXX
```

The second phase checks that the distribution restarted, pairs a new
Windows browser with the saved task and verifies that the same feedback
appears exactly once on the same revision. The results are in
`result.json` in the private test directory. Both phases use offline
host fixtures and require no live model. On Linux, `--rehearse` before
the arguments in each phase uses an existing local release archive and
Linux Chromium. A rehearsal checks service recovery only.
