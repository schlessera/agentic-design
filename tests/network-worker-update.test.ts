import assert from 'node:assert/strict'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright'
import { rpc } from '../scripts/network-transport.ts'
import { future, staged, updatePilot } from './network-update-fixture.ts'

test('hybrid updates wait for worker agent work and restore the same shared task, preview and receipt',
  {timeout:85_000},async t=>{
  const {p,server,node,cli,start,wait,fleet,restarts,pause} = updatePilot(t)
  const url = await start(server,'server','--port','0','--auto-update')
  const {origin} = new URL(url)
  const laptop = node('laptop')
  const share = cli(server,['server','invite','worker','laptop','--share'])
  cli(laptop,['worker','pair','office',origin],share)
  const {token} = fleet.devices.pair(fleet.devices.invite('browser','reviewer'),'browser')
  const local = (op:string,input:object) => JSON.parse(cli(laptop,['call',op,JSON.stringify(input)]))
  const host = {host:'t3',sessionId:'test',marker:'local'}
  const {id:taskId} = local('task.bind',{...host,checkout:p.checkout,trusted:true})
  const {id} = JSON.parse(cli(laptop,['worker','office','share',taskId]))
  const studio = (op:string,input:object={})=>rpc({origin,token},'/api/'+op,{...input,taskId:id})
  const online = async () => {
    for (let i=0;i<100;i++) {
      const current = await studio('task.get').catch(()=>undefined)
      if (current?.worker.online && current.revisions[0]?.url) return current
      await sleep(200)
    }
    assert.fail('Shared task did not reconnect')
  }
  staged(server.DESIGN_HOME)
  staged(laptop.DESIGN_HOME)
  await start(laptop,'worker','office','--auto-update')
  const original = await online()
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const page = await browser.newPage()
  await page.goto(url + '&task=' + id + '#pair=' + fleet.devices.invite('browser','desktop'))
  const frame = page.frameLocator('iframe[data-revision-id="' + original.revisions[0].id + '"]')
  await frame.getByRole('button',{name:'current'}).evaluate(el=>{
    const field = document.createElement('input')
    field.value = 'in progress'
    el.after(field)
  })
  const draft = page.getByLabel('Message to agent')
  await draft.fill('Still composing')
  const {connectionId,claimId} = local('host.connect',{...host,taskId})
  const message = {requestId:'same',text:'Can we keep this option?',ask:true}
  const saved = await studio('feedback.submit',message)
  const {event} = local('host.next',{taskId,connectionId})
  assert.equal(event.id,saved.id)
  local('host.received',{taskId,connectionId,eventId:saved.id})
  await wait(()=>!!fleet.versions().workers[0].online)
  cli(server,['server','upgrade','--yes'])
  await wait(()=>fleet.versions().workers[0].reason === 'Agent work in progress')
  assert.equal(existsSync(restarts),false)
  writeFileSync(pause,'')
  local('feedback.reply',{taskId,claimId,eventId:event.id,text:'Yes, it fits.'})
  const launches = () => readFileSync(restarts,'utf8').trim().split('\n')
  await wait(()=>existsSync(restarts) && launches().includes(server.DESIGN_HOME),45_000)
  await page.getByText(/Updates paused/).waitFor({timeout:10_000})
  unlinkSync(pause)
  await wait(()=>fleet.versions().server.version === future,45_000)
  const current = await online()
  assert.deepEqual(launches(),[laptop.DESIGN_HOME,server.DESIGN_HOME])
  assert.equal(current.worker.taskId,taskId)
  assert.equal(current.revisions[0].url,original.revisions[0].url)
  assert.equal(current.events.length,1)
  assert.equal(current.events[0].reply.text,'Yes, it fits.')
  assert.equal((await studio('feedback.submit',message)).id,saved.id)
  await page.waitForResponse(async r=>r.url().endsWith('/api/task.get') && r.ok() && (await r.json()).worker.online)
  assert.equal(await draft.inputValue(),'Still composing')
  assert.equal(await frame.getByRole('textbox').inputValue({timeout:5000}),'in progress')
  await page.close()
})
