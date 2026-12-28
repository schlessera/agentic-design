// Run after npm run package with DESIGN_REACT_EMBED_TESTS=1 and the React /
// Storybook starter dependencies in npm's cache. No registry access is used.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import { chromium } from 'playwright'
import { build } from 'vite'
import { releaseName } from '../scripts/package-smoke.ts'
import { create } from '../starters/create.ts'
import type { DesignEvent, Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

type Project = ReturnType<typeof pilot>
type TaskLink = { id: string; url: string }
type Slot = { id: string; label: string; dir: string }

// The host backend uses the installed SDK with task-scoped pairing links.
// The React bundle receives only display names, IDs and one-use frame links.
async function reactHost(t: TestContext, p: Project, links: TaskLink[], example = 'EmbeddedWorkspace') {
  const host = join(p.state,'host')
  mkdirSync(host)
  const sdk = releaseName + '/runtime/sdk'
  execFileSync('tar',['-xzf',resolve('target/package',releaseName+'.tar.gz'),'-C',p.state,sdk])
  const {dependencies} = JSON.parse(readFileSync(join(p.checkout,'package.json'),'utf8'))
  dependencies['@agentic-design/sdk'] = 'file:../'+sdk
  const manifest = join(host,'package.json')
  writeFileSync(manifest, JSON.stringify({private:true,type:'module',dependencies}))
  execFileSync('npm',['install','--offline','--ignore-scripts','--no-fund','--no-audit'],{cwd:host})
  const entry = createRequire(manifest).resolve('@agentic-design/sdk')
  const { DesignClient }: typeof import('../sdk/client.ts') = await import(pathToFileURL(entry).href)
  const tasks = await Promise.all(links.map(async ({url,id})=>{
    const endpoint = new URL(url)
    const code = new URLSearchParams(endpoint.hash.slice(1)).get('pair')
    const response = await fetch(endpoint.origin + '/api/workspace.pair',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code}),
    })
    assert.ok(response.ok)
    const client = new DesignClient(endpoint.origin,(await response.json()).token)
    const visible = await client.tasks()
    assert.deepEqual(visible.map(item=>item.id),[id])
    for (const other of links.filter(task=>task.id!==id)) {
      await assert.rejects(client.get(other.id),/another task/)
    }
    await assert.rejects(client.call('workspace.embed',{taskId:id}),/unavailable/)
    const [item] = visible
    return {id:item.id,name:item.name,story:item.story}
  }))
  const picker = tasks.find(item=>item.story === 'picker--default')!
  assert.ok(picker)
  cpSync('examples/embedded-react/'+example+'.jsx',join(host,'Example.jsx'))
  writeFileSync(join(host,'index.html'),'<div id="root"></div><script type="module" src="/main.jsx"></script>')
  writeFileSync(join(host,'main.jsx'),`
    import React from 'react'
    import {createRoot} from 'react-dom/client'
    import Example from './Example.jsx'
    async function requestLink(id,tool='') {
      const response = await fetch('/open/'+id+'/'+tool,{method:'POST'})
      if (!response.ok) throw new Error('Unable to open this task')
      return (await response.json()).url
    }
    createRoot(document.querySelector('#root')).render(
      <Example tasks={${JSON.stringify(tasks)}} taskId={${JSON.stringify(picker.id)}} requestLink={requestLink} />)
  `)
  await build({root:host,configFile:false,logLevel:'error'})
  const site = join(host,'dist')
  const files = new Map(readdirSync(site,{recursive:true,encoding:'utf8'})
    .filter(name=>name.endsWith('.html') || name.endsWith('.js'))
    .map(name=>['/'+name,readFileSync(join(site,name))]))
  const server = createServer(async (req,res)=>{
    const path = req.url === '/' ? '/index.html' : req.url!
    if ('http://'+req.headers.host !== origin) return res.writeHead(403).end()
    if (req.method === 'GET' && files.has(path)) {
      return res.writeHead(200,{'Content-Type':path.endsWith('.js')?'text/javascript':'text/html'}).end(files.get(path))
    }
    const [,open,id,tool] = path.split('/')
    const task = open === 'open' && tasks.find(item=>id === item.id)
    if (req.method !== 'POST' || req.headers.origin !== origin || !task) return res.writeHead(403).end()
    try {
      const {url} = await p.call('workspace.embed',{taskId:task.id,origin,tool:tool || undefined})
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify({url}))
    } catch { res.writeHead(503).end() }
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close()})
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:'+address.port
  return {origin,picker}
}

// A native React and Storybook project, with alternatives that only change the
// visible label of the picker.
async function pickerProject(t: TestContext, labels: string[]) {
  const p = pilot()
  t.after(()=>p.cleanup())
  const {call,checkout,state} = p
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  await create(join(state,'starter'),'react',{explorer:'storybook'})
  cpSync(join(state,'starter'),checkout,{recursive:true})
  writeFileSync(join(checkout,'.npmrc'),'offline=true\n')
  // The visible labels change. Keep one stable form control identity across designs.
  const component = join(checkout,'src/Picker.jsx')
  writeFileSync(component,readFileSync(component,'utf8').replace('<select ', '<select name="destination" '))
  async function start(name:string,story:string,brief?:string) {
    const task = await call('task.bind',{checkout,trusted:true,name,story,brief,count:labels.length,delegate:true,
      options:{explorer:'storybook'}})
    for (let i=0;i<600;i++) {
      const current:Task = await call('task.get',{taskId:task.id})
      const baseline = current.revisions[0]
      if (baseline.status === 'failed') assert.fail(baseline.error)
      if (baseline.status === 'ready') {
        assert.equal(baseline.framework,'react')
        assert.equal(baseline.explorer,'storybook')
        return task
      }
      await delay(100)
    }
    assert.fail('Timed out waiting for native Storybook')
  }
  const task = await start('Picker','picker--default','Compare picker labels')
  const taskId = task.id
  const {slots}: {slots:Slot[]} = await call('round.reserve',{taskId,eventId:task.events[0].id})
  const alternatives = []
  for (const [index,slot] of slots.entries()) {
    const file = join(slot.dir,'src/Picker.jsx')
    writeFileSync(file,readFileSync(file,'utf8').replace('Destination',labels[index]))
    const input = {taskId,revisionId:slot.id}
    const {observationId,screenObservationId,imagePath} = await call('preview.build',input)
    await call('review.record',{...input,observationId,screenObservationId,screenPassed:true,note:'Checked '+labels[index]})
    alternatives.push({...slot,observationId,imagePath})
  }
  return {p,start,task,taskId,alternatives}
}

// The pages load only from this machine.
async function openPage(t: TestContext, origin: string) {
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:1540,height:1000}})
  page.setDefaultTimeout(12_000)
  const errors:string[] = []
  page.on('pageerror',err=>errors.push(err.stack ?? err.message))
  await page.route('**/*',route=>{
    const {hostname} = new URL(route.request().url())
    return hostname === '127.0.0.1' || hostname.endsWith('.localhost') ? route.continue() : route.abort()
  })
  await page.goto(origin)
  return {page,errors}
}

test('AC59 · packaged SDK in React embeds Vue and independent React Storybook previews',{
  timeout:240_000,skip:process.env.DESIGN_REACT_EMBED_TESTS !== '1',
},async t=>{
  const labels = ['Save in','Choose a folder']
  const {p,start,task,taskId,alternatives} = await pickerProject(t,labels)
  const {call} = p
  assert.deepEqual(alternatives.map(s=>s.label),['1a','1b'])
  const other = await start('Notes','app--annotate')
  const {origin,picker} = await reactHost(t,p,[other,task])
  assert.equal(picker.id,taskId)
  const {page,errors} = await openPage(t,origin)
  const hostButton = (name:string)=>page.getByRole('button',{name,exact:true})
  const status = (text:string)=>page.getByText(text,{exact:true}).waitFor()
  const frame = page.locator('iframe[title="Agentic Design workspace"]')
  const app = frame.contentFrame()
  const button = (name:string)=>app.getByRole('button',{name,exact:true})
  await hostButton(picker.name!).press('Enter')
  await status('Ready · Picker')
  const firstFrame = await frame.elementHandle()
  const nested = app.locator('iframe[data-revision-id]')
  const previews = [task.revisions[0],...alternatives].map(({id})=>app.frameLocator('iframe[data-revision-id="'+id+'"]'))
  for (const [i,preview] of previews.entries()) {
    await preview.getByRole('combobox',{name:['Destination',...labels][i]}).waitFor()
  }
  const origins = await nested.evaluateAll(frames=>frames.map(f=>new URL((f as HTMLIFrameElement).src).origin))
  assert.equal(new Set([origin,new URL(task.url).origin,...origins]).size,5)
  const trigger = previews[1].getByRole('combobox')
  await trigger.focus()
  await page.keyboard.press('Home')
  for (const preview of previews) await preview.locator('select:has(option:first-child:checked)').waitFor()
  assert.ok(await frame.evaluate(node=>document.activeElement===node))
  assert.equal(await trigger.evaluate(()=>sessionStorage.getItem('design.session')),null)
  await page.keyboard.press('ArrowDown')
  for (const preview of previews) await preview.locator('select:has(option:nth-child(2):checked)').waitFor()
  await page.keyboard.press('Shift+Tab')
  await app.locator('button:focus').waitFor()
  const decided = page.waitForResponse(r=>r.url().endsWith('/api/decision.set'))
  await button('Me').click()
  assert.ok((await decided).ok())
  const regions = ['Heading','Menu']
  for (const [i,item] of alternatives.entries()) {
    await button('Reference '+item.label).click()
    await app.getByLabel('Reference image').selectOption(item.observationId)
    await button('View attachment').click()
    const image = app.getByRole('dialog').getByRole('img')
    await image.waitFor()
    assert.ok(await image.getAttribute('src') === 'data:image/png;base64,'+readFileSync(item.imagePath,'base64'),
      'Attachment does not match the reviewed render for '+item.label)
    await page.keyboard.press('Escape')
    await button('Add reference').click()
    const dialog = app.getByRole('dialog')
    await dialog.getByLabel('Part of the design').fill(regions[i])
    await dialog.getByRole('button',{name:'Add reference'}).click()
  }
  const text = 'Combine the heading with the second menu.'
  await app.getByLabel('Message to agent').fill(text)
  const posted = page.waitForResponse(r=>r.url().endsWith('/api/feedback.submit'))
  await button('Send message').click()
  const receipt:DesignEvent = await (await posted).json()
  assert.deepEqual(receipt.references?.map(r=>[r.revisionId,r.observationId,r.region,r.view]),
    alternatives.map((item,i)=>[item.id,item.observationId,regions[i],'component']))
  await assert.rejects(call('direction.lock',{taskId,revisionId:alternatives[1].id}),/reviewer/i)
  await hostButton('Refresh').click()
  await status('Updated · Picker')
  await hostButton('Notes').click()
  await status('Ready · Notes')
  assert.equal(await firstFrame!.evaluate(node=>node.isConnected),false)
  await nested.contentFrame().getByLabel('Description').waitFor()
  assert.equal(await app.getByText(text).count(),0)
  assert.equal(await button('Agent').getAttribute('aria-pressed'),'true')
  assert.deepEqual((await call('task.get',{taskId:other.id})).events,[])
  await hostButton('Picker').click()
  await status('Ready · Picker')
  // The workspace is ready before the native stories finish loading.
  await Promise.all(previews.map(preview=>preview.getByRole('combobox').waitFor()))
  assert.deepEqual(errors,[])
  p.stop()
  await status('Disconnected')
  await hostButton('Reconnect').click()
  await status('Ready · Picker')
  await app.getByText(text,{exact:true}).waitFor()
  assert.equal(await button('Me').getAttribute('aria-pressed'),'true')
  await previews[2].getByRole('combobox',{name:labels[1]}).focus()
  await hostButton('Close').evaluate(node=>(node as HTMLButtonElement).click())
  await frame.waitFor({state:'detached'})
  assert.equal(await hostButton('Picker').evaluate(node=>node===document.activeElement),true)
  // A denied task switch must not leave the previous workspace mislabeled.
  await hostButton('Picker').press('Enter')
  await status('Ready · Picker')
  await Promise.all(previews.map(preview=>preview.getByRole('combobox').waitFor()))
  await page.route(origin+'/open/'+other.id+'/',route=>route.fulfill({status:403}),{times:1})
  await hostButton('Notes').click()
  await status('Unable to open task')
  await frame.waitFor({state:'detached'})
  assert.equal(await page.locator('nav button[aria-pressed=true]').count(),0)
  const standalone = new URL((await call('workspace.url',{taskId})).url)
  standalone.searchParams.set('focus',alternatives[1].id)
  await page.goto(standalone.href)
  await page.getByText(text,{exact:true}).waitFor()
  assert.equal(await page.getByLabel('Reference design').inputValue(),alternatives[1].id)
  await page.getByRole('button',{name:'1a · Heading'}).click()
  assert.equal(await page.getByLabel('Reference design').inputValue(),alternatives[0].id)
  await page.getByText('Task details').click()
  await page.getByText('Reserved by you',{exact:true}).waitFor()
  const saved:Task = await call('task.get',{taskId})
  assert.deepEqual(saved.events.find(item=>item.id===receipt.id)?.references,receipt.references)
  await assert.rejects(call('decision.set',{taskId,decision:'agent'}),/reserved/)
  assert.deepEqual(errors,[])
})

test('AC60 · the packaged SDK adds a comparison and then a feedback panel to a React host',{
  timeout:240_000,skip:process.env.DESIGN_REACT_EMBED_TESTS !== '1',
},async t=>{
  const labels = ['Save in','Choose a folder','Folder','Keep it in']
  const {p,task,taskId,alternatives} = await pickerProject(t,labels)
  const {call,checkout} = p
  const viewed = alternatives[3]
  assert.equal(viewed.label,'1d')
  const {origin} = await reactHost(t,p,[task],'SeparateTools')
  const {page,errors} = await openPage(t,origin)
  const viewer = page.getByRole('region',{name:'comparison'}).frameLocator('iframe')
  const panel = page.getByRole('region',{name:'feedback'}).frameLocator('iframe')
  await page.getByText('comparison · Ready',{exact:true}).waitFor()
  for (const [i,{id}] of [task.revisions[0],...alternatives].entries()) {
    await viewer.frameLocator('iframe[data-revision-id="'+id+'"]').getByRole('combobox',{name:['Destination',...labels][i]}).waitFor()
  }
  assert.equal(await page.locator('iframe').count(),1)
  await viewer.getByRole('button',{name:'Reference 1d',exact:true}).click()
  await page.getByText('Selected · 1d',{exact:true}).waitFor()

  await page.getByRole('button',{name:'Feedback',exact:true}).click()
  await page.getByText('feedback · Ready',{exact:true}).waitFor()
  await panel.locator('[aria-label="Reference design"]:has(option[value="'+viewed.id+'"]:checked)').waitFor()

  // The source changes while the reviewer types. 1d on the canvas is then a new
  // revision, and the feedback keeps the one that the reviewer saw.
  await panel.getByLabel('Message to agent').fill('Keep this label')
  const styles = join(checkout,'src/styles.css')
  writeFileSync(styles,readFileSync(styles,'utf8')+'\nbody { background: #fefefe }\n')
  await call('task.refresh',{taskId})
  const replaced = async ()=>{
    const current:Task = await call('task.get',{taskId})
    if (current.refresh?.status === 'failed') assert.fail(JSON.stringify(current.refresh))
    return current.refresh?.status === 'ready' && current.revisions.find(r=>r.id === viewed.id)!.superseded
  }
  for (let i=0;i<900 && !await replaced();i++) await delay(100)
  await panel.getByText('1d · earlier').first().waitFor()
  assert.equal(await panel.getByLabel('Message to agent').inputValue(),'Keep this label')
  const posted = page.waitForResponse(r=>r.url().endsWith('/api/feedback.submit'))
  await panel.getByRole('button',{name:'Send message'}).click()
  const receipt:DesignEvent = await (await posted).json()
  assert.equal(receipt.revisionId,viewed.id)
  const saved:Task = await call('task.get',{taskId})
  assert.equal(saved.events.find(item=>item.id === receipt.id)?.revisionId,viewed.id)
  // Every design is still the React component in the project's own Storybook.
  for (const revision of saved.revisions) {
    assert.deepEqual([revision.framework,revision.explorer],['react','storybook'],revision.label)
  }
  assert.deepEqual(errors,[])

  // The app itself does not know that it was designed here.
  // Building the host page above set NODE_ENV to production, which omits Vite.
  for (const command of [['install','--include=dev','--ignore-scripts','--no-fund','--no-audit'],['run','build']]) {
    execFileSync('npm',command,{cwd:checkout,stdio:'pipe'})
  }
  const files = readdirSync(checkout,{recursive:true,encoding:'utf8'})
  assert.deepEqual(files.filter(name=>/agentic-design/.test(name)),[])
  for (const name of files.filter(name=>/^(package.*\.json|dist\/.*\.(js|html|css))$/.test(name))) {
    assert.doesNotMatch(readFileSync(join(checkout,name),'utf8'),/agentic-design/,name)
  }
})
