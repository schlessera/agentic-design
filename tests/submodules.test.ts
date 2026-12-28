import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pilot } from './fixture.ts'

const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=pilot', '-c', 'user.email=pilot@example.invalid', '-c', 'commit.gpgSign=false',
  '-c', 'protocol.file.allow=always', ...args,
], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

function write(root: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
}

function repository(root: string, files: Record<string, string>) {
  mkdirSync(root)
  git(root, 'init', '-q', '--initial-branch=main')
  write(root, files)
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'start')
}

// `vendor/kit` has its own submodule `vendor/kit/icons`. `vendor/docs` was
// never downloaded, and `scratch` is a repository that the project ignores.
function project(t: TestContext) {
  const p = pilot()
  t.after(() => p.cleanup())
  const { checkout, state } = p
  repository(join(state, 'icons'), { 'star.txt': 'star' })
  repository(join(state, 'docs'), { 'guide.txt': 'guide' })
  repository(join(state, 'kit'), { 'button.txt': 'button', '.gitignore': 'build\n' })
  git(join(state, 'kit'), 'submodule', '--quiet', 'add', join(state, 'icons'), 'icons')
  git(join(state, 'kit'), 'commit', '-qm', 'icons')
  git(checkout, 'submodule', '--quiet', 'add', join(state, 'kit'), 'vendor/kit')
  git(checkout, 'submodule', '--quiet', 'add', join(state, 'docs'), 'vendor/docs')
  git(checkout, 'submodule', '--quiet', 'update', '--init', '--recursive')
  git(checkout, 'submodule', '--quiet', 'deinit', '--force', 'vendor/docs')
  writeFileSync(p.env.DESIGN_STORYBOOK_ADAPTER, `
    import {existsSync,mkdirSync,writeFileSync,readFileSync} from "node:fs"
    const [source,site] = process.argv.slice(2)
    const read = name => readFileSync(source+'/'+name,'utf8')
    for (const name of ['scratch','vendor/kit/build','vendor/kit/.git','vendor/docs'])
      if (existsSync(source+'/'+name)) throw Error('Unexpected '+name)
    const text = [read('picker.txt'),read('vendor/kit/button.txt'),read('vendor/kit/icons/star.txt')].join(' ')
    mkdirSync(site)
    writeFileSync(site+'/iframe.html','<div id="storybook-root"><button>'+text+'</button></div>')
    console.log(JSON.stringify({path:'/iframe.html?id=pilot',screenPath:'/iframe.html?id=pilot'}))
  `)
  return p
}

test('a preview reads submodules, and a design cannot change them', async t => {
  const p = project(t)
  const { call, checkout, state } = p
  git(checkout, 'commit', '-qm', 'submodules')
  repository(join(checkout, 'scratch'), { 'notes.txt': 'private' })
  write(checkout, { 'vendor/kit/build/out.txt': 'generated', 'vendor/kit/button.txt': 'edited button' })

  const task = await call('task.bind', { checkout, trusted: true, delegate: true, brief: 'Shorter' })
  const taskId = task.id
  const html = (attempt: string) => readFileSync(join(state, 'home/jobs', attempt, 'site/iframe.html'), 'utf8')
  assert.match(html((await p.ready(taskId)).attempt), /current edited button star/)

  const slot = await call('round.reserve', { taskId, eventId: task.events[0].id })
  const ref = { taskId, revisionId: slot.id }
  const build = () => call('preview.build', ref)
  write(slot.dir, { 'picker.txt': 'short', 'vendor/kit/icons/star.txt': 'moon' })
  await assert.rejects(build(), /vendor\/kit is a Git submodule/)
  write(slot.dir, { 'vendor/kit/icons/star.txt': 'star', 'vendor/docs/new.txt': 'new' })
  await assert.rejects(build(), /vendor\/docs is a Git submodule/)
  rmSync(join(slot.dir, 'vendor/docs'), { recursive: true })
  const built = await build()
  assert.match(html(built.attempt), /short edited button star/)
  await call('review.record', { ...ref, observationId: built.observationId, note: 'Good' })
  await call('direction.lock', ref)
  const patch = await call('patch.prepare', ref)
  assert.deepEqual(patch.files.map((file: { path: string }) => file.path), ['picker.txt'])
  assert.deepEqual(patch.disputed, [])

  // Git reports the same status for the second edit, so its files are checked.
  for (const text of ['second button', 'third button!']) {
    write(checkout, { 'vendor/kit/button.txt': text })
    let baseline
    for (let n = 0; n < 100 && !baseline; n++) {
      await delay(100)
      const [current] = (await call('task.get', { taskId })).revisions
      if (current.status === 'ready' && html(current.attempt).includes(text)) baseline = current
    }
    assert.ok(baseline, text)
  }
})

test('a submodule that is staged but not committed is not unfinished work', async t => {
  const p = project(t)
  const { call, checkout } = p
  const task = await call('task.bind', { checkout, trusted: true, delegate: true, brief: 'Shorter' })
  const taskId = task.id
  await p.ready(taskId)
  const slot = await call('round.reserve', { taskId, eventId: task.events[0].id })
  const ref = { taskId, revisionId: slot.id }
  write(slot.dir, { 'picker.txt': 'short' })
  const built = await call('preview.build', ref)
  await call('review.record', { ...ref, observationId: built.observationId, note: 'Good' })
  await call('direction.lock', ref)
  assert.deepEqual((await call('patch.prepare', ref)).disputed, ['.gitmodules'])
})

test('review evidence covers a submodule by its commit', async t => {
  const p = project(t)
  const { call, checkout } = p
  write(checkout, {
    'ui/picker.js': "import '../vendor/kit/button.txt'\n",
    '.agentic-design/ci.json': JSON.stringify({ version: 1, cases: [{ id: 'picker', roots: ['ui/picker.js'], packages: ['ui'] }] }),
  })
  const commit = () => {
    git(checkout, 'add', '--all')
    git(checkout, 'commit', '-qm', 'step')
    return git(checkout, 'rev-parse', 'HEAD')
  }
  const base = commit()
  const kit = join(checkout, 'vendor/kit')
  write(kit, { 'button.txt': 'new button' })
  git(kit, 'commit', '-qam', 'button')
  const head = commit()
  const ci = { repository: 'example/picker', base, head, reviewer: 'Reviewer' }
  const review = async () => {
    const task = await call('task.bind', { checkout, trusted: true, story: 'picker', brief: 'Check' })
    const current = await p.ready(task.id)
    const id = (view: string) => current.observations.find((o: { view: string }) => o.view === view).id
    const ref = { taskId: task.id, revisionId: current.id }
    const seen = { ...ref, observationId: id('component'), note: 'Good' }
    await call('review.record', { ...seen, screenObservationId: id('screen'), screenPassed: true })
    await call('policy.inspect', { ...seen, choice: 'Keep', reason: 'Fits', uncertainty: 'None' })
    return call('delivery.record', { ...ref, ci })
  }
  const { record } = (await review()).ci
  assert.equal(record.cases.picker.inputs['vendor/kit'], '160000 commit ' + git(kit, 'rev-parse', 'HEAD'))
  assert.deepEqual(Object.keys(record.cases.picker.inputs), ['ui/picker.js', 'vendor/kit'])
  const verify = () => spawnSync(resolve('target/debug/design'), ['ci', '-'],
    { env: p.env, input: JSON.stringify({ checkout, ...ci, record }), encoding: 'utf8' })
  assert.equal(verify().status, 0, verify().stdout)
  write(kit, { 'button.txt': 'edited after the commit' })
  await assert.rejects(review(), /vendor\/kit/)
})
