import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { agentCall, agentTools } from '../scripts/network-agent.ts'
import { pilot } from './fixture.ts'

test('paired CLI and stdio MCP share central evidence and one feedback receipt without a client service',
  {timeout:60_000}, async t => {
  const p = pilot()
  const binary = p.env.DESIGN_BIN
  const env = {...p.env, DESIGN_HOME:join(p.state,'client')}
  const gateway = spawn(binary,['server','--port','0'],{env:p.env,stdio:['ignore','pipe','pipe']})
  const closed = once(gateway,'close')
  const client = new Client({name:'remote-integration',version:'1'})
  t.after(async () => {
    try { await client.close() }
    finally {
      gateway.kill()
      await closed
      p.cleanup()
    }
  })
  let log = ''
  gateway.stderr.on('data', chunk => log += chunk)
  const lines = createInterface({input:gateway.stdout})
  const [url] = await Promise.race([
    once(lines,'line',{signal:AbortSignal.timeout(15_000)}),
    closed.then(() => { throw new Error('Gateway exited before startup. ' + log) }),
  ])
  const origin = new URL(url).origin
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/)
  const {id:taskId} = await p.call('task.bind',{checkout:p.checkout,trusted:true})
  const revision = await p.ready(taskId)
  const input = {taskId,revisionId:revision.id,observationId:revision.observations[0].id}
  const expected = readFileSync((await p.call('evidence.read',input)).imagePath,'base64')
  const code = execFileSync(binary,['server','invite','client','desk'],{env:p.env})
  execFileSync(binary,['client','pair','desk',origin],{env,input:code})
  const remote = (op:string, data:object) => JSON.parse(execFileSync(binary,
    ['client','desk','call',op,JSON.stringify(data)],{env,stdio:'pipe',encoding:'utf8'}))
  assert.deepEqual(remote('task.list',{}).map((task:{id:string}) => task.id),[taskId])
  assert.ok(!('marker' in remote('task.get',{taskId})))
  assert.equal(remote('evidence.read',input).png,expected)
  assert.throws(() => remote('decision.set',{taskId,decision:'agent'}),/unavailable/)
  assert.throws(() => remote('patch.apply',{taskId,confirm:true}),/unavailable/)
  assert.throws(() => remote('logs.query',{}),/unavailable/)
  const feedback = {...input,requestId:'paired',text:'Keep the current label'}
  const receipt = remote('feedback.submit',feedback)
  await client.connect(new StdioClientTransport({
    command:binary,args:['client','desk','mcp'],cwd:p.state,env:{DESIGN_HOME:env.DESIGN_HOME},
  }))
  const call = async (name:string, args:Record<string,unknown>) =>
    CallToolResultSchema.parse(await client.callTool({name, arguments:args}))
  const {tools} = await client.listTools()
  assert.ok(tools.some(tool => tool.name === 'design_evidence_read'))
  assert.ok(!tools.some(tool => tool.name === 'design_round_reserve'))
  assert.ok(!tools.some(tool => tool.name === 'design_logs_query'))
  assert.equal((await call('design_logs_query',{})).isError,true)
  assert.equal((await call('design_call',{operation:'logs.query'})).isError,true)
  for (const result of [await call('design_evidence_read',input), await call('design_comparison_read',{taskId})]) {
    assert.equal(result.content.find(item => item.type === 'image')?.data,expected)
    assert.doesNotMatch(JSON.stringify(result.structuredContent),/imagePath|#pair=|"png"/)
  }
  assert.equal((await call('design_feedback_submit',feedback)).structuredContent?.id,receipt.id)
  const central = await p.call('task.get',{taskId})
  assert.deepEqual(central.events.map((event:{id:string}) => event.id),[receipt.id])
  assert.equal(central.decision,'reviewer')
  assert.equal(existsSync(join(env.DESIGN_HOME,'service.json')),false)
})

test('remote agents inspect real task evidence and submit feedback under the original decision policy', async t => {
  const p = pilot()
  const previous = process.env.DESIGN_HOME
  t.after(() => {
    if (previous === undefined) delete process.env.DESIGN_HOME
    else process.env.DESIGN_HOME = previous
    p.cleanup()
  })
  const config = join(p.checkout,'.agentic-design')
  mkdirSync(config)
  writeFileSync(join(config,'project.json'),JSON.stringify({mandatory:true}))
  const {id:taskId} = await p.call('task.bind',{checkout:p.checkout,trusted:true})
  process.env.DESIGN_HOME = realpathSync(p.env.DESIGN_HOME)
  const current = await p.ready(taskId)
  const input = {taskId,revisionId:current.id}
  const observation = {...input,observationId:current.observations[0].id}
  const call = (op:string, values:object) => agentCall(op,values,async (action,args,privateCall) => {
    assert.equal(privateCall,true)
    return p.call(action,args)
  })
  const listed = await call('task.list',{})
  assert.equal(listed[0].id,taskId)
  assert.ok(!('marker' in listed[0]))
  const expected = readFileSync((await p.call('evidence.read',observation)).imagePath,'base64')
  const evidence = await call('evidence.read',observation)
  assert.equal(evidence.png,expected)
  const board = await call('comparison.read',{taskId})
  assert.equal(board.tiles[0].png,expected)
  const capture = await call('preview.capture',{...input,width:390})
  assert.match(capture.png,/^iVBOR/)
  assert.equal((await call('evidence.read',{...input,observationId:capture.observationId})).png,capture.png)
  assert.doesNotMatch(JSON.stringify({board,capture,evidence}),/imagePath|#pair=/)
  const report = await call('policy.inspect',{...observation,choice:'Keep Current',reason:'The model name fits',
    uncertainty:'Dark mode still needs a check',passed:true})
  assert.equal(report.check,'passed')
  const request = {taskId,requestId:'review',text:'Is this clear?',ask:true}
  const saved = await call('feedback.submit',request)
  assert.equal((await call('feedback.submit',request)).id,saved.id)
  await call('feedback.reply',{taskId,eventId:saved.id,text:'The label is visible.'})
  const task = await call('task.get',{taskId})
  assert.equal(task.events.length,1)
  assert.equal(task.events[0].reply.text,'The label is visible.')
  assert.ok(!('marker' in task))
  await assert.rejects(call('direction.lock',input),/reviewer/)
  assert.equal((await p.call('task.get',{taskId})).lockedId,null)
})

test('the agent endpoint checks strict inputs before reaching the core and only loads task evidence', async () => {
  let calls = 0
  const mock = async () => { calls++; return {} }
  for (const op of ['task.bind','task.resume','task.refresh','host.next','host.launchPi','decision.set',
    'workspace.url','service.backup','reference.add','reference.import','integration.apply','patch.apply',
    'patch.verify','round.reserve','preview.build','artifact.export','project.adapt','reviewer.confirm',
    'implementation.request','implementation.reserve','implementation.repair','implementation.resume','implementation.cancel',
    'implementation.review','verification.plan']) {
    await assert.rejects(agentCall(op,{taskId:'task'},mock),/unavailable/)
  }
  for (const extra of [{trusted:true},{marker:'x'},{command:'x'},{imagePath:'file'},{confirm:true},
    {references:[{revisionId:'r',imagePath:'file'}]}]) {
    await assert.rejects(agentCall('feedback.submit',{taskId:'task',requestId:'1',text:'Review',...extra},mock))
  }
  assert.equal(calls,0)
  const taskId = 'a'.repeat(32)
  const path = resolve('package.json')
  await assert.rejects(agentCall('evidence.read',{taskId,revisionId:'r',observationId:'o'},
    async () => ({imagePath:path})),/evidence path/)
  const response = await agentCall('task.get',{taskId},async () => ({id:taskId,piActivity:{transcript:'private'},
    implementation:{candidateId:'c',designDir:path,checks:[{argv:['private'],command:['private'],log:path}]},
    events:[{references:[{marker:'private',imagePath:path,screenImagePath:path}]}]}))
  assert.equal(response.piActivity,undefined)
  assert.deepEqual(response.events[0].references,[{}])
  assert.deepEqual(response.implementation,{candidateId:'c',checks:[{}]})
})

test('stdio remote MCP forwards only profile calls and emits inline images without reading peer paths', async t => {
  const root = mkdtempSync(join(tmpdir(),'design agent '))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const binary = join(root,'design.mjs')
  const local = join(root,'local.txt')
  writeFileSync(local,'device-only content')
  const remote = Buffer.from('inline evidence').toString('base64')
  writeFileSync(binary,`#!/usr/bin/env node
    import {readFileSync} from 'node:fs'
    import assert from 'node:assert/strict'
    const op = process.argv[5]
    assert.deepEqual(process.argv.slice(2),['client','office','call',op,'-'])
    assert.equal(JSON.parse(readFileSync(0,'utf8')).taskId,'task')
    const row = {marker:'private',imagePath:${JSON.stringify(local)},screenImagePath:${JSON.stringify(local)}}
    const data = ${JSON.stringify(remote)}
    if (op === 'reference.read') row.image = data
    else row.png = data
    console.log(JSON.stringify(op === 'comparison.read' ? {tiles:[{label:'Current',...row}]} : row))
  `,{mode:0o700})
  const client = new Client({name:'remote-test',version:'1'})
  await client.connect(new StdioClientTransport({
    command:process.execPath,args:[resolve('scripts/mcp.ts')],cwd:root,
    env:{DESIGN_CLIENT_PROFILE:'office',DESIGN_BIN:binary},
  }))
  t.after(() => client.close())
  const {tools} = await client.listTools()
  assert.deepEqual(tools.map(t => t.name).sort(),
    ['design_call', ...Array.from(agentTools.keys(), op => 'design_' + op.replaceAll('.','_'))].sort())
  const call = async (name:string, args:Record<string,unknown>) =>
    CallToolResultSchema.parse(await client.callTool({name, arguments:args}))
  const taskId = 'task'
  for (const result of [
    await call('design_evidence_read',{taskId,revisionId:'rev',observationId:'obs'}),
    await call('design_reference_read',{taskId,id:'ref'}),
    await call('design_call',{operation:'comparison.read',input:{taskId}}),
  ]) {
    assert.ok(!result.isError)
    assert.deepEqual(result.content.filter(b => b.type === 'image'),[{type:'image',mimeType:'image/png',data:remote}])
    const text = JSON.stringify([result.content.filter(b => b.type !== 'image'),result.structuredContent])
    assert.doesNotMatch(text,/magePath|private|local.txt/)
    assert.ok(!text.includes(remote))
  }
  assert.equal((await call('design_call',{operation:'patch.verify',input:{taskId}})).isError,true)
})
