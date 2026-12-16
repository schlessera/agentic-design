import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { pilot } from './fixture.ts'
import { updatePilot } from './network-update-fixture.ts'

test('conditional task reads cover live host connections and durable changes',async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const host = {host:'t3',sessionId:'test',marker:'local'}
  const {id:taskId} = await p.call('task.bind',{...host,checkout:p.checkout,trusted:true})
  await p.ready(taskId)
  const read = (ifCursor:string) => p.call('task.get',{taskId,ifCursor,watch:false})
  const first = await read('')
  assert.equal(first.connected,false)
  assert.deepEqual(await read(first.cursor),{unchanged:true,cursor:first.cursor})
  const {connectionId} = await p.call('host.connect',{...host,taskId})
  const connected = await read(first.cursor)
  assert.equal(connected.connected,true)
  assert.notEqual(connected.cursor,first.cursor)
  assert.deepEqual(await read(connected.cursor),{unchanged:true,cursor:connected.cursor})
  await p.call('host.disconnect',{taskId,connectionId})
  assert.equal((await read(connected.cursor)).connected,false)
  p.stop()
  const restarted = await read(first.cursor)
  assert.equal(restarted.id,taskId)
  assert.notEqual(restarted.cursor,first.cursor)
  assert.equal((await p.call('task.get',{taskId})).cursor,undefined)
})

test('Studio backs off idle reads and refreshes sibling tabs on focus without reloading drafts or the project list',
  {timeout:45_000},async t=>{
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const {p,server,start,fleet} = updatePilot(t)
  const url = await start(server,'server','--port','0')
  const {id:taskId} = await p.call('task.bind',{checkout:p.checkout,trusted:true})
  await p.ready(taskId)
  const context = await browser.newContext()
  const page = await context.newPage()
  const reads:number[] = []
  const lists:string[] = []
  page.on('request',req=>{
    if (req.url().endsWith('/api/task.get')) reads.push(performance.now())
    if (req.url().endsWith('/api/task.list')) lists.push(req.url())
  })
  const read = (timeout=12_000) => page.waitForResponse(r=>r.url().endsWith('/api/task.get') && r.ok(),{timeout})
  const first = read()
  await page.goto(url+'&task='+taskId+'#pair='+fleet.devices.invite('browser','reviewer'))
  const task = await (await first).json()
  assert.equal(task.id,taskId)
  const draft = page.getByLabel('Message to agent')
  await draft.fill('Still composing')
  for (let i=0;i<3;i++) {
    const response = await read()
    assert.equal(response.request().postDataJSON().ifCursor,task.cursor)
    assert.deepEqual(await response.json(),{unchanged:true,cursor:task.cursor})
  }
  assert.ok(reads.at(-1)!-reads.at(-2)! >= 4000, 'idle polling should have backed off')
  assert.deepEqual(lists,[])
  const peer = await context.newPage()
  await peer.goto(url+'&task='+taskId)
  await peer.getByLabel('Message to agent').waitFor()
  const event = await p.call('feedback.submit',{taskId,requestId:'test-notification',text:'Choose a shorter label'})
  // Only the second tab gains focus. The first is eight seconds from its next
  // poll and must still revalidate against the service on the change signal.
  const refreshed = read(2500)
  await peer.evaluate(()=>window.dispatchEvent(new Event('focus')))
  const next = await (await refreshed).json()
  assert.equal(next.events.at(-1).id,event.id)
  assert.notEqual(next.cursor,task.cursor)
  await peer.getByText('Choose a shorter label',{exact:true}).waitFor()
  await peer.close()
  await page.getByText('Choose a shorter label',{exact:true}).waitFor()
  assert.equal(await draft.inputValue(),'Still composing')
  const index = page.waitForResponse(r=>r.url().endsWith('/api/task.list'))
  await page.locator('.task-picker').hover()
  const response = await index
  assert.equal(response.request().postDataJSON().projectIndex,true)
  const [row] = await response.json()
  assert.equal(row.id,taskId)
  assert.deepEqual(row.events,[{text:'Choose a shorter label'}])
  assert.ok(!('revisions' in row) && !('catalog' in row) && !('automation' in row))
  await page.close()
})
