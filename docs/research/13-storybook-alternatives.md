# Storybook alternatives for an agent-driven workspace

Research and disposable experiments, 13 December 2026. Updated 14 December after [Q28 · O3](README.md#storybook-and-histoire). Storybook and Histoire are both first-release requirements. Q27 selects temporary Storybook when neither explorer is present. No product integration was built.

**Keep each project’s native explorer.** Histoire’s SDK let an external page control two independent previews, inspect a live button and pick an element by position. Its local MCP tools returned a screenshot and an accessibility snapshot for a named variant. Brain Kit keeps its existing CSF Next stories in Storybook. No story conversion is necessary for either project.

The most useful distinction is between **opening a known example**, **inspecting the instance a person is using** and **reproducing a workflow through the application**. We saw different answers for the same button depending on which of those questions the agent asked.

## What I would use

| Ref | Situation | Recommendation and tradeoff |
| --- | --- | --- |
| R1 | Brain Kit or another repository with Storybook | Keep its existing configuration, component stories, providers and tests. Brain Kit already has [2,327 stories, two tested themes and an MCP endpoint](11-brain-kit.md#observed-in-a-disposable-public-snapshot). Retain those IDs and interaction checks. Use app fixtures for behavior the story cannot prove. |
| R2 | A supported project with no explorer | Use a separate run directory for temporary Storybook, fixtures and dependencies. Carry over the project’s actual bundler settings. This creates a direct path to native stories if the user later accepts permanent integration. We verified basic isolation for React and Vue. |
| R3 | A Vite project that already uses Histoire | Use its native stories and variants. Its SDK can inspect a mounted preview and its MCP tools can check a fresh render. Verify the installed beta versions and available capabilities. |
| R4 | An attachment journey spanning selection, markup, confirmation and retry | Use the project’s real app with repeatable sample data to check navigation and retained state. Let a reviewer open individual steps directly and follow an entire row. Playwright can exercise those transitions. A standalone gallery needs explicit code for routing, providers and resetting state. |
| R5 | An agent needs a starting example for an unfamiliar React component | DesignBench’s CLI found exports and generated fixtures. It left required props and providers for the caller. Treat it as a reference for discovery and preview generation. Its single-file promotion covers only part of the app, story and test patch. |

For detailed alternatives, see [component explorers](14-component-explorers.md), [tools for coding agents](15-agent-tooling-alternatives.md) and [browser runners and app routes](16-browser-test-alternatives.md).

## One component, four ways to exercise it

**Setup.** Two small disposable apps had no explorer installed. One used React 19.3.1 and the other Vue 3.5.47. Each rendered a Bookmark button using its own framework’s [UI SDK Toggle](https://ui-sdk.dev/), a local boolean initialized from a `saved` input, a text status and an aliased stylesheet. Below 500 CSS pixels the status moves under the button. Explorers imported the actual application component. Each harness exposed UI SDK’s agent bridge for inspection. The two apps ran without that extra instrumentation.

**Common check.** Start from Saved and Unsaved at 390 and 1280 CSS pixels. Find Bookmark by role and accessible name. Assert the initial pressed state and computed layout direction. Press Space, verify the state changed, inspect the UI SDK snapshot, call the advertised `setPressed` action and verify the original status and pressed state returned. The apps themselves were checked from their default Unsaved state through the keyboard step and resulting status at both widths.

| Ref | Tool | React | Vue | How the agent found or opened a case |
| --- | --- | --- | --- | --- |
| E1 | [Storybook 11.0.5](https://storybook.js.org/docs/sharing/embed) | 4/4 | 4/4 | Two CSF object exports produced two IDs in `index.json`. Direct iframe URLs opened both. The index included a path back to the component. |
| E2 | [Histoire 1.0.0-beta.6](https://github.com/histoire-dev/histoire/blob/7d19d22/docs/guide/mcp.md) | 4/4 | 4/4 | One native story with two explicit variant IDs in `histoire.json`. The built sandbox rendered each. Use the supported SDK or capture tools for readiness and inspection. |
| E3 | [Playwright Test 1.66.0 gallery](https://playwright.dev/docs/test-components) | 4/4 | Untried | The built-in `mount` fixture opened a Vite gallery. We supplied the ID map, React root and mount and unmount hooks. Our gallery had no public story index or direct links. |
| E4 | [Vitest Browser Mode 5.1.2](https://vitest.dev/guide/browser/) | 4/4 | Untried | A React test mounted the same component. Default `vitest list --json` returned one unevaluated name expression for our loop. Adding `--no-static-parse` returned all four concrete cases. These names address test runs. |
| E5 | Application builds | 2/2 | 2/2 | Opened the app entry, checked its default view and toggled the real control at both widths. |

**Count.** E1, E2, E3 and E5 make 24 Playwright cases. A separate paired Storybook test brought the Playwright run to **25/25**. E4 ran separately and passed **4/4** in Vitest. The SDK and MCP probes below were separate checks. The counts measure the behaviors exercised. They do not rank the products or establish visual quality.

## What Histoire adds for an agent

**F1 · Control from an external canvas.** In a static React build, enable embedding and create two [SDK sessions](https://github.com/histoire-dev/histoire/blob/7d19d22/docs/reference/sdk.md) with separate persistence keys. Connect, list stories, select a target, mount a preview and await its ready signal. The rendered viewports measured 390 and 720 px. Changing the first session’s declared input and resetting it updated only that preview. The fixture keyed the component by this input to apply changed initial values. Both previews could then show the same variant with different local button states. Disposing both sessions removed all child frames.

**F2 · A reproducible difference between input and outcome.** After Space on the phone, the status read Saved and the UI SDK bridge reported `pressed: true`. The Histoire variant still correctly reported its initial input `saved: false`. Resetting that unchanged input left the internal React state intact. Switching away and back recreated the initial state. With inspection explicitly enabled, `inspect.dom` returned the live button’s `aria-pressed="true"`, dimensions and revision. `inspect.pick` returned a matching selector. Component ownership lookup was unavailable for this React fixture. A selection can still give a useful visual reference without a guaranteed source location.

**F3 · Headless review.** We initialized `histoire mcp` over standard input and output and found 14 tools. The first list request returned `PROJECT_STARTING`. Once ready, the catalog returned the two IDs and a revision. We resolved the Saved preview, requested accessibility inspection and a screenshot, and read each operation to completion. The snapshot contained a pressed Bookmark button and Saved status. The PNG fetched through the returned MCP resource measured 390 × 800 and 5,332 bytes. Its SHA-256 matched the response. A preview request using a deliberately obsolete revision returned `STALE_REVISION`. The test tool advertised its missing Vitest dependencies. We did not exercise it.

**F4 · Fresh renders and live feedback.** Histoire’s [MCP inspection](https://github.com/histoire-dev/histoire/blob/7d19d22/docs/guide/mcp.md) launches a fresh preview. A request to critique “what I just did” needs the exact mounted frame, the SDK or a recorded replay. The optional [Devframe adapter](https://github.com/histoire-dev/histoire/blob/7d19d22/docs/guide/devframe.md) documents authenticated live access. Histoire also documents [ACP threads and canvas comments](https://github.com/histoire-dev/histoire/blob/7d19d22/docs/guide/ui-agents.md) with an agent session per thread. Neither path was tested. Neither establishes continuation of the original T3 Code task with its permissions.

**F5 · What Storybook already covers.** Two direct Storybook frames at the same widths opened the same story. A Space press affected only one, navigating that frame back to its URL reset it, and an args URL override set the other to Saved. A parent page plus two Storybook iframes produced three browser frames. The Histoire SDK host plus two sessions produced seven, including bridge and sandbox frames. These are counts for different embedding paths. Measure memory and responsiveness with real stories before deciding how many tiles can stay live. Storybook’s [local MCP tools](02-storybook.md#mcp-agent-workflows-and-compatibility) include useful discovery and testing capabilities. The direct iframe check used Playwright to inspect live state.

## What isolation required

- **I1 · Work outside the checkout.** Give each harness its own sibling directory, dependencies, config, fixtures and output. Import the app’s component from there. After building baseline apps, remove write permission on both target trees, including installed dependencies, while running the final preview builds and checks as a non-root user. The before and after hashes of all regular file contents and path inventories matched. This checks incidental writes in our fixtures. It does not sandbox arbitrary project code.
- **I2 · Bring the project configuration.** The first React Storybook build failed to resolve `@app/palette.css`. Sharing the target’s aliases and deduplicating the renderer fixed it. With Vue, the first build emitted a story index but failed to parse the single-file component until we included the Vite Vue plugin. Require a working render before reporting support.
- **I3 · Verify development and static paths separately.** Histoire’s static React build worked, while its initial MCP preview failed with `PREVIEW_NOT_READY` and a React story context error. Excluding `@histoire/plugin-react` from Vite dependency optimization in the temporary config resolved the failure here. We repeated the checks with the target read-only. The install used core, React or Vue plugin and browser SDK where applicable pinned to beta.6. Several transitive Histoire packages resolved to beta.7. npm’s latest React plugin required beta.7 while core still listed beta.6. Preserve a tested lockfile.

**Reproduction context.** Linux, Node 26.13.0, npm 11.20.0, Vite 8.4.2, Chromium 160.0.8195.19, Playwright 1.66.0, UI SDK core and framework packages 0.1.0-beta.25, TypeScript 6.0.3 for Storybook. We supplied local Chromium shared libraries. Run the app and gallery builds with `vite build`, the explorer builds with `storybook build` and `histoire build`, then open the outputs with Playwright request interception from local files. Vitest used its own browser provider. The MCP check used Histoire’s local development runtime. Fixtures were manually authored and disposable. The experiments did not test automatic fixture generation, authenticated application routes, hot reload under concurrent edits, cross-origin embedding, a full design round or either coding host.

## How to check first-release parity

Run the same design brief in all four combinations of React and Vue with Storybook and Histoire. Use a picker with a theme provider and a popup rendered outside the picker, then a multi-step attachment flow. Repeat from both the canvas and a coding agent, including an unattended run. These are proposed checks for [D27 and D28](README.md#storybook-and-histoire).

For React, check that the resulting patch preserves the provider, callback and portal behavior. For Vue, exercise a single-file component with a named slot, an emitted event and a teleported popup. In each project, confirm that selecting a value updates the real caller and closing the popup returns focus to the trigger. Run these checks independently for each explorer.

| Ref | User outcome | Storybook | Histoire |
| --- | --- | --- | --- |
| P1 | Find and reopen a functional state by name | Resolve the story ID and its args, globals and viewport. Preserve existing CSF conventions. | Resolve the story and variant IDs with their state, settings and viewport. Preserve the project’s variant definitions. |
| P2 | Compare the current UI with live alternatives and refer to a specific step | Identify the active preview frame and verify the resulting UI after interaction. | Identify the mounted SDK session and inspect the rendered UI. Label fresh MCP renders separately. |
| P3 | Lock a direction and refine a case in place | Reuse or update the relevant named story. Keep theme and width combinations as cases. | Reuse or update the relevant named variant. Keep theme and width combinations as cases. |
| P4 | Review and land a native patch | Build the updated app and Storybook. Run the relevant story interactions and app tests. | Build the updated app and Histoire. Run the relevant variant interactions and app tests. |

In Histoire, a native variant can represent a functional state, such as a picker with no available choices. A design label such as `2b` identifies an exploratory direction that can contain many such states. Keep these identities separate so trying five directions leaves the project’s permanent catalog intact.

- **A1** Can an agent identify the exact live step, inspect a user’s unsaved change and reproduce it after reopening? Verify the result against the app.
- **A2** Can it compare five directions and a baseline without state leaking between them? Measure startup, refresh, memory, failed fixtures and the amount of project-specific setup.
- **A3** Can it produce the intended app and test patch, with optional permanent explorer integration, without creating a second maintained representation of the design?

The experiments above verified small pieces of P1 and P2. Full design rounds, native patch generation and end-to-end equivalence across the two explorers remain unverified. Histoire’s beta dependencies make version-specific checks particularly important.
