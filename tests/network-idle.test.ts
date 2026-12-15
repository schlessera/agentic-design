import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { rpc } from '../scripts/network-transport.ts'
import { pilot } from './fixture.ts'

function fixture(t:TestContext) {
  const p = pilot()
  t.after(() => p.cleanup())
  const bind = (fields:object = {}) => p.call('task.bind', {
    checkout:p.checkout, trusted:true, baseline:false, ...fields,
  })
  const drain = () => p.call('service.drain')
  return {...p,bind,drain}
}

async function pair(url:string) {
  const {origin,hash} = new URL(url)
  const code = new URLSearchParams(hash.slice(1)).get('pair')
  // Only studio.url may grant the network exemption, never a pairing client.
  const {token} = await rpc({origin},'/api/workspace.pair',{code,network:true})
  return (op:string,input:object={}) => rpc({origin,token},'/api/' + op,input)
}

async function until(check:()=>Promise<boolean>) {
  for (let i=0;i<200;i++) {
    if (await check()) return
    await sleep(30)
  }
  assert.fail('Timed out waiting for service activity')
}

test('direct task and Studio sessions delay a restart, the gateway session can reconnect', async t => {
  const p = fixture(t)
  const local = {ready:false,reason:'Local workspace is open'}
  await pair((await p.bind()).url)
  assert.deepEqual(await p.drain(),local)
  p.stop()
  const studio = await pair((await p.call('studio.url')).url)
  await studio('task.list')
  assert.deepEqual(await p.drain(),local)
  p.stop()
  const gateway = await pair((await p.call('studio.url',{network:true})).url)
  assert.equal((await gateway('workspace.info')).manager,true)
  await gateway('task.list')
  assert.deepEqual(await p.drain(),{ready:true})
  await assert.rejects(gateway('task.list'),/Updating the service/)
  assert.ok((await p.call('service.status')).pid)
})

test('drain protects dispatch and the live agent claim, then lets the idle listener reconnect', async t => {
  const p = fixture(t)
  const credentials = {host:'t3',sessionId:'session',marker:'marker'}
  const {id:taskId} = await p.bind({...credentials,brief:'What would you recommend?'})
  const listener = {taskId,...credentials}
  const {connectionId,claimId} = await p.call('host.connect',listener)
  const binding = {taskId,connectionId}
  const {event} = await p.call('host.next',binding)
  const busy = {ready:false,reason:'Agent work in progress'}
  assert.deepEqual(await p.drain(),busy)
  await p.call('host.received',{...binding,eventId:event.id})
  assert.deepEqual(await p.drain(),busy)
  await p.call('feedback.reply',{taskId,eventId:event.id,claimId,text:'Keep the current option.'})
  assert.equal((await p.call('host.next',binding)).event,null)
  assert.deepEqual(await p.drain(),{ready:true})
  await assert.rejects(p.call('feedback.submit',{taskId,text:'Late write',requestId:'late'}),/Updating/)
  p.stop()
  const resumed = await p.call('host.connect',{...listener,ifDisconnected:true,resumeClaimId:claimId})
  assert.equal(resumed.claimId,claimId)
  assert.equal((await p.call('host.next',{taskId,connectionId:resumed.connectionId})).event,null)
  assert.equal((await p.call('task.list'))[0].events.length,1)
})

test('recent CLI work delays activation and the durable draft survives a restart', async t => {
  const p = fixture(t)
  const task = await p.bind({brief:'One option'})
  const input = {taskId:task.id,eventId:task.events[0].id}
  const draft = await p.call('round.reserve',input)
  writeFileSync(join(draft.dir,'picker.txt'),'edited')
  assert.deepEqual(await p.drain(),{ready:false,reason:'Agent work in progress'})
  p.stop()
  await p.call('service.status')
  assert.deepEqual(await p.drain(),{ready:true})
  p.stop()
  const resumed = await p.call('round.reserve',input)
  assert.equal(resumed.id,draft.id)
  assert.equal(readFileSync(join(resumed.dir,'picker.txt'),'utf8'),'edited')
})

test('switching blocks listener auto-start until activation or marker expiry', async t => {
  const p = fixture(t)
  const home = p.env.DESIGN_HOME
  const marker = join(home,'network','switching')
  mkdirSync(join(home,'network'),{recursive:true,mode:0o700})
  writeFileSync(marker,'switching')
  assert.deepEqual(await p.drain(),{ready:true})
  await assert.rejects(p.call('service.status'),/Updating the service/)
  assert.equal(existsSync(join(home,'service.json')),false)
  const expired = new Date(Date.now() - 61_000)
  utimesSync(marker,expired,expired)
  assert.ok((await p.call('service.status')).pid)
  writeFileSync(marker,'switching')
  assert.deepEqual(await p.drain(),{ready:true})
  p.stop()
  await assert.rejects(p.call('task.list'),/Updating the service/)
  assert.equal(existsSync(join(home,'service.json')),false)
})

test('a scheduled preview holds the drain until cancellation finishes', async t => {
  const p = fixture(t)
  writeFileSync(join(p.checkout,'picker.txt'),'wait')
  const task = await p.bind({baseline:true})
  assert.deepEqual(await p.drain(),{ready:false,reason:'Preview build in progress'})
  await until(async () => (await p.call('task.list'))[0].revisions[0].status === 'building')
  await p.call('job.cancel',{taskId:task.id,revisionId:task.revisions[0].id})
  await until(async () => (await p.drain()).ready)
})

test('a synchronous agent build holds the request gate for the full operation', async t => {
  const p = fixture(t)
  const task = await p.bind({brief:'One option'})
  const draft = await p.call('round.reserve',{taskId:task.id,eventId:task.events[0].id})
  writeFileSync(join(draft.dir,'picker.txt'),'wait')
  const input = {taskId:task.id,revisionId:draft.id}
  const build = assert.rejects(p.call('preview.build',input))
  await until(async () => (await p.call('task.list'))[0].revisions[1].status === 'building')
  assert.deepEqual(await p.drain(),{ready:false,reason:'Service request in progress'})
  await p.call('job.cancel',input)
  await build
})

test('automatic source inspection holds the drain before the first refresh write', async t => {
  const p = fixture(t)
  const git = execFileSync('sh',['-c','command -v git'],{encoding:'utf8'}).trim()
  const done = join(p.state,'release')
  writeFileSync(join(p.state,'git'),`#!/bin/sh
if [ "$2" = status ] && [ -f "$DESIGN_HOME/watch" ]; then
  touch "$DESIGN_HOME/checking"
  while [ ! -f "$DESIGN_HOME/../release" ] && [ -d "$DESIGN_HOME" ]; do sleep 0.05; done
fi
exec "${git}" "$@"
`,{mode:0o700})
  Object.assign(p.env,{PATH:p.state + ':' + process.env.PATH})
  const {id:taskId} = await p.bind()
  writeFileSync(join(p.env.DESIGN_HOME,'watch'),'')
  writeFileSync(join(p.checkout,'picker.txt'),'change')
  try {
    await p.call('task.get',{taskId})
    await until(async () => existsSync(join(p.env.DESIGN_HOME,'checking')))
    assert.equal((await p.call('task.list'))[0].refresh,null)
    assert.deepEqual(await p.drain(),{ready:false,reason:'Source refresh in progress'})
  } finally { writeFileSync(done,'') }
  await until(async () => (await p.drain()).ready)
  p.stop()
  assert.equal((await p.call('task.list'))[0].refresh.status,'ready')
})

test('even a quiet workspace-owned Pi stays connected until explicitly stopped', async t => {
  const p = fixture(t)
  symlinkSync(process.execPath,join(p.state,'node'))
  symlinkSync(execFileSync('sh',['-c','command -v git'],{encoding:'utf8'}).trim(),join(p.state,'git'))
  writeFileSync(join(p.state,'pi'),`#!/bin/sh
exec node "${resolve('adapters/hosts/fixtures/pi-workspace.ts')}" "$@"
`,{mode:0o700})
  Object.assign(p.env,{PATH:p.state})
  const {id:taskId} = await p.bind()
  const gateway = await pair((await p.call('studio.url',{network:true})).url)
  await gateway('host.launchPi',{taskId,confirm:true})
  await until(async () => (await p.drain()).reason === 'Workspace Pi is running')
  await gateway('host.stopPi',{taskId,confirm:true})
  assert.deepEqual(await p.drain(),{ready:true})
})
