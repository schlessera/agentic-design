import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Task } from '../sdk/client'

// The shared ID belongs to Studio. Commands copied to the checkout machine
// must use its local ID, including when a patch requires local approval.
test('Studio preserves live edits and patch attribution while a worker reconnects, then drops a withdrawn share', async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(10_000)
  const origin = 'http://127.0.0.1:4545'
  const dist = new URL('./dist/', import.meta.url)
  const html = readFileSync(new URL('index.html', dist), 'utf8')
  const worker = {name:'Notebook',id:'1'.repeat(32),taskId:'2'.repeat(32),online:true,allowApply:false}
  const id = 'w-' + worker.id + '-' + '3'.repeat(32)
  const patchId = '4'.repeat(64)
  const task:Task = {
    id, worker, host:'cli', sessionId:'session', mode:'temporary', checkout:'/work/editor',
    connected:false, policy:'reported', delegation:'none', decision:'reviewer', reserved:false,
    permissions:[], story:'picker', events:[], lockedId:'revision',
    implementationVersion:1,
    implementation:{requestId:'requested',revisionId:'revision',candidateId:'candidate',status:'verified',
      patchId,planId:'checks',checkIds:['picker'],scope:{kind:'component',paths:['picker.ts']},cases:[],attempts:1,maxAttempts:2},
    revisions:[{id:'revision',label:'1a',status:'ready',observations:[]},
      {id:'candidate',role:'implementation',label:'Implementation',status:'ready',observations:[]}],
  }
  const unexpected:string[] = []
  const submissions:object[] = []
  const preview = 'http://' + '5'.repeat(32) + '.localhost:4545'
  let loads = 0, revoked = false, restarting = false, previewPath = '/frame'
  await page.route('**/*', route => {
    const req = route.request()
    const {origin:host, pathname} = new URL(req.url())
    if (host === preview) {
      loads++
      return route.fulfill({ contentType:'text/html', body:'<p>Preview ' + loads + '</p><input>' })
    }
    if (host !== origin) return route.abort()
    if (pathname === '/') return route.fulfill({ contentType:'text/html',
      body:html.replace('<head>', '<head><meta name="design-server" content="1">') })
    if (pathname.startsWith('/assets/')) return route.fulfill({path:fileURLToPath(new URL(pathname.slice(1), dist))})
    if (!pathname.startsWith('/api/')) return route.abort()
    const send = (json:unknown) => route.fulfill({json})
    const input = req.postDataJSON()
    if (input.taskId && input.taskId !== id) unexpected.push(input.taskId)
    switch (pathname) {
      case '/api/workspace.pair': return send({token:'test'})
      case '/api/studio.activity':
        assert.equal(req.postDataJSON().taskId,task.id)
        assert.doesNotMatch(req.postData()!, /Try a compact heading|Edited in the preview|https?:|checkout/)
        return send({})
      case '/api/workspace.info': return send({manager:true})
      case '/api/updates.status': return send({workers:[],server:{},release:{}})
      case '/api/project.defaults': return send({starter:'static', explorer:'app', execution:'native'})
      case '/api/task.list': return send([task])
      case '/api/task.get': {
        if (revoked) return route.fulfill({status:404,json:{error:'No longer shared'}})
        if (restarting) return route.fulfill({status:503,body:'Restarting gateway'})
        task.revisions[0].url = worker.online ? preview + previewPath : undefined
        return send(task)
      }
      case '/api/patch.inspect':
        assert.equal(input.candidateId,'candidate')
        assert.equal(input.patchId,patchId)
        return send({
        candidateId:'candidate',planId:'checks',checkIds:['picker'],
        patchId,revisionId:'revision',destination:task.checkout,status:'verified',
        files:[],checks:[],disputed:['picker.ts'],canApply:true,
      })
      case '/api/feedback.submit':
        submissions.push(input)
        return send({requestId:input.requestId})
      default: unexpected.push(pathname); return route.abort()
    }
  })
  const button = (name:string) => page.getByRole('button',{name,exact:true})
  const draft = page.getByLabel('Message to agent')
  await page.goto(origin + '/?studio=1#pair=code')
  await page.getByRole('button',{name:/Worker · Notebook · Online/}).click()
  const frame = page.frameLocator('iframe[data-revision-id="revision"]')
  await frame.getByText('Preview 1').waitFor()
  await page.setViewportSize({width:375,height:844})
  const picker = page.locator('.task-picker span')
  assert.ok(await picker.evaluate(el => el.clientWidth >= 64 && document.body.scrollWidth <= innerWidth))
  await page.setViewportSize({width:1280,height:800})
  await button('Connect agent').click()
  await page.getByText('design connect t3 --task ' + worker.taskId,{exact:true}).waitFor()
  assert.equal(await button('Start Pi').count(),0)
  await button('Close agent settings').click()
  await button('References').click()
  assert.equal(await button('Web page').count(),0)
  assert.equal(await button('Saved library').count(),0)
  await button('Close references').click()
  await frame.getByRole('textbox').fill('Edited in the preview')
  await button('Review').click()
  await page.getByText('design apply ' + worker.taskId + ' ' + patchId,{exact:true}).waitFor()
  assert.equal(await button('Apply patch…').count(),0)
  await button('Full feature').click()
  const choice = page.getByLabel('picker.ts')
  await choice.selectOption('exclude')
  await draft.fill('Try a compact heading')
  restarting = true
  await page.getByRole('heading',{name:'Notebook is unavailable'}).waitFor()
  assert.equal(await button('Send message').isDisabled(),true)
  await draft.press('Enter')
  assert.equal(await draft.inputValue(),'Try a compact heading')
  assert.equal(await page.locator('.work-area[inert] iframe').count(),1)
  // The restarted relay temporarily has only a URL-free, offline snapshot.
  restarting = false
  worker.online = false
  task.events.push({id:'receipt',kind:'feedback',requestId:'last',status:'saved',text:'Saved just before restart'})
  await button('Check again').click()
  await page.getByRole('heading',{name:'Notebook is offline'}).waitFor()
  await page.getByText('Saved just before restart',{exact:true}).waitFor()
  assert.equal(await page.locator('.work-area[inert] iframe').count(),1)
  worker.online = true
  worker.allowApply = true
  await button('Check again').click()
  await choice.waitFor()
  assert.equal(await choice.inputValue(),'exclude')
  await button('Apply patch…').click()
  await button('Apply patch').waitFor()
  worker.online = false
  await page.getByRole('heading',{name:'Notebook is offline'}).waitFor()
  assert.equal(await page.locator('dialog[open]').count(),0)
  worker.online = true
  await button('Check again').click()
  await choice.waitFor()
  assert.equal(await choice.inputValue(),'exclude')
  assert.equal(await page.locator('dialog[open]').count(),0)
  await button('Explore').click()
  assert.equal(await frame.getByRole('textbox').inputValue(),'Edited in the preview')
  assert.equal(loads,1)
  assert.equal(await draft.inputValue(),'Try a compact heading')
  assert.deepEqual(submissions,[])
  const receipt = page.waitForResponse(r => r.url().endsWith('/api/feedback.submit'))
  await button('Send message').click()
  await receipt
  assert.equal(submissions.length,1)
  assert.partialDeepStrictEqual(submissions[0],{taskId:id,text:'Try a compact heading'})
  previewPath = '/new-attempt'
  await frame.getByText('Preview 2').waitFor()
  revoked = true
  await page.getByText('No longer shared',{exact:true}).waitFor()
  assert.equal(await page.locator('iframe').count(),0)
  assert.equal(await draft.count(),0)
  assert.deepEqual(unexpected,[])
})
