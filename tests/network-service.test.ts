import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'

const linux = {skip:process.platform !== 'linux'}
const module = new URL('../scripts/network-service.ts',import.meta.url)
function fixture(t:TestContext) {
  const temp = mkdtempSync(join(tmpdir(),'design systemd '))
  t.after(() => rmSync(temp,{recursive:true,force:true}))
  const config = join(temp,'custom config')
  const dir = join(config,'systemd/user')
  const log = join(temp,'calls')
  const name = 'agentic-design-server.service'
  const server = join(dir,name)
  const worker = join(dir,'agentic-design-worker.service')
  // Only this fixture directory is on the child's PATH.
  writeFileSync(join(temp,'systemctl'), `#!/bin/sh
echo "$*" >> "$CALLS"
if [ "$2" = "$FAIL" ]; then exit 1; fi
if [ "$2" = "show" ]; then echo "ActiveState=active"; fi
`, {mode:0o700})
  const env = {
    HOME:temp, XDG_CONFIG_HOME:config, PATH:temp, CALLS:log, FAIL:'',
    DESIGN_BIN:join(temp,'app','design'), DESIGN_HOME:join(temp,'profile'),
    DESIGN_ROOT:join(temp,'app','runtime'), DESIGN_LAUNCHER:'', DESIGN_LAUNCHER_ROOT:'',
    DESIGN_ACCESS_TOKEN:'should-not-appear',
  }
  const run = (...args:string[]) => execFileSync(process.execPath, ['--input-type=module','-e',`
    import {service} from ${JSON.stringify(module.href)}
    try { await service(process.argv[1], process.argv.slice(2)) }
    catch (error) { console.error(error.message); process.exitCode = 1 }
  `, ...args], {env, cwd:temp, encoding:'utf8',stdio:'pipe'})
  const calls = () => existsSync(log) ? readFileSync(log,'utf8').trim().split('\n') : []
  return {dir, name, server, worker, env, run, calls}
}

test('server service previews, enables, updates and removes only the managed unit', linux, t => {
  const {dir,name,server,env,run,calls} = fixture(t)
  const args = ['server','install','--port','4567','--origin','https://studio.example.com',
    '--previews','https://*.tiles.example.com','--auto-update']
  const preview = run(...args)
  assert.ok(preview.includes('+++ ' + server))
  assert.ok(preview.includes('systemctl --user enable --now ' + name))
  assert.equal(existsSync(dir), false)
  assert.deepEqual(calls(), [])
  run(...args,'--yes')
  const text = readFileSync(server,'utf8')
  assert.ok(text.includes('ExecStart=:"' + env.DESIGN_BIN + '" "server" "--port" "4567"'))
  assert.match(text, /"--origin" "https:\/\/studio.example.com" "--previews" "https:\/\/\*.tiles.example.com" "--auto-update"/)
  assert.ok(text.includes('Environment="DESIGN_HOME=' + env.DESIGN_HOME + '"'))
  assert.ok(text.includes('Environment="DESIGN_ROOT=' + env.DESIGN_ROOT + '"'))
  assert.ok(text.includes('Environment="PATH=' + dirname(process.execPath) + ':'))
  assert.match(text,/Restart=always/)
  assert.match(text,/WantedBy=default.target/)
  assert.doesNotMatch(text,/should-not-appear/)
  assert.equal(lstatSync(server).mode & 0o777, 0o600)
  assert.deepEqual(calls().slice(-2), ['--user daemon-reload','--user enable --now ' + name])
  assert.match(run('server','status'), /ActiveState=active/)
  run('server','install','--port','4321','--yes')
  const updated = readFileSync(server,'utf8')
  assert.match(updated,/"4321"/)
  assert.doesNotMatch(updated,/--auto-update/)
  assert.equal(calls().at(-1),'--user restart ' + name)
  const prior = calls()
  assert.match(run('server','uninstall'),/disable --now/)
  assert.equal(readFileSync(server,'utf8'),updated)
  assert.deepEqual(calls(),prior)
  run('server','uninstall','--yes')
  assert.deepEqual(calls().slice(-2), ['--user disable --now ' + name,'--user daemon-reload'])
  assert.equal(existsSync(server),false)
  assert.match(run('server','status'),/not installed/)
})

test('the installed gateway and worker preserve the selected diagnostics budget',linux,t=>{
  const {env,run} = fixture(t)
  Object.assign(env,{DESIGN_LOG_BYTES:'0'})
  assert.match(run('server','install'), /Environment="DESIGN_LOG_BYTES=0"/)
  Object.assign(env,{DESIGN_LOG_BYTES:'1048576'})
  assert.match(run('worker','install','office'), /Environment="DESIGN_LOG_BYTES=1048576"/)
  Object.assign(env,{DESIGN_LOG_BYTES:'100\nBAD=1'})
  assert.throws(()=>run('server','install'),/byte count/)
})

test('server and worker units retain explicit local Docker sockets for preview updates', linux, t => {
  const {env,run} = fixture(t)
  Object.assign(env,{DOCKER_HOST:'unix:///run/user/1000/docker.sock'})
  assert.match(run('server','install'), /Environment="DOCKER_HOST=unix:\/\/\/run\/user\/1000\/docker.sock"/)
  assert.match(run('worker','install','projects'), /Environment="DOCKER_HOST=unix:\/\/\/run\/user\/1000\/docker.sock"/)
  Object.assign(env,{DOCKER_HOST:'ssh://example.org'})
  assert.doesNotMatch(run('worker','install','projects'), /DOCKER_HOST/)
  for (const host of ['tcp://example.org','ssh://example.org','unix://host/socket','unix:///a\nb']) {
    Object.assign(env,{DOCKER_HOST:host})
    assert.throws(()=>run('server','install'),/local Unix socket/)
  }
})

test('worker user service follows one named profile with the stable launcher and literal paths', linux, t => {
  const {worker,env,run} = fixture(t)
  env.DESIGN_LAUNCHER = join(env.HOME, 'release %h $name', 'design')
  env.DESIGN_LAUNCHER_ROOT = join(env.HOME, 'runtime "stable"')
  run('worker','install','office-1','--auto-update','--yes')
  const text = readFileSync(worker,'utf8')
  assert.match(text,/release %%h \$name\/design" "worker" "office-1" "--auto-update"/)
  assert.ok(text.includes('runtime \\"stable\\"'))
  assert.ok(!text.includes(env.DESIGN_BIN))
  assert.ok(!text.includes(env.DESIGN_ROOT))
  assert.doesNotMatch(text,/should-not-appear/)
  run('server','install','--yes')
  run('server','uninstall','--yes')
  assert.equal(readFileSync(worker,'utf8'),text)
  run('worker','uninstall','--yes')
  assert.equal(existsSync(worker),false)
})

test('invalid service options and failed manager checks cannot install a service', linux, t => {
  const {dir,server,env,run,calls} = fixture(t)
  for (const command of [
    ['worker','install'],['worker','install','../foo'],['worker','install','status'],
    ['worker','install','office','--command'],['server','install','--port','65536'],
    ['server','install','--origin','http://remote.invalid'],['server','uninstall','--auto-update'],
  ]) assert.throws(() => run(...command,'--yes'))
  env.DESIGN_LAUNCHER = '/usr/bin/design\nExecStart=/other'
  assert.throws(() => run('server','install','--yes'), /absolute path/)
  assert.deepEqual(calls(),[])
  env.DESIGN_LAUNCHER = ''
  env.FAIL = 'show'
  assert.throws(() => run('server','install','--yes'), /systemd user manager/)
  assert.equal(existsSync(dir),false)
  env.FAIL = 'disable'
  run('server','install','--yes')
  assert.throws(() => run('server','uninstall','--yes'), /systemd user manager/)
  assert.ok(existsSync(server))
})

test('unmanaged, edited and symlinked service files are preserved', linux, t => {
  const {dir,server,worker,run,calls} = fixture(t)
  mkdirSync(dir, {recursive:true})
  const unrelated = '[Unit]\nDescription=other service\n'
  writeFileSync(server,unrelated)
  symlinkSync(server,worker)
  for (const role of ['server','worker']) {
    assert.throws(() => run(role,'install','--yes'),/unmanaged/)
    assert.throws(() => run(role,'uninstall','--yes'),/unmanaged/)
  }
  assert.equal(readFileSync(server,'utf8'),unrelated)
  assert.ok(lstatSync(worker).isSymbolicLink())
  assert.deepEqual(calls(),[])
  rmSync(server)
  run('server','install','--yes')
  const changed = readFileSync(server,'utf8').replace('Restart=always','Restart=no')
  writeFileSync(server,changed)
  assert.throws(() => run('server','install','--yes'), /edited/)
  assert.throws(() => run('server','uninstall','--yes'), /edited/)
  assert.equal(readFileSync(server,'utf8'),changed)
})
