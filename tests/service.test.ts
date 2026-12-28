import '../adapters/hosts/fixtures/home.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pilot } from './fixture.ts'
import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { DesignClient } from '../sdk/client.ts'
import { connect, marker, message } from '../adapters/hosts/inbox.ts'
import { t3Destination, type Tools } from '../adapters/hosts/t3.ts'

test('AC03 · canvas questions get one durable reply and consume no alternatives or decisions', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const identity = {host:'pi',sessionId:'advice',marker:'design'}
  const task = await p.call('task.bind',{...identity,checkout:p.checkout,trusted:true})
  const taskId = task.id
  await p.ready(taskId)
  const {connectionId,claimId} = await p.call('host.connect',{...identity,taskId})
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(7500)
  await page.goto(task.url)
  await page.getByLabel('Number of variations').selectOption('ask')
  const text = 'Would two alternatives help, or is Current clear enough?'
  await page.getByLabel('Message to agent').fill(text)
  const saved = page.waitForResponse(r => r.url().endsWith('/api/feedback.submit'))
  await page.getByRole('button',{name:'Send message'}).click()
  const receipt = await (await saved).json()
  assert.equal(receipt.kind,'question')
  assert.equal(receipt.count,null)
  const {event} = await p.call('host.next',{taskId,connectionId})
  assert.equal(event.id,receipt.id)
  assert.match(message(task,event),/feedback\.reply/)
  assert.doesNotMatch(message(task,event),/round\.reserve/)
  const question = {taskId,requestId:receipt.requestId,text}
  await assert.rejects(p.call('feedback.submit',question),/already used/)
  const ids = {taskId,eventId:receipt.id,claimId}
  const answer = {...ids,text:'Keep Current. The label already fits on one line.'}
  await assert.rejects(p.call('round.reserve',ids),/discussion/)
  await assert.rejects(p.call('feedback.reply',{...answer,claimId:'expired'}),/expired host claim/)
  const replied = await p.call('feedback.reply',answer)
  assert.equal(replied.status,'acted')
  assert.deepEqual(replied.reply,{host:'pi',text:answer.text})
  assert.deepEqual(await p.call('feedback.reply',answer),replied)
  await assert.rejects(p.call('feedback.reply',{...ids,text:'Different'}),/different reply/)
  assert.equal((await p.call('host.next',{taskId,connectionId})).event,null)
  await page.getByText(answer.text,{exact:true}).waitFor()
  await page.reload()
  await page.getByText(answer.text,{exact:true}).waitFor()
  await page.close()
  p.stop()
  const after = await p.call('task.get',{taskId})
  assert.equal(after.events.length,1)
  assert.deepEqual(after.events[0].reply,replied.reply)
  assert.equal(after.revisions.length,1)
  assert.equal(after.decision,task.decision)
  assert.equal(after.lockedId,task.lockedId)
  assert.deepEqual(after.automation.usage,task.automation.usage)
})

test('AC63 · a delayed agent and a retry see the comparison that accompanied the feedback', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const identity = {host:'pi',sessionId:'screen-review',marker:'screen'}
  const {id:taskId} = await p.call('task.bind',{...identity,checkout:p.checkout,trusted:true})
  const current = await p.ready(taskId)
  const original = {view:'screen',step:'approval',width:390,height:640,theme:'dark'}
  await p.call('comparison.set',{taskId,...original})
  const request = {taskId,requestId:'review-step',revisionId:current.id,text:'Keep this header',
    references:[{revisionId:current.id,region:'header',role:'constraint'}]}
  const saved = await p.call('feedback.submit',request)
  assert.equal(saved.references[0].step,'approval')
  assert.equal(saved.requestHash,undefined)
  await p.call('comparison.set',{taskId,view:'component',step:'',width:1280,theme:'light'})
  await p.stop()
  assert.deepEqual(await p.call('feedback.submit',request),saved)
  for (const changed of [{references:[]},{reserveChoice:true},{count:2}]) {
    await assert.rejects(p.call('feedback.submit',{...request,...changed}),/already used/)
  }
  const {connectionId} = await p.call('host.connect',{...identity,taskId})
  const {event} = await p.call('host.next',{taskId,connectionId})
  assert.equal(event.id,saved.id)
  assert.equal(event.view,'screen')
  assert.partialDeepStrictEqual(event.comparison,{step:'approval',width:390,height:640,theme:'dark'})
  assert.equal(event.references[0].evidenceKind,'unavailable')
  assert.equal(event.references[0].imagePath,undefined)
  assert.equal(event.authority.reserved,false)
  assert.equal((await p.call('task.get',{taskId})).events.length,1)
})

test('task isolation, authorization, duplicate delivery, interrupted builds and restore', {timeout:60_000}, async t=>{
  const p=pilot()
  t.after(()=>p.cleanup())
  const {checkout,call}=p
  const startup=await Promise.all([call('service.status'),call('service.status')])
  assert.equal(startup[0].pid,startup[1].pid)
  await assert.rejects(call('task.bind',{checkout}),/trust/)
  const identity={host:'pi',sessionId:'session-a',marker:'bound-a'}
  const a=await call('task.bind',{checkout,trusted:true,...identity,policy:'verified',delegate:true})
  const b=await call('task.bind',{checkout,trusted:true,delegate:true})
  const taskId=a.id
  assert.equal(a.decision,'reviewer')
  assert.equal(b.decision,'agent')
  assert.deepEqual(a.permissions,b.permissions)
  const url = new URL(a.url)
  const exchange=async()=>fetch(url.origin+'/api/workspace.pair',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({code:url.hash.split('=')[1]})})
  const {token}=await (await exchange()).json()
  assert.equal((await exchange()).ok,false)
  const sdk=new DesignClient(url.origin,token)
  assert.deepEqual((await sdk.tasks()).map(t=>t.id),[taskId])
  await assert.rejects(sdk.get(b.id),/another task/)
  await assert.rejects(sdk.call('preview.build',{taskId}),/unavailable/)
  assert.equal((await sdk.decide(taskId,'agent')).delegation,'user')
  await sdk.decide(taskId,'reviewer')
  await assert.rejects(call('decision.set',{taskId,decision:'agent'}),/reserved/)
  await assert.rejects(call('patch.apply',{taskId}),/Unknown operation/)
  const current=await p.ready(taskId)
  const other=await p.ready(b.id)
  assert.notEqual(new URL(current.url).origin,new URL(other.url).origin)
  const observation=await call('observation.record',{taskId,revisionId:current.id})
  assert.equal(observation.kind,'unavailable')
  const feedback={taskId,revisionId:current.id,observationId:observation.id,requestId:'same',text:'Make the heading compact'}
  await assert.rejects(call('feedback.submit',{...feedback,observationId:other.observations[0].id}),/Observation/)
  const event=await sdk.submit(taskId,feedback)
  assert.equal(event.status,'saved')
  // Simulate process loss exactly after durable receipt and before host dispatch.
  process.kill(startup[0].pid,'SIGKILL')
  await delay(150)
  assert.equal((await call('feedback.submit',feedback)).id,event.id)
  await assert.rejects(call('feedback.submit',{...feedback,text:'different'}),/already used/)
  await assert.rejects(call('host.connect',{...identity,taskId,marker:'wrong'}),/mismatch/)
  const connect={...identity,taskId}
  const {connectionId}=await call('host.connect',connect)
  await assert.rejects(call('host.connect',{...connect,ifDisconnected:true}),/host connection is active/)
  const live={taskId,connectionId}
  const first=(await call('host.next',live)).event
  assert.equal(first.evidenceKind,'unavailable')
  assert.equal(first.authority.reserved,true)
  assert.equal(first.authority.decision,'reviewer')
  assert.deepEqual(first.authority.permissions,a.permissions)
  assert.equal((await call('host.next',live)).event.id,event.id)
  await call('host.disconnect',live)
  await assert.rejects(call('host.next',live),/Inactive/)
  assert.equal((await call('task.get',{taskId})).events[0].status,'saved')
  const reclaim = async () => {
    const {connectionId,claimId}=await call('host.connect',connect)
    const listener={taskId,connectionId}
    const next=(await call('host.next',listener)).event
    assert.equal(next.id,event.id)
    assert.equal(next.claimId,claimId)
    await call('host.received',{...listener,eventId:event.id})
    assert.equal((await call('host.next',listener)).event,null)
    return claimId
  }
  // An acknowledgment alone is not a result. A new listener must resume
  // work that was interrupted before the agent could reserve its round.
  const oldClaim=await reclaim()
  let claimId=await reclaim()
  assert.notEqual(claimId,oldClaim)
  await assert.rejects(call('round.reserve',{taskId,eventId:event.id,claimId:oldClaim}),/expired host claim/)
  const reserve=()=>call('round.reserve',{taskId,eventId:event.id,claimId})
  const [r,duplicate]=await Promise.all([reserve(),reserve()])
  assert.equal(r.id,duplicate.id)
  assert.equal(r.label,'1a')
  const build={taskId,revisionId:r.id,claimId}
  await assert.rejects(call('preview.build',{...build,claimId:oldClaim}),/expired host claim/)
  const heading=join(r.dir,'picker.txt')
  writeFileSync(heading,'wait')
  const cancelled=assert.rejects(call('preview.build',build))
  for(let i=0;i<100;i++){
    const rev = (await call('task.get',{taskId})).revisions[1]
    if (rev.attempt && existsSync(join(p.env.DESIGN_HOME,'jobs',rev.attempt,'site','iframe.html'))) break
    await delay(50)
  }
  assert.equal((await call('job.cancel',build)).status,'interrupted')
  await cancelled
  writeFileSync(heading,'new heading')
  const done=await call('preview.build',build)
  assert.equal(done.status,'pending')
  assert.equal(done.buildComplete,true)
  assert.equal(done.nextAction,'review.record')
  assert.equal((await call('task.get',{taskId})).revisions[1].url,undefined)
  // Recover a lost build response on a replacement connection. Its predecessor
  // must not be able to publish after the new session takes over.
  claimId=await reclaim()
  const pending=await reserve()
  assert.equal(pending.id,r.id)
  assert.equal(pending.imagePath,done.imagePath)
  assert.equal(pending.nextAction,done.nextAction)
  assert.equal(pending.buildComplete,true)
  assert.equal((await call('task.get',{taskId})).revisions[1].nextAction,'review.record')
  assert.equal(pending.observationId,done.observationId)
  assert.equal(pending.diffPath,done.diffPath)
  assert.equal(pending.dir,undefined)
  const review={...build,claimId,observationId:done.observationId,note:'Fixture assertion only'}
  await assert.rejects(call('review.record',{...review,claimId:build.claimId}),/expired host claim/)
  await assert.rejects(call('review.record',{...review,observationId:observation.id}),/Unknown observation/)
  const image=readFileSync(done.imagePath)
  rmSync(done.imagePath)
  await assert.rejects(call('review.record',review),/Missing evidence/)
  writeFileSync(done.imagePath,image)
  await call('review.record',review)
  await call('review.record',review)
  const result=await call('task.get',{taskId})
  assert.equal(result.events.length,1)
  assert.equal(result.events[0].status,'acted')
  assert.equal(result.events[0].resultId,r.id)
  assert.equal((await call('task.get',{taskId:b.id})).events.length,0)
  assert.equal(readFileSync(join(checkout,'picker.txt'),'utf8'),'current')
  assert.match(readFileSync(done.diffPath,'utf8'),/diff --git a\/picker.txt b\/picker.txt/)
  const backup=join(p.state,'backup')
  await call('service.backup',{path:backup})
  p.stop()
  p.env.DESIGN_HOME=backup
  await assert.rejects(reserve(),/expired host claim/)
  const recoveredHost=await call('host.connect',connect)
  claimId=recoveredHost.claimId
  assert.equal((await call('host.next',{taskId,connectionId:recoveredHost.connectionId})).event,null)
  assert.equal((await reserve()).id,r.id)
  const restored=await call('task.get',{taskId})
  const path=join(backup,'jobs',restored.revisions[1].attempt,'site','iframe.html')
  assert.match(readFileSync(path,'utf8'),/new heading/)
  const recovered=await call('evidence.read',review)
  assert.deepEqual(readFileSync(recovered.imagePath),image)
  rmSync(recovered.imagePath)
  await assert.rejects(call('evidence.read',review),/Missing evidence/)
  assert.equal((await call('task.get',{taskId})).revisions[1].observations[0].kind,'unavailable')
})

test('T3 bridge holds a question, survives service restart and resumes one unfinished result', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const { checkout, call } = p
  const task = await call('task.bind', {
    checkout, trusted: true, host: 't3', sessionId: 'original', marker: 'design-task', mode: 'persistent',
  })
  const taskId = task.id
  const read = () => call('task.get', { taskId })
  const current = await p.ready(taskId)
  const event = await call('feedback.submit', {
    taskId, requestId: 'brief', text: 'Change the heading', revisionId: current.id,
    observationId: current.observations[0].id,
  })
  const thread = {
    threadId: 'original', projectId: 'project', providerInstanceId: 'codex',
    worktreePath: null, archived: false, pendingRequestCount: 1, status: 'waiting',
  }
  const messages = [marker(task)]
  const tools: Tools = async <T>(name: string, input: object) => {
    if (name === 't3_project_read') return { id: 'project', workspaceRoot: checkout } as T
    const args = input as { threadId: string; mode: string; message: string }
    assert.equal(args.threadId, 'original')
    if (name === 't3_thread_read') return {
      thread, items: messages.map(text => ({
        text, type: 'user_message', sourceThreadId: 'original', visibility: 'local', status: 'completed',
      })),
    } as T
    assert.equal(name, 't3_thread_send')
    assert.equal(args.mode, 'queue')
    messages.push(args.message)
    return { delivery: 'queued', threadId: 'original' } as T
  }
  const listen = () => connect(task, t3Destination(task, 'env', 'project', tools), call)
  const inbox = await listen()
  await inbox.poll()
  assert.equal(messages.length, 1)
  thread.pendingRequestCount = 0
  thread.status = 'running'
  await inbox.poll()
  assert.equal((await read()).events[0].status, 'saved')
  // The host got the message. Lose the service before it records the receipt.
  p.stop()
  await inbox.poll()
  await inbox.poll()
  assert.equal(messages.length, 2)
  assert.equal((await read()).events[0].status, 'received')
  const reservation = () => JSON.parse(messages.at(-1)!.match(/ call round\.reserve '(.+)'$/m)![1])
  const original = reservation()
  assert.equal(original.eventId, event.id)
  const draft = await call('round.reserve', original)
  await inbox.close()
  const resumed = await listen()
  await resumed.poll()
  await resumed.poll()
  assert.equal(messages.length, 3)
  assert.notEqual(reservation().claimId, original.claimId)
  await assert.rejects(call('round.reserve', original), /expired host claim/)
  assert.equal((await call('round.reserve', reservation())).id, draft.id)
  assert.equal((await read()).revisions.length, 2)
  await resumed.close()
})


test('T4 · a committed correction reaches the original listener after a crash without resubmission', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const { call, checkout } = p
  const task = await call('task.bind', {
    checkout, trusted: true, host: 'pi', sessionId: 'original', marker: 'picker',
    mode: 'persistent', brief: 'Clarify the locked model',
  })
  const taskId = task.id
  await p.ready(taskId)
  const delivered: Array<{ id: string; claimId?: string }> = []
  const inbox = await connect(task, {
    async check() {},
    async deliver(event) { delivered.push(event); return true },
  }, call)
  try {
    async function respond(index: number, label: string, heading: string) {
      const { id: eventId, claimId } = delivered[index]
      const request = { taskId, eventId, claimId }
      const draft = await call('round.reserve', request)
      assert.equal(draft.label, label)
      assert.equal((await call('round.reserve', request)).id, draft.id)
      writeFileSync(join(draft.dir, 'picker.txt'), heading)
      const build = { taskId, revisionId: draft.id, claimId }
      const preview = await call('preview.build', build)
      const review = { ...build, observationId: preview.observationId, note: 'Fixture review' }
      await call('review.record', review)
      return { revisionId: draft.id, observationId: preview.observationId }
    }
    await inbox.poll()
    const first = await respond(0, '1a', 'Model locked for this chat')
    const { pid } = await call('service.status')
    const feedback = await call('feedback.submit', {
      taskId, ...first, requestId: 'correction', text: 'Shorten the heading',
    })
    // No listener poll between commit and crash. Only the original listener restarts delivery.
    process.kill(pid, 'SIGKILL')
    const errors: string[] = []
    inbox.start(err => errors.push(err), 100)
    for (let i = 0; i < 100 && delivered.length === 1; i++) await delay(50)
    assert.deepEqual(delivered.map(e => e.id), [task.events[0].id, feedback.id], errors.join('\n'))
    assert.equal(delivered[1].claimId, delivered[0].claimId)
    assert.notEqual((await call('service.status')).pid, pid)
    const second = await respond(1, '2a', 'Model locked')
    const result = await call('task.get', { taskId })
    assert.deepEqual(result.revisions.map((r: { label: string }) => r.label), ['Current', '1a', '2a'])
    assert.equal(result.events.length, 2)
    assert.equal(result.events[1].id, feedback.id)
    assert.equal(result.events[1].resultId, second.revisionId)
    assert.equal(result.events[1].status, 'acted')
    assert.equal(delivered.length, 2)
  } finally {
    await inbox.close()
  }
})

test('AC23 · losing the marker releases the connection and keeps the original feedback for verified recovery', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const { call, checkout } = p
  const task = await call('task.bind', {
    checkout, trusted: true, host: 't3', sessionId: 'original', marker: 'picker', mode: 'persistent',
  })
  const taskId = task.id
  const read = () => call('task.get', { taskId })
  const current = await p.ready(taskId)
  let marked = true, offline = false
  const sent: string[] = []
  const tools: Tools = async <T>(name: string, input: object) => {
    if (offline) throw new Error('Host unavailable')
    if (name === 't3_project_read') return { id: 'p', workspaceRoot: checkout } as T
    const thread = { threadId: 'original', projectId: 'p', providerInstanceId: 'codex', pendingRequestCount: 0 }
    const args = input as { threadId: string; message: string }
    assert.equal(args.threadId, thread.threadId)
    if (name === 't3_thread_read') return {
      thread, items: (marked ? [marker(task), ...sent] : []).map(text => ({
        text, type: 'user_message', sourceThreadId: thread.threadId, visibility: 'local', status: 'completed',
      })),
    } as T
    assert.equal(name, 't3_thread_send')
    sent.push(args.message)
    return { delivery: 'queued', threadId: thread.threadId } as T
  }
  const listen = () => connect(task, t3Destination(task, 'env', 'p', tools), call)
  const inbox = await listen()
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  await page.goto(task.url)
  const reconnect = page.getByRole('button', { name: 'original T3 thread' })
  const e = await call('feedback.submit', {
    taskId, revisionId: current.id, requestId: 'change', text: 'Change the heading',
  })
  offline = true
  await assert.rejects(inbox.poll(), /unavailable/)
  assert.equal((await read()).connected, true)
  offline = false
  marked = false
  await assert.rejects(inbox.poll(), /marker/)
  assert.equal(inbox.closed, true)
  assert.equal((await read()).connected, false)
  assert.equal((await read()).nextAction, 'host.reconnect')
  await reconnect.click()
  await page.getByText('original', { exact: true }).waitFor()
  await page.getByText('Saved', { exact: true }).waitFor()
  await assert.rejects(listen(), /marker/)
  assert.equal((await read()).events[0].status, 'saved')
  assert.equal(sent.length, 0)
  marked = true
  const resumed = await listen()
  await resumed.poll()
  await resumed.poll()
  await resumed.poll()
  assert.equal(sent.length, 1)
  assert.ok(sent[0].includes(e.id))
  assert.equal((await read()).events[0].status, 'received')
  assert.equal((await read()).nextAction, undefined)
  await page.getByText('Received', { exact: true }).waitFor()
  assert.equal(await reconnect.count(), 0)
  await resumed.close()
})

test('AC02 · correct a hidden slot and recheck both views before reveal', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const {call,checkout} = p
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  writeFileSync(join(checkout,'index.html'),'<button>Original</button>')
  const host = {host:'pi',sessionId:'correction',marker:'bound'}
  const {id:taskId,events} = await call('task.bind',{...host,checkout,trusted:true,
    story:'auto',brief:'Try two designs',baseline:false,count:2})
  const {claimId} = await call('host.connect',{...host,taskId})
  const reserve = () => call('round.reserve',{taskId,claimId,eventId:events[0].id,requireScreen:true})
  const [first,second] = (await reserve()).slots
  const ref = {taskId,claimId,revisionId:second.id}
  const original = join(second.dir,'index.html')
  writeFileSync(original,'<button>Clipped</button>')
  const before = await call('preview.build',ref)
  await call('review.record',{...ref,observationId:before.observationId,note:'Component fits'})
  writeFileSync(original,'<button>Stray edit</button>')
  const fail = {...ref,view:'screen',observationId:before.screenObservationId,passed:false,note:'Clipped on phone'}
  await assert.rejects(call('review.record',{...fail,claimId:'obsolete'}),/expired host claim/i)
  assert.equal((await call('review.record',fail)).nextAction,'round.reserve')
  const hidden = await call('task.get',{taskId})
  assert.equal(hidden.revisions[2].url,undefined)
  assert.equal(hidden.revisions[2].error,fail.note)
  assert.equal(hidden.events[0].status,'received')
  const [same,fix] = (await reserve()).slots
  assert.equal(same.id,first.id)
  assert.equal(fix.id,second.id)
  assert.notEqual(fix.dir,second.dir)
  assert.equal(readFileSync(join(fix.dir,'index.html'),'utf8'),'<button>Clipped</button>')
  writeFileSync(join(fix.dir,'index.html'),'<button>Fits</button>')
  const after = await call('preview.build',ref)
  await assert.rejects(call('review.record',fail),/current attempt/)
  const screen = await call('review.record',{...ref,view:'screen',observationId:after.screenObservationId,note:'Fits on phone'})
  assert.equal(screen.status,'pending')
  assert.equal(screen.view,'component')
  const accepted = await call('review.record',{...ref,observationId:after.observationId,note:'Fits in isolation too'})
  assert.equal(accepted.status,'ready')
  await assert.rejects(call('review.record',{...fail,observationId:after.screenObservationId}),/unrevealed/)
  const final = await call('task.get',{taskId})
  assert.equal(final.revisions.length,3)
  assert.equal(final.revisions[2].label,'1b')
  assert.equal(final.revisions[2].url,after.url)
  assert.equal(final.automation.usage.alternatives,2)
  await assert.rejects(call('feedback.submit',{...ref,requestId:'old',text:'Keep this',
    observationId:before.observationId}),/Observation/)
})
