import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { saveProfile } from '../scripts/network-auth.ts'
import { pilot } from './fixture.ts'
import { offlineRegistry, updatePilot } from './network-update-fixture.ts'
import { rpc } from '../scripts/network-transport.ts'

test('A paired sharing worker publishes task links on its server unless a local link is requested', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const home = p.env.DESIGN_HOME
  const registry = offlineRegistry(p.state)
  const run = (args:string[], env:NodeJS.ProcessEnv = {}) => {
    const out = spawnSync(p.env.DESIGN_BIN, args, {env:{...p.env, ...registry, ...env},cwd:p.checkout,encoding:'utf8', timeout:15_000})
    assert.equal(out.status, 0, out.stderr)
    return {stdout:out.stdout.trim(), stderr:out.stderr.trim()}
  }
  const {id:taskId} = await p.call('task.bind', {checkout:p.checkout, trusted:true})
  const revision = await p.ready(taskId)
  const local = /^http:\/\/127\.0\.0\.1:\d+\/\?/
  assert.match(run(['url', taskId]).stdout, local)

  const pair = (name:string, share = true) => {
    const id = randomBytes(16).toString('hex')
    const now = Date.now()
    saveProfile(home, name, {origin:'https://design.example.test', token:id + '.' + randomBytes(32).toString('hex'),
      device:{id, name, role:'worker', ...(share ? {share:true as const} : {}), createdAt:now, expiresAt:now + 60_000}})
    return id
  }
  pair('updates', false)
  assert.match(run(['url', taskId]).stdout, local)
  const device = pair('box')
  const central = new RegExp('^https://design\\.example\\.test/\\?studio=1&task=w-' + device + '-[a-f0-9]{32}$')
  const link = run(['url', taskId]).stdout
  assert.match(link, central)
  assert.equal(run(['url', taskId]).stdout, link)
  const [grant] = JSON.parse(run(['worker', 'box', 'shares']).stdout)
  assert.deepEqual(grant, {id:new URL(link).searchParams.get('task'), taskId, allowApply:false})

  assert.equal(JSON.parse(run(['call', 'workspace.url', JSON.stringify({taskId})]).stdout).url, link)
  assert.match(run(['url', taskId, '--local']).stdout, local)
  assert.match(JSON.parse(run(['call', 'workspace.url', JSON.stringify({taskId})], {DESIGN_LOCAL_LINKS:'1'}).stdout).url, local)
  const [row] = JSON.parse(run(['call', 'task.list', '{}']).stdout)
  assert.ok(!row.url || local.test(row.url))

  pair('spare')
  const ambiguous = run(['url', taskId])
  assert.match(ambiguous.stdout, local)
  assert.match(ambiguous.stderr, /Kept the local link\. Several sharing workers.*DESIGN_WORKER=NAME/)
  assert.equal(run(['url', taskId], {DESIGN_WORKER:'box'}).stdout, link)
  assert.equal(run(['url',taskId,'--worker','box'],{DESIGN_WORKER:'spare'}).stdout,link)
  const review = new URL(run(['url',taskId,'--review',revision.id,'--worker','box']).stdout)
  assert.equal(review.searchParams.get('focus'),revision.id)
  assert.equal(review.searchParams.get('confirmLock'),revision.id)
  assert.equal(review.hash,'')
  const comparison = JSON.parse(run(['compare',taskId,'1','--worker','box']).stdout)
  assert.equal(comparison.workspaceUrl,link+'&round=1')
  assert.equal(comparison.link.status,'offline')
  const kept = JSON.parse(run(['compare',taskId,'--local']).stdout)
  assert.match(kept.workspaceUrl,local)
  assert.equal(kept.link.status,'local')
  assert.equal(new URL(kept.workspaceUrl).searchParams.get('round'),'1')
  assert.match(new URL(kept.workspaceUrl).hash,/^#pair=/)
})

test('links distinguish acknowledged worker publication, offline grants and private loopback',async t=>{
  const {p,server,node,start,cli,wait,fleet} = updatePilot(t)
  const {origin} = new URL(await start(server,'server','--port','0'))
  const laptop = node('laptop')
  const invite = cli(server,['server','invite','worker','laptop','--share','--origin',origin])
  cli(laptop,['worker','pair','office',origin],invite)
  const local = (op:string,input:object) => JSON.parse(cli(laptop,['call',op,JSON.stringify(input)]))
  const {id:taskId,url,link} = local('task.bind',{checkout:p.checkout,trusted:true})
  assert.equal(link.status,'offline')
  assert.equal(link.origin,origin)
  assert.equal(link.worker,'office')
  assert.equal(new URL(url).hash,'')
  const kept = local('workspace.url',{taskId,local:true})
  assert.equal(kept.link.status,'local')
  assert.match(new URL(kept.url).hash,/^#pair=/)
  await start(laptop,'worker','office')
  const published = () => local('workspace.url',{taskId,worker:'office'})
  await wait(()=>published().link.status === 'ready')
  assert.equal(published().url,url)
  const {token} = fleet.devices.pair(fleet.devices.invite('browser','reviewer'),'browser')
  const sharedId = new URL(url).searchParams.get('task')
  const read = (ifCursor:string)=>rpc({origin,token},'/api/task.get',{taskId:sharedId,ifCursor,watch:false})
  const first = await read('')
  assert.equal(first.id,sharedId)
  assert.equal(first.worker.allowApply,false)
  assert.match(first.cursor,/^[a-f0-9]{32}\.[a-f0-9]{64}$/)
  await wait(()=>local('task.get',{taskId}).revisions[0].status === 'ready')
  const stable = await read('')
  const unchanged = await read(stable.cursor)
  assert.deepEqual(unchanged,{unchanged:true,cursor:stable.cursor,worker:{online:true}})
  assert.equal((await read('old-gateway.'+stable.cursor)).id,sharedId)
  const message = local('feedback.submit',{taskId,text:'Check the long label',requestId:'long'})
  const updated = await read(stable.cursor)
  assert.equal(updated.events.at(-1).id,message.id)
  assert.notEqual(updated.cursor,stable.cursor)
  const direct = await p.call('task.bind',{checkout:p.checkout,trusted:true})
  assert.equal(direct.link.status,'ready')
  assert.equal(direct.url,origin+'/?studio=1&task='+direct.id)
})

test('invites fail closed in a worker profile and select a matching installed server by explicit origin', async t=>{
  const {p,server,node,start,cli,fleet} = updatePilot(t)
  const config = join(p.state,'config')
  const wrong = {...node('worker'),XDG_CONFIG_HOME:config}
  const configured = {...server,XDG_CONFIG_HOME:config}
  const {origin} = new URL(await start(server,'server','--port','0'))
  const invite = ['server','invite','browser','laptop']
  assert.throws(()=>cli(wrong,invite),/server’s DESIGN_HOME/)
  assert.throws(()=>cli(configured,[...invite,'--origin','https://wrong.test']),/No matching server/)
  // A stale marker cannot select another process that reused its port.
  const marker = JSON.parse(readFileSync(join(server.DESIGN_HOME,'network/gateway.json'),'utf8'))
  mkdirSync(join(wrong.DESIGN_HOME,'network'),{recursive:true,mode:0o700})
  writeFileSync(join(wrong.DESIGN_HOME,'network/gateway.json'),JSON.stringify({...marker,instance:'0'.repeat(32)}),{mode:0o600})
  assert.throws(()=>cli(wrong,[...invite,'--origin',origin]),/No matching server/)
  assert.equal(existsSync(join(wrong.DESIGN_HOME,'network/invites')),false)
  if (process.platform === 'linux') {
    // Install only a fixture copy of the CLI's printed preview. No systemctl.
    const preview = cli(configured,['server','install'])
    const unit = preview.split('\n').filter(line=>line.startsWith('+') && !line.startsWith('+++')).map(line=>line.slice(1)).join('\n')+'\n'
    mkdirSync(join(config,'systemd/user'),{recursive:true})
    writeFileSync(join(config,'systemd/user/agentic-design-server.service'),unit,{mode:0o600})
    const code = cli(wrong,[...invite,'--origin',origin])
    assert.equal(fleet.devices.pair(code,'browser').device.name,'laptop')
    assert.equal(existsSync(join(wrong.DESIGN_HOME,'network/invites')),false)
  }
  assert.ok(cli(wrong,[...invite,'--offline']))
})
