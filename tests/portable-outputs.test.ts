import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { DesignClient } from '../sdk/client.ts'
import type { Revision, Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

function archive(path: string, files: Record<string,string>) {
  execFileSync('python3',['-I','-c',`
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_DEFLATED) as z:
    for name, value in json.load(sys.stdin).items():
        z.writestr(name, value)
`,path], {input:JSON.stringify(files)})
}

test('Recovered pages keep nested resources, report gaps individually and export offline keyboard interaction', async t => {
  const local = pilot()
  t.after(() => local.cleanup())
  const path = join(local.state,'standalone.zip')
  archive(path, {
    'index.html': `<!doctype html><link rel="stylesheet" href="assets/nested/site.css">
      <button onclick="document.querySelector('dialog').showModal()">Open model picker</button>
      <dialog><select aria-label="Model"><option>First</option><option>Second</option></select></dialog>
      <output></output><script src="assets/nested/picker.js"></script>`,
    'assets/nested/picker.js': "document.querySelector('select').onchange = e => document.querySelector('output').value = e.target.value",
    'assets/nested/site.css': 'button { color: rgb(9, 48, 23) } body { margin:0; min-height:1100px; background:linear-gradient(white 95%,#d93311 95%) }',
    'more/second page.html': '<p>Still accessible</p><img src="lost.svg"><img src="https://assets.invalid/online.png">',
    'other.jsx': 'export default () => <article/>',
  })
  const original = readFileSync(path)
  const task = await local.call('archive.import',{path,trusted:true})
  await assert.rejects(local.call('artifact.export',{taskId:task.id,format:'source'}),/only for standalone designs/)
  const report = task.options.archive
  assert.deepEqual(readFileSync(path),original)
  assert.deepEqual(readFileSync(join(local.env.DESIGN_HOME,'tasks',task.id,report.original)),original)
  assert.match(report.gaps.join(' '), /chats and comments/i)
  const gaps = new Map<string,string>(report.pages.map((p:{path:string;gaps:string[]}) => [p.path,p.gaps.join(' ')]))
  assert.equal(gaps.get('index.html'),'')
  assert.match(gaps.get('more/second page.html')!,/lost\.svg/)
  assert.match(gaps.get('more/second page.html')!,/assets\.invalid/)
  assert.match(gaps.get('other.jsx')!,/unsupported/i)
  assert.equal(task.revisions.length,2)
  const [first,second] = task.revisions
  assert.notEqual(new URL(first.url).origin,new URL(second.url).origin)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const preview = await browser.newPage()
  preview.setDefaultTimeout(5000)
  await preview.goto(first.url)
  assert.equal(await preview.locator('button').evaluate(el => getComputedStyle(el).color),'rgb(9, 48, 23)')
  await preview.locator('button').click()
  assert.equal(await preview.locator('dialog').isVisible(),true)

  const {origin,hash} = new URL(task.url)
  const pair = await fetch(origin + '/api/workspace.pair', {
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({code:new URLSearchParams(hash.slice(1)).get('pair')}),
  })
  const client = new DesignClient(origin,(await pair.json()).token)
  await assert.rejects(client.call('session.export',{taskId:task.id}),/private|unavailable/i)
  const png = await client.export(task.id,{format:'png',width:320,height:400,revisionIds:[first.id,second.id]})
  assert.ok(!('path' in png))
  assert.match(png.warnings.join(' '),/lost\.svg/)
  const response = await fetch(new URL(png.downloadUrl,origin))
  assert.match(response.headers.get('content-disposition')!,/attachment/)
  const data = Buffer.from(await response.arrayBuffer())
  assert.ok(data.readUInt32BE(16) > 640 && data.readUInt32BE(20) > 1100)
  // The colored footer of the first page is 645px below its viewport.
  const footer = await preview.evaluate(async src => {
    const img = new Image()
    img.src = src
    await img.decode()
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')!
    context.drawImage(img, 100, img.height - 40, 1, 1, 0, 0, 1, 1)
    return [...context.getImageData(0,0,1,1).data]
  }, 'data:image/png;base64,' + data.toString('base64'))
  assert.deepEqual(footer,[217,51,17,255])

  const result = await local.call('artifact.export',{taskId:task.id,format:'html',revisionIds:[first.id]})
  const unpacked = join(local.state,'clean-machine')
  execFileSync('python3',['-I','-m','zipfile','-e',result.path,unpacked])
  assert.doesNotMatch(readFileSync(join(unpacked,'index.html'),'utf8'),/__design-bridge|\.localhost/)
  local.stop()
  const offline = await browser.newPage({offline:true,serviceWorkers:'block'})
  offline.setDefaultTimeout(5000)
  await offline.route('**/*',route => {
    const url = new URL(route.request().url())
    assert.equal(url.origin,'http://example.localhost')
    return route.fulfill({path:join(unpacked,url.pathname === '/' ? 'index.html' : url.pathname)})
  })
  await offline.goto('http://example.localhost/')
  await offline.locator('button').focus()
  await offline.keyboard.press('Enter')
  await offline.keyboard.press('ArrowDown')
  await offline.keyboard.press('Escape')
  assert.equal(await offline.locator('output').textContent(),'Second')
  assert.equal(await offline.locator('dialog').isVisible(),false)
})

test('AC49 · nested design pages use local libraries and one searchable preview without changing the source', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const path = join(p.state,'project.zip')
  const html = `<!doctype html><html><head><script src="./support.js"></script></head>
    <body><x-dc><div style="width:2012px"><button>Test library</button></div></x-dc>
    <script src="https://unpkg.com/lucide@0.454.0/dist/umd/lucide.min.js"></script></body></html>`
  archive(path, {
    'index.html':'<p>First page</p>',
    'kit/Options.dc.html':html,
    'kit/support.js':`const resources = window.__resources
      const react = document.createElement('script')
      react.src = resources['https://unpkg.com/react@18.3.1/umd/react.production.min.js']
      document.head.appendChild(react)
      window.addEventListener('load',() => {
        const button = document.querySelector('button')
        button.onclick = () => { if (window.lucide) button.innerText = React.version }
      })`,
    'kit/Source.jsx':'export default () => null',
  })
  const task = await p.call('archive.import',{path,trusted:true})
  const recovered = task.options.archive.pages.find((row:{path:string}) => row.path === 'kit/Options.dc.html')
  assert.deepEqual(recovered.gaps,[])
  assert.ok(recovered.contentWidth >= 2012)
  assert.equal(readFileSync(join(task.checkout,recovered.path),'utf8'),html)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:1600,height:940}})
  page.setDefaultTimeout(7500)
  await page.route('**/*',route => new URL(route.request().url()).port === new URL(task.url).port ? route.continue() : route.abort())
  await page.goto(task.url)
  await page.frameLocator('iframe').getByText('First page').waitFor()
  await page.getByRole('searchbox',{name:'Find a page'}).fill('options')
  await page.getByRole('button',{name:recovered.path,exact:true}).click()
  const tile = page.frameLocator('iframe')
  await tile.getByRole('button',{name:'Test library'}).click()
  await tile.getByText('18.3.1').waitFor()
  assert.equal(await page.locator('iframe').count(),1)
  assert.equal(Number(await page.locator('iframe').getAttribute('width')),recovered.contentWidth)
  assert.equal(await page.getByRole('button',{name:'index.html',exact:true}).count(),0)
})

test('ZIP preflight rejects traversal, duplicate normalized paths and non-regular entries without publishing tasks', async t => {
  const local = pilot()
  t.after(() => local.cleanup())
  const path = join(local.state,'bad.zip')
  const inputs: Record<string,string>[] = [{'../outside':'escape'},{'/outside':'escape'},{'Index.html':'one','index.html':'two'}]
  for (const files of inputs) {
    archive(path,files)
    await assert.rejects(local.call('archive.import',{path,trusted:true}), /Unsafe or duplicate ZIP path/)
  }
  execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1],'w') as archive:
    link = zipfile.ZipInfo('link')
    link.external_attr = 0o120777 << 16
    archive.writestr(link,'../outside')
`,path])
  await assert.rejects(local.call('archive.import',{path,trusted:true}),/Unsupported ZIP entry/)
  assert.deepEqual(await local.call('task.list'),[])
})

test('Session round trip preserves exact feedback and unfinished source, with fresh local authority', async t => {
  const source = pilot(), target = pilot()
  t.after(() => {source.cleanup(); target.cleanup()})
  const task = await source.call('task.bind',{checkout:source.checkout, trusted:true, story:'pilot', delegate:true, brief:'Design a picker'})
  const taskId = task.id
  await source.ready(taskId)
  const draft = await source.call('round.reserve',{taskId,eventId:task.events[0].id})
  const revisionId = draft.id
  writeFileSync(join(draft.dir,'picker.txt'),'A reviewed version')
  const build = await source.call('preview.build',{taskId,revisionId})
  const observationId = build.observationId
  await source.call('review.record',{taskId,revisionId,observationId,note:'Reviewed'})
  const image = await source.call('reference.add',{taskId,title:'Spacing guide',data:readFileSync(build.imagePath).toString('base64')})
  await source.call('reference.use',{taskId,id:image.id,revisionId,note:'Keep the spacing'})
  const before = await source.call('reference.read',{taskId,id:image.id})
  await source.call('direction.lock',{taskId,revisionId})
  await source.call('state.inventory',{taskId,cases:[{id:'touch',title:'Touch',width:320,height:480,theme:'dark'}]})
  const capture = await source.call('state.capture',{taskId,caseId:'touch'})
  await source.call('state.review',{taskId,revisionId,caseId:'touch',observationId:capture.observationId,note:'Touch verified'})
  const feedback = await source.call('feedback.submit',{taskId,revisionId,observationId,requestId:'save',
    text:'Keep the footer',references:[{revisionId,observationId,region:'footer',role:'constraint'}]})
  const pending = await source.call('round.reserve',{taskId,eventId:feedback.id})
  writeFileSync(join(pending.dir,'picker.txt'),'Unfinished')
  const {path} = await source.call('session.export',{taskId})
  const manifest = execFileSync('python3',['-I','-c',
    "import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).read('session.json').decode())",path],{encoding:'utf8'})
  for (const secret of [task.marker,task.sessionId,build.attempt,source.checkout]) assert.ok(!manifest.includes(secret))
  source.stop()

  const checkout = join(target.state,'matching')
  execFileSync('git',['clone','--quiet',source.checkout,checkout])
  const corrupted = join(target.state,'changed.zip')
  execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as src, zipfile.ZipFile(sys.argv[2],'w') as dest:
    for name in src.namelist():
        dest.writestr(name,src.read(name) + (b' ' if name == 'session.json' else b''))
`,path,corrupted])
  await assert.rejects(target.call('session.import',{path:corrupted,trusted:true,checkout}), /checksum mismatch/)
  writeFileSync(join(checkout,'picker.txt'),'Changed')
  await assert.rejects(target.call('session.import',{path,trusted:true,checkout}), /matching checkout/)
  assert.deepEqual(await target.call('task.list'),[])
  writeFileSync(join(checkout,'picker.txt'),'current')
  const restored = await target.call('session.import',{path,trusted:true,checkout})
  assert.notEqual(restored.id,taskId)
  assert.notEqual(restored.marker,task.marker)
  assert.notEqual(restored.revisions[1].attempt,build.attempt)
  assert.equal(restored.decision,'reviewer')
  assert.equal(restored.delegation,'none')
  assert.equal(restored.lockedId,revisionId)
  assert.equal(restored.cases[0].status,'ready')
  assert.equal(restored.events[1].status,'saved')
  assert.deepEqual(restored.events[1].references,feedback.references)
  const evidence = await target.call('evidence.read',{taskId:restored.id,revisionId,observationId})
  assert.deepEqual(readFileSync(evidence.imagePath),readFileSync(build.imagePath))
  const after = await target.call('reference.read',{taskId:restored.id,id:image.id})
  assert.deepEqual(after.material,before.material)
  assert.deepEqual(after.structure,before.structure)
  assert.equal(after.image,before.image)
  const resumed = await target.call('round.reserve',{taskId:restored.id,eventId:feedback.id})
  assert.equal(readFileSync(join(resumed.dir,'picker.txt'),'utf8'),'Unfinished')
  assert.equal(readFileSync(join(checkout,'picker.txt'),'utf8'),'current')
  const request = {taskId:restored.id,width:800,height:900,caseIds:['touch']}
  const png = await target.call('artifact.export',{...request,format:'png'})
  const bytes = readFileSync(png.path)
  assert.equal(bytes.subarray(1,4).toString(),'PNG')
  assert.ok(bytes.readUInt32BE(16)>=320 && bytes.readUInt32BE(16)<800)
  assert.ok(bytes.readUInt32BE(20)>=480 && bytes.readUInt32BE(20)<900)
  const pdf = await target.call('artifact.export',{taskId:restored.id,format:'pdf',revisionIds:restored.revisions.slice(0,2).map((r:{id:string})=>r.id)})
  assert.equal(readFileSync(pdf.path).subarray(0,5).toString(),'%PDF-')
})

test('Session round trip after two checkout saves preserves all baselines, feedback and revision-local diffs', async t => {
  const source = pilot(), target = pilot()
  t.after(() => {source.cleanup(); target.cleanup()})
  const shared = join(source.checkout,'shared.txt')
  writeFileSync(shared,'initial')
  const original = await source.call('task.bind',{checkout:source.checkout, trusted:true, brief:'Design a picker', delegate:true})
  const taskId = original.id
  const first = await source.ready(taskId)
  const draft = await source.call('round.reserve',{taskId,eventId:original.events[0].id})
  const revisionId = draft.id
  writeFileSync(join(draft.dir,'picker.txt'),'A reviewed version')
  const built = await source.call('preview.build',{taskId,revisionId})
  const observationId = built.observationId
  await source.call('review.record',{taskId,revisionId,observationId,note:'Reviewed'})
  await source.call('direction.lock',{taskId,revisionId,region:'Header'})
  const feedback = await source.call('feedback.submit',{taskId,requestId:'old',text:'Keep the original footer',
    revisionId,observationId,references:[{revisionId:first.id,observationId:first.observations[0].id,region:'Footer'}]})
  for (const version of ['middle','latest']) {
    writeFileSync(shared,version)
    await source.call('task.refresh',{taskId})
  }
  const before: Task = await source.call('task.get',{taskId})
  const {path} = await source.call('session.export',{taskId})
  source.stop()
  const checkout = join(target.state,'matching')
  execFileSync('git',['clone','--quiet',source.checkout,checkout])
  writeFileSync(join(checkout,'shared.txt'),'latest')
  type StoredTask = Omit<Task,'revisions'> & {revisions: (Revision & {attempt:string; baseId?:string})[]}
  const restored:StoredTask = await target.call('session.import',{path,trusted:true,checkout})
  const root = join(target.env.DESIGN_HOME,'tasks',restored.id)
  assert.deepEqual(restored.partLocks,before.partLocks)
  assert.deepEqual(restored.events.at(-1)?.references,feedback.references)
  assert.deepEqual(restored.revisions.map(r=>r.id),before.revisions.map(r=>r.id))
  const versions = new Map<string,string>()
  for (const [i,r] of restored.revisions.entries()) {
    assert.notEqual(r.url,before.revisions[i].url)
    if (r.label === 'Current') {
      versions.set(r.id,readFileSync(join(root,r.id,'source/shared.txt'),'utf8'))
    } else {
      assert.equal(readFileSync(join(root,r.attempt,'snapshot/shared.txt'),'utf8'),versions.get(r.baseId!))
      const patch = readFileSync(join(root,r.attempt,'changes.patch'),'utf8')
      assert.match(patch,/\+A reviewed version/)
      assert.doesNotMatch(patch,/shared.txt/)
    }
  }
  assert.deepEqual([...versions.values()],['latest','middle','initial'])
  const old = await target.call('evidence.read',{taskId:restored.id,revisionId,observationId})
  assert.deepEqual(readFileSync(old.imagePath),readFileSync(built.imagePath))
  writeFileSync(join(checkout,'shared.txt'),'after reopening')
  const again:Task = await target.call('task.refresh',{taskId:restored.id})
  const replay = again.revisions.find(r=>r.label === '1a' && !r.superseded)!
  assert.equal(replay.status,'pending',replay.error)
  assert.equal(replay.previousId,before.revisions.at(-1)?.id)
})

test('Exports resolve named steps and inspector controls, replay state interactions and report missing matches', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  writeFileSync(p.env.DESIGN_STORYBOOK_ADAPTER,`
    import {mkdirSync,writeFileSync} from "node:fs"
    const [source,site] = process.argv.slice(2)
    mkdirSync(site)
    writeFileSync(site+'/iframe.html','<div id="storybook-root"><label><input name="open" type="checkbox" />Open</label></div>' +
      '<style>body:has(input:checked){min-height:1100px}</style>')
    writeFileSync(site+'/approve.html','<h1>Review</h1>')
    console.log(JSON.stringify({path:'/iframe.html?id=pilot',screenPath:'/iframe.html?id=screen',
      catalog:[{id:'review',path:'/iframe.html?id=review',screenPath:'/approve.html#review'},
        {id:'unmapped',path:'/iframe.html?id=unmapped'}]}))
  `)
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'pilot',brief:'A picker',delegate:true})
  const taskId = task.id
  await p.ready(taskId)
  const slot = await p.call('round.reserve',{taskId,eventId:task.events[0].id})
  const revisionId = slot.id
  writeFileSync(join(slot.dir,'picker.txt'),'Review')
  const build = await p.call('preview.build',{taskId,revisionId})
  await p.call('review.record',{taskId,revisionId,observationId:build.observationId,screenObservationId:build.screenObservationId,note:'Fits'})
  const input = {taskId,revisionIds:[revisionId]}
  async function entry(step?:string|null) {
    const file = await p.call('artifact.export',{...input,step,format:'html'})
    const run = execFileSync('python3',['-I','-c',
      "import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).read('RUN.txt').decode())",file.path],{encoding:'utf8'})
    return new URL(run.split('Selected page ')[1].split('\n')[0],'http://localhost')
  }
  await p.call('comparison.set',{taskId,view:'screen',step:'review'})
  assert.equal((await entry()).hash,'#review')
  assert.equal((await entry(null)).searchParams.get('id'),'screen')
  await assert.rejects(entry('missing'), /No matching step missing in the screen view of 1a/)
  const steps = [{kind:'toggle',key:'checkbox:open',state:true}]
  const selection = {explorer:'storybook',pathname:'/iframe.html',story:'review',theme:'system',actions:steps,observed:steps,controls:{}}
  await p.call('comparison.set',{taskId,view:'component',step:'missing',selection})
  const image = await p.call('artifact.export',{...input,format:'png'})
  assert.ok(readFileSync(image.path).readUInt32BE(20)>1100)
  await p.call('comparison.set',{taskId,selection:{...selection,controls:{size:'small'}}})
  const selected = await entry()
  assert.equal(selected.searchParams.get('id'),'review')
  assert.equal(selected.searchParams.get('args'),'size:small')
  await p.call('direction.lock',{taskId,revisionId})
  await assert.rejects(p.call('artifact.export',{...input,format:'source'}),/only for standalone designs/)
  const inventory:Task = await p.call('state.inventory',{taskId,cases:[
    {id:'open',title:'Open',steps},
    {id:'caller',title:'Default caller',view:'screen',story:'pilot'},
    {id:'approval',title:'Approval screen',view:'screen',story:'review'},
    {id:'missing',title:'No matching screen',view:'screen',story:'unmapped'},
  ]})
  const getCase = (key:string)=>inventory.cases!.find(c=>c.id===key)!
  assert.equal(getCase('caller').url,build.screenUrl)
  assert.equal(new URL(getCase('approval').url!).hash,'#review')
  const captured = await p.call('state.capture',{taskId,caseId:'approval'})
  assert.equal(captured.url,getCase('approval').url)
  assert.equal(captured.observation.story,'review')
  assert.equal(getCase('missing').status,'missing')
  assert.equal(getCase('missing').url,undefined)
  await assert.rejects(p.call('state.capture',{taskId,caseId:'missing'}),/No matching case/)
  await assert.rejects(p.call('artifact.export',{taskId,caseIds:['missing'],format:'png'}),/No preview/)
  const state = await p.call('artifact.export',{taskId,caseIds:['open'],format:'png'})
  assert.ok(readFileSync(state.path).readUInt32BE(20)>1100)
})
