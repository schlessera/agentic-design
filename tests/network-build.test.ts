import { adopt, labelCheck } from './implementation-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadProfile } from '../scripts/network-auth.ts'
import { rpc } from '../scripts/network-transport.ts'
import { DesignClient } from '../sdk/client.ts'
import { pilot } from './fixture.ts'
import { future, offlineRegistry, staged, updatePilot } from './network-update-fixture.ts'

const skip = process.env.DESIGN_CONTAINER_TESTS !== '1'
async function wait(check:()=>boolean) {
  for (let i=0;i<240;i++) {
    if (check()) return
    await sleep(100)
  }
  assert.fail('Timed out waiting for '+check)
}

async function setup(t:TestContext,unavailable=false) {
  const host=pilot(), laptop=pilot()
  const binary=laptop.env.DESIGN_BIN
  // Only the server can reach Docker. Neither host's local adapter can
  // produce the real HTML preview exercised below.
  const missing={DOCKER_HOST:'unix://'+join(laptop.state,'absent.sock')}
  Object.assign(laptop.env,missing)
  if (unavailable) Object.assign(host.env,missing)
  const registry=offlineRegistry(host.state)
  const stop:Array<()=>Promise<void>>=[]
  t.after(async()=>{
    for(const close of stop.reverse()) await close()
    laptop.cleanup()
    host.cleanup()
  })
  async function start(env:NodeJS.ProcessEnv,args:string[]) {
    const child=spawn(binary,args,{env:{...env,...registry},stdio:['ignore','pipe','pipe']})
    const closed=once(child,'close')
    let log=''
    child.stderr.on('data',data=>log+=data)
    stop.push(async()=>{
      if(child.exitCode===null && child.signalCode===null)child.kill()
      await closed
    })
    const io=createInterface({input:child.stdout})
    const [line]=await Promise.race([once(io,'line',{signal:AbortSignal.timeout(10_000)}),
      closed.then(()=>assert.fail(log))])
    return {line,child,closed}
  }
  const gateway=await start(host.env,['server','--port','0'])
  const {origin,port}=new URL(gateway.line)
  const cli=(env:NodeJS.ProcessEnv,args:string[],input?:string)=>
    execFileSync(binary,args,{env,encoding:'utf8',input,stdio:'pipe',timeout:15_000}).trim()
  // The gateway and service flush independently of the HTTP response.
  const latestLog=async(env:NodeJS.ProcessEnv,event:string,...filters:string[])=>{
    for(let i=0;i<20;i++) {
      const [row]=JSON.parse(cli(env,['logs','--event',event,'--limit','1',...filters])).events
      if(row) return row
      await sleep(50)
    }
    return assert.fail('Missing diagnostic for '+event+' '+filters.join(' '))
  }
  const server=(...args:string[])=>cli(host.env,['server',...args])
  function pair(name:string,...flags:string[]) {
    const code=server('invite','worker',name,...flags)
    cli(laptop.env,['worker','pair',name,origin],code)
    return loadProfile(laptop.env.DESIGN_HOME,name)
  }
  const {checkout,call}=laptop
  const file=join(checkout,'index.html')
  writeFileSync(file,'<button>Uncommitted</button>')
  const folder=join(host.env.DESIGN_HOME,'network/build-jobs')
  const profile=pair('compute','--builds','--share')
  const buildAt=(...args:string[])=>JSON.parse(cli(laptop.env,['worker','compute','builds',checkout,...args]))
  const enable=()=>buildAt('server','--yes')
  const bind=async (more:object={})=>{
    const task=await call('task.bind',{checkout,trusted:true,baseline:false,story:'auto',options:{explorer:'app'},...more})
    return {task,ref:{taskId:task.id,revisionId:task.revisions[0].id}}
  }
  return {host,laptop,folder,profile,origin,server,pair,cli,call,buildAt,enable,bind,checkout,file,latestLog,
    disconnect:async()=>{
      assert.ok(gateway.child.kill('SIGKILL'))
      await gateway.closed
    },
    restart:async()=>assert.equal(new URL((await start(host.env,['server','--port',port])).line).origin,origin),
    share:async(taskId:string)=>{
      const {id}=JSON.parse(cli(laptop.env,['worker','compute','share',taskId]))
      await start(laptop.env,['worker','compute'])
      const code=server('invite','browser','Reviewer')
      const {token}=await rpc({origin},'/api/workspace.pair',{code})
      const studio=new DesignClient(origin,token)
      for(let i=0;i<100;i++) {
        if((await studio.tasks()).some(t=>t.id===id)) return {id,studio}
        await sleep(100)
      }
      return assert.fail('Shared task did not appear')
    }}
}

test('sharing and server builds need independent invitations and private checkout consent',async t=>{
  const {laptop,server,pair,cli,profile,origin,buildAt,enable,call,bind,checkout}=await setup(t,true)
  const ordinary=pair('laptop','--share')
  assert.throws(()=>server('invite','browser','Browser','--builds'),/Only workers/)
  assert.throws(()=>cli(laptop.env,['worker','laptop','builds',checkout,'server','--yes']),/--builds/)
  await assert.rejects(rpc(ordinary,'/network/build/check',{}),{status:403})
  await assert.rejects(rpc(ordinary,'/network/build',Buffer.from('denied')),{status:403})
  const compute=pair('build-only','--builds')
  assert.equal(compute.device.share,undefined)
  await assert.rejects(rpc(compute,'/network/worker/poll',{}),{status:403})
  assert.equal((await rpc(compute,'/network/build/check',{})).deviceId,compute.device.id)
  assert.equal(buildAt().location,'local')
  assert.equal(buildAt('server').enabled,false)
  assert.equal(buildAt().location,'local')
  mkdirSync(join(checkout,'.agentic-design'))
  writeFileSync(join(checkout,'.agentic-design/project.json'),JSON.stringify({previewBuild:{profile:'compute'}}))
  const {ref}=await bind({previewBuild:{profile:'compute'}})
  assert.equal((await call('task.get',ref)).previewBuild,undefined)
  assert.equal(enable().enabled,true)
  assert.deepEqual(buildAt(),{checkout,profile:'compute',location:'server',server:origin})
  assert.deepEqual((await call('project.discover',{checkout})).previewBuild,{server:origin,profile:'compute'})
  assert.equal((await call('task.get',ref)).previewBuild.server,origin)
  // Reusing a name must never redirect uploaded files to a replacement pairing.
  cli(laptop.env,['worker','forget','compute'])
  const replacement=pair('compute','--builds')
  assert.notEqual(replacement.device.id,profile.device.id)
  await assert.rejects(call('preview.build',ref),/pairing changed/)
  assert.throws(enable,/Disable the previous/)
  buildAt('local')
  assert.equal((await call('preview.build',ref)).execution,'native')
})

test('offline Docker and revoked build permissions interrupt a preview without running the local adapter',async t=>{
  const {enable,profile,server,folder,bind,call,buildAt,host,laptop,latestLog}=await setup(t,true)
  enable()
  const {ref}=await bind()
  await assert.rejects(call('preview.build',ref),/Server preview failed.*Docker/)
  const interrupted=(await call('task.get',{...ref,watch:false})).revisions[0]
  assert.equal(interrupted.status,'interrupted')
  assert.equal(interrupted.url,undefined)
  await wait(()=>!readdirSync(folder).length)
  const render=await latestLog(laptop.env,'preview.render','--revision',ref.revisionId)
  assert.match(render.requestId,/^[a-f0-9]{32}$/)
  const failed=await latestLog(host.env,'network.request','--request',render.requestId,'--op','network.build')
  assert.partialDeepStrictEqual(failed,{...ref,deviceId:profile.device.id,outcome:'error'})
  assert.ok(failed.uploadMs > 0 && failed.unpackMs > 0 && failed.buildMs > 0)
  assert.ok(failed.durationMs >= failed.uploadMs + failed.unpackMs + failed.buildMs)
  server('revoke',profile.device.id)
  await assert.rejects(call('preview.build',ref),/Pair again/)
  assert.equal(buildAt().location,'server')
  buildAt('local')
  assert.equal((await call('preview.build',ref)).execution,'native')
})

test('server Docker builds local changes and drafts for Studio, and only the laptop delivers the patch',{skip,timeout:90_000},async t=>{
  const {enable,call,bind,folder,file,checkout,laptop,host,origin,share,cli,buildAt,latestLog}=await setup(t)
  const index=readFileSync(join(checkout,'.git/index'))
  enable()
  const {task,ref}=await bind({baseline:true,brief:'Shorten the label',delegate:true})
  const initial=await laptop.ready(task.id)
  assert.equal(initial.buildServer,origin)
  const {studio,id}=await share(task.id)
  const shared=await studio.get(id)
  assert.equal(shared.previewBuild?.server,origin)
  assert.equal(shared.revisions[0].buildServer,origin)
  const slot=await call('round.reserve',{taskId:task.id,eventId:task.events[0].id})
  const revision={taskId:task.id,revisionId:slot.id}
  writeFileSync(join(slot.dir,'index.html'),'<button>Short</button>')
  const built=await call('preview.build',revision)
  assert.equal(built.execution,'container')
  assert.equal(built.buildServer,origin)
  assert.ok(existsSync(built.imagePath))
  assert.ok(existsSync(built.screenImagePath))
  assert.equal((await studio.get(id)).revisions.find(r=>r.id===slot.id)?.url,undefined)
  await call('review.record',{...revision,observationId:built.observationId,screenObservationId:built.screenObservationId,screenPassed:true,note:'Label fits'})
  await studio.lock(id,slot.id)
  const cases=(await studio.get(id)).cases ?? []
  for (const c of cases) {
    const state={...revision,caseId:c.id}
    const capture=await call('state.capture',state)
    await call('state.review',{...state,observationId:capture.observationId,note:'Checked'})
  }
  const plan=await adopt(call,revision,[labelCheck('index.html','Short')])
  assert.equal((await studio.verifyPatch(id,slot.id,plan.patchId)).canApply,false)
  const checked=await call('patch.verify',plan)
  assert.equal(checked.canApply,true)
  const render=await latestLog(laptop.env,'preview.render','--revision',slot.id)
  const remote=await latestLog(host.env,'network.request','--request',render.requestId,'--op','network.build')
  assert.partialDeepStrictEqual(remote,{...revision,status:200})
  const phases=[remote.uploadMs,remote.unpackMs,remote.buildMs,remote.packMs]
  assert.ok(phases.every(ms=>ms>0) && phases.reduce((a,b)=>a+b,0) <= remote.durationMs)
  const relay=await latestLog(host.env,'worker.relay','--task',id,'--op','direction.lock')
  const response=await latestLog(laptop.env,'worker.response','--request',relay.requestId)
  assert.equal(response.taskId,id)
  assert.equal(response.op,'direction.lock')
  assert.ok(relay.queueMs >= 0 && relay.queueMs < relay.durationMs)
  assert.ok(response.handlerMs > 0 && response.handlerMs <= response.durationMs)
  assert.equal(readFileSync(file,'utf8'),'<button>Uncommitted</button>')
  cli(laptop.env,['apply',task.id,plan.patchId],'yes\n')
  assert.equal(readFileSync(file,'utf8'),'<button>Short</button>')
  assert.deepEqual(readFileSync(join(checkout,'.git/index')),index)
  assert.equal(existsSync(join(host.checkout,'index.html')),false)
  assert.deepEqual(await host.call('task.list'),[])
  await wait(()=>!readdirSync(folder).length)
  buildAt('local')
  const saved=await call('task.get',{...ref,watch:false})
  assert.equal(saved.previewBuild,undefined)
  assert.equal(saved.revisions[0].buildServer,origin)
})

// A file dependency runs the real Docker adapter without external downloads.
// The fixture waits inside disposable server storage until the test releases it.
function controlledBuild(checkout:string,folder:string) {
  mkdirSync(join(checkout,'vite'))
  writeFileSync(join(checkout,'package.json'),'{"private":true,"dependencies":{"vite":"file:./vite"}}')
  writeFileSync(join(checkout,'vite/package.json'),'{"name":"vite","version":"0.0.0","bin":"index.js"}')
  writeFileSync(join(checkout,'vite/index.js'),`#!/usr/bin/env node
    const fs=require('node:fs')
    fs.writeFileSync('running','')
    const timer=setInterval(()=>{
      if (!fs.existsSync('release')) return
      clearInterval(timer)
      fs.copyFileSync('index.html','/tmp/site/index.html')
    },50)
  `,{mode:0o700})
  const src=()=>join(folder,readdirSync(folder)[0]??'pending','src')
  return {
    active:()=>wait(()=>existsSync(join(src(),'running'))),
    release:()=>writeFileSync(join(src(),'release'),''),
    cleaned:()=>wait(()=>!readdirSync(folder).length),
  }
}

test('a late server result cannot replace a changed draft, and retry builds the current files',{skip,timeout:80_000},async t=>{
  const {checkout,folder,enable,bind,call,origin}=await setup(t)
  const job=controlledBuild(checkout,folder)
  enable()
  const {task}=await bind({brief:'Edit the draft'})
  const slot=await call('round.reserve',{taskId:task.id,eventId:task.events[0].id})
  const input={taskId:task.id,revisionId:slot.id}
  const draft=join(slot.dir,'index.html')
  writeFileSync(draft,'<button>First</button>')
  const rejected=assert.rejects(call('preview.build',input),/stale/)
  await job.active()
  writeFileSync(draft,'<button>Second</button>')
  job.release()
  await rejected
  await job.cleaned()
  const stale=(await call('task.get',{...input,watch:false})).revisions[1]
  assert.equal(stale.status,'interrupted')
  assert.deepEqual(stale.observations,[])
  const next=call('preview.build',input)
  await job.active()
  job.release()
  const built=await next
  assert.notEqual(built.attempt,stale.attempt)
  assert.equal(built.buildServer,origin)
  assert.match(readFileSync(built.diffPath,'utf8'),/Second/)
  assert.equal((await call('task.get',{...input,watch:false})).revisions[1].status,'pending')
})

test('cancel, local withdrawal and server revocation stop a running server build and remove its copy',{skip,timeout:90_000},async t=>{
  const {checkout,folder,enable,bind,call,server,profile,laptop,buildAt}=await setup(t)
  const job=controlledBuild(checkout,folder)
  enable()
  const {ref}=await bind()
  for (const action of ['cancel','withdraw','revoke']) {
    const interrupted=assert.rejects(call('preview.build',ref))
    await job.active()
    const {ready}=await call('service.drain')
    assert.equal(ready,false)
    if (action==='cancel') await call('job.cancel',ref)
    else if (action==='withdraw') buildAt('local')
    else server('revoke',profile.device.id)
    await interrupted
    await job.cleaned()
    const current=(await call('task.get',{...ref,watch:false})).revisions[0]
    assert.equal(current.status,'interrupted')
    assert.equal(current.url,undefined)
    assert.equal(current.observations.length,0)
    assert.equal(existsSync(join(laptop.env.DESIGN_HOME,'jobs',current.attempt,'site')),false)
    if (action==='withdraw') enable()
  }
})

test('a checkout save blocks a late server build, and the next refresh offloads the new baseline',{skip,timeout:70_000},async t=>{
  const {checkout,file,folder,enable,bind,call,origin}=await setup(t)
  const job=controlledBuild(checkout,folder)
  enable()
  const {ref}=await bind({baseline:true})
  await job.active()
  writeFileSync(file,'<button>Saved during build</button>')
  job.release()
  await job.cleaned()
  const read=async()=> (await call('task.get',{...ref,watch:false})).revisions[0]
  let stale=await read()
  for(let i=0;i<100 && stale.status==='building';i++) {
    await sleep(100)
    stale=await read()
  }
  assert.equal(stale.status,'interrupted')
  assert.equal(stale.url,undefined)
  const update=call('task.refresh',{taskId:ref.taskId})
  await job.active()
  job.release()
  const changed=await update
  const next=changed.revisions[0]
  assert.equal(changed.refresh.status,'ready')
  assert.equal(next.status,'ready')
  assert.equal(next.buildServer,origin)
  assert.equal(next.previousId,stale.id)
  await job.cleaned()
})

test('a concurrent refresh cannot publish a draft against a replaced baseline',{skip,timeout:60_000},async t=>{
  const {checkout,file,folder,enable,bind,call}=await setup(t)
  const job=controlledBuild(checkout,folder)
  enable()
  const {task}=await bind({brief:'Edit the draft'})
  const slot=await call('round.reserve',{taskId:task.id,eventId:task.events[0].id})
  const ref={taskId:task.id,revisionId:slot.id}
  writeFileSync(join(slot.dir,'index.html'),'<button>Hidden draft</button>')
  const rejected=assert.rejects(call('preview.build',ref),/stale/)
  await job.active()
  writeFileSync(file,'<button>New checkout</button>')
  const next=await call('task.refresh',{taskId:task.id})
  assert.notEqual(next.revisions[0].id,task.revisions[0].id)
  job.release()
  await rejected
  await job.cleaned()
  await assert.rejects(call('preview.build',ref),/earlier baseline/)
  const after=await call('task.get',{...ref,watch:false})
  const draft=after.revisions.find((r:{id:string})=>r.id===slot.id)
  assert.equal(draft.status,'interrupted')
  assert.deepEqual(draft.observations,[])
})

test('gateway crash during refresh preserves the comparison until explicit retry',{skip,timeout:90_000},async t=>{
  const {checkout,file,folder,enable,bind,call,origin,laptop,disconnect,restart}=await setup(t)
  const job=controlledBuild(checkout,folder)
  enable()
  const {ref}=await bind({baseline:true})
  await job.active()
  job.release()
  const initial=await laptop.ready(ref.taskId)
  await job.cleaned()
  writeFileSync(file,'<button>Changed</button>')
  const rejected=assert.rejects(call('task.refresh',ref),/Server preview interrupted/)
  await job.active()
  await disconnect()
  await rejected
  await restart()
  await job.cleaned()
  const before=await call('task.get',ref)
  assert.equal(before.refresh.status,'failed')
  assert.equal(before.refresh.retryRequired,true)
  assert.equal(before.revisions[0].id,initial.id)
  assert.equal(before.revisions[0].status,'ready')
  assert.equal((await call('task.changes',ref)).changed,true)
  await sleep(1200)
  assert.equal((await call('task.get',ref)).refresh.status,'failed')
  assert.deepEqual(readdirSync(folder),[])
  const refresh=call('task.refresh',ref)
  await job.active()
  job.release()
  const after=await refresh
  assert.equal(after.refresh.status,'ready')
  assert.equal(after.revisions[0].previousId,initial.id)
  assert.equal(after.revisions[0].buildServer,origin)
  await job.cleaned()
})

test('worker service termination releases its server build and preserves a retryable draft',{skip,timeout:80_000},async t=>{
  const {checkout,folder,enable,bind,call,origin}=await setup(t)
  const job=controlledBuild(checkout,folder)
  enable()
  const {ref}=await bind()
  const {pid}=await call('service.status')
  const rejected=assert.rejects(call('preview.build',ref))
  await job.active()
  process.kill(pid,'SIGKILL')
  await rejected
  await job.cleaned()
  assert.equal((await call('task.get',{...ref,watch:false})).revisions[0].status,'interrupted')
  const next=call('preview.build',ref)
  await job.active()
  job.release()
  assert.equal((await next).buildServer,origin)
  await job.cleaned()
})

test('unreadable checkout permission blocks builds without hiding saved projects',async t=>{
  const {enable,bind,call,laptop}=await setup(t,true)
  const {ref}=await bind()
  enable()
  const grants=join(laptop.env.DESIGN_HOME,'network/builds')
  const [file]=readdirSync(grants)
  writeFileSync(join(grants,file),'invalid')
  await assert.rejects(call('preview.build',ref),/Server preview settings are unavailable/)
  const [task]=await call('task.list')
  assert.equal(task.id,ref.taskId)
  assert.match(task.previewBuildError,/build settings/)
  assert.equal(task.revisions[0].status,'interrupted')
  assert.equal(task.revisions[0].url,undefined)
})

test('the third concurrent build is retryable without queuing a copy or falling back locally',{skip,timeout:80_000},async t=>{
  const {checkout,folder,enable,bind,call,origin}=await setup(t)
  const job=controlledBuild(checkout,folder)
  enable()
  const [{ref:a},{ref:b},{ref:c}]=await Promise.all([bind(),bind(),bind()])
  const active=Promise.all([a,b].map(ref=>assert.rejects(call('preview.build',ref))))
  await wait(()=>readdirSync(folder).filter(name=>existsSync(join(folder,name,'src','running'))).length===2)
  await assert.rejects(call('preview.build',c),/Both server build slots are busy/)
  assert.equal(readdirSync(folder).length,2)
  assert.equal((await call('task.get',{...c,watch:false})).revisions[0].status,'interrupted')
  await Promise.all([a,b].map(ref=>call('job.cancel',ref)))
  await active
  await job.cleaned()
  const next=call('preview.build',c)
  await job.active()
  job.release()
  assert.equal((await next).buildServer,origin)
  await job.cleaned()
})

test('a server update waits for a remote Docker job before restarting',{skip,timeout:90_000},async t=>{
  const {server,cli,start,wait:until,fleet}=updatePilot(t)
  const laptop=pilot()
  t.after(()=>laptop.cleanup())
  const {checkout,call}=laptop
  const job=controlledBuild(checkout,join(server.DESIGN_HOME,'network/build-jobs'))
  writeFileSync(join(checkout,'index.html'),'<button>Retained</button>')
  const {origin}=new URL(await start(server,'server','--auto-update','--port','0'))
  const invitation=cli(server,['server','invite','worker','laptop','--builds'])
  const local=(args:string[],input?:string)=>execFileSync(laptop.env.DESIGN_BIN,['worker',...args],{env:laptop.env,input})
  local(['pair','compute',origin],invitation)
  local(['compute','builds',checkout,'server','--yes'])
  const task=await call('task.bind',{checkout,trusted:true,baseline:false,options:{explorer:'app'}})
  const ref={taskId:task.id,revisionId:task.revisions[0].id}
  const build=call('preview.build',ref)
  await job.active()
  staged(server.DESIGN_HOME)
  cli(server,['server','upgrade','--yes'])
  await until(()=>fleet.versions().server.phase==='waiting for idle')
  assert.equal(fleet.versions().server.reason,'Finishing active requests')
  assert.equal(existsSync(join(server.DESIGN_HOME,'network/active')),false)
  job.release()
  const result=await build
  assert.equal(result.buildServer,origin)
  await job.cleaned()
  await until(()=>fleet.versions().server.version===future)
  assert.equal((await call('task.get',ref)).revisions[0].attempt,result.attempt)
})

test('server builds receive the selected package and leave unrelated files on the worker',{skip},async t=>{
  const {checkout,enable,bind,call,laptop,origin}=await setup(t)
  laptop.env.DESIGN_STORYBOOK_ADAPTER='adapters/explorers/build.ts'
  mkdirSync(join(checkout,'widget'))
  writeFileSync(join(checkout,'widget/package.json'),'{"name":"widget"}')
  writeFileSync(join(checkout,'widget/index.html'),'<button>Original</button>')
  // This filename is legal on the worker but cannot be packed for upload.
  writeFileSync(join(checkout,'unrelated:notes.txt'),'local only')
  enable()
  const {task}=await bind({brief:'Improve the widget',options:{package:'widget',explorer:'app'}})
  const slot=await call('round.reserve',{taskId:task.id,eventId:task.events[0].id})
  const ref={taskId:task.id,revisionId:slot.id,editorId:slot.editorId}
  const file=join(slot.dir,'widget/index.html')
  writeFileSync(file,'<button>Edited</button>')
  const result=await call('preview.build',ref)
  assert.equal(result.buildServer,origin)
  assert.equal(result.inputScope.kind,'static')
  assert.equal(result.execution,'container')
  assert.equal(readFileSync(join(laptop.env.DESIGN_HOME,'jobs',result.attempt,'site/index.html'),'utf8'),'<button>Edited</button>')
  assert.doesNotMatch(readFileSync(result.diffPath,'utf8'),/unrelated|picker\.txt/)
  assert.equal(readFileSync(join(checkout,'unrelated:notes.txt'),'utf8'),'local only')
})

test('a scoped preview cannot silently grow into a full server upload on source refresh',async t=>{
  const {checkout,enable,bind,call,laptop,folder}=await setup(t,true)
  laptop.env.DESIGN_STORYBOOK_ADAPTER='adapters/explorers/build.ts'
  mkdirSync(join(checkout,'widget'))
  writeFileSync(join(checkout,'widget/package.json'),'{"name":"widget"}')
  writeFileSync(join(checkout,'widget/index.html'),'<button>Inside</button>')
  enable()
  const {task,ref}=await bind({options:{package:'widget',explorer:'app'}})
  assert.equal(task.inputScope.kind,'static')
  writeFileSync(join(checkout,'tsconfig.json'),'{}')
  await assert.rejects(call('task.refresh',ref),/Server preview interrupted|scope changed/)
  const after=await call('task.get',{...ref,watch:false})
  assert.equal(after.refresh.retryRequired,true)
  assert.match(after.refresh.error,/scope changed/)
  assert.equal(after.revisions[0].id,ref.revisionId)
  assert.deepEqual(readdirSync(folder),[])
})
