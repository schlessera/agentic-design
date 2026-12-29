import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema, ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { chromium } from 'playwright'
import { DesignClient } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

async function pair(link: string) {
  const url = new URL(link)
  const response = await fetch(url.origin + '/api/workspace.pair', {method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({code:url.hash.split('=')[1]})})
  assert.ok(response.ok)
  return new DesignClient(url.origin, (await response.json()).token)
}

function fixture(t: TestContext) {
  const p = pilot()
  t.after(() => p.cleanup())
  const queue = join(p.state, 'messages')
  const fixture = resolve('adapters/hosts/fixtures/t3-server.ts')
  writeFileSync(join(p.state, 'mcp-remote'), `#!/bin/sh
test "$1" = http://localhost:9000/mcp || exit 1
exec "${process.execPath}" "${fixture}" origin "${p.checkout}" "${queue}"
`, {mode:0o700})
  Object.assign(p.env, {T3_MCP_URL:'http://localhost:9000/mcp', T3CODE_THREAD_ID:'thread', PATH:p.state+':'+process.env.PATH})
  const configure = (flag = '--auto', input = 'yes\n') => execFileSync(p.env.DESIGN_BIN, ['connect','t3',flag],
    {cwd:p.checkout,env:p.env,input,encoding:'utf8',stdio:'pipe'})
  async function waitFor(taskId: string, eventId: string, status: string) {
    for (let i=0; i<180; i++) {
      const current = (await p.call('task.get',{taskId,watch:false})).events.find((e:any)=>e.id===eventId)
      if (current.status===status || current.originStatus===status) return current
      await delay(80)
    }
    assert.fail('Timed out waiting for '+status)
  }
  return {...p,queue,configure,waitFor,messages:()=>JSON.parse(readFileSync(queue,'utf8'))}
}

test('Studio waits for an open T3 question and delivers only the original saved event across restarts', {timeout:45_000}, async t=>{
  const p = fixture(t)
  const input = {checkout:p.checkout,trusted:true,baseline:false,brief:'From the CLI'}
  assert.throws(()=>p.configure('--auto','no\n'),/Canceled/)
  const before = await p.call('task.bind',input)
  assert.ok(!before.autoDelivery)
  assert.match(p.configure(), /enabled/)
  const task = await p.call('task.bind',{...input,originThread:'untrusted'})
  const taskId = task.id
  assert.equal(task.autoDelivery,true)
  p.configure()
  assert.equal((await p.call('task.get',{taskId})).autoDelivery,true)
  const sdk = await pair(task.url)
  assert.ok(!JSON.stringify(await sdk.get(taskId)).includes('autoOrigin'))
  await p.call('feedback.submit',{taskId,text:'From MCP',requestId:'private',ask:true})
  const pending = {text:'Question from Studio',requestId:'new',ask:true,reusePending:true}
  writeFileSync(p.queue+'.held','')
  const receipt = await sdk.submit(taskId,pending)
  await p.waitFor(taskId,receipt.id,'waiting')
  assert.equal(existsSync(p.queue),false)
  const again = await sdk.submit(taskId,{...pending,requestId:'retry'})
  assert.equal(again.id,receipt.id)
  assert.equal(again.duplicate,true)
  assert.equal(again.requestId,'retry')
  p.stop()
  rmSync(p.queue+'.held')
  writeFileSync(p.queue+'.defer','')
  await p.waitFor(taskId,receipt.id,'queued')
  const messages = p.messages()
  assert.equal(messages.length,1)
  assert.equal(messages[0].mode,'queue')
  assert.equal(messages[0].threadId,'thread')
  assert.match(messages[0].message,new RegExp(receipt.id))
  assert.doesNotMatch(messages[0].message,/From MCP|From the CLI|Question from Studio/)
  await assert.rejects(p.call('host.attach',{taskId,checkout:p.checkout,host:'pi',marker:'marker',sessionId:'session'}),/already queued/)
  p.stop()
  rmSync(p.queue+'.defer')
  await p.waitFor(taskId,receipt.id,'received')
  assert.equal(p.messages().length,1)
  await p.call('feedback.reply',{taskId,eventId:receipt.id,text:'Reply to Studio'})
  const after = await p.call('feedback.submit',{taskId,...pending,requestId:'retry'})
  assert.equal(after.status,'acted')
  assert.equal(after.id,receipt.id)
  assert.equal((await p.call('task.get',{taskId})).events.length,3)
  assert.match(p.configure('--forget'), /disabled/)
  p.configure()
  assert.ok(!(await p.call('task.get',{taskId})).autoDelivery)
  assert.ok(!(await p.call('task.get',{taskId:before.id})).autoDelivery)
})

test('Feedback removed from the T3 queue stays saved and no longer blocks another agent',{timeout:45_000},async t=>{
  const p = fixture(t)
  p.configure()
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,baseline:false,brief:'Start in T3'})
  const sdk = await pair(task.url)
  writeFileSync(p.queue+'.defer','')
  const saved = await sdk.submit(task.id,{text:'Shorten the heading',requestId:'removed'})
  await p.waitFor(task.id,saved.id,'queued')
  const attach = {taskId:task.id,checkout:p.checkout,host:'pi',marker:'marker',sessionId:'session'}
  await assert.rejects(p.call('host.attach',attach),/already queued/)
  writeFileSync(p.queue+'.removed','')
  assert.equal((await p.waitFor(task.id,saved.id,'disconnected')).status,'saved')
  assert.equal(p.messages().length,1)
  await p.call('host.attach',attach)
})

test('A saved implementation reaches the original CLI thread once with the approved lock intact',async t=>{
  const p = fixture(t)
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  writeFileSync(join(p.checkout,'index.html'),'<button>Original</button>')
  p.configure()
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,delegate:true,
    story:'auto',brief:'Tighten the label',baseline:false})
  const taskId = task.id
  const draft = await p.call('round.reserve',{taskId,eventId:task.events[0].id,requireScreen:true})
  writeFileSync(join(draft.dir,'index.html'),'<button>Short</button>')
  const design = {taskId,revisionId:draft.id}
  const preview = await p.call('preview.build',{...design,editorId:draft.editorId})
  await p.call('review.record',{...design,...preview.reviewInput,screenPassed:true,note:'Short label fits.'})
  const lock = await p.call('direction.lock',design)
  for (const {id:caseId} of lock.cases) {
    const state = {...design,caseId}
    const capture = await p.call('state.capture',state)
    await p.call('state.review',{...state,observationId:capture.observationId,note:'Short label matched.'})
  }
  assert.equal(existsSync(p.queue),false)
  const reviewer = await pair(task.url)
  const input = {revisionId:design.revisionId,requestId:'approved',scope:{kind:'feature' as const,paths:['index.html']}}
  await reviewer.requestImplementation(taskId,input)
  await reviewer.requestImplementation(taskId,input)
  const active = await reviewer.get(taskId)
  const events = active.events.filter(e=>e.kind==='implement')
  assert.equal(events.length,1)
  await p.waitFor(taskId,events[0].id,'received')
  const messages = p.messages()
  assert.equal(messages.length,1)
  assert.match(messages[0].message,/implementation\.inspect/)
  assert.match(messages[0].message,/feedback\.reply\. The request stays open/)
  assert.match(messages[0].message,new RegExp(events[0].id))
  assert.doesNotMatch(messages[0].message,/round\.reserve|Tighten the label|index\.html/)
  assert.equal((await reviewer.get(taskId)).lockedId,design.revisionId)
  // A deliberate repair must be delivered once, distinct from a retry of the
  // original handoff. The project still belongs to the same implementation.
  const editor = await p.call('implementation.reserve',{taskId,requestId:input.requestId})
  writeFileSync(join(editor.dir,'index.html'),'<button>Short</button>')
  const built = await p.call('preview.build',{taskId,revisionId:editor.id,
    editorId:editor.editorId,rationale:'Update the existing label in index.html.'})
  await p.call('review.record',{taskId,...built.reviewInput,screenPassed:true,note:'Label fits.'})
  await reviewer.reviewImplementation(taskId,input.requestId,editor.id,false,'Missing assertion')
  const note = 'Exercise the submit action'
  await reviewer.resumeImplementation(taskId,input.requestId,note)
  const resumed = (await reviewer.get(taskId)).events.filter(e=>e.kind==='implement')
  assert.equal(resumed.length,2)
  assert.notEqual(resumed[0].id,resumed[1].id)
  await p.waitFor(taskId,resumed[1].id,'received')
  assert.equal(p.messages().length,2)
  assert.match(p.messages()[1].message,new RegExp(resumed[1].id))
  assert.equal((await reviewer.inspectImplementation(taskId,input.requestId)).repairNote,note)
  await reviewer.cancelImplementation(taskId,input.requestId)
})

test('A standalone project remembers the originating checkout and receives Studio feedback through its existing CLI inbox',async t=>{
  const p = fixture(t)
  p.configure()
  const task = JSON.parse(execFileSync(p.env.DESIGN_BIN,['call','project.create',JSON.stringify({starter:'static',trusted:true})],
    {cwd:p.checkout,env:p.env,encoding:'utf8'}))
  assert.notEqual(task.checkout,p.checkout)
  assert.equal(task.autoDelivery,true)
  const sdk = await pair(task.url)
  const saved = await sdk.submit(task.id,{requestId:'standalone',text:'Question?',ask:true})
  await p.waitFor(task.id,saved.id,'received')
  const client = new Client({name:'studio-reply',version:'1'})
  await client.connect(new StdioClientTransport({command:p.env.DESIGN_BIN,args:['mcp'],cwd:p.checkout,env:{DESIGN_HOME:p.env.DESIGN_HOME}}))
  t.after(()=>client.close())
  const result = CallToolResultSchema.parse(await client.callTool({name:'design_feedback_reply',
    arguments:{taskId:task.id,eventId:saved.id,text:'MCP received your question.'}}))
  assert.equal(result.structuredContent?.status,'acted')
  assert.equal((await sdk.get(task.id)).events[0].reply?.text,'MCP received your question.')
  assert.equal(p.messages().length,1)
})

test('Automatic Studio delivery respects a hard cap, verifies checkout and never follows a moved thread', async t=>{
  const p = fixture(t)
  p.configure()
  const input = {checkout:p.checkout,trusted:true,baseline:false}
  const limited = await p.call('task.bind',{...input,limits:{ceilingCents:100}})
  const charge = await (await pair(limited.url)).submit(limited.id,{text:'New round',requestId:'limited'})
  await p.waitFor(limited.id,charge.id,'paused')
  writeFileSync(p.queue+'.moved','')
  const task = await p.call('task.bind',input)
  const saved = await (await pair(task.url)).submit(task.id,{text:'Something',requestId:'moved'})
  await p.waitFor(task.id,saved.id,'disconnected')
  assert.equal(existsSync(p.queue),false)
})

test('An identical pending Studio request is reused, changed context and explicit repeats create new work', async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,baseline:false})
  const sdk = await pair(task.url)
  const submit = (requestId:string,repeat=false) => sdk.submit(task.id,{requestId,text:'Choose a color',reusePending:true,repeat})
  const first = await submit('1')
  assert.equal((await submit('2')).id,first.id)
  await sdk.configure(task.id,{width:390,height:600,theme:'dark'})
  const other = await submit('3')
  assert.notEqual(other.id,first.id)
  assert.equal((await submit('4')).id,other.id)
  assert.notEqual((await submit('5',true)).id,other.id)
  assert.equal((await sdk.get(task.id)).events.length,3)
  await assert.rejects(sdk.submit(task.id,{requestId:'4',text:'Other intent'}),/different feedback/)
})

test('The Studio composer offers a deliberate repeat and retries the repeat safely after a dropped request',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,baseline:false})
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(7500)
  await page.goto(task.url)
  const send = page.getByRole('button',{name:'Send message'})
  const text = page.getByLabel('Message to agent')
  for (let i=0;i<2;i++) {
    await text.fill('Make this compact')
    const saved = page.waitForResponse(r=>r.url().endsWith('/api/feedback.submit'))
    await send.click()
    assert.ok((await saved).ok())
  }
  const again = page.getByRole('button',{name:'Send again anyway'})
  await again.waitFor()
  assert.equal((await p.call('task.get',{taskId:task.id})).events.length,1)
  await page.route('**/api/feedback.submit',route=>route.abort(),{times:1})
  await again.click()
  await page.getByText('Retry original request').waitFor()
  assert.equal(await text.inputValue(),'Make this compact')
  const saved = page.waitForResponse(r=>r.url().endsWith('/api/feedback.submit'))
  await send.click()
  assert.ok((await saved).ok())
  assert.equal((await p.call('task.get',{taskId:task.id})).events.length,2)
})

test('MCP lock confirmation requires the exact reviewed ID and an affirmative reviewer form or Studio dialog', {timeout:45_000}, async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,brief:'Let me choose',count:2})
  const taskId = task.id
  await p.ready(taskId)
  const slot = await p.call('round.reserve',{taskId,eventId:task.events[0].id})
  const args = {taskId,revisionId:slot.id}
  writeFileSync(join(slot.dir,'picker.txt'),'Choose me')
  const preview = await p.call('preview.build',{...args,editorId:slot.editorId})
  await p.call('review.record',{...args,observationId:preview.observationId,note:'Choose me is visible.'})
  const alternative = slot.slots[1]
  writeFileSync(join(alternative.dir,'picker.txt'),'A different choice')
  const other = await p.call('preview.build',{taskId,revisionId:alternative.id,editorId:alternative.editorId})
  await p.call('review.record',{taskId,revisionId:alternative.id,observationId:other.observationId,note:'Different choice is visible.'})
  const sdk = await pair(task.url)
  await assert.rejects(p.call('direction.lock',args),/reviewer/)
  let confirm = false, prompts=0, replace=false
  async function clientWithForm(form:boolean) {
    const client = new Client({name:'review-test',version:'1'},{capabilities:form ? {elicitation:{form:{}}}:{}})
    if (form) client.setRequestHandler(ElicitRequestSchema, async request=>{
      prompts++
      assert.match(request.params.message,new RegExp(args.revisionId))
      if (replace) await sdk.lock(taskId,alternative.id)
      return {action:'accept' as const,content:{confirm}}
    })
    await client.connect(new StdioClientTransport({command:p.env.DESIGN_BIN,args:['mcp'],env:{DESIGN_HOME:p.env.DESIGN_HOME}}))
    t.after(()=>client.close())
    return async (changes:object={})=>CallToolResultSchema.parse(await client.callTool({name:'design_request_lock',arguments:{...args,...changes}}))
  }
  const fallback = await (await clientWithForm(false))()
  assert.equal(fallback.structuredContent?.status,'needs-reviewer')
  assert.doesNotMatch(JSON.stringify(fallback),/#pair=/)
  const ask = await clientWithForm(true)
  assert.ok((await ask({confirm:true})).isError)
  assert.ok((await ask({revisionId:'1a'})).isError)
  assert.equal(prompts,0)
  assert.equal((await ask()).structuredContent?.status,'declined')
  assert.equal((await p.call('task.get',{taskId})).lockedId,null)
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const page = await browser.newPage()
  const url = execFileSync(p.env.DESIGN_BIN,['url',taskId,'--review',slot.id,'--local'],{env:p.env,encoding:'utf8'}).trim()
  await page.goto(url)
  await page.getByRole('dialog',{name:'Lock 1a'}).waitFor({timeout:5000})
  assert.ok(!page.url().includes('confirmLock='))
  assert.equal((await p.call('task.get',{taskId})).lockedId,null)
  confirm=true
  replace=true
  assert.equal((await ask()).isError,true)
  assert.equal((await sdk.get(taskId)).lockedId,alternative.id)
  replace=false
  assert.equal((await ask()).structuredContent?.status,'locked')
  const after = await p.call('task.get',{taskId})
  assert.equal(after.lockedId,slot.id)
  assert.deepEqual(after.permissions,task.permissions)
  assert.equal(prompts,3)
  assert.equal((await ask()).structuredContent?.status,'locked')
  assert.equal(prompts,3)
})
