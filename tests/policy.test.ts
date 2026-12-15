import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { pilot } from './fixture.ts'

function configure(root: string, file: string, value: object) {
  mkdirSync(root, { mode: 0o700, recursive: true })
  writeFileSync(join(root, file), JSON.stringify(value))
}

test('A mandated catalog inspection can pass on Current and goes stale after a data change', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  configure(p.env.DESIGN_HOME, 'settings.json', { autoDesign: false })
  configure(join(p.checkout, '.agentic-design'), 'project.json', {
    autoDesign: false, mandatory: true, policy: 'verified',
  })
  writeFileSync(join(p.checkout, 'picker.txt'), 'Standard model')
  const task = await p.call('task.bind', {
    checkout: p.checkout, trusted: true, autoDesign: false, delegate: true, policy: 'reported',
    brief: 'Check the picker with the new catalog entry.',
  })
  const taskId = task.id
  assert.partialDeepStrictEqual(task, {
    decision: 'reviewer', policy: 'verified', delegation: 'agent',
    automation: { active: true, source: 'project-mandate', check: 'outstanding', hookAvailable: false },
  })
  const baseline = await p.ready(taskId)
  const observation = baseline.observations.find((o: { kind: string }) => o.kind === 'render')
  const report = {
    taskId, revisionId: baseline.id, observationId: observation.id, eventId: task.events[0].id,
    choice: 'Keep the existing layout', reason: 'The label fits', uncertainty: 'Longer translations untested',
  }
  await assert.rejects(p.call('policy.inspect', { ...report, observationId: 'stale' }), /render/)
  const failed = await p.call('policy.inspect', { ...report, passed: false })
  assert.equal(failed.check, 'outstanding')
  const result = await p.call('policy.inspect', report)
  assert.equal(result.check, 'passed')
  assert.equal(result.inspections[baseline.id].reason, report.reason)
  assert.equal(result.usage.alternatives, 0)
  assert.equal((await p.call('task.get', { taskId })).events[0].status, 'acted')
  assert.equal((await p.call('round.reserve', { taskId, eventId: report.eventId })).id, baseline.id)
  writeFileSync(join(p.checkout, 'picker.txt'), 'Much longer model name')
  const stale = await p.call('policy.get', { taskId })
  assert.equal(stale.check, 'outstanding')
  assert.match(stale.checkReason, /Checkout changed/)
  await assert.rejects(p.call('policy.inspect', report), /Checkout changed/)
})

test('Task defaults override the project, and retries and restart preserve the round budget', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  configure(p.env.DESIGN_HOME, 'settings.json', { autoDesign: true })
  configure(join(p.checkout, '.agentic-design'), 'project.json', {
    autoDesign: true, limits: { rounds: 1, alternatives: 8, minutes: 45 },
  })
  const task = await p.call('task.bind', {
    checkout: p.checkout, trusted: true, brief: 'Compare two arrangements', delegate: true,
    autoDesign: false, limits: { alternatives: 2 },
  })
  const taskId = task.id
  await p.ready(taskId)
  assert.partialDeepStrictEqual(task.automation, {
    active: false, source: 'task', check: 'off', limits: { rounds: 1, alternatives: 2, minutes: 45 },
    spend: { kind: 'unavailable', spentCents: null },
  })
  const request = { taskId, eventId: task.events[0].id, count: 2 }
  await assert.rejects(p.call('round.reserve', { ...request, count: 3 }), /Alternative limit/)
  const reserve = () => p.call('round.reserve', request)
  const first = await reserve()
  p.stop()
  assert.equal((await reserve()).id, first.id)
  const policy = await p.call('policy.get', { taskId })
  assert.partialDeepStrictEqual(policy.usage, { rounds: 1, alternatives: 2 })
  const another = await p.call('feedback.submit', { taskId, requestId: 'next', text: 'Compare two other layouts' })
  await assert.rejects(p.call('round.reserve', { taskId, eventId: another.id }), /Round limit/)
  // Required state work still has a source directory and remains visibly unverified.
  writeFileSync(join(first.dir, 'picker.txt'), 'Show the active model')
  const ref = { taskId, revisionId: first.id }
  const preview = await p.call('preview.build', ref)
  await p.call('review.record', { ...ref, observationId: preview.observationId, note: 'Visible model label' })
  await p.call('direction.lock', ref)
  await p.call('state.inventory', { taskId, cases: [{ id: 'long', title: 'Long model', required: true }] })
  const refine = await p.call('feedback.submit', {
    taskId, requestId: 'state', text: 'Allow longer labels', caseId: 'long',
  })
  const draft = await p.call('round.reserve', { taskId, eventId: refine.id })
  assert.equal(draft.label, first.label)
  assert.equal(readFileSync(join(draft.dir, 'picker.txt'), 'utf8'), 'Show the active model')
  const current = await p.call('task.get', { taskId })
  assert.deepEqual(current.automation.usage, policy.usage)
  assert.ok(current.gaps.includes('Check Long model'))
  const spend = await p.call('policy.reportSpend', { taskId, spend: { kind: 'estimated', spentCents: 90 } })
  assert.equal(spend.kind, 'estimated')
  assert.equal(spend.spentCents, 90)
})

test('Only a bounded adapter can reserve the remaining cents, once, across a reconnect', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  configure(p.env.DESIGN_HOME, 'settings.json', {
    providers: [{ id: 'bounded', preapproved: true, hardCap: true }],
  })
  const binding = { host: 'pi', sessionId: 'budget-test', marker: 'picker' }
  const task = await p.call('task.bind', {
    ...binding, checkout: p.checkout, trusted: true, brief: 'Inspect the picker',
    limits: { ceilingCents: 1000 },
    spend: { kind: 'measured', spentCents: 400, inFlightCents: 200, provider: 'subscription' },
  })
  const taskId = task.id
  await p.ready(taskId)
  const { connectionId, claimId } = await p.call('host.connect', { taskId, ...binding })
  await assert.rejects(p.call('host.next', { taskId, connectionId }), /cannot enforce/)
  const reserve = { taskId, claimId, maxCents: 400, requestId: 'bounded-turn' }
  const responses = await Promise.all([p.call('policy.reserveSpend', reserve), p.call('policy.reserveSpend', reserve)])
  assert.equal(responses.filter(r => r.dispatch).length, 1)
  assert.equal(responses[0].provider, 'bounded')
  await assert.rejects(p.call('policy.reserveSpend', { ...reserve, requestId: 'over' }), /fully reserved/)
  await p.call('host.disconnect', { taskId, connectionId })
  const reconnect = await p.call('host.connect', { taskId, ...binding })
  const settlement = { taskId, requestId: reserve.requestId, actualCents: 340, claimId: reconnect.claimId }
  await p.call('policy.settleSpend', settlement)
  await p.call('policy.settleSpend', settlement)
  const updated = await p.call('policy.get', { taskId })
  assert.partialDeepStrictEqual(updated.spend, { spentCents: 740, inFlightCents: 200, remainingCents: 60 })
})

test('Setup needs the reviewer prompt, leaves staging intact and reports the settings on reopen', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const agents = join(p.checkout, 'AGENTS.md')
  const project = join(p.checkout, '.agentic-design', 'project.json')
  const index = join(p.checkout, '.git', 'index')
  writeFileSync(agents, 'Preserve these instructions.\n')
  const before = readFileSync(index)
  const bind = () => p.call('task.bind', { checkout: p.checkout, trusted: true, baseline: false })
  const { id: taskId } = await bind()
  const setup = { instructions: true, settings: { autoDesign: true, limits: { rounds: 2 } } }
  const preview = await p.call('integration.preview', { taskId, ...setup })
  assert.deepEqual(preview.hostChanges, [])
  assert.match(preview.diff, /policy\.inspect/)
  const input = { taskId, ...setup, planId: preview.planId, confirm: true }
  await assert.rejects(p.call('integration.apply', input), /confirm/i)
  await assert.rejects(p.call('integration.authorizeApply', input), /integrate/i)
  const prompt = (answer: string) => execFileSync(p.env.DESIGN_BIN, ['integrate', taskId, JSON.stringify(setup)], {
    env: p.env, input: answer + '\n', encoding: 'utf8',
  })
  assert.match(prompt('no'), /canceled/i)
  assert.equal(existsSync(project), false)
  assert.equal(readFileSync(agents, 'utf8'), 'Preserve these instructions.\n')
  assert.match(prompt('yes'), /"applied":true/)
  assert.match(readFileSync(agents, 'utf8'), /^Preserve these instructions\.\n/)
  assert.deepEqual(readFileSync(index), before)
  p.stop()
  const next = await bind()
  assert.partialDeepStrictEqual(next.automation, { active: true, source: 'project', limits: { rounds: 2 } })
  assert.partialDeepStrictEqual(await p.call('integration.status', { taskId: next.id }), {
    settings: setup.settings, instructions: true, hookAvailable: false,
  })
  assert.equal((await p.call('integration.preview', { taskId: next.id, ...setup })).diff, '')
})
