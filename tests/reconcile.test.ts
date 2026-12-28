import { adopt, labelCheck } from './implementation-fixture.ts'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test, type TestContext} from 'node:test'
import {chromium} from 'playwright'
import {DesignClient, type Patch} from '../sdk/client.ts'
import {pilot} from './fixture.ts'

async function paired(link:string) {
  const url = new URL(link)
  const result = await fetch(url.origin + '/api/workspace.pair',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({code:url.hash.split('=')[1]})})
  assert.ok(result.ok)
  return new DesignClient(url.origin,(await result.json()).token)
}

const compact='@media(max-width:480px){button{width:150px;white-space:nowrap;overflow:hidden}}'
const fullName='Fable Research Laboratories'

async function parallel(t:TestContext,delivery:string,ownerAlternatives=10,layout=false) {
  const p=pilot()
  t.after(()=>p.cleanup())
  const {checkout,call}=p
  const second=mkdtempSync(join(tmpdir(),'design-contributor-'))
  t.after(()=>rmSync(second,{recursive:true,force:true}))
  execFileSync('git',['clone','--quiet','--no-local',checkout,second])
  writeFileSync(join(second,'unrelated.txt'),'owned by contributor')
  writeFileSync(p.env.DESIGN_STORYBOOK_ADAPTER,`
    import {existsSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs'
    const [source,site]=process.argv.slice(2)
    mkdirSync(site)
    const body=readFileSync(source+'/picker.txt','utf8')
    const css=existsSync(source+'/picker.css')?readFileSync(source+'/picker.css','utf8'):''
    writeFileSync(site+'/iframe.html','<style>button{font:16px/22px sans-serif}'+css+'</style><main id="storybook-root"><button>'+body+'</button></main>')
    console.log(JSON.stringify({path:'/iframe.html?id=picker',screenPath:'/iframe.html?id=composer'}))
  `)
  const start=(dir:string,name:string,delivery:string)=>call('task.bind',{
    checkout:dir,trusted:true,name,feature:'picker',delegate:true,brief:name,options:{delivery},
    limits:{alternatives:dir===checkout?ownerAlternatives:10}
  })
  const [a,b]=await Promise.all([start(checkout,'Compact header','owner'),start(second,'Long provider name',delivery)])
  await Promise.all([p.ready(a.id),p.ready(b.id)])
  async function build(taskId:string,eventId:string,body:string|null,css?:string) {
    const draft=await call('round.reserve',{taskId,eventId,requireScreen:true})
    if(body!==null)writeFileSync(join(draft.dir,'picker.txt'),body)
    if(css)writeFileSync(join(draft.dir,'picker.css'),css)
    const ref={taskId,revisionId:draft.id}
    const preview=await call('preview.build',ref)
    assert.ok(readFileSync(preview.imagePath).byteLength>100)
    assert.ok(readFileSync(preview.screenImagePath).byteLength>100)
    await call('review.record',{...ref,observationId:preview.observationId,
      screenObservationId:preview.screenObservationId,note:'Synthetic component and screen for workflow verification'})
    return ref
  }
  const [left,right]=await Promise.all([
    build(a.id,a.events[0].id,layout?null:'compact',layout?compact:undefined),
    build(b.id,b.events[0].id,layout?fullName:'long provider')
  ])
  await Promise.all([call('direction.lock',left),call('direction.lock',right)])
  return {a,b,left,right,build,checkout,second,call,p,
    proposal:{taskId:a.id,otherTaskId:b.id,requestId:'combine'}}
}

test('AC29, AC31, AC70 · cross-task preference, matched review, single owner and supersession',async t=>{
  const {a,b,left,right,build,checkout,second,call,p,proposal}=await parallel(t,'contributor')
  const borrow={taskId:b.id,otherTaskId:a.id,revisionId:left.revisionId,
    region:'header',text:'Keep the header of 1a from Compact header',requestId:'borrow'}
  const event=await call('feature.borrow',borrow)
  assert.equal((await call('feature.borrow',borrow)).id,event.id)
  assert.equal(event.references[0].revisionId,left.revisionId)
  assert.equal(event.references[0].taskId,a.id)
  assert.equal(event.references[0].region,'header')
  assert.equal(event.revisionId,right.revisionId)
  await assert.rejects(call('feature.borrow',{...borrow,view:'screen',
    requestId:'wrong-view',observationId:event.references[0].observationId}),/different view/)
  const local=await call('feedback.submit',{taskId:b.id,text:'Keep the header of 1a',requestId:'local'})
  assert.equal(local.references[0].revisionId,right.revisionId)
  const pending=await call('patch.prepare',right)
  const competing=await call('feature.inspect',{taskId:a.id})
  assert.equal(competing.needsReconciliation,true)
  assert.equal(competing.active,null)
  const suggested=await call('reconciliation.propose',proposal)
  assert.equal(suggested.ownerId,a.id)
  assert.equal(suggested.base.head,a.head)
  assert.equal((await call('reconciliation.propose',proposal)).eventId,suggested.eventId)
  const ref=await build(a.id,suggested.eventId,'compact<br>long provider')
  const request={...ref,compatible:true,reason:'Name and model fit on separate lines.'}
  const state=await call('reconciliation.inspect',{taskId:b.id})
  assert.deepEqual(state.comparison.map((r:{revisionId:string})=>r.revisionId),
    [left.revisionId,right.revisionId,ref.revisionId])
  assert.ok(state.comparison.every((r:{url:string})=>r.url))
  assert.equal((await call('task.get',{taskId:a.id})).automation.usage.alternatives,2)
  assert.equal((await call('task.get',{taskId:b.id})).automation.usage.alternatives,1)
  await assert.rejects(call('direction.lock',ref))
  await call('decision.set',{taskId:b.id,decision:'reviewer'})
  await assert.rejects(call('reconciliation.accept',request),/reviewer/)
  assert.equal((await call('task.get',{taskId:b.id})).lockedId,right.revisionId)
  const reviewer=await paired(b.url)
  const accepted=await reviewer.call<{reconciliationId:string,by:string}>('reconciliation.accept',{...request,taskId:b.id})
  assert.equal(accepted.by,'reviewer')
  assert.equal((await call('reconciliation.accept',request)).reconciliationId,accepted.reconciliationId)
  const replacement=await call('patch.inspect',{taskId:b.id,patchId:pending.patchId})
  assert.equal(replacement.supersededBy,accepted.reconciliationId)
  assert.equal(replacement.canApply,false)
  await assert.rejects(call('patch.verify',{taskId:b.id,patchId:pending.patchId}),/superseded|locked design changed/)
  const run=await adopt(call,ref,[labelCheck('picker.txt','compact<br>long provider')])
  const newTask=await call('task.bind',{checkout,trusted:true,feature:'picker',brief:'Reopen'})
  await p.ready(newTask.id)
  const resumed=await call('feature.inspect',{taskId:newTask.id})
  assert.equal(resumed.active.revisionId,ref.revisionId)
  assert.equal(resumed.active.patchId,run.patchId)
  assert.equal(resumed.directions.length,1)
  const next=await call('round.reserve',{taskId:newTask.id,eventId:newTask.events[0].id})
  assert.equal(next.label,'1a')
  const replay=await call('patch.verify',{...ref,patchId:run.patchId})
  assert.equal(replay.canApply,false)
  const plan=await call('patch.verify',run)
  assert.equal(plan.canApply,true)
  assert.match(plan.designDiff,/compact<br>long provider/)
  const owner=await paired(a.url)
  const choice={taskId:a.id,patchId:plan.patchId,confirm:true}
  writeFileSync(join(checkout,'picker.txt'),'late edit')
  await assert.rejects(owner.call('patch.apply',choice))
  writeFileSync(join(checkout,'picker.txt'),'current')
  const first=await owner.call<Patch>('patch.apply',choice)
  assert.equal(first.status,'applied')
  const retry=await owner.call<Patch>('patch.apply',choice)
  assert.equal(retry.operationId,first.operationId)
  assert.equal(readFileSync(join(checkout,'picker.txt'),'utf8'),'compact<br>long provider')
  assert.equal(readFileSync(join(second,'picker.txt'),'utf8'),'current')
  assert.equal(readFileSync(join(second,'unrelated.txt'),'utf8'),'owned by contributor')
})

test('AC31 · union of cases, rejected combination and renewed proposal',async t=>{
  const {a,b,left,right,build,call,proposal}=await parallel(t,'contributor',10,true)
  const browser=await chromium.launch()
  t.after(()=>browser.close())
  const page=await browser.newPage()
  const measure=async (url:string,width:number)=>{
    await page.setViewportSize({width,height:640})
    await page.goto(url)
    return page.locator('button').evaluate(el=>{
      const range=document.createRange()
      range.selectNodeContents(el)
      return {clipped:el.scrollWidth>el.clientWidth,lines:range.getClientRects().length}
    })
  }
  for(const [taskId,width] of [[a.id,390],[b.id,1280]] as const) {
    await call('state.inventory',{taskId,cases:[{id:'viewport',title:'Preview',width,height:640}]})
  }
  const rejected=await call('reconciliation.propose',proposal)
  // The left proposal adds only CSS. The right changes only text. A clean
  // combination of both changes clips a name that fit in either original.
  const clipped=await build(a.id,rejected.eventId,fullName)
  const comparison=(await call('reconciliation.inspect',{taskId:a.id})).comparison
  assert.equal((await measure(comparison[0].url,390)).clipped,false)
  assert.equal((await measure(comparison[1].url,390)).clipped,false)
  assert.equal((await measure(comparison[2].url,390)).clipped,true)
  assert.equal((await measure(comparison[2].url,1280)).clipped,false)
  const result=await call('reconciliation.accept',{...clipped,compatible:false,reason:'Clipped full name on phone'})
  assert.equal(result.status,'conflict')
  assert.equal((await call('task.get',{taskId:a.id})).lockedId,left.revisionId)
  assert.equal((await call('task.get',{taskId:b.id})).lockedId,right.revisionId)
  const again=await call('reconciliation.propose',{...proposal,requestId:'second'})
  const ref=await build(a.id,again.eventId,fullName,compact.replace('nowrap','normal'))
  const accept={...ref,compatible:true,reason:'Separate lines in both views'}
  await assert.rejects(call('reconciliation.accept',accept),/Check/)
  const state=await call('reconciliation.inspect',{taskId:b.id})
  assert.deepEqual(state.cases.map((c:{width:number})=>c.width),[390,1280])
  for(const item of state.cases) {
    const shot=await call('state.capture',{...ref,caseId:item.id})
    assert.equal(readFileSync(shot.imagePath).readUInt32BE(16),item.width)
    assert.deepEqual(await measure(shot.url,item.width),{clipped:false,lines:item.width===390?2:1})
    const review={...ref,caseId:item.id,observationId:shot.observationId,note:'Fixture width '+item.width}
    await call('reconciliation.review',{...review,passed:false})
    await assert.rejects(call('reconciliation.accept',accept),/Check/)
    await call('reconciliation.review',{...review,passed:true})
  }
  const ok=await call('reconciliation.accept',accept)
  assert.equal(ok.by,'agent')
  assert.ok(ok.cases.every((c:{status:string})=>c.status==='ready'))
  await assert.rejects(call('reconciliation.accept',{...accept,reason:'different'}),/different decision/)
})

test('AC31 · stale board cannot be accepted, even when both tasks delegate',async t=>{
  const {a,b,left,right,build,call,proposal}=await parallel(t,'contributor')
  const suggested=await call('reconciliation.propose',proposal)
  const ref=await build(a.id,suggested.eventId,'compact<br>long provider')
  await call('state.inventory',{taskId:b.id,cases:[{id:'offline',title:'Provider offline'}]})
  const request={...ref,compatible:true,reason:'Original review'}
  assert.equal((await call('reconciliation.inspect',{taskId:b.id})).stale,true)
  await assert.rejects(call('reconciliation.accept',request),/case changed/)
  const rejected=await call('reconciliation.accept',{...request,compatible:false,reason:'Inventory changed'})
  assert.equal(rejected.status,'conflict')
  assert.equal((await call('task.get',{taskId:a.id})).lockedId,left.revisionId)
  assert.equal((await call('task.get',{taskId:b.id})).lockedId,right.revisionId)
  const next=await call('reconciliation.propose',{...proposal,requestId:'retry'})
  assert.equal(next.cases[0].id,'offline')
  await assert.rejects(call('reconciliation.accept',request),/no longer current/)
})

for(const delivery of ['owner','review-only']) {
  test('AC70 · pause for '+delivery+' with no combined spend',async t=>{
    const {a,b,proposal,call}=await parallel(t,delivery)
    const blocked=await call('reconciliation.propose',proposal)
    assert.equal(blocked.status,'conflict')
    assert.match(blocked.reason,delivery==='owner'?/unclear/i:/review-only/i)
    for(const taskId of [a.id,b.id]) {
      const task=await call('task.get',{taskId})
      assert.equal(task.reconciliation.id,blocked.id)
      assert.equal(task.automation.usage.alternatives,1)
      assert.equal(task.events.length,1)
    }
    const manual=await (await paired(a.url)).call<{status:string}>('reconciliation.propose',
      {...proposal,ownerId:a.id,requestId:'assign'})
    assert.equal(manual.status,delivery==='owner'?'proposed':'conflict')
  })
}

test('AC70 · an exhausted owner cannot draw on the contributor budget', async t=>{
  const {a,b,proposal,call}=await parallel(t,'contributor',1)
  const blocked=await call('reconciliation.propose',proposal)
  assert.equal(blocked.status,'conflict')
  assert.match(blocked.reason,/limit/i)
  for(const taskId of [a.id,b.id]) {
    const task=await call('task.get',{taskId})
    assert.equal(task.automation.usage.alternatives,1)
    assert.equal(task.events.length,1)
    assert.ok(task.lockedId)
  }
})

test('A design in an accepted combination is deleted after the design that delivers it', async t=>{
  const {a,b,right,build,call,p,proposal}=await parallel(t,'contributor')
  const suggested=await call('reconciliation.propose',proposal)
  const ref=await build(a.id,suggested.eventId,'compact<br>long provider')
  await call('reconciliation.accept',{...ref,compatible:true,reason:'Both fit.'})
  await assert.rejects(call('task.delete',{taskId:b.id}),/"Compact header" .*Delete that design first/)
  const remove=(id:string)=>execFileSync(p.env.DESIGN_BIN,['delete',id],{env:p.env,input:'yes\n',encoding:'utf8'})
  assert.match(remove(a.id),/Long provider name loses its link/)
  const other=await call('task.get',{taskId:b.id})
  assert.ok(!other.reconciliation)
  await call('direction.lock',right)
  assert.match(remove(b.id),/Deleted/)
})
