import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { version } from '../scripts/network-update.ts'
import { pilot } from './fixture.ts'

function project(t: TestContext) {
  const p = pilot()
  t.after(() => p.cleanup())
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  writeFileSync(join(p.checkout, 'index.html'), '<button>Choose a model</button>')
  const bind = async (execution: 'container' | 'native') => {
    const task = await p.call('task.bind', {
      trusted: true, checkout: p.checkout, execution, baseline: false, story: 'auto',
      options: { explorer: 'app', theme: 'light' },
    })
    return { taskId: task.id, revisionId: task.revisions[0].id }
  }
  return { ...p, bind }
}

function policy(checkout: string, execution: string) {
  const dir = join(checkout, '.agentic-design')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'project.json'), JSON.stringify({ execution }))
}

test('AC56 · a checkout and its Git template require Docker while a native sibling still runs', async t => {
  const p = project(t)
  Object.assign(p.env, { DOCKER_HOST: 'unix://' + join(p.state, 'absent.sock') })
  const git = (...args:string[]) => execFileSync('git', args, {cwd:p.checkout})
  const sibling = join(p.state,'native')
  git('clone','--quiet','--no-local',p.checkout,sibling)
  writeFileSync(join(sibling,'index.html'),'<button>Native</button>')
  policy(p.checkout,'invalid')
  await assert.rejects(p.bind('native'),/Expected execution/)
  policy(p.checkout,'container')
  git('add','index.html','.agentic-design/project.json')
  git('-c','user.name=pilot','-c','user.email=pilot@example.invalid','commit','--no-gpg-sign','-qm','Require Docker')
  const input = {trusted:true, execution:'native', baseline:false, story:'auto'}
  const bound = await p.call('task.bind',{...input,checkout:p.checkout})
  const template = await p.call('project.create',{...input,template:p.checkout})
  assert.equal(template.standalone,true)
  for (const task of [bound,template]) {
    assert.equal(task.execution,'container')
    assert.equal((await p.call('integration.status',{taskId:task.id})).settings.execution,'container')
    const job = {taskId:task.id,revisionId:task.revisions[0].id}
    await assert.rejects(p.call('preview.build',job),/Docker|container/i)
    const blocked = await p.call('task.get',{taskId:task.id})
    assert.equal(blocked.revisions[0].status,'interrupted')
    assert.equal(blocked.revisions[0].url,undefined)
    const discovery = await p.call('project.discover',{checkout:task.checkout})
    assert.equal(discovery.packages[0].application,true)
    assert.equal(discovery.containerRequired,true)
  }
  policy(sibling,'native')
  const explicit = await p.call('task.bind',{...input,checkout:sibling,execution:'container'})
  assert.equal(explicit.execution,'container')
  const native = await p.call('task.bind',{...input,checkout:sibling})
  const result = await p.call('preview.build',{taskId:native.id,revisionId:native.revisions[0].id})
  assert.equal(result.status,'ready')
  assert.equal(result.execution,'native')
})

test('AC56 · an existing preview, a refresh and an imported task honor newly required isolation', async t => {
  const p = project(t)
  Object.assign(p.env, { DOCKER_HOST: 'unix://' + join(p.state,'absent.sock') })
  // Keep the copied source identical to the archive, with a stricter local project policy.
  writeFileSync(join(p.checkout,'.gitignore'),'.agentic-design/\n')
  const job = await p.bind('native')
  const input = {trusted:true,checkout:p.checkout,story:'auto'}
  const current = await p.call('task.bind',input)
  await p.ready(current.id)
  const {path} = await p.call('session.export',{taskId:current.id})
  p.stop()
  policy(p.checkout,'container')
  const imported = await p.call('session.import',{...input,path})
  assert.equal(imported.execution,'container')
  await assert.rejects(p.call('preview.build',job),/Docker|container/i)
  assert.equal((await p.call('task.get',{taskId:job.taskId})).execution,'container')
  writeFileSync(join(p.checkout,'index.html'),'<button>Refreshed</button>')
  const refreshed = await p.call('task.refresh',{taskId:current.id})
  assert.equal(refreshed.execution,'container')
  assert.equal(refreshed.revisions[0].status,'interrupted')
  assert.match(refreshed.revisions[0].error,/Docker|container/i)
})

test('AC56 · verification rechecks isolation before running project commands', async t => {
  const p = project(t)
  Object.assign(p.env, { DOCKER_HOST: 'unix://' + join(p.state,'absent.sock') })
  writeFileSync(join(p.checkout,'.gitignore'),'.agentic-design/\n')
  const task = await p.call('task.bind',{trusted:true,checkout:p.checkout,story:'auto',brief:'Clarify picker',delegate:true})
  const taskId = task.id
  await p.ready(taskId)
  const draft = await p.call('round.reserve',{taskId,eventId:task.events[0].id})
  const ref = {taskId,revisionId:draft.id}
  writeFileSync(join(draft.dir,'index.html'),'<button>Select</button>')
  const built = await p.call('preview.build',ref)
  assert.equal(built.execution,'native')
  await p.call('review.record',{...ref,observationId:built.observationId,screenObservationId:built.screenObservationId,screenPassed:true,note:'Both views match'})
  const locked = await p.call('direction.lock',ref)
  for (const {id:caseId} of locked.cases) {
    const {observationId} = await p.call('state.capture',{...ref,caseId})
    await p.call('state.review',{...ref,caseId,observationId,note:'Visible'})
  }
  const {patchId} = await p.call('patch.prepare',ref)
  policy(p.checkout,'container')
  const sentinel = join(p.state,'native-command')
  const commands = [['node','-e',`require('node:fs').writeFileSync(${JSON.stringify(sentinel)},'ran')`]]
  const result = await p.call('patch.verify',{...ref,patchId,commands})
  assert.equal(existsSync(sentinel),false)
  assert.equal(result.canApply,false)
  assert.equal(result.checks.at(-1).execution,'container')
  assert.match(result.checks.at(-1).detail,/Docker/i)
  assert.equal((await p.call('task.get',{taskId})).execution,'container')
})

test('AC56 · a missing Docker engine leaves isolated work retryable while native previews run', async t => {
  const p = project(t)
  Object.assign(p.env, { DOCKER_HOST: 'unix://' + join(p.state, 'absent.sock') })
  const job = await p.bind('container')
  await assert.rejects(p.call('preview.build', job), /Docker|container/i)
  const task = await p.call('task.get', { taskId: job.taskId })
  assert.equal(task.execution, 'container')
  const revision = task.revisions[0]
  assert.match(revision.error, /Docker|container/i)
  assert.notEqual(revision.status, 'failed')
  assert.equal(revision.url, undefined)
  assert.deepEqual(revision.observations, [])
  await assert.rejects(p.call('preview.build', job), /Docker|container/i)
  const native = await p.call('preview.build', await p.bind('native'))
  assert.equal(native.status, 'ready')
  assert.equal(native.execution, 'native')
})

// Build the dedicated image first. Native projects never require Docker.
const skip = process.env.DESIGN_CONTAINER_TESTS !== '1'

test('a client upgraded by an older sync command prepares its first local image without a follower', {skip}, async t => {
  const p = project(t)
  const dir = join(p.env.DESIGN_HOME,'network')
  mkdirSync(dir,{recursive:true,mode:0o700})
  writeFileSync(join(dir,'active'),version,{mode:0o600})
  const pin = join(dir,'preview-images',version+'.json')
  const job = await p.bind('container')
  assert.equal(existsSync(pin),false)
  assert.equal((await p.call('preview.build',job)).status,'ready')
  const {id,digest} = JSON.parse(readFileSync(pin,'utf8'))
  assert.match(id,/^sha256:[a-f0-9]{64}$/)
  assert.match(digest,/^[a-f0-9]{64}$/)
  assert.equal(statSync(pin).mode & 0o777,0o600)
  assert.ok(existsSync(join(dir,'preview-images','used')))
})

test('T5 · Docker builds the static app and the host captures the result', { skip, timeout: 30_000 }, async t => {
  const p = project(t)
  p.env.DESIGN_HOME = join(p.state, 'work, "one"')
  policy(p.checkout,'container')
  const job = await p.bind('native')
  const result = await p.call('preview.build', job)
  assert.equal(result.execution, 'container')
  assert.equal(result.status, 'ready')
  assert.equal(new URL(result.url).searchParams.get('designTheme'), 'light')
  const dir = join(p.env.DESIGN_HOME, 'jobs', result.attempt)
  const file = join(dir, 'site', 'index.html')
  assert.deepEqual(readFileSync(file), readFileSync(join(p.checkout, 'index.html')))
  assert.equal(statSync(file).uid, process.getuid!())
  assert.equal(existsSync(join(dir, 'src')), false)
  assert.equal(readFileSync(result.imagePath).subarray(1, 4).toString(), 'PNG')
})

test('T5 · the host never serves a link from container output', { skip }, async t => {
  const p = project(t)
  symlinkSync('index.html', join(p.checkout, 'alias.html'))
  const job = await p.bind('container')
  await assert.rejects(p.call('preview.build', job), /regular files/)
  const rev = (await p.call('task.get', { taskId: job.taskId })).revisions[0]
  assert.equal(existsSync(join(p.env.DESIGN_HOME, 'jobs', rev.attempt, 'site')), false)
  assert.equal(rev.url, undefined)
})

test('T5 · cancel removes the owned Docker build and its child process', { skip, timeout: 30_000 }, async t => {
  const p = project(t)
  Object.assign(p.env, { DESIGN_CONTAINER_SENTINEL: 'host only' })
  // A local npm dependency lets the actual adapter enter a long build
  // without registry downloads or a timing race against the static copy.
  mkdirSync(join(p.checkout, 'vite'))
  writeFileSync(join(p.checkout, 'package.json'), '{"private":true,"dependencies":{"vite":"file:./vite"}}')
  writeFileSync(join(p.checkout, 'vite/package.json'), '{"name":"vite","version":"0.0.0","bin":"index.js"}')
  writeFileSync(join(p.checkout, 'vite/index.js'), `#!/usr/bin/env node
    require('node:fs').writeFileSync('running', process.env.DESIGN_CONTAINER_SENTINEL ?? 'isolated')
    setTimeout(() => process.exit(1), 60000)
  `, { mode: 0o700 })
  const job = await p.bind('container')
  const canceled = assert.rejects(p.call('preview.build', job))
  const read = async () => (await p.call('task.get', { taskId: job.taskId })).revisions[0]
  let rev = await read()
  const marker = () => join(p.env.DESIGN_HOME, 'jobs', rev.attempt ?? '', 'src/running')
  for (let i = 0; i < 150 && !existsSync(marker()); i++) {
    await delay(50)
    rev = await read()
    if (rev.error) assert.fail(rev.error)
  }
  assert.equal(readFileSync(marker(), 'utf8'), 'isolated')
  const name = 'agentic-design-' + rev.attempt
  const docker = (...args: string[]) => execFileSync('docker', ['container', ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DOCKER_CONFIG: '/var/empty' },
  }).trim()
  const mounts: { Source: string, Destination: string }[] = JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', name))
  assert.deepEqual(mounts.map(m => m.Destination).sort(), ['/tmp/site', '/tmp/src'])
  const folder = join(p.env.DESIGN_HOME, 'jobs', rev.attempt)
  assert.deepEqual(mounts.map(m => m.Source).sort(), [join(folder, 'container-site'), join(folder, 'src')])
  await p.call('job.cancel', job)
  await canceled
  assert.equal((await read()).status, 'interrupted')
  assert.equal(docker('ls', '-aq', '--filter', 'name=^/' + name + '$'), '')
  assert.equal(existsSync(join(p.checkout, 'node_modules')), false)
})
