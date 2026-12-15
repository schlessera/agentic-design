import {execFileSync} from 'node:child_process'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync,mkdirSync,renameSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {chromium} from 'playwright'
import {pilot} from './fixture.ts'
import {DesignClient} from '../sdk/client.ts'

async function reviewer(link:string) {
  const url = new URL(link)
  const code = new URLSearchParams(url.hash.slice(1)).get('pair')
  const paired = await fetch(url.origin + '/api/workspace.pair',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({code})})
  return new DesignClient(url.origin,(await paired.json()).token)
}

test('Studio starts standalone without Current, reconnects and discovers an existing project', async t=>{
  const p=pilot()
  t.after(()=>p.cleanup())
  const {url}=await p.call('studio.url')
  const browser=await chromium.launch()
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:1290,height:840}})
  page.setDefaultTimeout(8500)
  const errors:string[]=[]
  page.on('pageerror',err=>errors.push(err.message))
  await page.goto(url)
  await page.getByText('Your canvases will appear here').waitFor()
  if(process.env.DESIGN_TEST_SCREENSHOTS){
    mkdirSync(process.env.DESIGN_TEST_SCREENSHOTS,{recursive:true})
    await page.screenshot({path:join(process.env.DESIGN_TEST_SCREENSHOTS,'studio.png')})
  }
  await page.getByRole('button',{name:'Start from scratch'}).click()
  await page.getByLabel('Project name').fill('Journals')
  await page.getByLabel('Starting point').selectOption('react-ui-sdk')
  await page.getByRole('combobox',{name:'Preview'}).selectOption('storybook')
  await page.getByLabel('Design brief').fill('Show me different ways to save a page')
  await page.getByLabel('I trust').check()
  await page.getByRole('button',{name:'Open canvas'}).click()
  await page.getByRole('button',{name:'Connect agent'}).click()
  const taskId=new URL(page.url()).searchParams.get('task')!
  const project=await p.call('task.get',{taskId})
  assert.equal(project.standalone,true)
  assert.equal(project.events[0].count,5)
  assert.equal(project.baseline,false)
  assert.equal(project.host,'cli')
  assert.match(readFileSync(join(project.checkout,'package.json'),'utf8'),/@ui-sdk\/react/)
  assert.match(readFileSync(join(project.checkout,'package.json'),'utf8'),/storybook/)
  await page.getByText('/design-attach '+taskId).waitFor()
  await page.getByText('design connect t3 --task '+taskId,{exact:true}).waitFor()
  await page.getByText('design connect pi --task '+taskId,{exact:true}).waitFor()
  await page.getByText('Pick up requests manually with CLI or MCP').click()
  await page.getByText('design call task.get',{exact:false}).waitFor()
  await page.keyboard.press('Escape')
  await page.reload()
  await page.getByRole('button',{name:'Projects',exact:true}).click()
  await page.getByText('Journals',{exact:true}).first().waitFor()
  writeFileSync(join(p.checkout,'index.html'),'<button>Picker</button>')
  await page.getByLabel('Local Git checkout').fill(p.checkout)
  await page.getByRole('button',{name:'Find components'}).click()
  await page.getByLabel('Compare with the current UI').uncheck()
  await page.getByLabel('I trust').check()
  await page.getByRole('button',{name:'Open canvas'}).click()
  await page.getByRole('button',{name:'Connect agent'}).waitFor()
  const id=new URL(page.url()).searchParams.get('task')!
  assert.notEqual(id,taskId)
  assert.equal((await p.call('task.get',{taskId:id})).baseline,false)
  const single=await reviewer((await p.call('workspace.url',{taskId:id})).url)
  assert.equal((await single.tasks()).length,1)
  await assert.rejects(single.get(taskId),/another task/)
  assert.deepEqual(errors,[])
})

test('AC27, AC28 and AC42 · application, verification, restart and reversal preserve design history',async t=>{
  const p=pilot()
  t.after(()=>p.cleanup())
  writeFileSync(p.env.DESIGN_STORYBOOK_ADAPTER,`
    import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs'
    const [src,site]=process.argv.slice(2)
    mkdirSync(site)
    writeFileSync(site+'/index.html','<button>'+readFileSync(src+'/picker.txt','utf8')+'</button>')
    console.log(JSON.stringify({path:'/index.html',explorer:'app'}))
  `)
  const run=async (task:any,content:string)=>{
    const taskId=task.id
    const slot=await p.call('round.reserve',{taskId,eventId:task.events[0].id})
    const ref={taskId,revisionId:slot.id}
    writeFileSync(join(slot.dir,'picker.txt'),content)
    const result=await p.call('preview.build',ref)
    await p.call('review.record',{...ref,observationId:result.observationId,screenObservationId:result.screenObservationId,note:'Test fixture '+content})
    await p.call('direction.lock',ref)
    return ref
  }
  const standalone=await p.call('project.create',{name:'Reading',starter:'static',trusted:true,brief:'One option',delegate:true})
  const original=await run(standalone,'Save page')
  const draft=await p.call('project.adapt',{taskId:original.taskId,checkout:p.checkout,trusted:true,delegate:true})
  await assert.rejects(p.call('project.adapt',{taskId:original.taskId,checkout:p.checkout,trusted:true}),/already has an adaptation/)
  assert.equal((await p.call('task.list')).length,2)
  assert.equal(draft.integration.original.revisionId,original.revisionId)
  assert.equal(readFileSync(join(draft.integration.original.sourceDir,"picker.txt"),"utf8"),"Save page")
  await p.ready(draft.id)
  const adapted=await run(draft,'Save page to journals')
  const plan=await p.call('patch.prepare',adapted)
  const ref={...adapted,patchId:plan.patchId}
  const commands=[['node','-e',"process.exit(require('node:fs').readFileSync('picker.txt','utf8')==='Save page to journals'?0:1)"]]
  const user=await reviewer(draft.url)
  assert.ok((await p.call('patch.verify',{...ref,commands})).canApply)
  await user.call('patch.apply',{...ref,confirm:true})
  const source=()=>p.call('task.get',{taskId:original.taskId})
  assert.equal((await source()).integration.active,false)
  const failed=await p.call('patch.verify',{...ref,commands:[['node','-e','process.exit(2)']]})
  assert.equal(failed.destinationVerified,false)
  assert.equal((await source()).integration.active,false)
  const passed=await p.call('patch.verify',{...ref,commands})
  assert.equal(passed.destinationVerified,true)
  p.stop()
  assert.equal((await source()).integration.active,true)
  assert.equal((await p.call('project.counterpart',{taskId:original.taskId})).id,draft.id)
  // A reversal outside the tool should also be visible from either entry
  // point, even when staging and HEAD no longer match the original checkout.
  const git=(...args:string[])=>execFileSync('git',['-c','user.name=pilot','-c','user.email=pilot@example.invalid',...args],{cwd:p.checkout})
  const branch=git('branch','--show-current').toString().trim()
  git('switch','--quiet','-c','implementation')
  git('add','picker.txt')
  git('commit','--no-gpg-sign','-qm','Implementation')
  assert.equal((await source()).integration.missing,false)
  git('revert','--no-gpg-sign','--no-edit','HEAD')
  p.stop()
  for (const taskId of [draft.id,original.taskId]) {
    const {integration}=await p.call('task.get',{taskId})
    assert.equal(integration.active,true)
    assert.equal(integration.missing,true)
  }
  git('switch','--quiet',branch)
  writeFileSync(join(p.checkout,'picker.txt'),'Save page to journals')
  assert.equal((await source()).integration.missing,false)
  const restored=await reviewer((await p.call('workspace.url',{taskId:draft.id})).url)
  await restored.call('patch.undo',{...ref,confirm:true})
  assert.equal(readFileSync(join(p.checkout,'picker.txt'),'utf8'),'current')
  for(const taskId of [draft.id,original.taskId]){
    const {integration}=await p.call('task.get',{taskId})
    assert.equal(integration.active,true)
    assert.equal(integration.missing,true)
  }
  assert.equal((await source()).lockedId,original.revisionId)
  const again=await p.call('feedback.submit',{taskId:original.taskId,requestId:'old',text:'bring back the spacing from 1a'})
  assert.equal(again.references[0].revisionId,original.revisionId)
})

test('AC24 · defaults, explicit overrides and Git templates create independent projects',async t=>{
  const p=pilot()
  t.after(()=>p.cleanup())
  mkdirSync(p.env.DESIGN_HOME,{recursive:true,mode:0o700})
  const configured={starter:'react-ui-sdk',explorer:'histoire',execution:'container'}
  writeFileSync(join(p.env.DESIGN_HOME,'settings.json'),JSON.stringify({newProject:configured}))
  assert.deepEqual(await p.call('project.defaults'),configured)
  const base=await p.call('project.create',{trusted:true,brief:'New picker'})
  assert.equal(base.options.starter,configured.starter)
  assert.equal(base.options.explorer,'histoire')
  assert.equal(base.execution,'container')
  assert.match(readFileSync(join(base.checkout,'package.json'),'utf8'),/@ui-sdk\/react/)
  const override=await p.call('project.create',{trusted:true,starter:'static',execution:'native'})
  assert.equal(override.options.explorer,'app')
  assert.equal(override.execution,'native')
  await assert.rejects(p.call('project.create',{trusted:true,starter:'static',options:{explorer:'storybook'}}),/React or Vue/)
  writeFileSync(join(p.checkout,'picker.txt'),'edited outside template')
  const template=await p.call('project.create',{trusted:true,template:p.checkout})
  assert.equal(readFileSync(join(template.checkout,'picker.txt'),'utf8'),'current')
  assert.equal(readFileSync(join(p.checkout,'picker.txt'),'utf8'),'edited outside template')
  assert.notEqual(template.checkout,p.checkout)
  assert.equal(template.baseline,false)
})

test('T4 · relocated backups keep standalone and imported sources, settings and library items independent', async t=>{
  const p=pilot()
  t.after(()=>p.cleanup())
  const home=p.env.DESIGN_HOME
  mkdirSync(home,{recursive:true,mode:0o700})
  const defaults={starter:'static',explorer:'app',execution:'native'}
  writeFileSync(join(home,'settings.json'),JSON.stringify({newProject:defaults}))
  const project=await p.call('project.create',{trusted:true,brief:'Journal'})
  const saved=await p.call('session.export',{taskId:project.id})
  const imported=await p.call('session.import',{trusted:true,path:saved.path})
  const tracked=await p.call('task.bind',{checkout:p.checkout,trusted:true})
  await p.ready(tracked.id)
  const raw=join(p.state,'article.html')
  writeFileSync(raw,'<p>Daily notes</p>')
  const article=await p.call('archive.import',{trusted:true,path:raw})
  const before=readFileSync(join(project.checkout,'index.html'),'utf8')
  const box={taskId:tracked.id}
  const item=await p.call('reference.add',{...box,data:'data:image/svg+xml;base64,'+Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><rect width="8" height="8"/></svg>').toString('base64')})
  await p.call('reference.save',{...box,id:item.id})
  await assert.rejects(p.call('service.backup',{path:join(home,'tasks','nested')}),/outside/)
  const path=join(p.state,'snapshot')
  await p.call('service.backup',{path})
  p.stop()
  rmSync(home,{recursive:true})
  p.env.DESIGN_HOME=join(p.state,'moved')
  renameSync(path,p.env.DESIGN_HOME)
  assert.deepEqual(await p.call('project.defaults'),defaults)
  for(const task of [project,imported,article]){
    const recovered=await p.call('task.get',{taskId:task.id})
    assert.ok(recovered.checkout.startsWith(p.env.DESIGN_HOME+'/'))
    if(task===article) {
      assert.match(await (await fetch(recovered.revisions[0].url)).text(),/Daily notes/)
    } else assert.equal(readFileSync(join(recovered.checkout,'index.html'),'utf8'),before)
  }
  assert.equal((await p.call('task.get',box)).checkout,p.checkout)
  await p.call('reference.import',{taskId:project.id,id:item.id})
  assert.equal((await p.call('reference.read',{taskId:project.id,id:item.id})).material.width,36)
  p.stop()
  assert.ok((await p.call('task.get',{taskId:project.id})).checkout.startsWith(p.env.DESIGN_HOME+'/'))
})

test('AC56 · discovery and Studio show required isolation before trust', async t=>{
  const p=pilot()
  t.after(()=>p.cleanup())
  mkdirSync(join(p.checkout,'.agentic-design'))
  writeFileSync(join(p.checkout,'.agentic-design/project.json'),JSON.stringify({execution:'container'}))
  writeFileSync(join(p.checkout,'index.html'),'<main>Reader</main>')
  const info=JSON.parse(execFileSync(p.env.DESIGN_BIN,['discover',p.checkout],{env:p.env,encoding:'utf8'}))
  assert.equal(info.containerRequired,true)
  const {url}=await p.call('studio.url')
  const browser=await chromium.launch()
  t.after(()=>browser.close())
  const page=await browser.newPage()
  page.setDefaultTimeout(7500)
  await page.goto(url)
  await page.getByLabel('Local Git checkout').fill(p.checkout)
  await page.getByRole('button',{name:'Find components'}).click()
  const engine=page.getByLabel('Build environment')
  await engine.waitFor()
  assert.equal(await engine.isDisabled(),true)
  assert.match(await engine.textContent()??'',/Docker required/)
  assert.equal((await p.call('task.list')).length,0)
})
