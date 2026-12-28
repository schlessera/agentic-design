# Agentic Design · Research and decision archive

**Founding research and decisions (`D1–D96`) · December 2026** · [README](../../README.md) · [Product specification](../product-spec.md) · [Architecture](../architecture.md) · [Milestones](../milestones.md) · [Interactive walkthrough](brain-kit-walkthrough.html)

> **Looking to get started?** Jump straight to [README.md](../../README.md), [installation and onboarding](../../packaging/README.md), or [private central Studio](../../packaging/server.md). This directory preserves the founding product research, competitive survey, Brain Kit observations, and decision log (`D1–D96`) that shaped the first releases, together with the two plans that came before the code.

[Decisions D1–D6](#what-you-chose) ·
[Agent rules D7–D96](#how-the-design-agent-should-work) ·
[Two-canvas walkthrough](#one-conversation-two-canvases) ·
[What the research changed](#what-the-research-changed) ·
[Report index (01–18)](#report-index)

<p align="center">
  <img src="../../assets/readme/hero.png" width="100%" alt="Agentic Design flow: source code and coding agent expand into live numbered UI alternatives (1a to 1d), combine selected parts into a locked direction (2b), and land as a verified Git patch">
</p>

**The design workspace starts from a brief or an existing coding task.** Start by asking your agent for alternatives, or open the canvas directly. Both entry points lead to the same live designs, discussion, and source changes. A standalone project stays local until you decide to export or integrate it, and an existing checkout produces one reviewable patch for the app, stories, and tests without manual issue handoffs.

> **Try the offline concept walkthrough:** Open [brain-kit-walkthrough.html](brain-kit-walkthrough.html) to click through **Existing UI** or **From scratch**, follow the header of `1b` and footer of `1d` into round 2, lock `2b`, and refine `S4` in place. (This offline walkthrough uses scripted interactions and illustrative diffs; it connects to no agent, repository, or running Storybook.)

For a short read, start with [Brain Kit observations](11-brain-kit.md#observed-in-a-disposable-public-snapshot) or browse the [research reports](#report-index).

## What you chose

| Ref | Direction |
| --- | --- |
| D1 | Build an independent, open-source product. Use standalone Claude Design as the main reference, adding useful newer capabilities. Existing products are references. |
| D2 | Start with a local web workspace and CLI that support both standalone projects and existing checkouts, with a path to self-hosting. The first real project is [Brain Kit](https://github.com/schlessera/brain-kit). Its application source, stories and repository conventions are authoritative. |
| D3 | Give the canvas and existing coding agent equally complete entry points from the start. Allow the entire workflow to run through agents. Use their model access by default and support optional direct model APIs. Test with Codex in T3 Code and with Pi independently. |
| D4 | Explore on a spatial canvas in numbered rounds. Compare live alternatives under shared conditions. Include the current UI when one exists. Guide changes in conversation. Selecting something is optional and only adds a reference. Direct manipulation is out of scope. |
| D5 | Lock a direction, then develop all its states and edge cases on a second large canvas. Update those states in place. The completed design yields a reviewable patch for the app, relevant stories and tests. |
| D6 | Support interactive and unattended runs from either entry point. Automation follows the original coding task’s instructions and permissions, including any authorized PR or merge workflow. |

## How the design agent should work

These are working rules for both interactive and unattended design. Q15 settled on **O3 · adaptive feedback**. Interpret the intent of a request in context, without requiring special command words.

| Ref | Rule | What the agent does |
| --- | --- | --- |
| D7 | Diverge deliberately | Give each alternative a distinct idea to test, such as a different hierarchy, layout or sequence of actions. |
| D8 | Remember feedback | Carry forward what the reviewer liked and disliked, tied to the exact example and region. “I like the header of 1b” expresses a preference. “Keep the footer of 1d” makes that footer a constraint until the reviewer changes it. |
| D9 | Converge progressively | Use preferences to narrow the next round. Honor each explicit constraint in the alternatives it applies to and spend the remaining creative freedom on unresolved questions. |
| D10 | Lock explicitly | “Lock the header” fixes that part while exploration continues. “Lock 2b” selects the whole direction and starts state coverage. An unattended agent can make that decision within its brief. |
| D11 | Review autonomously | Render each candidate, inspect it, and correct visible or behavioral problems before revealing it. Identify any quality checks the available tools could not perform. |
| D12 | Think in components and systems | Look up existing components, stories, tokens and composition patterns before generating alternatives. Reuse those that fit. Identify gaps and show where a shared change would affect other screens. |
| D13 | Preserve the project’s foundations | Respect required libraries and their interaction contracts in every round and state. If a project requires UI SDK, retain its behaviors through the project’s components and verify the result. A visual preference cannot silently override a project requirement. |
| D14 | Prefer visual clarity over textual precision | Use hierarchy, proximity, recognizable controls and concise labels to communicate the design. Keep essential consequences visible and accessible. Put secondary detail where people can find it when needed. |
| D15 | Evolve the design system by default | Reuse or compose existing pieces first. Extend an existing component when the new behavior fits its purpose. Introduce a new component when there is a clear gap. Show the impact of shared changes on other screens and stories. |
| D16 | Scale unattended exploration to the task | Reuse a proven pattern for routine work. Compare distinct alternatives when a UX tradeoff matters. For novel or consequential designs, use feedback from one round to guide the next. Keep the session available for later review. |
| D17 | Use self-review | The agent that generated the designs critiques and improves them. It checks each result against the brief, the project’s design system and the available evidence. |
| D18 | Require vision for design work | Use a model that can inspect rendered designs through the chosen agent or direct API. Apply this requirement to both canvases, including unattended runs. |
| D19 | Build every variation with the project’s components | Use the local project’s or checkout’s components, tokens and required libraries from the first round. Use lightweight fixtures and simulated app state during exploration. After lock, verify the chosen design in the project. Verify it in the target app when integrating. |
| D20 | Reopen exploration without losing state work | Keep the current direction and its state canvas intact while exploring a new round. When a replacement is locked, carry every known case forward and recheck it against the new design. |
| D21 | Organize Storybook by functional state | Reuse or add one named story per distinct functional state. Use Storybook parameters, globals and tests to cover viewport and theme combinations. Keep each combination individually reviewable on the state canvas. |
| D22 | Preserve design decisions in the repository | Record the rationale, reusable patterns, constraints and important rejected approaches that future work depends on. Follow the project’s conventions. Keep exploration history outside Git and offer a separate session export. |
| D23 | Check every user-visible change | When automatic design is enabled for a task, invoke the workspace for every change a user can see. Inspect the affected UI even when reusing an established pattern. Scale exploration according to D16. |
| D24 | Follow the user’s intent during automation | Design feedback guides the agent while it continues working. A request to review or choose reserves the next decision for the user. Show who will choose in both the canvas and the coding conversation. Honor explicit mode changes at any time. |
| D25 | Explore multi-screen workflows as spatial storyboards | Give each direction a row of connected, live screens. Let people try the whole flow, compare corresponding steps across rows and refer to individual steps when asking for a new round. |
| D26 | Use an isolated Storybook when neither explorer is present | Prepare a temporary Storybook against the project’s components without changing its checkout. Offer permanent integration when landing the design. |
| D27 | Support Storybook and Histoire equally from the first release | Use the project’s existing explorer and preserve its native stories and tests. Both the canvas and the coding agent must support the complete design workflow with either explorer. |
| D28 | Give React and Vue first-class support from the first release | Support both frameworks with both explorers. Reuse each project’s components, styles and conventions, and produce changes in its native source, stories and tests. |
| D29 | Offer three ways to start a project | Choose a tested starter, combine compatible technologies or use a Git repository as a reusable template. Make each path available through the workspace and the coding agent. |
| D30 | Explore the product and its visual identity together | When a project has no design system, pair each direction’s representative screen with a compact display of the typography, tokens and reusable components that render it. Support combining ideas across directions before locking the project’s visual identity. |
| D31 | Establish the design system’s foundations after lock | Define typography, colors, spacing, sizing and interaction states. Build core reusable components on the chosen libraries. Extend the system as features need more components. |
| D32 | Infer the scope of a design change | Use the request and existing usage to choose between a local layout change, a reusable component variant and a system-wide change. Show the wider visual impact before accepting consequential changes. |
| D33 | Research visual references when useful | Draw on the project, supplied references and a reusable inspiration library. When permitted, research relevant public sites, products and patterns. Track the sources that influenced each direction. Project constraints take precedence. |
| D34 | Keep design preferences within the project | Preserve feedback when switching agents or models in the same project. Never build a cross-project taste profile from feedback or accepted designs. |
| D35 | Compare live designs in the coding conversation | Embed live alternatives and any current UI when the host supports interaction. Otherwise show labeled screenshots. Link both presentations to the same round on the full canvas. |
| D36 | Test with Codex in T3 Code and with Pi | Run the same Brain Kit task from the canvas and from each coding agent. Both agents must be able to review renders, act on feedback, refine states and produce a reviewable patch. |
| D37 | Resume the original coding task automatically | When feedback arrives after the agent has closed, resume the original task if possible. If it cannot be recovered, save the feedback and ask which agent should continue. |
| D38 | Refresh active exploration when the source changes | Refresh active alternatives together with the current UI if one exists. Preserve earlier rounds and the exact revisions referenced in feedback. Flag conflicts and ask before changing a locked decision or explicit constraint. |
| D39 | Start from the current working tree when using a checkout | Automatically capture relevant staged, unstaged and new files, including local deletions. Give every alternative the same isolated starting point. Preserve the checkout and its staging area during exploration. |
| D40 | Offer two views of the same result | Toggle between the design changes against the working snapshot and the complete feature against the original Git commit. Make both comparisons available to agents. |
| D41 | Set project budgets for unattended exploration | Limit rounds, variations, elapsed time and measurable model spend. Allow per-task overrides. The agent can finish early. Preserve required design review and validation. |
| D42 | Ask about unresolved consequences | During unattended work, choose between valid, reversible visual alternatives. If the brief and project leave a consequential UX choice open, bring that choice to the user before committing to it. |
| D43 | Reveal each new alternative after self-review | Reserve labeled positions as soon as the round starts. Reveal each live alternative in its assigned position when it passes self-review. Keep the others in place as they finish. D96 covers source changes to alternatives already shown. |
| D44 | Interpret feedback during generation | Save ordinary preferences for the next round. Redirect unfinished alternatives when the user asks. Preserve the alternatives already shown and their references. |
| D45 | Synchronize interactions by default | Mirror equivalent actions across all previews under comparison. Let the reviewer or agent switch to independent interaction at any time. |
| D46 | Arrange exploration rounds chronologically | Place each new round below the previous one. Let reviewers reveal connections to the earlier designs and regions that influenced an alternative. |
| D47 | Give each alternative a short title and intent | Show the identifier, a descriptive title and a brief statement of what the design explores. Offer detailed rationale, tradeoffs and a recommendation on request. |
| D48 | Start round 1 from a brief alone | A new project, screen or component needs no existing UI, story or screenshot. Show the requested alternatives starting at **1a**. Use the full row for them when there is no current UI. |
| D49 | Keep standalone projects independent of Git | Persist the runnable project, both canvases and the conversation locally. A user or agent can explore, lock, refine every state and resume later without creating or connecting a repository. |
| D50 | Adapt the starting stack to the brief | Use the configured starter, framework and libraries by default. When a requirement warrants a different choice, explain the tradeoffs and honor explicit constraints. Apply the same rules through the canvas and the coding agent. |
| D51 | Compare a standalone design with its adaptation to the repository | Show the approved design beside the version built with the target project’s components, tokens and required libraries. Match states and viewports. Explain meaningful differences and propose design-system extensions where justified. |
| D52 | Transition the same project to the repository after integration | Keep the conversation, both canvases and earlier revisions available. Future design work uses the repository’s live source and stories. The standalone version remains in the project history. |
| D53 | Keep a persistent design session for each feature | When a coding task starts, the agent looks for a relevant feature session. Reuse its exploration and state canvases, decisions and history across tasks and agents. Each task retains its own instructions and permissions. |
| D54 | Explore in parallel and reconcile before integration | Tasks in the same feature session can see each other’s work while exploring independently. Detect overlapping changes, compare their combined effect and resolve conflicts before integrating them. |
| D55 | Use Agentic Design to improve its own UX | Start as soon as the workflow can support a real design task reliably. Keep early development independent of unfinished tooling. Use the same design and verification process for the workspace’s own UX improvements as it matures. |
| D56 | Reconcile competing design locks visually | Agents propose a combined design and verify it against both tasks’ locked decisions and explicit constraints. They can accept a compatible result within their authority. They bring unresolved conflicts to the user before integration. |
| D57 | Continue from one accepted direction | Acceptance makes the combined revision the feature’s single active direction. Future tasks resume from its state canvas. Both original locks remain available in history with their evidence. |
| D58 | Number rounds within each coding task | Each task starts at **1a**. Short labels refer to the current task. Ask before applying feedback if the task or reference is unclear. Saved references retain their original task and revision. |
| D59 | Switch to the checkout after verified application | The project stays standalone until the patch is applied and verified in the target checkout. The switch requires no commit or merge. |
| D60 | Keep the checkout authoritative after a revert | If a verified integration is undone, flag the missing implementation and retain the original design for recovery. The agent can propose restoring it. A revert alone never triggers restoration or a return to standalone mode. |
| D61 | Resolve overlapping edits from task history | The agent uses task history to propose which edits belong in the full feature. Ask only about changes that remain uncertain. Preserve unrelated work, staging and the design-only comparison. |
| D62 | Follow local explorer conventions | When a repository uses both Storybook and Histoire, follow the component and package conventions. Ask only if those conventions leave ownership unclear. Add each new state to the owning catalog once. |
| D63 | Keep temporary Storybook cases executable | If the team declines installation, keep the cases in the design session and include them in optional session exports. Recreate Storybook outside the checkout on demand against the project’s current source. |
| D64 | Support full delivery through a direct model API | Without an external coding agent, the workspace can edit source, stories and tests, verify the result, commit, push, open a PR and merge. Each step follows the task’s permissions and repository rules. |
| D65 | Set initial limits for unattended exploration | Each task allows up to 3 rounds, 10 alternatives in total or 30 minutes of exploration, whichever comes first. The agent can finish earlier. Project and task overrides apply. State coverage and verification are separate. |
| D66 | Preserve hard spending ceilings across provider changes | If the current provider cannot enforce a hard ceiling, automatically use a preapproved fallback that can enforce the remaining allowance. Otherwise pause before incurring further charges. An estimate cannot satisfy a hard ceiling. |
| D67 | License Agentic Design under Apache-2.0 | Use the Apache License 2.0 for the project’s own software. Third-party components retain their licenses. |
| D68 | Self-host collaboration with local execution | The first self-hosted deployment shares persistent feature sessions, both canvases, interactive reviews and decisions. Feedback goes to the connected local agent for the intended task. Checkouts, builds, tests and Git delivery stay local. |
| D69 | Release local workflows and portable sessions first | The first release supports individual work and portable session exports. Self-hosted collaboration under D68 follows in a later release. |
| D70 | Capture visual references and inspect their structure | In the first release, accept uploaded images, screenshots, repository assets and reference URLs. For permitted pages, capture a whole page or selected region with its URL, viewport and visual state. Inspect the DOM and computed styles to identify reusable patterns. |
| D71 | Export visual reviews and runnable prototypes | In the first release, export selected designs, comparisons and state canvases as PNG or PDF. Export interactive prototypes as HTML with bundled assets and interactions. Presentation authoring and editable PowerPoint exports follow later. |
| D72 | Recover standalone Claude Design archives | In the first release, import downloaded project archives, preserve original files and assets and render supported pages. Report missing items and unsupported behavior. Automatic conversion to native design sessions is outside this scope. |
| D73 | Include the complete project lifecycle in the first release | Support configurable starters, compatible framework and library combinations, Git templates and adaptation of standalone designs to existing repositories. Existing coding agents handle authorized delivery. Direct model APIs with full delivery under D64 follow in a later release. |
| D74 | Adopt the workspace progressively | Discover project conventions, explorers and available agents without requiring repository setup. Teams can opt into repository settings, agent instructions and automatic design hooks. |
| D75 | Let repositories require design checks | Personal or repository settings provide defaults for automatic design. Tasks can override defaults. A repository can require checks for every user-visible change. Personal and task settings cannot waive that requirement. |
| D76 | Verify design evidence in CI | Repositories can add a CI check that verifies the required local review evidence for a submission. D95 defines the inputs for a proposed merge. CI needs no model access or design generation. |
| D77 | Use unsigned review evidence | CI checks revision and input hashes, required checks and recorded outcomes without signatures. Any reviewer identity in the record is self-reported. |
| D78 | Support both evidence delivery paths | Use one unsigned review format. Each repository can attach evidence to the submitted revision through its hosting or CI platform, or commit a record alongside the changes. Prefer external evidence where supported. |
| D79 | Share one local service per OS user | Start the service on demand on each machine. The canvas, CLI and connected agents share it across projects. Keep project data, running previews and task permissions separate. |
| D80 | Support native and containerized execution | Run trusted projects natively by default. Allow container isolation by choice or project policy. Native execution requires no Docker installation. If required isolation is unavailable, pause the affected work. |
| D81 | Use Rust for the local service and CLI, TypeScript for adapters | Rust coordinates sessions, permissions and process management. TypeScript integrates with JavaScript tooling. Each project keeps its own runtime and package manager. |
| D82 | Build the workspace with Vue, TypeScript, Vite and Histoire | Use this stack for Agentic Design’s own UI. Brain Kit independently exercises React and Storybook. All four React and Vue combinations with Storybook and Histoire remain first-release design targets. |
| D83 | Let hosts integrate the service, workspace or individual design tools | Provide a framework-independent TypeScript SDK for the headless service. Let hosts embed the complete workspace or selected tools such as a comparison viewer, state gallery or feedback panel. The application being designed keeps its own components and stack. |
| D84 | Ship the SDK and full workspace embedding first | In the first release, hosts can use the framework-independent TypeScript SDK and embed the complete workspace. Offer individually embeddable design tools in a later release. |
| D85 | Open the workspace from Storybook and Histoire | Offer an optional **Design this** action in both explorers. Open the dedicated workspace with the selected story or variant, its controls and the visual state the reviewer was seeing. Identify any state the workspace cannot reproduce. |
| D86 | Select a reference in the running application | Select a component or region in the workspace’s live app preview or use an optional development-only inspection mode in the running app to open the workspace. Carry the surrounding app context into the conversation. Selection only adds a reference. |
| D87 | Compare components in isolation and in context | The agent chooses the initial view based on the design task. Switch at any time between the component’s story and its surrounding application screen while comparing the same alternatives. |
| D88 | Review both views when context matters and always after direction lock | Before revealing each alternative, the generating agent visually reviews the primary view. It reviews both Component and Screen when the surrounding UI could materially affect the design. After locking a direction, always verify the chosen design in both views. |
| D89 | Give a library without a consuming app a realistic screen | Generate a runnable example using the library’s actual components. Label the screen as simulated and keep it in the design session by default. It satisfies the library’s Screen check. Verify a real application separately when available. |
| D90 | Support persistent and temporary host connections | From the first release, allow one-time setup per user and coding environment or a connection just for the current coding session. Both support automatic canvas feedback. Opening a checkout and using the CLI require neither. |
| D91 | Support Linux, macOS and WSL2 from the first release | Verify the local workspace, CLI, previews and coding agent connections on all three platforms. Native Windows is outside the first-release scope. |
| D92 | Let each project set how to verify design delegation | By default, accept the connected agent’s report that the user delegated reversible visual choices. A project can require the host or user to confirm delegation independently for each task. Record and show the source in both entry points. Reviewer reservations take precedence. Execution and delivery permissions stay unchanged. |
| D93 | Support remote development through an existing secure tunnel | From the first release, open the workspace and live previews in a browser on another machine. Keep the service, coding agent, checkout and execution together on the development machine. The user’s environment manages the tunnel. Reconnect to the same task without duplicating feedback. |
| D94 | Assign one task to deliver a combined design | Choose an existing task automatically when ownership is clear and its authority covers the entire change. Use its checkout, budget and verification for one combined patch. Mark the other pending patch as superseded and retain its history. Pause if ownership is unclear or either task’s restrictions conflict with delivery. Permissions never transfer. |
| D95 | Verify the proposed merge using protected base rules | CI determines which cases require evidence and compares their reviewed inputs with the proposed merge result. Track exact dependencies where coverage is reliable. When uncertain, include the affected packages and shared inputs. A PR cannot waive its own review requirement. |
| D96 | Show refreshed designs immediately and defer review | Show previously revealed alternatives as **Awaiting review** as soon as they rebuild together. A source change alone never wakes the agent or incurs model spend. Review the current revisions when the agent next works on the task or a lock is requested. Require a passing review of the exact revision before locking or delivering it. |

**Q16 · O2 is the default in interactive and unattended sessions.** An explicit request for **O3 · exploratory redesign** lets the agent try visual patterns beyond the existing design system. The project’s foundations still apply throughout. Once the direction is locked, reconcile it with the design system during implementation and show any departures in the resulting patch.

**Q17 · O3 means adaptive exploration.** The agent decides how much exploration a task warrants within the [project and task limits](#budgeting-unattended-exploration). Extra rounds still follow D15. The agent records why it stopped, the alternatives it considered, the state coverage and any remaining uncertainty. Reopen the same session to continue interactively.

**Q18 · O1 means the generating agent owns the critique.** It reviews the rendered work, fixes problems and rechecks the affected cases. Self-review applies to both canvases and requires no separate reviewer agent. The user still chooses when to lock a direction during interactive exploration.

For example, the picker can put an effort choice under **Next message** and mark the active choice with a check. This removes the need to repeat the reset rule on every option. A backend switch still needs **Starts a new linked chat** beside the action because that consequence is hard to infer from layout. See the [review examples](08-design-quality.md#checking-the-working-rules).

**Q19 · O2 requires vision.** A text prompt such as “keep the footer of 1d” is enough from the user. The system supplies the referenced renders to the generating model for design and self-review. If the model or its connection cannot accept images, explain the missing capability and preserve the session for a compatible setup.

**Q20 · O3 means component-native prototypes.** You can try the actual controls in every variation. A story can simulate a session, a pending request or a backend response. The agent identifies what it simulated and checks the chosen design through the app’s own state and event handlers after lock.

## One conversation, two canvases

**Exploring a direction adds a round. Refining a state updates it in place.** The agent authors the changes in both phases. You can simply name what you liked. Selecting a region can clarify “this header” when several elements look similar. You can still try a prototype, pan, zoom and compare viewports without changing the design.

### Canvas 1 · Explore directions

**Q78 · O3 brings “Design this” to the [running application](17-architecture-plan.md#selecting-a-reference-in-the-application).** In a local Brain Kit development session, open the model picker, activate inspection and select the footer. The workspace opens with the footer in the context of the picker and composer. You can also select the same region inside the workspace’s live preview. Ask the agent to “make this consequence clearer” from either the canvas or the coding conversation.

**Q79 · O3 lets the agent choose the [initial comparison view](17-architecture-plan.md#component-and-screen-views).** For “make the picker rows easier to scan,” start with the isolated picker. For “make the override obvious before I send,” start with the composer. Say “show these in the other view” or switch on the canvas. **1b** stays **1b** and feedback still points to the view and revision you saw.

**Q80 · O2 makes [visual review](17-architecture-plan.md#a8--review-and-reconciliation) depend on each alternative.** A change confined to the picker’s row spacing may need only the component view before reveal. A reminder beside Send depends on the surrounding composer, so the agent inspects both views before showing that alternative. Whichever direction wins, the agent verifies it in both views after lock.

**Q81 · O2 keeps a [generated example screen](17-architecture-plan.md#libraries-without-a-consuming-application) in the design session.** For a dropdown library with no consuming app, try the dropdown in its story and in a simulated settings form built with the library. Reopen the form during later rounds. Include it in a repository patch only on request. When a real app adopts the dropdown, check its actual layout and behavior there.

**Q50 · Round 1 can start from scratch.** From either the canvas or the coding conversation, ask for a new design. The agent can use any available design system, libraries and constraints. For a [new project](#starting-a-new-project), it can explore visual identity alongside the first screen. The alternatives share a scenario and viewport, and none becomes the baseline by default. Combining ideas, locking a direction and refining states work the same way.

For example, the brief could be “Design a model picker for a new chat app. Show me five ways to distinguish the chat model from the effort for the next message.” The first row contains **1a–1e**.

**With an existing UI**, imagine asking for a redesign of the [Brain Kit model picker](https://github.com/schlessera/brain-kit/blob/211bacc269cc864a5d32c57a52d5d903e2f08c66/packages/ui-kit/stories/chrome/ModelPicker.stories.tsx). The original picker and tests exist. The following rounds are hypothetical.

> Make it obvious which model this chat uses and which changes apply only to the next message. Give me five directions.

The current UI stays pinned beside the active round as [reviewed alternatives appear](#watching-a-round-take-shape). Each alternative uses Brain Kit’s controls and theme. A shared story fixture supplies the same model list and current selection. You can [try the pickers together or independently](#trying-alternatives-together) without sending a message.

| Round 1 | Title | Intent shown beside the live picker |
| --- | --- | --- |
| **1a** | Compact list | Show the checked model and its effort setting at a glance. |
| **1b** | This chat vs. next message | Separate what stays with the chat from what applies once. |
| **1c** | Reminder beside Send | Show the pending override where you send the message. |
| **1d** | Handoff footer | Make it clear that switching backends starts a linked chat. |
| **1e** | Model first | Reveal effort choices after you select a model. |

In **1b**, the header names the current model above the two groups. In **1d**, the footer places the linked-chat explanation beside the switch action.

> I like the header of 1b and the footer of 1d. Show me a few ways to simplify the middle.

The agent produces **another set of complete alternatives**. **2a** keeps both references and uses a compact list. **2b** keeps the header and groups choices under an expandable summary. **2c** shortens the header while keeping the model prominent and the handoff explanation in the footer. Each can be tried live. The first round stays where it was, so “bring back the spacing from 1a” keeps working. Five and three are example counts. The user or agent can request a different number.

A preference guides the next round. Only a clear decision like “lock 2b” ends exploration. The lock preserves the chosen visual direction and its source revision. It leaves detailed behavior open for the next phase.

### Canvas 2 · Complete the states

> Lock 2b. Design all the states and edge cases.

The agent reviews the actual [composer call site](https://github.com/schlessera/brain-kit/blob/211bacc269cc864a5d32c57a52d5d903e2f08c66/packages/ui-react/src/components/chat/composer-view.tsx#L441-L459), stories, tests and design decisions. It lays out the state family once. For this example the existing stories provide a starting inventory. The agent should also look for missing transitions and combinations that matter in the app.

The table groups checks by topic. The walkthrough numbers individual tiles separately. Its **S4** is the unavailable handoff, which belongs to the **S1** model choice group below.

| Group | Visible cases and checks |
| --- | --- |
| **S1 · Model choice** | Default, pinned, pinned with handoff, pinned with handoff unavailable. Keep the consequence or reason visible. |
| **S2 · Effort** | Default, pending override, no effort choices, unknown default. Verify which choice survives a send. |
| **S3 · Interaction** | Focus on open, keyboard browsing, commitment, dismissal and return to the composer. Show the transition as well as its end state. |
| **S4 · Context** | Phone sheet and desktop popup, Dark and Paper, long content and cramped widths. Cross these with relevant cases and flag unverified combinations. |

> In the unavailable state, explain why I can’t switch. Keep the rest of the picker as it is.

The existing unavailable-state previews refresh in their original positions. Keep the zoom, location, comments and earlier revisions. A shared component change may affect other states, so refresh those too and flag any unintended differences. Add newly discovered cases to the same canvas. A missing fixture should remain visible as a coverage gap. No extra round appears for this feedback.

To check the phone layout, the agent can set `phone: true` in the story during exploration. After lock, it opens the picker through the real composer at 390 px and verifies that the composer selects the bottom sheet on its own. [Brain Kit’s viewport experiment](11-brain-kit.md#why-matching-the-viewport-is-insufficient) shows why the second check matters.

When the refinements are ready, the coding task gets one patch with the corresponding stories, tests and evidence. Locking a direction by itself never applies a patch or grants permission to publish it.

### Reconsider a locked direction

> We’ve refined 24 states of 2b. Show me a few layouts that put the effort choice next to Send.

**Q21 · O1 reopens exploration.** The agent starts round 3 from the current design. While you compare 3a–3e, 2b stays locked and its 24 states stay in place. You can abandon the round and resume 2b immediately.

If you lock 3c, it becomes the single active direction. The agent carries all 24 cases forward in their existing positions and rechecks each against 3c. Earlier results stay attached to 2b. For example, the agent must verify where keyboard focus goes now that the effort choice has moved out of the picker.

### From the state canvas to Storybook

**Q22 · O2 gives each functional state a story.** Eight states across three viewports and two themes produce eight stories and 48 canvas cases. For example, the phone and desktop cases for an unavailable handoff share Brain Kit’s existing `PinnedHandoffUnavailable` story. Each case records its own inputs and test result so you can reopen a failure directly at phone width with the Paper theme.

### What a fresh checkout should explain

**Q23 · O2 preserves durable design decisions.** A future agent should understand a consequential choice from the repository alone. For example, suppose the team decides to keep “Starts a new linked chat” beside the backend switch. A brief explanation could say that a tooltip hides the consequence until someone discovers it, especially on touch devices. Link the decision to the relevant story and test.

[Brain Kit’s decision guide](https://github.com/schlessera/brain-kit/blob/211bacc269cc864a5d32c57a52d5d903e2f08c66/docs/decisions/README.md#writing-one) calls for a short record when a choice binds future work. A routine spacing adjustment needs no new record. The original conversation, variations and canvas history stay in the saved session and can travel in an [optional export](07-portability-and-outputs.md#portable-project-options).

## Two ways in, two ways to work

**Q67 · O2 lets a team try the workspace before adopting it.** Open Brain Kit from the canvas or a coding agent, discover the existing Storybook and compare picker alternatives without adding files to the checkout. The team can later review and adopt shared settings, agent instructions and automatic design hooks. Declining setup leaves the local workflow available.

**Q68 · O3 lets a repository make automatic checks mandatory.** A developer can normally turn automatic design on or off for one task. If Brain Kit requires checks for every user-visible change, “skip design” cannot waive the picker check. The agent can still finish after inspecting a routine change. A requirement to check the UI does not force a new round of alternatives or grant extra permissions.

**Q69 · O2 adds optional CI verification to local checks.** Suppose the agent reviews the picker and then another change shortens its footer. The review for the earlier revision cannot satisfy the check for the new submission. CI identifies the stale evidence so the local agent can review the updated result. The repository decides whether a passing check is required for merge.

**Q70 · O1 keeps review evidence unsigned.** CI can check that the record matches the picker inputs in the proposed merge and reports a pass for every required case. A reviewer name in the record is informational. A passing result cannot prove who performed the review or whether they inspected the picker.

**Q71 · O3 lets each repository choose how evidence reaches CI.** Brain Kit could attach the picker review to the submitted commit through its hosting platform. A repository that prefers files can commit the same record with the picker changes. Neither path requires exporting the design conversation or canvases.

**Q89 · O3 uses [exact dependencies with a package fallback](17-architecture-plan.md#optional-ci-verification).** A change to the model catalog alone can require a picker review. If the target branch changes a shared button after that review, CI checks the proposed merge again and flags the affected cases. An unrelated change leaves reliable evidence valid. When a dynamically selected theme makes the dependency list uncertain, CI covers the relevant packages and shared theme inputs and explains why.

**Q24 · O1 covers every user-visible change.** Suppose a coding task adds a model with a long name to Brain Kit’s picker. The agent can reuse the existing row, render the affected picker before and after the change, and inspect the label and selection mark at phone and desktop widths. If both remain clear, the agent can finish the visual check without generating alternatives. If the label crowds out the selection mark, it can compare ways to keep both legible. The check applies even if the only file changed was the model catalog.

| Start | Interactive | Unattended |
| --- | --- | --- |
| **E1 · Existing agent** | Request a round in the coding conversation. Open the linked canvas or keep referring to alternatives by label. Lock a direction and continue in the same conversation on the state canvas. | The agent explores, records why it locked a direction, covers the states, validates the result and continues within the task’s authority. Both canvases remain available for later review. |
| **E2 · Design workspace** | Open a checkout, choose a screen and ask a configured agent for alternatives. Give feedback, lock a direction, refine the states and review the patch without opening a terminal. | Give the workspace the brief, agent and allowed scope. Close the tab. Return to the numbered rounds, the current state canvas, decisions, checks and open questions. |

**Q62 · O3 supports the full coding workflow with a direct model API in a later release (D73).** An existing coding agent remains the default. When a user connects a model directly, the workspace can carry a design from live alternatives through source changes and verification to delivery. “Prepare the picker patch for review” stops at the patch. “Open a PR” stops at the PR. “Merge once approved and green” also requires the repository’s checks and reviews to pass. Connecting a model grants no delivery permissions by itself.

**Q25 · O3 lets you steer an unattended run in conversation.** Opening the canvas leaves the agent in charge. “I like 1b, but make the header more compact” guides its next round. “Show me another round” asks it to present the alternatives and wait for your choice before locking. “Let me choose” reserves the decision without requesting another round. “You pick and continue” hands selection back to the agent under the project’s delegation policy and the original task’s permissions.

**Q86 · O3 separates [choosing a design](../product-spec.md#w5--delegate-the-design) from applying it.** Tell Pi “handle the design and prepare a patch for review.” By default, Pi can report that instruction, pick **2b** and return the patch with the canvas closed. A project that requires independent confirmation keeps the choice pending until the host or user confirms delegation for this task or the reviewer chooses directly. In either project, the checkout stays untouched. Requiring a design check alone never delegates the choice.

**Q55 · O3 gives each feature a persistent design session.** Brain Kit’s model picker, settings and attachment workflow each have their own pair of canvases. Multiple coding tasks can contribute to one feature over time. Keep labels, source revisions, feedback, the locked direction, states and evidence available across agent changes.

For example, six months after the picker redesign, a new task asks Pi to support longer model names. Pi finds the picker session, checks the current source and stories, and revisits the phone layout with the longer labels. It can see why earlier alternatives were rejected and which states need rechecking. Feedback on this task goes to Pi under the new task’s permissions. Feedback on an unfinished earlier task follows the [resume rules](#returning-to-a-design).

Keep exploratory work outside the app tree by default. An agent operating without a browser should be able to list and reference the same designs and states, request more rounds, record the lock, revise cases and produce the same kind of patch.

### Parallel work on one feature

**Q56 · O2 lets tasks explore independently within a shared feature session.** Codex can redesign the picker while Pi adds a provider. Each agent can inspect the other’s alternatives. Trying an option, giving feedback or locking a direction in one task leaves the other task’s work intact.

**Q58 · O3 lets agents propose and visually verify a reconciliation.** Suppose Codex locks a compact picker header and Pi locks the requirement to show a provider’s full name. The long name pushes the selector off the phone screen. The agents can try moving the name to a second line and compare the result with both locked designs on phone and desktop. Both tasks can inspect the proposal and its links to the original locks. A reserved decision stays with the reviewer even if the combined design satisfies both requirements. The patch reproduces the accepted revision.

If the header must also stay on one line and no treatment satisfies both requirements, show the competing previews, explain the tradeoff and ask the user which constraint may change. Preserve both original locks while the decision is pending.

**Q58b · O2 starts each task’s exploration at 1a.** The picker redesign and the new provider task can each have a **2b**. In the provider task, “keep the header of 2b” means its own **2b**. “Use the header of 2b from the picker redesign” brings that earlier idea into the provider task. On the shared canvas, if both match and no task is active, ask which one before acting. Resuming the same task with another agent continues its numbering. Saved references still point to the original task and revision after a refresh or reconciliation.

**Q58c · O1 makes the accepted revision the feature’s single active direction.** When the next task opens the picker, it starts with the combined design and the cases rechecked against it. The original task locks become historical references. The reviewer can still inspect either one and see why the combined design was accepted.

**Q88 · O2 lets one eligible task [deliver the combined design](17-architecture-plan.md#one-delivering-task).** Codex owns the picker PR. Pi can contribute the footer to that PR but cannot publish it independently. If Codex has authority for both edits, it verifies the combination on its own checkout snapshot and opens one PR. Pi’s pending footer patch links to its replacement. If the user instead told Pi “keep the footer for review only,” Codex must wait for that restriction to be resolved before including it in a PR.

## Exploring a multi-screen workflow

**Q26 · O3 uses spatial storyboards.** Imagine a new Brain Kit flow that combines attaching an image with [marking it up](11-brain-kit.md#two-candidates-from-the-actual-app). Each numbered alternative occupies one row on the exploration canvas. Follow a row to try the workflow from selection through sending, or compare the annotation step across rows under the same conditions.

> Keep the selection flow from 1b, the annotation experience from 1d and the confirmation from 1a.

The agent produces complete new rows. You can try each with the same sample image, add a mark and check that it survives through confirmation. After lock, the state canvas covers cases such as cancelling an edit, losing the connection during upload and retrying with the marks intact.

**Proposed layout for unequal flows.** Align rows by what the user is doing. If 1a has a separate review screen and 1b lets you review inline in the composer, show both ways to review together. Keep any extra steps visible so it is clear which path takes longer.

## Storybook and Histoire

**Q27 · O2 sets the fallback.** When a repository has neither Storybook nor Histoire, explore with a temporary Storybook. Keep its configuration, dependencies, caches and provisional stories outside the checkout. At handoff, make the permanent setup an explicit choice. The app and its tests should remain usable if the team declines it.

**Q61b · O1 keeps those cases runnable after the temporary Storybook is gone.** For example, a reviewer can open the saved session or import its export alongside another checkout of the project. Reopening the picker’s long-name case recreates Storybook outside the checkout and runs the case against the current picker. The evidence from the original review stays attached to its revision.

**Q28 · O3 gives both explorers equal first-release support.** Brain Kit keeps its CSF Next stories. A Histoire project keeps its native stories and variants. In either project you can start with the coding agent or canvas, compare live directions, lock one, refine states in place and review a patch in the project’s own format. The [proposed parity checks](13-storybook-alternatives.md#how-to-check-first-release-parity) distinguish what the experiments verified from what still needs testing.

**Q77 · O2 adds an optional “Design this” action to both explorers.** Open Brain Kit’s picker in Storybook, switch to Paper, set the preview to 390 px and choose **Design this**. The dedicated workspace opens on that example with those settings. A Histoire variant follows the same path. If an interaction changed what was visible, [compare the restored result with the observed state](17-architecture-plan.md#launching-from-an-explorer). Either explorer can still be used without installing the action.

**Q61 · O1 follows the component and package conventions when both explorers are present.** In a monorepo, the picker may already have Storybook stories while the settings package uses Histoire. Add a picker error state to Storybook and a new settings control’s empty state to Histoire without prompting. If a package is migrating and both catalogs contain the same component with no clear guidance, show the competing examples and ask where the new state belongs. Keep existing examples intact.

**Q29 · O2 selects React and Vue for the projects being designed.** The [UI SDK experiments](13-storybook-alternatives.md#one-component-four-ways-to-exercise-it) exercised a toggle in all four combinations. Each combination still needs the full workflow from exploration through a reviewable patch.

## Starting a new project

**Q51 · O3 lets a design stay standalone indefinitely.** For example, start a finance app from a brief, combine the dashboard from 1b with the navigation from 1d, lock 2b and close the workspace. Reopen it later through the canvas or a coding agent to finish the empty, loading and error states. The project keeps its executable components and design history throughout. Locking a direction requires no repository.

When you want the code elsewhere, export the project as the starting point for a new app or integrate it into an existing checkout. For an existing app, use its components and conventions, recheck the selected design in context and present the source, story and test changes as a reviewable patch.

**Q30 · O3 supports all three starting points.** Choose a curated starter, specify a combination such as “Vue, UI SDK, CSS variables and Histoire”, or point the agent at a Git template your team maintains. In each case, the first round uses the chosen libraries and follows the project’s design rules. The [starter examples](03-starters-and-ui-sdk.md#three-ways-to-start-a-project) describe how to check those constraints.

**Q52 · O3 uses configurable defaults for new projects.** Suppose you set React, UI SDK and Storybook as your defaults. A brief for a finance dashboard can go straight to round 1. If the brief requires a Vue component library, the agent can choose Vue, explain why and retain the compatible defaults. If two explicit requirements conflict, surface the conflict. An existing checkout keeps its own foundations under D13.

These settings are deliberate choices you can reuse across projects. Visual feedback and accepted designs stay project-specific under D34.

**Q31 · O3 pairs a real screen with its design system.** If the project has no established visual identity, each direction on the exploration canvas shows the same task alongside a small sample of its type scale, colors, spacing and live controls. The screen and sample share the same component and token definitions.

> Keep the inbox layout from 1b. I like the typography from 1d and the buttons from 1a.

Each new direction keeps the inbox layout and shows how the type and controls work together. After lock, the chosen typography and button treatment carry into other screens. The inbox layout stays specific to the inbox. On the state canvas, check how the shared choices hold up with long subjects, empty folders and keyboard focus.

**Q32 · O2 establishes a foundational design system after lock.** For the inbox, the agent defines the shared type scale, colors, spacing and control sizes. It builds reusable buttons and text fields with their relevant interaction states and shows them in the project’s explorer. A date picker can wait until a feature such as scheduling a message needs one.

## Integrating a standalone design

**Q53 · O3 compares the approved design and its adaptation side by side.** Keep the approved revision available as a reference. Render the adaptation in the target application and compare corresponding states at the same viewport and theme. Include any affected screens and stories when proposing a shared component change.

For example, imagine bringing a standalone model picker into Brain Kit. The agent can use the nearest spacing token and reuse the existing phone sheet. If the sheet hides the warning that switching backends starts a linked chat, show the difference at phone width. Try placing the warning beside the action using existing components. If that requires a shared change, show where else it would appear.

The agent can settle routine differences within the task’s permissions. If a consequential tradeoff remains unresolved, show the alternatives and ask for a decision under D42. Preserve required behavior throughout and include the adapted source, stories and tests in the reviewable patch.

**Q54 · O1 keeps one active project after integration.** Previewing the adaptation or preparing a patch leaves the standalone project intact. Once integration is complete, the same project continues against the repository. The original standalone design remains available as a historical reference. There is no separate editable copy to keep in sync.

**Q59 · O1 makes verification in the target checkout the point of transition.** Suppose the picker patch applies cleanly in Brain Kit but the phone layout fails verification. The standalone design remains active. Once the corrected patch passes verification in that checkout, the same project uses Brain Kit’s live source and stories immediately, even with uncommitted changes.

In the same task, “bring back the spacing from 1a” still refers to the original standalone round. In a new task, say “bring back the spacing from 1a in the original standalone task.” The agent applies that feedback to the current Brain Kit components and checks the result against the repository’s stories.

**Q59b · O1 keeps the project connected if the integration is undone.** If Brain Kit reverts the picker, show what the checkout now renders and flag that the integrated picker is missing. The reviewer can still inspect the approved design in history. The agent can propose recovery without undoing an intentional revert.

## Changing a shared component

**Q33 · O3 makes scope depend on context.** Suppose you say “Make the buttons more compact” while reviewing the inbox. If the toolbar is crowded because of the gaps between buttons, the agent can adjust the toolbar. If several dense toolbars need smaller controls, it can reuse or introduce a compact button variant. A request to change button density throughout the product points to the shared default.

Before accepting a consequential change, compare affected screens before and after at matching widths and states. Include a less obvious use, such as a confirmation dialog, and flag anything the agent could not verify. In an interactive session, you see that comparison before deciding. In an unattended session, the agent reviews and saves it, then proceeds within the original task’s scope and permissions.

## Visual inspiration

**Q34 · O3 allows active design research.** For a new attachment flow, the agent might study how other products keep image annotations visible during review. It can try that idea in one direction using the project’s controls, then link the reference and explain what it borrowed. If the example relies on dragging, the project’s keyboard requirements still apply.

Research permissions are configurable for interactive and unattended work. With public research disabled, the agent can still explore using local project examples, supplied material and the available inspiration library.

**Q64b · O3 includes structural capture in the first release.** For example, capture a reference page with its picker open, then inspect just the selected row. Preserve the URL, viewport and visible state. The agent can inspect the row’s DOM structure, computed typography and spacing to explain how the label and description form a group. It can apply that idea to **1b** using Brain Kit’s own controls and tokens. A supplied screenshot alone supports visual observations. The agent identifies any inferred measurements as estimates.

**Q35 · O1 keeps preferences project-specific.** If you favor dense toolbars in Brain Kit, a different agent can use that feedback when continuing the same project. An unrelated project starts with its own brief and design rules. You can deliberately reuse a reference from the inspiration library without carrying over the earlier project’s comments, preferences or locks.

## Reviewing a round in the coding conversation

**Q36 · O3 prioritizes live comparisons inside the coding environment.** In T3 Code, you should be able to try a picker, compare it with the original and reply “Keep the footer of 1d” in the same conversation. If live interaction is unavailable, show labeled screenshots at matching states and widths. The canvas link opens the exact round so references keep their meaning when you switch surfaces.

T3 Code documents interactive MCP Apps. Interaction requires a running agent session. The [host integration checks](04-agents-and-models.md#inline-design-comparisons) still need to establish whether real Storybook and Histoire previews work inside that host.

**Q37 · Pi is the second independent agent.** Imagine starting round 1 in a Pi terminal and opening its canvas link. You type “Keep the footer of 1d” on the canvas. The same Pi task should receive the reference and render, then produce round 2. Pi 1.10.0 skips interactive MCP Apps, so use labeled captures where the terminal can display them and link to the live canvas. The model still needs the actual images even when the terminal only displays text.

The [Pi experiment](04-agents-and-models.md#pi-feedback-and-images) verified that a label and PNG could reach an idle Pi session. A small optional extension looks promising for an existing terminal. When the canvas starts Pi, it can use Pi’s own RPC interface. These are proposed integration choices.

### Returning to a design

**Q38 · O2 resumes the original task when possible.** You close Pi after round 1. The next morning you open the canvas and say “Keep the footer of 1d and show me three new directions.” With a [persistent connection](17-architecture-plan.md#installation-scope), the workspace saves your request, resumes the verified Pi conversation and delivers it once. If a temporary connection ended, the request waits for you to reconnect. Round 2 appears in the same design session.

If that conversation is gone, the workspace asks which agent should continue. You can choose a fresh Pi session or Codex in T3 Code. The chosen agent gets the brief, exact references and renders, constraints, decisions and pending request. Both canvases stay intact. The original task’s permission limits still apply. The [recovery experiment](04-agents-and-models.md#resuming-a-closed-task) shows why the workspace needs to verify the conversation before sending feedback.

### Returning after the source changes

**Q39 · O2 updates active exploration automatically.** Suppose another agent changed Brain Kit’s shared buttons while you were away. When you return to round 2, the current picker and active alternatives use the updated buttons. You can still open the original round 1 and see exactly which footer you meant by “keep the footer of 1d.” A source refresh preserves the round number and records a new revision of each affected alternative.

**Q90 · O2 lets you try [refreshed alternatives](../product-spec.md#w7--return-to-a-feature-or-work-in-parallel) immediately.** The updated **2b** shows **Awaiting review**. You can try it while the agent is closed. Refreshing alone makes no model call. When the agent next works on the task, it reviews the refreshed designs. If you say “Lock 2b” first, it reviews the exact **2b** you saw before committing that choice. A later refresh cannot move your request to a different revision.

If the updated button moves “Starts a new linked chat” into a tooltip, the agent should first try to keep the warning visible using the current components. If that conflicts with a new project rule, show the affected case and ask which requirement should change. Keep the existing lock and preserve unaffected work. The [source refresh experiment](05-editing-and-code.md#refreshing-active-exploration) illustrates a conflict that passed both Git and TypeScript checks.

### Starting halfway through a feature

**Q40 · O2 captures the current working tree automatically.** Suppose the coding agent staged a picker heading of “This chat”, then changed it to “Next message” and added a fixture for a pending override. Every alternative starts with “Next message” and the pending override. The staged heading stays untouched. You can compare designs without making a checkpoint commit.

In the [working tree experiment](05-editing-and-code.md#capturing-work-in-progress), the design patch applied to a copy of the unfinished feature. A clean checkout also needed the feature work that the design depended on.

### Reviewing the result

**Q41 · O2 gives you two views of the same design revision.** Suppose the coding agent added the pending override before opening the canvas. You then chose a grid layout for the picker.

| View | What the reviewer sees |
| --- | --- |
| **Design changes** | Compare the chosen design with the working snapshot it was built on. Review the switch from list to grid, the updated story and the new layout test. |
| **Full feature** | Compare the complete task with its original Git commit. Review the pending override, its fixture and the grid layout together with the relevant stories and tests. |

Switching views keeps the chosen design and review state intact. It never stages files or changes what the coding task may apply. The [same-line experiment](05-editing-and-code.md#reviewing-design-and-feature-changes) shows why the full feature needs an explicit account of which changes belong to the task.

**Q60 · O1 uses task history to separate overlapping edits.** Suppose the picker heading, layout and debug flag share one line. If the history ties the heading and layout to this task and the staged debug flag to another task, the agent shows only the heading and layout in **Full feature** and leaves the staged flag untouched. If the flag’s purpose is unclear, the agent shows the proposed split and asks whether the flag belongs to the feature. **Design changes** stays available while that question is open.

### Budgeting unattended exploration

**Q42 · O3 combines project defaults with per-task overrides.** A project can limit the number of rounds and alternatives, elapsed exploration time and model spend where measurable. A particular brief can change those limits. The agent may finish early when it has enough evidence to choose.

**Q62b · O2 sets the initial limits at 3 rounds, 10 alternatives in total and 30 minutes of unattended exploration per task.** For example, the agent might try five layouts for Brain Kit’s picker, refine the best ideas in three more and compare two finalists. If the first round resolves the question, the agent can move straight to state coverage. An established pattern may only need a visual check.

Reaching any one limit stops new exploration. State coverage and required verification remain separate. If the remaining permissions or resources cannot cover them, preserve the work and identify what remains unverified. The [agent usage checks](04-agents-and-models.md#unattended-exploration-budgets) explain why model spend may be an estimate or unavailable.

**Q62c · O2 keeps the original spending ceiling when switching providers.** Suppose a task has a $10 ceiling, has spent $4 and has requests in flight that could cost up to $2 more. If the current provider can only estimate the cost of the next request, automatically switch to a preapproved fallback that can enforce the remaining $4. If outstanding charges cannot be bounded or no eligible fallback exists, pause before making another paid request and explain why.

### When the agent should ask

**Q43 · O2 lets the agent settle reversible visual choices.** Suppose two reviewed layouts for [Brain Kit’s picker](11-brain-kit.md#o1--composer-model-choice-and-cross-backend-handoff) pass all checks. Both make the one-message limit clear. The agent can choose where to place the “Next message” heading, record why and continue. If you have already asked to choose, that request still stands.

The existing picker already defines how long the override lasts. Preserve that behavior during a redesign. For a new setting with no established rule, choosing whether it applies once or changes the chat default would affect future messages. If the brief and repository leave that open, show the alternatives and ask which behavior the user wants. Passing tests or reaching the exploration limit cannot settle that decision.

### Watching a round take shape

**Q44 · O2 lets you compare reviewed alternatives as they arrive.** The canvas reserves positions **1a** through **1e** immediately. If **1d** passes self-review first, you can try it beside the original while the other positions show progress. When **1b** is ready, it appears in its own position without moving **1d** or closing the picker you are using. The [canvas report](12-spatial-canvas.md#revealing-a-round) covers retries and review status.

**Q45 · O3 lets you steer unfinished alternatives in conversation.** Suppose **1b** and **1d** are ready and the other three are still in progress.

- “I really like the header of 1b.” The agent remembers the preference for round 2. The remaining directions in round 1 keep their original brief.
- “Use that header for the rest of this round.” The agent applies the header to **1a**, **1c** and **1e**, then reviews each revised design before revealing it. **1b** and **1d** stay as you saw them.

Neither comment locks the header for future rounds or starts a new round by itself. The agent can acknowledge the scope in a few words, such as “Using 1b’s header in 1a, 1c and 1e.”

### Trying alternatives together

**Q46 · O3 starts with synchronized interactions.** Pick a model in **1b**. The other alternatives and any current UI select the same model wherever possible. You can see **1a** put a check beside the model while **1e** opens its second step for effort choices. If a picker cannot make the selection, it stays visible with an explanation.

Turn off **Sync interactions** to try **1e** on its own. You can explore its second step while the other pickers stay as you left them. The agent can switch modes and inspect the same comparison. The [canvas report](12-spatial-canvas.md#live-comparison-and-repeatable-sharing) describes how to check the outcome in each preview.

### Tracing ideas across rounds

**Q47 · O3 keeps rounds in chronological rows.** The five picker designs **1a–1e** sit side by side. **2a–2c** appear in the row below. Ask “Where did 2b come from?” or show its connections on the canvas. The workspace highlights the header of **1b** and the footer of **1d**. Hide the connections and everything stays in place.

For a [multi-screen storyboard](#exploring-a-multi-screen-workflow), I recommend grouping each round’s workflow rows together and placing the next group below it. This keeps each flow readable from left to right. The [canvas report](12-spatial-canvas.md#tracing-earlier-designs) describes how to follow a reference to a specific step.

### Reading a design comparison

**Q48 · O2 pairs each live alternative with a short title and intent.** The [picker example](#canvas-1--explore-directions) shows the default amount of guidance. The agent still reviews every design before revealing it. You decide when to ask for a critique or a recommendation.

> Which would you choose between 1b and 1c?

For this hypothetical brief, the agent might answer “I’d choose 1b because you can see which settings persist while you’re choosing a model. The two groups take more space. The advantage of 1c is that you can still see the override after closing the picker.” Asking for advice leaves the choice open.

## Distribution

**Q63 · O1 selects [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) for Agentic Design.** The license permits commercial use, modification and redistribution and includes an explicit contributor patent grant. Using the workspace does not change the license of the project being designed.

**Q64 · O1 puts local work and portable session exports in the first release.** For example, export the Brain Kit picker session, open it alongside a matching checkout on another machine and continue from the same rounds, feedback and state canvas. Neither installation needs a shared server. Self-hosted collaboration follows in a later release.

**Q72 · O1 uses one local service per OS user on each machine.** Codex can work on Brain Kit while Pi explores a standalone dashboard. Both connect to the same service on demand. Feedback on the dashboard’s **1b** stays with that task, even if the picker also has a **1b**. Closing either canvas leaves the other project and authorized unattended work running.

**Q73 · O2 lets projects use different execution environments.** A trusted Brain Kit checkout can use its existing Bun toolchain. A newly imported template can build and run in a container on the same machine. If its policy requires a container and none is available, the developer can still inspect the template while execution waits. Brain Kit can keep running.

**Q74 · O3 pairs a Rust service and CLI with TypeScript adapters.** For example, the Rust service schedules a picker preview. A TypeScript adapter opens the story and reports the observed state for that revision. Brain Kit still builds with Bun. The service keeps the design session available if the adapter exits.

**Q75 · O4 selects Vue, TypeScript, Vite and Histoire for the workspace.** Once the external workflow works reliably, use Agentic Design on its own Vue components and Histoire variants. Keep Brain Kit as the independent React and Storybook pilot.

**Q75b · O3 supports [three ways to integrate Agentic Design](17-architecture-plan.md#embedding-agentic-design).** A host can use the TypeScript SDK with its own UI, open the full workspace inside the host or embed just the comparison viewer beside a coding conversation. All three operate on the same task. The picker shown in that viewer is still Brain Kit’s React component, rendered through its own Storybook.

**Q76 · O2 puts the SDK and full workspace embedding in the first release.** A coding environment can use the SDK to find the active picker task and open that task in the embedded workspace. The comparison viewer works inside the workspace from the start. Shipping it separately for hosts to embed follows later.

**Q83 · O3 supports both [connection modes](17-architecture-plan.md#installation-scope) from the first release.** Connect Pi once for regular use or temporarily for one coding session. Either way, feedback can reach an idle task without a manual prompt. Closing the canvas keeps the connection active. Ending a temporary connection leaves no persistent host configuration.

**Q84 · Linux, macOS and WSL2 are first-release targets.** Run the same Brain Kit workflow on each. WSL2 needs its own installation and recovery checks, including access to the workspace and live previews from a Windows browser.

**Q87 · O2 includes [remote development](17-architecture-plan.md#remote-development) in the first release.** Run T3 Code, Codex and Brain Kit on a VPS. From a laptop, open the canvas through an existing secure tunnel, try the picker alternatives and send feedback to that same task. Agentic Design keeps the session on the VPS. The existing environment establishes and restores the tunnel. Shared team sessions remain a later release under D68.

**Q65 · O2 includes the complete project lifecycle in the first release.** Start a picker from a brief using a [configured stack or template](#starting-a-new-project). Keep it standalone or [adapt it to Brain Kit](#integrating-a-standalone-design) and continue the same session against the verified checkout. Whether the user starts on the canvas or in the coding conversation, the existing agent can deliver the approved changes within the task’s permissions. Direct model APIs follow later.

**Q64c · O2 lets reviewers open the first release’s exports without installing Agentic Design.** For example, export **1b** beside **1d** as a PNG, the locked picker’s state canvas as a PDF and **2b** as a [runnable HTML prototype](07-portability-and-outputs.md#output-paths-and-tools). A reviewer can open the picker, change the model and dismiss it using the bundled interactions. Identify any steps that still require an external service. To continue designing, use the portable session export.

**Q64d · O2 supports archive recovery in the first release.** For example, open a downloaded standalone Claude Design project, browse its pages and try a supported interaction using the original assets. If an image is missing or a page needs an unavailable service, identify the affected page and keep the rest accessible. Anthropic’s [documented archive limits](01-claude-design.md#findings) exclude chats and comments. The importer cannot reconstruct those conversations from the archive alone. Compatibility still needs verification against real exports.

**Q63b · O2 chooses a hybrid workspace for the first self-hosted deployment.** Two teammates can explore the same picker session, try the alternatives and review the state canvas. If one comments on the header of **2b** while the developer’s machine is offline, the workspace keeps the feedback with the exact task and revision. It shows the comment as pending until the local agent acknowledges it. The team can then review the updated result in the same session.

The team server coordinates collaboration. The developer’s machine runs the agent, previews, tests and authorized Git operations. The [self-hosting research](06-local-and-self-hosted.md#self-hosted-workers-and-sharing) also considers server-side execution, which remains a separate future decision.

## What the research changed

- **F1 · Start inside Brain Kit’s existing Storybook.** The pinned public revision exposed 2,327 stories and 169 docs entries. The existing Claude Design exporter’s filter skips 16 story files representing 77 stories, including a real composer fixture. In a disposable copy, 18 focused browser checks passed across Dark and Paper. The local MCP service returned documentation and previews. [Measurements](11-brain-kit.md#observed-in-a-disposable-public-snapshot)
- **F2 · Compare the actual UI state.** A 390 px touch viewport still showed the desktop picker in the standalone story. Supplying the phone input selected the bottom sheet. The production caller derives that input from a breakpoint. Carry fixture, args, viewport, theme, input mode and relevant app state together. Flag a candidate that cannot reproduce them. [Responsive experiment](11-brain-kit.md#why-matching-the-viewport-is-insufficient)
- **F3 · Separate a preview from a production change.** Native Storybook Controls already persisted simple object stories in a separate v11 development fixture. A static build only changed the preview. Another experiment showed a shared style change altering an older story that still passed its behavior checks. Show the code scope and affected uses before selection. [Experiments](09-storybook-experiments.md)
- **F4 · Feedback needs a return path.** A CLI and MCP tools let an agent operate the workspace. T3 Code documents external thread operations. Pi accepted a labeled image through RPC and an extension in isolated tests. Save feedback with the design until the intended task acknowledges it. Delivery to a working agent and recovery after disconnect still need testing. [Agent options](04-agents-and-models.md#two-entry-points-into-one-design-session)
- **F5 · Keep library support independent of the pilot.** Brain Kit’s similarly named SDK provides app contracts. [UI SDK](https://ui-sdk.dev/) supplies reusable interaction behaviors and framework adapters. React and Vue fixtures verified keyboard operation and a component-specific agent action in both Storybook and Histoire. [Shared experiment](13-storybook-alternatives.md#one-component-four-ways-to-exercise-it)
- **F6 · Check what the user sees.** A keyboard action changed the live button to Saved. The declared story input still said Unsaved. The agent could see the actual value through UI SDK and Histoire’s live DOM inspection. A fresh MCP screenshot captures a separate render. Record which instance and revision the agent reviewed. [Live inspection](13-storybook-alternatives.md#what-histoire-adds-for-an-agent)

## What I would test next

Can a person say “I like the header of 1b, keep the footer of 1d” without selecting anything and get a genuinely varied second round where the header can evolve and the footer stays fixed? After locking 2b, can they refine one edge case and find it in the same place after reopening with another agent?

When they reconsider the layout, can they try round 3 without disturbing 2b, then lock 3c and see which of the original cases still need verification?

## Report index

The first research round covers the product and Brain Kit. The follow-up on Storybook alternatives combines three independent GPT-6.2-sol reports with a shared component experiment. Reference codes inside each report are local to that report.

| Report | Use it to answer |
| --- | --- |
| [01 · Claude Design](01-claude-design.md) | Which standalone capabilities and newer additions define parity? Includes a 16-row comparison with intentional exclusions. |
| [02 · Storybook](02-storybook.md) | What can we discover, control, edit, test and publish with local and published Storybooks? |
| [03 · Starters and UI SDK](03-starters-and-ui-sdk.md) | How can we bring in a repo, scaffold a project, use real libraries, and preserve tokens and upgrades? |
| [04 · Agents and models](04-agents-and-models.md) | How can the web app drive an agent and the agent drive the full product? |
| [05 · Editing and code](05-editing-and-code.md) | What owns an edit, what happens to concurrent variants, and when must a conflict be shown? |
| [06 · Local and self-hosted](06-local-and-self-hosted.md) | How do previews, workspaces, sharing, permissions and recovery change for self-hosting? |
| [07 · Portability and outputs](07-portability-and-outputs.md) | How do archives, capture, design files, HTML, PDF, editable slides and partner exports differ? |
| [08 · Design quality](08-design-quality.md) | How can humans and agents judge distinct directions, accessibility, brand fit and quality? |
| [09 · Storybook experiments](09-storybook-experiments.md) | Which assumptions held in small, controlled React and UI SDK tests? |
| [10 · Existing projects](10-existing-projects.md) | Which parts do existing open-source products already handle, and where would independent work add value? |
| [11 · Brain Kit](11-brain-kit.md) | What does the actual project provide, where does the manual transfer lose context, and what ran successfully? |
| [12 · Spatial canvas](12-spatial-canvas.md) | How could a large board keep selected alternatives live, synchronized and accessible? |
| [13 · Storybook alternatives](13-storybook-alternatives.md) | Which tools can support an agent-driven canvas, and what worked on the same UI SDK component? |
| [14 · Component explorers](14-component-explorers.md) | How do Histoire, React Cosmos, Ladle and Preview.js compare for discovery, embedding and setup? |
| [15 · Agent tooling](15-agent-tooling-alternatives.md) | What can DesignBench, Open Artifacts and Layout already do with project source and alternatives? |
| [16 · Browser tests and app routes](16-browser-test-alternatives.md) | When can Playwright, Cypress or Vitest drive a workflow, and what does a live preview still need? |
| [17 · Architecture plan](17-architecture-plan.md) | Which engineering choices and risks came before the code? The [current architecture](../architecture.md) describes what was built. |
| [18 · Patch plan](18-patch-plan.md) | Why does an approved design get a separate implementation, and how did the four pilot exercises go? |

Full replacement still includes design-system onboarding, references and capture, conversational design iteration, review and collaboration, standalone projects, presentations and exports. The Brain Kit exercise tests the most important workflow first. Authenticated Claude Design behavior, exact partner interoperability, design quality, canvas performance and full agent equivalence remain unverified.
