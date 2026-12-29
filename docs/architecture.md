# Agentic Design architecture

**Describes the code on `main`** · [README](../README.md) · [Product specification](product-spec.md) · [Installation](../packaging/README.md) · [Private central Studio](../packaging/server.md) · [Contributing](../CONTRIBUTING.md)

One Rust service holds all design state. The CLI, Studio, coding agents and scripts are clients of that service and use the same operations. TypeScript adapters build previews, render them in Chromium and talk to coding hosts. The agent does the design work in ordinary source files. The service records which files each design was built from, what the reviewer saw, and what was decided.

<p align="center">
  <img src="../assets/readme/architecture.svg" width="100%" alt="System architecture: Studio, coding agents, CLI, MCP and SDK connect to one Rust service backed by SQLite, disposable source copies, separate-origin native or Docker previews, confirmed patch delivery, and an optional private central Studio with outbound workers">
</p>

The plan that came before the code is kept as a dated record in [research report 17](research/17-architecture-plan.md). Where the two differ, this document and the code are right.

[Parts](#parts) ·
[Service](#the-service) ·
[Operations](#operations-and-access) ·
[Stored state](#stored-state) ·
[Files](#files-and-retention) ·
[Source](#source-isolation) ·
[Previews](#preview-builds) ·
[Captures](#captures-and-review) ·
[Studio](#studio) ·
[Agents](#connected-agents) ·
[Delivery](#implementation-and-delivery) ·
[CI](#ci-verification) ·
[Remote use](#remote-development) ·
[Limits](#known-limits)

## Parts

| Part | Folder | Job |
| --- | --- | --- |
| Service and CLI | [`src/`](../src) | One binary, `design`. State, access rules, source copies, build and render processes, patches, CI verification |
| Studio | [`web/`](../web) | Vue 3 workspace that the service serves |
| Preview adapters | [`adapters/explorers/`](../adapters/explorers) | Find the package and stories, build Storybook, Histoire or app previews, analyze which code a change affects |
| Host adapters | [`adapters/hosts/`](../adapters/hosts) | Connect T3 Code and Pi sessions to a task |
| Scripts | [`scripts/`](../scripts) | Chromium renderer, MCP server, exports, guided setup, network gateway and workers, packaging, test runner |
| SDK | [`sdk/`](../sdk) | Typed client for scripts, embedding of the workspace or one tool, explorer and inspector integration |

The Rust modules have two layers. The base layer knows what a task is and where it is stored: `catalog`, `checkout`, `limits`, `logs`, `model`, `runs`, `runtime`, `scope`, `source`, `status` and `store`. The features and the API are built on it. The base does not use a feature, and no two modules use each other. [`tests/modules.test.ts`](../tests/modules.test.ts) checks both rules.

## The service

There is one service per data directory, which is `DESIGN_HOME` or `~/.local/share/agentic-design`. The first command starts it in the background. `service.json` in the data directory holds its port and token, and lock files prevent a second one. A command from another version does not use a running service. It asks for `design stop` first.

The service listens on `127.0.0.1` only. An operation is `POST /api/<operation>` with JSON input and a bearer token. The service also checks the `Host` and `Origin` headers. Each preview has an origin of its own, `http://<attempt>.localhost:<port>`, so project code in a preview cannot read Studio or another preview.

The time limits that several processes must agree on, such as ten minutes for a build, are in [`scripts/limits.json`](../scripts/limits.json). Both languages read this file. A caller always waits longer than the work that it asked for.

## Operations and access

An operation is one row in a table: its name, its handler and its rules. [`src/api.rs`](../src/api.rs) defines the rules, and each area has a module in [`src/api/`](../src/api). The CLI (`design call`), the MCP server, the SDK and Studio all use these operations.

| Access | Who may call |
| --- | --- |
| Private | The CLI and coding sessions, which hold the service token |
| Manager | Also a Studio session for all projects |
| Workspace | Also a session that is paired with the one task it asks for |
| Open | Everyone. Only the exchange of a one-use pairing code is open |

**An operation is private unless its row opens it.** A pairing link holds a code that works once and expires after five minutes. An embedded workspace gets a session for one task and one exact host origin, valid for 24 hours.

Two rows of a table need more than access:

- *Decisions of the reviewer.* An agent cannot take a decision that belongs to the reviewer by calling the operation. The reviewer decides in Studio, or in a terminal with `design confirm`, `design apply` or `design undo`, which ask first.
- *Exclusive work.* Removing files waits for all other requests and builds, and runs alone.

## Stored state

`design.sqlite` runs in WAL mode with `synchronous=FULL`. It has two tables: `tasks`, with one JSON document per task, and `profile`, with the location of the data directory. The document is the `Task` type in [`src/model.rs`](../src/model.rs). It contains the brief, revisions, observations, feedback, states, locks, implementation candidates and references.

A change loads one task, changes it and saves it in one transaction. A feedback receipt, its inbox entry and the reserved alternatives are therefore saved together or not at all. Accepting a combined design changes two tasks in one transaction.

A caller sends no version number of the task. **Late work is refused by its identity.** Every build attempt, claim, patch and baseline has its own ID, and the transaction checks that the ID is still the current one. A build that was replaced can finish, but it cannot change the task.

- Status words are part of the saved format. [`src/status.rs`](../src/status.rs) lists them. A word from a newer version survives a load and a save by an older one.
- Story lists are stored once per content, because a large project repeats thousands of stories in each build ([`src/catalog.rs`](../src/catalog.rs)).
- When the service starts, a build that was running becomes `interrupted` and a verification that was running becomes `blocked`. Both can be repeated.

## Files and retention

| Location in the data directory | Content |
| --- | --- |
| `tasks/<task>/<editor>/source` | A working copy that an agent edits |
| `tasks/<task>/<attempt>/snapshot` | The sealed source of one build |
| `tasks/<task>/…/<sha256>.png` | Captures, stored by their hash and checked on every read |
| `tasks/<task>/deliveries/<patch>` | Patch, journal, before-images and check results |
| `jobs/<attempt>/site` | The built preview |
| `cache/workspaces` | Build workspaces with installed dependencies |
| `projects/` | Projects that were started or imported without a repository |
| `inspiration/` | References that a person saved for reuse |
| `network/` | Releases, sharing settings and server builds |
| `logs/` | Diagnostic records without user text or paths |

**Designs do not expire.** Every revision keeps its source, preview and evidence until somebody deletes the design. These parts are bounded:

- A working copy is removed when the sealed snapshot contains all of it. A failed build gives up its preview and snapshot, and its edits move to the next attempt.
- There are at most 16 build workspaces. The one that was unused for longest goes first.
- Diagnostic logs keep 14 days and 16 MiB by default.
- An update keeps the active release and the one before it.

Everything else grows with use. `design storage` shows the space per category and per design. `design prune` removes what can be built again and stores identical files once. `design delete` removes one design for good. See [disk space](../packaging/README.md#see-and-free-disk-space).

`design call service.backup '{"path":"/absolute/folder"}'` copies the database, tasks, projects, references, settings and current previews to a folder outside the data directory.

## Source isolation

A task never works in the checkout. [`src/source.rs`](../src/source.rs) asks Git for the tracked and the untracked, not ignored files, also inside submodules. It then copies them as they are on disk, so uncommitted and staged work is included. It records the commit and the index and scans twice. If the checkout changed in between, it asks for a retry.

- `.git`, `node_modules` and `.env` files are left out, except example files such as `.env.example`. A link that leaves the checkout is refused. A nested repository that is not a submodule is skipped.
- Copies use copy-on-write where the file system offers it.
- Sealing a build hashes the working copy. Unchanged files become hard links to the parent snapshot.
- In a monorepo a build gets only the package, its workspace dependencies and the paths from the project's `preview` settings ([`src/scope.rs`](../src/scope.rs), [`src/packages.rs`](../src/packages.rs)). The files outside this scope come from the parent, so the comparison with the checkout stays complete.

### Refresh

While a task is open in Studio, the service asks Git for the state of the checkout at most once per second. If the source changed, it rebuilds **Current** and the open alternatives against one snapshot, out of sight, and swaps them in one transaction. Refreshed alternatives are marked **Awaiting review**. The agent is not woken. A patch that the task itself applied does not start a refresh.

## Preview builds

| Preview | Used when |
| --- | --- |
| Storybook or Histoire | The package has that explorer |
| App | The package has a Vite application and the design is a screen of it |
| Temporary Storybook | The package has components but no explorer. The setup lives in the build workspace and never in the checkout |

A **native** build runs with the user's own permissions in a persistent workspace ([`src/build_pool.rs`](../src/build_pool.rs)). The workspace belongs to one checkout, scope and set of options. It keeps the installed dependencies and a Node process with a warm bundler. Each build first makes the workspace equal to the sealed snapshot. A change of the dependency files installs again, and a change of the configuration restarts the process.

A **container** build runs installation, bundling and checks in Docker ([`src/container.rs`](../src/container.rs)). The root file system is read-only, all capabilities are dropped, and only the source copy and the output folder are mounted. Chromium and the agent stay on the host. A project can require this mode. If Docker is missing, the build stops with the reason and does not fall back to the host.

A **server** build is a container build on the central server. The developer allows it per checkout ([`src/offload.rs`](../src/offload.rs)). It has no fallback to the local machine either. See [server builds](../packaging/server.md#build-worker-previews-on-the-server).

What Agentic Design cannot find by itself belongs in the [`preview` settings](../packaging/README.md#preview-settings-for-a-project) of the project.

### Component and screen views

**Component** shows a story on its own. **Screen** shows it in the surrounding application or in a story that is a complete screen. Both views belong to the same revision. The agent chooses the first view, and Studio switches all tiles together. A lock needs a reviewed capture of each view that the revision has.

A library without an application gets a generated example screen, marked **Simulated screen**. It is stored with the design and is not part of the patch.

### Launching from an explorer

[`sdk/explorer.ts`](../sdk/explorer.ts) and [`sdk/inspector.ts`](../sdk/inspector.ts) add an optional **Design this** action to Storybook, Histoire or a development build. It passes the story or path, controls, size, theme and the selected region. Studio marks the match with the original as unverified until the preview was compared.

## Captures and review

[`src/render_pool.rs`](../src/render_pool.rs) keeps one Chromium process, and every capture gets a new browser context. A build captures the views of its revision. A later capture can replay recorded steps to reach a state.

A new alternative stays hidden from the reviewer until the agent has looked at its capture and called `review.record`. **Current** needs no review. A state on the second canvas is checked in the same way. A capture that was made again for an old observation is marked as a replay and cannot pass a review.

**Locks.** A part lock, such as "the footer of 1d", is a constraint for later rounds. A direction lock selects a complete revision and opens the state canvas. If two tasks lock different designs of one feature, [`src/reconcile.rs`](../src/reconcile.rs) lets one of them propose a combination. Accepting it moves both old locks into history and leaves one active direction and one delivering task.

**Limits for agents that work alone.** The defaults are 3 rounds, 10 alternatives and 30 minutes per task. See [automation and budgets](automation.md).

## Studio

Studio asks for the task again and again, and there is no push channel. It sends the last cursor, and the service answers `unchanged` if nothing happened. The pause is 1.2 seconds while something is active and grows to 8 seconds when idle. In a hidden tab it is 15 seconds, or 60 seconds on a central server. Tabs of one browser wake each other after a change.

Previews are frames on their own origins. They exchange display and interaction messages with Studio through a message port and never get a token. Synchronized interaction sends the meaning of an action, such as "choose the option with this key", and each preview looks for the matching control. A preview that has no match says so and stops following.

## Connected agents

Feedback is saved first. Then it waits in the inbox of the task until an agent collects it with `host.next`. Its states are **saved**, **received** and **acted**, and a repeated delivery does not repeat the work.

| Connection | How feedback arrives |
| --- | --- |
| [T3 Code](../adapters/hosts/t3.ts) | A listener, or direct delivery to the thread that created the task if the user allowed it for this checkout |
| [Pi terminal](../adapters/hosts/pi.ts) | An extension in the running session |
| [Managed Pi](../adapters/hosts/pi-rpc.ts) | Studio starts and stops the process |
| CLI and MCP | The agent asks with `design call` or the MCP tools |

A connection is persistent, or temporary for one session. It holds a claim with a lease of 30 seconds that it renews. When the claim ends, feedback stays saved. Another agent takes over only after the reviewer confirmed it, and it gets no permissions from the first one.

A task has two permissions, `preview` and `review`. The design service never commits, pushes or merges. An agent does that with its own tools and its own permissions.

## Implementation and delivery

A locked design can go straight into a patch. For production code there is a separate step: `implementation.request` ([`src/implementation.rs`](../src/implementation.rs)).

1. **Request.** It needs a locked design with all states reviewed and an unchanged checkout. It records the digest of the design, the source identity and the write scope: the paths, packages or named stories that the patch may change. The defaults are 3 attempts and 30 minutes.
2. **Implement.** The agent edits a candidate that starts from the baseline. A repair starts from the previous candidate. The design lock does not move. If the design changes, the candidate becomes stale. An agent that stops with a question reports it with `feedback.reply`. The report stays on the open request until the agent replaces it or the reviewer answers with `implementation.resume`. The time limit does not run until then, or until the agent continues. State checks take reports in the same way.
3. **Check the impact.** [`adapters/explorers/impact.ts`](../adapters/explorers/impact.ts) finds the code that uses the changed files. A change outside the approved area can require an engineering review.

Delivery is the same with and without this step ([`src/delivery.rs`](../src/delivery.rs), [`src/verification.rs`](../src/verification.rs)):

1. **Prepare.** The patch has a digest and is tied to one revision, one commit and index, and the state of each target file. There are two views: the design changes, and the full feature with files whose ownership is unclear.
2. **Verify.** The patch is replayed on a disposable copy, and the registered checks run there. Checks are registered on the checkout machine only. Studio and agents can name a check but cannot supply a command. A test report counts only if tests really ran, and a check that changes source fails.
3. **Apply.** Only the reviewer can do this. The service holds the lock of the checkout, saves the old files and a journal, compares each file with its recorded state and replaces the files one by one. Staging does not change.
4. **Recover.** Undo uses the saved files. If writing was interrupted, the service reports which files have which state and shows the difference. It does not guess.

## CI verification

`design ci` ([`src/ci.rs`](../src/ci.rs)) needs no service, model or key. It reads the rules in `.agentic-design/ci.json` from the protected base branch, computes the proposed merge in a disposable repository and compares it with the inputs of each review record. A case is accepted if its reviewed inputs are equal to those in the merge result. A record can be a file in the commit or an attachment to the exact commit.

**Records are not signed.** They state what a local reviewer reported. They show missing and outdated reviews, but they are no protection against a person who writes a false record.

## Remote development

The service runs next to the checkout and the agent. There are two ways to use it from another machine:

- An existing secure tunnel, such as SSH port forwarding, to the local service.
- A [private central Studio](../packaging/server.md). `scripts/network-gateway.ts` publishes selected operations over HTTPS to paired devices. Device credentials last 30 days and can be revoked. Workers connect outward, keep their checkout, agent and Chromium, and share single tasks. Applying a patch is confirmed on the machine that has the checkout.

During an update the workers change first and the server last, each when it is idle. A new release must therefore still work with the one before it.

## Portable work

A design can leave the installation as a session archive, as PNG or PDF, or as a runnable HTML prototype. A session can be imported into another installation with a matching checkout. An archive from standalone Claude Design opens read-only, with its missing files listed. Imported files and captured pages are data, and nothing in them is treated as an instruction.

## Known limits

- The service runs project code with the user's permissions in native mode. Only open checkouts you trust. See [the security policy](../SECURITY.md).
- One database connection serves all requests. It is held for the time of one transaction and not during Git, build or file work, with one exception: proposing or accepting a combined design still hashes the checkout while it holds the lock.
- Finding the code that a change affects reads the whole package graph, which is the slowest part of a request for an implementation in a large repository.
- The T3 Code and Pi connections cannot enforce a spending limit, so automatic delivery pauses on a task that has one.
- A host can embed the comparison or the feedback panel alone, but not the state gallery. The link for one tool gives the same access to the task as the full workspace.
- Direct model APIs and presentations are not built. See the [roadmap](milestones.md#later-releases).
