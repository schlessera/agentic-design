import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { ImplementationRequest, Task } from '../sdk/client'

// The mock drives the same task updates a second Studio tab or host can make
// while an earlier patch inspection is still in flight.
test('Studio retries one implementation, repairs it and discards late patch approvals', async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:390,height:844}})
  page.setDefaultTimeout(7500)
  const origin = 'http://127.0.0.1:7010'
  const task:Task = {
    id:'task', checkout:'/work/editor', story:'picker', sessionId:'session', host:'cli',
    mode:'temporary', connected:false, policy:'reported', delegation:'none',
    decision:'reviewer', reserved:false, permissions:[], events:[], lockedId:'design',
    implementationVersion:1,
    revisions:[{id:'design',label:'1a',status:'ready',observations:[]}],
  }
  const requests:ImplementationRequest[] = []
  const notes:string[] = []
  const unexpected:string[] = []
  page.on('pageerror',error => unexpected.push(error.message))
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  await page.route('**/*', async route => {
    const req = route.request()
    const {pathname} = new URL(req.url())
    if (!pathname.startsWith('/api/')) return route.fulfill({
      path:fileURLToPath(new URL('./dist' + (pathname === '/' ? '/index.html' : pathname), import.meta.url)),
    })
    const send = (json:unknown) => route.fulfill({json})
    const input = req.postDataJSON()
    switch (pathname) {
      case '/api/workspace.pair': return send({token:'test'})
      case '/api/task.get': return send(task)
      case '/api/studio.activity': return send({})
      case '/api/implementation.request':
        requests.push(input)
        if (requests.length === 1) return route.abort()
        task.implementation = {...input,status:'blocked',candidateId:'first',attempts:1,cases:[],gaps:['Missing assertion']}
        return send(task.implementation)
      case '/api/implementation.resume':
        assert.equal(input.requestId,requests[0].requestId)
        notes.push(input.note)
        delete task.implementation!.pausedAtMs
        task.implementation!.status = 'queued'
        task.implementation!.repairNote = input.note
        task.events.push({id:'event-' + notes.length,requestId:input.requestId,kind:'implement',text:'Implement',status:'saved'})
        return send(task.implementation)
      case '/api/implementation.cancel':
        task.implementation!.status = 'cancelled'
        return send(task.implementation)
      case '/api/patch.inspect':
        if (input.candidateId === 'first') await delayed
        return send({...input,designDiff:'+' + input.candidateId,featureDiff:'',planId:'plan',checkIds:['picker'],
          destination:task.checkout,status:'verified',files:[],disputed:[],canApply:true,
          ...(task.implementation?.status === 'stale' && {status:'applied',canApply:false,canUndo:true}),
          checks:[{id:'picker',name:'Selection',status:'passed',tests:{passed:4,failed:0,skipped:0}}]})
      case '/api/patch.undo':
        assert.deepEqual(input,{taskId:task.id,revisionId:'design',candidateId:'second',patchId:'new',confirm:true})
        return send({...input,status:'undone',files:[],disputed:[],checks:[],planId:'plan',checkIds:['picker']})
      default: unexpected.push(pathname); return route.abort()
    }
  })
  const button = (name:string) => page.getByRole('button',{name,exact:true})
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.goto(origin + '/?task=task#pair=code')
  await button('Implement').click()
  await page.getByLabel('Scope',{exact:true}).selectOption('story')
  await page.getByLabel('Allowed files or directories').fill('kit/Picker.stories.tsx')
  await page.getByLabel('Story export or variant').fill('Phone')
  await page.getByLabel('Maximum attempts').fill('2')
  assert.ok(await page.locator('.implementation').evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.equal(requests.length,0)
  await button('Start implementation').click()
  await page.locator('.implementation [role=alert]').waitFor()
  await button('Start implementation').click()
  await page.getByText('Missing assertion').waitFor()
  assert.equal(requests.length,2)
  assert.deepEqual(requests[0],requests[1])
  assert.partialDeepStrictEqual(requests[0],{
    revisionId:'design',maxAttempts:2,scope:{kind:'story',paths:['kit/Picker.stories.tsx'],story:'Phone'},
  })
  await page.getByLabel('Review or repair notes').fill('Check selection')
  await button('Request repair').click()
  await page.getByText('Queued',{exact:true}).waitFor()
  await page.getByText('Note to the agent · Check selection').waitFor()
  assert.deepEqual(notes,['Check selection'])

  // The agent stopped before anything failed. The question and the answer
  // belong in the same place.
  const panel = page.locator('.implementation')
  const question = 'The project has no test.\nMay I add picker.test.mjs?'
  task.implementation!.status = 'candidate'
  task.events[0].status = 'received'
  task.events[0].reply = {host:'t3',text:question}
  task.implementation!.deadlineMs = 1_800_000
  task.implementation!.pausedAtMs = 1_080_000
  await refresh()
  await panel.getByText(question).waitFor()
  assert.equal(await button('Send answer').isDisabled(),true)
  await panel.getByText('start one with a wider scope').waitFor()
  await panel.getByText('Stopped until you answer · 12 min left').waitFor()
  await page.getByLabel('Your answer or notes').fill('Use the browser check')
  await button('Send answer').click()
  await page.getByText('Note to the agent · Use the browser check').waitFor()
  assert.deepEqual(notes,['Check selection','Use the browser check'])
  assert.equal(await panel.getByText(question).count(),0)
  assert.equal(await button('Send answer').count(),0)
  // The scope form keeps the question that asks for more files.
  task.events[1].reply = {host:'t3',text:'I need picker.test.mjs.'}
  await refresh()
  await button('Cancel implementation').click()
  await page.getByText('Cancelled',{exact:true}).waitFor()
  await panel.getByText('I need picker.test.mjs.').waitFor()
  await page.getByLabel('Scope',{exact:true}).selectOption('feature')
  await page.getByLabel('Allowed files or directories').fill('kit')
  await page.getByLabel('Reason for widening scope').fill('Update the actual control')
  await button('Start implementation').click()
  await page.getByText('Missing assertion').waitFor()
  assert.notEqual(requests[2].requestId,requests[0].requestId)
  assert.equal(requests[2].scopeReason,'Update the actual control')

  task.implementation = {...task.implementation!,status:'verified',requestId:'another',gaps:[],
    planId:'plan',patchId:'old',checkIds:['picker']}
  await refresh()
  const pending = page.waitForRequest(r => r.url().endsWith('/api/patch.inspect'))
  await button('Review').click()
  await pending
  task.implementation = {...task.implementation,patchId:'new',candidateId:'second'}
  await refresh()
  await page.getByText('+second',{exact:true}).waitFor()
  const late = page.waitForResponse(r => r.url().endsWith('/api/patch.inspect') && r.request().postDataJSON().patchId === 'old')
  release()
  await (await late).finished()
  await page.getByText('picker · Selection · passed').click()
  await page.getByText('Tests · 4 passed · 0 failed · 0 skipped').waitFor()
  await button('Apply patch…').click()
  await page.getByRole('dialog').waitFor()
  assert.equal(await page.locator('.addition').textContent(),'+second')
  task.lockedId = 'replacement'
  task.revisions.push({id:'replacement',label:'1b',status:'ready',observations:[]})
  await refresh()
  await page.getByRole('heading',{name:'Changes for 1b'}).waitFor()
  assert.equal(await page.locator('dialog[open]').count(),0)
  assert.equal(await button('Apply patch…').count(),0)
  // Changing the required cases after Apply retires the candidate. Keep
  // the existing write available for recovery on its original design.
  task.lockedId = 'design'
  task.implementation.status = 'stale'
  task.preparedPatch = {revisionId:'design',candidateId:'second',patchId:'new',planId:'plan'}
  await refresh()
  await button('Undo…').click()
  await button('Undo patch').click()
  await page.getByText('undone',{exact:true}).waitFor()
  assert.equal(await button('Apply patch…').count(),0)
  assert.equal(await button('Verify patch').count(),0)
  assert.deepEqual(unexpected,[])
})
