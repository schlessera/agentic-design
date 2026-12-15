# Automatic inspection and task budgets

No setup is required to open a checkout. An ordinary bind reads settings and captures the working files, including uncommitted changes. It does not write settings, install a hook or stage files. Only bind a checkout you trust to run project code.

## Which checks apply

`design call policy.get '{"taskId":"TASK_ID"}'` and the task's `automation` object expose the effective setting, source, check result, outstanding reason, limits and usage. Settings are JSON objects. The personal file is `$DESIGN_HOME/settings.json`. The project file is `.agentic-design/project.json` in the checkout.

| Setting | Meaning |
| --- | --- |
| `autoDesign` | Boolean. A task override wins over the project, then personal settings. The default is off. |
| `mandatory` | Project boolean. When true, activation has source `project-mandate` even if both the task and personal settings opt out. The service rechecks the project before delivery. A mandate in force when the task started stays in force for that task. |
| `policy` | Project or task delegation setting. Either can require `verified`. The default `reported` permits a bound agent to report delegation. |
| `execution` | Project or task build environment. When either requires `container`, project installs, preview builds and verification commands require Docker. `native` is the default. The agent and browser run on the host. |
| `limits` | Per-field overrides, from personal to project to task. Values are nonnegative integers. The service records the result at bind time. |

A check never delegates a decision or grants execution, checkout writes or publication. Under `verified`, an agent report leaves the reviewer in charge. The reviewer can confirm delegation in the paired workspace. “Let me choose” and “show me another round” reserve the next choice. Opening the canvas leaves it unchanged.

An example project file follows.

```json
{
  "mandatory": true,
  "policy": "verified",
  "limits": { "rounds": 2, "alternatives": 8, "minutes": 20 }
}
```

## Inspect a routine change

Check the whole task delta, including data, configuration and copy. A model catalog edit can change the picker even if no component changed. If impact is unclear, inspect the affected view.

1. Bind the actual checkout and affected story after the change. Find the ready **Current** revision and its render observation with `task.get`.
2. Run `evidence.read` with `taskId`, `revisionId` and `observationId`. Open the returned image and check the changed state.
3. Record the decision with `policy.inspect`. Include the current `claimId` for a connected agent. Use `passed: false` for an observed failure. An unavailable build or missing evidence leaves an active check outstanding.

```sh
design call policy.inspect '{
  "taskId":"TASK_ID", "revisionId":"CURRENT_ID", "observationId":"RENDER_ID",
  "choice":"Keep the existing layout",
  "reason":"The model name fits and the selection mark remains visible",
  "uncertainty":"Longer translations have not been checked",
  "passed":true
}'
```

Current can pass without an alternative. Include the optional `eventId` to finish a routine brief or feedback request on Current. A request for a specific number of alternatives still needs a round. A later working-file, HEAD or staging change invalidates the inspection.

If the mark is obscured, compare alternatives with `round.reserve`, inspect each build and use `review.record`. Record the stopping reason and remaining uncertainty on the chosen revision. A regular review of a ready alternative also counts as inspection. An explicit failed inspection on that revision remains outstanding until it passes. Locks, screen and case checks, patch verification and delivery permissions still apply.

## Optional repository setup

Preview only the selections you want. Omit either `settings` or `instructions` to leave it untouched.

```sh
design call integration.preview '{
  "taskId":"TASK_ID",
  "settings":{"autoDesign":true,"limits":{"rounds":2}},
  "instructions":true
}'
```

The response includes the destination, exact `diff`, selected `files`, `planId` and an empty `hostChanges` list. Declining requires no action. To review and apply the selections in a terminal, run the following command and type `yes` only if you approve the displayed diff.

```sh
design integrate TASK_ID '{"settings":{"autoDesign":true,"limits":{"rounds":2}},"instructions":true}'
```

The paired reviewer can use `integration.apply` with the same selections, the reviewed `planId` and `confirm: true`. The dedicated CLI confirmation uses `integration.authorizeApply`. A generic agent call cannot confirm the setup. Changed selections, checkout contents or staging require a fresh preview.

Setup merges the selected project settings and appends a marked workflow to `AGENTS.md`. It preserves unrelated instructions and the index. Repeating unchanged setup yields an empty diff. If a write is interrupted, check each target against the saved before and after text in `$DESIGN_HOME/tasks/TASK_ID/integration-PLAN_ID.json` before requesting a fresh preview. Each file is replaced separately. External editors do not honor the service's checkout lock.

`integration.status` reports the settings on disk and whether the supplied instructions are present. `hookAvailable` is false. The instructions ask a cooperating agent to run the check for visible changes. This setup cannot force a host to invoke it, prevent independent shell or Git operations, or verify that an agent actually understood an image.

## Exploration limits

Unattended work defaults to **3 rounds, 10 alternatives total or 30 minutes**, whichever comes first. The timer starts at the first round and counts wall time, including disconnects. The service reserves all alternatives for a new round together. It rejects a request that does not fit. Retrying the same event reuses its slots. Reviewer-directed rounds count toward usage, but the limit stops only unattended exploration. Current, state refinements and verification do not consume exploration slots.

`usage`, `remaining` and `stopReason` explain the budget. A limit stops new exploration. It cannot interrupt work already running in an external agent. Required checks that could not run remain outstanding.

## Hard spending ceiling

Use integer US cents. With no ceiling, `policy.reportSpend` can replace the task's cumulative `spend` report. Its `kind` is `measured`, `estimated` or `unavailable`. Missing charges are unknown. Session totals that include unrelated work are unsuitable.

With a ceiling, supply measured prior charges and the maximum still in flight at bind time. This example leaves **400 cents** available.

```json
{
  "limits": { "ceilingCents": 1000 },
  "spend": {
    "kind": "measured", "provider": "subscription",
    "spentCents": 400, "inFlightCents": 200
  }
}
```

Only personal settings can preapprove a provider. Set `hardCap` only for an adapter that can enforce the request maximum independently. No credentials belong in these files.

```json
{
  "providers": [
    { "id": "subscription", "preapproved": true, "hardCap": false },
    { "id": "bounded", "preapproved": true, "hardCap": true }
  ]
}
```

For a capped task the service selects the requested provider if eligible, otherwise the first preapproved provider with a hard cap. Unknown prior or outstanding charges, estimates, no eligible provider or an exhausted allowance block new paid work. A capped task cannot replace its ledger with `policy.reportSpend`.

1. Before paid work, the adapter calls `policy.reserveSpend` with `taskId`, a unique `requestId` and `maxCents`. Use the live `claimId` for a bound host.
2. Dispatch only on `dispatch: true`, using the returned provider and an independently enforced cap no larger than `maxCents`. A retry returns `dispatch: false`. Reconcile a lost acknowledgment with the provider before settling.
3. Report the measured charge with `policy.settleSpend` using the same task and request IDs and `actualCents`. A confirmed cancellation can settle at zero. Pending reservations and the starting in-flight amount stay counted. Repeating an identical settlement is safe. If a provider exceeds its cap, the ledger records the actual amount and blocks further paid work.

The service enforces reservations and selects the provider. It does not issue model requests, measure external billing or validate an adapter's claim to support caps. The built-in Pi and T3 inboxes cannot enforce dollar limits. Automatic delivery to either pauses on every capped task, even if a separate capped adapter is eligible. A reservation is useful only with an adapter implementing this protocol. Local inspection and deterministic checks remain available.
