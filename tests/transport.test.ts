import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { chromium } from 'playwright'
import { enableCapture } from '../scripts/browser.ts'
import type { DesignEvent, Feedback, Observation, Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

// This is a local interruption test, not a second-machine or SSH result.
// Chromium uses one disposable forward for the control page and every
// preview origin. The only possible upstream is the fixture's loopback port.
async function transport(t:TestContext, workspace:string) {
  const service = new URL(workspace)
  assert.equal(service.hostname,'127.0.0.1')
  const origins = new Set<string>()
  const receipts:DesignEvent[] = []
  let dropping = false
  const forward = createServer((incoming,browser)=>{
    const target = new URL(incoming.url!,service.origin)
    const preview = /^[a-f0-9]{32}\.localhost$/.test(target.hostname)
    if (target.protocol !== 'http:' || target.port !== service.port ||
        (target.origin !== service.origin && !preview)) return browser.writeHead(403).end()
    origins.add(target.origin)
    const submit = target.origin === service.origin && target.pathname === '/api/feedback.submit'
    if (submit && !receipts.length) dropping = true
    const upstream = request({
      host:'127.0.0.1', port:service.port, path:target.pathname+target.search,
      method:incoming.method,headers:{...incoming.headers,host:target.host},agent:false,
    },response=>{
      if (submit && dropping) {
        const chunks:Buffer[] = []
        response.on('data',chunk=>chunks.push(chunk))
        response.on('end',()=>{
          // Wait for the service's complete acknowledgment, then drop every
          // browser socket without sending even the response headers.
          receipts.push(JSON.parse(Buffer.concat(chunks).toString()))
          forward.close()
          forward.closeAllConnections()
        })
      } else if (dropping) {
        // A concurrent poll must not acknowledge the request during the cut.
        response.resume()
        browser.destroy()
      } else {
        browser.writeHead(response.statusCode!,response.headers)
        response.pipe(browser)
      }
    })
    upstream.on('error',()=>browser.destroy())
    incoming.pipe(upstream)
  })
  async function listen(port:number) {
    dropping = false
    forward.listen(port,'127.0.0.1')
    await once(forward,'listening')
  }
  await listen(0)
  t.after(()=>{ forward.close(); forward.closeAllConnections() })
  const address = forward.address()
  assert.ok(address && typeof address === 'object')
  return {
    proxy:{server:'http://127.0.0.1:'+address.port},
    origins,receipts,forward,restore:()=>listen(address.port),
  }
}

test('AC69 · local transport loss after saving 1d preserves the capture and produces one round',
  {timeout:90_000},async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const {checkout,call} = p
  writeFileSync(p.env.DESIGN_STORYBOOK_ADAPTER,`
    import {mkdirSync,writeFileSync,readFileSync} from 'node:fs'
    const [source,site] = process.argv.slice(2)
    const label=readFileSync(source+'/picker.txt','utf8')
    mkdirSync(site)
    writeFileSync(site+'/iframe.html','<style>body{font:24px system-ui}label{display:block;padding:24px}label:has(:checked){background:#b3cbff}</style>'+
      '<main id="storybook-root"><h2>Picker '+label+'</h2>'+
      '<label><input name="effort" type="radio" value="medium" checked>Medium</label>'+
      '<label><input name="effort" type="radio" value="high">High</label></main>')
    console.log(JSON.stringify({path:'/iframe.html?id=picker'}))
  `)
  const task = await call('task.bind',{checkout,trusted:true,delegate:true,
    story:'picker',brief:'Show five picker alternatives',count:5})
  const taskId = task.id
  const get = ():Promise<Task>=>call('task.get',{taskId})
  const current = await p.ready(taskId)
  type Slot = {id:string;dir:string;label:string}
  async function reveal(slot:Slot) {
    writeFileSync(join(slot.dir,'picker.txt'),slot.label)
    const ref = {taskId,revisionId:slot.id}
    const {observationId} = await call('preview.build',ref)
    await call('review.record',{...ref,observationId,note:'Fixture picker '+slot.label})
  }
  const {slots}:{slots:Slot[]} = await call('round.reserve',{taskId,eventId:task.events[0].id})
  assert.deepEqual(slots.map(s=>s.label),['1a','1b','1c','1d','1e'])
  for (const slot of slots) await reveal(slot)

  const link = await transport(t,task.url)
  const browser = await chromium.launch({proxy:link.proxy})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:1600,height:1000}})
  page.setDefaultTimeout(12_000)
  const submissions:string[] = []
  page.on('request',req=>{
    if (req.url().endsWith('/api/feedback.submit')) submissions.push(req.postDataJSON().requestId)
  })
  await enableCapture(page,task.url)
  await page.goto(task.url)
  const button = (name:string)=>page.getByRole('button',{name,exact:true})
  const tile = (id:string)=>page.frameLocator('iframe[data-revision-id="'+id+'"]')
  const reserve = page.waitForResponse(r=>r.url().endsWith('/api/decision.set'))
  await button('Me').click()
  const before:Task = await (await reserve).json()
  assert.ok(before.reserved)
  const sync = page.waitForResponse(r=>r.url().endsWith('/api/comparison.set'))
  await button('Sync interactions').click()
  assert.equal((await (await sync).json()).viewSettings.sync,false)
  await page.locator('button[aria-label="Sync interactions"][aria-pressed=false]').waitFor()
  for (const {id,label} of [current,...slots]) {
    const preview = tile(id)
    await preview.getByRole('heading',{name:'Picker '+label.toLowerCase()}).waitFor()
    assert.equal(await preview.getByLabel('Medium').isChecked(),true)
    await preview.getByLabel('High').check()
    assert.equal(await preview.getByLabel('High').evaluate(()=>sessionStorage.getItem('design.session')),null)
  }
  assert.equal(link.origins.size,7)
  assert.deepEqual(link.origins,new Set([new URL(task.url).origin,
    ...before.revisions.map(r=>new URL(r.url!).origin)]))
  const revisionId = slots[3].id
  async function capture() {
    const recorded = page.waitForResponse(r=>r.url().endsWith('/api/observation.record'))
    await button('Capture 1d').click()
    const obs:Observation = await (await recorded).json()
    assert.equal(obs.revisionId,revisionId)
    assert.equal(obs.kind,'capture')
    const {imagePath} = await call('evidence.read',{taskId,revisionId,observationId:obs.id})
    return {id:obs.id,png:readFileSync(imagePath)}
  }
  const original = await capture()
  await tile(revisionId).getByLabel('Medium').check()
  const later = await capture()
  assert.ok(!original.png.equals(later.png))
  await page.getByLabel('Reference image').selectOption(original.id)
  await page.getByLabel('Number of variations').selectOption('1')
  const text = 'Keep the highlighted High row and shorten the heading.'
  await page.getByLabel('Message to agent').fill(text)
  const cut = once(link.forward,'close')
  const lost = page.waitForEvent('requestfailed',req=>req.url().endsWith('/api/feedback.submit'))
  await button('Send message').click()
  await Promise.all([cut,lost])
  assert.equal(link.forward.listening,false)
  await page.getByText('Delivery unconfirmed.',{exact:false}).waitFor()
  await page.getByText('Updates paused.',{exact:false}).waitFor()
  const pending = ():Promise<Feedback|null>=>page.evaluate(id=>
    JSON.parse(sessionStorage.getItem('design.pending.'+id) ?? 'null'),taskId)
  const receipt = link.receipts[0]
  assert.partialDeepStrictEqual(receipt,{text,status:'saved',revisionId,observationId:original.id})
  assert.partialDeepStrictEqual(await pending(),{text,requestId:receipt.requestId,revisionId,observationId:original.id})
  assert.equal((await get()).events.at(-1)?.id,receipt.id)

  // The coding side can advance the saved request while the browser is offline.
  const resume = ()=>call('round.reserve',{taskId,eventId:receipt.id})
  const next = await resume()
  assert.equal(next.label,'2a')
  assert.equal((await resume()).id,next.id)
  await link.restore()
  const refreshed = page.waitForResponse(r=>r.url().endsWith('/api/task.get') && r.ok())
  await button('Retry now').click()
  const recovered:Task = await (await refreshed).json()
  assert.partialDeepStrictEqual(recovered,{id:taskId,sessionId:before.sessionId,
    reserved:true,decision:before.decision,delegation:before.delegation,permissions:before.permissions})
  await page.locator('[title="'+receipt.id+'"]').filter({hasText:'Received'}).waitFor()
  assert.equal(await pending(),null)
  assert.equal(await page.getByLabel('Message to agent').inputValue(),'')
  await reveal(next)
  await button('View 2a').click()
  await tile(next.id).getByRole('heading',{name:'Picker 2a'}).waitFor()
  await tile(next.id).getByLabel('High').check()
  assert.equal(link.origins.size,8)

  // Reopen without the browser's in-memory image cache and verify the bytes.
  await page.reload()
  const read = page.waitForResponse(r=>r.url().endsWith('/api/evidence.read'))
  await page.locator('button[title="'+original.id+'"]').click()
  const {png} = await (await read).json()
  assert.ok(original.png.equals(Buffer.from(png,'base64')))
  await page.getByRole('dialog').getByRole('img').waitFor()
  const final = await get()
  assert.deepEqual(submissions,[receipt.requestId])
  assert.equal(link.receipts.length,1)
  assert.deepEqual(final.events.map(e=>e.id),[task.events[0].id,receipt.id])
  assert.partialDeepStrictEqual(final.events[1],{status:'acted',resultIds:[next.id],observationId:original.id})
  assert.deepEqual(final.revisions.map(r=>r.label),['Current','1a','1b','1c','1d','1e','2a'])
  assert.equal(final.revisions.at(-1)?.parent,revisionId)
  assert.deepEqual(final.permissions,before.permissions)
  await assert.rejects(call('decision.set',{taskId,decision:'agent'}),/reserved/)
})
