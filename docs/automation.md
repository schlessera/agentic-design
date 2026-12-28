# Automatic inspection and task budgets

Configure automatic visual checks, repository review mandates, delegation boundaries, exploration limits, and hard spending ceilings.

Opening a checkout never requires repository configuration: an ordinary bind reads your working files (including uncommitted edits) without writing settings, installing hooks, or staging changes. Only bind checkouts you trust to run project code.

> **Quickest way to configure a repo:** Run `npx @schlessera/agentic-design init` and pick `--mode auto` or `--mode required` (see [agent onboarding](../packaging/README.md#agent-onboarding)). The sections below document the underlying JSON settings and operations.

[Settings and precedence](#which-checks-apply) ·
[Inspect a routine change](#inspect-a-routine-change) ·
[Repository setup via CLI](#optional-repository-setup) ·
[Exploration limits](#exploration-limits) ·
[Hard spending ceiling](#hard-spending-ceiling)

<p align="center">
  <img src="../assets/docs/automation-guardrails.svg" width="100%" alt="Automation policy precedence and budget guardrails: project mandate overrides task, project, and personal settings; default unattended exploration caps at 3 rounds, 10 alternatives, or 30 minutes; hard spending ceiling enforces reserveSpend, bounded provider dispatch, and settleSpend">
</p>

---

## Which checks apply

Inspect effective policy, active source, check status, limits, and usage at any time via `design call policy.get '{"taskId":"TASK_ID"}'` (also surfaced on the task's `automation` object).

Settings are plain JSON objects stored in two optional files:
- **Personal defaults:** `$DESIGN_HOME/settings.json`
- **Repository settings:** `.agentic-design/project.json`

| Setting | Behavior |
| :--- | :--- |
| `autoDesign` | Boolean (default `false`). Task override wins over project default, which wins over personal default. |
| `mandatory` | Project boolean. When `true`, activation uses source `project-mandate` even if task and personal settings opt out. Rechecked before delivery; a mandate active when a task started stays active for that task. |
| `policy` | Delegation confirmation policy: `reported` (default, accepts a bound agent's report of user delegation) or `verified` (requires direct reviewer or trusted-host confirmation per task). |
| `execution` | Build environment: `native` (default) or `container` (requires Docker for installs, preview builds, and verification commands; Chromium and the agent remain on the host). |
| `limits` | Nonnegative integer overrides merged per field from personal to project to task (`rounds`, `alternatives`, `minutes`, `ceilingCents`). Recorded at bind time. |

The same file can hold [preview settings](../packaging/README.md#preview-settings-for-a-project).

**Key boundary:** An automatic or mandatory check never delegates a design decision and never grants execution, checkout write, or Git publish permission. Under `verified`, an agent report leaves the reviewer in charge until confirmed in Studio. Saying *"Let me choose"* or *"Show me another round"* always reserves the next choice for the reviewer; simply opening Studio leaves delegation untouched.

Example `.agentic-design/project.json`:

```json
{
  "mandatory": true,
  "policy": "verified",
  "limits": { "rounds": 2, "alternatives": 8, "minutes": 20 }
}
```

---

## Inspect a routine change

Evaluate the entire task diff, including data files, configuration, and copy. A model-catalog rename can break layout even if no component file changed. Whenever visual impact is uncertain, inspect the affected view.

1. Bind the checkout and affected story after the change, then locate the ready **Current** revision and its render observation via `task.get`.
2. Call `evidence.read` with `taskId`, `revisionId`, and `observationId`, open the returned PNG, and inspect the actual render.
3. Record the result with `policy.inspect` (include the active `claimId` for a connected agent; set `passed: false` if you observe a defect; missing builds or evidence leave the check outstanding):

```sh
design call policy.inspect '{
  "taskId":"TASK_ID", "revisionId":"CURRENT_ID", "observationId":"RENDER_ID",
  "choice":"Keep the existing layout",
  "reason":"The model name fits and the selection mark remains visible",
  "uncertainty":"Longer translations have not been checked",
  "passed":true
}'
```

- **Current can pass without alternatives:** Include an optional `eventId` to finish a routine brief or feedback request directly on **Current** (a request explicitly asking for multiple alternatives still needs a round). Any later working-file, `HEAD`, or staging edit invalidates the inspection.
- **When something looks broken:** Compare alternatives via `round.reserve`, inspect each render, and call `review.record` with your stopping reason and remaining uncertainty. Standard reviews of ready alternatives satisfy inspection, while an explicit failed inspection stays outstanding until a passing review replaces it. Locks, screen and state checks, patch verification, and delivery rules still apply.

---

## Optional repository setup

You can preview and apply `.agentic-design/project.json` and `AGENTS.md` workflow instructions programmatically without touching anything until you confirm. Omit `settings` or `instructions` to leave that file untouched:

```sh
# 1. Preview exact diff, target files, and planId (declining requires no action)
design call integration.preview '{
  "taskId":"TASK_ID",
  "settings":{"autoDesign":true,"limits":{"rounds":2}},
  "instructions":true
}'

# 2. Review the diff in your terminal and type `yes` to apply
design integrate TASK_ID '{"settings":{"autoDesign":true,"limits":{"rounds":2}},"instructions":true}'
```

- **Confirmation rules:** A paired Studio reviewer can confirm with `integration.apply` (passing the same selections, `planId`, and `confirm: true`), while the CLI uses `integration.authorizeApply`. Generic agent calls cannot confirm repository setup. Any change to selections, checkout files, or staging requires a fresh preview.
- **Safe merging and recovery:** Setup merges selected JSON fields and appends a marked workflow block to `AGENTS.md`, preserving unrelated instructions and your Git index (repeating unchanged setup yields an empty diff). If a write is interrupted, compare each target against `$DESIGN_HOME/tasks/TASK_ID/integration-PLAN_ID.json` before previewing again (external editors do not honor the service's checkout lock).
- **Enforcement honesty:** `integration.status` reports what is on disk and returns `hookAvailable: false`. Instructions guide cooperating agents to run visual checks, but cannot force an external shell or Git client to run them or verify that a model genuinely understood an image.

---

## Exploration limits

Unattended exploration defaults to **3 rounds, 10 alternatives total, or 30 minutes**, whichever limit hits first.

- The timer starts on the first round and measures wall-clock time, including disconnects.
- All alternatives in a round are reserved together; a request that exceeds remaining capacity is rejected cleanly, while retrying the same event reuses its existing slots.
- Reviewer-directed rounds count toward cumulative usage, while limits stop **only** unattended exploration. **Current**, state-canvas refinements, and verification do not consume exploration slots.
- Check `usage`, `remaining`, and `stopReason` on the task for live budget state. Reaching a limit prevents new exploration rounds (it cannot kill work already running inside an external agent, and any required checks that could not run stay outstanding).

---

## Hard spending ceiling

Express ceilings and spend in **integer US cents**. Without a ceiling, `policy.reportSpend` can update the task's cumulative `spend` record with `kind` set to `measured`, `estimated`, or `unavailable` (missing charges are treated as unknown; session totals mixing unrelated work are unsuitable).

When binding a task with a hard ceiling, supply measured prior charges and the maximum amount still in flight. This example leaves **400 cents** available:

```json
{
  "limits": { "ceilingCents": 1000 },
  "spend": {
    "kind": "measured",
    "provider": "subscription",
    "spentCents": 400,
    "inFlightCents": 200
  }
}
```

Preapprove eligible providers only in your **personal** `$DESIGN_HOME/settings.json` (never put credentials in settings files), setting `hardCap: true` only for adapters that can independently enforce a per-request cap:

```json
{
  "providers": [
    { "id": "subscription", "preapproved": true, "hardCap": false },
    { "id": "bounded", "preapproved": true, "hardCap": true }
  ]
}
```

### Reserve, dispatch, settle protocol

For a capped task, the service chooses the requested provider if it is eligible, or otherwise falls back to the first preapproved provider with `hardCap: true`. Unknown prior or in-flight charges, estimates, no eligible provider, or an exhausted allowance pause new paid work automatically, and a capped task cannot overwrite its ledger via `policy.reportSpend`.

1. **Reserve (`policy.reserveSpend`):** Before paid work, the adapter supplies `taskId`, a unique `requestId`, `maxCents`, and the live `claimId` (for bound hosts).
2. **Dispatch:** Proceed only when the service returns `dispatch: true`, using the returned provider with an independently enforced request cap no larger than `maxCents`. Retries return `dispatch: false`; reconcile lost acknowledgments with the provider before settling.
3. **Settle (`policy.settleSpend`):** Report the measured `actualCents` using the same `taskId` and `requestId` (a confirmed cancellation can settle at `0`). Pending reservations and initial `inFlightCents` remain counted, identical settlements are idempotent, and any charge exceeding its cap is recorded while blocking further paid work.

> **Important limitation:** The service enforces the reservation ledger and selects the provider, but does not issue model API calls, measure external billing, or verify an adapter's `hardCap` claim. Because the built-in **Pi** and **T3 Code** host bridges cannot enforce dollar caps, automatic delivery to both pauses on every capped task (even when another capped adapter is configured). Local inspection and deterministic checks remain available.
