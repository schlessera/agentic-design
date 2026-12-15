import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { loadProfile } from '../scripts/network-auth.ts'
import { rpc } from '../scripts/network-transport.ts'
import { Fleet, version } from '../scripts/network-update.ts'
import { pilot } from './fixture.ts'

const future = version.split('.').map((v,i)=>i===2?Number(v)+1:v).join('.')

// Use the same CLI code under a future runtime version to exercise re-exec.
// Archive validation is covered separately against real npm and native files.
function staged(home:string) {
  const dir = join(home,'network/releases',future)
  const root = join(dir,'runtime')
  mkdirSync(join(root,'scripts'),{mode:0o700,recursive:true})
  const name = '@schlessera/agentic-design'
  const native = name + '-' + process.platform + '-' + process.arch
  writeFileSync(join(root,'package.json'),JSON.stringify({
    name,type:'module',version:future,optionalDependencies:{[native]:future},
  }))
  cpSync('scripts',join(root,'scripts'),{recursive:true})
  writeFileSync(join(root,'scripts/network.js'),"import './network.ts'")
  symlinkSync(resolve('web'),join(root,'web'))
  symlinkSync(resolve('node_modules'),join(root,'node_modules'))
  writeFileSync(join(dir,'design'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "design ${future}"; exit; fi
export DESIGN_SKIP_UPGRADE=1
exec "${resolve('target/debug/design')}" "$@"
`,{mode:0o700})
}

test('a worker requests the stable release, idle nodes restart and report the same version', {timeout:80_000}, async t => {
  const p = pilot()
  const registry = join(p.state,'registry.mjs')
  writeFileSync(registry,`
    const original = globalThis.fetch
    const base = 'https://registry.npmjs.org/@schlessera/agentic-design'
    globalThis.fetch = async (url,...args) => {
      if (url === base + '/latest') return Response.json({
        name:'@schlessera/agentic-design',version:'${future}',
        dist:{tarball:base+'/-/agentic-design-${future}.tgz',integrity:'sha512-'+'a'.repeat(86)+'=='}
      })
      if (!String(url).startsWith('http://127.0.0.1:')) throw new Error('Unexpected request')
      return original(url,...args)
    }
  `)
  const server = {...p.env,NODE_OPTIONS:'--import=' + pathToFileURL(registry).href}
  const worker = {...server,DESIGN_HOME:join(p.state,'worker')}
  const binary = p.env.DESIGN_BIN
  const cli = (env:typeof server,args:string[],input?:string) =>
    execFileSync(binary,args,{env,encoding:'utf8',input,timeout:15_000,stdio:'pipe'}).trim()
  const children:Array<ReturnType<typeof spawn>> = []
  let log = ''
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const stopped = once(child,'close')
      child.kill()
      await stopped
    }))
    p.cleanup()
  })
  async function start(env:typeof server,...args:string[]) {
    const child = spawn(binary,args,{env,stdio:['ignore','pipe','pipe']})
    children.push(child)
    child.stderr.on('data',v=>log+=v)
    const out = createInterface({input:child.stdout})
    const [line] = await Promise.race([once(out,'line',{signal:AbortSignal.timeout(10_000)}),
      once(child,'exit').then(()=>assert.fail(log))])
    return line
  }
  // This port must survive the server restarting through its original launcher.
  const port = createServer().listen(0,'127.0.0.1')
  await once(port,'listening')
  const address = port.address()
  assert.ok(address && typeof address === 'object')
  await new Promise<void>(resolve => port.close(()=>resolve()))
  const url = new URL(await start(server,'server','--auto-update','--port',String(address.port)))
  const invite = cli(server,['server','invite','worker','laptop'])
  const paired = JSON.parse(cli(worker,['worker','pair','hub',url.origin],invite))
  assert.ok(!paired.token)
  const profile = loadProfile(worker.DESIGN_HOME,'hub')
  const fleet = new Fleet(server.DESIGN_HOME)
  assert.equal(fleet.target(),version)
  assert.equal(JSON.parse(cli(server,['server','upgrade'])).available,future)
  assert.equal(fleet.target(),version)
  await assert.rejects(rpc(profile,'/network/studio',{op:'task.list',input:{}}),/Access denied/)
  await assert.rejects(rpc(profile,'/network/call',{op:'task.list',input:{}}),/Access denied/)
  assert.equal((await rpc(profile,'/network/upgrade',{target:'99.99.99'})).target,version)
  const client = fleet.devices.pair(fleet.devices.invite('client','pc'),'client')
  await assert.rejects(rpc({...client,origin:url.origin},'/network/upgrade',{confirm:true}),/Access denied/)
  staged(server.DESIGN_HOME)
  staged(worker.DESIGN_HOME)
  await start(worker,'worker','hub')
  writeFileSync(join(p.checkout,'picker.txt'),'wait')
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'picker'})
  const taskId = task.id
  const old = await p.call('service.status')
  const requested = JSON.parse(cli(worker,['worker','hub','upgrade','--yes']))
  assert.equal(requested.queued,future)
  assert.equal(fleet.target(),future)
  const wait = async (check:()=>boolean) => {
    for(let i=0;i<160;i++) {
      if (check()) return
      if (children.some(child=>child.exitCode!==null)) assert.fail(log)
      await sleep(200)
    }
    assert.fail(JSON.stringify(fleet.versions()) + ' ' + log)
  }
  await wait(()=>fleet.versions().server.phase === 'waiting for idle')
  assert.equal((await p.call('service.status')).pid,old.pid)
  assert.equal(existsSync(join(server.DESIGN_HOME,'network/active')),false)
  await p.call('job.cancel',{taskId,revisionId:task.revisions[0].id})
  await wait(()=>fleet.versions().server.version===future && fleet.versions().workers[0].version===future)
  assert.equal(cli(server,['--version']),'design ' + future)
  assert.equal(cli(worker,['--version']),'design ' + future)
  assert.equal(cli({...server,DESIGN_SKIP_UPGRADE:'1'} as typeof server,['--version']),'design ' + version)
  assert.equal(JSON.parse(cli(worker,['worker','hub','versions'])).server.version,future)
  assert.notEqual((await p.call('service.status')).pid,old.pid)
  assert.equal((await p.call('task.get',{taskId})).id,taskId)
  assert.equal(existsSync(join(worker.DESIGN_HOME,'service.json')),false)
  assert.equal(JSON.parse(cli(server,['server','upgrade','--yes'])).target,future)
  cli(server,['server','revoke',paired.device.id])
  assert.deepEqual(fleet.versions().workers,[])
  await assert.rejects(rpc(profile,'/network/upgrade',{confirm:true}),/Pair again/)
})
