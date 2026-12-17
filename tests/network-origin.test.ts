import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { DesignClient } from '../sdk/client.ts'
import { Origin, type Work } from '../scripts/network-origin.ts'
import { Core } from '../scripts/network-transport.ts'
import { pilot, useTestEnvironment } from './fixture.ts'

const share = {id:'w-'+'1'.repeat(32)+'-'+'2'.repeat(32),taskId:'3'.repeat(32),allowApply:false}
const unshared = '4'.repeat(32)
const studio = (op:string,input:Record<string,unknown> = {}):Work => ({kind:'studio',op,input:{taskId:share.id,...input}})
const agent = (op:string,input:Record<string,unknown> = {}):Work => ({kind:'agent',op,input:{taskId:share.id,...input}})
const asset = (key:string,path:string):Work => ({kind:'asset',key,path})

test('worker pins calls to the selected task and requires separate reviewer and local consent for writes', async () => {
  const calls:unknown[] = []
  const origin = new Origin({call:async (op:string,input:object,privateCall=false) => {
    calls.push({op,input,privateCall})
    return {}
  }} as Core)
  const patch = {revisionId:'r',patchId:'p'}
  const feedback = {requestId:'retry',text:'Keep the title'}
  for (const op of ['task.list','service.status','task.bind','project.discover','host.next','host.launchPi',
    'project.adapt','project.counterpart','task.resume','feature.inspect','reconciliation.accept','host.attach',
    'reference.library','reference.save','reference.import','integration.apply','session.export','patch.authorizeApply',
    'workspace.url','studio.url','reviewer.confirm','preview.build','round.reserve',
    'implementation.reserve','implementation.repair','verification.plan']) {
    await assert.rejects(origin.execute(share,studio(op)))
    await assert.rejects(origin.execute(share,agent(op)))
  }
  for (const call of [studio,agent]) {
    await assert.rejects(origin.execute(share,call('task.get',{taskId:unshared})))
    for (const ref of [{taskId:unshared},{imagePath:'file'},{url:'http://localhost:5000/'}])
      await assert.rejects(origin.execute(share,call('feedback.submit',{...feedback,references:[{revisionId:'r',...ref}]})))
  }
  for (const work of [
    studio('task.refresh',{claimId:'local'}),studio('comparison.set',{otherTaskId:unshared}),
    studio('reference.add',{path:'source.png'}),studio('reference.add',{data:'image',url:'https://example.com',authorized:true}),
    studio('reference.add',{data:'image',publicResearch:true}),studio('artifact.export',{format:'source'}),
    studio('patch.verify',{...patch,commands:[['npm','test']]}),agent('decision.set',{decision:'agent'}),
    studio('implementation.request',{revisionId:'r',requestId:'q',scope:{kind:'feature',paths:['picker.ts'],command:'run'}}),
    studio('implementation.resume',{requestId:'q',claimId:'private'}),agent('implementation.request',{revisionId:'r',requestId:'q'}),
  ]) await assert.rejects(origin.execute(share,work))
  const allowed = {...share,allowApply:true}
  for (const op of ['patch.apply','patch.undo']) {
    await assert.rejects(origin.execute(share,studio(op,{...patch,confirm:true})))
    await assert.rejects(origin.execute(allowed,studio(op,patch)))
    await assert.rejects(origin.execute(allowed,agent(op,{...patch,confirm:true})))
  }
  assert.deepEqual(calls,[])
  await origin.execute(allowed,studio('patch.apply',{...patch,confirm:true}))
  await origin.execute(share,studio('reference.add',{data:'image'}))
  await origin.execute(share,agent('feedback.submit',feedback))
  const request = {revisionId:'r',requestId:'q',scope:{kind:'story',paths:['picker.stories.ts']}}
  await origin.execute(share,studio('implementation.request',request))
  await origin.execute(share,studio('patch.verify',{...patch,candidateId:'c',checkIds:['picker']}))
  assert.deepEqual(calls,[
    {op:'patch.apply',input:{taskId:share.taskId,...patch,confirm:true},privateCall:false},
    {op:'reference.add',input:{taskId:share.taskId,data:'image'},privateCall:false},
    {op:'feedback.submit',input:{taskId:share.taskId,...feedback},privateCall:true},
    {op:'implementation.request',input:{taskId:share.taskId,...request},privateCall:false},
    {op:'patch.verify',input:{taskId:share.taskId,...patch,candidateId:'c',checkIds:['picker']},privateCall:false},
  ])
})

test('only visible views of this task create preview routes, even after a restart', async () => {
  const attempt = 'a'.repeat(32), other = 'b'.repeat(32)
  const url = 'http://' + attempt + '.localhost:4010/'
  const hidden = 'http://' + other + '.localhost:4010/'
  const task = {
    id:share.taskId,marker:'private',listenerKey:'private',piActivity:{transcript:'private'},integration:{original:{url:hidden}},
    implementation:{candidateId:'c',designSource:'private',baselineSource:'private',grant:'private',
      checks:[{id:'test',argv:['private'],log:'private',cwd:'private'}]},
    events:[{references:[{revisionId:'r',url:hidden,imagePath:'private'},{taskId:unshared,revisionId:'other'}]}],
    revisions:[
      {status:'ready',id:'r',url,screenUrl:url+'screen',observations:[{attempt}]},
      {status:'pending',url:hidden}, {status:'ready',url:hidden.replace(':4010/',':9999/')},
    ],
    cases:[{url:url+'?state=empty'},{url:hidden}],
  }
  const calls:string[][] = []
  const core = {
    port:4010,
    call:async (op:string,input:{taskId:string}) => {
      assert.equal(input.taskId,share.taskId)
      if (op === 'preview.foundations') return {url:hidden}
      assert.equal(op,'task.get')
      return structuredClone(task)
    },
    asset:async (attempt:string,path:string) => {
      calls.push([attempt,path])
      return Object.assign(Readable.from([Buffer.from('content')]),{headers:{'content-type':'text/html'},statusCode:200})
    },
  } as unknown as Core
  const origin = new Origin(core)
  const view = await origin.execute(share,studio('task.get'))
  assert.equal(view.piActivity,undefined)
  assert.deepEqual(view.implementation,{candidateId:'c',checks:[{id:'test'}]})
  const host = new URL(view.revisions[0].url).hostname
  const key = host.split('.')[0]
  assert.match(host,/^[a-f0-9]{32}\.worker\.invalid$/)
  assert.equal(view.revisions[0].screenUrl,'https://' + host + '/screen')
  assert.equal(view.cases[0].url,'https://' + host + '/?state=empty')
  assert.deepEqual(view.events[0].references,[{revisionId:'r'}])
  assert.doesNotMatch(JSON.stringify(view),new RegExp('private|localhost|'+attempt+'|'+other+'|'+unshared))
  assert.equal((await origin.execute(share,agent('preview.foundations',{revisionId:'r'}))).url,undefined)
  for (const path of ['//host/','/../other','/%2e%2e/site','/x\\foo','/#frame','/x%00','host:4010'])
    await assert.rejects(origin.execute(share,asset(key,path)))
  for (const bad of [attempt,other,'invalid','0'.repeat(32)]) await assert.rejects(origin.execute(share,asset(bad,'/')))
  await assert.rejects(origin.execute({...share,id:'another'},asset(key,'/')))
  await assert.rejects(origin.execute({...share,taskId:unshared},asset(key,'/')))
  assert.deepEqual(calls,[])
  const restarted = new Origin(core)
  assert.deepEqual(await restarted.execute(share,asset(key,'/page.js?tab=1')),{
    status:200,type:'text/html',body:Buffer.from('content').toString('base64'),
  })
  assert.deepEqual(calls,[[attempt,'/page.js?tab=1']])
})

test('worker relays Studio captures, references, state reviews and downloads from the local service',
  {timeout:60_000},async t => {
  const p = pilot()
  const { DESIGN_HOME, DESIGN_BIN, DESIGN_STORYBOOK_ADAPTER } = p.env
  useTestEnvironment(t,{ DESIGN_HOME, DESIGN_BIN, DESIGN_STORYBOOK_ADAPTER })
  t.after(() => p.cleanup())
  const {id:taskId} = await p.call('task.bind',{checkout:p.checkout,trusted:true})
  const revision = await p.ready(taskId)
  const local = {...share,taskId}
  const origin = new Origin(new Core(p.env.DESIGN_HOME))
  const task = await origin.execute(local,studio('task.get'))
  const preview = new URL(task.revisions[0].url)
  const key = preview.hostname.split('.')[0]
  const page = await origin.execute(local,asset(key,preview.pathname + preview.search))
  assert.match(Buffer.from(page.body,'base64').toString(),/<button>current<\/button>/)
  const tiles = await origin.execute(local,agent('comparison.read'))
  assert.match(tiles.tiles[0].png,/^iVBOR/)
  assert.equal(tiles.tiles[0].previewUrl,preview.href)
  const exported = await origin.execute(local,studio('artifact.export',{format:'png',revisionIds:[revision.id]}))
  assert.match(exported.downloadUrl,/^\/downloads\/[a-f0-9]{32}\/design.png$/)
  const download = exported.downloadUrl.split('/')[2]
  await assert.rejects(origin.execute(local,asset(download,exported.downloadUrl + '?change')))
  await assert.rejects(origin.execute(local,asset(download,exported.downloadUrl.replace('png','pdf'))))
  const request = asset(download,exported.downloadUrl)
  await assert.rejects(origin.execute({...local,id:'another'},request))
  const image = await origin.execute(local,request)
  assert.equal(image.type,'image/png')
  assert.match(image.body,/^iVBOR/)

  // Use the SDK payloads, with the same JSON round trip as a browser request.
  const client = new class extends DesignClient {
    override call<T>(op:string,input:object):Promise<T> {
      return origin.execute(local,studio(op,JSON.parse(JSON.stringify(input))))
    }
  }('http://127.0.0.1','fixture')
  const display = {width:390,height:640,view:'component',theme:'light'} as const
  await client.configure(share.id,{...display,step:'',selection:null})
  const obs = await client.capture(share.id,revision.id,{...display,story:task.story,region:'Title',
    state:{action:{kind:'choose',key:'title'}}})
  const receipt = await client.submit(share.id,{requestId:'review',text:'Shorten the title',count:1,
    references:[{revisionId:revision.id,role:'preference',observationId:obs.id,view:'component'}]})
  const draft = await p.call('round.reserve',{taskId,eventId:receipt.id})
  writeFileSync(join(draft.dir,'picker.txt'),'Short')
  const slot = {taskId,revisionId:draft.id}
  const previewResult = await p.call('preview.build',slot)
  await p.call('review.record',{...slot,observationId:previewResult.observationId,note:'Checked'})
  await client.lock(share.id,draft.id)
  const next = await client.inventory(share.id,[{...display,id:'phone',title:'Phone',required:true}])
  assert.match(next.cases![0].url!,/\.worker\.invalid\//)
  const rendered = await origin.execute(local,agent('state.capture',{caseId:'phone',revisionId:draft.id}))
  const checked = await client.reviewCase(share.id,'phone',draft.id,rendered.observationId,'Checked')
  assert.equal(checked.cases![0].status,'ready')
  origin.forget(local.id)
  await assert.rejects(origin.execute(local,request))
})
