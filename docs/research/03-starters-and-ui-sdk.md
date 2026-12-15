# Starters, design systems, and UI SDK

Evidence checked 2026-12-13. The support matrix distinguishes proposed product coverage from independently observed package or framework compatibility. The [follow-up comparison](13-storybook-alternatives.md#one-component-four-ways-to-exercise-it) adds React and Vue checks in both Storybook and Histoire.

## Recommendations for discussion

- **D1** Use the project's Git checkout, lockfile, component source, tokens, assets and stories as the durable record. Persist a versioned catalog beside it to identify reusable components and map design controls to source. Generate edits against the original framework and show their diff before publishing.
- **D2** The first project is [Brain Kit](11-brain-kit.md) with its existing kit. Under [D27 and D28](README.md#storybook-and-histoire), exercise UI SDK in separate React and Vue projects with each explorer. Next.js with a shadcn registry item is another candidate. Verify its App Router client and server boundaries in a production build before promising support. Each path needs acquisition, catalog, generation, interaction testing, save/reopen, source update and export. Discovery and preview can be evaluated independently.
- **D3** Treat UI SDK as a first-class library adapter and its browser bridge as a capability of supported previews. Implement ordinary DOM and accessibility-based inspection and user-event testing for every renderer and library. The project API owns files, stories, build runs and revisions. Any coding agent can invoke that API.
- **D4** Keep exact upstream versions, registry response digests and generated base snapshots. Propose dependency bumps and source replacements as separate changes with explicit conflicts. Test upgrades through the same stories and app integration as initial import.

## UI SDK at ui-sdk.dev

- **F1** The product is Vercel Labs' `vercel-labs/ui`, published as `@ui-sdk/core` and six framework packages. Core contains framework-free TypeScript behaviors, primitive definitions, state and testing helpers. The adapters render the primitives as each framework's native components or custom elements. This is a distinct package family from Vercel AI SDK's `ai` and `@ai-sdk/react`, which implement AI application and chat functionality. [UI SDK docs index](https://ui-sdk.dev/llms.txt) · [Tagged UI SDK source](https://github.com/vercel-labs/ui/tree/7213cd402c7b42982bacd6d87ee654f97788a92f) · [AI SDK source](https://github.com/vercel/ai)
- **F2** npm reported `0.1.0-beta.25` for all seven `@ui-sdk` packages. Every corresponding Git tag resolved to `7213cd402c7b42982bacd6d87ee654f97788a92f`. The package metadata and repository license say Apache-2.0. Pin core and the renderer together, including package integrity from the lockfile. Upgrade both together after regression tests. Packages ship installed-version Markdown, which is the authority for imports and prop signatures. [Tagged license](https://github.com/vercel-labs/ui/blob/7213cd402c7b42982bacd6d87ee654f97788a92f/LICENSE) · [Core npm metadata](https://registry.npmjs.org/@ui-sdk%2fcore/0.1.0-beta.25) · [React npm metadata](https://registry.npmjs.org/@ui-sdk%2freact/0.1.0-beta.25) · [Agent build docs](https://ui-sdk.dev/docs/agents/build-with-an-agent)
- **F3** The React adapter uses component-level imports such as `@ui-sdk/react/toggle`. Primitives handle interaction, focus, state and ARIA. Projects own composition and appearance. Existing styles, CSS variables and design tokens should win. Core ships optional `web.css` and `layer.css`. Document the stylesheet or Tailwind layer order in the workspace so app and Storybook load the same cascade. The Web Components docs also present hosted scripts for no-build use. An export that must be reproducible or work offline should bundle the pinned npm release. [React rendering docs](https://ui-sdk.dev/docs/react/llms.txt) · [Web Components guide](https://ui-sdk.dev/web.md)
- **F4** Each adapter's `/agent` entry exposes `createAgent()`. Its browser instance can snapshot registered components, query, subscribe and act on components. Test interactions through real user events as well. Action names, available arguments and mounted state depend on the component. The bridge's runtime refs belong to a page session, and remembered refs may be reused after unmount. An action batch can have partial effects. Some queries open closed sections and invoke change handling. Keep mutation and closed-section inspection behind an explicit preview capability. A story preview should use fixture data, its own runtime context and an allow policy. Resolve labels and validate arguments, then surface each step's result, including pending and ambiguous results. [Agent API and permissions](https://ui-sdk.dev/docs/agents/llms.txt)
- **F5** WebMCP registration uses the browser's `document.modelContext.registerTool` when available. It is an optional browser surface with its own `allow` callback, separate from a Storybook MCP endpoint or the product's agent API. The upstream benchmark compares UI SDK bridge operation with browser tool operation on a single settings task using one agent/model. It supports exploring the bridge and gives limited evidence about other apps, agents, design generation, visual fidelity or full migration. [WebMCP guide](https://ui-sdk.dev/docs/agents/connect-an-agent/webmcp) · [Upstream benchmark source](https://github.com/vercel-labs/ui/tree/7213cd402c7b42982bacd6d87ee654f97788a92f/benchmarks/agent)

### UI SDK framework compatibility

Every row uses core and the renderer at `0.1.0-beta.25`. Storybook framework availability is evidence for a candidate integration. It does not establish that the combination builds, documents and tests UI SDK components.

| Renderer | Published framework peer requirements | Explorer coverage and remaining checks |
| --- | --- | --- |
| [React](https://registry.npmjs.org/@ui-sdk%2freact/0.1.0-beta.25) | React and React DOM ≥19. React types ≥19.2.10 for TS. | [React/Vite Toggle verified](13-storybook-alternatives.md#one-component-four-ways-to-exercise-it) with Storybook and Histoire. Check Next.js client/server behavior and React/Webpack builds separately. |
| [Vue](https://registry.npmjs.org/@ui-sdk%2fvue/0.1.0-beta.25) | Vue ≥3.5. Nuxt, kit and schema are optional and have separate peer ranges. | [Vue 3/Vite Toggle verified](13-storybook-alternatives.md#one-component-four-ways-to-exercise-it) with Storybook and Histoire. Nuxt-specific composables, plugins and SSR need a separate fixture. |
| [Svelte](https://registry.npmjs.org/@ui-sdk%2fsvelte/0.1.0-beta.25) | Svelte ≥5.33. | Svelte/Vite and SvelteKit next. Verify Svelte-native story format, snippets, events, Vite integration and route seams. |
| [Web Components](https://registry.npmjs.org/@ui-sdk%2fweb/0.1.0-beta.25) | No external framework peer beyond core. | Web Components/Vite next. Verify registration, attributes versus properties, events, slots, CSS parts and custom-element metadata. |
| [Angular](https://registry.npmjs.org/@ui-sdk%2fangular/0.1.0-beta.25) | Angular core ^21 or ^22. | Official Angular and Angular/Vite paths exist. Select a pinned overlap and verify standalone imports, application configuration and DI before promising generated stories. |
| [Solid](https://registry.npmjs.org/@ui-sdk%2fsolid/0.1.0-beta.25) | Solid and `@solidjs/web` ^2.0.0. | The community `storybook-solidjs-vite@11.0.1` declares Solid 2-compatible peer ranges. Verify with a fixture and classify as assisted until renderer, docs and tests all pass. [Community npm metadata](https://registry.npmjs.org/storybook-solidjs-vite/11.0.1) |

[Storybook framework list](https://storybook.js.org/docs/get-started/frameworks) · [Next.js with Vite](https://storybook.js.org/docs/get-started/frameworks/nextjs-vite) · [Storybook React/Vite 11.0.5 metadata](https://registry.npmjs.org/@storybook%2freact-vite/11.0.5)

## Three ways to start a project

[Q30 · O3](README.md#starting-a-new-project) gives people and agents the same starting choices. The examples below are proposed checks. The experiments used manually prepared projects.

| Ref | Starting point | What to verify before exploring |
| --- | --- | --- |
| S1 | Pick a curated React starter with Storybook. | The pinned starter builds, its example story opens and the app renders the same theme and controls. |
| S2 | Ask the agent to combine Vue, UI SDK, CSS variables and Histoire. | Check compatible package versions, load the chosen styles and try a real control through the app and Histoire. Explain any incompatibility before substituting a requested library. |
| S3 | Use a team’s Git repository as a template for a new project. | Create a separate project from the selected revision. Preserve its components, tokens, design principles, architecture conventions and agent guidance where present. Verify the original template remains unchanged. |

For example, if the team template requires its own dialog wrapper around UI SDK, every exploration candidate should use that wrapper. The agent can vary the layout while checking keyboard dismissal and focus return in each direction. Record any deliberate change to that convention with the project’s other design decisions.

## Acquisition and support matrix

**Full** means a supported, pinned fixture can be imported, rendered in the app and its chosen explorer, inspected and edited through the agent API, exercised, reopened and exported in native source. **Assisted** means existing source and stories can be built if the supplied environment works, and the renderer reports supported and unresolved bindings. **Catalog** means structured discovery, metadata or assets can be read even when the code cannot execute. These are implementation targets.

| Source | Acquisition and source ownership | Target |
| --- | --- | --- |
| New app or starter repo | Record the selected starter version, resolved package versions or Git template revision. Preserve the toolchain, package manager, lockfile, license, scripts and any existing explorer. | First-class React and Vue support. Test Vite builds first. Next.js and Nuxt each need a separate app fixture. |
| Existing repo or uploaded tree | Detect workspaces, build target, Storybook or Histoire configuration, styles, assets and package aliases. Preserve route structure and file layout. Let the agent select an ambiguous package or target through explicit API input. | Full for validated React and Vue stacks with either explorer. Other renderers remain candidates. |
| UI SDK | Catalog package exports and local docs. Compose actual component entry points and use framework-specific bindings. Record primitive state and slot metadata only where verified. | Target full support for the React and Vue bindings. The toggle experiment covers one component on each. |
| Official shadcn registry, private compatible registries | Read `components.json`, resolve and stage registry dependencies, file targets, CSS, variables, fonts and npm dependencies, then run a pinned CLI on the staged workspace or apply a schema-validated plan. Installed components belong to the project. | Full for official React fixtures including supported style/base combinations. Assisted for arbitrary registry schemas, private auth, conventions and large blocks. |
| Other headless libraries | Use installed exports and docs. Curate bindings for actual compositions, such as Radix Dialog, Base UI Parts, Ark UI collections and React Aria Components. Add equivalent framework-specific packages such as Reka UI and Bits UI through the same contract. | Assisted from real source/CSF first. Full by named component and supported version once interaction and styling fixtures pass. |
| Styled React systems | Integrate package exports, provider, CSS or CSS-in-JS engine, theme and portal root. Candidate fixtures include Material UI, Chakra UI, Mantine, Ant Design, Carbon and Primer. Preserve CSS variables, package themes, provider scopes and supplied assets. | Assisted from existing stories/config first. Full for curated themes and variants by package. |
| Styled systems outside React | Use the native renderer and existing plugin/theme configuration. Candidate fixtures include Vuetify on Vue and Angular Material. Big desktop/web hybrid or unsupported custom compilers need a supplied build. | Assisted initially where a Storybook adapter runs. |
| Internal system or static Storybook | Import package source/declarations and documented themes from the repo. Use existing CSF and component metadata first. A static URL can supply a catalog and preview. | Full for supported editable source with build access. Catalog/preview for a published URL without its repository. |
| Tokens, assets or Figma-derived data | Import DTCG JSON, CSS custom properties, SVG, icons and fonts. Connect authenticated design exports when available. Use Code Connect mapping supplied by the owning project if accessible. | Full for supported token/asset formats. Assisted for mapping a design file to existing source. |

Licenses are properties of pinned artifacts. The observed `shadcn@4.24.1` CLI and `storybook@11.0.5` family are MIT. That does not determine the license of a private registry item, fonts, screenshots, example media or commercial components associated with an MIT package. Capture license and origin per input and keep notices with exports. When an artifact supplies no redistribution terms, record that and report the export dependency. [shadcn npm metadata](https://registry.npmjs.org/shadcn/4.24.1) · [Storybook npm metadata](https://registry.npmjs.org/storybook/11.0.5) · [shadcn registry schema](https://ui.shadcn.com/schema/registry-item.json) · [Material UI licensing](https://mui.com/x/introduction/licensing/) · [Figma Code Connect source](https://github.com/figma/code-connect)

Useful upstream interfaces for adapters include shadcn's `registry-item.json` dependency, destination and stylesheet fields and CLI `add --dry-run`, `--diff` and `--view`. The shadcn registry MCP supports discovery. Other useful interfaces include MUI’s theme provider, Chakra’s system provider, Ant Design’s `ConfigProvider` and the platform Custom Elements Manifest schema. Registry items can contain new routes, hooks, configs and environment variable names in addition to components. Persist the resolved response bytes, and never write credential values into generated files or agent output. Registry-specific MCP can speed discovery, but acquisition and export should work through the registry protocol and local Git. [shadcn CLI](https://ui.shadcn.com/docs/cli) · [Registry item reference](https://ui.shadcn.com/docs/registry/registry-item-json) · [Registry MCP](https://ui.shadcn.com/docs/registry/mcp) · [MUI theme](https://mui.com/material-ui/customization/theming/) · [Chakra customization](https://chakra-ui.com/docs/theming/customization/overview) · [Ant Design theme](https://ant.design/docs/react/customize-theme) · [Custom Elements Manifest schema](https://github.com/webcomponents/custom-elements-manifest)

## Adapter contract

Separate framework, library and token adapters so that a new library does not own framework generation and a new framework does not need to implement package acquisition. Put the same typed operations behind a CLI, API and optionally MCP. Return stable machine-readable results, evidence and diagnostics regardless of which agent calls them.

```ts
type Stage = "catalog" | "preview" | "generate" | "roundTrip" | "test"
type Revision = { commit: string; workspace: string; lockHash: string }
type SourcePin =
  | { kind: "git"; remote: string; sha: string; path?: string }
  | { kind: "npm"; name: string; version: string; integrity: string }
  | { kind: "registry"; url: string; item: string; digest: string }
  | { kind: "asset"; origin: string; digest: string; license?: string }

interface ComponentBinding {
  componentId: string
  source: SourcePin
  importPath: string
  exportName: string
  localSourcePath?: string
  storyIds: string[]
  propsSchema: JsonSchema             // editable, serializable subset only
  slots: SlotBinding[]                // composition, cardinality and allowed types
  fixtures: FixtureBinding[]          // native callbacks, services and class instances
  states: StateBinding[]              // props, story globals or interaction scenarios
  actions: ActionBinding[]            // typed args, scoped target and permissions
  tokenRefs: string[]
  evidence: Evidence[]                 // source ranges, docs or tested fixture
}

interface StarterAdapter {
  probe(tree: WorkspaceSnapshot): Promise<ProbeResult> // no installs or execution
  plan(input: AcquisitionRequest, revision: Revision): Promise<AcquisitionPlan>
  catalog(tree: WorkspaceSnapshot): Promise<Catalog>
  emit(input: DesignPatch, catalog: Catalog, revision: Revision): Promise<EditPlan>
  readBack(tree: WorkspaceSnapshot, previous: Catalog): Promise<ReconcileResult>
  verify(revision: Revision, targets: TestTarget[]): Promise<Verification>
}
```

- **A1** `probe` returns the concrete framework, renderer, builder, package manager and workspaces, stages available per target, provenance and blockers. `plan` lists pins, licensing, commands, working directories, network sources, affected paths and patch preconditions. Execute these inside disposable workspaces with scoped credentials, filesystem and network access. Validate file targets, package aliases and registry dependencies before writes. A successful application produces a new revision or a conflict with the original working tree intact.
- **A2** `catalog` joins native source, TypeScript or framework metadata, existing CSF stories, framework import alias resolution, package documentation, tokens and manually declared bindings. Unknown relationships remain unresolved. Treat docgen as a source of descriptions and candidate controls. Use explicit bindings for dynamic prop unions, render props, functions, runtime event values and children whose structure matters.
- **A3** `emit` returns a patch targeted at the expected revision, actual imports and changed files, a change summary, source ranges, affected story IDs and relevant tests. `readBack` reconciles generated ranges, known renames and hand edits with versioned catalog IDs. Preserve bodies outside managed regions and report any broken bindings. Return diagnostics such as `VERSION_CONFLICT`, `UNRESOLVED_SLOT`, `LOSSY_EDIT` and `UNSUPPORTED_BUILD` with the path and recovery input.
- **A4** `verify` reports app and Storybook build status, story IDs, expected checks, logs and output pointers. Cache by revision, toolchain, pins and test configuration. Run the same case after save, reopen, upgrade and export. Distinguish a passing dependency install, static build, interaction test and production app integration.

## Tokens, assets and generation

For a starter without a design system, [Q31](README.md#starting-a-new-project) pairs each candidate screen with a compact showcase. Render both from that candidate’s own source revision. If the agent combines a type scale from one direction with buttons from another, check that text fits at the new size and that focus indicators remain visible. After lock, reuse the chosen tokens and components in the app and its explorer. Preserve earlier rounds with their own definitions so references to them remain accurate.

Under [Q32](README.md#starting-a-new-project), turn the locked examples into a shared foundation using the project’s styling conventions. Define the type, color, spacing and sizing scales. Establish consistent treatment of states such as hover, keyboard focus, pressed and disabled where applicable. Build core controls from the selected library and exercise them in Storybook or Histoire. When a later feature needs a specialized control, check whether the existing library can supply its behavior before extending the component set.

Use DTCG 2025.10 token format when the source provides it and preserve typed values, groups, aliases, extensions and skipped transforms. Keep theme/mode resolution separate from the token definition. Validate missing references and cycles, then emit the CSS variables, theme object or framework adapter expected by the project. Keep units, color space and fallback semantics when representable. Store both original reference and effective value for previews. Retain the source CSS cascade, mode selector and provider boundaries. Styles derived from CSS-in-JS expressions or calc graphs can remain source-bound. Use Style Dictionary where its supported input and transforms fit a project's existing outputs. [DTCG format](https://www.designtokens.org/tr/2025.10/format/) · [DTCG resolver](https://www.designtokens.org/tr/2025.10/resolver/) · [Style Dictionary DTCG compatibility](https://styledictionary.com/info/dtcg/)

Keep images, icon sets and fonts in the project's expected pipeline with stable path, content digest, dimensions or font metadata where available, and provenance. Preserve binary originals if transforms are lossy. A story should load the same self-hosted fonts, CSS reset, theme and asset base path as its sibling app component. Design data imported from an external service supplies names and visual relationships. It needs a reviewed binding to a native component when code, token identity or variant semantics cannot be resolved from the source.

Generate native framework composition from the binding catalog. For example, a shadcn dialog should compose the project's existing dialog exports, while a UI SDK dialog should use the pinned renderer's published parts. A generic design document can reference semantic component IDs, slots, props and tokens. It should carry framework-native escapes with their source bindings. Assemble form, portal and router stories using deterministic fixtures and decorators rather than substituting fake DOM. Keep route/server integration behind the app's own build and test commands.

## Storybook and round trip

Reuse the existing `.storybook/main.*`, `preview.*`, package placement, build scripts and story conventions. When adding Storybook, pin a compatible framework/core/addon set and validate app and preview imports from the same package and source paths. Configure styles, theme globals, decorators, context/providers, router and API mocks, static directories and aliases. Use CSF and typed args for editable inputs, decorators for contextual fixtures, play functions for interaction scenarios and explicit custom controls where serialization is possible. [Storybook TypeScript](https://storybook.js.org/docs/writing-stories/typescript) · [Decorators](https://storybook.js.org/docs/writing-stories/decorators) · [Interaction testing](https://storybook.js.org/docs/writing-tests/interaction-testing) · [Static Storybook publishing](https://storybook.js.org/docs/sharing/publish-storybook)

Discover stories through Storybook's index and source, then retain explicit titles and export names when possible. Keep product catalog IDs distinct from Storybook IDs so an app or story rename can be reconciled. Use the preview iframe to inspect/select component instances and capture evidence keyed by story, theme, viewport and revision. Choose accessible roles, names and story fixture identifiers for assertions. Use the Storybook MCP addon where compatible for story/component discovery and tests, and expose equivalent workspace operations for clients without the addon. Storybook documents further requirements for its manifest and test tools. [Storybook MCP](https://storybook.js.org/docs/ai/mcp) · [MCP addon 11.0.5 package](https://registry.npmjs.org/@storybook%2faddon-mcp/11.0.5)

The round trip is source-backed. For a requested change, the agent resolves a known parameter to a source location or story arg, produces a localized diff, rebuilds and reconciles the catalog entry. A code change in the app can invalidate a binding, update downstream stories or become an explicit rename. Edits to unmanaged code remain hand-editable. Arbitrary conditionals and app-specific server/runtime logic stay as source-backed instances. Use a component-specific binding or edit native code when the design view cannot represent the expression. Static Storybook can render and help catalog a component, while source and build access are required to edit it.

Upgrades use the smallest applicable mechanism. Bump npm packages through the original package manager, validate peer versions and run tests. Registry items are vendored source. Keep the prior materialized item as the merge base and compute a three-way merge from that base, the local code and the new upstream item. Include dependencies, CSS, token deletions and file moves in the plan. Detect local/upstream conflicts and offer separate reviewable patches. Treat adding providers, tokens or global CSS as part of the diff. Reopen through the upgraded lockfile and catalog schema migration, and retain a reproducible pre-upgrade revision.

## Acceptance gates and limits

- **G1** From an empty checkout, provision pinned React/Vite with UI SDK and Next.js with a shadcn registry item. Repeat from an existing monorepo with one custom component, existing stories, aliases and theme. Verify a clean build with the original lockfile workflow, explicit reports for incompatible peers and identical results on repeated import.
- **G2** Exercise native app and Storybook for button, select, dialog, controlled input and a custom composite. Check keyboard, focus, overlays, reduced motion, accessibility names and two themes in meaningful viewports. On UI SDK, test snapshot, action, denied and ambiguous actions, hidden entries and unmount/remount. With other libraries, exercise equivalent scenarios through browser semantics.
- **G3** Generate a screen from registered components, alter a variant and a token, export Git/source and run the project's own toolchain independently. Reopen after hand-editing the component and renaming a story. Check preserved IDs, editable source, no duplicate library copies or orphaned CSS, and visible conflict reports when inference fails.
- **G4** Upgrade one dependency pair and one source-registry item with modified local files. Verify reversible plan, correct three-way conflict, asset and license provenance, theme/token resolution, static Storybook, pass/fail logs and continued portability. Exercise current and prior support pins.
- **G5** Run the same plan/render/edit/test/export operations through CLI and a documented programmatic client with distinct agents. Check that results stand on their own through the versioned schemas, without upstream Claude skill installation or WebMCP. Include a negative fixture for invalid token references or an unsupported framework bridge.

Renderer availability establishes browser preview potential. A component that needs an app server, authenticated backend, proprietary compiler, non-web runtime, external font license or remote shader/assets still needs these inputs under its own deployment and redistribution terms. Handle app-specific build seams explicitly. Type metadata and Storybook Controls describe only part of arbitrary user code. Fidelity for undocumented components, unsupported variants and external design files is only as good as the supplied fixtures, assets and bindings. An imported package's test coverage and a successful Storybook build do not establish native app behavior, integration fidelity or an accessible design.

## Observed fixture

In a temporary npm workspace on Node 26.13.0, installed `@ui-sdk/core` and `@ui-sdk/react` at `0.1.0-beta.25`, React/React DOM 19.3.1, Storybook/`@storybook/react-vite` 11.0.5 and Vite 8.4.2. A CSF story imported a local Bookmark component that rendered `Toggle` from `@ui-sdk/react/toggle`. The Storybook preview imported `@ui-sdk/core/web.css` and initialized `createAgent()` from `@ui-sdk/react/agent`. The static build succeeded and emitted `design-bookmark--default` in the version-5 story index, with the original story and component paths. The initial peer resolution installed TypeScript 7.0.2. Storybook's build warned that this setup lacks the compiler API for Controls/docs prop extraction and suggested a TypeScript 6 side-by-side installation for TS7 projects. Pin TypeScript and docgen behavior in support fixtures independently of static build success. Vite also reported client directives and Storybook bundle size warnings. [Storybook TypeScript 7 guidance](https://storybook.js.org/docs/configure/integration/typescript#typescript-7)

Playwright 1.66.0 against cached Chromium headless shell build 1243 opened the statically served `iframe.html` story. The Bookmark control began with `aria-pressed="false"`. Focusing it and pressing Space changed that to `true`. The bridge snapshot returned `component: "toggle"`, `pressed: true`, and `actions: ["setPressed"]`. An attempted `press` returned a step error. Calling the advertised `setPressed` with `[false]` returned success and changed `aria-pressed` to `false`. This was a browser fixture for one component. It did not exercise the Storybook MCP addon, Controls extraction, Next.js, shadcn or any other renderer.
