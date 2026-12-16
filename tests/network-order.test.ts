import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { chromium } from 'playwright'
import { rpc } from '../scripts/network-transport.ts'
import { Fleet, version } from '../scripts/network-update.ts'
import { future, staged, updatePilot } from './network-update-fixture.ts'

function coordinator(t:TestContext) {
  const home = mkdtempSync(join(tmpdir(),'design-rollout-'))
  t.after(() => rmSync(home,{force:true,recursive:true}))
  let now = Date.now()
  t.mock.method(Date,'now',() => now)
  const fleet = new Fleet(home)
  const {devices} = fleet
  const admin = devices.pair(devices.invite('browser','desktop',true),'browser').device
  const worker = (name:string) => devices.pair(devices.invite('worker',name),'worker').device.id
  let published = future
  const name = '@schlessera/agentic-design'
  const registry = 'https://registry.npmjs.org/' + name
  t.mock.method(globalThis,'fetch',async (url:string) => {
    if (url !== registry + '/latest') return new Response(null,{status:404})
    return Response.json({name,version:published,dist:{
      tarball:registry + '/-/agentic-design-' + published + '.tgz',integrity:'sha512-'+'a'.repeat(86)+'==',
    }})
  })
  const start = () => fleet.studio(admin,'updates.start',{version:future})
  const current = {version,automatic:true,seen:0,phase:'current'} as const
  fleet.report('server',{...current,automatic:false})
  return {fleet,home,worker,admin,current,start,tick:(ms:number)=>now+=ms,publish:(v:string)=>published=v}
}

test('restarts reconstruct one release, pause on failed and missing workers and never mistake a restart for a receipt',async t => {
  const {fleet,home,worker,admin,current,start,tick,publish} = coordinator(t)
  const a = worker('A')
  tick(1)
  const b = worker('B'), manual = worker('manual'), offline = worker('offline')
  fleet.report(a,current)
  tick(1)
  fleet.report(b,current)
  fleet.report(manual,{...current,automatic:false})
  const [first,duplicate] = await Promise.all([start(),start()])
  assert.equal(first.started,duplicate.started)
  assert.equal(first.next,a)
  assert.equal(first.serverApproved,true)
  assert.equal(first.workers.find(w=>w.id===b)?.queued,true)
  assert.equal(fleet.heartbeat(b,current),version)
  assert.equal(fleet.heartbeat(offline,current),version)
  assert.equal(fleet.heartbeat(a,{...current,phase:'failed'}),future)
  assert.equal(fleet.heartbeat('server',current),version)
  tick(21_000)
  const recovered = new Fleet(home)
  const paused = await recovered.studio(admin,'updates.status',{})
  assert.equal(paused.workers.find(w=>w.id===a)?.online,false)
  assert.equal(paused.next,a)
  publish('99.1.1')
  assert.equal((await recovered.upgrade(true)).target,future)
  assert.equal((await recovered.studio(admin,'updates.status',{})).release.available,future)
  assert.equal(recovered.heartbeat(a,{...current,version:future,phase:'restarting'}),future)
  assert.equal(recovered.heartbeat(b,current),version)
  assert.equal(recovered.heartbeat(a,{...current,version:future}),future)
  assert.equal(recovered.heartbeat(b,current),future)
  assert.equal(recovered.heartbeat('server',current),version)
  recovered.heartbeat(b,{...current,version:future})
  assert.equal(recovered.heartbeat('server',current),future)
  assert.equal(recovered.versions().running,true)
  recovered.heartbeat('server',{...current,version:future})
  assert.equal(recovered.versions().running,false)
  assert.equal(recovered.heartbeat(offline,current),future)
})

test('the displayed version must still be official and the operator must still be authorized',async t => {
  const {fleet,admin,start,publish} = coordinator(t)
  assert.equal((await fleet.studio(admin,'updates.status',{})).offer,future)
  publish('99.1.1')
  await assert.rejects(start(),/release changed/)
  await assert.rejects(fleet.studio(admin,'updates.start',{version:future,command:'other'}),{status:400})
  assert.equal(fleet.target(),version)
  publish(future)
  const pending = start()
  fleet.devices.revoke(admin.id)
  await assert.rejects(pending,{status:401})
  assert.equal(fleet.target(),version)
})

test('a connected worker and an active Studio interaction hold their places until idle',async t => {
  const {fleet,admin,worker,current,start,tick} = coordinator(t)
  const a = worker('A')
  fleet.report(a,current)
  await start()
  fleet.heartbeat(a,{...current,phase:'waiting for idle',reason:'Agent work in progress'})
  assert.equal(fleet.heartbeat('server',current),version)
  const state = await fleet.studio(admin,'updates.status',{active:true})
  assert.equal(state.workers[0].reason,'Agent work in progress')
  assert.equal(fleet.gateway.begin(),'Studio is in use')
  tick(15_001)
  assert.equal(fleet.gateway.begin(),undefined)
  fleet.gateway.resume()
  fleet.devices.revoke(a)
  assert.equal(fleet.heartbeat('server',current),future)
})

test('a partial Studio upload finishes before activation and its receipt survives a direct browser update', {timeout:60_000}, async t => {
  const {p,server,start,wait,fleet} = updatePilot(t)
  const {origin} = new URL(await start(server,'server','--port','0'))
  const code = fleet.devices.invite('browser','owner',true)
  const {token} = await rpc({origin},'/api/workspace.pair',{code})
  const owner = {origin,token}
  const client = {...fleet.devices.pair(fleet.devices.invite('client','bridge',true),'client'),origin}
  await assert.rejects(rpc(client,'/network/call',{op:'updates.start',input:{version:future}}))
  assert.equal(fleet.target(),version)
  staged(server.DESIGN_HOME)
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,baseline:false})
  const body = JSON.stringify({taskId:task.id,text:'Preserve me',requestId:'upload'})
  const upload = request(origin + '/api/feedback.submit',{method:'POST',
    headers:{origin,authorization:'Bearer ' + token,'content-type':'application/json','content-length':Buffer.byteLength(body)}})
  t.after(()=>upload.destroy())
  const response = once(upload,'response')
  upload.write(body.slice(0,-1))
  const state = await rpc(owner,'/api/updates.start',{version:future})
  assert.equal(state.running,true)
  await wait(()=>fleet.versions().server.reason === 'Finishing active requests')
  assert.equal(existsSync(join(server.DESIGN_HOME,'network/active')),false)
  upload.end(body.slice(-1))
  const [receipt] = await response
  assert.equal(receipt.statusCode,200)
  receipt.resume()
  await wait(()=>fleet.versions().server.version===future)
  assert.equal(existsSync(join(server.DESIGN_HOME,'network/switching')),false)
  const saved = await rpc(owner,'/api/task.get',{taskId:task.id})
  assert.deepEqual(saved.events.map((e:{requestId:string})=>e.requestId),['upload'])
})

test('a live preview and unsent feedback keep their state when an idle Studio server updates', {timeout:80_000}, async t => {
  const {p,server,start,wait,fleet} = updatePilot(t)
  const url = await start(server,'server','--port','0')
  staged(server.DESIGN_HOME)
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'picker'})
  const current = await p.ready(task.id)
  const code = fleet.devices.invite('browser','operator',true)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(15_000)
  let pairings = 0
  page.on('request',req => {
    if (req.url().endsWith('/api/workspace.pair')) pairings++
  })
  const first = page.waitForResponse(r => r.url().endsWith('/api/task.get') && r.ok())
  await page.goto(url + '&task=' + task.id + '#pair=' + code)
  const initial = await (await first).json()
  assert.equal(initial.revisions[0].id,current.id)
  const frame = page.frameLocator('iframe[data-revision-id="' + current.id + '"]')
  const original = await frame.getByRole('button',{name:'current'}).evaluate(el => {
    const field = document.createElement('input')
    field.value = 'in progress'
    el.after(field)
    return location.href
  })
  const draft = page.getByLabel('Message to agent')
  await draft.fill('Still composing')
  const icon = page.getByRole('button',{name:'Update to ' + future,exact:true})
  const reload = page.getByRole('button',{name:'Reload Studio',exact:true})
  await icon.focus()
  await page.getByRole('link',{name:'Full changelog'}).waitFor()
  assert.equal(await reload.count(),0)
  await page.keyboard.press('Escape')
  await page.getByRole('link',{name:'Full changelog'}).waitFor({state:'hidden'})
  assert.equal(fleet.target(),version)
  // The new gateway can send its full snapshot before the update badge
  // refreshes. Later polls correctly return only an unchanged receipt.
  const [response] = await Promise.all([
    page.waitForResponse(async r => r.url().endsWith('/api/task.get') && r.ok() &&
      (await r.json()).cursor.split('.')[0] !== initial.cursor.split('.')[0], {timeout:55_000}),
    (async () => {
      await page.keyboard.press('Enter')
      await wait(()=>fleet.versions().server.reason === 'Studio is in use')
      await wait(()=>fleet.versions().server.version===future)
      await page.getByRole('heading',{name:'Server up to date'}).waitFor()
    })(),
  ])
  assert.equal((await response.json()).revisions[0].url,original)
  await page.keyboard.press('Escape')
  await page.getByRole('region',{name:'Network updates'}).waitFor({state:'hidden'})
  await page.getByRole('status').filter({hasText:'v' + future}).waitFor()
  await reload.waitFor()
  assert.equal(await draft.inputValue(),'Still composing')
  assert.equal(await frame.getByRole('textbox').inputValue(),'in progress')
  assert.equal((await page.request.get(original)).status(),200)
  assert.equal(existsSync(join(server.DESIGN_HOME,'network/resume.json')),false)

  // Only an explicit reload should replace the document. The new tab content
  // must reuse the pairing and open the same task without another prompt.
  await Promise.all([page.waitForEvent('framenavigated',f => f === page.mainFrame()),reload.click()])
  await page.getByRole('button',{name:'Server up to date',exact:true}).waitFor()
  await frame.getByRole('button',{name:'current'}).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('task'),task.id)
  assert.equal(pairings,1)
  assert.equal(await reload.count(),0)
  fleet.devices.revoke(fleet.devices.list()[0].id)
  assert.equal((await page.request.get(original)).status(),403)
})
