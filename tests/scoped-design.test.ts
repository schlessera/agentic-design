import { adopt, labelCheck } from './implementation-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pilot } from './fixture.ts'

function project(t:TestContext) {
  const p=pilot()
  t.after(()=>p.cleanup())
  p.env.DESIGN_STORYBOOK_ADAPTER='adapters/explorers/build.ts'
  const path='apps/widget'
  const base=join(p.checkout,path)
  mkdirSync(base,{recursive:true})
  mkdirSync(join(p.checkout,'apps/other'))
  writeFileSync(join(p.checkout,'apps/other/keep.txt'),'unrelated')
  writeFileSync(join(p.checkout,'package.json'),JSON.stringify({name:'monorepo',workspaces:['apps/*']}))
  writeFileSync(join(base,'package.json'),'{"name":"widget"}')
  writeFileSync(join(base,'index.html'),'<button>Original</button>')
  writeFileSync(join(base,'style.css'),'button { color: teal }')
  const git=(...args:string[])=>execFileSync('git',args,{cwd:p.checkout})
  git('add','.')
  git('-c','user.name=pilot','-c','user.email=pilot@example.invalid','commit','--no-gpg-sign','-qm','Project')
  const bind=(options={})=>p.call('task.bind',{checkout:p.checkout, trusted:true, delegate:true,
    story:'auto',brief:'Edit just the widget',baseline:false,options:{package:path,explorer:'app',...options}})
  return {...p,path,base,bind}
}

test('Package drafts, immutable evidence, restart, portable work and complete patch verification', async t=>{
  const p=project(t)
  const {id:taskId,events,revisions}=await p.bind()
  const root=join(p.env.DESIGN_HOME,'tasks',taskId)
  const receipt={taskId,eventId:events[0].id,requireScreen:true}
  const draft=await p.call('round.reserve',receipt)
  assert.equal(draft.inputScope.kind,'static')
  assert.ok(!existsSync(join(draft.dir,'picker.txt')))
  const label=join(p.path,'index.html')
  const style=join(p.path,'style.css')
  const update='<button>New label</button>'
  writeFileSync(join(draft.dir,label),update)
  // Anything added outside this projection would have no local source for attribution.
  writeFileSync(join(draft.dir,'unexpected'),'new')
  const ref={taskId,revisionId:draft.id,editorId:draft.editorId}
  await assert.rejects(p.call('preview.build',ref),/outside the selected package/)
  unlinkSync(join(draft.dir,'unexpected'))
  const apps=join(draft.dir,'apps')
  const hold=join(p.state,'moved')
  renameSync(apps,hold)
  await assert.rejects(p.call('preview.build',ref),/shared parent directories/)
  writeFileSync(apps,'wrong')
  await assert.rejects(p.call('preview.build',ref),/shared parent directories/)
  unlinkSync(apps)
  renameSync(hold,apps)
  const session=await p.call('session.export',{taskId})
  const restored=await p.call('session.import',{path:session.path,checkout:p.checkout,trusted:true})
  const work=await p.call('round.reserve',{taskId:restored.id,eventId:restored.events[0].id})
  assert.equal(readFileSync(join(work.dir,label),'utf8'),update)
  assert.equal(readFileSync(join(work.dir,'picker.txt'),'utf8'),'current')
  p.stop()
  const build=await p.call('preview.build',ref)
  assert.deepEqual(build.inputScope,draft.inputScope)
  const snapshot=join(root,build.attempt,'snapshot')
  const base=join(root,revisions[0].id,'source')
  const inode=(dir:string,file:string)=>statSync(join(dir,file)).ino
  assert.equal(inode(base,style),inode(snapshot,style))
  assert.equal(inode(base,'picker.txt'),inode(snapshot,'picker.txt'))
  assert.notEqual(inode(p.checkout,style),inode(base,style))
  assert.notEqual(inode(draft.dir,style),inode(snapshot,style))
  assert.notEqual(inode(base,label),inode(snapshot,label))
  writeFileSync(join(draft.dir,style),'late editor write')
  assert.equal(readFileSync(join(snapshot,style),'utf8'),'button { color: teal }')
  await p.call('review.record',{taskId,...build.reviewInput,screenPassed:true,note:'Updated button'})
  p.stop()
  assert.equal(readFileSync(join(draft.dir,style),'utf8'),'late editor write')
  const {cases}=await p.call('direction.lock',ref)
  if (cases.length) {
    const {results}=await p.call('state.captureBatch',{...ref,caseIds:cases.map((c:any)=>c.id)})
    await p.call('state.reviewBatch',{...ref,reviews:results.map(({caseId,observationId}:any)=>({
      caseId,observationId,note:'Updated button',passed:true,
    }))})
  }
  const plan=await p.call('patch.prepare',ref)
  assert.deepEqual(plan.files.map((row:{path:string})=>row.path),[label])
  assert.equal(readFileSync(join(p.checkout,'picker.txt'),'utf8'),'current')
  const run=await adopt(p.call,ref,[labelCheck(label,'New label'),{...labelCheck('picker.txt','current'),id:'unchanged'}])
  const verified=await p.call('patch.verify',run)
  assert.equal(verified.canApply,true,JSON.stringify(verified.gaps))
})

test('A single preview target is selected automatically and an ambiguous checkout stays complete',async t=>{
  const p=project(t)
  const input={checkout:p.checkout,trusted:true,story:'auto',brief:'Improve the widget',baseline:false}
  const task=await p.call('task.bind',input)
  assert.equal(task.inputScope.kind,'static')
  assert.equal(task.options.package,p.path)
  const slot=await p.call('round.reserve',{taskId:task.id,eventId:task.events[0].id})
  assert.ok(!existsSync(join(slot.dir,'apps/other')))
  writeFileSync(join(p.checkout,'apps/other/package.json'),'{"name":"other"}')
  writeFileSync(join(p.checkout,'apps/other/index.html'),'<button>Another app</button>')
  const both=await p.call('task.bind',input)
  assert.equal(both.inputScope,undefined)
  assert.equal(both.options.package,undefined)
  assert.equal((await p.bind()).inputScope.kind,'static')
})

test('Independent packages use local dependencies. Ambiguous boundaries and explicit full-project requests retain all source',async t=>{
  const p=project(t)
  const reserve=async (options={})=>{
    const task=await p.bind(options)
    return p.call('round.reserve',{taskId:task.id,eventId:task.events[0].id})
  }
  assert.ok(existsSync(join((await reserve({fullProject:true})).dir,'picker.txt')))
  writeFileSync(join(p.base,'index.html'),'<link href="../../shared.css" rel="stylesheet">')
  assert.ok(existsSync(join((await reserve()).dir,'picker.txt')))
  writeFileSync(join(p.base,'index.html'),'<button>Model</button>')
  writeFileSync(join(p.base,'package.json'),'{"name":"widget","dependencies":{"vue":"3.5.47"}}')
  writeFileSync(join(p.base,'package-lock.json'),'{}')
  assert.equal((await reserve()).inputScope,undefined,'workspace resolution belongs to the root')
  writeFileSync(join(p.checkout,'package.json'),'{"name":"sibling"}')
  assert.equal((await reserve()).inputScope.kind,'package')
  writeFileSync(join(p.checkout,'tsconfig.json'),'{}')
  assert.equal((await reserve()).inputScope,undefined)
})

test('The rejected editor cannot resubmit identical input and the negative verdict is a successful operation', async t=>{
  const p=project(t)
  const {id:taskId,events}=await p.bind()
  const draft=await p.call('round.reserve',{taskId,eventId:events[0].id,requireScreen:true})
  const ref={taskId,revisionId:draft.id}
  writeFileSync(join(draft.dir,p.path,'index.html'),'<button>Clipped</button>')
  const built=await p.call('preview.build',{...ref,editorId:draft.editorId})
  const failure=await p.call('review.record',{taskId,...built.reviewInput,passed:true,screenPassed:false,note:'Component fits',screenNote:'Clipped footer'})
  assert.equal(failure.status,'failed')
  const {dir,editorId}=failure.correction
  assert.notEqual(dir,draft.dir)
  assert.notEqual(editorId,draft.editorId)
  writeFileSync(join(draft.dir,p.path,'index.html'),'<button>Old editor</button>')
  await assert.rejects(p.call('preview.build',{...ref,editorId:draft.editorId}),/Obsolete editor/)
  await assert.rejects(p.call('preview.build',{...ref,editorId}),/rejected draft is unchanged/)
  p.stop()
  const logs=(input:object)=>p.call('logs.query',{source:'core',event:'api.request',op:'review.record',...input})
  assert.equal((await logs({errors:true})).events.length,0)
  assert.partialDeepStrictEqual((await logs({})).events[0],{outcome:'ok',passed:false,state:'failed',status:200})
  const {path}=await p.call('session.export',{taskId})
  const resumed=await p.call('session.import',{path,checkout:p.checkout,trusted:true})
  const imported=await p.call('round.reserve',{taskId:resumed.id,eventId:resumed.events[0].id})
  await assert.rejects(p.call('preview.build',{taskId:resumed.id,revisionId:imported.id}),/rejected draft is unchanged/)
  const style=join(dir,p.path,'style.css')
  chmodSync(style,0o755)
  const fixed=await p.call('preview.build',{...ref,editorId})
  assert.equal(fixed.status,'pending')
  assert.notEqual(statSync(join(p.env.DESIGN_HOME,'tasks',taskId,fixed.attempt,'snapshot',p.path,'style.css')).ino,
    statSync(join(p.env.DESIGN_HOME,'tasks',taskId,built.attempt,'snapshot',p.path,'style.css')).ino)
  await p.call('review.record',{taskId,...fixed.reviewInput,screenPassed:true,note:'All controls fit'})
  p.stop()
  assert.equal(existsSync(dir),false,'Accepted editor reclaimed after shutdown')
  assert.equal(readFileSync(join(draft.dir,p.path,'index.html'),'utf8'),'<button>Old editor</button>')
})

test('CLI task discovery follows the checkout, including standalone tasks started there',async t=>{
  const p=project(t)
  const other=pilot()
  t.after(()=>other.cleanup())
  const here=await p.bind()
  const away=await p.call('task.bind',{trusted:true,checkout:other.checkout,baseline:false})
  const standalone=await p.call('project.create',{starter:'static',trusted:true,baseline:false})
  const ids=(rows:{id:string}[])=>rows.map(r=>r.id).sort()
  const expected=[here.id,standalone.id].sort()
  const local=await p.call('task.list',{summary:true})
  assert.deepEqual(ids(local),expected)
  assert.ok(local.every((r:any)=>!r.revisions && r.checkout===p.checkout))
  assert.deepEqual(ids(await p.call('task.list',{checkout:other.checkout})),[away.id])
  assert.deepEqual(ids(await p.call('task.list',{all:true})),[...expected,away.id].sort())
  await assert.rejects(p.call('task.list',{all:true,checkout:other.checkout}),/checkout or all/)
  const list=execFileSync(p.env.DESIGN_BIN,['call','task.list','{}'],{env:p.env,cwd:p.base,encoding:'utf8'})
  assert.deepEqual(ids(JSON.parse(list)),expected)
})

for (const manager of ['npm','bun']) test(manager+' workspace keeps the selected package and transitive local dependencies', {
  skip:manager==='bun' && !process.env.DESIGN_EXPLORER_TESTS,
}, async t=>{
  const p=project(t)
  const manifest=(path:string,data:object)=>{
    const dir=join(p.checkout,path)
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(dir,'package.json'),JSON.stringify({name:'@fixture/'+path.split('/').at(-1),version:'1.0.0',...data}))
  }
  const link=manager==='npm'?'*':'workspace:*'
  manifest('.',{name:'fixture',private:true,workspaces:['apps/*','packages/*']})
  manifest(p.path,{dependencies:{'@fixture/shared':link}})
  manifest('packages/shared',{dependencies:{'@fixture/tokens':link}})
  manifest('packages/tokens',{})
  manifest('apps/other',{})
  writeFileSync(join(p.checkout,'packages/tokens/colors.css'),'body { color: blue }')
  writeFileSync(join(p.checkout,'packages/shared/index.js'),'export const theme="light"')
  writeFileSync(join(p.checkout,'packages/shared/LICENSE'),'Test')
  execFileSync(manager,manager==='npm'?['install','--package-lock-only','--offline','--ignore-scripts','--no-fund','--no-audit']:
    ['install','--lockfile-only','--ignore-scripts'],{cwd:p.checkout,stdio:'pipe'})
  const task=await p.bind()
  const {id:taskId}=task
  const draft=await p.call('round.reserve',{taskId,eventId:task.events[0].id})
  assert.equal(draft.inputScope.kind,'workspace')
  assert.deepEqual(draft.inputScope.filters,['@fixture/shared','@fixture/tokens','@fixture/widget',...(manager==='bun'?['fixture']:[])])
  assert.equal(existsSync(join(draft.dir,'apps/other/keep.txt')),false)
  assert.ok(existsSync(join(draft.dir,'apps/other/package.json')))
  assert.ok(existsSync(join(draft.dir,'packages/shared/index.js')))
  assert.ok(existsSync(join(draft.dir,'packages/tokens/colors.css')))
  writeFileSync(join(draft.dir,p.path,'index.html'),'<button>Updated</button>')
  const build=await p.call('preview.build',{taskId,revisionId:draft.id,editorId:draft.editorId})
  assert.deepEqual(build.inputScope,draft.inputScope)
  assert.doesNotMatch(readFileSync(build.diffPath,'utf8'),/keep\.txt|package\.json/)
  const postcss=join(p.checkout,'.postcssrc.json')
  writeFileSync(postcss,'{"plugins":{}}')
  assert.equal((await p.bind()).inputScope,undefined,'Root CSS transforms require a full project')
  unlinkSync(postcss)
  writeFileSync(join(p.checkout,'packages/shared/index.js'),'import "@fixture/other/theme"')
  assert.equal((await p.bind()).inputScope,undefined,'Undeclared sibling package requires a full project')
  writeFileSync(join(p.checkout,'packages/shared/index.js'),'export * from "../../apps/other/service"')
  assert.equal((await p.bind()).inputScope,undefined,'Undeclared sibling reference requires a full project')
})
