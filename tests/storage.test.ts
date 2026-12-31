import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DesignClient, type Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

interface Revision { id: string; label: string; attempt: string; url?: string; observations: { id: string }[] }

function setup(t: TestContext) {
  const p = pilot()
  t.after(() => p.cleanup())
  writeFileSync(join(p.checkout, 'shared.txt'), 'shared\n'.repeat(20_000))
  const home = p.env.DESIGN_HOME
  const cli = (args: string[], input: string) => {
    const { status, stdout, stderr } = spawnSync(p.env.DESIGN_BIN, args, { env: p.env, input, encoding: 'utf8' })
    assert.equal(status, 0, stderr)
    return stdout
  }
  return { ...p, home, cli, root: (taskId: string) => join(home, 'tasks', taskId) }
}

function digest(dir: string) {
  const hash = createHash('sha256')
  for (const file of (readdirSync(dir, { recursive: true }) as string[]).sort()) {
    const path = join(dir, file)
    hash.update(file + '\0' + lstatSync(path).mode + '\0')
    if (lstatSync(path).isFile()) hash.update(readFileSync(path))
  }
  return hash.digest('hex')
}

test('A prune removes only what can be rebuilt and leaves every design usable', async t => {
  const { call, checkout, home, root, cli, ready } = setup(t)
  const task = await call('task.bind', { checkout, trusted: true, brief: 'A new picker', count: 3 })
  const taskId = task.id
  await ready(taskId)
  const { slots } = await call('round.reserve', { taskId, eventId: task.events[0].id })
  const [locked, late, draft] = slots
  const build = async (slot: { id: string; dir: string }, body: string, passed = true) => {
    writeFileSync(join(slot.dir, 'picker.txt'), body)
    const built = await call('preview.build', { taskId, revisionId: slot.id })
    return call('review.record', { taskId, ...built.reviewInput, passed, note: 'Checked ' + body })
  }
  // A rejected build keeps its editor and its sealed source. The correction replaces both.
  const rejected = await build(locked, 'clipped', false)
  await build(rejected.correction, 'fits')
  cli(['lock', taskId, locked.id], 'yes\n')
  await build(late, 'second')
  writeFileSync(join(draft.dir, 'picker.txt'), 'unfinished idea')
  // An editor can still write to its old path after the review.
  for (let i = 0; existsSync(late.dir) && i < 100; i++) await delay(20)
  mkdirSync(late.dir, { recursive: true })
  writeFileSync(join(late.dir, 'picker.txt'), 'late edit')

  writeFileSync(join(checkout, 'other.txt'), 'changes the baseline')
  const before = await call('task.refresh', { taskId })
  const patch = await call('patch.prepare', { taskId, revisionId: locked.id }).catch((e: Error) => e.message)
  mkdirSync(join(home, 'cache/workspaces/old/slot-0/src'), { recursive: true })
  writeFileSync(join(home, 'cache/workspaces/old/slot-0/src/index.js'), 'cached')
  const folder = (path: string, days: number) => {
    mkdirSync(path)
    writeFileSync(join(path, 'file'), 'left')
    const time = Date.now() / 1000 - days * 86400
    utimesSync(path, time, time)
    return path
  }
  const stale = folder(join(home, 'jobs', 'a'.repeat(32)), 3)
  const recent = folder(join(home, 'jobs', 'b'.repeat(32)), 0)
  const temporary = folder(join(home, '.tmpstale'), 3)
  const unowned = folder(join(home, 'tasks', 'c'.repeat(32)), 3)

  const revisions: Revision[] = before.revisions
  const trees = () => revisions.flatMap(r => [join(root(taskId), r.id, 'source'), join(root(taskId), r.attempt ?? '-', 'snapshot')])
    .filter(dir => existsSync(dir) && !dir.startsWith(join(root(taskId), late.id)) || dir.startsWith(join(root(taskId), draft.id)))
  const contents = trees().map(dir => [dir, digest(dir)])
  const old = readdirSync(root(taskId)).filter(name => existsSync(join(root(taskId), name, 'snapshot')) &&
    !revisions.some(r => r.attempt === name))
  const everything = digest(home + '/tasks')

  const usage = await call('storage.report')
  const plan = await call('storage.prune')
  assert.equal(plan.removed, false)
  assert.equal(digest(home + '/tasks'), everything, 'a plan changes nothing')
  assert.deepEqual(plan.items.map((item: { kind: string }) => item.kind), ['caches', 'workingCopies', 'replacedBuilds', 'duplicates', 'leftovers'])
  assert.deepEqual(plan.kept.map((row: { path: string }) => row.path), [late.dir])
  assert.match(cli(['prune'], 'no\n'), /finished working cop[\s\S]*Canceled/)
  assert.equal(digest(home + '/tasks'), everything, 'a declined prune changes nothing')

  assert.match(cli(['prune'], 'yes\n'), /Kept .*\/source\.[\s\S]*Removed \d/)
  for (const [dir, hash] of contents) if (existsSync(dir)) assert.equal(digest(dir), hash, dir)
  assert.equal(readFileSync(join(draft.dir, 'picker.txt'), 'utf8'), 'unfinished idea')
  assert.equal(readFileSync(join(late.dir, 'picker.txt'), 'utf8'), 'late edit')
  assert.equal(old.length, 1)
  assert.equal(existsSync(join(root(taskId), old[0], 'snapshot')), false)
  assert.equal(existsSync(join(home, 'jobs', old[0], 'site')), false)
  assert.ok(existsSync(join(root(taskId), old[0], 'changes.patch')), 'the patch of a replaced build stays')
  assert.equal(existsSync(locked.dir), false)
  for (const path of [stale, temporary, join(home, 'cache')]) assert.equal(existsSync(path), false, path)
  for (const path of [recent, unowned]) assert.ok(existsSync(path), path)
  assert.deepEqual(readdirSync(home).filter(name => name.startsWith('.trash')), [])
  const baselines = revisions.filter(r => r.label === 'Current').map(r => join(root(taskId), r.id, 'source/shared.txt'))
  assert.equal(baselines.length, 2)
  assert.equal(new Set(baselines.map(path => statSync(path).ino)).size, 1)

  const after = await call('storage.report')
  assert.ok(after.bytes < usage.bytes)
  assert.equal(after.tasks[0].id, taskId)
  assert.match(cli(['storage'], ''), new RegExp(`Build caches[\\s\\S]*${taskId}`))
  const again = await call('storage.prune')
  assert.deepEqual(again.items, [])

  const current = await call('task.get', { taskId })
  assert.deepEqual(current.revisions.map((r: Revision) => [r.id, r.label, r.observations.length]),
    revisions.map(r => [r.id, r.label, r.observations.length]))
  for (const r of current.revisions as Revision[]) if (r.url) assert.equal((await fetch(r.url)).status, 200)
  for (const o of current.revisions.find((r: Revision) => r.id === locked.id).observations)
    await call('evidence.read', { taskId, revisionId: locked.id, observationId: o.id })
  assert.equal(await call('patch.prepare', { taskId, revisionId: locked.id }).catch((e: Error) => e.message), patch)
  const unfinished = await call('preview.build', { taskId, revisionId: draft.id })
  assert.equal(unfinished.status, 'pending')
  assert.ok((await call('session.export', { taskId })).path)
})

test('A prune waits for a running build', async t => {
  const { call, checkout, home, ready } = setup(t)
  const task = await call('task.bind', { checkout, trusted: true, brief: 'Slow' })
  await ready(task.id)
  const slot = await call('round.reserve', { taskId: task.id, eventId: task.events[0].id })
  writeFileSync(join(slot.dir, 'picker.txt'), 'wait')
  const ref = { taskId: task.id, revisionId: slot.id }
  const build = assert.rejects(call('preview.build', ref), /interrupted/i)
  for (let i = 0; i < 200; i++) {
    if ((await call('task.get', { taskId: task.id })).revisions[1].status === 'building') break
    await delay(20)
  }
  mkdirSync(join(home, 'cache'), { recursive: true })
  let finished = false
  const prune = call('storage.prune', { confirm: true }).then(result => { finished = true; return result })
  await delay(700)
  assert.equal(finished, false)
  assert.ok(existsSync(join(home, 'cache')))
  await call('job.cancel', ref)
  await build
  assert.equal((await prune).removed, true)
  assert.equal(existsSync(join(home, 'cache')), false)
  assert.equal(readFileSync(join(slot.dir, 'picker.txt'), 'utf8'), 'wait')
})

test('Deleting a design needs a confirmation, protects active work and unlinks its project', async t => {
  const { call, checkout, home, root, cli, ready, env } = setup(t)
  const project = await call('project.create', { name: 'Reading', starter: 'static', trusted: true, brief: 'One option' })
  const slot = await call('round.reserve', { taskId: project.id, eventId: project.events[0].id })
  writeFileSync(join(slot.dir, 'picker.txt'), 'Save page')
  const ref = { taskId: project.id, revisionId: slot.id }
  const built = await call('preview.build', ref)
  await call('review.record', { ...ref, ...built.reviewInput, note: 'Readable' })
  cli(['lock', project.id, slot.id], 'yes\n')
  const adapted = await call('project.adapt', { taskId: project.id, checkout, trusted: true })
  await ready(adapted.id)
  assert.equal(adapted.integration.sourceTaskId, project.id)
  mkdirSync(join(home, 'network/shares'), { recursive: true })
  const share = join(home, 'network/shares', `w-device-${project.id}`)
  writeFileSync(share, '{}')
  writeFileSync(join(home, 'network/shares', `w-device-${adapted.id}`), '{}')

  const plan = await call('task.delete', { taskId: project.id })
  assert.equal(plan.deleted, false)
  assert.deepEqual(plan.linked, [{ id: adapted.id, name: adapted.name }])
  assert.ok(plan.project.startsWith(join(home, 'projects')))
  await assert.rejects(call('task.delete', { taskId: project.id, confirm: true }), /design delete TASK_ID/)
  assert.match(cli(['delete', project.id], 'no\n'), /project files[\s\S]*Canceled/)
  assert.equal((await call('task.get', { taskId: project.id })).lockedId, slot.id)

  const jobs = readdirSync(join(home, 'jobs')).length
  assert.match(cli(['delete', project.id], 'yes\n'), /loses its link[\s\S]*Deleted/)
  await assert.rejects(call('task.get', { taskId: project.id }), /Unknown task/)
  for (const path of [root(project.id), plan.project, share]) assert.equal(existsSync(path), false, path)
  assert.equal(readdirSync(join(home, 'jobs')).length, jobs - 1)
  assert.equal(readdirSync(join(home, 'network/shares')).length, 1)
  const other = await call('task.get', { taskId: adapted.id })
  assert.equal(other.integration, null)
  assert.equal((await fetch(other.revisions[0].url)).status, 200)
  assert.equal(readFileSync(join(checkout, 'picker.txt'), 'utf8'), 'current')

  const identity = { host: 'pi', sessionId: 'session', marker: 'bound' }
  const bound = await call('task.bind', { checkout, trusted: true, brief: 'Bound', ...identity })
  await ready(bound.id)
  const connection = await call('host.connect', { taskId: bound.id, ...identity })
  await call('round.reserve', { taskId: bound.id, eventId: bound.events[0].id, claimId: connection.claimId })
  const refused = spawnSync(env.DESIGN_BIN, ['delete', bound.id], { env, input: 'yes\n', encoding: 'utf8' })
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /agent is working on this design/)
  assert.ok(existsSync(root(bound.id)))
  await call('host.disconnect', { taskId: bound.id, connectionId: connection.connectionId })
  // An interrupted patch.prepare stops before its record is written.
  mkdirSync(join(root(bound.id), 'deliveries', 'd'.repeat(32)), { recursive: true })
  cli(['delete', bound.id], 'yes\n')
  assert.deepEqual((await call('task.list', { all: true })).map((row: { id: string }) => row.id), [adapted.id])
})

test('Revisions with the same stories share one saved list, also in tasks from an older version', async t => {
  const { call, checkout, home, env, ready, stop } = setup(t)
  const catalog = Array.from({ length: 200 }, (_, i) => ({
    id: 'picker--' + i, title: 'Picker / State ' + i, path: '/iframe.html?id=picker--' + i,
  }))
  writeFileSync(env.DESIGN_STORYBOOK_ADAPTER, `
    import {mkdirSync,writeFileSync} from 'node:fs'
    mkdirSync(process.argv[3])
    writeFileSync(process.argv[3]+'/iframe.html','<div id="storybook-root"><button>Picker</button></div>')
    console.log(JSON.stringify({path:'/iframe.html?id=picker--0',catalog:${JSON.stringify(catalog)}}))`)
  const { id: taskId } = await call('task.bind', { checkout, trusted: true, brief: 'A new picker' })
  await ready(taskId)
  stop()

  // The form that version 0.9.0 saved: every revision has every story.
  const saved = (change?: (state: Task) => void) => {
    const db = new DatabaseSync(join(home, 'design.sqlite'))
    try {
      const read = () => (db.prepare('SELECT state FROM tasks').get() as { state: string }).state
      if (change) {
        const state = JSON.parse(read())
        change(state)
        db.prepare('UPDATE tasks SET state=?').run(JSON.stringify(state))
      }
      return read()
    } finally { db.close() }
  }
  const older = saved(state => {
    const [current] = state.revisions
    current.catalog = catalog
    const copy = (n: number, rows = catalog) =>
      ({ ...current, id: String(n).repeat(32), label: n + 'a', baseId: current.id, observations: [], catalog: rows })
    state.revisions.push(copy(1), copy(2, catalog.slice(1)), copy(3), copy(4, catalog.slice(1)))
  })
  const lists = [catalog, catalog, catalog.slice(1), catalog, catalog.slice(1)]

  const task: Task = await call('task.get', { taskId, watch: false })
  assert.deepEqual(task.revisions.map(r => r.catalog), lists)
  assert.deepEqual(task.catalog, catalog.slice(1))
  assert.ok(saved().length < older.length / 2, 'Opening the task saves each list once')

  const link = new URL((await call('workspace.url', { taskId })).url)
  const request = (op: string, input: object, headers = {}) => fetch(`${link.origin}/api/${op}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input),
  }).then(r => r.text())
  const { token } = JSON.parse(await request('workspace.pair', { code: link.hash.split('=')[1] }))
  // An open tab of an older Studio does not ask for the short form.
  const authorization = 'Bearer ' + token
  const full = await request('task.get', { taskId }, { authorization })
  assert.deepEqual(JSON.parse(full).revisions.map((r: Task['revisions'][number]) => r.catalog), lists)
  const short = await request('task.get', { taskId }, { authorization, 'x-design-catalogs': 'compact' })
  assert.ok(short.length < full.length / 2)
  const sdk = new DesignClient(link.origin, token)
  assert.deepEqual(await sdk.get(taskId), JSON.parse(full))
  assert.deepEqual(await sdk.tasks(), [JSON.parse(full)])
})
