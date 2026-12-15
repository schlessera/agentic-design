<img src="assets/icon.svg" width="64" height="64" alt="">

# Agentic Design

Use your coding agent to explore real UI alternatives, compare them on a local canvas and turn a chosen direction into a reviewable patch. The workspace runs the project's components, stories and screens. Give feedback in words or point to a region. Each reference keeps its revision and observed state.

**0.1.0 · Local release candidate** · [Apache-2.0](LICENSE) · [Install a package](packaging/README.md) · [Connect an agent](adapters/hosts/README.md) · [Automation](docs/automation.md) · [Release checks](docs/milestones.md)

The installer has been exercised on Linux x64 and WSL2, including a Windows Edge session that recovered after restarting the service. [Native macOS validation](packaging/README.md#native-macos-release-check) and [recovery after restarting the WSL2 distribution](packaging/README.md#native-wsl2-release-check) remain pending. The local workspace can run independently of a model provider. Generating new designs requires a coding agent.

## Install a release

The first public packages are pending. To try the current version, [start from source](#start-from-source) or [build a local archive](packaging/README.md#build-from-source).

Once published, use Node.js 22.18+ and npm on macOS or glibc Linux, including WSL2. npm installs the prebuilt Rust CLI for your CPU. Run setup once to install Playwright Chromium, then open the private link printed by the second command.

```sh
npx @schlessera/agentic-design setup
npx @schlessera/agentic-design
```

For regular use, install the `design` command with `npm install --global @schlessera/agentic-design`. Run `design setup` and `design studio`. Each [GitHub release](https://github.com/schlessera/agentic-design/releases) also offers a [standalone archive](packaging/README.md#install-from-an-archive) with the same binary.

## Start from source

Use stable Rust with Cargo, a C compiler, Git, Node.js 22.18+ and npm. ZIP imports, project exports and private sessions also need Python 3.9+. Install any system libraries required by Playwright Chromium and the package manager used by your project.

```sh
npm ci
npx playwright install chromium
npm run build
cargo build --locked
export APP="$PWD"
export PATH="$APP/target/debug:$PATH"
design studio
```

Open the printed private link. Choose **Open checkout** to discover React or Vue packages, Storybook stories and Histoire variants before running project code. Choose a package and example when discovery is ambiguous. A temporary Storybook can render components from supported projects without installing an explorer in the checkout.

Choose **Start from scratch** for HTML, React, Vue, either framework with [UI SDK](https://ui-sdk.dev/), or a trusted Git template. There is no Current tile by default. You can also disable Current for a new feature in an existing checkout. Personal defaults live in `$DESIGN_HOME/settings.json`, for example `{"newProject":{"starter":"react-ui-sdk","explorer":"storybook","execution":"native"}}`.

The CLI offers the same starting points. Choose the command for your project.

```sh
design discover /path/to/checkout
design open /path/to/checkout --trust '{"brief":"Explore a clearer model picker","count":5}'
design new react-ui-sdk --trust '{"name":"Journal","brief":"Design the saved pages view","count":5,"options":{"explorer":"storybook"}}'
```

Use the returned task ID with `design browser TASK_ID` for a managed Chromium window with exact frame captures. `design url TASK_ID` prints a fresh one-use link. Pairing links expire in five minutes and should stay private. A browser without the capture binding can use live previews, but cannot take exact frame captures. A replay is identified separately.

## Explore, choose and deliver

1. **A1** Connect the coding task. With Pi running in the project through the [extension](adapters/hosts/README.md#pi-terminal), use `/design-attach TASK_ID`. With Codex in T3 Code, use the [T3 listener](adapters/hosts/README.md#codex-in-t3-code). The canvas can also launch a temporary Pi session after confirmation. A connected host can spend model access. Without a listener, requests stay in the task inbox for a CLI or MCP agent.
2. **A2** Ask for five directions. Try the same menu, viewport and theme across Current and **1a–1e**. Turn sync off for independent interactions. Choose **Ask only** for advice without using a round. Give feedback such as “Keep the header of 1b and the footer of 1d. Show three variations.” Select exact captures when the transient state matters. Use `design compare TASK_ID 2` for labeled captures and a link to the second round.
3. **A3** Lock a part or a whole direction on the canvas or with `design lock TASK_ID 2b`. Have the agent inventory the states and edge cases. Refine them in place. The previous revision stays available. A checkout change triggers a fresh comparison while the task is open. Refreshed results need another review before locking or delivery.
4. **A4** Review the design diff alongside the full feature. Have the agent run project checks against the replayed patch. `design apply TASK_ID PATCH_ID` displays the diff and asks for confirmation. `design undo TASK_ID PATCH_ID` checks the destination again. The coding agent can use its own authorized delivery tools. Commit, PR and merge permissions come from the original coding task.

For unattended work, delegate the choice in the task. The [project policy](docs/automation.md) can require user confirmation. To confirm from the terminal, use `design confirm TASK_ID decision.set '{"decision":"agent"}'`. Use `"reviewer"` to reserve the next choice. Delegation cannot authorize checkout writes. Use `design resume TASK_ID` or **Choose another agent** to review and confirm a replacement for a disconnected session.

A locked standalone project can be downloaded as a source ZIP. **Adapt to a checkout** opens a linked task for the target project. Apply and verify its patch with project checks at the destination before switching. Reverting the implementation keeps the checkout active and the original available.

## Start from a running example

The optional [development inspector](sdk/inspector.ts) adds **Inspect** and **Design this** inside a Storybook preview, Histoire sandbox or app. Load it in the frame that renders the component. This Vite example assumes the packaged SDK is available at `/sdk/` on a private development host. Supply a function that obtains a fresh one-use task URL from your trusted local integration. Keep pairing codes and service credentials out of application bundles.

```js
if (import.meta.env.DEV) {
  const { installDesignTools, designURL } = await import('/sdk/inspector.js')
  const dispose = installDesignTools({
    async launch(selection) {
      const link = await freshWorkspaceURL()
      window.location.assign(designURL(link, selection))
    }
  })
  import.meta.hot?.dispose(dispose)
}
```

For custom controls, supply `story`, `variant`, `controls` or `theme` callbacks. The workspace attempts to restore the example, viewport, scalar inputs and supported interactions. A missing equivalent stays unverified. See the [browser examples](tests/explorers-browser.test.ts).

For a project with no explorer, use temporary Storybook first. To propose permanent setup, run `node "$APP/adapters/explorers/adopt.ts" RESERVED_DIR` on an editable reservation after agreeing to the change. Review the configuration and new story in the patch. When Docker is required and a lockfile must change, prepare the setup and lockfile together in a project container. The helper stops before writing in that case.

## Agent interface

Run `design mcp` as a local stdio MCP server, or use `design call OPERATION -` with JSON on stdin. The [TypeScript SDK and full workspace embed](packaging/README.md#headless-sdk-and-full-workspace) share this service. The [React host example](examples/embedded-react/EmbeddedWorkspace.jsx) embeds the Vue workspace. Target applications need no workspace framework dependency.

| Step | Service operations | Agent action |
| --- | --- | --- |
| A5 | `task.get`, `feedback.submit`, `evidence.read`, `feedback.reply` | Read the brief and exact references. Use a stable `requestId` for retries. For advice alone, submit with `ask: true` and reply with `eventId` and `text`. |
| A6 | `round.reserve` | Pass `taskId` and `eventId`. Edit each returned slot's private `dir`. A retry returns the same slots. |
| A7 | `preview.build`, `review.record` | Build each `revisionId`. Inspect the PNG and diff. Record `observationId` and `note`, plus `screenObservationId` and `screenNote` for the screen. For defects before reveal, record `passed: false`, repeat the reservation, fix the returned copy and review the new build. |
| A8 | `direction.lock`, `state.inventory`, `state.capture`, `state.review` | Respect who holds the choice. Review the locked revision against its actual stories and callers. Check gaps before delivery. |
| A9 | `patch.prepare`, `patch.verify`, `patch.inspect` | Pass `taskId`, `revisionId` and the prepared `patchId` to verification. Supply authorized project checks as argument arrays in `commands`. Inspect before retrying an interrupted write. |

Include the active listener's `claimId` on bound tasks. Run `design --help` for operations. See the [Brain Kit driver](scripts/brain-kit-v1.ts) and [delivery checks](tests/delivery-record.test.ts) for working calls. MCP omits trust grants, host controls and checkout write approvals. Use the private CLI for verification commands.

`delivery.record` can propose Markdown rationale or produce unsigned CI evidence. `design ci -` takes `checkout`, `repository`, protected `base` and submitted `head` commit IDs, plus an optional external `record`. By default it reads committed evidence from `.agentic-design/review.json`. Rules come from the protected base's `.agentic-design/ci.json`. The [CI fixture](tests/delivery-ci.test.ts) shows how the verifier checks the proposed merge and reports missing or stale cases. Reviewer identity is self-reported.

## Local execution and storage

**Only run trusted projects.** Native builds run with your OS permissions and network access. The service copies tracked and non-ignored working files, including uncommitted changes. Keep secrets out of those inputs. For Docker-only builds and project checks, build the local image and select Docker in the workspace or use `"execution":"container"` in the task or project settings.

```sh
docker build -f packaging/container/Dockerfile -t agentic-design-preview:1 .
```

A missing engine or image leaves isolated work retryable. Chromium and the agent still run on the host. The service starts on loopback and uses a separate `*.localhost` origin per preview. For an existing secure development tunnel, run `design serve PORT` in the foreground on the checkout machine and forward that same loopback port. Browser and preview origins must remain distinct. Stop listeners before `design stop`.

Use the same private `DESIGN_HOME` outside the target checkout for the CLI and host. It defaults to `~/.local/share/agentic-design`. For an independent backup, pause edits and run `design call service.backup '{"path":"/absolute/new/directory"}'`. Inspect it by starting the CLI with the restored directory as `DESIGN_HOME`. Back up external Git checkouts separately.

Export PNG, PDF or a single interactive HTML ZIP from the canvas. Serve the extracted HTML over local HTTP. Use `design call session.export '{"taskId":"TASK_ID"}'` for a private transfer containing sources, evidence and feedback. **Import** in Studio accepts a session ZIP and matching checkout, or just a ZIP for standalone work. Use **Claude Design archive** for a trusted HTML file or ZIP. Recovered pages are read-only and report missing assets and unsupported material.

The archive importer keeps the original files and prepares a separate preview copy. **Find a page** opens one interactive page at a time. The importer supplies local copies of the matching React, React DOM, Babel and Lucide scripts for supported Claude Design pages. Offline inspection reports other external dependencies, including fonts, which can affect appearance. Interactive previews run trusted project code. These checks covered a standalone HTML export and two 141-page ZIP exports from one project. They do not establish compatibility with every export format.

## Verification

```sh
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
npm run typecheck
npm test
DESIGN_PACKAGE_BROWSER=1 npm run package
DESIGN_PACKAGE_BROWSER=1 npm run package:npm:smoke
```

Build the debug CLI before the Node tests. Pi tests use offline fixtures and skip if Pi is absent. T3 tests use a local MCP fixture. Set `DESIGN_EXPLORER_TESTS=1` for framework builds, `DESIGN_CONTAINER_TESTS=1` for the Docker image and `DESIGN_REACT_EMBED_TESTS=1` after packaging for the React host. Some integration tests need cached npm dependencies. See the [release guide](packaging/release.md) for cross-platform builds and publication.

With Bun 1.4.4 and a trusted disposable [Brain Kit checkout at 211bacc](https://github.com/schlessera/brain-kit/tree/211bacc269cc864a5d32c57a52d5d903e2f08c66), run `npm run pilot:v1 -- "$BRAIN_KIT" --trust`. The exercise builds six live previews, combines references, locks **2b** and checks states. It uses scripted edits and real browser checks. Inspect the private report and captures under `.local-tools/native-v1-*`.

[Product specification](docs/product-spec.md) · [Architecture](docs/architecture.md) · [Research and decisions](docs/research/README.md)
