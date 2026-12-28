import '../adapters/hosts/fixtures/home.ts'
import { adopt } from './implementation-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pilot } from './fixture.ts'

function project(t: TestContext, simulated=false, realApp=true) {
  const p = pilot()
  t.after(() => p.cleanup())
  const {checkout, env} = p
  const git = (...args:string[]) => execFileSync('git',['--no-optional-locks',...args],{cwd:checkout,encoding:'utf8'}).trim()
  const write = (name:string, body:string, root=checkout) => {
    const file = join(root,name)
    mkdirSync(dirname(file),{recursive:true})
    writeFileSync(file,body)
  }
  function commit(message:string) {
    git('add','--all')
    git('-c','user.name=pilot','-c','user.email=pilot@example.invalid','commit','--no-gpg-sign','-qm',message)
    return git('rev-parse','HEAD')
  }
  const verify = (data:object, passed=true) => {
    const result = spawnSync(resolve('target/debug/design'),['ci','-'],{input:JSON.stringify({checkout,...data}),encoding:'utf8'})
    assert.equal(result.status, passed ? 0 : 1, result.stdout + result.stderr)
    return JSON.parse(result.stdout)
  }
  write('.agentic-design/ci.json',JSON.stringify({version:1,cases:[
    {id:'picker',roots:['kit/picker.js'],shared:['catalog.json','kit/picker.stories.js','screen.html'],packages:['kit'],realApp}
  ]}))
  write('docs/choices.md','# Choices\n')
  write('catalog.json','["Medium"]')
  write('kit/picker.js',"export const label = 'Choose'")
  write('kit/picker.stories.js','<main id="storybook-root"><button></button></main>')
  write('screen.html','<main id="storybook-root"><h1>Chat</h1><button></button></main>')
  writeFileSync(env.DESIGN_STORYBOOK_ADAPTER,`
    import {mkdirSync,writeFileSync,readFileSync,copyFileSync} from "node:fs"
    const [source,site] = process.argv.slice(2)
    mkdirSync(site)
    copyFileSync(source+'/kit/picker.js', site+'/picker.js')
    const catalog=JSON.parse(readFileSync(source+'/catalog.json','utf8'))
    const script='<script type="module">import {label} from "./picker.js"; document.querySelector("button").textContent=label+" '+catalog[0]+'"</script>'
    const emit=(from,to)=>writeFileSync(site+to,readFileSync(source+from,'utf8')+script)
    emit('/kit/picker.stories.js','/iframe.html')
    emit('/screen.html','/screen.html')
    console.log(JSON.stringify({path:'/iframe.html?id=picker',screenPath:'/screen.html',simulated:${simulated}}))
  `)
  return {...p,git,write,commit,verify,base:commit('protected picker')}
}

test('AC18, AC53–54 · reviewed decisions and evidence travel without the private design session', async t=>{
  const {call,checkout,state,ready,git,write,commit,verify,base} = project(t)
  const task = await call('task.bind',{checkout,trusted:true,delegate:true,autoDesign:true,story:'picker',brief:'private concept'})
  const taskId = task.id
  await ready(taskId)
  const draft = await call('round.reserve',{taskId,eventId:task.events[0].id})
  const ref = {taskId,revisionId:draft.id}
  write('kit/picker.js',"export const label = 'Select model'",draft.dir)
  write('kit/picker.test.cjs',`require("node:assert").match(require("node:fs").readFileSync("kit/picker.js","utf8"),/Select model/)`,draft.dir)
  const preview = await call('preview.build',ref)
  await call('review.record',{...ref,observationId:preview.observationId,note:'private review'})
  await call('direction.lock',ref)
  const initial = {repository:'example/picker',base,head:base,reviewer:'Reviewer'}
  const request = () => call('implementation.request',{...ref,requestId:'review-gated'})
  await assert.rejects(request(),/screen/i)
  await call('review.record',{...ref,view:'screen',observationId:preview.screenObservationId,note:'private app'})
  await call('state.inventory',{taskId,cases:[{id:'compact',title:'Narrow screen',view:'screen',width:320,height:480}]})
  await assert.rejects(request(),/Narrow screen/)
  const stateRef = {...ref,caseId:'compact'}
  const {observationId} = await call('state.capture',stateRef)
  await call('state.review',{...stateRef,observationId,note:'private compact'})
  const {checkIds,patchPath,...checkedRef} = await adopt(call,ref,[{id:'picker',purpose:'Picker regression',
    argv:['node','kit/picker.test.cjs'],evidence:'assertion',review:'The test asserts the picker label'}])
  const selection=checkedRef
  const record = (ci:object) => call('delivery.record',{...selection,ci})
  const decision = {
    title:'Name the model selector',rationale:'Make the choice clear when the menu is closed.',
    patterns:['Reuse the compact picker'],constraints:['Preserve keyboard focus'],
    rejected:['Icon alone was ambiguous'],links:['kit/picker.stories.js','kit/picker.test.cjs']
  }
  const text = await call('delivery.record',{...selection,decision})
  assert.deepEqual(Object.keys(text.decision),['text'])
  assert.match(text.decision.text,/compact picker/)
  for (const invalid of [{path:'../private.md'},{links:['undelivered.ts']},{path:'kit/picker.js'}]) {
    await assert.rejects(call('delivery.record',{...selection,decision:{...decision,...invalid}}),/path|reviewed source/i)
  }

  await assert.rejects(record(initial),/project checks/)
  await call('patch.verify',{...selection,commands:[['node','-e','process.exit(1)']]})
  await assert.rejects(record(initial),/project checks/)
  const verified = await call('patch.verify',{...selection,checkIds})
  assert.equal(verified.status,'verified')
  const inspection = {...ref,observationId:preview.observationId,choice:'Picker',reason:'Label fit',uncertainty:'Other languages'}
  await call('policy.inspect',{...inspection,passed:false})
  const blocked = await call('patch.inspect',selection)
  assert.equal(blocked.canApply,false)
  assert.match(blocked.gaps.join(' '),/Inspection is outstanding/)
  await call('policy.inspect',inspection)
  assert.equal((await call('patch.inspect',selection)).canApply,true)
  git('apply',patchPath)
  const ci = {...initial,head:commit('reviewed UI'),cases:{picker:'compact'}}
  await call('policy.inspect',{...inspection,passed:false})
  await assert.rejects(record(ci),/Inspection is outstanding/)
  await call('policy.inspect',inspection)
  const index = readFileSync(join(checkout,'.git/index'))
  const status = git('status','--porcelain')
  await assert.rejects(record({...ci,cases:{picker:'absent'}}),/Unknown reviewed case/)
  await assert.rejects(record({...ci,results:{picker:{status:'passed'}}}),/unknown field/i)
  const result = await call('delivery.record',{...selection,decision:{...decision,path:'docs/choices.md'},ci})
  assert.deepEqual(readFileSync(join(checkout,'.git/index')),index)
  assert.equal(git('status','--porcelain'),status)
  assert.equal(existsSync(join(checkout,'.agentic-design/review.json')),false)
  assert.equal(readFileSync(join(checkout,'docs/choices.md'),'utf8'),'# Choices\n')
  const evidence = result.ci.record
  assert.equal(evidence.cases.picker.scope,'package')
  assert.deepEqual(evidence.cases.picker.checks,{component:'passed',screen:'passed',case:'passed',project:'passed'})
  assert.equal(evidence.cases.picker.context,'app')
  const encoded = JSON.stringify(result)
  for (const secret of ['private concept','private review','private app','private compact',taskId,draft.id,checkout,state,'command']) {
    assert.equal(encoded.includes(secret),false,secret)
  }
  assert.equal(verify({...ci,record:evidence}).reviewerSource,'self-reported')
  const failed = structuredClone(evidence)
  failed.cases.picker.checks.project = 'failed'
  verify({...ci,record:failed},false)
  execFileSync('git',['apply','-'],{cwd:checkout,input:result.decision.diff})
  write('.agentic-design/review.json',JSON.stringify(evidence))
  const attached = commit('include the public decision and checks')
  verify({...ci,head:attached})
  const clone = join(state,'reviewed-clone')
  git('clone','-q','--no-local',checkout,clone)
  const note = readFileSync(join(clone,'docs/choices.md'),'utf8')
  assert.match(note,/^# Choices\n\n## Name the model selector/)
  assert.match(note,/Make the choice clear/)
  assert.match(note,/Preserve keyboard focus/)
  assert.match(note,/Icon alone was ambiguous/)
  for (const link of decision.links) {
    assert.ok(note.includes('(<../'+link+'>)'))
    assert.ok(existsSync(join(clone,link)))
  }
  write('other/package.js','export const utility = true')
  assert.equal((await record({...ci,head:commit('unrelated package')})).ci.passed,true)
  git('rm','--quiet','kit/picker.test.cjs')
  await assert.rejects(record({...ci,head:commit('omit reviewed file')}),/kit\/picker.test.cjs/)
  git('restore','--source='+ci.head,'--','kit/picker.test.cjs')
  write('catalog.json','["Unreviewed"]')
  await assert.rejects(record({...ci,head:commit('unreviewed data')}),/catalog.json/)
})

for (const [simulated,realApp] of [[false,true],[true,false],[true,true]]) {
  test(`AC52–53 · routine Current review, simulated=${simulated}, realApp=${realApp}`, async t=>{
    const {call,checkout,ready,write,commit,verify,base} = project(t,simulated,realApp)
    write('catalog.json','["High"]')
    const ci = {repository:'example/picker',base,head:commit('catalog only'),reviewer:'Reviewer'}
    const task = await call('task.bind',{checkout,trusted:true,story:'picker',brief:'private routine check'})
    const taskId = task.id
    const current = await ready(taskId)
    const ref = {taskId,revisionId:current.id}
    const record = () => call('delivery.record',{...ref,ci})
    await assert.rejects(record(),/Review Current/)
    const obs = (view:string) => current.observations.find((o:{view:string})=>o.view===view).id
    const review = {...ref,observationId:obs('component'),note:'private assessment'}
    await assert.rejects(call('review.record',{...review,screenObservationId:obs('screen')}),/screenPassed/)
    await call('review.record',{...review,screenObservationId:obs('screen'),screenPassed:true})
    const report = {...review,choice:'Keep',reason:'Fits',uncertainty:'Other languages'}
    await call('policy.inspect',{...report,passed:false})
    await assert.rejects(record(),/Inspection is outstanding/)
    await call('policy.inspect',report)
    if (simulated && realApp) {
      await assert.rejects(record(),/real app check/)
      return
    }
    const result = await record()
    const {picker} = result.ci.record.cases
    assert.deepEqual(picker.checks,{component:'passed',screen:'passed'})
    assert.equal(picker.context,simulated?'simulated':'app')
    if (simulated) assert.match(picker.fixtureDigest,/^[0-9a-f]{64}$/)
    assert.doesNotMatch(JSON.stringify(result.ci.record),/private|iframe|High/)
    verify({...ci,record:result.ci.record})
  })
}
