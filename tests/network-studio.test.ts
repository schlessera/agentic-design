import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { chromium, type Page } from 'playwright'
import type { DesignEvent, Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'
import { offlineRegistry } from './network-update-fixture.ts'

// Run both gateways through the shipped CLI. The client never gets the
// server's service directory.
test('Server Studio and a paired client share live revisions, with independent browser access and revocation',
  {timeout: 90_000}, async t => {
  const p = pilot()
  const registry = offlineRegistry(p.state)
  const clientEnv = {...p.env, DESIGN_HOME:join(p.state,'client')}
  const browser = await chromium.launch()
  const stops: (() => Promise<void>)[] = []
  t.after(async () => {
    await browser.close()
    await Promise.all(stops.map(stop => stop()))
    p.cleanup()
  })
  const cli = (args:string[], env = p.env, input?:string) =>
    execFileSync(p.env.DESIGN_BIN,args,{env,input,encoding:'utf8',timeout:15_000}).trim()
  async function start(args:string[], env = p.env) {
    const child = spawn(p.env.DESIGN_BIN,args,{env:{...env,...registry},stdio:['ignore','pipe','pipe']})
    const closed = once(child,'close')
    let log = ''
    child.stderr.setEncoding('utf8').on('data', data => log += data)
    async function stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await closed
    }
    stops.push(stop)
    const lines = createInterface({input:child.stdout})
    const [url] = await Promise.race([
      once(lines,'line',{signal:AbortSignal.timeout(15_000)}),
      closed.then(() => { throw new Error('Studio exited before startup. ' + log) }),
    ])
    const target = new URL(url)
    assert.equal(target.hostname,'127.0.0.1')
    assert.equal(target.searchParams.get('studio'),'1')
    return {url:target, stop}
  }

  const server = await start(['server','--port','0'])
  const direct = await browser.newPage()
  const client = await browser.newPage()
  for (const page of [direct,client]) page.setDefaultTimeout(12_000)
  const invite = (role:string, name:string) => cli(['server','invite',role,name])
  async function preview(page:Page, id:string, text:string) {
    const button = page.frameLocator('iframe[data-revision-id="' + id + '"]').getByRole('button',{name:text, exact:true})
    await button.click()
    const {url, saved} = await button.evaluate(() => ({
      url:location.href, saved:localStorage.length + sessionStorage.length,
    }))
    assert.equal(saved,0)
    const frame = new URL(url)
    assert.match(frame.hostname,/^[a-f0-9]{32}\.localhost$/)
    assert.equal(frame.port,new URL(page.url()).port)
    assert.notEqual(frame.origin,new URL(current.url).origin)
    return frame
  }
  async function submit(page:Page,text:string):Promise<DesignEvent> {
    await page.getByLabel('Message to agent').fill(text)
    const receipt = page.waitForResponse(r => r.url().endsWith('/api/feedback.submit'))
    await page.getByRole('button',{name:'Send message'}).click()
    const result = await receipt
    assert.equal(result.status(),200)
    return result.json()
  }
  const devices = (): {role:string; id:string}[] => JSON.parse(cli(['server','devices']))

  await direct.goto(server.url.href)
  await direct.getByLabel('Pairing code').fill(invite('browser','review'))
  await direct.getByRole('button',{name:'Pair browser'}).click()
  await direct.getByLabel('Server Git checkout').fill(p.checkout)
  await direct.getByRole('button',{name:'Find components'}).click()
  await direct.getByLabel('Example ID').fill('picker')
  await direct.getByLabel('I trust').check()
  const creation = direct.waitForResponse(r => r.url().endsWith('/api/task.bind'))
  await direct.getByRole('button',{name:'Open canvas'}).click()
  const task:Task = await (await creation).json()
  assert.equal(task.checkout,realpathSync(p.checkout))
  const taskId = task.id
  const current = await p.ready(taskId)
  const original = await preview(direct,current.id,'current')
  const event = await submit(direct,'Try a shorter label')
  const draft = await p.call('round.reserve',{taskId,eventId:event.id})
  writeFileSync(join(draft.dir,'picker.txt'),'Shorter')
  const input = {taskId,revisionId:draft.id}
  const {observationId} = await p.call('preview.build',input)
  await p.call('review.record',{...input, observationId, note:'Read the shorter label'})
  const next = await preview(direct,draft.id,'Shorter')
  assert.notEqual(original.origin,next.origin)

  await server.stop()
  p.stop()
  const restarted = await start(['server','--port',server.url.port])
  assert.equal(restarted.url.origin,server.url.origin)
  await direct.reload()
  await preview(direct,draft.id,'Shorter')
  cli(['client','pair','desk',server.url.origin],clientEnv,invite('client','desk') + '\n')
  const gateway = await start(['client','desk','studio'],clientEnv)
  assert.ok(gateway.url.hash.startsWith('#pair='))
  assert.notEqual(gateway.url.origin,server.url.origin)
  await client.goto(gateway.url.href)
  await client.getByLabel('Server Git checkout').waitFor()
  await client.getByRole('button',{name:new RegExp(basename(p.checkout))}).click()
  await client.getByLabel('Message to agent').waitFor()
  assert.equal(new URL(client.url()).searchParams.get('task'),taskId)
  assert.equal(new URL(client.url()).hash,'')
  assert.equal(await client.evaluate(() => localStorage.length),0)
  const bridged = await preview(client,draft.id,'Shorter')
  assert.notEqual(bridged.hostname,next.hostname)
  await client.reload()
  await preview(client,current.id,'current')
  const reply = await submit(client,'Keep this spacing')
  await direct.getByText('Keep this spacing',{exact:true}).waitFor()
  const saved:Task = await p.call('task.get',{taskId})
  assert.deepEqual(saved.events.map(e => e.id),[event.id,reply.id])
  assert.equal(existsSync(join(clientEnv.DESIGN_HOME,'service.json')),false)

  const paired = devices()
  assert.deepEqual(paired.map(d => d.role).sort(),['browser','client'])
  cli(['server','revoke',paired.find(d => d.role === 'browser')!.id])
  await direct.reload()
  await direct.getByLabel('Pairing code').waitFor()
  assert.equal(await direct.evaluate(() => localStorage.length),0)
  await client.reload()
  await preview(client,draft.id,'Shorter')
  cli(['server','revoke',paired.find(d => d.role === 'client')!.id])
  const denied = client.waitForResponse(r => r.url().includes('/api/') && r.status() === 401)
  await client.reload()
  await denied
  await client.getByRole('heading',{name:'Open a new client link'}).waitFor()
})
