import assert from 'node:assert/strict'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { rpc } from '../scripts/network-transport.ts'
import { version } from '../scripts/network-update.ts'
import { future, notes, staged, updatePilot } from './network-update-fixture.ts'

test('Studio renders Markdown and GitHub references in release notes without starting an update', async t => {
  const {server,start,fleet} = updatePilot(t)
  const url = await start(server,'server','--port','0')
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:360,height:740}})
  page.setDefaultTimeout(10_000)
  const repo = 'https://github.com/schlessera/agentic-design'
  const guide = repo + '/blob/main/packaging/server.md'
  const longUrl = 'https://example.invalid/' + 'a'.repeat(100)
  const markdown = [
    "## What's Changed",
    '* **Connect** `T3` by @schlessera in ' + repo + '/pull/5',
    '* See [the server guide](' + guide + ')',
    '',
    '## Highlights',
    'Fixes #12 in ' + repo + '/commit/a1234567890. See https://github.com/other/tool/issues/45#issuecomment-99.',
    'Keep `@scope #23` literal. [See #12](' + repo + '/pull/12)',
    '',
    longUrl,
    '',
    '<button>Untrusted action</button>',
    '',
    '[Untrusted link](javascript:alert(1))',
  ].join('\n')
  await page.route('**/api/updates.status',async route => {
    const response = await route.fetch()
    const status = await response.json()
    status.release.notes = markdown
    await route.fulfill({response,json:status})
  })
  // Keep the new tab offline while exercising ordinary link activation.
  await page.context().route('https://**',route => route.fulfill({contentType:'text/html',body:'Guide'}))
  const starts:string[] = []
  page.on('request',req => {
    if (req.url().endsWith('/api/updates.start')) starts.push(req.url())
  })
  await page.goto(url + '#pair=' + fleet.devices.invite('browser','review',true))
  await page.getByRole('button',{name:'Update to ' + future,exact:true}).focus()
  const panel = page.getByRole('region',{name:'Network updates'})
  await panel.getByRole('heading',{name:'Highlights'}).waitFor()
  assert.equal(await panel.getByRole('heading',{name:"What's Changed",exact:true}).count(),1)
  assert.equal(await panel.getByRole('heading',{name:'What’s new'}).count(),0)
  const item = panel.getByRole('listitem').filter({hasText:'Connect'})
  assert.equal(await item.locator('strong').innerText(),'Connect')
  assert.equal(await item.locator('code').innerText(),'T3')
  const author = item.getByRole('link',{name:'@schlessera',exact:true})
  const pr = item.getByRole('link',{name:'#5',exact:true})
  assert.equal(await author.getAttribute('href'),'https://github.com/schlessera')
  assert.equal(await pr.getAttribute('href'),repo + '/pull/5')
  const ref = (name:string) => panel.getByRole('link',{name,exact:true})
  assert.equal(await ref('#12').getAttribute('href'),repo + '/issues/12')
  assert.equal(await ref('See #12').getAttribute('href'),repo + '/pull/12')
  assert.equal(await ref('a123456').getAttribute('href'),repo + '/commit/a1234567890')
  assert.equal(await ref('other/tool#45').getAttribute('href'),'https://github.com/other/tool/issues/45#issuecomment-99')
  assert.equal(await panel.locator('code a, a a').count(),0)
  assert.equal(await panel.getByRole('button',{name:'Untrusted action'}).count(),0)
  assert.equal(await panel.getByRole('link',{name:'Untrusted link'}).count(),0)
  assert.ok(await panel.getByText(longUrl,{exact:true}).evaluate(el => {
    const text = document.createRange()
    text.selectNodeContents(el)
    const {left,right} = text.getBoundingClientRect()
    return left >= 0 && right <= innerWidth
  }))
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth))
  const link = panel.getByRole('link',{name:'the server guide',exact:true})
  assert.equal(await link.getAttribute('href'),guide)
  assert.equal(await link.getAttribute('target'),'_blank')
  assert.match(await link.getAttribute('rel') ?? '',/\bnoopener\b/)
  const [tab] = await Promise.all([page.context().waitForEvent('page'),link.click()])
  await tab.waitForURL(guide)
  assert.equal(await tab.evaluate(() => window.opener === null),true)
  assert.deepEqual(starts,[])
  assert.equal(fleet.target(),version)
})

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
  // A local relay still serves its installed assets on a browser reload.
  const notice = page.getByRole('status').filter({hasText:'Server v' + future})
  assert.match(await notice.innerText(),/sync your local client and reopen Studio/)
  assert.equal(await page.getByRole('button',{name:'Reload Studio'}).count(),0)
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
