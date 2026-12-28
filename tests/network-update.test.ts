import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadProfile } from '../scripts/network-auth.ts'
import { rpc } from '../scripts/network-transport.ts'
import { version } from '../scripts/network-update.ts'
import { future, staged, updatePilot } from './network-update-fixture.ts'

test('a worker requests the stable release, idle nodes restart and report the same version', {timeout:80_000}, async t => {
  const {p,server,node,cli,start,wait,fleet} = updatePilot(t)
  const worker = node('worker')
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
  const releases = join(server.DESIGN_HOME,'network/releases')
  for (const old of ['0.0.1','0.0.2']) mkdirSync(join(releases,old),{mode:0o700})
  await start(worker,'worker','hub')
  writeFileSync(join(p.checkout,'picker.txt'),'wait')
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'picker'})
  const taskId = task.id
  const old = await p.call('service.status')
  const requested = JSON.parse(cli(worker,['worker','hub','upgrade','--yes']))
  assert.equal(requested.queued,future)
  assert.equal(fleet.target(),future)
  await wait(()=>fleet.versions().server.phase === 'waiting for idle')
  assert.equal((await p.call('service.status')).pid,old.pid)
  assert.equal(existsSync(join(server.DESIGN_HOME,'network/active')),false)
  assert.equal(readdirSync(releases).length,3)
  await p.call('job.cancel',{taskId,revisionId:task.revisions[0].id})
  await wait(()=>fleet.versions().server.version===future && fleet.versions().workers[0].version===future)
  // The updated server keeps one older release and removes the rest.
  await wait(()=>readdirSync(releases).sort().join() === ['0.0.2',future].join())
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
