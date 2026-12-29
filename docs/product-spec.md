# Agentic Design · Product specification

**Behavioral specification · Updated for 0.10.0** · [README](../README.md) · [Architecture](architecture.md) · [Private central Studio](../packaging/server.md) · [Milestones](milestones.md) · [Decision record](research/README.md#what-you-chose) · [Brain Kit walkthrough](research/brain-kit-walkthrough.html)

Ask a coding agent for five ways to improve a screen. Try them side by side, tell the agent which parts work, then choose a direction. The same task carries the design through edge cases, application code, stories, and tests. Nobody has to paste a design into an issue or notify another agent to start implementation.

Start from an existing checkout or a brief alone. Work entirely on the canvas, entirely in a coding conversation, or move between them. Delegate decisions when useful and come back to inspect the result. By default, Agentic Design uses your coding agent's own model access and can move between agents and vision-capable models.

> **Status (`0.10.0`):** The workflows `W1` to `W7` are implemented for the first-release scope, together with the private central Studio, workers and server builds of `LT1`. This document states what the product should do. The acceptance checks (`AC01` to `AC73`) are the criteria and not a list of results. An automated test that covers a check has its number in the test name. The table below lists where the current release does less than this text or does it in another way. The remaining goals are `LT2` to `LT4` in the [milestones](milestones.md#later-releases).

**Follow the core loop** · [W1 Explore](#w1--explore-a-real-feature) → [W2 Combine](#w2--combine-ideas-and-lock-a-direction) → [W3 Complete states](#w3--complete-the-states) → [W4 Review code](#w4--review-and-land-usable-code)

**Other workflows** · [W5 Delegate](#w5--delegate-the-design) · [W6 Start from scratch](#w6--start-without-a-repository) · [W7 Return or work in parallel](#w7--return-to-a-feature-or-work-in-parallel)

**Reference** · [Compatibility](#proving-equivalent-support) · [Embedding](#embedding-agentic-design) · [Dogfooding](#using-agentic-design-on-itself) · [Where decisions interact](#where-decisions-interact) · [Open decisions](#open-decisions)

<p align="center">
  <img src="../assets/readme/workflow-loop.svg" width="100%" alt="Agentic Design four-stage workflow loop: Explore in Round 1, Combine in Round 2, Lock 2b and complete every state on Canvas 2, then verify and land one Git patch">
</p>

## Scope

| Ref | Commitment |
| --- | --- |
| P1 · Product | Build an independent, open-source design workspace under [Apache-2.0](research/README.md#distribution). Use standalone Claude Design as the experience reference and incorporate useful newer capabilities. Use [existing projects](research/10-existing-projects.md) for research. Direct manipulation of design content is excluded. D1, D4, D67 |
| P2 · First workflow | Explore live alternatives in a real checkout and deliver usable code. [Brain Kit](research/11-brain-kit.md) is the external pilot. Its own components, stories, tests and conventions determine whether the result fits. D2, D5 |
| P3 · First-release commitments | The local web app and CLI run on **Linux, macOS and WSL2**. Support [remote development through an existing secure tunnel](architecture.md#remote-development). Support existing checkouts with [optional integration](automation.md#optional-repository-setup) and persistent [standalone projects](#w6--start-without-a-repository). Start with configurable starters, compatible framework and library combinations or Git templates. Adapt standalone designs to existing repositories. Use an existing coding agent for interactive and unattended work from either entry point. Offer persistent and temporary host connections. Test Codex in T3 Code and Pi independently. Ship the [framework-independent TypeScript SDK and embeddable full workspace](#embedding-agentic-design). Support React and Vue with **both** Storybook and Histoire. Include [structural reference capture](research/README.md#visual-inspiration), portable sessions, standalone Claude Design archive recovery, PNG and PDF exports and runnable HTML prototypes. D2–D6, D22, D27–D31, D33, D36, D48–D52, D69–D74, D83–D84, D90–D93 |
| P4 · Later releases | Add optional direct model APIs with full authorized coding and Git delivery, self-hosted collaboration with local execution, individually embeddable design tools, presentation authoring and editable PowerPoint exports. D2–D3, D64, D68–D69, D71, D73, D83–D84 |
| P5 · Further discovery | Full replacement includes broader design-system onboarding, additional import and export formats and sharing. Partner destinations and release placement for these capabilities remain open. See the [parity inventory](research/01-claude-design.md#parity-and-acceptance-matrix) and [output research](research/07-portability-and-outputs.md). |

**Pilot success.** A reviewer can say “keep the footer of 1d” in either entry point and later trace that choice to the running Brain Kit app, its story and its test. The team can apply the proposed patch to the stated starting point, reproduce the behavior below and verify that unrelated work is untouched. The same task can finish unattended within its permissions. A scripted walkthrough or a passing baseline alone leaves this outcome unproven.

## Where the current release differs

| Ref | Specified | In the current release |
| --- | --- | --- |
| G1 · Automatic design | Every user-visible change invokes the workspace (W5) | Instructions in the project tell the agent to do this. The service cannot force an agent, and `integration.status` says so. A project mandate is enforced at delivery and in CI |
| G2 · Git authority | A task can commit, push, open a pull request and merge (AC17, AC70) | The service prepares, verifies and applies patches. The connected agent does all Git work with its own tools and permissions. A task has the permissions `preview` and `review` only |
| G3 · Refresh | A source change rebuilds the open alternatives (D96) | This happens while the task is open in Studio, or when `task.refresh` is called |
| G4 · Spending ceiling | A capped task moves to a provider that can enforce the rest (AC44) | The service keeps the account and selects the provider. The built-in T3 Code and Pi connections cannot enforce a cap, so automatic delivery pauses on such a task |
| G5 · Later releases | Direct model APIs, individual design tools, presentations and PowerPoint (P4) | A host can embed the comparison and the feedback panel alone. The state gallery opens only in the full workspace. The rest is not built |

## What persists

| Ref | What the user can count on |
| --- | --- |
| M1 · Project | A runnable local project or a connected checkout supplies the code and design system. In a checkout, production source owns behavior and native stories describe reviewable examples. A preview can simulate an app state. The workspace identifies the simulation. |
| M2 · Feature session | The model picker, settings and attachment workflow each have a persistent conversation history and a pair of canvases. New tasks can discover the relevant session, inspect past decisions and reuse prior work. |
| M3 · Coding task | A task brings its own brief, working snapshot, agent, permissions, limits and decision maker. It records how design decisions were delegated. Multiple tasks can contribute to one feature. They can inspect one another’s work and explore independently. |
| M4 · Direction and revision | Each coding task starts at **1a** and keeps its numbering across agent changes and recovery. A short label such as **1b** refers to the current task. A refresh creates a new revision under the same label. Saved visual references preserve the original task, revision, comparison view, observed state and any named region or workflow step, even after reconciliation. Flag missing evidence and label replays. |
| M5 · State and case | A functional state such as **handoff unavailable** can have many cases. A case combines that state with inputs such as theme, viewport and device mode. The same case keeps its place and history when the design changes. |

**Designs stay until somebody deletes them.** Every revision keeps its source, live preview, captures, feedback and delivery record. There is no expiry date. A person can see how much space each design uses, remove what can be built again, or delete a design ([disk space](../packaging/README.md#see-and-free-disk-space)). Only build caches, diagnostic logs and old releases have fixed limits, which the [architecture](architecture.md#files-and-retention) lists.

**Exploration adds rounds. Refinement updates states in place.** A lock selects a direction for refinement. On either spatial canvas, users can pan, zoom, try controls and select a region to clarify a reference. These actions leave the authored design unchanged. The agent makes design changes in response to the conversation.

## W1 · Explore a real feature

> Make it obvious which model this chat uses and which changes apply only to the next message. Give me five directions.

Start in the coding task or open **Chrome/ModelPicker** on the canvas. The agent inspects the app code that opens the picker, its stories, tests and project conventions. From round one, the alternatives run with the project’s actual components, tokens and required libraries. Fixtures supply repeatable data and simulated responses. An explicit exploratory redesign can try other visual patterns while retaining required behavior. The agent explains and reconciles departures before integration.

Opening a checkout requires no Agentic Design configuration in the repository. Discover the existing tools and available agents. Offer shared configuration, agent instructions and automatic design hooks as an optional, reviewable setup from either entry point.

When browsing Storybook or Histoire, choose the optional [**Design this** action](architecture.md#launching-from-an-explorer) to open the dedicated workspace. Start with the selected story or variant, control values, theme, viewport and visible interaction state. If the picker was open and the workspace can only restore it closed, show that difference before comparing alternatives.

In the running development app, activate [inspection](architecture.md#launching-from-an-explorer), select a component or region and choose **Design this**. The workspace opens with the selection and surrounding screen as a reference. The same selection is available inside the workspace’s live app preview. You can point to the picker footer without activating its controls or changing the design. Tell the agent what you want to explore.

For the [Brain Kit example](research/README.md#canvas-1--explore-directions), the current picker stays pinned beside the active row. **1a** emphasizes a compact list, **1b** separates the chat model from one-message effort, **1c** puts a reminder beside Send, **1d** explains the consequence of switching backends and **1e** separates model and effort into two steps. The count and designs follow this brief.

The agent chooses the [initial view](architecture.md#component-and-screen-views) based on the brief. **Component** shows the picker in isolation through its story. **Screen** shows it in the surrounding composer. Switch the whole comparison at any time from the canvas or coding conversation. The same round, alternatives and feedback stay available. In **Component**, flag that **1c**’s reminder beside Send is visible only in **Screen**.

Before revealing each new alternative, the generating agent visually reviews the primary view. If the surrounding screen could change how the design fits, behaves or reads, the agent reviews **both views** before reveal. This decision applies separately to each alternative. A pending screen check for **1c** leaves other reviewed alternatives available. [Source refreshes](#w7--return-to-a-feature-or-work-in-parallel) can update an already visible design while its new review is pending.

Users and agents can supply images, screenshots, repository assets and URLs. Where permitted, capture a full page or a selected region with its URL, viewport and visual state. Inspect the DOM and computed styles for layout, typography and spacing. Link the reference to the direction it influenced and explain how the pattern fits the project’s components and constraints.

| Check | Exercise and observable outcome | Decisions |
| --- | --- | --- |
| AC01 · Starting point | Stage a heading, edit it again, add a relevant fixture and delete an obsolete file. All candidates and the baseline reflect the same on-disk inputs. Exploring leaves the checkout and staging area unchanged. | D2, D19, D39 |
| AC62 · Select in the app | Select the picker component in the workspace preview. In the running development app, inspect the open picker and select a region containing the handoff action. Open the workspace. Confirm the agent sees the region in context, the action never fires and selection alone changes no source. Repeat without component metadata and retain the visual reference. Exit inspection and verify normal interaction resumes. Check that the production build excludes the inspector. | D3, D4, D19, D74, D86 |
| AC51 · Progressive integration | Open an unconfigured Brain Kit checkout from each entry point. Discover the picker and available agents, decline setup and complete a round without changing files or staging. Then request integration, inspect the proposed changes and apply only the authorized selections. Reopen and verify the settings, preserved instructions and actual hook availability. | D2, D3, D6, D23, D39, D74 |
| AC02 · Progressive reveal | Reserve **1a–1e** immediately. Finish **1d** first. The generating agent inspects the render, corrects defects and rechecks it before revealing it in its own position. Pending and blocked slots remain visible. As other results arrive, focus, scroll and open controls stay in place. | D11, D17, D43 |
| AC03 · Distinct ideas | Each candidate tests a meaningful difference in hierarchy, composition or interaction. Initially show label, short title and intent. On request, explain the tradeoffs and recommend a direction without locking it. | D7, D14, D47 |
| AC04 · Matched comparison | Use the same data, state, viewport and theme. Select a model by keyboard. By default, equivalent actions follow across previews, even with reordered lists. Show unavailable choices or divergent steps. Disable sync and verify that one preview can change independently. | D4, D45 |
| AC63 · Switch comparison views | Ask first about picker row spacing, then separately about the reminder beside Send. Check that the agent starts with the relevant view for each brief. Switch the current UI and **1a–1e** together from the canvas and back through the agent. Preserve the round, revisions, theme, viewport and selected model. Flag any state that cannot transfer. Confirm feedback on **1c**’s reminder reopens the original screen even from the isolated story. | D3, D4, D8, D19, D45, D87 |
| AC64 · Review both views | Start in Component. Let **1a** change only row spacing and **1c** add the reminder beside Send. Withhold Screen evidence. Verify **1a** can appear after component review while **1c** waits. Switch views and confirm the missing review stays pending. Supply the correct screen render and review it before revealing **1c**. Lock **1a** and verify that completion now requires visual checks of both the picker story and the running composer. Repeat unattended. | D10, D11, D17, D19, D43, D87, D88 |
| AC05 · During generation | With **1b** and **1d** visible, praise the header of **1b**. The next round remembers it. In a separate run, ask to use it for the rest of this round. Only unfinished slots change. A late review of a superseded revision cannot release it. | D8, D43, D44 |
| AC06 · From scratch | Start a new screen in a checkout, then start a standalone project with no repository. Give only a brief. In both, fill the row with alternatives from **1a** without a baseline or default winner. In the standalone project, lock a direction, refine a state and close the workspace. Reopen through the other entry point and verify that the runnable design, both canvases and feedback survived without Git. | D2, D3, D48, D49 |
| AC46 · Structural capture | Capture an authorized page with an open picker and a region containing one row. Reopen both captures and verify the URL, viewport and visible state. Check the reported structure, font and spacing against the rendered DOM and computed styles. Trace the grouping pattern to **1b** and verify it uses project controls and tokens. Repeat with only a screenshot and distinguish inferred measurements from observed values. | D12, D13, D33, D70 |

## W2 · Combine ideas and lock a direction

> I like the header of 1b. Keep the footer of 1d. Show me a few ways to simplify the middle.

The header is a preference. The footer is a constraint. The agent resolves both references from the conversation, including the locked-chat scenario where the handoff footer exists. It generates complete alternatives in the row below. A compact header can evolve while the footer stays fixed. The same request should work without clicking either preview.

<p align="center">
  <img src="../assets/readme/workspace-explore.png" width="100%" alt="Explore Canvas showing Current UI alongside Round 2 alternatives 2a, locked 2b, and 2c with lineage curves and header/footer conversation references">
</p>

| Check | Exercise and observable outcome | Decisions |
| --- | --- | --- |
| AC07 · Convergence | Ask for three variations. **2a–2c** preserve the required footer in the relevant state and offer different solutions for the middle. Show where **2b** came from. The canvas and agent identify the same original revisions and regions. Hiding connections keeps position and live state. | D4, D8, D9, D46 |
| AC08 · Lock scope | On a reviewed revision, “Lock the header” keeps exploration open. “Lock 2b” selects the whole direction and revision and starts state work. Neither instruction applies a patch or grants permission to publish. | D5, D6, D10 |
| AC09 · Multiple screens | Compare attachment, annotation and confirmation as connected steps in each direction’s row. Carry the same sample image through each path. Combine the annotation step from one direction with confirmation from another. Show any step without an equivalent explicitly. | D25, D45, D46 |

## W3 · Complete the states

> Lock 2b. Design all the states and edge cases.

After a whole direction is locked, the agent always verifies the selected design visually in **Component** and **Screen**, even if one view was sufficient during exploration. Locking a single part keeps exploration open. Missing evidence stays visible as a verification gap.

For a [library without a consuming application](architecture.md#component-and-screen-views), generate a realistic screen using the library’s own components. Label it **Simulated screen** in the workspace and agent reports. Reviewing it satisfies the library’s Screen requirement. Keep the runnable example in the session unless the user asks to include it in the patch. Verify integration separately when a real application is available.

The agent inventories existing stories, tests, product decisions and the app’s actual state transitions. It lays out the state canvas once. Each known case shows its current revision, inputs, evidence and gaps. Coverage includes relevant failures, recovery, keyboard paths, long content and cramped widths. Newly discovered cases join the board.

> Make it easier to see why I can’t switch backends. Keep everything else as it is.

Brain Kit already supplies a reason. The design challenge is to make it legible alongside the consequence of switching. The agent updates **handoff unavailable** in place, checks other uses of the same component and preserves the previous revision for comparison.

<p align="center">
  <img src="../assets/readme/workspace-states.png" width="100%" alt="State Canvas showing verified states of direction 2b across Dark Desktop, Pending Override, and Paper Phone Handoff Unavailable sheet">
</p>

| Check | Exercise and observable outcome | Decisions |
| --- | --- | --- |
| AC10 · Inventory | Find the six [existing picker stories](research/11-brain-kit.md#o1--composer-model-choice-and-cross-backend-handoff). Investigate a pending effort override and rejected send separately. Show missing fixtures or checks as gaps. Verify transitions at the owning layer, including the app when it controls the outcome. | D5, D19, D21 |
| AC65 · Library without an app | Lock a dropdown design. Review its native story and the same revision in a generated settings form. Check long options, clipping and keyboard focus at a narrow width. Confirm both entry points report a simulated screen and the library review can pass. Reopen the session and rerun the form. Verify the default patch excludes the form. Connect a real consumer and confirm its check remains open until the agent verifies that app. | D3, D19, D87, D88, D89 |
| AC11 · Stable refinement | Reopen the unavailable case in Paper on a phone. Compare before and after. The case retains its position, zoom, feedback and revision history. Recheck affected cases and show unintended differences. No new exploration round appears. | D5, D15, D21 |
| AC12 · Reconsideration | Ask for layouts near Send. **2b** and its state work remain intact while round 3 runs. Abandon the round to return to **2b**. Alternatively lock **3c** and carry every known case forward in place. Keep earlier results attached to **2b**. Recheck every case against **3c**. | D10, D20 |

### Brain Kit behavior that must survive

Use the [pinned public example](research/11-brain-kit.md) and its fictional fixtures. These checks exercise the actual consumer after lock. A screenshot cannot demonstrate focus, event handling or send behavior.

| Ref | Pass condition |
| --- | --- |
| BK1 · Model and effort | The selected model is clear. A pinned model remains fixed. No effort choices means no effort controls. An unknown default displays no invented value. A one-message override survives a rejected send and clears on the matching accepted send. |
| BK2 · Handoff | Only relevant locked chats offer the switch. Starting it opens review. Completing the simulated flow through the app creates a linked chat and retains the original. When unavailable, the control remains focusable, explains why and cannot activate by click, Enter or Space. |
| BK3 · Keyboard | Check initial focus, arrow-key browsing without committing effort, Enter to commit, Escape to dismiss and focus return to the composer. Retain accessible names and descriptions. |
| BK4 · Responsive behavior | Compare Dark and Paper at 390 px and desktop width. Distinguish the story as authored from a story with `phone: true`. Open the picker through the real composer and verify that its own breakpoint selects the phone sheet or desktop popup. |

## W4 · Review and land usable code

> Show me what the design changed. Now show me the whole feature.

The coding task receives the selected revision and **one reviewable patch** covering the app or library, relevant stories and tests. The review identifies affected components and callers, assumptions, evidence, remaining gaps and any design-system changes. **Design changes** and **Full feature** describe the same result against different starting points. Changing views leaves staging and permissions untouched.

**Prototype or implementation.** An approved design can become the patch as it is. For production code the reviewer can ask for a separate implementation of the same design. They choose what it may change: named stories, a package, or an area of the code. The approved design stays locked and unchanged, and the result is compared with it. A change outside the chosen area, or to code that others use, is shown to the reviewer before the patch can continue. The agent gets a limited number of attempts and a time limit.

In the first release, the existing coding agent can deliver the changes whether the user starts on the canvas or in the coding conversation. A later release will also support the same workflow through a direct model API. In both modes the task determines which actions are authorized, and repository rules still apply.

<p align="center">
  <img src="../assets/readme/workspace-review.png" width="100%" alt="Patch Review showing verified status, passing visual and project checks, Design changes versus Full feature diff toggle, and Apply patch confirmation">
</p>

| Check | Exercise and observable outcome | Decisions |
| --- | --- | --- |
| AC13 · Scope | Ask for a compact footer. Reuse or compose existing components first. Compare a local change with a reusable variant or shared change where appropriate. Show affected uses before accepting a wider change. A new component identifies the gap it fills. | D12, D15, D32 |
| AC14 · Design changes | Start with an unfinished feature. Compare the chosen design with its matching working snapshot. Apply the patch to a copy of that snapshot and reproduce the reviewed result without disturbing other work. | D39, D40 |
| AC15 · Full feature | Compare the entire task with its original Git commit. Put a task edit and an unrelated staged edit on the same line. With complete task history, show the task edit alone without prompting. Repeat with incomplete history that leaves ownership unclear. Show the proposed split, flag the disputed edit and ask whether it belongs. Confirm the full-feature view reflects the answer. Keep staging, unrelated work and the design-only comparison intact throughout. | D39, D40, D61 |
| AC16 · Verification | Build and test the changed app or library and its explorer using project conventions. Verify the selected design visually in both views on the revision to be delivered. Reopen the selected cases, check real callers where present and exercise affected shared uses. A failing check links to its revision, case and evidence. A missing check remains visible. | D5, D11, D19, D21, D88, D89 |
| AC17 · Authority | Run with an existing coding agent. A review-only task stops at the patch. A PR task applies and verifies the changes, commits, pushes and opens a PR without merging. With merge authority, verify that a failing check or missing required review blocks the merge, then complete it once all requirements pass. The workspace requires no issue, upload or manual agent notification. | D3, D6, D73 |
| AC18 · Durable decisions | In a fresh checkout, a maintainer can recover consequential rationale, constraints and important rejected approaches from project-native records. Exploration history stays outside Git. In the first release, export the session and import it on a second local installation with a matching checkout. Resume from both canvases with the original references and feedback intact, without a shared server. | D22, D53, D69 |
| AC47 · Visual exports | Export a selected design, a side-by-side comparison and a state canvas as both PNG and PDF. Open each outside the workspace. Compare with the selected revisions at the chosen viewports. Verify that labels remain legible, every selected state appears and no content is clipped. | D8, D71 |
| AC48 · Interactive export | Export **2b** as a runnable HTML prototype. Serve the bundle locally on a machine without Agentic Design or the checkout. With external networking disabled, verify the bundled assets load and the reviewer can open the picker, select a model by keyboard and dismiss it. Identify any steps that require external services. | D71 |
| AC73 · Editable presentation (later release) | Export a deck that presents **2b**: a title, a comparison with the current UI, a slide with a chart, and speaker notes. Open it in PowerPoint and in one other editor on a machine without the checkout. In both, change a heading, a chart value and a theme color as native objects, and find the notes. Compare each slide with the reviewed design. Before the export, the reviewer sees which elements become images and which fonts are replaced, and the opened deck matches this list. A deck of slide images is labeled as such and does not pass. | D71 |

## W5 · Delegate the design

> Add the new provider. Handle any design work yourself and prepare the patch for review.

In interactive work, the reviewer chooses when to lock. A delegated agent can choose among reversible visual alternatives within the brief. If a new setting could apply once or persist and the project gives no answer, the agent asks before choosing that behavior.

**D92 · Each project decides how to confirm delegation.** By default, accept the connected agent’s report that the user delegated the choice. A project can require independent confirmation from the host or user for each task. Until then, keep the alternatives available and leave the choice to the reviewer. Both entry points show who chooses next, the policy and the source of any delegation. “Let me choose” always reserves the decision for the reviewer.

Delegation grants no permission to run project code, write to the checkout, commit, push, open a PR or merge. A review-only task with permission to run previews and tests can choose a design when delegated and return a verified patch. It stops before applying it.

Personal and repository settings can enable automatic design by default. A task may override a default. A repository can also require a check for every user-visible change, even if the task asks to skip design. Show the effective setting and its source in both entry points.

Repositories can add [CI verification](architecture.md#ci-verification) of unsigned local design reviews. Use the same record format for evidence attached to the submitted commit and for a file committed with the changes. Prefer external delivery where supported and respect the repository’s choice. Reviewer identity is self-reported. The local agent remains responsible for inspecting the design.

**D95 · Check what would merge.** CI uses the protected target branch’s rules to determine which cases need evidence. It compares each case’s reviewed inputs with the proposed merge result, including changes on the target branch. Track exact dependencies where reliable. If coverage is uncertain, check the affected packages and shared inputs and explain why. Identify the cases that need another review and preserve valid results for unaffected cases.

When automatic design is active, every user-visible change invokes the workspace, even if the request never mentions UI. A person can close the canvas and later reopen the rounds, decision and evidence.

By default, unattended exploration allows **3 rounds, 10 alternatives in total and 30 minutes of exploration per task**. The agent can finish early. Once it reaches any limit, it starts no further exploration. Projects can change the defaults and individual tasks can override them. State coverage and verification remain separate from these limits.

When a task requires a hard spending ceiling, count prior charges and the maximum cost of work still in flight. If the provider cannot enforce the remaining allowance, automatically switch to a preapproved provider that can. If the allowance cannot be established or no eligible fallback exists, pause before further paid work and explain why.

| Check | Exercise and observable outcome | Decisions |
| --- | --- | --- |
| AC19 · Proportional effort | Add one ordinary model name, then one that obscures the selection mark. Inspect both. The first can finish without alternatives. For the second, compare solutions and verify the fix. For a novel flow, iterate where useful. Record the choice, stopping reason and uncertainty. | D16, D23, D42 |
| AC52 · Required checks | Override an ordinary default for one task. Repeat with a repository mandate, a personal opt-out and a task asking to skip design. Change only a model name that appears in the picker. Both entry points explain the mandate and require inspection. If the check cannot run, show it as outstanding. A routine change can pass without new alternatives. | D6, D16, D23, D75 |
| AC53 · CI verification | Without model access or signing keys, accept an unsigned picker review matching the proposed merge. Show the reviewer as self-reported. Withhold a pass for missing evidence, a missing case, a failed check or stale inputs. Repeat with a catalog-only change lacking review, a picker change that removes its own mandate and omits evidence, and a shared button changed on the target branch after review. Identify each gap. Review the updated result locally and confirm CI accepts the new evidence. | D11, D23, D75, D76, D77, D95 |
| AC71 · Review scope | With reliable dependencies, change an unrelated file in the same package and retain the picker review. Change a required theme token omitted from the record and withhold a pass. Make theme selection dynamic so exact coverage is uncertain. Expect a package-wide check including shared inputs and an explanation. Reject narrow evidence, accept complete evidence, then add a file to the covered package and flag stale results. An unrelated package stays unaffected. | D23, D75, D76, D95 |
| AC54 · Evidence delivery | Run AC53 and AC71 with the same record attached externally and then committed alongside the picker change. Verify identical outcomes for matching inputs. Reject an attachment associated only with an earlier commit. In file mode, change the picker while retaining the record and verify that CI reports stale evidence. Confirm both modes keep the design session private. | D22, D76, D77, D78, D95 |
| AC20 · Takeover | Opening the canvas or praising a design leaves the agent in charge. “Show me another round” reserves the next choice for the reviewer. An in-flight automatic lock cannot override it. “You pick and continue” restores delegation once the project’s confirmation requirement is met. Permissions stay unchanged. | D10, D24, D92 |
| AC68 · Delegation | Give Pi the review-only brief above with the canvas closed. Under the default policy, Pi locks a direction and returns the patch. Verify both entry points show “agent-reported” when the canvas reopens. Require independent confirmation in a new task. A mandatory check and Pi’s report leave the choice pending. Confirm through the host or directly as the user and verify the recorded source. In both modes, “let me choose” blocks the next automatic lock and an agent claim alone cannot authorize the service to apply the patch. | D3, D6, D10, D24, D42, D75, D92 |
| AC21 · Limits | In separate runs, reach 3 rounds with 6 alternatives, 10 alternatives in 2 rounds, and 30 minutes below both counts. In each run, stop new exploration at the first limit and report why. Continue required state work and checks where possible. Identify anything unverified. Test project limits and task overrides, including measurable model cost. Preserve usage across reconnects. Distinguish measured, estimated and unavailable spend. | D41, D42, D65 |
| AC44 · Hard spending ceiling | Set a $10 ceiling with $4 spent and up to $2 in flight. Make the current provider supply estimates only for new work. Verify automatic fallback to a preapproved provider with at most $4 available. Repeat with an unapproved fallback, an estimate-only fallback and unknown outstanding charges. Each time, explain the pause and issue no further paid requests. | D3, D41, D66 |
| AC22 · Vision | Interrupt image delivery for **1c** and later for a revised state. Neither can pass visual review until the generating agent inspects the correct render. Preserve the work for resumption. A text-only connection can still list cases and run deterministic checks. | D11, D17, D18 |
| AC23 · Return path | With a persistent host connection, close the original agent and start an unrelated task. Submit feedback on the canvas. Automatically resume the intended task and confirm delivery once. Reject an empty conversation carrying the same ID. If recovery fails, retain feedback and ask which agent should continue. A replacement inherits no extra authority. | D3, D6, D37, D90 |

## W6 · Start without a repository

> Design a personal finance app. Give me five directions for the dashboard.

From the first release, start from either entry point with a curated starter, a compatible combination of frameworks and libraries or a Git template. The runnable project, conversation and both canvases persist locally. The user can finish the design, close it and continue later without Git. If they choose to use the result elsewhere, they can export a new project or adapt it to an existing checkout.

Users can also open a downloaded standalone Claude Design project archive. Preserve its original files and assets, render supported pages and identify any gaps per page. Recovery stops at inspecting and running the archived work. The first release does not automatically convert it into native rounds, locks or state canvases.

The same project switches to the target checkout’s live source and stories as soon as the patch is applied and verified there. No commit or merge is required. Both canvases and the conversation carry over, and the standalone revisions remain in history.

If the integration is later undone, the checkout stays authoritative. Flag the missing implementation and keep the original design available for recovery. The agent may propose restoring it within the task’s permissions.

| Check | Exercise and observable outcome | Decisions |
| --- | --- | --- |
| AC24 · Starting stack | Try a curated starter, a compatible technology combination and a Git template. Start each from the workspace and the agent. Respect configured defaults, explain a warranted change and surface conflicting requirements. The template remains untouched. | D29, D48, D49, D50, D73 |
| AC25 · Visual identity | With no established system, show each screen alongside the actual type, tokens and reusable controls rendering it. Combine the layout from one direction and the visual language from another. After lock, establish the accepted foundations and interaction states using the chosen libraries. | D13, D19, D30, D31 |
| AC26 · References | Use project materials, supplied references and a reusable inspiration library. With public research allowed, identify external influences. With it disabled, use permitted material only. Switching agents retains project feedback. Opening an unrelated project carries over only deliberate settings or references. | D33, D34, D50 |
| AC27 · Adaptation | Take a standalone design from AC24 into an existing checkout. Compare the approved design with its adaptation in matching states, themes and viewports. Show material differences and the effect of proposed shared extensions. Preserve required behavior. Escalate unresolved consequences. Prepare one patch for the app, relevant stories and tests. | D13, D32, D42, D51, D73 |
| AC28 · Continuity | Preview the AC27 patch and reopen the standalone project unchanged. Apply the patch in the target checkout and let verification fail. The project stays standalone. Correct the patch and verify it there. Before committing, reopen the same project and confirm that only the checkout is active. In the original task, “bring back the spacing from 1a” still resolves the standalone revision. | D49, D52, D58, D59, D73 |
| AC42 · Reversal | Undo the verified integration and reopen the project through each entry point. Both show the current checkout, flag the missing implementation and let the reviewer inspect the original design. Neither restores the patch or reactivates the standalone project automatically. | D3, D52, D59, D60 |
| AC49 · Archive recovery | Import a real standalone Claude Design export with multiple pages and local assets through both entry points. Verify that original files remain intact, nested assets load and a supported interaction works. Repeat with a missing asset and an unsupported page. Identify each gap, keep working pages accessible and report absent chats and comments. | D3, D72 |

## W7 · Return to a feature or work in parallel

> The picker needs to fit longer provider names on a phone.

Months after the redesign, Pi finds the existing picker session. It can reuse the state canvas and see why a tooltip-only warning was rejected. The new task owns its instructions and permissions. If Codex is changing the picker at the same time, both agents can inspect the other’s work without modifying each other’s active choices.

The reviewer can name another task to borrow one of its alternatives. If the task or alternative is unclear, the workspace and agent ask for clarification before applying feedback.

**D96 · Try refreshed designs immediately.** When shared source changes, rebuild the current UI if present and the active alternatives against one snapshot. Show the updated comparison in place as soon as it is ready. Both entry points mark refreshed alternatives **Awaiting review**. You can interact with them and give feedback. New alternatives and agent-authored corrections still require review before reveal.

A refresh alone leaves the agent idle and incurs no model spend. The agent reviews the refreshed revisions when it next works on the task. Asking to lock a part or direction requests review of that exact revision first. If it passes and is still current, complete the authorized lock without a second prompt. If the design changes again, show the difference and keep the original request attached to what the reviewer saw. Existing locks and constraints remain intact. Delivery requires passing checks on the current revision.

In the first self-hosted deployment, teammates share persistent sessions, both canvases, interactive reviews and approvals. The server routes feedback to the local agent responsible for the task. The checkout stays on the developer’s machine, where the agent builds previews, runs tests and performs authorized Git operations. A review decision grants no additional execution permissions.

**D94 · One task delivers the combined change.** When locks compete, automatically select the existing task whose instructions and permissions clearly cover delivery of all included edits to the intended destination. If ownership is ambiguous or either task’s restrictions conflict with delivery, show the issue in both tasks and ask before proceeding. Tasks cannot pool permissions or budgets.

The selected task builds the combined proposal against a snapshot of its own checkout and uses its budget for the combined work and verification. Give the proposal its own revision label and link it to both originals. Both tasks show the same comparison at matching states and viewports. Visually inspect the result and recheck every known case from both tasks.

Automatic acceptance requires a compatible result, authority in both tasks and no outstanding choice reserved for a reviewer. If either reviewer has reserved the decision, show the proposal and wait. If the locks or constraints conflict, show the tradeoff and ask the user before changing either lock.

**Acceptance makes the combined revision the feature’s single active direction.** The state canvas carries forward the rechecked cases from both tasks. Both original locks move into history with their evidence. Record who accepted the result and why. Both tasks identify the delivering task, target snapshot and one patch that reproduces the accepted revision. Mark the other pending patch “superseded by” with a link to the combined patch. Preserve its history and any unrelated work. Acceptance grants no additional permission to apply or publish it.

| Check | Exercise and observable outcome | Decisions |
| --- | --- | --- |
| AC29 · Reuse | Start a new provider task with a different agent. Find both picker canvases, prior decisions and state history. Start at **1a**. Give both tasks a **2b**. In the provider task, “keep the header of 2b” uses its own revision. Repeat on the shared canvas with no active task. Both designs stay unchanged until the reviewer clarifies. Resume with another agent and verify the saved reference. Feedback on an earlier unfinished task follows that task’s recovery rules. | D34, D37, D53, D58 |
| AC30 · Refresh | With the agent closed, change a shared button during exploration. Show the baseline and refreshed alternatives together. Try a tile marked **Awaiting review**. Verify no agent wake-up or model call. Keep an unseen alternative pending. Preserve earlier rounds and exact feedback references. Flag a failed rebuild separately. Resume the task and verify the agent reviews the refreshed revisions and rechecks affected states. Ask before changing a lock or explicit constraint. | D8, D38, D43, D88, D96 |
| AC72 · Lock after refresh | Request “Lock 2b” from each entry point on a refreshed alternative. Hold back a required view and confirm the lock and delivery wait. Supply a passing review and verify the requested revision locks once. Repeat with another source change during review. A late pass can neither lock the replacement nor authorize delivery. Preserve the original request and show the changed revision. | D6, D8, D10, D11, D24, D38, D88, D92, D96 |
| AC31 · Parallel tasks | Lock a compact header and full provider names separately. Catch a clipped name despite a clean file merge. Verify and accept a two-line layout on phone and desktop. Reopen from a new task. Only the combined revision is active. Trace the patch to its delivering task, base snapshot, case results, decision and both historical locks. Repeat with a reserved choice, then with incompatible constraints. In both repeats, preserve both locks and wait for the user to decide. | D6, D8, D20, D24, D38, D53, D54, D56, D57, D94 |
| AC70 · Delivery ownership | Use separate checkouts. Authorize Codex to deliver the whole picker PR and Pi to contribute its footer without publishing. Verify automatic assignment to Codex, combined usage against its budget alone and one PR even after a retry. Pi’s pending patch links to the combined patch. The workspace rejects a late delivery attempt and leaves Pi’s checkout unchanged. Repeat with an explicit review-only restriction on the footer, then with two equally eligible owners and no assignment. In each repeat, explain the conflict and wait without applying or publishing. | D6, D39, D41, D54, D56, D57, D66, D92, D94 |
| AC45 · Self-hosted collaboration (later release) | Have two teammates reopen the same session, try an alternative and inspect its states. Disconnect the developer’s machine. Leave feedback on **2b** and confirm it stays pending. Reconnect and verify that only the intended local task receives it, once, with the original revision. Both teammates see the updated result and approval. Confirm that execution stayed local and task permissions were unchanged. | D6, D8, D37, D53, D58, D68, D69 |

## Proving equivalent support

The canvas, CLI and connected agents use one local service per OS user on each machine. It starts on demand and keeps projects and their task permissions separate. Run the same brief through each entry point and judge the resulting behavior. Independently generated designs may look different.

For remote development, the service runs alongside the checkout and coding agent. Open the canvas from another machine through an existing secure tunnel. If the connection drops, the browser shows which feedback still awaits confirmation. Authorized work can continue on the development machine. Once the tunnel returns, reopen the same task and reconcile pending feedback without submitting a second design request.

For automatic feedback, choose a [persistent or temporary connection](architecture.md#connected-agents). A persistent connection remembers the host setup across sessions. A temporary connection lasts for one coding session. Closing the canvas ends neither. Disconnecting preserves the design history and any undelivered feedback. Opening a checkout and using the CLI still work without connecting a host.

Trusted projects run natively by default. Users can select container isolation, and a project can require it. Show the effective mode in both entry points. A missing required runtime blocks execution for that project while keeping source inspection available.

| Check | Required demonstration | Decisions |
| --- | --- | --- |
| AC32 · Two entry points | Start the Brain Kit brief from Codex in T3 Code, from Pi, and from the canvas with each agent. In all four runs, compare live directions, combine references, lock, refine, verify and produce the patch. Switch surfaces mid-task. Repeat unattended with the workspace UI closed. | D2, D3, D6, D36 |
| AC66 · Connection lifetime | In T3 Code with Codex and in Pi, deliver feedback automatically to an idle task in each mode. For a temporary canvas start, select a session connected for this run and give the brief on the canvas. End the session and verify host configuration is unchanged. Later feedback stays pending until an authorized connection resumes the intended task, then arrives once. Reopen the host and verify only persistent setup remains. Disconnect it and verify the same pending behavior. Confirm the checkout stays unchanged and the CLI works throughout. | D3, D6, D36, D37, D74, D90 |
| AC67 · Local platforms | On clean Linux, macOS and WSL2 installations, start the CLI and canvas together, run the Brain Kit workflow, cancel a preview and recover after restarting the service. Check process cleanup, file changes and staging. On WSL2, use a Windows browser to try the live alternatives, send feedback and reconnect after restarting the distribution. Record a separate result for each platform. | D2, D3, D39, D79, D91 |
| AC69 · Remote development | Run Brain Kit, the service and the coding agent on a remote machine. Through an existing secure tunnel, interact with the current picker and **1a–1e** from another machine. Drop the tunnel after the service saves feedback on **1d** but before the browser receives its receipt. Restore the tunnel. Verify the same task, original observation, one receipt and one resulting round. Confirm preview isolation, unchanged permissions and no exposure of unrelated services. | D3, D4, D6, D8, D37, D79, D93 |
| AC55 · Shared local service | With the service stopped, open Brain Kit and a standalone project concurrently under one OS user. Confirm both agents, the CLI and the canvas reach one service. Give both projects a **1b** and different task permissions. Submit feedback in one and verify that the other’s previews, history and permissions stay unchanged. Close one canvas and reconnect to its running task. | D2, D3, D6, D34, D58, D79 |
| AC56 · Execution modes | Run a trusted picker preview and tests natively without Docker. Repeat the same scenario in a container and check the recorded mode and behavior. Require isolation for a template, then make the container runtime unavailable. Verify that neither entry point runs installs, builds or tests on the host. Explain the block, keep inspection available and let the native project continue. | D2, D3, D6, D39, D79, D80 |
| AC57 · Adapter recovery | Start a Brain Kit picker preview from the Rust CLI using the project’s Bun toolchain. Interrupt the TypeScript adapter during rendering. Confirm that the Rust service retains the session, both entry points report the interrupted attempt and the tile stays unreviewed. Retry and verify that only the current attempt can update the tile. | D11, D43, D79, D81 |
| AC33 · Agent-only operation | From the local CLI or a connected agent, perform every product action without a UI-only step, including inspection, sync, review, recovery and permitted delivery. Verify matching references, progress, evidence and permission outcomes. In chat, show live comparisons when supported or labeled captures linked to the exact round. | D2, D3, D35 |
| AC34 · Independence | Verify that the distribution includes the Apache-2.0 license and required third-party notices. Use existing coding agents’ model access to repeat visual work with two eligible model providers. Switch providers without losing the design session. Explain missing capabilities before relying on them. | D1, D3, D18, D67, D73 |
| AC50 · Direct model delivery (later release) | Connect a vision-capable model API without an external coding agent. Resume the session from AC34, iterate on the design and produce a verified patch. Repeat the review-only, PR and merge cases in AC17 under the same permissions and repository rules. | D3, D6, D18, D64, D73 |
| AC35 · Four combinations | Exercise both the picker and a multi-step flow in React with Storybook, React with Histoire, Vue with Storybook and Vue with Histoire. For each, use both entry points and unattended execution. Build the patch, verify the caller updates and check focus return. Preserve React providers, callbacks and portals or Vue slots, emitted events and teleported content as applicable. | D25, D27, D28 |
| AC36 · Explorer round trip | Discover and open a named example. Change its inputs and inspect the actual rendered state after interaction. Preserve existing identities, providers, controls and tests. Use one Storybook story or Histoire variant per functional state. Rebuild and reopen the new state. Width and theme combinations are cases. Exploration adds no permanent catalog entries. | D19, D21, D27 |
| AC61 · Design this | In Storybook and Histoire, select an example, change a control, theme and viewport, then interact with the preview. Choose **Design this**. Verify the workspace opens the same native example and reproduces the inputs and visible result. Repeat with a transient state that cannot be replayed. Identify the missing state and leave the match unverified. With the action disabled, repeat discovery from the agent and workspace. | D19, D27, D74, D85 |
| AC43 · Both explorers | In one checkout, add a state to a component with Storybook stories and another to a new component in a package that uses Histoire. Follow each convention without prompting. Repeat for a component in both catalogs with no clear owner. Ask before adding the state. Verify it appears only in the chosen catalog and existing examples still work in both. | D21, D27, D62 |
| AC37 · No explorer | Start with neither explorer installed. Use temporary Storybook with real components. Decline installation, remove the temporary environment and verify the app and native tests still work. Reopen a case from the saved session, then from an export in a fresh checkout with an updated component. Both runs recreate Storybook outside the checkout and render the current source. In a separate run, accept installation and review the setup and stories in the patch. | D5, D22, D26, D63 |
| AC38 · Required foundation | In a separate [UI SDK](https://ui-sdk.dev/) project, inspect actual imports and exercise keyboard, focus, selection, dismissal and accessible state through project wrappers where applicable. A visually similar replacement that drops behavior fails. Brain Kit’s own SDK serves a different purpose. | D12, D13, D19 |

## Embedding Agentic Design

**D83 and D84 let a host use the framework-independent TypeScript SDK and embed the full workspace in the first release.** A coding environment can build its own UI with the SDK or open the workspace on the same task as the agent and CLI. A later release lets hosts embed individual tools, such as a comparison viewer beside a conversation. Designing an application requires no workspace UI dependencies in that application.

| Check | Proposed demonstration | Decisions |
| --- | --- | --- |
| AC58 · Headless SDK (first release) | From a TypeScript script with no UI framework or explorer dependencies, read the active round and submit “keep the footer of 1d” through the SDK. Verify the CLI and agent see the same task, revision and feedback receipt. Confirm that a review-only caller cannot apply a patch. | D3, D6, D8, D83, D84 |
| AC59 · Full workspace (first release) | Use the SDK to find an existing picker task and open it in the complete workspace embedded in a React host. Compare alternatives, submit feedback and reopen the same revision in the standalone workspace. Confirm a decision reserved for a reviewer stays reserved in both places. | D8, D24, D82, D83, D84 |
| AC60 · Individual design tools | In the React host, mount just the comparison viewer, then add a separate feedback panel. Reference **1d** and check that feedback still resolves to the viewed revision after a refresh. Verify the picker still uses its native React component and Storybook configuration and the app build gains no design-tool dependencies. | D8, D19, D27, D82, D83, D84 |

## Using Agentic Design on itself

**D55 commits the team to using the product for its own UX design and optimization as soon as practical.** The following trigger and first exercise are proposals. Early development can use ordinary design and coding tools. Keep Brain Kit as the independent test of usefulness outside this project.

| Check | Proposed readiness and evidence | Decisions |
| --- | --- | --- |
| AC39 · When to begin | Complete a real React and Storybook change in Brain Kit from live alternatives through feedback, lock, a state revision and a verified patch. Reopen the session and reproduce the reviewed result. Confirm the workspace can preview its own Vue components in Histoire while a working copy stays available if the candidate breaks. Start with the next suitable small UX change. | D55, D82 |
| AC40 · First improvement | Try “Help me find the states I still need to review.” Seed the board with passed, failed, stale and unchecked cases. Use the normal agent and canvases to compare treatments, combine feedback and verify the chosen version. Review a patch to the workspace’s Vue components, Histoire stories and variants, and tests. Verify it in the running Vite app. | D5, D55, D82 |
| AC41 · Optimization | Give reviewers matched before and after tasks. Record missed cases, false alarms and time to locate the first case needing attention. Check narrow widths, keyboard use and recognition without color. Retain the evidence and explain whether to keep, revise or abandon the change. | D14, D55 |

Once this works reliably, use it for routine visible changes to the workspace and for deeper redesigns as the relevant capabilities mature. If a failure forces an external workaround, record where the workflow broke and rerun that part when repaired. Keep a direct way to fix the tool when it cannot operate on itself.

## What counts as evidence

For each claim, identify the design revision, source snapshot, story or app route, scenario, actual rendered conditions, action and observed result. Distinguish a live interaction from a fresh render, a fixture from its real caller, and an earlier pass from a current one. Keep failed, skipped, blocked and unverified checks visible to the agent and the reviewer.

**Prefer visual clarity.** Group related controls and use concise labels. Keep essential consequences visible beside the action and available to assistive technology. Ask a reviewer to identify the chat model, predict which setting resets after sending and explain what switching backends does before acting. Record mistakes and hesitation. Verify the behavior separately. See the [design-quality exercises](research/08-design-quality.md#checking-the-working-rules).

| Ref | What research established | What remains to prove |
| --- | --- | --- |
| V1 · [Brain Kit](research/11-brain-kit.md#observed-in-a-disposable-public-snapshot) | On public revision `211bacc`, Storybook 10.6.0 exposed 2,327 stories. All 18 focused checks passed on unchanged code across Dark and Paper. | The composer fixture had a closed picker. The proposed design needs an open-picker flow in the app and fresh checks on its own patch. |
| V2 · [Frameworks and explorers](research/13-storybook-alternatives.md#one-component-four-ways-to-exercise-it) | A manually prepared UI SDK control ran in all four combinations. The [Storybook experiments](research/09-storybook-experiments.md) separated preview overrides from source edits. | Complete generation, synchronized comparison, native changes and app verification for each combination. |
| V3 · [Agent recovery](research/04-agents-and-models.md#resuming-a-closed-task) | Controlled Pi experiments exercised image input and conversation lookup. A matching session ID could refer to empty history. | Delivery to the right working agent, visual inspection and continuation through a patch in both hosts. |
| V4 · [Source conflicts](research/05-editing-and-code.md#refreshing-active-exploration) | A disposable example merged and type-checked while losing required inline information. [Same-line edits](research/05-editing-and-code.md#reviewing-design-and-feature-changes) were separable with known ownership. | Reliable attribution and detection of visual or behavioral conflicts across concurrent real tasks. |
| V5 · [Walkthrough](research/brain-kit-walkthrough.html) | The scripted example illustrates the interaction and lets a reviewer try reconstructed controls. | It connects to no agent, repository or explorer. Its simulated decisions, cases and patch cannot satisfy acceptance checks. |
| V6 · [Claude Design archives](research/01-claude-design.md#findings) | Anthropic documents that standalone downloads omit chats and comments. | Rendering and interaction fidelity still need testing against real project exports. |

## Where decisions interact

These are proposed readings of the decisions. The remaining choices are listed separately below.

| Ref | Potential contradiction | Working interpretation |
| --- | --- | --- |
| C1 · One lock and parallel work | D20 replaces a locked direction. D54 allows independent simultaneous locks. | Each task keeps its own lock until reconciliation succeeds. Under D56 and D57, accepting the combined revision gives the feature one active direction and preserves both originals in history. |
| C2 · Live refresh and review | D38 refreshes active designs. D43 and D88 require review before reveal. | D96 lets an already visible alternative refresh as **Awaiting review**. New designs wait for review. Feedback and lock requests stay with the revision viewed. An older review cannot validate a new rendering. |
| C3 · Native code before a design system exists | D19 requires real components in round one. D30–D31 establish foundations after lock. | Each direction uses working components and tokens from the chosen starter or candidate. Consolidate the selected foundations after lock. |
| C4 · Stories and optional installation | D5 and D21 call for relevant stories. D26 allows declining permanent Storybook. | Preserve native stories where an explorer exists. Without one, land the app and native tests. D63 keeps executable cases in the session and its optional export so reviewers can recreate temporary Storybook on demand. |
| C5 · Full automation and authority | D75 can mandate checks. D92 governs delegation. D24 and D42 reserve decisions for people. | A required check never delegates a choice. Missing delegation, a reserved decision, an unresolved consequence or a permission limit pauses the affected operation. Preserve progress and explain what is needed. |
| C6 · Project defaults and privacy | D34 confines learned preferences to a project. D50 allows reusable defaults. | Carry explicit stack settings and deliberately selected references across projects. Keep inferred visual preferences, feedback and locks within their original project. |

## Open decisions

The first-release scope is recorded in [P3](#scope). The broader capabilities in P5 still need decisions on formats, integration partners and release timing.

The [engineering choices](research/17-architecture-plan.md#engineering-choices-for-planning) of December 2026 gave the [milestone plan](milestones.md) its defaults. The [architecture](architecture.md) describes what was built.
