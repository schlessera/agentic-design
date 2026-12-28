import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Devices, Shares } from '../scripts/network-auth.ts'
import { BuildServer } from '../scripts/network-build-server.ts'
import { Relay } from '../scripts/network-relay.ts'

function fixture(t:TestContext) {
  const home = mkdtempSync(join(tmpdir(),'worker-relay-'))
  const devices = new Devices(home)
  const pair = (name:string,share = true) => devices.pair(devices.invite('worker',name,false,share),'worker').device
  const viewer = devices.pair(devices.invite('client','Viewer'),'client').device
  const worker = pair('laptop')
  const grants = new Shares(home,worker)
  const local = 'a'.repeat(32)
  const share = grants.add(local,false)
  const session = 'b'.repeat(32)
  const task = {id:local,events:[],revisions:[],name:'Picker',host:'cli',story:'app',checkout:'/work'}
  const relay = new Relay(home,devices)
  t.after(()=>{ relay.close(); rmSync(home,{force:true,recursive:true}) })
  const signal = new AbortController().signal
  const poll = (running:string[]=[])=>relay.worker(worker,'poll',{session,shares:[share],running},signal) as Promise<{
    jobs:Array<{id:string,requestId:string,work:{op:string,input:Record<string,unknown>,ifCursor?:string}}>
  }>
  const call = (op:string)=>relay.call(share.id,{kind:'studio',op,input:{taskId:share.id}},viewer.id)
  const respond = (requestId:string,result:object)=>relay.worker(worker,'result',{session,requestId,result},signal)
  const register = async () => {
    const {jobs:[job]} = await poll()
    assert.equal(job.id,share.id)
    assert.equal(job.work.op,'task.get')
    assert.deepEqual(job.work.input,{taskId:share.id,watch:false})
    await respond(job.requestId,task)
  }
  return {home,devices,pair,viewer,worker,grants,local,share,session,task,relay,signal,poll,call,respond,register}
}

test('sharing requires separate device and task grants and isolates identical local IDs', async t=>{
  const {devices,pair,worker,session,grants,local,share,relay,signal,register,call,respond,poll} = fixture(t)
  const ordinary = pair('updates',false)
  assert.throws(()=>devices.invite('client','Reviewer',false,true),/Only workers/)
  assert.throws(()=>new Shares('/unused',ordinary),/--share/)
  assert.throws(()=>grants.add(local,true),/Unshare/)
  assert.throws(()=>grants.add('../another',false),/local task ID/)
  assert.deepEqual(grants.add(local,false),share)
  const other = pair('other')
  const alt = {...share,id:share.id.replace(worker.id,other.id)}
  await assert.rejects(relay.worker(ordinary,'poll',{session,shares:[],running:[]},signal),{status:403})
  await assert.rejects(relay.worker(other,'poll',{session,shares:[share],running:[]},signal),{status:404})
  await register()
  await assert.rejects(relay.worker(worker,'poll',{session,shares:[{...share,allowApply:true}],running:[]},signal),{status:404})
  await relay.worker(other,'poll',{session,shares:[alt],running:[]},signal)
  const saved = call('feedback.submit')
  const {jobs:[job]} = await poll()
  const receipt = {id:'c'.repeat(32),text:'Submit once'}
  const body = {session,requestId:job.requestId,result:receipt}
  await assert.rejects(relay.worker(other,'result',body,signal),{status:404})
  await assert.rejects(relay.worker(worker,'result',{...body,session:'d'.repeat(32)},signal),{status:404})
  assert.equal(relay.busy(),true)
  await respond(job.requestId,receipt)
  await assert.rejects(respond(job.requestId,receipt),{status:404})
  assert.deepEqual(await saved,receipt)
  assert.equal(relay.busy(),false)
  assert.deepEqual(relay.list().map(t=>t.id),[share.id])
  devices.revoke(worker.id)
  assert.deepEqual(relay.list(),[])
})

test('the last view keeps an acknowledged receipt when an earlier snapshot arrives late', async t=>{
  const {worker,session,task,relay,signal,register,call,poll,respond} = fixture(t)
  await register()
  const slow = call('task.get')
  const submit = call('feedback.submit')
  const {jobs:[first,second]} = await poll()
  const receipt = {id:'c'.repeat(32),text:'Reviewed on the laptop'}
  await respond(second.requestId,receipt)
  await submit
  await respond(first.requestId,task)
  await slow
  await relay.worker(worker,'leave',{session},signal)
  const cached = await call('task.get')
  assert.equal(cached.worker.online,false)
  assert.deepEqual(cached.events,[receipt])
  await assert.rejects(call('feedback.submit'),{status:503})
})

test('a disconnected write is never reissued and a revoked reviewer loses queued work',async t=>{
  const {devices,viewer,relay,register,call,poll,respond} = fixture(t)
  await register()
  const write = call('patch.apply')
  const {jobs:[first]} = await poll()
  const read = call('task.get')
  const failed = assert.rejects(write,{status:503})
  const {jobs} = await poll()
  await failed
  assert.deepEqual(jobs.map(j=>j.work.op),['task.get'])
  await assert.rejects(respond(first.requestId,{}),{status:404})
  const queued = call('patch.apply')
  const denied = assert.rejects(queued,{status:401})
  devices.revoke(viewer.id)
  const second = await poll([jobs[0].requestId])
  assert.deepEqual(second.jobs,[])
  await denied
  const revoked = assert.rejects(read,{status:401})
  await respond(jobs[0].requestId,{})
  await revoked
  assert.equal(relay.busy(),false)
})

test('graceful shutdown renews outstanding work without accepting a new operation',async t=>{
  const {worker,session,signal,relay,register,call,poll,respond} = fixture(t)
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  await register()
  const verifying = call('patch.verify')
  const {jobs:[job]} = await poll()
  const queued = assert.rejects(call('patch.apply'),{status:503})
  for (let i=0;i<4;i++) {
    now += 3000
    await relay.worker(worker,'drain',{session},signal)
  }
  await queued
  assert.equal((await call('task.get')).worker.online,false)
  await assert.rejects(call('patch.prepare'),{status:503})
  await respond(job.requestId,{status:'verified'})
  assert.deepEqual(await verifying,{status:'verified'})
  assert.equal(relay.busy(),false)
})

test('large uploads wait for a separate poll instead of overflowing the worker response',async t=>{
  const {viewer,share,relay,register,poll,respond} = fixture(t)
  await register()
  const upload = ()=>relay.call(share.id,{kind:'studio',op:'reference.add',
    input:{taskId:share.id,data:'a'.repeat(7 * 1024 * 1024)}},viewer.id)
  const one = upload(), two = upload()
  for (const result of [one,two]) {
    const {jobs} = await poll()
    assert.equal(jobs.length,1)
    await respond(jobs[0].requestId,{ok:true})
    assert.deepEqual(await result,{ok:true})
  }
})

test('link readiness requires a fresh acknowledgement from the same authorized worker session',async t=>{
  const {worker,pair,signal,relay,share,session,poll,respond,task} = fixture(t)
  const check = () => relay.worker(worker,'link',{id:share.id},signal)
  await assert.rejects(relay.worker(pair('foreign'),'link',{id:share.id},signal),{status:404})
  await assert.rejects(relay.worker(pair('updates',false),'link',{id:share.id},signal),{status:403})
  assert.deepEqual(await check(),{status:'offline'})
  const {jobs:[job]} = await poll()
  assert.deepEqual(await check(),{status:'pending'})
  await respond(job.requestId,task)
  assert.deepEqual(await check(),{status:'ready'})
  await relay.worker(worker,'leave',{session},signal)
  assert.deepEqual(await check(),{status:'offline'})
  const {jobs:[again]} = await poll()
  assert.deepEqual(await check(),{status:'pending'})
  await respond(again.requestId,task)
  assert.deepEqual(await check(),{status:'ready'})
})

test('coalescing respects reviewer identity, explicit reads, intervening writes and offline snapshots',async t=>{
  const {devices,worker,viewer,session,signal,relay,share,register,call,poll,respond,task} = fixture(t)
  await register()
  const ifCursor = 'd'.repeat(64)
  const read = (owner = viewer.id) => relay.call(share.id,{kind:'studio',op:'task.get',ifCursor,input:{taskId:share.id}},owner)
  const other = devices.pair(devices.invite('client','Second viewer'),'client').device.id
  const requests = [read(),read(),read(other),call('feedback.submit'),read(),call('task.get')]
  const {jobs} = await poll()
  assert.equal(jobs.length,5)
  assert.deepEqual(jobs.map(j=>j.work.op),['task.get','task.get','feedback.submit','task.get','task.get'])
  for (const job of jobs.slice(0,2)) await respond(job.requestId,{unchanged:true,cursor:ifCursor})
  const receipt = {id:'c'.repeat(32),text:'Still here'}
  await respond(jobs[2].requestId,receipt)
  await respond(jobs[3].requestId,task)
  await respond(jobs[4].requestId,task)
  const results = await Promise.all(requests)
  assert.ok(results.slice(0,3).every(result=>result.unchanged && result.cursor===ifCursor))
  assert.equal(results[3].id,receipt.id)
  await relay.worker(worker,'leave',{session},signal)
  const disconnected = await read()
  assert.equal(disconnected.worker.online,false)
  assert.deepEqual(disconnected.events,[receipt])
})

test('a project listing conditionally refreshes the worker snapshot without waking a checkout watcher',async t=>{
  const {relay,task,poll,respond} = fixture(t)
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const {jobs:[initial]} = await poll()
  const cursor = 'a'.repeat(64)
  await respond(initial.requestId,{...task,cursor})
  await new Promise<void>(resolve=>setImmediate(resolve))
  now += 5500
  assert.deepEqual(relay.list('/other'),[])
  assert.equal(relay.list('/work/')[0].name,task.name)
  const {jobs:[refresh]} = await poll()
  assert.equal(refresh.work.ifCursor,cursor)
  assert.equal(refresh.work.input.watch,false)
  await respond(refresh.requestId,{unchanged:true,cursor})
  assert.equal(relay.list()[0].name,task.name)
})

test('a damaged copy of a shared task cannot stop the server and returns with its worker',async t=>{
  const {home,devices,worker,session,share,task,relay,signal,register,pair,grants} = fixture(t)
  await register()
  const other = pair('desktop')
  const second = new Shares(home + '/desktop',other).add('e'.repeat(32),false)
  assert.notEqual(second.id,grants.add('a'.repeat(32),false).id)
  const dir = join(home,'network/shared')
  writeFileSync(join(dir,second.id),JSON.stringify({share:second,task:{...task,id:second.taskId}}))
  relay.close()
  truncateSync(join(dir,share.id),40)
  for (const [name,age] of [['.'+'1'.repeat(32),120],['.'+'2'.repeat(32),0]] as const) {
    writeFileSync(join(dir,name),'{')
    utimesSync(join(dir,name),Date.now()/1000-age,Date.now()/1000-age)
  }
  const notices = t.mock.method(console,'error',()=>{})
  const restarted = new Relay(home,devices)
  t.after(()=>restarted.close())
  assert.match(String(notices.mock.calls[0].arguments[0]),/damaged copy/)
  assert.deepEqual(restarted.list().map(t=>t.id),[second.id])
  assert.deepEqual(readdirSync(dir).sort(),['.'+'2'.repeat(32),second.id].sort())
  const {jobs:[job]} = await restarted.worker(worker,'poll',{session,shares:[share],running:[]},signal) as {jobs:{requestId:string}[]}
  await restarted.worker(worker,'result',{session,requestId:job.requestId,result:task},signal)
  assert.deepEqual(restarted.list().map(t=>t.id).sort(),[share.id,second.id].sort())
})

test('a starting server removes interrupted uploads even when their process ID is in use again',async t=>{
  const {home,devices} = fixture(t)
  const binary = process.env.DESIGN_BIN
  process.env.DESIGN_BIN = '/usr/bin/true'
  t.after(()=>{ if (binary === undefined) delete process.env.DESIGN_BIN; else process.env.DESIGN_BIN = binary })
  const root = join(home,'network/build-jobs')
  const folder = (pid:number,digit:string) => {
    const name = pid + '-' + digit.repeat(32)
    mkdirSync(join(root,name,'src'),{recursive:true})
    return name
  }
  folder(process.pid,'1') // As in a container, where every gateway has the same ID.
  const other = spawn('sleep',['30'])
  t.after(()=>{ other.kill() })
  // The program started after this folder was last used, so it cannot own it.
  utimesSync(join(root,folder(other.pid!,'2')),Date.now()/1000-60,Date.now()/1000-60)
  const live = folder(process.ppid,'3')
  await new BuildServer(home,devices).recover()
  assert.deepEqual(readdirSync(root),[live])
})
