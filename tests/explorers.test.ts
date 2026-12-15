import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { chromium, type Page } from 'playwright'
import { create } from '../starters/create.ts'
import { discover, selectPackage } from '../adapters/explorers/discover.ts'
import { build } from '../adapters/explorers/build.ts'
import { selectExample, storyArgs, type Built } from '../adapters/explorers/catalog.ts'
import { pilot } from './fixture.ts'

async function disposable(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'design-native-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  return dir
}

test('Native discovery reads files only, scopes examples to packages and prompts on ambiguous ownership', async t=>{
  const root = await disposable(t)
  const react = join(root,'react')
  const vue = join(root,'vue')
  await create(react,'react-ui-sdk',{explorer:'storybook'})
  await create(vue,'vue',{explorer:'histoire'})
  await writeFile(join(react,'histoire.config.js'),'throw new Error("never execute discovery")')
  await writeFile(join(react,'src/App.story.jsx'),'')
  await symlink(react,join(vue,'other-project'))
  const {packages} = await discover(root)
  const found = packages.find(p => p.path === 'react')!
  assert.equal(found.framework,'react')
  assert.equal(found.uiSdk,true)
  assert.deepEqual(found.explorers,['storybook','histoire','app'])
  assert.deepEqual(found.stories,['src/App.stories.js','src/App.story.jsx','src/Picker.stories.js'])
  assert.equal(selectPackage(packages,'react',undefined,'src/Picker.jsx').explorer,'storybook')
  assert.throws(()=>selectPackage(packages,'react',undefined,'src/App.jsx'),/Both explorers/)
  assert.equal(selectPackage(packages,'react','histoire','src/App.jsx').explorer,'histoire')
  assert.equal(selectPackage(packages,undefined,undefined,'src/Picker.vue').explorer,'histoire')
  assert.throws(()=>selectPackage(packages),/Choose a package/)
  assert.throws(()=>selectPackage(packages,'../react'),/No matching/)
  await assert.rejects(create(vue,'react'),/empty/)
  await assert.rejects(create(join(root,'bad'),'static',{library:'ui-sdk'}),/React or Vue/)
  await assert.rejects(create(join(root,'bad'),'vue-ui-sdk',{library:'native'}),/requires UI SDK/)
  assert.equal(storyArgs({disabled:true,amount:0}),'disabled:true;amount:0')
  assert.throws(()=>storyArgs({x:'Hi;other:true'}),/native fixture/)
})

test('A standalone static project needs neither Git nor a package install, and output cannot overwrite it', async t=>{
  const root = await disposable(t)
  const source = join(root,'source')
  const destination = join(root,'site')
  await create(source,'static',{title:'<Autumn>'})
  const original = await readFile(join(source,'index.html'),'utf8')
  assert.match(original,/&lt;Autumn&gt;/)
  await assert.rejects(build(source,source,'auto'),/outside the source/)
  const built = await build(source,destination,'auto')
  assert.equal(built.path,'/index.html?view=screen')
  assert.equal(built.framework,'static')
  assert.equal(await readFile(join(destination,'index.html'),'utf8'),original)
  await assert.rejects(build(source,destination,'auto'),/empty preview/)
  await mkdir(join(source,'.git'))
  await assert.rejects(build(source,destination,'auto'),/disposable/)
})

test('Native preview discovery stops before an unrelated parent workspace',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  await mkdir(join(p.state,'.git'))
  await writeFile(join(p.state,'tsconfig.json'),'{"include":["unrelated/**/*"]}')
  // Follow the same upward config search used by Vue in a JS-only project.
  await writeFile(p.env.DESIGN_STORYBOOK_ADAPTER,`
    import {dirname,join} from 'node:path'
    import {existsSync,mkdirSync,writeFileSync} from 'node:fs'
    import assert from 'node:assert/strict'
    const [src,site] = process.argv.slice(2)
    assert.equal(process.env.STORYBOOK_PROJECT_ROOT,src)
    let dir = src
    while(!existsSync(join(dir,'tsconfig.json')) && dirname(dir)!==dir) dir = dirname(dir)
    assert.equal(dir,dirname(src))
    mkdirSync(site)
    writeFileSync(join(site,'index.html'),'<main>Preview</main>')
    console.log(JSON.stringify({path:'/index.html'}))
  `)
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true})
  const current = await p.ready(task.id)
  assert.ok(current.url)
  assert.deepEqual(await readdir(p.checkout).then(names=>names.sort()),['.git','picker.txt'])
})

test('Storybook adoption writes only to an editable reservation and preserves the source and declined alternative',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const task = await p.call('project.create',{name:'Picker',trusted:true,starter:'vue'})
  const taskId = task.id
  const event = await p.call('feedback.submit',{taskId,requestId:'setup',text:'Adopt Storybook as an option.'})
  const reserved = await p.call('round.reserve',{taskId,eventId:event.id})
  const before = await readFile(join(task.checkout,'package.json'),'utf8')
  const adopt = (path:string) => promisify(execFile)(process.execPath,[
    resolve('adapters/explorers/adopt.ts'),path,JSON.stringify({component:'src/Picker.vue'}),
  ],{env:p.env})
  await assert.rejects(adopt(task.checkout),/reserved directory/)
  const {stdout} = await adopt(reserved.dir)
  const result = JSON.parse(stdout)
  assert.equal(result.story,'preview-component--default')
  assert.deepEqual(result.files,['package.json','.storybook/main.mjs','Design.stories.js'])
  assert.match(await readFile(join(reserved.dir,'Design.stories.js'),'utf8'),/Picker\.vue/)
  assert.equal(await readFile(join(task.checkout,'package.json'),'utf8'),before)
  assert.equal((await readdir(task.checkout)).includes('.storybook'),false)
  const pkg = (await discover(reserved.dir)).packages[0]
  assert.deepEqual(pkg.explorers,['storybook','app'])
  if (process.env.DESIGN_EXPLORER_TESTS === '1') {
    const root = await disposable(t)
    await cp(reserved.dir,join(root,'src'),{recursive:true})
    const {stdout} = await promisify(execFile)(process.execPath,[
      resolve('adapters/explorers/build.ts'),join(root,'src'),join(root,'site'),result.story,'{"explorer":"temporary"}',
    ],{maxBuffer:5*1024*1024})
    const adopted:Built = JSON.parse(stdout)
    assert.equal(adopted.catalog[0].id,result.story)
    assert.equal(adopted.explorer,'storybook')
  }
})

test('Storybook adoption honors task, checkout and draft isolation before lockfile updates',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const bin = await disposable(t)
  const log = join(bin,'invocations')
  await writeFile(join(bin,'npm'),'#!/bin/sh\necho "$@" >> "$PACKAGE_LOG"\n',{mode:0o700})
  const adopt = (path:string) => promisify(execFile)(process.execPath,[
    resolve('adapters/explorers/adopt.ts'),path,JSON.stringify({component:'src/Picker.vue',execution:'native'}),
  ],{env:{...p.env,PATH:bin,PACKAGE_LOG:log}})
  for (const mandate of ['task','checkout','draft','native']) {
    const task = await p.call('project.create',{
      name:'Picker',trusted:true,starter:'vue',brief:'Add Storybook',
      execution:mandate==='task'?'container':'native',
    })
    const {dir} = await p.call('round.reserve',{taskId:task.id,eventId:task.events[0].id})
    if (mandate==='checkout' || mandate==='draft') {
      const settings = join(mandate==='checkout'?task.checkout:dir,'.agentic-design')
      await mkdir(settings)
      await writeFile(join(settings,'project.json'),'{"execution":"container"}')
    }
    const manifest = join(dir,'package.json')
    const lock = join(dir,'package-lock.json')
    await writeFile(lock,'{}')
    if (mandate==='native') {
      const result = JSON.parse((await adopt(dir)).stdout)
      assert.ok(result.files.includes('package-lock.json'))
      assert.match(await readFile(log,'utf8'),/^install --package-lock-only .*--ignore-scripts\n$/)
      continue
    }
    const before = await readFile(manifest)
    const names = await readdir(dir)
    await assert.rejects(adopt(dir),/Container isolation is required.*temporary Storybook/)
    assert.deepEqual(await readFile(manifest),before)
    assert.equal(await readFile(lock,'utf8'),'{}')
    assert.deepEqual(await readdir(dir),names)
    assert.deepEqual(await readdir(bin),['npm'])
    // Writing source and configuration alone requires no host package manager.
    await rm(lock)
    const result = JSON.parse((await adopt(dir)).stdout)
    assert.deepEqual(result.files,['package.json','.storybook/main.mjs','Design.stories.js'])
    assert.deepEqual(await readdir(bin),['npm'])
  }
})

async function checkFlow(page:Page, path:string) {
  await page.goto('http://preview.localhost'+path)
  const trigger = page.getByRole('combobox',{name:'Destination'})
  await trigger.focus()
  await page.keyboard.press('Enter')
  await page.getByRole('option',{name:'Personal'}).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('option',{name:'Personal'}).waitFor({state:'hidden'})
  assert.equal(await trigger.getAttribute('aria-expanded'),'false')
  assert.equal(await trigger.evaluate(el=>el === document.activeElement),true)
  await page.keyboard.press('Enter')
  await page.getByRole('option',{name:'Team'}).waitFor()
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await page.getByText('Saved in Personal').waitFor()
  assert.equal(await trigger.evaluate(el=>el === document.activeElement),true)
  const image = page.getByRole('img',{name:'Layered green hills at dusk'})
  const picture = await image.getAttribute('src')
  assert.ok(picture)
  await page.getByRole('button',{name:'Continue'}).click()
  assert.equal(await image.getAttribute('src'),picture)
  await page.getByLabel('Description').fill('Pine and sandstone')
  await page.getByRole('button',{name:'Review'}).click()
  await page.getByRole('heading',{name:'Pine and sandstone'}).waitFor()
  await page.getByText('Saved in Personal').waitFor()
  assert.equal(await image.getAttribute('src'),picture)
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true)
}

if (process.env.DESIGN_EXPLORER_TESTS === '1') {
  for (const framework of ['react','vue'] as const) {
    for (const explorer of ['storybook','histoire','temporary','app'] as const) {
      test('Native UI SDK, picker and multi-step app · ' + framework + ' / ' + explorer,{timeout:300000},async t=>{
        const dir = await disposable(t)
        const checkout = join(dir,'checkout')
        const source = join(dir,'source')
        const output = join(dir,'site')
        await create(checkout,framework === 'react' ? 'react-ui-sdk' : 'vue-ui-sdk',{
          explorer:explorer === 'temporary' ? 'app' : explorer,
        })
        await cp(checkout,source,{recursive:true})
        const {stdout} = await promisify(execFile)(process.execPath,[
          resolve('adapters/explorers/build.ts'),source,output,'auto',JSON.stringify({explorer}),
        ],{maxBuffer:5*1024*1024})
        const built:Built = JSON.parse(stdout)
        assert.equal(built.framework,framework)
        assert.equal(built.explorer,explorer)
        const browser = await chromium.launch()
        t.after(()=>browser.close())
        const page = await browser.newPage({viewport:{width:390,height:640}})
        page.setDefaultTimeout(7500)
        const errors:string[] = []
        page.on('pageerror',error=>errors.push(error.message))
        await page.route('**/*',route=>{
          const url = new URL(route.request().url())
          if (url.origin !== 'http://preview.localhost') return route.abort()
          return route.fulfill({path:join(output,url.pathname)}).catch(()=>route.abort())
        })
        if (explorer === 'storybook' || explorer === 'histoire') {
          assert.equal(built.catalog.length,6)
          const locked = selectExample(built.catalog,'picker--disabled')
          assert.match(locked.source!,/Picker\.stor/)
          assert.equal(locked.screenPath,undefined)
          await page.goto('http://preview.localhost'+locked.path)
          const trigger = page.getByRole('combobox',{name:'Destination'})
          assert.equal(await trigger.isDisabled(),true)
          const long = built.catalog.find(e=>e.id.startsWith('picker--long'))!
          await page.goto('http://preview.localhost'+long.path)
          await trigger.getByText('Shared with the entire studio').waitFor()
          assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true)
        }
        if (explorer !== 'temporary') {
          const annotate = selectExample(built.catalog,'app--annotate')
          assert.ok(annotate.screenPath)
          for (const path of new Set([annotate.path,annotate.screenPath])) {
            await page.goto('http://preview.localhost'+path)
            await page.getByRole('heading',{name:'Add a note'}).waitFor()
            await page.getByLabel('Description').waitFor()
          }
        }
        await checkFlow(page,built.path)
        if (built.screenPath) {
          await page.setViewportSize({width:1280,height:800})
          await checkFlow(page,built.screenPath)
        }
        assert.deepEqual(errors,[])
        assert.equal((await readdir(checkout)).includes('node_modules'),false)
        assert.equal((await readdir(dir)).some(name=>name.startsWith('.design-storybook-')),false)
      })
    }
  }
}

if (process.env.DESIGN_EXPLORER_TESTS === '1') {
  test('Workspace dogfood · Histoire renders the real state panel, its review queue and the missing-case canvas', {timeout:300000}, async t=>{
    const dir = await disposable(t)
    const source = join(dir,'source')
    const output = join(dir,'site')
    const pkg = 'examples/workspace-histoire'
    for (const path of ['package.json','package-lock.json','web','sdk','adapters/explorers',pkg]) {
      await cp(resolve(path),join(source,path),{recursive:true,
        filter: file => !/(?:^|\/)(?:dist|node_modules|histoire-dist)(?:\/|$)/.test(file)})
    }
    const {stdout} = await promisify(execFile)(process.execPath,[
      resolve('adapters/explorers/build.ts'),source,output,'review-coverage--before',
      JSON.stringify({package:pkg,screen:'review-coverage--missing'}),
    ],{maxBuffer:5*1024*1024})
    const built: Built = JSON.parse(stdout)
    assert.equal(built.catalog.length,5)
    assert.equal(built.catalog[0].source,pkg+'/Coverage.story.vue')
    const browser = await chromium.launch()
    t.after(()=>browser.close())
    const page = await browser.newPage({viewport:{width:980,height:700}})
    page.setDefaultTimeout(5000)
    const errors:string[] = []
    page.on('pageerror',err=>errors.push(err.message))
    await page.route('**/*',route=>{
      const url = new URL(route.request().url())
      if (url.origin !== 'http://preview.localhost') return route.abort()
      return route.fulfill({path:join(output,url.pathname)}).catch(()=>route.abort())
    })
    async function open(variant:string) {
      const row = selectExample(built.catalog,'review-coverage',variant)
      await page.goto('http://preview.localhost'+row.path)
    }
    await open('before')
    const next = page.getByRole('button',{name:'3 to review'})
    const selected = page.getByRole('combobox',{name:'State case'})
    await next.click()
    assert.equal(await selected.inputValue(),'locked')
    await next.click()
    assert.equal(await selected.inputValue(),'narrow')
    await page.getByRole('button',{name:'Revision history'}).click()
    await page.getByRole('dialog',{name:'Long options on a phone · History'}).waitFor()
    await open('mixed')
    const queue=page.getByRole('combobox',{name:'Review queue'})
    await queue.selectOption('first')
    assert.equal(await selected.inputValue(),'first')
    await queue.selectOption('narrow')
    assert.equal(await selected.inputValue(),'narrow')
    await open('after')
    assert.equal(await queue.count(),0)
    await page.getByText('All 4 reviewed').waitFor()
    assert.equal(await next.count(),0)
    await open('empty')
    await page.getByRole('button',{name:'Add the first case'}).click()
    await page.getByLabel('State name').fill('Extra narrow')
    await page.getByRole('dialog').getByRole('button',{name:'Add case'}).click()
    await page.getByRole('button',{name:'1 to review'}).waitFor()
    await open('missing')
    await page.getByRole('region',{name:'State canvas'}).waitFor()
    assert.equal(await page.getByText('Missing preview',{exact:true}).count(),4)
    assert.deepEqual(errors,[])
  })
}

if (process.env.DESIGN_EXPLORER_TESTS === '1') {
  for (const framework of ['react','vue'] as const) {
    test('Histoire ' + framework + ' library uses its declared controls, simulated screen and native menu', {timeout:300000}, async t=>{
      const dir = await disposable(t)
      const source = join(dir,'source')
      const output = join(dir,'site')
      await create(source,framework,{explorer:'histoire',library:'ui-sdk'})
      await rm(join(source,'index.html'))
      const manifest = join(source,'package.json')
      const json = JSON.parse(await readFile(manifest,'utf8'))
      json.exports = './src/Picker.'+(framework === 'react' ? 'jsx' : 'vue')
      await writeFile(manifest,JSON.stringify(json))
      const {stdout} = await promisify(execFile)(process.execPath,[
        resolve('adapters/explorers/build.ts'),source,output,'picker--default',
        JSON.stringify({args:{disabled:true}}),
      ],{maxBuffer:5*1024*1024})
      const built:Built = JSON.parse(stdout)
      assert.equal(built.simulated,true)
      assert.ok(built.screenPath)
      const browser = await chromium.launch()
      t.after(()=>browser.close())
      const page = await browser.newPage({viewport:{width:340,height:640}})
      page.setDefaultTimeout(10000)
      const errors:string[] = []
      page.on('pageerror',err=>errors.push(err.message))
      await page.route('**/*',async route=>{
        const url = new URL(route.request().url())
        if (url.origin !== 'http://preview.localhost') return route.abort()
        if (url.pathname === '/__design-bridge.js') return route.fulfill({path:resolve('adapters/explorers/bridge.js')})
        const path = join(output,url.pathname)
        if (url.pathname.endsWith('.html')) {
          const body = (await readFile(path,'utf8')).replace('</body>','<script src="/__design-bridge.js" defer></script></body>')
          return route.fulfill({contentType:'text/html',body})
        }
        return route.fulfill({path}).catch(()=>route.abort())
      })
      const url = new URL('http://preview.localhost'+built.screenPath)
      await page.goto(url.href)
      const variant = page.frameLocator('[data-design-histoire]')
      const picker = variant.getByRole('combobox',{name:'Destination'})
      await page.locator('body[data-design-controls=applied]').waitFor()
      await variant.getByText('Simulated screen').waitFor()
      assert.equal(await picker.isDisabled(),true)
      url.searchParams.set('designArgs',JSON.stringify({disabled:false}))
      await page.goto(url.href)
      await page.locator('body[data-design-controls=applied]').waitFor()
      assert.equal(await picker.isDisabled(),false)
      await picker.focus()
      await page.keyboard.press('Enter')
      await variant.getByRole('option',{name:'Shared with the entire studio'}).waitFor()
      await page.keyboard.press('Escape')
      assert.equal(await picker.evaluate(el=>el === document.activeElement),true)
      assert.equal(await variant.locator('html').evaluate(el=>el.scrollWidth <= innerWidth),true)
      url.searchParams.set('designArgs',JSON.stringify({unknown:false}))
      await page.goto(url.href)
      await page.getByText('Unavailable controls in this variant · unknown').waitFor()
      assert.deepEqual(errors,[])
    })
  }
}
