import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { pilot } from './fixture.ts'

test('A state refinement sends one verification request for the new lock, including after review retries and reconnect', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const { call, checkout } = p
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  writeFileSync(join(checkout, 'index.html'), '<button>Model</button>')
  const identity = { host: 'pi', sessionId: 'original', marker: 'bound' }
  const { id: taskId } = await call('task.bind', {
    ...identity, checkout, story: 'auto', trusted: true, delegate: true, baseline: false, brief: 'Simplify the picker',
  })
  const connect = () => call('host.connect', { taskId, ...identity })
  let session = await connect()
  const next = async () => (await call('host.next', { taskId, connectionId: session.connectionId })).event
  const receive = (eventId: string) => call('host.received', { taskId, connectionId: session.connectionId, eventId })
  async function build(kind: string, label: string) {
    const request = await next()
    assert.equal(request.kind, kind)
    const claimId = session.claimId
    const draft = await call('round.reserve', { taskId, claimId, eventId: request.id, requireScreen: true })
    writeFileSync(join(draft.dir, 'index.html'), '<button>' + label + '</button>')
    const ref = { taskId, claimId, revisionId: draft.id }
    const { observationId, screenObservationId } = await call('preview.build', ref)
    await call('review.record', { ...ref, observationId, note: label })
    assert.equal(await next(), null, 'A partial review cannot trigger verification')
    const review = { ...ref, observationId, screenObservationId, note: label }
    await call('review.record', review)
    return review
  }
  async function verify(revisionId: string) {
    const task = await call('task.get', { taskId })
    assert.equal(task.lockedId, revisionId)
    assert.equal(task.cases.length, 2)
    for (const row of task.cases) {
      assert.equal(row.status, 'pending')
      assert.equal(row.revisionId, revisionId)
      const ref = { taskId, revisionId, caseId: row.id, claimId: session.claimId }
      const { observationId } = await call('state.capture', ref)
      await call('state.review', { ...ref, observationId, note: 'Label fits' })
    }
    const done = await call('task.get', { taskId })
    assert.deepEqual(done.gaps, [])
    assert.equal(done.events.at(-1).status, 'acted')
    assert.equal(await next(), null)
  }

  const first = await build('brief', 'Select a model')
  await call('direction.lock', first)
  await call('state.inventory', { taskId, claimId: session.claimId, cases: [{ id: 'compact', title: 'Compact', width: 320 }] })
  const initial = await next()
  assert.equal(initial.kind, 'verify')
  await receive(initial.id)
  const report = { taskId, claimId: session.claimId, eventId: initial.id, text: 'Which width should the compact case use?' }
  const stopped = await call('feedback.reply', report)
  assert.equal(stopped.status, 'received')
  assert.equal(stopped.reply.text, report.text)
  await verify(first.revisionId)
  const summary = await call('feedback.reply', { ...report, text: 'Both labels fit.' })
  assert.equal(summary.status, 'acted')
  assert.equal(summary.reply.text, 'Both labels fit.')

  await call('feedback.submit', { taskId, caseId: 'compact', text: 'Shorten the label', requestId: 'shorten' })
  const updated = await build('refine', 'Choose')
  await call('review.record', updated)
  const event = await next()
  assert.equal(event?.kind, 'verify')
  assert.equal(event.revisionId, updated.revisionId)
  assert.notEqual(event.id, initial.id)
  await assert.rejects(call('feedback.reply', report), /replaced/)
  await receive(event.id)
  assert.equal(await next(), null)

  await call('host.disconnect', { taskId, connectionId: session.connectionId })
  session = await connect()
  assert.equal((await next()).id, event.id)
  await receive(event.id)
  await assert.rejects(call('review.record', updated), /expired host claim/i)
  await call('review.record', { ...updated, claimId: session.claimId })
  await verify(updated.revisionId)
  const final = await call('task.get', { taskId })
  assert.deepEqual(final.events.map((e: { kind: string }) => e.kind), ['brief', 'verify', 'refine', 'verify'])
})
