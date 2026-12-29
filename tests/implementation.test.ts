import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DesignClient } from '../sdk/client.ts'
import { pilot } from './fixture.ts'
import { assertion, labelCheck } from './implementation-fixture.ts'

async function approved(t:TestContext, kind = 'component', bound = false) {
  const p = pilot()
  t.after(() => p.cleanup())
  const {checkout} = p
  const host = {host:'pi',sessionId:'fixture',marker:'bound'}
  const adapter = p.env.DESIGN_STORYBOOK_ADAPTER
  writeFileSync(adapter,readFileSync(adapter,'utf8').replace("path:'/iframe.html?id=pilot'",
    "path:'/iframe.html?id=pilot',screenPath:'/iframe.html?id=screen',simulated:true"))
  const task = await p.call('task.bind',{checkout,trusted:true,delegate:true,brief:'Show the effort alongside the model',...bound && host})
  const taskId = task.id
  await p.ready(taskId)
  const connect = () => p.call('host.connect',{...host,taskId})
  const listener = bound ? await connect() : undefined
  const call = (op:string,input:object) => p.call(op,{claimId:listener?.claimId,...input})
  const slot = await call('round.reserve',{taskId,eventId:task.events[0].id})
  const ref = {taskId,revisionId:slot.id}
  const review = async (id:string, editorId?:string) => {
    const input = {taskId,revisionId:id}
    const built = await call('preview.build',{...input,editorId,rationale:'Reuse the picker presentation, test the actual effort label.'})
    await call('review.record',{...input,...built.reviewInput,screenPassed:true,note:'Both views show effort'})
  }
  writeFileSync(join(slot.dir,'picker.txt'),'Effort prototype')
  await review(slot.id)
  await call('direction.lock',ref)
  await call('state.inventory',{taskId,cases:[{id:'phone',title:'Phone',width:390,height:720}]})
  const request = {...ref,requestId:'show-effort',scope:{kind,paths:['picker.txt']},maxAttempts:2}
  await assert.rejects(call('implementation.request',request),/Phone/)
  const inspect = () => call('implementation.inspect',{taskId})
  const phone = async (revisionId:string) => {
    const input = {taskId,revisionId,caseId:'phone'}
    const {observationId} = await call('state.capture',input)
    await call('state.review',{...input,observationId,passed:true,note:'Effort legible at 390px'})
    return observationId
  }
  const observationId = await phone(slot.id)
  const original = await call('implementation.request',request)
  const editor = await call('implementation.reserve',request)
  const seal = async (candidate = editor, text = 'Model · Effort') => {
    writeFileSync(join(candidate.dir,'picker.txt'),text)
    await review(candidate.id,candidate.editorId)
    const board = await inspect()
    assert.equal(board.cases[0].status,'pending')
    assert.ok(!board.cases[0].observationId)
    await assert.rejects(call('state.review',{taskId,revisionId:candidate.id,caseId:'phone',observationId,note:'Reused'}),/observation|image/i)
    assert.notEqual(await phone(candidate.id),observationId)
  }
  const prepare = async (candidateId:string, checks:object[]) => {
    const target = {...ref,candidateId}
    const {planId} = await call('verification.plan',{...target,checks})
    const patch = await call('patch.prepare',{...target,planId})
    return {...target,patchId:patch.patchId,planId,checkIds:patch.checkIds}
  }
  const link = new URL(task.url)
  const pair = await fetch(link.origin+'/api/workspace.pair',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({code:link.hash.split('=')[1]})})
  const sdk = new DesignClient(link.origin,(await pair.json()).token)
  return {...p,call,connect,inspect,editor,original,observationId,request,taskId,seal,prepare,sdk}
}

test('A distinct implementation starts from Current, preserves the lock, enforces scope and repairs from its own source',async t=>{
  const {call,taskId,checkout,editor,request,original,inspect,observationId,seal,prepare,sdk} = await approved(t,'shared')
  const again = await call('implementation.request',request)
  assert.equal(again.eventId,original.eventId)
  await assert.rejects(call('implementation.request',{...request,maxAttempts:3}),/different inputs/)
  await assert.rejects(call('round.reserve',{taskId,eventId:original.eventId}),/verification|implement/i)
  assert.equal((await call('implementation.reserve',request)).editorId,editor.editorId)
  assert.equal(readFileSync(join(editor.dir,'picker.txt'),'utf8'),'current')
  const other = join(editor.dir,'unrelated.md')
  writeFileSync(other,'out of scope')
  await assert.rejects(call('preview.build',{taskId,revisionId:editor.id,editorId:editor.editorId,rationale:'Edit unrelated file'}),/unrelated.md/)
  rmSync(other)
  await seal(editor,'Effort missing model')
  const selection = await prepare(editor.id,[labelCheck('picker.txt','Model · Effort')])
  const failed = await call('patch.verify',selection)
  assert.equal(failed.checks.at(-1).status,'failed')
  const retry = {...request,candidateId:editor.id,retryId:'fix-label',note:'Name the model'}
  const fixed = await call('implementation.repair',retry)
  assert.notEqual(fixed.id,editor.id)
  assert.equal((await call('implementation.repair',retry)).editorId,fixed.editorId)
  assert.equal(readFileSync(join(fixed.dir,'picker.txt'),'utf8'),'Effort missing model')
  await seal(fixed)
  await assert.rejects(call('implementation.repair',{...retry,candidateId:fixed.id,retryId:'third'}),/budget/)
  const next = await prepare(fixed.id,[labelCheck('picker.txt','Model · Effort')])
  assert.notEqual(next.planId,selection.planId)
  const checked = await call('patch.verify',next)
  assert.match(checked.designDiff,/^-current$/m)
  assert.match(checked.designDiff,/^\+Model · Effort$/m)
  assert.doesNotMatch(checked.designDiff,/prototype|missing model/)
  assert.equal(checked.canApply,false)
  assert.match(checked.gaps.join(' '),/engineering review/)
  const verdict = {taskId,requestId:request.requestId,candidateId:fixed.id,note:'Picker keeps the model and effort together. Label test passed.',passed:true}
  await assert.rejects(call('implementation.review',verdict),/independent reviewer/)
  await assert.rejects(sdk.call('implementation.review',{...verdict,candidateId:editor.id}),/current candidate/)
  await sdk.call('implementation.review',verdict)
  assert.equal((await inspect()).status,'verified')
  assert.equal((await call('patch.inspect',next)).canApply,true)
  const current = await call('task.get',{taskId})
  assert.equal(current.lockedId,request.revisionId)
  assert.equal(current.cases[0].observationId,observationId)
  assert.deepEqual(current.events.filter((e:any)=>e.kind==='implement').map((e:any)=>e.status),['acted'])
  assert.equal(readFileSync(join(checkout,'picker.txt'),'utf8'),'current')
  const visible = await sdk.call<any>('implementation.inspect',{taskId})
  for(const field of ['privateFacts','brief','requirements','claim','runs']) assert.ok(!(field in visible))
  const design = await call('evidence.read',{taskId,revisionId:request.revisionId,observationId})
  const material = await call('reference.add',{taskId,title:'Phone reference',data:readFileSync(design.imagePath).toString('base64')})
  await call('reference.use',{taskId,id:material.id,revisionId:request.revisionId,note:'Original constraint'})
  await call('reference.use',{taskId,id:material.id,revisionId:fixed.id,note:'Implementation detail'})
  const {path} = await call('session.export',{taskId})
  const session = execFileSync('python3',['-I','-c',"import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).read('session.json').decode())",path],{encoding:'utf8'})
  assert.ok(session.includes(request.revisionId))
  assert.deepEqual(JSON.parse(session).materials[0].uses,[{revisionId:request.revisionId,note:'Original constraint'}])
  for(const id of [fixed.id,editor.id,original.eventId,next.patchId]) assert.ok(!session.includes(id))
  await call('state.inventory',{taskId,cases:[{id:'phone',title:'Phone',width:380,height:720}]})
  assert.equal((await inspect()).status,'stale')
  assert.equal((await call('patch.inspect',next)).canApply,false)
  await assert.rejects(sdk.call('patch.apply',{...next,confirm:true}))
})

async function until(check:()=>Promise<boolean>){
  for(let n=0;n<200;n++) {
    if(await check()) return
    await delay(50)
  }
  assert.fail('Timed out waiting for verification')
}

test('Duplicate background starts share one run, interrupted requirements survive restart and cancellation retires the candidate',async t=>{
  const {call,taskId,state,editor,request,inspect,seal,prepare,stop} = await approved(t)
  await seal()
  const gate = join(state,'slow')
  const ready = join(state,'running')
  const slow = assertion('Verify model text',`const fs=require('node:fs');require('node:assert/strict').match(fs.readFileSync("picker.txt","utf8"),/Model/);if(fs.existsSync(${JSON.stringify(gate)})){fs.writeFileSync(${JSON.stringify(ready)},"running");setTimeout(()=>{},30000)}`,'model')
  const selection = await prepare(editor.id,[labelCheck('picker.txt','Effort'),slow])
  assert.equal((await call('patch.verify',selection)).canApply,true)
  const before = await call('task.get',{taskId,ifCursor:''})
  writeFileSync(gate,'pause')
  const synchronous = assert.rejects(call('patch.verify',{...selection,checkIds:['model']}),/cancelled/)
  await until(async()=>existsSync(ready))
  const active = await inspect()
  assert.equal(active.status,'verifying')
  assert.notEqual(active.checks.find((r:any)=>r.id==='model').status,'passed')
  await call('patch.cancel',{...selection,runId:active.runId})
  await synchronous
  rmSync(ready)
  const input = {...selection,checkIds:['model'],background:true,runId:'rerun'}
  const [a,b] = await Promise.all([call('patch.verify',input),call('patch.verify',input)])
  assert.ok(a.runId)
  assert.equal(a.runId,b.runId)
  await until(async()=>existsSync(ready))
  const progress = await call('task.get',{taskId,ifCursor:before.cursor})
  assert.notEqual(progress.cursor,before.cursor)
  assert.equal(progress.implementation.status,'verifying')
  assert.equal((await call('patch.inspect',selection)).canApply,false)
  await assert.rejects(call('patch.verify',{...input,checkIds:['behavior']}),/different checks/)
  await call('patch.cancel',{...selection,runId:a.runId})
  await until(async()=> (await inspect()).status==='blocked')
  stop()
  const interrupted = await call('patch.inspect',selection)
  assert.equal(interrupted.canApply,false)
  assert.equal(interrupted.checks.find((r:any)=>r.id==='behavior').status,'passed')
  assert.equal(interrupted.checks.find((r:any)=>r.id==='model').status,'interrupted')
  rmSync(gate)
  const rerun = {...input,runId:'retry'}
  await call('patch.verify',rerun)
  await until(async()=> (await inspect()).status==='verified')
  assert.equal((await call('patch.verify',rerun)).canApply,true)
  await assert.rejects(call('patch.verify',input),/superseded/)
  rmSync(ready)
  writeFileSync(gate,'pause')
  await call('patch.verify',{...input,runId:'last'})
  await until(async()=>existsSync(ready))
  await call('implementation.cancel',request)
  assert.equal((await inspect()).status,'cancelled')
  await assert.rejects(call('implementation.reserve',request),/cancelled/)
  assert.equal((await call('patch.inspect',selection)).canApply,false)
})

test('A disconnected Pi session cannot change an implementation or exhaust the next listener',async t=>{
  const {call,connect,inspect,taskId,request,editor,original} = await approved(t,'component',true)
  const {claimId,connectionId} = await connect()
  for (const op of ['implementation.cancel','implementation.resume','implementation.reserve']) {
    await assert.rejects(call(op,request),/expired host claim/i)
  }
  const event=(await call('host.next',{taskId,connectionId})).event
  assert.equal(event.id,original.eventId)
  const replacement=await call('implementation.reserve',{...request,claimId})
  assert.equal(replacement.id,editor.id)
  assert.notEqual(replacement.editorId,editor.editorId)
  await call('implementation.cancel',{...request,claimId})
  const final={...request,requestId:'final',maxAttempts:1}
  await assert.rejects(call('implementation.request',final),/expired host claim/i)
  await call('implementation.request',{...final,claimId})
  const slot = await call('implementation.reserve',{...final,claimId})
  writeFileSync(join(slot.dir,'picker.txt'),'Effort clipped')
  const candidate={taskId,revisionId:slot.id,claimId}
  const built=await call('preview.build',{...candidate,editorId:slot.editorId,rationale:'Adjust the picker label'})
  await call('review.record',{...candidate,...built.reviewInput,passed:false,note:'Clipped on mobile'})
  await assert.rejects(call('implementation.resume',{...final,claimId}),/budget exhausted/)
  assert.equal((await inspect()).status,'blocked')
  assert.equal((await call('host.next',{taskId,connectionId})).event,null)
})

test('A rejected render is immutable. A scope expansion requires a reason and a new request',async t=>{
  const {call,taskId,editor,request,inspect} = await approved(t)
  const target = {taskId,revisionId:editor.id,editorId:editor.editorId,rationale:'Try the approved label'}
  writeFileSync(join(editor.dir,'picker.txt'),'Effort clipped')
  const built = await call('preview.build',target)
  const rejection = await call('review.record',{...target,...built.reviewInput,passed:false,note:'Clipped on mobile'})
  assert.equal(rejection.nextAction,'implementation.repair')
  assert.equal(rejection.correction,undefined)
  await assert.rejects(call('preview.build',target),/sealed/)
  const before = await inspect()
  assert.equal(before.status,'blocked')
  const resume = {...request,note:'Keep the full label at 390px'}
  const resumed = await call('implementation.resume',resume)
  assert.notEqual(resumed.eventId,before.eventId)
  assert.equal((await call('implementation.resume',resume)).eventId,resumed.eventId)
  assert.equal((await inspect()).repairNote,resume.note)
  const next = await call('implementation.repair',{...request,candidateId:editor.id,retryId:'phone',note:resume.note})
  assert.notEqual(next.id,editor.id)
  assert.equal(readFileSync(join(next.dir,'picker.txt'),'utf8'),'Effort clipped')
  assert.equal((await inspect()).previousAttempts[0].candidateId,editor.id)
  await call('implementation.cancel',request)
  const wider = {...request,requestId:'include-test',scope:{kind:'component',paths:['picker.txt','picker.test.mjs']}}
  await assert.rejects(call('implementation.request',wider),/broader write scope/)
  const scopeReason = 'The picker assertion needs its own regression test'
  const replacement = await call('implementation.request',{...wider,scopeReason})
  assert.equal(replacement.brief.scopeChange.reason,scopeReason)
  assert.ok(replacement.brief.scopeChange.previousScopeDigest)
  assert.equal((await call('implementation.inspect',request)).status,'cancelled')
  await assert.rejects(call('implementation.reserve',request),/stale/)
})

test('An agent that stops leaves its question on the open implementation, and the reviewer answers it or widens the scope',async t=>{
  const {call,connect,inspect,taskId,request,original,editor,sdk} = await approved(t,'component',true)
  const saved = async () => (await sdk.get(taskId)).events.filter(e=>e.kind==='implement')
  const report = {taskId,eventId:original.eventId,text:'The project has no test.'}
  await call('feedback.reply',report)
  const text = 'The project has no test. May I add picker.test.mjs?'
  const receipt = await call('feedback.reply',{...report,text})
  assert.equal(receipt.status,'received')
  assert.deepEqual((await saved())[0].reply,{host:'pi',text})
  assert.equal((await inspect()).status,'implementing')
  await assert.rejects(sdk.call('feedback.reply',{...report,text:'Not the agent'}))

  // The answer starts a new turn on the same request and draft.
  const note = 'Not yet. Check the label in the browser first.'
  const answered = await sdk.resumeImplementation(taskId,request.requestId,note)
  assert.equal(answered.status,'queued')
  assert.equal(answered.candidateId,editor.id)
  await sdk.resumeImplementation(taskId,request.requestId,note)
  const [first,second,...more] = await saved()
  assert.equal(more.length,0)
  assert.equal(first.status,'acted')
  assert.equal(first.reply?.text,text)
  assert.equal(second.status,'saved')
  assert.equal(second.reply,undefined)
  const {claimId,connectionId} = await connect()
  const {event} = await call('host.next',{taskId,connectionId})
  assert.equal(event.id,second.id)
  assert.equal(event.statusNote,note)
  await assert.rejects(call('feedback.reply',{...report,claimId}),/replaced/)
  const again = await call('implementation.reserve',{...request,claimId})
  assert.equal(again.id,editor.id)

  // More files need a new request. The question stays with the old one.
  const stopped = {taskId,claimId,eventId:second.id,text:'The browser check passed. I still need picker.test.mjs.'}
  await call('feedback.reply',stopped)
  await sdk.cancelImplementation(taskId,request.requestId)
  await assert.rejects(call('feedback.reply',{...stopped,text:'Too late'}),/cancelled/)
  await sdk.requestImplementation(taskId,{revisionId:request.revisionId,requestId:'with-test',
    scope:{kind:'component',paths:['picker.txt','picker.test.mjs']},scopeReason:'The label needs a test'})
  const events = await saved()
  assert.deepEqual(events.map(e=>[e.status,e.reply?.text]),[['acted',text],['acted',stopped.text],['saved',undefined]])
  assert.equal((await call('host.next',{taskId,connectionId})).event.id,events[2].id)
})

test('A later story-only restriction retires a verified production patch, a discussion does not',async t=>{
  const {call,taskId,editor,request,inspect,seal,prepare,sdk} = await approved(t)
  await seal()
  const selection = await prepare(editor.id,[labelCheck('picker.txt','Effort')])
  assert.equal((await call('patch.verify',selection)).canApply,true)
  await call('feedback.submit',{taskId,requestId:'ask',ask:true,text:'Could this be Storybook only?'})
  assert.equal((await inspect()).status,'verified')
  await call('feedback.submit',{taskId,requestId:'restrict',text:'Keep this Storybook only.'})
  assert.equal((await inspect()).status,'stale')
  assert.equal((await call('patch.inspect',selection)).canApply,false)
  await assert.rejects(sdk.call('patch.apply',{...selection,confirm:true}))
  await assert.rejects(call('implementation.request',{...request,requestId:'again'}),/stories only/)
})

test('A failed required case after patch verification stays blocked and can be sent for repair',async t=>{
  const {call,taskId,editor,request,inspect,seal,prepare,sdk} = await approved(t)
  await seal()
  const selection = await prepare(editor.id,[labelCheck('picker.txt','Effort')])
  assert.equal((await call('patch.verify',selection)).canApply,true)
  const {observationId} = (await inspect()).cases[0]
  await sdk.call('state.review',{taskId,revisionId:editor.id,caseId:'phone',observationId,
    passed:false,note:'The model name clips at phone width'})
  assert.equal((await call('patch.inspect',selection)).canApply,false)
  const failed = await inspect()
  assert.equal(failed.status,'blocked')
  assert.equal(failed.cases[0].status,'failed')
  assert.equal((await call('implementation.resume',request)).status,'queued')
})

test('The time limit does not run while an agent waits for an answer',async t=>{
  const {call,taskId,editor,request,original,inspect,env,stop} = await approved(t)
  const report = {taskId,eventId:original.eventId,text:'Which label is correct?'}
  await call('feedback.reply',report)
  const {pausedAtMs,deadlineMs} = await inspect()
  const left = deadlineMs - pausedAtMs
  assert.ok(left > 0)
  // Move the question into the past, as if nobody answered for two hours.
  const wait = async () => {
    stop()
    execFileSync('python3',['-I','-c',`
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    for key in ('pausedAtMs','deadlineMs'):
        path='$.implementation.'+key
        db.execute("UPDATE tasks SET state=json_set(state,?,json_extract(state,?)-7200000) WHERE id=?",(path,path,sys.argv[2]))
`,join(env.DESIGN_HOME,'design.sqlite'),taskId])
    const waiting = await inspect()
    assert.equal(waiting.status,'implementing')
    assert.ok(waiting.deadlineMs < Date.now())
    return waiting
  }
  // Only the time before the question counts.
  const running = async (before:number) => {
    const now = await inspect()
    assert.equal(now.pausedAtMs,undefined)
    assert.ok(now.deadlineMs - Date.now() <= before)
    assert.ok(now.deadlineMs - Date.now() > before - 60_000)
    return now
  }
  await wait()
  // A second report about the same stop does not restart the wait.
  const {pausedAtMs:since} = await inspect()
  await call('feedback.reply',{...report,text:'Which of the two labels is correct?'})
  assert.equal((await inspect()).pausedAtMs,since)
  // The agent can also get its answer elsewhere and go on.
  await call('implementation.reserve',request)
  await running(left)
  await call('feedback.reply',report)
  const again = await wait()
  const url = new URL((await call('workspace.url',{taskId})).url)
  const pair = await fetch(url.origin+'/api/workspace.pair',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({code:url.hash.split('=')[1]})})
  const reviewer = new DesignClient(url.origin,(await pair.json()).token)
  await reviewer.resumeImplementation(taskId,request.requestId,'The short one.')
  const resumed = await running(again.deadlineMs - again.pausedAtMs)
  assert.equal(resumed.status,'queued')
  writeFileSync(join(editor.dir,'picker.txt'),'Effort')
  const built = await call('preview.build',{taskId,revisionId:editor.id,editorId:editor.editorId,rationale:'Use the short label'})
  assert.equal(built.status,'pending')
})

test('The implementation deadline closes existing editors and prevents a late build',async t=>{
  const {call,taskId,editor,request,inspect,env,stop} = await approved(t)
  writeFileSync(join(editor.dir,'picker.txt'),'Effort')
  // Advance the persisted deadline without sleeping for the one-minute minimum.
  stop()
  execFileSync('python3',['-I','-c',`
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("UPDATE tasks SET state=json_set(state,'$.implementation.deadlineMs',1) WHERE id=?",(sys.argv[2],))
`,join(env.DESIGN_HOME,'design.sqlite'),taskId])
  const expired=await inspect()
  assert.equal(expired.status,'blocked')
  assert.match(expired.gaps.join(' '),/time budget exhausted/)
  await assert.rejects(call('implementation.reserve',request),/time budget exhausted/)
  await assert.rejects(call('preview.build',{taskId,revisionId:editor.id,editorId:editor.editorId,
    rationale:'Add effort'}),/time budget exhausted/)
  await call('implementation.cancel',request)
  assert.equal((await inspect()).status,'cancelled')
})

test('A changed checkout discards a late check result even after the working files are restored',async t=>{
  const {call,editor,state,checkout,seal,prepare,inspect} = await approved(t)
  await seal()
  const ready = join(state,'assertion')
  const finish = join(state,'finish')
  const pause = assertion('Verify the changed picker while the checkout moves',`
    const fs=require('node:fs')
    require('node:assert/strict').match(fs.readFileSync("picker.txt","utf8"),/Effort/)
    fs.writeFileSync(${JSON.stringify(ready)},"start")
    const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(finish)}))clearInterval(timer)},25)`)
  const selection = await prepare(editor.id,[pause])
  await call('patch.verify',{...selection,background:true,runId:'drift'})
  await until(async()=>existsSync(ready))
  const file=join(checkout,'picker.txt')
  writeFileSync(file,'another change')
  writeFileSync(finish,'release')
  await until(async()=> (await inspect()).status==='blocked')
  assert.equal((await call('patch.inspect',selection)).canApply,false)
  writeFileSync(file,'current')
  const restored = await call('patch.inspect',selection)
  assert.equal(restored.canApply,false)
  assert.equal(restored.checks.at(-1).status,'interrupted')
})
