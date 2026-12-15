import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { loadProfile } from '../scripts/network-auth.ts'
import { rpc } from '../scripts/network-transport.ts'
import { version } from '../scripts/network-update.ts'
import { updatePilot } from './network-update-fixture.ts'

test('gateway traces correlate agent operations, report outages and omit private data and routine polls', async t => {
  const {p,server,node,start,wait,fleet,cli} = updatePilot(t)
  const {origin} = new URL(await start(server,'server','--port','0'))
  const {id:taskId} = await p.call('task.bind',{checkout:p.checkout,trusted:true,baseline:false})
  const name = 'private-device-name'
  const code = cli(server,['server','invite','client',name])
  const remote = node('client')
  cli(remote,['client','pair','desk',origin],code)
  const {token,device} = loadProfile(remote.DESIGN_HOME,'desk')
  const requestId = randomBytes(16).toString('hex')
  const input = {taskId,text:'private conversation text',ask:true,requestId:'private-idempotency-key'}
  const client = {...remote,DESIGN_REQUEST_ID:requestId}
  const {id:eventId} = JSON.parse(cli(client,['client','desk','call','feedback.submit','-'],JSON.stringify(input)))
  const local = JSON.parse(cli(remote,['logs','--event','network.command'])).events[0]
  assert.partialDeepStrictEqual(local,{requestId,source:'client',op:'feedback.submit',action:'call',outcome:'ok'})
  assert.ok(local.durationMs > 0)
  await rpc({origin,token},'/network/call',{op:'task.get',input:{taskId}})
  await assert.rejects(rpc({origin,token},'/network/call',{op:'private.operation',input}))
  await assert.rejects(rpc({origin,token:'private-invalid-token'},'/network/call',{}),{status:401})

  const worker = {origin,...fleet.devices.pair(fleet.devices.invite('worker',name,false,true),'worker')}
  const sharedId = 'w-' + worker.device.id + '-' + randomBytes(16).toString('hex')
  await rpc({origin,token},'/network/studio',{op:'studio.activity',
    input:{taskId:sharedId,entries:[{action:'open',text:input.text}]}})
  const session = randomBytes(16).toString('hex')
  for (let i=0;i<2;i++) {
    await rpc(worker,'/network/heartbeat',{version,phase:'current',automatic:false})
    // Include an idle long poll, which normally exceeds the API slow threshold.
    await rpc(worker,'/network/worker/poll',{session,shares:[],running:i ? [] : [requestId]})
  }
  await rpc(worker,'/network/worker/leave',{session})
  cli(server,['server','revoke',device.id])
  const logs = (...args:string[]) => JSON.parse(cli(server,['logs',...args])).events as Record<string,any>[]
  await wait(()=>logs().some(row=>row.event === 'worker.disconnected'),5000)
  const trace = logs('--request',requestId)
  const gateway = trace.find(row=>row.event === 'network.request')!
  assert.partialDeepStrictEqual(gateway,{source:'server',op:'feedback.submit',deviceId:device.id,role:'client',
    taskId,eventId,status:200,outcome:'ok'})
  assert.ok(gateway.durationMs > 0 && Number.isSafeInteger(gateway.timeUs))
  assert.ok(trace.some(row=>row.event !== 'network.request' && row.op === 'feedback.submit' && row.taskId === taskId))
  const rows = logs()
  assert.ok(rows.some(row=>row.event === 'network.started' && row.source === 'server' && row.durationMs > 0))
  assert.ok(rows.some(row=>row.event === 'network.request' && row.status === 401 && row.outcome === 'denied'))
  assert.ok(rows.some(row=>row.event === 'studio.action' && row.taskId === sharedId))
  assert.ok(rows.some(row=>row.event === 'device.revoked' && row.deviceId === device.id))
  for (const event of ['worker.connected','worker.disconnected','update.phase'])
    assert.equal(rows.filter(row=>row.deviceId === worker.device.id && row.event === event).length,1)
  assert.ok(!rows.some(row=>row.event === 'network.request' && ['task.get','network.worker.poll','network.heartbeat'].includes(row.op)))
  for (const secret of [token,code,worker.token,session,p.checkout,'private.','private-',input.text])
    assert.ok(!JSON.stringify(rows).includes(secret))
})
