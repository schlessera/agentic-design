import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { DesignClient, type Revision, type Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

async function pair(link: string) {
  const url = new URL(link)
  const result = await fetch(url.origin + '/api/workspace.pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: url.hash.split('=')[1] }),
  })
  assert.ok(result.ok)
  return new DesignClient(url.origin, (await result.json()).token)
}

function current(task: Task, label: string) {
  const matches = task.revisions.filter(r => r.label === label && !r.superseded)
  assert.equal(matches.length, 1, label)
  return matches[0] as Revision & { baseId: string; review?: string }
}

function evidence(r: Revision, view: 'component' | 'screen' = 'component') {
  const observation = r.observations.find(o => o.kind === 'render' && o.view === view)
  assert.ok(observation, r.error ?? view)
  return observation.id
}

function fixture(screen = false) {
  const p = pilot()
  writeFileSync(join(p.checkout, 'shared.txt'), 'original')
  writeFileSync(p.env.DESIGN_STORYBOOK_ADAPTER, `
    import {existsSync,mkdirSync,writeFileSync,readFileSync} from "node:fs"
    const [source,site] = process.argv.slice(2)
    const read = name => readFileSync(source + '/' + name, 'utf8')
    const picker = read('picker.txt'), shared = read('shared.txt')
    if (picker === 'break' && shared !== 'original') throw Error('Incompatible shared button')
    if (shared === 'hold') {
      const gate = new URL('./gate', import.meta.url)
      writeFileSync(gate, 'waiting')
      while (existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 25))
    }
    mkdirSync(site)
    writeFileSync(site+'/iframe.html', '<div id="storybook-root"><button onclick="this.textContent += 1">' + picker + ' ' + shared + '</button></div>')
    console.log(JSON.stringify({path:'/iframe.html?id=pilot', screenPath:${screen ? "'/iframe.html?id=screen'" : "null"}}))
  `)
  return p
}

test('AC30 · refresh an open comparison together, retain exact feedback and isolate failures', async t => {
  const p = fixture()
  t.after(() => p.cleanup())
  const { call, checkout } = p
  // The service home can itself be inside another Git repository.
  execFileSync('git', ['init', '-q'], { cwd: p.state })
  const task = await call('task.bind', { checkout, trusted: true, brief: 'A compact control' })
  const taskId = task.id
  const sdk = await pair(task.url)
  const before = await p.ready(taskId)
  const first = await call('round.reserve', { taskId, eventId: task.events[0].id })
  const build = async (slot: { dir: string; id: string }, value: string, reveal = true) => {
    const ref = { taskId, revisionId: slot.id }
    writeFileSync(join(slot.dir, 'picker.txt'), value)
    const result = await call('preview.build', ref)
    if (reveal) await call('review.record', { ...ref, observationId: result.observationId, note: value })
    return result
  }
  await build(first, 'compact')
  const event = await sdk.submit(taskId, {
    requestId: 'variants', text: 'Explore this shape', revisionId: first.id, count: 4,
  })
  const { slots } = await call('round.reserve', { taskId, eventId: event.id })
  const [a, b, c, d] = slots
  const saved = await build(a, 'rounded')
  writeFileSync(join(b.dir, 'shared.txt'), 'conflicting edit')
  await build(b, 'square')
  await build(c, 'hidden', false)
  await build(d, 'break')
  const feedback = await sdk.submit(taskId, {
    requestId: 'feedback', revisionId: a.id, observationId: saved.observationId, text: 'Keep this header',
  })

  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: checkout })
  git('switch', '-qc', 'feature')
  writeFileSync(join(checkout, 'shared.txt'), 'staged')
  git('add', 'shared.txt')
  const index = readFileSync(join(checkout, '.git/index'))
  writeFileSync(join(checkout, 'shared.txt'), 'updated')
  writeFileSync(join(checkout, 'fixture.json'), '{}')
  const changes = await call('task.changes', { taskId })
  assert.equal(changes.changed, true)
  assert.deepEqual(changes.changedFiles, ['fixture.json', 'shared.txt'])
  await assert.rejects(sdk.call('direction.lock', { taskId, revisionId: a.id }), /checkout changed/i)
  let building = false
  let view
  for (let i = 0; i < 300; i++) {
    view = await sdk.call<Task & { refresh?: { status: string; stale: boolean } }>('task.get', { taskId })
    if (view.refresh?.status === 'building') {
      building = true
      assert.equal(view.refresh.stale, true)
      assert.equal(view.revisions[0].id, before.id)
      assert.equal(current(view, '2a').id, a.id)
    }
    if (view.refresh?.status === 'ready') break
    await delay(100)
  }
  assert.ok(building)
  assert.ok(view)
  assert.equal(view.refresh?.status, 'ready')
  assert.notEqual(view.revisions[0].id, before.id)
  assert.equal(current(view, '1a').id, first.id)
  assert.equal(view.revisions.find(r => r.id === a.id)?.superseded, true)
  assert.equal(view.revisions.find(r => r.id === a.id)?.url, saved.url)
  const fresh = current(view, '2a')
  assert.equal(fresh.previousId, a.id)
  assert.equal(fresh.baseId, view.revisions[0].id)
  assert.equal(fresh.status, 'pending')
  assert.equal(fresh.refreshed, true)
  assert.ok(fresh.url)
  assert.ok(!fresh.review)
  const blocked = current(view, '2b')
  assert.equal(blocked.status, 'failed')
  assert.match(blocked.error!, /conflict/i)
  assert.equal(blocked.previousId, b.id)
  assert.ok(!blocked.url)
  const unseen = current(view, '2c')
  assert.equal(unseen.id, c.id)
  assert.equal(unseen.status, 'pending')
  assert.ok(!unseen.url)
  assert.deepEqual(unseen.observations, [])
  assert.equal(current(view, '2d').status, 'failed')
  assert.match(current(view, '2d').error!, /adapter failed/i)
  assert.deepEqual(view.events.find(e => e.id === feedback.id), feedback)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.goto(view.revisions[0].url!)
    assert.equal(await page.locator('button').innerText(), 'current updated')
    await page.goto(fresh.url)
    await page.locator('button').click()
    assert.equal(await page.locator('button').innerText(), 'rounded updated1')
  } finally { await browser.close() }
  const reply = await call('task.refresh', { taskId })
  assert.equal(reply.branch, 'refs/heads/feature')
  assert.equal(reply.index, changes.index)
  assert.equal(reply.revisions.length, view.revisions.length)
  assert.equal((await call('task.changes', { taskId })).changed, false)
  assert.deepEqual(readFileSync(join(checkout, '.git/index')), index)
  assert.equal(readFileSync(join(checkout, 'picker.txt'), 'utf8'), 'current')
  assert.equal(readFileSync(join(checkout, 'shared.txt'), 'utf8'), 'updated')
  await assert.rejects(call('round.reserve', {taskId,eventId:feedback.id,baseId:a.id}), /refreshed revision as baseId/)
  const followup = await call('round.reserve', {taskId,eventId:feedback.id,baseId:fresh.id})
  assert.equal(readFileSync(join(followup.dir,'fixture.json'),'utf8'), '{}')
  const failed = current(view, '2d')
  writeFileSync(join(p.env.DESIGN_HOME, 'tasks', taskId, failed.id, 'source', 'picker.txt'), 'repaired')
  await call('preview.build', { taskId, revisionId: failed.id })
  const correction = current(await sdk.get(taskId), '2d')
  assert.equal(correction.status, 'pending')
  assert.ok(!correction.url)
})

test('D96 · refresh while offline, resume quietly, require both views and lock the requested revision once', async t => {
  const p = fixture(true)
  t.after(() => p.cleanup())
  const { call, checkout } = p
  const identity = { host: 'pi', sessionId: 'original', marker: 'bound' }
  // The checkout's read bits survive patch replay under the service's 0077 umask.
  chmodSync(join(checkout, 'picker.txt'), 0o644)
  const task = await call('task.bind', { checkout, ...identity, trusted: true, baseline: false, brief: 'A new picker' })
  const taskId = task.id
  const sdk = await pair(task.url)
  const connect = () => call('host.connect', { taskId, ...identity })
  const first = await connect()
  const slot = await call('round.reserve', {
    taskId, eventId: task.events[0].id, claimId: first.claimId, requireScreen: true,
  })
  writeFileSync(join(slot.dir, 'picker.txt'), 'compact')
  const ref = { taskId, revisionId: slot.id, claimId: first.claimId }
  const initial = await call('preview.build', ref)
  await call('review.record', {
    ...ref, observationId: initial.observationId, screenObservationId: initial.screenObservationId, screenPassed:true, note: 'Both views fit',
  })
  await call('host.disconnect', { ...first, taskId })
  const before = await call('task.get', { taskId })
  writeFileSync(join(checkout, 'shared.txt'), 'updated')
  await assert.rejects(call('task.refresh', ref), /expired host claim/i)
  const refreshed = await call('task.refresh', { taskId })
  const a = current(refreshed, '1a')
  assert.equal(refreshed.connected, false)
  assert.deepEqual(refreshed.events, before.events)
  assert.deepEqual(refreshed.automation.spend, before.automation.spend)
  assert.equal(refreshed.automation.remaining.rounds, before.automation.remaining.rounds)
  assert.equal(a.status, 'pending')
  assert.ok(a.url && a.screenUrl)
  assert.ok(!a.review && !a.screenReview)
  const session = await connect()
  const live = { taskId, connectionId: session.connectionId }
  assert.equal((await call('host.next', live)).event, null)
  const review = { taskId, revisionId: a.id, observationId: evidence(a), note: 'Updated control fits' }
  await assert.rejects(call('review.record', { ...review, claimId: first.claimId }), /expired host claim/i)
  const pending = await sdk.call<Task>('direction.lock', { taskId, revisionId: a.id })
  assert.equal(pending.pendingLock?.revisionId, a.id)
  assert.ok(!pending.lockedId)
  const event = (await call('host.next', live)).event
  assert.equal(event.kind, 'recheck')
  assert.equal(event.revisionId, a.id)
  assert.deepEqual(event.pendingReviews, [a.id])
  await call('host.received', { ...live, eventId: event.id })
  const partial = await call('review.record', { ...review, claimId: session.claimId })
  assert.equal(partial.view, 'screen')
  assert.ok(!(await sdk.get(taskId)).lockedId)
  await assert.rejects(call('patch.prepare', { taskId, revisionId: a.id }), /lock/i)
  const screen = { ...review, view: 'screen', claimId: session.claimId, observationId: evidence(a, 'screen') }
  await call('review.record', screen)
  await call('review.record', screen)
  const locked = await call('task.get', { taskId })
  assert.equal(locked.lockedId, a.id)
  assert.equal(locked.pendingLock, null)
  assert.equal(locked.lockHistory.length, 1)
  assert.equal((await call('host.next', live)).event, null)
  const patch = await call('patch.prepare', { taskId, revisionId: a.id })
  assert.match(patch.designDiff, /\+compact/)
  assert.doesNotMatch(patch.designDiff, /shared.txt/)

  // Keep the evidence on the original lock until a reviewer chooses to replace it.
  await sdk.call('direction.lock', { taskId, revisionId: a.id, region: 'header' })
  await sdk.call('state.inventory', { taskId, cases: [{ id: 'plain', title: 'Closed' }] })
  const state = { taskId, revisionId: a.id, caseId: 'plain', claimId: session.claimId }
  const capture = await call('state.capture', state)
  await call('state.review', { ...state, observationId: capture.observationId, note: 'Closed state works' })
  writeFileSync(join(checkout, 'shared.txt'), 'updated again')
  const replaced = await call('task.refresh', { taskId })
  assert.equal(replaced.lockedId, a.id)
  assert.equal(replaced.partLocks[0].revisionId, a.id)
  assert.equal(replaced.cases[0].status, 'pending')
  assert.equal(replaced.cases[0].observationId, capture.observationId)
  await assert.rejects(call('patch.prepare', { taskId, revisionId: a.id }), /lock/i)
  const later = current(replaced, '1a')
  await sdk.submit(taskId, { requestId: 'next', revisionId: later.id, text: 'Check the mobile view too' })
  const turn = (await call('host.next', live)).event
  assert.equal(turn.kind, 'feedback')
  assert.deepEqual(turn.pendingReviews, [later.id])
  await call('host.received', { ...live, eventId: turn.id })
  await call('review.record', {
    taskId, revisionId: later.id, claimId: session.claimId, observationId: evidence(later),
    screenObservationId: evidence(later, 'screen'), note: 'Both updated views checked',
  })
  assert.equal((await sdk.get(taskId)).lockedId, a.id)
})

test('AC72 · a second change during a CLI lock request cannot inherit the first approval', async t => {
  const p = fixture(true)
  t.after(() => p.cleanup())
  const { call, checkout } = p
  const task = await call('task.bind', { checkout, trusted: true, baseline: false, brief: 'Make it compact' })
  const taskId = task.id
  const slot = await call('round.reserve', { taskId, eventId: task.events[0].id, requireScreen: true })
  writeFileSync(join(slot.dir, 'picker.txt'), 'compact')
  const initial = await call('preview.build', { taskId, revisionId: slot.id })
  await call('review.record', {
    taskId, revisionId: slot.id, observationId: initial.observationId,
    screenObservationId: initial.screenObservationId, screenPassed:true, note: 'Both original views fit',
  })
  writeFileSync(join(checkout, 'shared.txt'), 'version 2')
  const seen = current(await call('task.refresh', { taskId }), '1a')
  execFileSync(p.env.DESIGN_BIN, ['lock', taskId, '1a'], { env: p.env, input: 'yes\n' })
  const ref = { taskId, revisionId: seen.id }
  assert.equal((await call('task.get', { taskId })).pendingLock.revisionId, seen.id)
  await call('review.record', { ...ref, observationId: evidence(seen), note: 'Component works' })
  writeFileSync(join(checkout, 'shared.txt'), 'version 3')
  const late = { ...ref, observationId: evidence(seen, 'screen'), view: 'screen', note: 'Screen works' }
  await assert.rejects(call('review.record', late), /checkout changed/i)
  const changed = await call('task.refresh', { taskId })
  const replacement = current(changed, '1a')
  assert.equal(replacement.previousId, seen.id)
  assert.equal(changed.pendingLock.revisionId, seen.id)
  assert.equal(changed.pendingLock.stale, true)
  assert.equal(changed.pendingLock.replacementId, replacement.id)
  await assert.rejects(call('review.record', late), /review/)
  await call('review.record', {
    taskId, revisionId: replacement.id, observationId: evidence(replacement),
    screenObservationId: evidence(replacement, 'screen'), note: 'Latest views fit',
  })
  const stillPending = await call('task.get', { taskId })
  assert.equal(stillPending.pendingLock.revisionId, seen.id)
  assert.equal(stillPending.lockedId, null)
  await assert.rejects(call('patch.prepare', { taskId, revisionId: replacement.id }), /lock/i)
})

test('AC30 · discard an in-flight comparison on another save or an expired host claim', async t => {
  const p = fixture()
  t.after(() => p.cleanup())
  const { call, checkout } = p
  const identity = { host: 't3', sessionId: 'original', marker: 'bound' }
  const task = await call('task.bind', { checkout, ...identity, trusted: true, baseline: false, brief: 'A new picker' })
  const taskId = task.id
  const { claimId, connectionId } = await call('host.connect', { taskId, ...identity })
  const slot = await call('round.reserve', { taskId, eventId: task.events[0].id, claimId })
  writeFileSync(join(slot.dir, 'picker.txt'), 'compact')
  const ref = { taskId, revisionId: slot.id, claimId }
  const original = await call('preview.build', ref)
  await call('review.record', { ...ref, observationId: original.observationId, note: 'Fits' })
  const shared = join(checkout, 'shared.txt')
  const gate = join(p.state, 'gate')
  for (const reason of ['save', 'disconnect']) {
    writeFileSync(shared, 'hold')
    const rejected = assert.rejects(call('task.refresh', ref), reason === 'save' ? /changed during capture/ : /expired host claim/i)
    try {
      for (let i = 0; i < 200 && !existsSync(gate); i++) await delay(50)
      assert.ok(existsSync(gate), 'Waiting for the staged build')
      if (reason === 'save') writeFileSync(shared, 'newer')
      else await call('host.disconnect', { taskId, connectionId })
    } finally { rmSync(gate, { force: true }) }
    await rejected
    const [unchanged] = await call('task.list')
    assert.equal(unchanged.revisions[0].id, task.revisions[0].id)
    assert.equal(current(unchanged, '1a').id, slot.id)
    assert.equal(unchanged.refresh.stale, true)
    assert.equal((await call('task.changes', { taskId })).changed, true)
  }
  writeFileSync(shared, 'newest')
  const published = await call('task.refresh', { taskId })
  assert.equal(current(published, '1a').previousId, slot.id)
  assert.equal(published.revisions.length, 4)
})

test('open a checkout during a merge conflict and read its files again only after a change', async t => {
  const p = fixture()
  t.after(() => p.cleanup())
  const { call, checkout, state, env } = p
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=pilot', '-c', 'user.email=pilot@example.invalid', '-c', 'commit.gpgSign=false', ...args,
  ], { cwd: checkout, stdio: 'pipe' })
  const link = join(checkout, 'link')
  const save = (text: string) => {
    writeFileSync(join(checkout, 'large.txt'), text.repeat(20_000))
    rmSync(link, { force: true })
    symlinkSync(text === 'ours' ? 'shared.txt' : 'picker.txt', link)
    git('add', '.')
    git('commit', '-qm', text)
  }
  save('base')
  git('branch', 'other')
  save('ours')
  git('switch', '-q', 'other')
  save('theirs')
  assert.throws(() => git('merge', '-'))
  assert.match(git('status', '--porcelain').toString(), /large\.txt/)

  // Count how often the service reads the list of files to compare them.
  const scans = join(state, 'scans')
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  mkdirSync(join(state, 'bin'))
  writeFileSync(join(state, 'bin/git'), `#!/bin/sh
case "$*" in *--others*) echo >> '${scans}';; esac
exec '${real}' "$@"
`, { mode: 0o755 })
  Object.assign(env, { PATH: join(state, 'bin') + delimiter + process.env.PATH })

  const task = await call('task.bind', { checkout, trusted: true, brief: 'A compact control' })
  const taskId = task.id
  await p.ready(taskId)
  const count = () => readFileSync(scans, 'utf8').length
  const poll = async (ms: number, done = () => false) => {
    for (const end = Date.now() + ms; Date.now() < end && !done(); await delay(200)) await call('task.get', { taskId })
  }
  await poll(1500)
  const before = count()
  await poll(2500)
  assert.equal(count(), before)

  writeFileSync(join(checkout, 'large.txt'), 'resolved')
  await poll(10_000, () => count() > before)
  assert.ok(count() > before, 'A save during the conflict must refresh the preview')
})

test('a refresh that stops before it is saved leaves the change to be found again', async t => {
  const p = fixture()
  t.after(() => p.cleanup())
  const { call, checkout, state } = p
  const task = await call('task.bind', { checkout, trusted: true, brief: 'A compact control' })
  const taskId = task.id
  await p.ready(taskId)
  const db = new DatabaseSync(join(state, 'home/design.sqlite'))
  t.after(() => db.close())
  db.exec(`CREATE TRIGGER stop BEFORE UPDATE ON tasks
    WHEN json_extract(new.state, '$.refresh.status') = 'ready'
    BEGIN SELECT RAISE(ABORT, 'stopped before the save'); END`)
  writeFileSync(join(checkout, 'shared.txt'), 'changed')
  await assert.rejects(call('task.refresh', { taskId }), /stopped before the save/)
  db.exec('DROP TRIGGER stop')
  assert.equal((await call('task.changes', { taskId })).changed, true)
  const next = await call('task.refresh', { taskId })
  assert.notEqual(next.revisions[0].id, task.revisions[0].id)
  assert.equal((await call('task.changes', { taskId })).changed, false)
})
