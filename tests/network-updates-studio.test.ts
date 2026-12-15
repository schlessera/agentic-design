import assert from 'node:assert/strict'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { rpc } from '../scripts/network-transport.ts'
import { version } from '../scripts/network-update.ts'
import { future, notes, staged, updatePilot } from './network-update-fixture.ts'

test('one Studio click updates two workers in order, then reconnects to the restarted server',
  {timeout: 100_000}, async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const {p,server,node,cli,start,wait,fleet,restarts,pause} = updatePilot(t)
  const {origin} = new URL(await start(server,'server','--port','0'))
  staged(server.DESIGN_HOME)
  const names = ['Laptop A','Laptop B']
  const homes = []
  for (const name of names) {
    const worker = node(name)
    homes.push(worker.DESIGN_HOME)
    const code = cli(server,['server','invite','worker',name])
    cli(worker,['worker','pair','hub',origin],code)
    staged(worker.DESIGN_HOME)
    await start(worker,'worker','hub','--auto-update')
  }
  await wait(() => fleet.versions().workers.every(w => w.online && w.version === version))

  const code = cli(server,['server','invite','browser','review'])
  const {token} = await rpc({origin},'/api/workspace.pair',{code})
  const viewer = {origin,token}
  const status = await rpc(viewer,'/api/updates.status',{})
  assert.equal(status.admin,false)
  assert.equal(status.release.available,future)
  assert.equal(status.release.notes,notes)
  assert.deepEqual(status.workers.map((w:{name:string}) => w.name),names)
  await assert.rejects(rpc(viewer,'/api/updates.start',{version:future,admin:true}),{status:403})
  assert.equal(fleet.target(),version)

  const desk = node('desk')
  const invite = cli(server,['server','invite','client','desk','--admin'])
  cli(desk,['client','pair','desk',origin],invite)
  const url = await start(desk,'client','desk','studio')
  const page = await browser.newPage()
  page.setDefaultTimeout(15_000)
  const starts:unknown[] = []
  page.on('request',req => {
    if (req.url().endsWith('/api/updates.start')) starts.push(req.postDataJSON())
  })
  await page.goto(url)
  const checkout = page.getByLabel('Server Git checkout')
  await checkout.fill(p.checkout)
  const button = page.getByRole('button',{name:/^Update to /})
  await button.hover()
  assert.ok((await button.getAttribute('aria-label'))?.includes(future))
  const machines = page.getByRole('list',{name:'Machines'})
  for (const name of [...names,status.server.name]) await machines.getByText(name,{exact:true}).waitFor()
  await page.getByText(notes,{exact:true}).waitFor()
  assert.equal(await page.getByRole('link',{name:'Full changelog'}).getAttribute('href'),status.release.url)
  assert.deepEqual(starts,[])

  // Hold the real server launcher between exec and listen long enough for an
  // ordinary Studio refresh to encounter the outage. Keep this same tab open.
  writeFileSync(pause,'')
  const submitted = page.waitForResponse(r => r.url().endsWith('/api/updates.start'))
  await button.click()
  const response = await submitted
  assert.equal(response.status(),200)
  const rollout = await response.json()
  assert.equal(rollout.admin,true)
  assert.equal(rollout.running,true)
  assert.equal(rollout.target,future)
  assert.equal(rollout.server.automatic,false)
  const launches = () => readFileSync(restarts,'utf8').trim().split('\n')
  await wait(() => existsSync(restarts) && launches().includes(server.DESIGN_HOME),55_000)
  assert.deepEqual(launches(),[...homes,server.DESIGN_HOME])
  await page.waitForResponse(r => r.url().endsWith('/api/task.list') && !r.ok())
  await page.getByRole('heading',{name:/Reconnecting to server/}).waitFor()
  assert.equal(await checkout.inputValue(),p.checkout)
  const recovered = page.waitForResponse(r => r.url().endsWith('/api/task.list') && r.ok())
  const complete = page.waitForResponse(async r => {
    if (!r.url().endsWith('/api/updates.status') || !r.ok()) return false
    const state = await r.json()
    return state.server.version === future && state.running === false
  },{timeout:30_000})
  unlinkSync(pause)
  await Promise.all([recovered,complete])
  await page.getByRole('heading',{name:'Server up to date'}).waitFor()
  assert.equal(await machines.getByText('Current',{exact:true}).count(),3)
  assert.equal(await checkout.inputValue(),p.checkout)
  assert.deepEqual(starts,[{version:future}])

  // The original browser pairing and ephemeral server port must still work.
  const updated = await rpc(viewer,'/api/updates.status',{})
  assert.equal(updated.target,future)
  assert.deepEqual(updated.workers.map((w:{name:string}) => w.name),names)
  for (const machine of [updated.server,...updated.workers]) {
    assert.equal(machine.online,true)
    assert.equal(machine.version,future)
    assert.equal(machine.phase,'current')
  }
  assert.deepEqual(launches(),[...homes,server.DESIGN_HOME])
})
