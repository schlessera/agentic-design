import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import type { Revision, Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

const story = 'preview-component--default'
const component = (destination:string) => `
  import React, { useState } from 'react'
  import { action, increment } from './action.js'
  export default function Choice() {
    const [count, setCount] = useState(0)
    return <button onClick={() => setCount(increment(count))}>{action} ${destination} {count}</button>
  }
`
const action = (label:string) => `export const action = '${label}'\nexport const increment = n => n + 1\n`

function git(cwd:string,...args:string[]) {
  return execFileSync('git',args,{cwd,encoding:'utf8'})
}

function plainApp(dir:string) {
  rmSync(join(dir,'picker.txt'))
  writeFileSync(join(dir,'package.json'),JSON.stringify({
    name:'choice', private:true, type:'module',
    dependencies:{react:'19.3.1','react-dom':'19.3.1'}, devDependencies:{vite:'8.4.3'},
  }))
  writeFileSync(join(dir,'index.html'),'<div id="app"></div><script type="module" src="/main.jsx"></script>')
  writeFileSync(join(dir,'main.jsx'),`
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Choice from './Choice.jsx'
    createRoot(document.getElementById('app')).render(<Choice/>)
  `)
  writeFileSync(join(dir,'Choice.jsx'),component('Folder'))
  writeFileSync(join(dir,'action.js'),action('Choose'))
  writeFileSync(join(dir,'action.test.js'),`
    import assert from 'node:assert/strict'
    import { increment } from './action.js'
    assert.equal(increment(0),1)
  `)
  git(dir,'add','-A')
  git(dir,'-c','user.name=pilot','-c','user.email=pilot@example.invalid','commit','--no-gpg-sign','-qm','Plain React app')
}

function checkCheckout(dir:string,expected = '') {
  execFileSync(process.execPath,['action.test.js'],{cwd:dir})
  assert.equal(git(dir,'status','--porcelain','--untracked-files=all'),expected)
  assert.deepEqual(readdirSync(dir).filter(name=>name!=='.git').sort(),git(dir,'ls-files').trim().split('\n').sort())
}

type Pilot = ReturnType<typeof pilot>
function checkCleanup(p:Pilot,attempt:string) {
  const files = readdirSync(join(p.env.DESIGN_HOME,'jobs',attempt))
  assert.ok(files.includes('site'))
  assert.ok(!files.some(name=>name==='src' || name.startsWith('.design-storybook-')))
}

async function current(p:Pilot,taskId:string) {
  const end = Date.now()+120000
  while (Date.now()<end) {
    const r = (await p.call('task.get',{taskId})).revisions[0]
    if (r.status==='ready') return r
    if (r.status==='failed') assert.fail(r.error)
    await delay(200)
  }
  assert.fail('Temporary Storybook did not finish building')
}

if (process.env.DESIGN_EXPLORER_TESTS === '1') {
  test('AC37 · temporary Storybook reopens a saved case and a portable copy on updated React source', {timeout:300000}, async t=>{
    const source = pilot(), target = pilot()
    t.after(()=>{source.cleanup();target.cleanup()})
    for (const p of [source,target]) p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
    plainApp(source.checkout)
    const second = join(target.state,'matching')
    git(source.checkout,'clone','--quiet','--no-local',source.checkout,second)
    const {packages} = await source.call('project.discover',{checkout:source.checkout})
    assert.deepEqual(packages[0].explorers,['temporary','app'])
    const browser = await chromium.launch()
    t.after(()=>browser.close())
    const page = await browser.newPage({serviceWorkers:'block'})
    page.setDefaultTimeout(7500)
    await page.route('**/*',route=>new URL(route.request().url()).hostname.endsWith('.localhost')
      ? route.continue() : route.abort())
    async function interact(url:string,label:string,root:string) {
      await page.goto(url)
      await page.locator(root).getByRole('button',{name:label+' 0',exact:true}).click()
      await page.locator(root).getByRole('button',{name:label+' 1',exact:true}).waitFor()
    }
    async function checkViews(r:Pick<Revision,'url'|'screenUrl'>,label:string) {
      assert.ok(r.url && r.screenUrl)
      assert.equal(new URL(r.url).searchParams.get('id'),story)
      assert.equal(new URL(r.screenUrl).pathname,'/__app/index.html')
      await interact(r.url,label,'#storybook-root')
      await interact(r.screenUrl,label,'#app')
    }
    const task = await source.call('task.bind',{
      checkout:source.checkout,trusted:true,story:'auto',brief:'Shorten the action',delegate:true,
      options:{explorer:'temporary',component:'Choice.jsx'},
    })
    const taskId = task.id
    const base = await current(source,taskId)
    await checkViews(base,'Choose Folder')
    checkCleanup(source,base.attempt)
    const draft = await source.call('round.reserve',{taskId,eventId:task.events[0].id,requireScreen:true})
    writeFileSync(join(draft.dir,'action.js'),action('Pick'))
    const revisionId = draft.id
    const built = await source.call('preview.build',{taskId,revisionId})
    await checkViews(built,'Pick Folder')
    checkCleanup(source,built.attempt)
    assert.deepEqual(readFileSync(built.diffPath,'utf8').match(/^diff --git .+$/gm),['diff --git a/action.js b/action.js'])
    await source.call('review.record',{taskId,revisionId,observationId:built.observationId,
      screenObservationId:built.screenObservationId,screenPassed:true,note:'Both buttons increment with the shorter label'})
    await source.call('direction.lock',{taskId,revisionId})
    const caseId = story
    const capture = await source.call('state.capture',{taskId,caseId})
    await source.call('state.review',{taskId,caseId,revisionId,observationId:capture.observationId,note:'Folder visible'})
    const {path} = await source.call('session.export',{taskId})
    assert.equal(readFileSync(path).subarray(0,2).toString(),'PK')
    source.stop()
    checkCheckout(source.checkout)
    const restored = await target.call('session.import',{path,checkout:second,trusted:true})
    assert.notEqual(restored.id,taskId)
    assert.notEqual(new URL(restored.cases[0].url).origin,new URL(capture.url).origin)
    assert.equal(restored.options.component,'Choice.jsx')
    checkCheckout(second)

    for (const [p,checkout,id,destination] of [
      [source,source.checkout,taskId,'Project'],[target,second,restored.id,'Workspace'],
    ] as const) {
      const saved = await p.call('task.get',{taskId:id})
      assert.equal(saved.cases[0].id,caseId)
      assert.equal(saved.cases[0].status,'ready')
      await interact(saved.cases[0].url,'Pick Folder','#storybook-root')
      p.stop()
      writeFileSync(join(checkout,'Choice.jsx'),component(destination))
      await p.call('task.refresh',{taskId:id})
      p.stop()
      const reopened:Task = await p.call('task.get',{taskId:id})
      assert.equal(reopened.lockedId,revisionId)
      assert.equal(reopened.cases?.[0].status,'pending')
      const alternative = reopened.revisions.find(r=>r.label==='1a' && !r.superseded)!
      assert.equal(alternative.previousId,revisionId)
      assert.equal(alternative.status,'pending',alternative.error)
      for (const r of [reopened.revisions[0],alternative]) {
        assert.equal(r.framework,'react')
        assert.equal(r.explorer,'temporary')
        assert.equal(r.catalog?.find(s=>s.id===story)?.source,'Choice.jsx')
        checkCleanup(p,(r as Revision & {attempt:string}).attempt)
        await checkViews(r,(r.label==='Current'?'Choose ':'Pick ')+destination)
      }
      const evidence = (view:string) => alternative.observations.find(o=>o.kind==='render' && o.view===view)!.id
      await p.call('review.record',{taskId:id,revisionId:alternative.id,observationId:evidence('component'),
        screenObservationId:evidence('screen'),screenPassed:true,note:'Both views show '+destination})
      execFileSync(p.env.DESIGN_BIN,['lock',id,'1a'],{env:p.env,input:'yes\n'})
      const fresh = await p.call('state.capture',{taskId:id,caseId})
      assert.equal(fresh.revisionId,alternative.id)
      await interact(fresh.url,'Pick '+destination,'#storybook-root')
      checkCheckout(checkout,' M Choice.jsx\n')
    }
  })
}
