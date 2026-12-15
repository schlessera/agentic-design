import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { pilot } from './fixture.ts'

const binary = resolve('target/debug/design')
const run = promisify(execFile)
const version = JSON.parse(readFileSync('package.json', 'utf8')).version

test('release commands work before profile creation and use the selected runtime', async t => {
  const root = mkdtempSync(join(tmpdir(), 'design runtime-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const home = join(root, 'profile')
  const env = {...process.env, DESIGN_ROOT:root, DESIGN_HOME:home}
  const cli = async (...args:string[]) => (await run(binary, args, {env})).stdout.trim()
  assert.equal(await cli('--version'), `design ${version}`)
  assert.equal(await cli('-V'), `design ${version}`)
  assert.equal(await cli('runtime'), root)
  await assert.rejects(cli('setup'), /Missing Playwright/)
  const playwright = join(root, 'node_modules/playwright')
  mkdirSync(playwright, {recursive:true})
  writeFileSync(join(playwright, 'cli.js'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  await assert.rejects(cli('setup', 'firefox'), /Usage: design setup/)
  assert.deepEqual(JSON.parse(await cli('setup')), ['install','chromium'])
  assert.equal(existsSync(home), false)

  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/mcp.js'), 'console.log("compiled")')
  assert.equal(await cli('mcp'), 'compiled')
  writeFileSync(join(root, 'scripts/mcp.ts'), 'console.log("source")')
  assert.equal(await cli('mcp'), 'source')
})

test('matching CLI and service releases reuse the running service', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const status = await p.call('service.status')
  assert.equal(status.releaseVersion, version)
  assert.equal(status.version, 1)
  assert.ok(status.pid > 1)
  assert.deepEqual(await p.call('service.status'), status)
})

test('stop waits for the service lock before an immediate restart', async t => {
  const home = mkdtempSync(join(tmpdir(), 'design-restart-'))
  const env = {...process.env, DESIGN_HOME:home}
  // Hold the same flock as serve throughout a deliberately slow final cleanup.
  const helper = spawn('python3', ['-I', '-c', `
import fcntl, os, signal, time
def shutdown(*args):
    os.unlink('service.json')
    time.sleep(0.35)
    open('cleaned', 'w').close()
    raise SystemExit
with open('service.lock', 'w') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    signal.signal(signal.SIGTERM, shutdown)
    print('ready', flush=True)
    signal.pause()
`], {cwd:home})
  const exited = once(helper, 'exit')
  const server = createServer((_, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({pid:helper.pid, version:1, releaseVersion:version}))
  })
  t.after(async () => {
    server.close()
    if (helper.exitCode === null) helper.kill('SIGKILL')
    await exited
    if (existsSync(join(home,'service.json'))) await run(binary, ['stop'], {env})
    rmSync(home, {recursive:true, force:true})
  })
  await Promise.race([once(helper.stdout, 'data'), exited.then(() => assert.fail('Lock fixture exited early'))])
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  writeFileSync(join(home, 'service.json'), JSON.stringify({port:address.port, token:'fixture'}), {mode:0o600})
  await run(binary, ['stop'], {env})
  assert.ok(existsSync(join(home, 'cleaned')), 'stop returned during service cleanup')
  const {stdout} = await run(binary, ['call', 'service.status', '{}'], {env})
  assert.equal(JSON.parse(stdout).releaseVersion, version)
})

test('a different or unversioned service stays untouched until explicit stop', async t => {
  const home = mkdtempSync(join(tmpdir(), 'design-version-'))
  const env = {...process.env, DESIGN_HOME:home}
  const file = join(home, 'service.json')
  const helper = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {stdio:['pipe','ignore','ignore']})
  const exited = once(helper, 'exit').then(() => rmSync(file, {force:true}))
  const requests:string[] = []
  let status:object
  const server = createServer((req, res) => {
    requests.push(req.url!)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({pid:helper.pid, ...status}))
  })
  t.after(async () => {
    server.close()
    if (helper.exitCode === null && helper.signalCode === null) helper.kill()
    await exited
    rmSync(home, {recursive:true, force:true})
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  writeFileSync(file, JSON.stringify({port:address.port, token:'fixture'}), {mode:0o600})
  for (status of [{version:1, releaseVersion:'0.0.0'}, {version:2, releaseVersion:version}, {version:1}]) {
    await assert.rejects(run(binary, ['call', 'task.list', '{}'], {env}), /design stop/)
    assert.equal(helper.signalCode, null)
    assert.ok(existsSync(file))
  }
  assert.deepEqual(requests, Array(3).fill('/api/service.status'))
  assert.equal(existsSync(join(home, 'startup.lock')), false)
  await run(binary, ['stop'], {env})
  await exited
  assert.equal(helper.signalCode, 'SIGTERM')
})
