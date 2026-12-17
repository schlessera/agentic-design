import { adopt, labelCheck } from './implementation-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright'
import { DesignClient, type Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'
import { offlineRegistry } from './network-update-fixture.ts'

// Each machine runs the same CLI against a separate private service directory.
async function network(t: TestContext) {
  const server = pilot(), worker = pilot()
  // These tests share tasks explicitly, so automatic publishing stays off.
  Object.assign(worker.env,{DESIGN_LOCAL_LINKS:'1'})
  const client = {...server.env, DESIGN_HOME:join(server.state,'client')}
  const registry = offlineRegistry(server.state)
  const binary = server.env.DESIGN_BIN
  const cli = (env:NodeJS.ProcessEnv, args:string[], input?:string) =>
    execFileSync(binary, args, {env, input, stdio:'pipe', encoding:'utf8', timeout:20_000}).trim()
  const stops: Array<() => Promise<void>> = []
  t.after(async () => {
    await Promise.all(stops.map(stop => stop()))
    worker.cleanup()
    server.cleanup()
  })
  async function start(env:NodeJS.ProcessEnv, ...args:string[]) {
    const child = spawn(binary,args,{env:{...env,...registry},stdio:['ignore','pipe','pipe']})
    const closed = once(child,'close')
    let log = ''
    child.stderr.on('data', data => log += data)
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await closed
    }
    stops.push(stop)
    const lines = createInterface({input:child.stdout})
    const [line] = await Promise.race([
      once(lines,'line',{signal:AbortSignal.timeout(15_000)}),
      closed.then(() => assert.fail('Unexpected exit: ' + log)),
    ])
    return {line,stop}
  }
  const gateway = await start(server.env,'server','--port','0')
  const {origin,port} = new URL(gateway.line)
  const invite = (...args:string[]) => cli(server.env,['server','invite',...args])
  const {device} = JSON.parse(cli(worker.env,['worker','pair','office',origin],invite('worker','laptop','--share')))
  const {token} = await new DesignClient(origin,'').call<{token:string}>('workspace.pair',{code:invite('browser','desk')})
  const studio = new DesignClient(origin,token)
  const local = (...args:string[]) => cli(worker.env,['worker','office',...args])
  const launch = () => start(worker.env,'worker','office')
  const waitFor = async (id:string, state:'online'|'offline'|'removed') => {
    const until = Date.now() + 30_000
    do {
      const task = (await studio.tasks()).find(task => task.id === id)
      if (state === 'removed' ? !task : task?.worker?.online === (state === 'online')) return
      await sleep(200)
    } while (Date.now() < until)
    assert.fail('Worker task did not become ' + state)
  }
  return {server,worker,client,device,local,cli,start,launch,studio,waitFor,invite,gateway,origin,port}
}

test('Hybrid Studio reviews uncommitted worker code and returns the verified patch to its checkout',
  {timeout:120_000}, async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const {server,worker,client,local,cli,start,launch,waitFor,invite,origin,studio} = await network(t)
  const central = await server.call('task.bind',{checkout:server.checkout,trusted:true,baseline:false})
  worker.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  const {call,checkout} = worker
  const file = join(checkout,'index.html')
  const html = (label:string) => '<button disabled>' + label + '</button><script src="/actions.js"></script>'
  writeFileSync(file,html('Staged'))
  execFileSync('git',['add','index.html'],{cwd:checkout})
  const index = readFileSync(join(checkout,'.git/index'))
  writeFileSync(file,html('Uncommitted label'))
  const script = 'const button = document.querySelector("button"); button.disabled = false; button.onclick = () => button.textContent += " clicked"'
  writeFileSync(join(checkout,'actions.js'),script)
  const host = {host:'t3',sessionId:'local-code',marker:'local-only'}
  const {id:taskId} = await call('task.bind',{checkout,trusted:true,...host})
  const current = await worker.ready(taskId)
  const shared = JSON.parse(local('share',taskId,'--allow-apply'))
  assert.notEqual(shared.id,taskId)
  assert.equal(shared.allowApply,true)
  await launch()
  await waitFor(shared.id,'online')
  cli(client,['client','pair','office',origin],invite('client','reviewer'))
  const remote = (op:string, input:object = {}) =>
    JSON.parse(cli(client,['client','office','call',op,JSON.stringify(input)]))
  const tasks:Task[] = remote('task.list')
  assert.deepEqual(tasks.map(t => t.id).sort(),[central.id,shared.id].sort())
  const workerRoot = realpathSync(worker.checkout)
  const serverRoot = realpathSync(server.checkout)
  assert.deepEqual(remote('task.list',{checkout:workerRoot,summary:true}).map((t:Task)=>t.id),[shared.id])
  assert.deepEqual(remote('task.list',{checkout:serverRoot}).map((t:Task)=>t.id),[central.id])
  const projects = await studio.projects()
  assert.deepEqual(projects.map(t=>t.id).sort(),[central.id,shared.id].sort())
  assert.ok(projects.every(t=>!('revisions' in t) && !('catalog' in t) && !('materials' in t)))
  assert.equal(projects.find(t=>t.id===shared.id)?.worker?.online,true)
  const info:Task = remote('task.get',{taskId:shared.id})
  assert.partialDeepStrictEqual(info.worker,{name:'laptop',taskId,online:true,allowApply:true})
  assert.doesNotMatch(JSON.stringify(info),/local-only|imagePath|#pair=/)
  const input = {revisionId:current.id,observationId:current.observations[0].id}
  const png = readFileSync((await call('evidence.read',{taskId,...input})).imagePath,'base64')
  assert.equal(remote('evidence.read',{taskId:shared.id,...input}).png,png)

  const bridge = await start(client,'client','office','studio')
  const page = await browser.newPage({viewport:{width:1440,height:900}})
  page.setDefaultTimeout(15_000)
  const button = (name:string) => page.getByRole('button',{name,exact:true})
  await page.goto(bridge.line)
  await page.getByRole('button',{name:/laptop/}).click()
  assert.equal(new URL(page.url()).searchParams.get('task'),shared.id)
  async function preview(id:string,label:string) {
    const frame = page.frameLocator('iframe[data-revision-id="' + id + '"]').first()
    await frame.getByRole('button',{name:label,exact:true}).click()
    const location = new URL(await frame.getByText(label + ' clicked').evaluate(() => window.location.href))
    assert.match(location.hostname,/^[a-f0-9]{32}\.localhost$/)
    assert.equal(location.port,new URL(bridge.line).port)
    return location.origin
  }
  const before = await preview(current.id,'Uncommitted label')
  await page.getByLabel('Number of variations').selectOption('1')
  await page.getByLabel('Message to agent').fill('Shorten this label')
  const posted = page.waitForResponse(r => r.url().endsWith('/api/feedback.submit'))
  await button('Send message').click()
  const response = await posted
  assert.ok(response.ok(),await response.text())
  const receipt = await response.json()
  assert.equal(remote('feedback.submit',response.request().postDataJSON()).id,receipt.id)
  const {connectionId,claimId} = await call('host.connect',{...host,taskId})
  const {event} = await call('host.next',{taskId,connectionId})
  assert.equal(event.id,receipt.id)
  await call('host.received',{taskId,connectionId,eventId:event.id})
  const slot = await call('round.reserve',{taskId,eventId:event.id,claimId})
  writeFileSync(join(slot.dir,'index.html'),html('Short'))
  const revision = {taskId,revisionId:slot.id,claimId}
  const {observationId,screenObservationId} = await call('preview.build',revision)
  await call('review.record',{...revision,observationId,screenObservationId,note:'Short label fits'})
  assert.notEqual(await preview(slot.id,'Short'),before)
  await button('Reference 1a').click()
  await button('Lock 1a').click()
  await button('Lock direction').click()
  await button('Check case').waitFor()
  const {event:verify} = await call('host.next',{taskId,connectionId})
  assert.equal(verify.kind,'verify')
  await call('host.received',{taskId,connectionId,eventId:verify.id})
  const state = {...revision,caseId:'app'}
  const capture = await call('state.capture',state)
  await call('state.review',{...state,observationId:capture.observationId,note:'Short label in context'})
  await page.getByText('All 1 reviewed').waitFor()
  const prepared=await adopt(call,revision,[labelCheck('index.html','Short')])
  assert.equal((await call('patch.verify',{...revision,patchId:prepared.patchId})).canApply,false)
  await button('Review').click()
  const checked = page.waitForResponse(r => r.url().endsWith('/api/patch.verify'))
  await button('Verify patch').click()
  const verified = await checked
  assert.ok(verified.ok(),await verified.text())
  assert.partialDeepStrictEqual(verified.request().postDataJSON(),{
    candidateId:prepared.candidateId,checkIds:prepared.checkIds,background:true,
  })
  const {patchId} = await verified.json()
  assert.equal(patchId,prepared.patchId)
  await button('Apply patch…').click()
  await page.getByRole('dialog').getByText(/laptop/).waitFor()
  assert.equal(readFileSync(file,'utf8'),html('Uncommitted label'))
  await button('Apply patch').click()
  await button('Undo…').waitFor()
  assert.equal(readFileSync(file,'utf8'),html('Short'))
  assert.deepEqual(readFileSync(join(checkout,'.git/index')),index)
  assert.equal(readFileSync(join(checkout,'actions.js'),'utf8'),script)
  assert.equal(existsSync(join(server.checkout,'index.html')),false)
  assert.equal(existsSync(join(client.DESIGN_HOME,'service.json')),false)
  assert.deepEqual((await server.call('task.get',{taskId:central.id})).events,[])
  const saved:Task = await call('task.get',{taskId})
  assert.deepEqual(saved.events.map(e => [e.kind,e.status]),[['brief','acted'],['verify','acted'],['implement','acted']])
  assert.deepEqual(saved.events.slice(0,2).map(e => e.id),[receipt.id,verify.id])
  await button('Export').click()
  await page.getByRole('dialog').getByRole('button',{name:'Export'}).click()
  const pending = page.waitForEvent('download')
  await page.getByRole('link',{name:'Download design.png'}).click()
  const download = await pending
  assert.equal(new URL(download.url()).origin,new URL(bridge.line).origin)
  assert.equal(readFileSync(await download.path()).subarray(1,4).toString(),'PNG')
  await page.close()

  // Sharing the same task again with default permissions leaves the existing
  // patch reviewable, but both write decisions must now happen on the laptop.
  local('unshare',taskId)
  const {id} = JSON.parse(local('share',taskId))
  await waitFor(id,'online')
  const choice = {taskId:id,revisionId:slot.id,patchId,confirm:true}
  await assert.rejects(studio.call('patch.undo',choice),/unavailable/)
  assert.equal(readFileSync(file,'utf8'),html('Short'))
  cli(worker.env,['undo',taskId,patchId],'yes\n')
  assert.equal(readFileSync(file,'utf8'),html('Uncommitted label'))
  assert.equal((await studio.verifyPatch(id,slot.id,patchId,{candidateId:prepared.candidateId,checkIds:prepared.checkIds})).canApply,true)
  await assert.rejects(studio.call('patch.apply',choice),/unavailable/)
  cli(worker.env,['apply',taskId,patchId],'no\n')
  assert.equal(readFileSync(file,'utf8'),html('Uncommitted label'))
  cli(worker.env,['apply',taskId,patchId],'yes\n')
  assert.equal((await studio.inspectPatch(id,slot.id,patchId)).status,'applied')
  assert.equal(readFileSync(file,'utf8'),html('Short'))
  assert.deepEqual(readFileSync(join(checkout,'.git/index')),index)
})

// Route wildcard .localhost names to the gateway even without a DNS resolver.
async function previewStatus(link:string) {
  const url = new URL(link)
  const req = get({hostname:'127.0.0.1',port:url.port,path:url.pathname + url.search,headers:{host:url.host}})
  const [response] = await once(req,'response')
  response.resume()
  return response.statusCode
}

test('Worker sharing survives disconnection and restart and ends on unshare or device revocation',
  {timeout:100_000}, async t => {
  const {worker,server,client,local,cli,launch,waitFor,studio,invite,gateway,start,origin,port,device} = await network(t)
  const bind = (baseline:boolean) => worker.call('task.bind',{checkout:worker.checkout,trusted:true,baseline})
  const {id:taskId} = await bind(true)
  await worker.ready(taskId)
  await bind(false) // A second local task must never appear in the server's list.
  cli(worker.env,['worker','pair','updates',origin],invite('worker','updates'))
  assert.throws(() => cli(worker.env,['worker','updates','share',taskId]),/--share/)
  const {id} = JSON.parse(local('share',taskId))
  const listener = await launch()
  await waitFor(id,'online')
  assert.deepEqual((await studio.tasks()).map(t => t.id),[id])
  const feedback = {requestId:'retry',text:'Keep the title'}
  const receipt = await studio.submit(id,feedback)
  assert.equal((await studio.get(id)).worker?.allowApply,false)
  await listener.stop()
  await waitFor(id,'offline')
  await gateway.stop()
  worker.stop()
  server.stop()
  await start(server.env,'server','--port',port)
  const saved = await studio.get(id)
  assert.equal(saved.worker?.online,false)
  assert.equal(saved.revisions[0].url,undefined)
  assert.equal(saved.events[0].id,receipt.id)
  cli(client,['client','pair','office',origin],invite('client','reviewer'))
  const cached = (extra:object) => JSON.parse(cli(client,['client','office','call','task.get',JSON.stringify({taskId:id,...extra})]))
  assert.equal(cached({}).events[0].id,receipt.id)
  assert.throws(()=>cached({unused:true}),/unrecognized_keys/)
  await assert.rejects(studio.submit(id,{requestId:'offline',text:'Do not acknowledge'}))
  await launch()
  await waitFor(id,'online')
  assert.equal((await studio.submit(id,feedback)).id,receipt.id)
  assert.equal((await worker.call('task.get',{taskId})).events.length,1)
  const original = (await studio.get(id)).revisions[0].url!
  assert.equal(await previewStatus(original),200)
  local('unshare',taskId)
  await waitFor(id,'removed')
  await assert.rejects(studio.get(id))
  assert.equal(await previewStatus(original),404)
  assert.deepEqual(JSON.parse(local('shares')),[])
  const second = JSON.parse(local('share',taskId))
  assert.notEqual(second.id,id)
  await waitFor(second.id,'online')
  const current = (await studio.get(second.id)).revisions[0].url!
  assert.notEqual(current,original)
  assert.equal(await previewStatus(current),200)
  assert.equal(await previewStatus(original),404)
  cli(server.env,['server','revoke',device.id])
  await waitFor(second.id,'removed')
  await assert.rejects(studio.get(second.id))
  assert.equal(await previewStatus(current),404)
  assert.equal((await worker.call('task.get',{taskId})).events[0].id,receipt.id)
})
