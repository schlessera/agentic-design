# Agentic Design · Implementation milestones

**Release roadmap and validation plan · Updated for 0.10.0** · [README](../README.md) · [Changelog](../CHANGELOG.md) · [Product scope](product-spec.md#scope) · [Architecture](architecture.md) · [Private central Studio](../packaging/server.md) · [Evidence and risks](research/17-architecture-plan.md#evidence-and-unresolved-risks)

## Status

<p align="center">
  <img src="../assets/docs/milestones-roadmap.svg" width="100%" alt="Roadmap. Shipped in 0.1 to 0.10: milestones MS1 to MS6, dogfooding DG1, hybrid Studio LT1, diagnostics, scoped previews, verified implementation, warm builds and separate embedded tools. Later: LT2 direct model APIs, LT3 embeddable state gallery, LT4 presentations and PowerPoint">
</p>

| Release | What it added |
| --- | --- |
| 0.1 | The local workflow of `MS1` to `MS6`, and the workspace used on itself (`DG1`) |
| 0.2 | Guided setup and agent skills |
| 0.3 to 0.5 | `LT1`: private central Studio, updates when idle, worker checkouts, optional server builds |
| 0.6 | Diagnostics across Studio, servers and hosts. Claude threads in T3 Code |
| 0.7 | Scoped previews, faster review, feedback delivered to the original T3 Code thread, Docker images that update with the release |
| 0.8 | [Implementation of an approved design](architecture.md#implementation-and-delivery) in a scoped and verified patch |
| 0.9 | Build and render processes that stay warm |
| 0.10 | Commands that free disk space, the real explorer configuration of a project in previews, comparison and feedback as separate embedded tools |

The [changelog](../CHANGELOG.md) has the details. Open work is tracked in the [GitHub issues](https://github.com/schlessera/agentic-design/issues) with the label `epic`, and the next goals are under [later releases](#later-releases).

**The sections `MS1` to `MS6` below are the plan from before 0.1.0.** They define what each milestone has to demonstrate. They do not record which demonstrations were done. What is checked today are the [automated tests](../CONTRIBUTING.md#tests), the release checks for [macOS](../packaging/README.md#native-macos-release-check) and [WSL2](../packaging/README.md#native-wsl2-release-check), and the pilot with its results in [report 18](research/18-patch-plan.md).

## Sequence

**Prove that a comment on a live design reaches the right coding task and produces one corrected alternative, even after a retry.** Then expand that path to five alternatives, a locked design, and a verified Brain Kit patch. The first demonstration exposes the hardest integration failure while the UI is still small.

| Milestone | Outcome | Depends on |
| --- | --- | --- |
| [MS1](#ms1--feedback-reaches-the-original-task) | A real picker edit goes from the agent to the canvas and back. | A disposable Brain Kit checkout and test sessions in T3 Code with Codex and in Pi. |
| [MS2](#ms2--a-reviewable-brain-kit-change) | A reviewer combines alternatives and receives a reproducible patch. | MS1. |
| [MS3](#ms3--unattended-and-parallel-work) | Automatic work respects task authority, review decisions and checkout changes. | MS2. |
| [MS4](#ms4--native-explorers-and-embedding) | Both frameworks, both explorers and an embedded workspace complete the workflow. | Start the Vue and Histoire path after MS1. Use MS2 and MS3 for full parity. |
| [MS5](#ms5--from-a-brief-to-an-existing-codebase) | A project starts without Git and continues in a real checkout. | Start from MS1’s project model. Reuse MS2’s delivery and MS3’s recovery checks. |
| [MS6](#ms6--a-portable-local-release) | Clean Linux, macOS and WSL2 installations reproduce the release workflows and open the promised outputs. | MS3–MS5. Test packaging and a real archive early. |

[Dogfooding](#dg1--use-the-workspace-on-itself) starts when the external workflow is reliable and the workspace can preview its own UI. It can run alongside MS3–MS5.

## MS1 · Feedback reaches the original task

Use the [Brain Kit picker](research/11-brain-kit.md#o1--composer-model-choice-and-cross-backend-handoff) in a disposable checkout with fictional data. Stage one change, edit the same file again and include a new fixture and a deletion. Keep the current picker and one changed alternative live. Build only the local service, CLI, SDK operations, host connections and Vue comparison needed for this round trip. Use the real explorer, source copies and revision records from the outset.

| Step | Demonstration | Evidence |
| --- | --- | --- |
| F1 · Bind | Start in the coding conversation, then repeat from the canvas. Use Codex in T3 Code and Pi independently. Exercise persistent and temporary connections for each combination. For a [temporary canvas start](research/17-architecture-plan.md#installation-scope), select a session connected for this run and give the brief on the canvas. Start an unrelated task in the same checkout. | Eight runs. Each records the project, host session, connection mode, task, starting snapshot, delegation policy and source, next decision maker and separately authorized operations. |
| F2 · Review | Ask for one alternative, **1a**. Change the actual picker source, render the handoff case and have the generating agent identify a visual detail omitted from the prompt. Interrupt one adapter attempt and retry. | Only the current attempt can reveal **1a**. Retain the source diff, exact image and agent observation. Withhold the image in a separate run and verify the alternative stays pending. |
| F3 · Return | Reopen the canvas. Capture two different focused rows in the same revision and case of **1a**. Reference the first observation in “Keep the footer of 1a and shorten the heading. Show me one more variation.” Close the canvas and lose the first delivery acknowledgment. | The original task retrieves the first image and produces exactly one **2a**. Its footer matches the requested revision. Repeat without an original capture and verify a replay or missing evidence is labeled. No issue, pasted screenshot or manual agent prompt is needed. |
| F4 · Recover | Repeat with an idle agent, a busy agent, an unrelated question awaiting an answer and a closed task. End a temporary session and restart a persistently connected host. Try an empty conversation carrying the expected ID. | Preserve the question. Reconnect persistent setup and verify task authority. After temporary access ends, queue feedback until reconnection. If identity cannot be verified, ask who should continue. The unrelated task receives nothing. |
| F5 · Verify | Open the updated picker through the actual composer in the disposable copy. Compare the original checkout and index with their starting state. | The running app shows the correction. Original files and staging are unchanged. Link one feedback receipt to one resulting round and its reviewed revision. |

**Additional exit checks** · Use the [engineering defaults](research/17-architecture-plan.md#engineering-choices-for-planning) in the same picker workflow.

| Ref | Required result |
| --- | --- |
| D90 · Temporary access | End each temporary session. Verify unchanged host configuration and pending feedback. For workspace-launched Pi, check the managed process and binding have ended. |
| D92 · Delegation | Give Pi the same reported instruction under both policies. Verify the decision holder changes only with sufficient confirmation, “let me choose” takes precedence and permitted operations never expand. Check both surfaces before building the full lock and patch workflow. |
| D93 · Remote access | In addition to the eight runs, repeat the picker round trip with T3 Code, Codex and Brain Kit on a remote machine. Use an existing secure tunnel from a second machine. Interact with both live previews, disconnect after feedback is saved and reconnect to exactly one **2a** in the original task. |
| T4 · Recovery | Stop the service before feedback commits, then in a separate run after commit but before dispatch. Retry the uncommitted request with the same ID. Recover the committed request automatically. Each run produces one receipt and one **2a**. Restore a backup, verify references and flag a deliberately missing image. |
| T7 · Capture | Save a file during capture and separately move the base commit. Retry or flag each inconsistent capture before rendering. Verify a consistent snapshot, unchanged sibling copies and no workspace edits to the checkout or index. |

**Exit.** Demonstrate automatic continuation in all eight connected runs. A host acknowledgment proves only that the host received a message. Record whether the model received the image and whether the person could interact with a preview [inside the coding conversation](research/04-agents-and-models.md#inline-design-comparisons) separately. A connected route that requires someone to prompt the agent again fails this milestone.

**Checks** · AC01, AC23, AC57, AC66

## MS2 · A reviewable Brain Kit change

Start a new task for the same feature with the current picker plus **1a–1e**. Reveal each option after review. Keep **1d** open and focused as a delayed **1c** appears. Compare the two canvas implementations and native preview strategies in [R2](research/17-architecture-plan.md#evidence-and-unresolved-risks). Record cold and warm time to the first and sixth live tile, memory, disk, focus loss and interaction latency. Reject any path that changes native behavior.

Combine the header of **1b** and footer of **1d** into a second round. Lock **2b**, review both views, inventory the states and revise the unavailable case in place. Reopen exploration without losing state work. Exercise the same references from a TypeScript script with no UI dependency.

**T5 · Early container check.** Repeat one native picker preview in a container. Verify the isolated preview loads in the canvas, Playwright can interact with it and capture the result, and cancellation cleans up owned processes. MS5 covers the full execution policy.

**D35 · Inline comparison in T3 Code.** Demonstrate interaction with live alternatives inside the conversation and verify the resulting observation reaches the task. If the installed host prevents this, reproduce and document the specific restriction, demonstrate labeled captures linked to the exact round and obtain agreement on that fallback before closing MS2.

**Exit.** Reapply the app, story and test patch to a copy of the exact unfinished feature. Reproduce the reviewed result after a restart. Verify both diff views and [BK1–BK4](product-spec.md#brain-kit-behavior-that-must-survive) through the real composer. Preserve unrelated edits and staging. Check that the reviewer can tell which settings persist and what switching backends does.

**Checks** · AC02–AC05, AC07–AC08, AC10–AC16, AC22, AC58, AC63

## DG1 · Use the workspace on itself

Once MS2 can reliably produce and reproduce a verified external change, use the first working Vue and Histoire path from MS4. Keep a working installation available while changing a separate copy. Take the next suitable UX task, such as finding states that still need review.

**Exit.** Use the ordinary agent, both canvases and a real patch to Vue components, Histoire variants and tests. Compare missed cases, false alarms and time to the first unresolved case. Record whether the change helped. Continue testing Brain Kit independently.

**Checks** · AC39–AC41

## MS3 · Unattended and parallel work

Run the complete picker task from each host and from the canvas with each host, then unattended with the browser closed. Exercise project defaults, mandatory review, bounded spend, human takeover and delivery permissions. Give two tasks competing locks. Refresh the source mid-round, interrupt application and reconcile before retrying.

**D94 · Combined delivery.** Give Codex and Pi separate checkouts and different permissions. Verify [one delivering task](research/17-architecture-plan.md#one-delivering-task) owns the target snapshot, combined costs, verification and patch. Move the target before application and require fresh verification. Retry after a lost PR acknowledgment and attempt to deliver the superseded patch. Expect one PR. Repeat with conflicting restrictions and ambiguous ownership in separate runs. Both must pause before delivery.

**D95 · CI review scope.** Exercise [both evidence paths](research/17-architecture-plan.md#optional-ci-verification) with protected base rules. Require review for a catalog-only change, retain the mandate when a submission removes it and invalidate affected cases when a shared button changes on the target branch. Contrast an unrelated file change under precise tracking with the same change under package-wide coverage. Verify CI explains the difference and accepts updated evidence for the proposed merge.

**D96 · Review after refresh.** With the agent closed, change a shared button. Try the updated **2b** while it shows **Awaiting review**. Verify zero wake-ups and model calls from the refresh alone. Exercise review on task resumption and on a lock request in separate runs. Change the source again during review and verify the late result cannot lock or deliver the replacement.

**Exit.** A reserved choice survives a late automatic decision. A compatible merge yields one accepted direction with both originals traceable. An incompatible merge waits. Demonstrate review-only, PR and merge behavior in authorized test repositories. Verify unsigned evidence through both CI paths, including stale inputs and the limits of [private fixture evidence](research/17-architecture-plan.md#optional-ci-verification).

**Checks** · AC17, AC19–AC21, AC29–AC32, AC44, AC51–AC54, AC64, AC68, AC70–AC72

## MS4 · Native explorers and embedding

Start with the workspace’s own Vue components in Histoire and one native preview nested inside a React host embedding the workspace. Test focus, reconnect and the selected task before expanding the catalog. Complete the picker and a connected multi-screen flow in all four React/Vue and Storybook/Histoire combinations, through both entry points and unattended.

**Exit.** Review native patches and app behavior for every combination. Preserve existing UI SDK behavior in a dedicated fixture. Exercise both explorers in one checkout, optional **Design this** actions, development-only selection and a library with a simulated screen. A full embedded task retains its original references and permissions.

**Checks** · AC09, AC35–AC36, AC38, AC43, AC59, AC61–AC62, AC65

## MS5 · From a brief to an existing codebase

Start from a curated starter, a compatible stack and a Git template. Explore without a baseline, combine visual foundations, refine states and resume locally without Git. Test permitted reference capture and project boundaries. Exercise concurrent projects and required isolation, including an unavailable container engine.

**Exit.** Compare an approved standalone design with its adaptation to a checkout. Fail verification once and preserve the standalone source. Switch only after verified application. Undo the integration and confirm the checkout stays authoritative while earlier references still resolve.

**Checks** · AC06, AC24–AC28, AC42, AC46, AC55–AC56

## MS6 · A portable local release

On clean Linux, macOS and WSL2 installations, verify both connection modes, startup, reconnect, cancellation and cleanup. Record results for each platform. For WSL2, exercise the Windows browser against the service and previews inside the distribution, including recovery after a distribution restart.

Repeat the remote picker run with the current UI plus five alternatives. Verify isolated origins, live interactions, progress and feedback recovery across a tunnel interruption. Open the next round through the same forwards. Record the tested browser, tunnel setup and any limitations.

Exercise the complete workflow with two eligible model providers and the browser closed. Use a project with neither explorer installed. Decline permanent setup, export its session and recreate temporary Storybook against a second checkout. Verify license and third-party notices.

**Exit.** Open PNG, PDF and interactive HTML outputs independently. Import an authorized multi-page standalone Claude Design archive and identify missing assets or unavailable interactions. Preserve originals. A scripted walkthrough cannot establish archive compatibility. Report any unmet [first-release commitments](product-spec.md#scope) before claiming readiness.

**Checks** · AC18, AC33–AC34, AC37, AC47–AC49, AC67, AC69

## Later releases

| Scope | Dependency and evidence | Checks |
| --- | --- | --- |
| LT1 · Self-hosted collaboration *(shipped in 0.3 to 0.5)* | Private central Studio (`design server`), paired clients/browsers, outbound hybrid worker checkouts keeping code, Chromium, agents, and patch confirmation local, and optional server Docker preview builds ([server guide](../packaging/server.md)). | AC45 |
| LT2 · Direct model APIs | Reuse the verified delivery path. Demonstrate full coding and delivery with the same authority checks and no external coding agent. | AC50 |
| LT3 · Individual design tools *(comparison and feedback panel built, state gallery open)* | A host can embed [one tool](../packaging/README.md#embed-the-comparison-or-the-feedback-panel-alone) and pass the selected design between them. The state gallery follows when a host needs it. | AC60 |
| LT4 · Presentations | Choose what a slide is made from: a design revision, or content that the agent writes for the deck. Then extend the exports. The [research on output formats](research/07-portability-and-outputs.md) lists which elements can stay editable. | AC73 |
