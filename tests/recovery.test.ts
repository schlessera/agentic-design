import '../adapters/hosts/fixtures/home.ts'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { DesignClient } from '../sdk/client.ts'
import { connect } from '../adapters/hosts/inbox.ts'
import { piDestination } from '../adapters/hosts/pi.ts'
import { pilot } from './fixture.ts'

async function pair(link: string) {
  const url = new URL(link)
  const response = await fetch(url.origin + '/api/workspace.pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: url.hash.split('=')[1] }),
  })
  assert.equal(response.ok, true)
  return new DesignClient(url.origin, (await response.json()).token)
}

test('Q95 · a selected Pi listener continues the reserved T3 round with its original image and authority', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const { call, checkout } = p
  const project = { checkout, trusted: true, mode: 'persistent' }
  const original = { host: 't3', sessionId: 'original', marker: 'one' }
  const brief = 'Clarify the locked model'
  const a = await call('task.bind', { ...project, ...original, brief, delegate: true })
  const b = await call('task.bind', { ...project, host: 'pi', sessionId: 'replacement', marker: 'two', policy: 'verified' })
  const taskId = a.id
  const reviewer = await pair(a.url)
  const other = await pair(b.url)
  await Promise.all([p.ready(taskId), p.ready(b.id)])
  const first = await call('host.connect', { taskId, ...original })
  const old = { taskId, claimId: first.claimId }
  const draft = await call('round.reserve', { ...old, eventId: a.events[0].id })
  writeFileSync(join(draft.dir, 'picker.txt'), 'Model locked for this chat')
  const built = await call('preview.build', { ...old, revisionId: draft.id })
  await call('review.record', { ...old, revisionId: draft.id, observationId: built.observationId, note: 'Long heading' })
  const png = readFileSync(built.imagePath).toString('base64')
  const capture = await call('observation.record', { taskId, revisionId: draft.id, png })
  const feedback = await reviewer.submit(taskId, {
    requestId: 'correction', text: 'Shorten the heading', region: 'Header',
    revisionId: draft.id, observationId: capture.id,
  })
  const interrupted = await call('round.reserve', { ...old, eventId: feedback.id })
  assert.equal(interrupted.label, '2a')
  writeFileSync(join(interrupted.dir, 'picker.txt'), 'Partially shortened heading')
  await call('host.disconnect', { taskId, connectionId: first.connectionId })

  type Context = Parameters<typeof piDestination>[2]
  const entries: ReturnType<Context['sessionManager']['getBranch']> = [
    { type: 'custom', customType: 'agentic-design.binding', data: b },
  ]
  const ctx: Context = {
    sessionManager: { getBranch: () => entries, getSessionId: () => b.sessionId, getCwd: () => checkout },
    ui: { notify() {} }, isIdle: () => true, hasPendingMessages: () => false,
  }
  const messages: string[] = []
  const listen = () => connect(b, piDestination(b, {
    sendUserMessage(parts) {
      assert.equal(parts[0].type, 'text')
      messages.push(parts[0].text)
      assert.deepEqual(parts[1], { type: 'image', data: png, mimeType: 'image/png' })
      entries.push({ type: 'message', message: { role: 'user', content: parts } })
    },
  }, ctx, () => true), call)
  const inbox = await listen()
  const before = await other.get(b.id)
  const [choice] = await reviewer.candidates(taskId)
  assert.equal(choice.offered, false)
  await assert.rejects(other.candidates(taskId), /another task/)
  await assert.rejects(other.resume(taskId, choice.id), /another task/)
  await assert.rejects(other.call('host.offer', { taskId: b.id, targetTaskId: taskId }), /unavailable/)
  await inbox.poll()
  assert.equal(messages.length, 0)
  const accepted = await reviewer.resume(taskId, choice.id)
  assert.partialDeepStrictEqual(accepted, {
    id: taskId, sessionId: b.sessionId, policy: 'verified', delegation: 'none',
    decision: 'reviewer', reserved: true, permissions: a.permissions, connected: true,
  })
  for (const key of ['listenerKey', 'marker', 'handoff']) assert.ok(!(key in accepted))
  assert.ok(accepted.revisions.every(r => !('workingCopy' in r)))
  await assert.rejects(reviewer.resume(taskId, choice.id), /no longer needs/)
  await assert.rejects(call('decision.set', { taskId, decision: 'agent' }), /reserved/)
  await assert.rejects(call('host.connect', { taskId, ...original }), /mismatch/)
  await assert.rejects(call('round.reserve', { ...old, eventId: feedback.id }), /expired host claim/)
  await inbox.poll()
  // The new agent received the message, but the service never got its acknowledgment.
  p.stop()
  await inbox.poll()
  await inbox.poll()
  assert.equal(messages.length, 1)
  const request = JSON.parse(messages[0].match(/^Request: (.+)$/m)![1])
  assert.partialDeepStrictEqual(request, {
    taskId, brief, story: a.story, label: '1a', id: feedback.id, region: 'Header',
    observationId: capture.id, evidenceKind: 'capture', revisionId: draft.id,
    authority: { decision: 'reviewer', reserved: true, permissions: a.permissions },
  })
  assert.ok(messages[0].includes(`call task.get '{"taskId":"${taskId}"}'`))
  const reservation = JSON.parse(messages[0].match(/ call round\.reserve '(.+)'$/m)![1])
  assert.equal(reservation.taskId, taskId)
  assert.equal(reservation.eventId, feedback.id)
  assert.equal((await call('task.get', { taskId })).events[1].status, 'received')
  await assert.rejects(call('preview.build', { taskId, revisionId: interrupted.id, claimId: reservation.claimId }), /Reserve this event/)
  const resumed = await call('round.reserve', reservation)
  assert.equal(resumed.id, interrupted.id)
  assert.notEqual(resumed.dir, interrupted.dir)
  assert.equal((await call('round.reserve', reservation)).dir, resumed.dir)
  assert.equal(readFileSync(join(resumed.dir, 'picker.txt'), 'utf8'), 'Partially shortened heading')
  writeFileSync(join(resumed.dir, 'picker.txt'), 'Model locked')
  writeFileSync(join(interrupted.dir, 'picker.txt'), 'Late edit from the previous agent')
  const build = { taskId, revisionId: resumed.id, claimId: reservation.claimId }
  const render = await call('preview.build', build)
  assert.match(readFileSync(render.diffPath, 'utf8'), /^\+Model locked$/m)
  await call('review.record', { ...build, observationId: render.observationId, note: 'Short heading' })
  const result = await call('task.get', { taskId })
  assert.deepEqual(result.revisions.map((r: { label: string }) => r.label), ['Current', '1a', '2a'])
  assert.equal(result.revisions[1].host, 't3')
  assert.equal(result.revisions[2].host, 'pi')
  assert.equal(result.events[1].status, 'acted')
  assert.equal(result.events[1].resultId, interrupted.id)
  const intact = await call('task.get', { taskId: b.id })
  assert.deepEqual(intact.events, before.events)
  assert.deepEqual(intact.revisions.map((r: { id: string }) => r.id), before.revisions.map(r => r.id))
  assert.equal(intact.reserved, before.reserved)
  await inbox.close()
  await call('feedback.submit', { taskId, requestId: 'later', text: 'One more version' })
  assert.equal((await call('task.get', { taskId: b.id })).hasAssignedWork, true)
  const revived = await call('host.connect', { taskId: b.id, host: b.host, sessionId: b.sessionId, marker: b.marker })
  const later = (await call('host.next', { taskId: b.id, connectionId: revived.connectionId })).event
  assert.equal(later.taskId, taskId)
  assert.equal(later.text, 'One more version')
  assert.notEqual(later.claimId, revived.claimId)
  await assert.rejects(call('round.reserve', { taskId, eventId: later.id, claimId: revived.claimId }), /expired host claim/)
})

test('Q95 · replacement is scoped to the saved task, checkout, chosen connection and confirmed lifetime', async t => {
  const p = pilot()
  const elsewhere = pilot()
  t.after(() => { p.cleanup(); elsewhere.cleanup() })
  const { call, checkout } = p
  async function bind(sessionId: string, extra = {}) {
    const task = await call('task.bind', {
      checkout, trusted: true, host: 't3', sessionId, marker: 'marker-' + sessionId, mode: 'persistent', ...extra,
    })
    await p.ready(task.id)
    return task
  }
  async function attach(task: { id: string; sessionId: string; marker: string }, extra = {}) {
    const { id: taskId, sessionId, marker } = task
    const live = await call('host.connect', { taskId, host: 't3', sessionId, marker, ...extra })
    return { taskId, connectionId: live.connectionId, claimId: live.claimId }
  }
  const a = await bind('source', { mode: 'temporary', policy: 'verified', brief: 'Keep my footer' })
  const b = await bind('recipient')
  const c = await bind('other-project', { checkout: elsewhere.checkout })
  const another = await bind('source', { marker: 'unverified-copy' })
  const other = await attach(c)
  await attach(another)
  const taskId = a.id
  const sdk = await pair(a.url)
  const choices = () => sdk.candidates(taskId)
  const offer = (key: string) => call('host.offer', { taskId: key, targetTaskId: taskId })
  await assert.rejects(offer(c.id), /same checkout/)
  await assert.rejects(offer(another.id), /different agent/)
  await assert.rejects(offer(b.id), /Connect this agent/)
  assert.deepEqual(await choices(), [])

  const initial = await attach(b)
  await offer(b.id)
  const [prior] = await choices()
  assert.equal(prior.mode, 'temporary')
  assert.equal(prior.offered, true)
  const live = await attach(b)
  await assert.rejects(sdk.resume(taskId, prior.id), /changed/)
  await assert.rejects(call('host.next', initial), /Inactive/)
  const [newer] = await choices()
  assert.equal(newer.offered, false)
  const original = await attach(a)
  assert.deepEqual(await choices(), [])
  await assert.rejects(sdk.resume(taskId, newer.id), /no longer needs/)
  await call('host.disconnect', original)
  await assert.rejects(sdk.resume(taskId, newer.id), /changed/)
  const [before] = await choices()
  await sdk.submit(taskId, { requestId: 'clarification', text: 'Keep the effort control' })
  await assert.rejects(sdk.resume(taskId, before.id), /changed/)
  const available = await choices()
  assert.equal(available.length, 1)
  await assert.rejects(sdk.resume(taskId, b.id), /changed/)
  const confirmed = await sdk.resume(taskId, available[0].id)
  assert.equal(confirmed.policy, 'verified')
  assert.equal(confirmed.mode, 'temporary')
  const next = async (binding: object) => (await call('host.next', binding)).event
  const first = await next(live)
  assert.equal(first.taskId, taskId)
  assert.equal(first.id, a.events[0].id)
  assert.equal(await next(other), null)
  await assert.rejects(call('host.received', { ...other, eventTaskId: taskId, eventId: first.id }), /different listener/)
  await call('host.received', { ...live, eventTaskId: taskId, eventId: first.id })
  assert.equal((await next(live)).text, 'Keep the effort control')
  await call('host.disconnect', live)
  await assert.rejects(attach(b, { ifDisconnected: true, resumeClaimId: live.claimId }), /Inactive/)
  const replacement = await attach(b)
  assert.notEqual(replacement.claimId, live.claimId)
  assert.equal(await next(replacement), null)
  assert.equal((await sdk.get(taskId)).connected, false)
  await assert.rejects(call('round.reserve', { taskId, eventId: first.id, claimId: first.claimId }), /expired/)
  const renewed = (await choices()).find(candidate => candidate.sessionId === b.sessionId)!
  await sdk.resume(taskId, renewed.id)
  assert.equal((await next(replacement)).id, first.id)
  // Replacing the recipient for its own work cannot implicitly move this design again.
  await call('host.disconnect', replacement)
  await call('feedback.submit', { taskId: b.id, requestId: 'own', text: 'Independent work' })
  const third = await bind('third')
  const thirdLink = await attach(third)
  const secondCanvas = await pair(b.url)
  const target = (await secondCanvas.candidates(b.id)).find(c => c.sessionId === third.sessionId)!
  await secondCanvas.resume(b.id, target.id)
  const own = await next(thirdLink)
  assert.equal(own.taskId, b.id)
  await call('host.received', { ...thirdLink, eventTaskId: b.id, eventId: own.id })
  assert.equal(await next(thirdLink), null)
  assert.equal((await sdk.get(taskId)).connected, false)
})

test('Q95 · only the latest listener resumes and a lost review image can be rebuilt after transfer', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const { call, checkout } = p
  const project = { checkout, trusted: true, mode: 'persistent' }
  const original = { host: 'pi', sessionId: 'original', marker: 'one' }
  const destination = { host: 't3', sessionId: 'replacement', marker: 'two' }
  const a = await call('task.bind', { ...project, ...original, brief: 'Explain the locked model' })
  const b = await call('task.bind', { ...project, ...destination })
  const taskId = a.id
  await Promise.all([p.ready(taskId), p.ready(b.id)])
  const first = await call('host.connect', { taskId, ...original })
  const request = { taskId, eventId: a.events[0].id, claimId: first.claimId }
  const draft = await call('round.reserve', request)
  const revisionId = draft.id
  writeFileSync(join(draft.dir, 'picker.txt'), 'Waiting for visual review')
  const lost = await call('preview.build', { taskId, revisionId, claimId: first.claimId })
  assert.equal(lost.status, 'pending')
  await call('host.disconnect', { taskId, connectionId: first.connectionId })
  rmSync(lost.imagePath)
  writeFileSync(join(draft.dir, 'picker.txt'), 'Late edit after the build')
  const connectTo = { taskId: b.id, ...destination }
  const previous = await call('host.connect', connectTo)
  const live = await call('host.connect', connectTo)
  const sdk = await pair(a.url)
  const [candidate] = await sdk.candidates(taskId)
  await sdk.resume(taskId, candidate.id)
  p.stop()
  const resume = (resumeClaimId: string) => call('host.connect', { ...connectTo, resumeClaimId, ifDisconnected: true })
  await assert.rejects(resume(previous.claimId), /Inactive host connection/)
  const active = await resume(live.claimId)
  assert.equal(active.claimId, live.claimId)
  const { event } = await call('host.next', { taskId: b.id, connectionId: active.connectionId })
  assert.equal(event.id, request.eventId)
  const { claimId } = event
  const restored = await call('round.reserve', { ...request, claimId })
  assert.equal(restored.id, revisionId)
  assert.equal(restored.status, 'interrupted')
  assert.equal(readFileSync(join(restored.dir, 'picker.txt'), 'utf8'), 'Waiting for visual review')
  const retry = await call('preview.build', { taskId, revisionId, claimId })
  assert.notEqual(retry.observationId, lost.observationId)
  const review = { taskId, revisionId, claimId, note: 'Fixture review' }
  await assert.rejects(call('review.record', { ...review, observationId: lost.observationId }), /current attempt/)
  await call('review.record', { ...review, observationId: retry.observationId })
  const done = await call('task.get', { taskId })
  assert.equal(done.revisions.length, 2)
  assert.equal(done.events[0].status, 'acted')
  assert.equal(done.events[0].resultId, revisionId)
})
