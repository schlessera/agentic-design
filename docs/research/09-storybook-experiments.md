# What a real Storybook can prove

Research notes from 13 December 2026. All experiments used disposable, manually authored fixtures outside this project. The workspace contains research only. No product, agent adapter or editor was built. These observations concern small examples, with no claims about performance or supported releases.

## What changes a decision

**F1 — A design variant can be very cheap.** For a supported prop change we could use a Storybook preview URL, then express the choice as a native story. There was no need to change the component. This is worth offering when comparing content, state or an existing prop such as density.

**F2 — A successful interaction check can hide a visual change elsewhere.** A responsive layout edit affected an older story whose source and behavior stayed the same. A reviewer needs to see other affected uses before accepting a change to shared code. This also applies when two designs look identical in the selected viewport.

**F3 — Agent control has several layers.** Storybook identified the story. The browser could operate the actual switch. UI SDK exposed a component-specific action on a separate fixture. Each answered a different question about state. A generic product command that assumes every layer can permanently save the change would be misleading.

## Experiment E1 · Temporary preview to native story

**Question.** Can a local agent see the same simple variant a human can review, then leave maintainable source behind?

**Setup.** Node 26.13.0, TypeScript 6.0.3 in strict mode with library type checks skipped, React and React DOM 19.3.1, Vite 8.4.2, Storybook and React/Vite and Docs packages 11.0.5, UI SDK core and React 0.1.0-beta.25, Playwright 1.66.0, Chromium 160.0.8195.19 on Linux. No remote model or paid service. The production builds ran locally. Browser requests for the test origin were fulfilled from the generated static files. This exercised the actual iframe bundle, without testing deployment, network policy or a live addon.

| Step | Procedure | Observed result |
| --- | --- | --- |
| E1a | Make a React preference row from the package's real Switch and SwitchThumb. Use a label prop and bind an enabled boolean to the initial checked state. Set the story title to Settings/Preference, add an Autodocs tag, and export a Weekly case with the text “Weekly digest” and enabled false. Build with React docgen explicitly disabled. | Static index v5 included one docs entry and one story. The story included the import path, component path and export name. Its ID was `settings-preference--weekly`. No prop schema appeared in this entry. |
| E1b | Open the direct story iframe. Find the switch by role and accessible name, inspect its checked state, focus it and press Space. Open the same ID with `&args=enabled:true;label:Daily+digest` and repeat. | Weekly started off and switched on. The override read “Daily digest”, started on and switched off. No component edits were involved. |
| E1c | Append one typed CSF object export named Daily with the same label and enabled true. Run the TypeScript check and rebuild. Resolve the new story through the index and repeat the two earlier cases and the new case. | Both checks and all five browser cases across the two builds passed. The index retained Weekly and added `settings-preference--daily`. The Daily story opened in the intended state without URL args. The original component's SHA-256 stayed `cb0b09974066173fbb4452b3604ff2b63284451b85eb206f2aa7901eaeca75a1`. |

**Boundary.** The fixture used a fresh navigation and an uncontrolled default value. It says nothing about patching a mounted control, replaying application data, serializing callbacks, or preserving user-entered state on a hot reload. The author wrote the story. This experiment did not automate story generation. A story-only change leaves the production preference untouched.

## Experiment E2 · Real component, responsive layout and affected uses

**Question.** If the desired appearance needs new component code, can the same implementation be tested in both contexts, and what could a review miss?

Keep both existing stories. Add an optional detail line associated with the control using a React-generated ID. Style the shared row horizontally with the label above the switch below 400 CSS pixels. Add a WithDetail story and import the same component into a small Vite app entry point with matching inputs. Build both outputs and run the TypeScript check. Resolve the story by export name from the rebuilt index. In the two outputs check the actual control rectangle, label position, referenced hint text, horizontal overflow, initial state and keyboard operation.

| Case | Storybook result | App result |
| --- | --- | --- |
| E2a · 360 px wide | Label above switch, control 40 × 24 CSS px, associated hint present, no horizontal overflow, Space switched on → off | Same observations |
| E2b · 1280 px wide | Label and switch on one row, control 40 × 24 CSS px, associated hint present, no horizontal overflow, Space switched on → off | Same observations |
| E2c · Existing Daily and Weekly at both widths | IDs still resolved, both original names and initial states correct, no new hint | The app entry exercised only the new case |
| E2d · Reopen Weekly at 360 px in old and new builds | The original minimally styled control moved from (131, 28) to (16, 41) and resized from 16 × 6 to 40 × 24. Its name and off state remained identical. | No earlier app entry was built |

**Interpretation.** E2d was a deliberate consequence of editing shared markup and CSS. It is a useful diagnostic whether that consequence is desirable or accidental. A comparison should distinguish the intended design, a second use affected by the implementation, and any untested uses. For a single-context change, compare a local composition or scoped style with a shared default change. Show which files and stories each option affects.

**Limits.** The starting control had minimal styling. Its dimensions are local observations, unsuitable as universal thresholds. The CSS added here was global to the preference component. No pixel equivalence, visual quality, accessibility conformance, production routing, server rendering, or behavior across browsers was established. Vite warned that bundling could discard UI SDK's `use client` directives. Both builds were client-side, so React Server Component compatibility remains open.

## Independent cross-checks

| Ref | Evidence from the research team | What it adds |
| --- | --- | --- |
| E3 | [Storybook capability probe](02-storybook.md) | Local MCP discovery and docs, real rendering, an args override, and static hosting below a nested path. The default development configuration returned 404 for raw manifest JSON despite usable component docs through MCP. |
| E4 | [UI SDK bridge probe](03-starters-and-ui-sdk.md) | A Toggle worked through Space and its advertised setPressed action. A generic press action was rejected. An agent should inspect available actions per component and check the resulting state. |
| E5 | [Git application probe](05-editing-and-code.md) | A disjoint text edit survived a three-way application. Overlapping edits produced a conflict. A later [working tree experiment](05-editing-and-code.md#capturing-work-in-progress) preserved staged and unstaged edits in a small fixture. Concurrent agent writes during capture still need testing. |

## Experiment E6 · What Storybook already saves

In the separate React/Vite 11.0.5 fixture from E3, a browser test changed a string label in the native manager Controls. **Save changes to story** changed only the existing Primary export’s literal label. **Create new story with these settings** appended a SavedFromControls object with the edited label and left Primary intact. The UI confirmed both writes. The story index acquired the new ID. On a freshly built static copy under a nested URL, the same control could still change the rendered label. Both persistence buttons were absent and the source checksum stayed unchanged. [Upstream manager conditions](https://github.com/storybookjs/storybook/blob/39f4bc277953987b315f9d9552149503d0b4ebab/code/core/src/controls/components/ControlsPanel.tsx#L108-L114)

That evidence covers a simple object story in the manager. It does not establish a public, headless mutation API, CSF Next editing or a production UI change. The independent design product would need to preserve the same repository conventions and prove the selected change in an actual consumer. See [Brain Kit observations](11-brain-kit.md#observed-in-a-disposable-public-snapshot) for the real 10.6.0 baseline.

## Next questions for a real project

- **T1** — Can a selected screen keep its actual router, providers, data mocks, fonts and theming in a story, in the app, and after reopening the design? Try a portal and a network-dependent empty state.
- **T2** — Can a human and two different coding agents independently derive the same affected files and review the same screen states, with one agent limited to text? A useful test includes a deliberately stale starting revision.
- **T3** — Can a reviewer accept an instance-only change without taking a shared default edit or another variant's work? Check the staged index, separate uncommitted changes, unrelated files and both old and new uses.
- **T4** — Can a second renderer repeat E1 and E2 without a React-only assumption in the saved design? A Vue or Svelte consumer with slots will test a different composition model.

Reference behavior is documented in [Storybook args](https://storybook.js.org/docs/writing-stories/args), [CSF](https://storybook.js.org/docs/writing-stories/csf), [Storybook embedding](https://storybook.js.org/docs/sharing/embed), [UI SDK source at the tested release](https://github.com/vercel-labs/ui/tree/7213cd402c7b42982bacd6d87ee654f97788a92f) and [Playwright role queries](https://playwright.dev/docs/locators#locate-by-role).
