import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { agentTools, localTools } from '../scripts/network-agent.ts'
import { DesignClient } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

function query(env:ReturnType<typeof pilot>['env'], ...args:string[]) {
  return JSON.parse(execFileSync(env.DESIGN_BIN,['logs',...args],{env,encoding:'utf8'}))
}

test('turn diagnostics join Studio, API and SSH calls and survive shutdown without private payloads', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const {env} = p
  const logs = (...args:string[]) => query(env,...args)
  assert.deepEqual(logs().events,[])
  assert.equal(existsSync(env.DESIGN_HOME),false)
  const {id:taskId,url} = await p.call('task.bind',{checkout:p.checkout,trusted:true})
  const revision = await p.ready(taskId)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const activity = page.waitForRequest(request => request.url().endsWith('/api/studio.activity') &&
    request.postDataJSON().entries.some((e:any)=>e.action === 'preview.ready'))
  await page.goto(url)
  await activity
  const text = 'private-chat-canary'
  await page.getByLabel('Number of variations').selectOption('ask')
  await page.getByLabel('Message to agent').fill(text)
  const saved = page.waitForResponse(r => r.url().endsWith('/api/feedback.submit'))
  const sent = page.waitForResponse(r => r.url().endsWith('/api/studio.activity') &&
    r.request().postDataJSON().entries.some((e:any)=>e.action === 'send'))
  await page.getByRole('button',{name:'Send message'}).click()
  const response = await saved
  const {id:eventId} = await response.json()
  await sent
  await p.call('feedback.submit',response.request().postDataJSON())
  await assert.rejects(p.call('round.reserve',{taskId,eventId,claimId:'private-claim-canary'}))
  const reply = {taskId,eventId,text:'private-reply-canary'}
  execFileSync(env.DESIGN_BIN,['call','feedback.reply','-'],{input:JSON.stringify(reply),
    env:{...env,SSH_CONNECTION:'private-connection-canary'}})
  const session = await page.evaluate(()=>sessionStorage.getItem('design.session')!)
  const client = new DesignClient(new URL(url).origin,session)
  await assert.rejects(client.call('logs.query',{taskId}))
  await assert.rejects(client.call('studio.activity',{taskId:'a'.repeat(32),entries:[{action:'edit'}]}))
  await client.call('studio.activity',{taskId,entries:[{action:'private-action-canary'},{action:'review',text},
    {action:'preview.mismatch',reason:'ambiguous'},{action:'preview.mismatch',reason:'private-action-canary'}]})
  const finalBatches = ['exception','rejection'].map(action => page.waitForResponse(response =>
    response.url().endsWith('/api/studio.activity') &&
    response.request().postDataJSON().entries.some((entry:any)=>entry.action === action)))
  await page.evaluate(() => {
    // Hide again before the first keepalive upload has had a chance to finish.
    for (const type of ['error','unhandledrejection']) {
      window.dispatchEvent(new Event(type))
      window.dispatchEvent(new Event('pagehide'))
    }
  })
  for (const response of await Promise.all(finalBatches)) assert.ok(response.ok())
  await page.close()
  p.stop()
  assert.deepEqual(logs('--event','studio.action').events.filter((row:any)=>row.action==='preview.mismatch')
    .map((row:any)=>row.reason).filter(Boolean),['ambiguous'])
  const polls = logs('--summary','--op','task.get','--event','api.request').summary[0]
  assert.ok(polls.timed > 0 && polls.errors === 0)
  for (const stage of ['queueMs','handlerMs','encodeMs']) {
    assert.equal(polls.stages[stage].timed,polls.timed)
    assert.ok(polls.stages[stage].p95Ms <= polls.p95Ms)
  }
  const reads = logs('--op','task.get','--event','api.request','--slow-ms','0').events
  assert.equal(reads.length,polls.timed)
  assert.ok(reads.every((r:any)=>Number.isSafeInteger(r.timeUs) && r.durationMs >= r.handlerMs))
  assert.equal(logs('--event','turn.latency','--op','replied').events[0].eventId,eventId)
  const task = logs('--task',taskId).events
  assert.ok(task.some((r:any)=>r.action==='preview.ready' && r.revisionId===revision.id && r.durationMs>0))
  const turn = logs('--turn',eventId).events
  assert.ok(turn.some((r:any)=>r.action==='send' && r.clientTimeUs > 0 && r.durationMs > 0))
  assert.ok(turn.some((r:any)=>r.event==='turn.latency' && r.phase==='replied' && r.durationMs>0))
  assert.ok(turn.some((r:any)=>r.op==='feedback.submit' && r.retry===true && r.textBytes===text.length))
  const core = turn.find((r:any)=>r.op==='feedback.reply')
  assert.ok(core.durationMs >= core.handlerMs && core.queueMs >= 0)
  const trace = logs('--request',core.requestId).events
  assert.ok(trace.some((r:any)=>r.event==='cli.command' && r.ssh && r.stdin && r.outcome==='ok'))
  assert.ok(logs('--errors','--op','round.reserve').events.length)
  assert.ok(logs('--source','studio','--since','1h').events.every((r:any)=>r.source==='studio'))
  assert.equal(logs('--limit','1').more,true)
  const summary = await p.call('logs.query',{event:'api.request',op:'feedback.submit',summary:true})
  assert.equal(summary.matched,2)
  assert.ok(summary.summary[0].p95Ms >= summary.summary[0].p50Ms)
  assert.equal(existsSync(join(env.DESIGN_HOME,'service.json')),false)
  assert.equal(agentTools.has('logs.query'),false)
  assert.equal(localTools.get('logs.query')?.readOnly,true)
  const dir = join(env.DESIGN_HOME,'logs')
  for (const file of readdirSync(dir)) {
    const path = join(dir,file)
    assert.equal(statSync(path).mode & 0o077,0)
    const raw = readFileSync(path,'utf8')
    for (const value of ['canary',p.checkout,session,revision.attempt,new URL(url).hash.slice(6)]) {
      if (value) assert.ok(!raw.includes(value))
    }
  }
})

test('host exit is recorded when the entire foreground process group stops', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  mkdirSync(p.env.DESIGN_HOME,{mode:0o700})
  const host = spawn(process.execPath,['--input-type=module','-e',`
    import { record } from './scripts/network-logs.ts'
    const timer = setTimeout(() => process.exit(1),5000)
    process.once('SIGTERM', () => {
      clearTimeout(timer)
      record('shell.exit',{source:'host',outcome:'cancelled'})
    })
    record('shell.start',{source:'host'})
    process.kill(-process.pid,'SIGTERM')
  `],{env:p.env,detached:true,stdio:'inherit'})
  assert.equal((await once(host,'close'))[0],0)
  assert.equal(query(p.env,'--event','shell.exit').events[0].outcome,'cancelled')
})

test('diagnostic storage can be disabled or unavailable without blocking a design task',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const home = p.env.DESIGN_HOME
  execFileSync(p.env.DESIGN_BIN,['stop'],{env:{...p.env,DESIGN_LOG_BYTES:'0'}})
  const dir = join(home,'logs')
  assert.equal(existsSync(dir),false)
  mkdirSync(dir,{mode:0o700})
  const other = join(p.state,'unrelated')
  writeFileSync(other,'preserve this file')
  symlinkSync(other,join(dir,'events.0.jsonl'))
  const {id:taskId} = await p.call('task.bind',{checkout:p.checkout,trusted:true,baseline:false})
  const {id} = await p.call('feedback.submit',{taskId,text:'hello',requestId:'retry',ask:true})
  await delay(50)
  assert.equal((await p.call('task.get',{taskId})).events[0].id,id)
  assert.equal(readFileSync(other,'utf8'),'preserve this file')
})

test('built-in adapter reports separate install and build timings, including failed commands',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  Object.assign(p.env,{PATH:p.state+':'+process.env.PATH})
  const npm = join(p.state,'npm')
  writeFileSync(npm,'#!/bin/sh\necho private-build-canary >&2\nexit 7\n',{mode:0o700})
  writeFileSync(join(p.checkout,'package.json'),'{"private":true}')
  writeFileSync(join(p.checkout,'index.html'),'<button>App</button>')
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'auto',baseline:false,options:{explorer:'app'}})
  const job = {taskId:task.id,revisionId:task.revisions[0].id}
  await assert.rejects(p.call('preview.build',job),/Adapter failed/)
  writeFileSync(npm,`#!/bin/sh
    test -z "$DESIGN_HOME" && test -z "$DESIGN_BUILD_TIMINGS" || exit 9
    mkdir -p node_modules/.bin
    cat >node_modules/.bin/vite <<'BUILD'
#!/bin/sh
mkdir -p "$3"
cp index.html "$3/index.html"
BUILD
    chmod +x node_modules/.bin/vite
  `)
  await p.call('preview.build',job)
  p.stop()
  const {events} = query(p.env,'--source','adapter','--revision',job.revisionId)
  assert.deepEqual(events.map((r:any)=>[r.op,r.exitCode,r.outcome]),[
    ['vite/build',0,'ok'],['npm/install',0,'ok'],['npm/install',7,'error'],
  ])
  assert.ok(events.every((r:any)=>r.durationMs>0 && r.taskId===task.id && r.argCount>0))
  assert.equal(events[0].requestId,events[1].requestId)
  assert.notEqual(events[1].requestId,events[2].requestId)
  assert.doesNotMatch(JSON.stringify(events),/canary|node_modules|index\.html/)
})
