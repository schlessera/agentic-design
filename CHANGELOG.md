# Changelog

Changes that users can notice, per release. Downloads and full lists of commits are on the [releases page](https://github.com/schlessera/agentic-design/releases).

## 0.10.0 · 2026-12-29

**Before you update**

- Docker previews use a new image. The updater builds it. If you build it yourself, do it once more with the tag `agentic-design-preview:3` ([command](packaging/README.md#optional-docker-build-isolation)).
- A reverse proxy before a private server should allow requests of 800 seconds.

**Added**

- `design storage`, `design prune` and `design delete` show and free the space that designs use.
- A project can describe its previews in `.agentic-design/project.json`: package, first story, files to include, a command that generates files, and stories that are complete screens.
- A **Reset** button for a preview that was used.
- A host page can embed only the comparison or only the feedback panel, and pass the selected design between them ([guide](packaging/README.md#embed-the-comparison-or-the-feedback-panel-alone)).
- An agent that stops an implementation or a state check can leave its question or reason in Studio. You can answer it there, and the agent continues with the same draft. The time limit of an implementation does not run while the question is open.
- Repositories with submodules can be opened. Designs can read a submodule but not change it.

**Changed**

- Patches, backups and copies no longer block other requests while they write files.
- Tasks with many stories and revisions are much smaller on disk and load faster.
- An update removes releases that are older than the previous one.
- A Brain Kit design that names no story opens the project's own `pinned-handoff-unavailable` story. Before, it opened a story that Agentic Design added.

**Fixed**

- Previews use the real Storybook and Histoire configuration of the project, with relative stories, addons and static folders.
- Build workspaces stay consistent after a failed or cancelled build, and edits from a failed build are kept.
- Arguments that a design sets now reach stories that do not set them.
- Feedback that was not sent stays after a lock, a view change or a reload.
- Feedback is offered again if its queued message was removed in T3 Code or Pi.
- `design connect t3` shows why T3 Code refused a message. If the thread has a higher permission mode than the sign-in allows, it says so and stops.
- The impact check follows path aliases, so a shared change can no longer skip its review.
- Slow uploads and long requests between paired machines can finish. A caller no longer gives up before the work that it asked for.
- A damaged or interrupted upload no longer stops the server from starting.
- A checkout with a merge conflict can be opened, and an interrupted refresh no longer looks current.

## 0.9.0 · 2026-12-17

- Previews build and render faster. Build workspaces, bundlers and Chromium stay warm between builds.

## 0.8.0 · 2026-12-17

- Implement an approved design in a separate, scoped patch. The reviewer chooses what it may change, and the registered checks must pass before it can be applied.

## 0.7.2 · 2026-12-16

- Previews stay stable while you scroll.
- Studio shows formatted release notes and asks for a reload after an update.

## 0.7.1 · 2026-12-16

- Docker preview images update together with the release.

## 0.7.0 · 2026-12-16

- Previews can be limited to the package that a design needs.
- Reviews of several states can be recorded together.
- Studio feedback can go to the T3 Code thread that created the task.
- T3 Code threads connect to themselves. Sign-in works on a machine without a browser by pasting the address.
- Task links go through a paired worker that shares the task.

## 0.6.0 · 2026-12-15

- `design logs` traces requests across Studio, servers and agents.
- Studio shows the activity, model and transcript of a Pi session.
- Claude threads in T3 Code and T3 Code over Tailscale HTTP can connect.
- Comparison previews no longer render twice.

## 0.5.0 · 2026-12-15

- Workers can build previews in Docker on the server, if the developer allows it for a checkout.

## 0.4.0 · 2026-12-15

- Workers share single tasks with a private central Studio. Code, agent and patches stay on the worker.

## 0.3.1 · 2026-12-15

- Updates can be started from Studio and wait until a machine is idle.

## 0.3.0 · 2026-12-15

- Private central Studio with paired devices and coordinated updates.

## 0.2.0 · 2026-12-15

- `design init` sets up a project and connects coding agents.

## 0.1.1 · 2026-12-15

- Installation through npm, and archives for Linux and macOS.
- Permissions for a checkout survive a refresh.
- `design stop` waits until the service has ended.

## 0.1.0 · 2026-12-15

- First version, published on npm only: explore live alternatives, combine and lock them, complete every state, and apply one verified patch.
