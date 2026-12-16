import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Page } from 'playwright'
import { pilot } from './fixture.ts'
import { selectedPreview } from '../sdk/explorer.ts'
import type { DesignSelection } from '../sdk/inspector.ts'

const workspace = 'http://workspace.localhost'
const bridge = await readFile(new URL('../adapters/explorers/bridge.js',import.meta.url),'utf8')
async function modules(page:Page) {
  const sources = ['explorer','inspector']
  for (const module of sources) {
    const source = await readFile(new URL('../sdk/' + module + '.ts',import.meta.url),'utf8')
    await page.route('**/sdk/'+module+'.ts',route => route.fulfill({contentType:'text/javascript',body:stripTypeScriptTypes(source)}))
  }
  await page.route('**/adapters/explorers/bridge.js',route => route.fulfill({contentType:'text/javascript',body:bridge}))
  await page.route('**/__design-bridge.js',route => route.fulfill({contentType:'text/javascript',body:bridge}))
}

test('Explorer bridge matches a reordered radio, rejects divergence and intercepts inspect without activating the app',async t=>{
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await modules(page)
  await page.route('**/preview.html',route => {
    const values = route.request().url().includes('first.') ? ['a','b','c'] : ['b','a']
    return route.fulfill({contentType:'text/html',body:`
      <script src="/__design-bridge.js" defer></script>
      <section data-component="Picker">
        ${values.map(value => '<label><input type="radio" name="model" data-model="'+value+'" value="'+value+'" '+(value==='a'?'checked':'')+'>'+value+'</label>').join('')}
        <button onclick="this.textContent='Activated'">Open action</button>
      </section>`})
  })
  await page.route(workspace+'/',route => route.fulfill({contentType:'text/html',body:`
    <iframe src="http://first.localhost/preview.html"></iframe>
    <iframe src="http://second.localhost/preview.html"></iframe>
    <button id="inspect">Inspect</button>
    <output></output>
    <script type="module">
    import {connectPreview} from '/sdk/explorer.ts'
    window.addEventListener('load',()=>{
      const [a,b]=document.querySelectorAll('iframe')
      const out = document.querySelector('output')
      let ready=0
      const init=()=>{if(++ready===2)out.textContent='Ready'}
      const target=connectPreview(b,{ready:init,synced:value=>out.textContent=String(value),mismatch:value=>out.textContent=value})
      const source=connectPreview(a,{
        ready:init,action:value=>target.send(value),escaped:()=>out.textContent='Escaped',
        selected:value=>out.textContent=value.component+' / '+value.label,
      })
      document.querySelector('#inspect').onclick=()=>source.inspect(true)
    })
    </script>`}))
  await page.goto(workspace)
  await page.getByText('Ready').waitFor()
  const source = page.frameLocator('iframe').first()
  const target = page.frameLocator('iframe').last()
  const radio = (name:string) => source.getByRole('radio',{name})
  await radio('a').focus()
  await page.keyboard.press('ArrowRight')
  await page.getByText('true',{exact:true}).waitFor()
  assert.equal(await target.getByRole('radio',{name:'b'}).isChecked(),true)
  assert.equal(await radio('b').evaluate(el=>el === document.activeElement),true)
  await radio('c').check()
  await page.getByText('No matching control in this view').waitFor()
  assert.equal(await target.getByRole('radio',{name:'b'}).isChecked(),true)
  const button = source.getByRole('button',{name:'Open action'})
  await page.getByText('Inspect').click()
  await source.locator('[data-design-inspect]').waitFor({state:'attached'})
  await button.click()
  await page.getByText('Picker / Open action').waitFor()
  await page.getByText('Inspect').click()
  await source.locator('[data-design-inspect]').waitFor({state:'attached'})
  await button.focus()
  await page.keyboard.press('Escape')
  await page.getByText('Escaped').waitFor()
  await button.click()
  await source.getByText('Activated').waitFor()
})

test('Development Design this preserves native inputs, visible state and selected region in the workspace fragment', async t=>{
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:720,height:800}})
  page.setDefaultTimeout(5000)
  await modules(page)
  for(const [path,id] of [
    ['/iframe.html?id=picker--open&args=label:Hello','picker--open'],
    ['/__sandbox.html?storyId=picker&variantId=open','picker--open'],
    ['/settings',undefined],
  ] as const) {
    await page.route(workspace+path,route => route.fulfill({contentType:'text/html',body:`
      <html data-theme="dark"><body>
      <button onclick="this.textContent='Sent'">Send note</button>
      <input checked type="checkbox" aria-label="Remember">
      <script type="module">
        import {installDesignTools,designURL} from '/sdk/inspector.ts'
        installDesignTools({launch:context=>{
          document.body.dataset.url=designURL('http://127.0.0.1:2000/?task=sample#pair=once', context)
        }})
      </script></body></html>`}))
    await page.goto(workspace+path)
    await page.getByRole('button',{name:'Inspect'}).click()
    await page.getByRole('button',{name:'Send note'}).click()
    await page.getByRole('button',{name:'Design this'}).click()
    const result = await page.locator('body').getAttribute('data-url')
    assert.ok(result)
    const input = new URLSearchParams(new URL(result).hash.slice(1))
    assert.equal(input.get('pair'),'once')
    const selection = JSON.parse(input.get('selection')!)
    assert.equal(selection.story,id)
    if (path.includes('iframe')) assert.deepEqual(selection.controls,{label:'Hello'})
    assert.equal(selection.region.label,'Send note')
    assert.equal(selection.region.component,undefined)
    assert.ok(selection.region.rect.width>0 && selection.region.styles.fontSize)
    assert.equal(selection.width,720)
    assert.equal(selection.theme,'dark')
    assert.equal(selection.observed[0].state,true)
    assert.equal(selection.match,'unverified')
    await page.getByRole('button',{name:'Send note'}).click()
    await page.getByText('Sent').waitFor()
  }
})

test('Library simulation keeps the original story control, form focus and light/dark transitions intact',async t=>{
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await modules(page)
  await page.route('**/iframe.html?*',route => route.fulfill({contentType:'text/html',body:`
    <div id="storybook-root"><label>Destination<select><option>Personal</option><option>Team</option></select></label></div>
    <script src="/__design-bridge.js" defer></script>`}))
  await page.route(workspace+'/',route=>route.fulfill({contentType:'text/html',body:`
    <iframe src="http://first.localhost/iframe.html?id=picker&designSimulation=settings" width="320" height="640"></iframe>
    <iframe src="http://second.localhost/iframe.html?id=picker" width="320" height="640"></iframe>
    <button>Light</button>
    <script type="module">
    import {connectPreview} from '/sdk/explorer.ts'
    window.addEventListener('load',()=>{
      const frame = document.querySelector('iframe')
      const target = connectPreview(frame,{ready:()=>target.theme('dark')})
      document.querySelector('button').onclick=()=>target.theme('light')
    })
    </script>`}))
  await page.goto(workspace)
  const simulation = page.frameLocator('iframe').first()
  const component = page.frameLocator('iframe').last()
  await simulation.locator('html[data-theme=dark]').waitFor()
  await simulation.getByText('Simulated screen').waitFor()
  assert.equal(await component.getByText('Simulated screen').count(),0)
  const name = simulation.getByLabel('Project name')
  await name.focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('ArrowDown')
  assert.equal(await simulation.getByLabel('Destination').inputValue(),'Team')
  assert.equal(await component.getByLabel('Destination').inputValue(),'Personal')
  assert.equal(await simulation.locator('html').evaluate(el=>el.scrollWidth <= innerWidth),true)
  await page.getByText('Light').click()
  await simulation.locator('html[data-theme=light]').waitFor()
})

test('Design this replays the observed state in a paired workspace and flags an unreplayable change',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const html = `<html data-theme="dark"><body>
    <button aria-expanded="false" data-design-sync="open" onclick="const next = this.getAttribute('aria-expanded') !== 'true';this.setAttribute('aria-expanded',next);document.querySelector('section').hidden=!next">Show models</button>
    <section hidden><label><input type="radio" name="model" checked value="a">Everyday</label>
    <label><input type="radio" name="model" value="b">Reasoning</label></section>
    <button onclick="this.textContent='Sent'">Send note</button></body></html>`
  await writeFile(p.env.DESIGN_STORYBOOK_ADAPTER,`
    import {mkdirSync,writeFileSync} from "node:fs"
    const site=process.argv[3]
    mkdirSync(site)
    writeFileSync(site+'/index.html',${JSON.stringify(html)})
    console.log(JSON.stringify({path:'/index.html',explorer:'app'}))`)
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true})
  const baseline = await p.ready(task.id)
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const dev = await browser.newPage({viewport:{width:420,height:680}})
  const canvas = await browser.newPage()
  dev.setDefaultTimeout(5000)
  canvas.setDefaultTimeout(7000)
  await modules(dev)
  await dev.route(workspace+'/',route => route.fulfill({contentType:'text/html',body:html.replace('</body>',`
    <script type="module">
    import {installDesignTools} from '/sdk/inspector.ts'
    installDesignTools({launch:context=>document.body.dataset.result=JSON.stringify(context)})
    </script></body>`)}))
  await dev.goto(workspace)
  await dev.getByRole('button',{name:'Show models'}).click()
  await dev.getByRole('radio',{name:'Reasoning'}).check()
  const launch = async (target:string) => {
    await dev.getByRole('button',{name:'Design this'}).click()
    const result = await dev.locator('body').getAttribute('data-result')
    assert.ok(result)
    const selection = JSON.parse(result) as DesignSelection
    assert.ok(selection.actions?.some(a=>a.key==='open'))
    const url = new URL(target)
    const fragment = new URLSearchParams(url.hash.slice(1))
    fragment.set('selection',result)
    url.hash = fragment.toString()
    await canvas.goto(url.href)
    return selection
  }
  await launch(task.url)
  await canvas.getByText('Observed state matched',{exact:true}).waitFor()
  const current = canvas.frameLocator('iframe[title="Current preview"]')
  assert.equal(await current.getByRole('radio',{name:'Reasoning'}).isChecked(),true)
  assert.equal(await current.locator('html').getAttribute('data-theme'),'dark')
  const inspect = () => p.call('preview.foundations',{taskId:task.id,revisionId:baseline.id,view:'screen'})
  const agent = (await inspect()).foundations
  assert.equal(agent.theme,'dark')
  assert.equal(agent.width,420)
  assert.ok(agent.controls.some((c:{label:string;state:string})=>c.label==='Reasoning' && c.state==='Selected'))
  await dev.getByRole('button',{name:'Send note'}).click()
  await canvas.goto('about:blank')
  await launch((await p.call('workspace.url',{taskId:task.id})).url)
  await canvas.getByText('Unverified · Visible content differs',{exact:true}).waitFor()
  await assert.rejects(inspect(),/Unverified selection.*Visible content differs/)
  assert.equal(await current.getByRole('button',{name:'Send note'}).isVisible(),true)
  await canvas.locator('.design-selection summary').click()
  await canvas.getByRole('button',{name:'Clear imported selection'}).click()
  await canvas.locator('.design-selection').waitFor({state:'detached'})
  assert.equal((await p.call('task.get',{taskId:task.id})).viewSettings.selection,null)
})

if(process.env.DESIGN_EXPLORER_TESTS === '1') {
  for (const explorer of ['storybook','histoire'] as const) {
    test('Design this · '+explorer+' restore in the actual Vue workspace',{timeout:150000},async t=>{
      const p=pilot()
      t.after(()=>p.cleanup())
      p.env.DESIGN_STORYBOOK_ADAPTER='adapters/explorers/build.ts'
      const task = await p.call('project.create',{trusted:true,starter:'vue-ui-sdk',baseline:true,story:'app--choose',options:{explorer}})
      const deadline = Date.now()+120000
      let current = task.revisions[0]
      while (['draft','building'].includes(current.status) && Date.now()<deadline) {
        await delay(250)
        current = (await p.call('task.get',{taskId:task.id})).revisions[0]
      }
      assert.equal(current.status,'ready',current.error ?? 'Native build timed out')
      const context:DesignSelection = {
        explorer,story:'picker--disabled',controls:{disabled:false},theme:'dark',width:390,height:640,
        observed:[],match:'unverified',pathname:explorer==='storybook'?'/iframe.html':'/__sandbox.html',
      }
      const source = selectedPreview(current.url,current.catalog,context)
      assert.ok(source.url)
      const browser = await chromium.launch()
      t.after(()=>browser.close())
      const dev = await browser.newPage({viewport:{width:390,height:640}})
      const canvas = await browser.newPage()
      for (const page of [dev,canvas]) page.setDefaultTimeout(8000)
      await modules(dev)
      await dev.goto(source.url)
      const active = explorer === 'storybook' ? dev.mainFrame() : dev.frames()[1]
      await active.getByRole('combobox').waitFor()
      if (explorer === 'histoire') await dev.locator('body[data-design-controls=applied]').waitFor()
      await active.addScriptTag({type:'module',content:`
        import {installDesignTools,designURL} from '/sdk/inspector.ts'
        installDesignTools({
          ${explorer==='histoire' ? 'controls:()=>({disabled:false}),' : ''}
          launch:context=>document.body.dataset.result=designURL(${JSON.stringify(task.url)},context)
        })
      `})
      await active.getByRole('combobox').click()
      await active.getByRole('option',{name:'Personal'}).waitFor()
      await active.getByRole('button',{name:'Design this'}).click()
      const target = await active.locator('body').getAttribute('data-result')
      assert.ok(target)
      await canvas.goto(target)
      await canvas.getByText('Observed state matched',{exact:true}).waitFor()
      const preview = canvas.frameLocator('iframe[title="Current preview"]')
      const targetFrame = explorer === 'storybook' ? preview : preview.frameLocator('[data-design-histoire]')
      await targetFrame.getByRole('option',{name:'Personal'}).waitFor()
      assert.equal(await targetFrame.getByRole('combobox').getAttribute('aria-expanded'),'true')
      const stored = (await p.call('task.get',{taskId:task.id})).viewSettings.selection
      assert.equal(stored.story,context.story)
      assert.equal(String(stored.controls.disabled),'false')
      const {foundations} = await p.call('preview.foundations',{taskId:task.id,revisionId:current.id})
      assert.equal(foundations.width,390)
      assert.equal(foundations.theme,'dark')
      assert.ok(foundations.controls.some((c:{role:string;state:string})=>c.role==='combobox' && c.state==='Open'))
      // The image used for the reveal gate must show this opened picker,
      // even though the task originally opened on a different story.
      const taskId = task.id
      const event = await p.call('feedback.submit',{taskId,requestId:'review-picker',text:'Keep the opened choices visible'})
      const draft = await p.call('round.reserve',{taskId,eventId:event.id})
      const sourceFile = draft.dir+'/src/Picker.vue'
      await writeFile(sourceFile,(await readFile(sourceFile,'utf8')).replace('>Destination<','>Save in<'))
      const input = {taskId,revisionId:draft.id}
      const built = await p.call('preview.build',input)
      const replay = await p.call('preview.capture',input)
      assert.equal(built.url,replay.url)
      assert.deepEqual(await readFile(built.imagePath),await readFile(replay.imagePath))
      const image = (await p.call('task.get',{taskId})).revisions[1].observations[0]
      assert.equal(image.selection.story,context.story)
      assert.equal(image.selection.actions.length,stored.actions.length)
      assert.ok(!('catalog' in image))
    })
  }
}

test('AC25 · agent and canvas inspect real type, color, spacing, scoped tokens and live controls',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  p.env.DESIGN_STORYBOOK_ADAPTER='adapters/explorers/build.ts'
  await writeFile(p.checkout+'/index.html',`<!doctype html>
    <style>
      :root { --ink:#285078; --space:11px }
      [data-component=RegionPicker]{--local-radius:9px;display:grid;gap:var(--space)}
      h1 { font:600 19px/26px Georgia;color:var(--ink);margin:0 }
      button{border-radius:var(--local-radius);padding:var(--space);color:white;background:var(--ink)}
      @media(min-width: 700px){h1{font-size:29px}}
    </style>
    <section data-component="RegionPicker">
      <h1>Delivery region</h1>
      <button aria-pressed="false" onclick="this.setAttribute('aria-pressed','true')">Northern territory</button>
    </section>
    <button hidden>Not available</button>`)
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'auto'})
  const current = await p.ready(task.id)
  const {foundations} = await p.call('preview.foundations',{taskId:task.id,revisionId:current.id,width:800,height:640})
  assert.equal(foundations.width,800)
  assert.equal(foundations.controls.length,1)
  assert.equal(foundations.controls[0].component,'RegionPicker')
  assert.equal(foundations.controls[0].radius,'9px')
  assert.equal(foundations.typography[0].size,'29px')
  assert.equal(foundations.typography[0].family,'Georgia')
  assert.ok(foundations.spacing.some((s:{property:string;value:string})=>s.property==='gap' && s.value==='11px'))
  assert.ok(foundations.tokens.some((s:{name:string})=>s.name==='--local-radius'))
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:1600,height:940}})
  page.setDefaultTimeout(7500)
  await page.goto(task.url)
  const live = page.frameLocator('iframe[title="Current preview"]')
  const trigger = live.getByRole('button',{name:'Northern territory'})
  await trigger.waitFor()
  await page.getByRole('button',{name:'Design foundations'}).click()
  const inspector = page.getByRole('complementary',{name:'Design foundations'})
  await inspector.getByText('rgb(40, 80, 120)').waitFor()
  await inspector.getByText('--local-radius').waitFor()
  await inspector.getByText('Georgia · 19px / 26px · 600').waitFor()
  await inspector.getByRole('button',{name:/Northern territory.*RegionPicker/}).click()
  await live.locator('[data-design-locate]').waitFor()
  assert.equal(await trigger.getAttribute('aria-pressed'),'false')
  await trigger.click()
  await inspector.getByText(/RegionPicker.*Selected/).waitFor()
  await inspector.getByRole('button',{name:'Close foundations'}).click()
  await inspector.waitFor({state:'detached'})
  assert.equal(await trigger.getAttribute('aria-pressed'),'true')
})

test('Inspector captures can select the last story in a catalog larger than the Linux argument limit',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  await writeFile(p.env.DESIGN_STORYBOOK_ADAPTER,`
    import {mkdirSync,writeFileSync} from "node:fs"
    const site=process.argv[3]
    mkdirSync(site)
    writeFileSync(site+'/iframe.html','<div id="storybook-root"><button>Choice</button></div>' +
      '<script>document.querySelector("button").textContent += " " + new URLSearchParams(location.search).get("id").split("--")[1]</script>')
    const catalog=Array.from({length:1000},(_,i)=>({
      id:'choice--'+i,title:'Components / Choice / Example '+i,
      source:'src/components/Choice/Choice'+Math.floor(i/2)+'.stories.tsx',path:'/iframe.html?id=choice--'+i
    }))
    console.log(JSON.stringify({path:catalog[0].path,screenPath:catalog[102].path+'&open=1',explorer:'storybook',catalog}))`)
  const {id:taskId} = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'choice--0',delegate:true})
  const current = await p.ready(taskId)
  assert.ok(Buffer.byteLength(JSON.stringify(current.catalog))>128*1024)
  const selection = {
    explorer:'storybook',story:'choice--999',theme:'system',width:420,height:680,
    controls:{},observed:[],actions:[],visibleTextDigest:'10-68d33c03', // "Choice 999"
  }
  await p.call('comparison.set',{taskId,selection,step:'stale-step'})
  const revision = {taskId,revisionId:current.id}
  const {foundations} = await p.call('preview.foundations',revision)
  assert.equal(foundations.controls[0].label,'Choice 999')
  const capture = await p.call('preview.capture',revision)
  assert.equal((await readFile(capture.imagePath)).readUInt32BE(16),420)
  assert.equal(capture.observation.selection.story,selection.story)
  assert.ok(!('catalog' in capture.observation))
  const event = await p.call('feedback.submit',{taskId,requestId:'review',text:'Improve the last choice'})
  const draft = await p.call('round.reserve',{taskId,eventId:event.id})
  await writeFile(draft.dir+'/picker.txt','Chosen example')
  const input = {taskId,revisionId:draft.id}
  const built = await p.call('preview.build',input)
  assert.equal(new URL(built.url).searchParams.get('id'),selection.story)
  assert.equal(new URL(built.screenUrl).searchParams.get('id'),'choice--102')
  assert.deepEqual(await readFile(built.imagePath),await readFile(capture.imagePath))
  await p.call('review.record',{...input,observationId:built.observationId,note:'Last choice visible'})
  const locked = await p.call('direction.lock',input)
  assert.deepEqual(locked.cases.map((c:{id:string})=>c.id),['choice--102','choice--998','choice--999'])
  assert.equal(locked.revisions[1].catalog.length,1000)
  const compare = await p.call('comparison.read',{taskId,round:1})
  assert.equal(compare.tiles[1].previewUrl,built.url)
  assert.equal(compare.tiles[1].context.story,selection.story)
  assert.ok(!('catalog' in compare.tiles[1].context))
  await p.call('comparison.set',{taskId,selection:null,step:'choice--622'})
  const next = await p.call('feedback.submit',{taskId,requestId:'step',text:'Explore another step'})
  const another = await p.call('round.reserve',{taskId,eventId:next.id})
  await writeFile(another.dir+'/picker.txt','Another step')
  const stepped = await p.call('preview.build',{taskId,revisionId:another.id})
  assert.equal(new URL(stepped.url).searchParams.get('id'),'choice--622')
  assert.equal(stepped.screenObservationId,undefined,'An unrelated caller cannot verify this step')
})

test('Headless preview and locked-state captures replay the same fixture actions and reject unplayable steps',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  p.env.DESIGN_STORYBOOK_ADAPTER='adapters/explorers/build.ts'
  const html = `<!doctype html>
    <div data-design-step="start">
      <button data-design-sync="next" onclick="this.parentElement.dataset.designStep='confirm'; document.querySelector('section').hidden=false">Continue</button>
      <section hidden><label><input type="checkbox" data-design-sync="confirm">Confirm</label></section>
      <a href="/elsewhere" data-design-sync="leave">Leave this example</a>
    </div>`
  await writeFile(p.checkout+'/index.html',html)
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'auto',brief:'Show a confirmation step',delegate:true})
  const taskId = task.id
  await p.ready(taskId)
  const draft = await p.call('round.reserve',{taskId,eventId:task.events[0].id})
  await writeFile(draft.dir+'/index.html',html.replace('>Continue<','>Review changes<'))
  const revision = {taskId,revisionId:draft.id}
  const built = await p.call('preview.build',revision)
  await p.call('review.record',{...revision,observationId:built.observationId,note:'Reviewed the initial step'})
  await p.call('direction.lock',revision)
  const steps = [{kind:'step',key:'next',state:'confirm'},{kind:'toggle',key:'confirm',state:true}]
  const base = await p.call('preview.capture',revision)
  const replay = await p.call('preview.capture',{...revision,steps})
  assert.notEqual(base.observation.hash,replay.observation.hash)
  const {foundations} = await p.call('preview.foundations',{...revision,steps})
  assert.ok(foundations.controls.some((control:{label:string;state:string})=>control.label==='Confirm' && control.state==='Selected'))
  const c = {id:'confirmation',title:'Confirmation',steps}
  await p.call('state.inventory',{taskId,cases:[c]})
  const capture = await p.call('state.capture',{taskId,caseId:c.id})
  assert.deepEqual(capture.observation.steps,steps)
  assert.equal(capture.observation.hash,replay.observation.hash)
  await assert.rejects(p.call('preview.capture',{...revision,steps:[{kind:'navigate',key:'https://invalid.invalid',state:'go'}]}),/Invalid action/)
  await assert.rejects(p.call('preview.capture',{...revision,steps:[{kind:'step',key:'leave',state:'go'}]}),/No matching control/)
  await p.call('state.inventory',{taskId,cases:[{...c,steps:[{kind:'step',key:'missing',state:'go'}]}]})
  await assert.rejects(p.call('state.capture',{taskId,caseId:c.id}),/Step 1.*No matching control/)
  const after = await p.call('task.get',{taskId})
  const reviewed = after.revisions.find((r:{id:string})=>r.id===draft.id)
  assert.equal(reviewed.observations.filter((o:{caseId?:string})=>o.caseId===c.id).length,1)
})

test('Live sync skips incompatible and repeated misses, retries changed menus and cancels outstanding waits', async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await modules(page)
  await page.route('**/preview.html',route => route.fulfill({contentType:'text/html',body:`
    <textarea>Free form</textarea>
    <script>
      // Count control waits without imposing a wall-clock limit on a busy runner.
      const schedule = window.setTimeout
      window.waits = 0
      window.setTimeout = (fn,ms,...args) => {
        if (ms === 50) window.waits++
        return schedule(fn,ms,...args)
      }
    </script>
    <script src="/__design-bridge.js" defer></script>`}))
  await page.route(workspace+'/',route => route.fulfill({contentType:'text/html',body:`
    <iframe src="http://second.localhost/preview.html"></iframe>
    <button id="choose">Choose</button><button id="cancel">Cancel</button><output></output>
    <script type="module">
      import {connectPreview} from '/sdk/explorer.ts'
      window.addEventListener('load',()=>{
        const out = document.querySelector('output')
        const target = connectPreview(document.querySelector('iframe'),{
          ready:()=>out.textContent='Ready',
          synced:ok=>{if(ok)out.textContent='Confirmed'},
          mismatch:(_,reason)=>out.textContent=reason,
        })
        document.querySelector('#choose').onclick=()=>{
          out.textContent='Pending'
          target.send({kind:'choose',key:'model:b',state:true})
        }
        document.querySelector('#cancel').onclick=()=>{
          target.cancelSync()
          out.textContent='Canceled'
        }
      })
    </script>`}))
  await page.goto(workspace)
  await page.getByText('Ready').waitFor()
  const frame = page.frames().find(f => f.url().includes('second.localhost'))!
  const waits = () => frame.evaluate<number>('window.waits')
  async function choose(expected:string) {
    await page.getByText('Choose').click()
    await page.getByText(expected,{exact:true}).waitFor()
  }
  await choose('incompatible')
  assert.equal(await waits(),0)
  await frame.evaluate(() => document.body.insertAdjacentHTML('beforeend','<input type="radio" name="model" value="a">'))
  await choose('missing')
  const count = await waits()
  assert.ok(count > 0)
  await choose('missing')
  assert.equal(await waits(),count,'No new wait when the target view is unchanged')
  await frame.evaluate(() => document.body.setAttribute('aria-busy','true'))
  await choose('Pending')
  await frame.waitForFunction('window.waits > ' + count)
  const addOption = () => frame.evaluate(() => document.body.insertAdjacentHTML('beforeend','<input type="radio" name="model" value="b">'))
  await addOption()
  await page.getByText('Confirmed').waitFor()
  assert.ok(await frame.locator('[value=b]').isChecked())

  await frame.locator('[value=b]').evaluate(el => el.remove())
  const before = await waits()
  await choose('Pending')
  await frame.waitForFunction('window.waits > ' + before)
  await page.getByText('Cancel').click()
  // Let the preview process cancellation before the delayed option appears.
  await delay(120)
  await addOption()
  await delay(120)
  assert.equal(await frame.locator('[value=b]').isChecked(),false)
  assert.equal(await page.locator('output').innerText(),'Canceled')
})

test('Mismatch telemetry uses categories and leaves independent interactions alone when sync is off', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  await writeFile(p.checkout+'/index.html','<h1>Choose</h1>')
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'auto',brief:'Two forms',baseline:false,count:2})
  const taskId = task.id
  const {slots} = await p.call('round.reserve',{taskId,eventId:task.events[0].id})
  for (const [i,html] of [
    '<label><input type="radio" name="private-name" value="private-value">High</label>' +
    '<label><input type="radio" name="private-name" value="a">Low</label><button data-design-sync="unobserved">Independent</button>',
    '<textarea>Private note</textarea>',
  ].entries()) {
    await writeFile(slots[i].dir+'/index.html',html)
    const ref = {taskId,revisionId:slots[i].id}
    const {observationId} = await p.call('preview.build',ref)
    await p.call('review.record',{...ref,observationId,note:'Checked form'})
  }
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(10_000)
  const mismatches:string[] = []
  page.on('request',req => {
    if (!req.url().endsWith('/api/studio.activity')) return
    for (const row of req.postDataJSON().entries) {
      if (row.action === 'preview.mismatch') mismatches.push(row.reason)
      assert.doesNotMatch(JSON.stringify(row),/private-name|private-value|Private note/)
    }
  })
  const activity = (action:string) => page.waitForRequest(req => req.url().endsWith('/api/studio.activity') &&
    req.postDataJSON().entries.some((row:{action:string}) => row.action === action))
  const ready = slots.map(({id}:{id:string}) => page.waitForRequest(req =>
    req.url().endsWith('/api/studio.activity') && req.postDataJSON().entries.some(
      (row:{action:string,revisionId?:string}) => row.action === 'preview.ready' && row.revisionId === id)))
  await page.goto(task.url)
  await Promise.all(ready)
  const first = page.frameLocator('[title="1a preview"]')
  const error = activity('preview.mismatch')
  await first.getByLabel('High').check()
  await page.getByText('This preview uses different controls').waitFor()
  await error
  const next = activity('choose')
  await first.getByLabel('Low').check()
  await next
  assert.deepEqual(mismatches,['incompatible'])
  await page.getByRole('button',{name:'Sync interactions'}).click()
  await page.locator('button[aria-label="Sync interactions"][aria-pressed=false]').waitFor()
  const independent = activity('choose')
  await first.getByText('Independent').click()
  await first.getByLabel('High').check()
  await independent
  assert.equal(await page.locator('.tile-caption .warning').count(),0)
  assert.deepEqual(mismatches,['incompatible'])
})
