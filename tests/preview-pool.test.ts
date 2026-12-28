import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { create } from '../starters/create.ts'

const binary = resolve('target/debug/design')
const run = promisify(execFile)

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'design-pool-'))
  const checkout = join(root, 'repo')
  const home = join(root, 'home')
  const env: NodeJS.ProcessEnv = { ...process.env, DESIGN_HOME: home, DESIGN_BIN: binary }
  delete env.DESIGN_STORYBOOK_ADAPTER
  const stop = () => {
    try { execFileSync(binary, ['stop'], { env, stdio: 'pipe' }) } catch {}
  }
  t.after(() => {
    stop()
    rmSync(root, { recursive: true, force: true })
  })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout, stdio: 'pipe' })
  const initGit = () => {
    git('init', '--quiet')
    git('add', '.')
    git('-c', 'user.name=pool', '-c', 'user.email=pool@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'init')
  }
  const call = async (op: string, input: object = {}) => {
    const { stdout } = await run(binary, ['call', op, JSON.stringify(input)], {
      env,
      maxBuffer: 16 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  }
  const logs = (taskId: string) =>
    JSON.parse(execFileSync(binary, ['logs', '--task', taskId, '--limit', '400'], { env, encoding: 'utf8' })).events
  return { root, checkout, home, env, git, initGit, call, logs, stop }
}

test('Warm build pool skips repeat installs, isolates edits/deletions, restarts on config/deps changes, and survives service restart', async t => {
  const p = setup(t)
  await create(p.checkout, 'react-ui-sdk', { explorer: 'app' })
  p.initGit()

  const task = await p.call('task.bind', {
    checkout: p.checkout,
    trusted: true,
    baseline: false,
    story: 'auto',
    brief: 'Verify warm build pool caching and invalidation',
    options: { explorer: 'app' },
  })
  const taskId = task.id

  // 1. Cold baseline build installs dependencies once.
  const b0 = await p.call('preview.build', { taskId, revisionId: task.revisions[0].id })
  assert.equal(b0.status, 'ready')

  // Reserve 4 variations to test warm edit, file add/delete isolation, config change, and deps change.
  const reserved = await p.call('round.reserve', { taskId, eventId: task.events[0].id, count: 4 })
  const [s1, s2, s3, s4] = reserved.slots

  // Variation 1a: edit component text only (must skip npm install and reflect new text).
  const picker1 = join(s1.dir, 'src/Picker.jsx')
  writeFileSync(picker1, readFileSync(picker1, 'utf8').replace('Destination', 'WarmEditedLabel'))
  writeFileSync(join(s1.dir, 'src/transient-only.js'), 'export const marker = "LEAK_CHECK"\n')
  const b1 = await p.call('preview.build', { taskId, revisionId: s1.id })
  assert.equal(b1.status, 'pending')
  const site1 = await fetch(b1.url).then(r => r.text())
  assert.match(site1, /index/)

  // Check logs: Current had npm/install, 1a must have ZERO npm/install.
  const eventsAfter1a = p.logs(taskId)
  const installs = (revId: string) => eventsAfter1a.filter((e: any) =>
    e.revisionId === revId && e.event === 'shell.exit' && e.action === 'install')
  assert.ok(installs(task.revisions[0].id).length >= 1, 'cold build should record install')
  assert.equal(installs(s1.id).length, 0, 'warm repeat build must skip install')

  // Variation 1b: does NOT have transient-only.js and uses different text; verify no cross-revision leak
  // and verify the built JS bundle contains the exact variation string.
  const picker2 = join(s2.dir, 'src/Picker.jsx')
  writeFileSync(picker2, readFileSync(picker2, 'utf8').replace('Destination', 'CleanSecondLabel'))
  const b2 = await p.call('preview.build', { taskId, revisionId: s2.id })
  assert.equal(b2.status, 'pending')
  const attempt2Site = join(p.home, 'jobs', b2.attempt, 'site')
  const assets2 = readFileSync(
    join(attempt2Site, 'assets', readdirSync(join(attempt2Site, 'assets')).find(f => f.endsWith('.js'))!),
    'utf8',
  )
  assert.match(assets2, /CleanSecondLabel/)
  assert.doesNotMatch(assets2, /WarmEditedLabel/)
  assert.doesNotMatch(assets2, /LEAK_CHECK/)

  // Variation 1c: restart service completely (`design stop`) and build after editing vite.config.js.
  // Service restart must reuse cached node_modules on disk (zero install) while applying config edit.
  p.stop()
  const viteCfg = join(s3.dir, 'vite.config.js')
  writeFileSync(viteCfg, readFileSync(viteCfg, 'utf8') + '\n// config touched\n')
  const picker3 = join(s3.dir, 'src/Picker.jsx')
  writeFileSync(picker3, readFileSync(picker3, 'utf8').replace('Destination', 'AfterRestartLabel'))
  const b3 = await p.call('preview.build', { taskId, revisionId: s3.id })
  assert.equal(b3.status, 'pending')
  const eventsAfterRestart = p.logs(taskId)
  assert.equal(
    eventsAfterRestart.filter((e: any) => e.revisionId === s3.id && e.event === 'shell.exit' && e.action === 'install').length,
    0,
    'service restart must reuse cached on-disk node_modules without re-running install',
  )
  const attempt3Site = join(p.home, 'jobs', b3.attempt, 'site')
  const assets3 = readFileSync(
    join(attempt3Site, 'assets', readdirSync(join(attempt3Site, 'assets')).find(f => f.endsWith('.js'))!),
    'utf8',
  )
  assert.match(assets3, /AfterRestartLabel/)

  // Variation 1d: mutate package.json (invalidating deps fingerprint) — must re-run install cleanly!
  const pkgPath = join(s4.dir, 'package.json')
  const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkgJson.description = 'deps fingerprint invalidated'
  writeFileSync(pkgPath, JSON.stringify(pkgJson, null, 2) + '\n')
  const b4 = await p.call('preview.build', { taskId, revisionId: s4.id })
  assert.equal(b4.status, 'pending')
  const eventsAfterDeps = p.logs(taskId)
  assert.ok(
    eventsAfterDeps.filter((e: any) => e.revisionId === s4.id && e.event === 'shell.exit' && e.action === 'install').length >= 1,
    'editing package.json must invalidate .deps-ready and re-run install',
  )
})

test('Warm pool recovers cleanly after mid-build cancellation and parallelizes multi-tile source refresh', async t => {
  const p = setup(t)
  await create(p.checkout, 'static', { explorer: 'app' })
  p.initGit()

  const task = await p.call('task.bind', {
    checkout: p.checkout,
    trusted: true,
    baseline: true,
    story: 'auto',
    brief: 'Verify parallel refresh across multiple active variations',
    options: { explorer: 'app' },
  })
  const taskId = task.id

  // Wait for baseline Current to finish.
  for (let i = 0; i < 100; i++) {
    const cur = (await p.call('task.get', { taskId })).revisions[0]
    if (cur.status === 'ready') break
    if (cur.status === 'failed') assert.fail(cur.error)
    await delay(50)
  }

  // Build 3 active variations with distinct headings.
  const reserved = await p.call('round.reserve', { taskId, eventId: task.events[0].id, count: 3 })
  for (const [idx, slot] of reserved.slots.entries()) {
    const htmlPath = join(slot.dir, 'index.html')
    writeFileSync(htmlPath, readFileSync(htmlPath, 'utf8').replace('Save a reference', `Variation ${idx + 1}`))
    const built = await p.call('preview.build', { taskId, revisionId: slot.id })
    await p.call('review.record', {
      taskId,
      revisionId: slot.id,
      observationId: built.observationId,
      note: `Looks good ${idx + 1}`,
    })
  }

  // Edit checkout (non-conflicting line in styles.css) and run parallel task.refresh.
  const cssPath = join(p.checkout, 'styles.css')
  writeFileSync(cssPath, readFileSync(cssPath, 'utf8') + '\n/* refreshed baseline */\n')
  await p.call('task.refresh', { taskId })
  let updated: any
  for (let i = 0; i < 200; i++) {
    updated = await p.call('task.get', { taskId })
    if (updated.refresh?.status === 'ready') break
    if (updated.refresh?.status === 'failed') assert.fail(updated.refresh.error)
    await delay(50)
  }
  assert.equal(updated.refresh?.status, 'ready')
  const active = updated.revisions.filter((r: any) => !r.superseded)
  assert.equal(active.length, 4, 'baseline + 3 active variations must all rebuild cleanly')
  for (const rev of active) {
    assert.ok(['ready', 'pending'].includes(rev.status), `unexpected status ${rev.status} for ${rev.label}: ${rev.error}`)
    const siteHtml = readFileSync(join(p.home, 'jobs', rev.attempt, 'site', 'index.html'), 'utf8')
    const siteCss = readFileSync(join(p.home, 'jobs', rev.attempt, 'site', 'styles.css'), 'utf8')
    assert.match(siteCss, /refreshed baseline/)
    if (rev.label === 'Current') assert.match(siteHtml, /Save a reference/)
    else assert.match(siteHtml, /Variation [123]/)
  }

  // Now verify job.cancel interrupts an active warm-pool build and leaves the pool healthy.
  const binDir = join(p.root, 'fake-bin')
  mkdirSync(binDir, { recursive: true })
  const slowNpm = join(binDir, 'npm')
  writeFileSync(slowNpm, '#!/bin/sh\nsleep 30\n')
  chmodSync(slowNpm, 0o755)

  const cancelRoot = join(p.root, 'cancel-repo')
  mkdirSync(cancelRoot, { recursive: true })
  writeFileSync(join(cancelRoot, 'package.json'), JSON.stringify({ name: 'cancel-demo', private: true }))
  writeFileSync(join(cancelRoot, 'index.html'), '<main>Cancel test</main>')
  execFileSync('git', ['init', '--quiet'], { cwd: cancelRoot })
  execFileSync('git', ['add', '.'], { cwd: cancelRoot })
  execFileSync('git', ['-c', 'user.name=pool', '-c', 'user.email=pool@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'init'], { cwd: cancelRoot })

  // Start a fresh service with fake slow npm on PATH to test interrupting an in-flight warm build.
  p.stop()
  const slowEnv = { ...p.env, PATH: `${binDir}:${p.env.PATH}` }
  const callSlow = async (op: string, input: object = {}) => {
    const { stdout } = await run(binary, ['call', op, JSON.stringify(input)], { env: slowEnv })
    return JSON.parse(stdout)
  }
  const cTask = await callSlow('task.bind', {
    checkout: cancelRoot,
    trusted: true,
    baseline: false,
    story: 'auto',
    options: { explorer: 'app' },
  })
  // The build can end before the cancel command returns, so expect its failure from the start.
  const stopped = assert.rejects(
    callSlow('preview.build', { taskId: cTask.id, revisionId: cTask.revisions[0].id }), /interrupted/)
  let building = false
  for (let i = 0; i < 60; i++) {
    const cur = (await callSlow('task.get', { taskId: cTask.id })).revisions[0]
    if (cur.status === 'building') { building = true; break }
    await delay(50)
  }
  assert.equal(building, true, 'expected build to enter building state')
  await callSlow('job.cancel', { taskId: cTask.id, revisionId: cTask.revisions[0].id })
  await stopped
  const afterCancel = (await callSlow('task.get', { taskId: cTask.id })).revisions[0]
  assert.equal(afterCancel.status, 'interrupted')
  // Pool stays usable: remove package.json in a clean task or verify static task still builds on the same service.
  const recovered = await callSlow('task.bind', {
    checkout: p.checkout,
    trusted: true,
    baseline: false,
    story: 'auto',
    options: { explorer: 'app' },
  })
  const builtAfterCancel = await callSlow('preview.build', { taskId: recovered.id, revisionId: recovered.revisions[0].id })
  assert.equal(builtAfterCancel.status, 'ready')
})

test('A failed dependency change never leaks its packages into the next alternative', async t => {
  const p = setup(t)
  // A small npm installs whichever Vite version the manifest names. That Vite
  // stamps its own version into the page and fails on request.
  const bin = join(p.root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env node
    const fs = require('fs')
    const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).dependencies.vite
    fs.rmSync('node_modules', { recursive: true, force: true })
    fs.mkdirSync('node_modules/.bin', { recursive: true })
    fs.writeFileSync('node_modules/.bin/vite', \`#!/usr/bin/env node
      const fs = require('fs')
      const page = fs.readFileSync('index.html', 'utf8')
      if (page.includes('BROKEN')) process.exit(1)
      const out = process.argv[process.argv.indexOf('--outDir') + 1]
      fs.mkdirSync(out, { recursive: true })
      fs.writeFileSync(out + '/index.html', page + 'built with \${version}')
    \`, { mode: 0o755 })
  `)
  chmodSync(join(bin, 'npm'), 0o755)
  p.env.PATH = bin + ':' + p.env.PATH
  mkdirSync(p.checkout)
  const manifest = (vite: string) => JSON.stringify({ name: 'demo', private: true, dependencies: { vite } })
  writeFileSync(join(p.checkout, 'package.json'), manifest('1.0.0'))
  writeFileSync(join(p.checkout, 'index.html'), '<main>Heading</main>')
  p.initGit()

  const task = await p.call('task.bind', {
    checkout: p.checkout, trusted: true, baseline: false, story: 'auto', brief: 'Try headings', options: { explorer: 'app' },
  })
  const page = (attempt: string) => readFileSync(join(p.home, 'jobs', attempt, 'site/index.html'), 'utf8')
  const current = await p.call('preview.build', { taskId: task.id, revisionId: task.revisions[0].id })
  assert.match(page(current.attempt), /built with 1\.0\.0/)
  const { slots: [first, second] } = await p.call('round.reserve', { taskId: task.id, eventId: task.events[0].id, count: 2 })

  writeFileSync(join(first.dir, 'package.json'), manifest('2.0.0'))
  writeFileSync(join(first.dir, 'index.html'), '<main>BROKEN</main>')
  await assert.rejects(p.call('preview.build', { taskId: task.id, revisionId: first.id }))

  writeFileSync(join(second.dir, 'index.html'), '<main>Second</main>')
  const built = await p.call('preview.build', { taskId: task.id, revisionId: second.id })
  assert.match(page(built.attempt), /Second.*built with 1\.0\.0/)
})
