import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { pilot } from './fixture.ts'

test('MCP request logs correlate CLI calls and capture schema failures without private arguments', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const client = new Client({name:'mcpCanary-client', version:'1'})
  await client.connect(new StdioClientTransport({
    command:p.env.DESIGN_BIN, args:['mcp'], env:{DESIGN_HOME:p.env.DESIGN_HOME},
  }))
  const call = (name:string, args:object) => client.callTool({name, arguments:{...args}})
  try {
    await Promise.all([
      call('design_task_list', {}),
      call('design_feedback_submit', {taskId:'a'.repeat(32), requestId:'mcpCanary-id', text:'mcpCanary text'}),
      call('design_call', {operation:'task.get', input:{taskId:123, mcpCanaryField:'mcpCanary'}}),
      call('mcpCanary_tool_name', {mcpCanaryKey:'mcpCanary value'}),
    ])
    const summary = CallToolResultSchema.parse(await call('design_logs_query', {
      source:'cli',op:'feedback.submit',errors:true,summary:true,
    }))
    assert.ok(!summary.isError)
    assert.equal(summary.structuredContent?.matched,1)
  } finally { await client.close() }
  const {events} = JSON.parse(execFileSync(p.env.DESIGN_BIN, ['logs'], {env:p.env, encoding:'utf8'}))
  assert.doesNotMatch(JSON.stringify(events), /mcpCanary/)
  const requests = events.filter((row:any) => row.event === 'mcp.request')
  const find = (op:string) => requests.find((row:any) => row.op === op)
  assert.partialDeepStrictEqual(find('task.list'), {outcome:'ok', args:[]})
  assert.partialDeepStrictEqual(find('feedback.submit'), {outcome:'error', reason:'operation', args:['taskId','requestId','text']})
  assert.partialDeepStrictEqual(find('task.get'), {outcome:'error', reason:'validation', generic:true, args:['taskId']})
  assert.partialDeepStrictEqual(find('unknown'), {outcome:'error'})
  assert.equal(new Set(requests.map((row:any) => row.requestId)).size, requests.length)
  const failed = find('feedback.submit')
  assert.match(failed.requestId, /^[a-f0-9]{32}$/)
  assert.ok(events.some((row:any) => row.source === 'core' && row.requestId === failed.requestId))
})

test('stdio MCP and CLI share tasks, receipts and rendered evidence without granting authority', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const {id:taskId} = await p.call('task.bind', {checkout:p.checkout, trusted:true})
  const client = new Client({name:'design-test', version:'1'})
  await client.connect(new StdioClientTransport({
    command:process.execPath, args:[resolve('scripts/mcp.ts')], cwd:p.state,
    env:{DESIGN_HOME:p.env.DESIGN_HOME, DESIGN_BIN:p.env.DESIGN_BIN},
  }))
  t.after(() => client.close())
  const call = async (name:string, args:Record<string,unknown>) =>
    CallToolResultSchema.parse(await client.callTool({name, arguments:args}))
  const {tools} = await client.listTools()
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  assert.deepEqual(byName.get('design_direction_lock')?.inputSchema.required, ['taskId','revisionId'])
  for (const name of ['round_reserve','state_inventory','comparison_set','patch_prepare','patch_verify','artifact_export',
    'implementation_request','implementation_inspect','implementation_reserve','implementation_repair','implementation_cancel','implementation_resume'])
    assert.ok(byName.has('design_' + name))
  assert.ok(byName.get('design_patch_verify')?.inputSchema.properties?.checkIds)
  assert.ok(byName.get('design_patch_verify')?.inputSchema.properties?.claimId)
  assert.ok(byName.get('design_patch_cancel')?.inputSchema.properties?.runId)
  assert.ok(byName.get('design_patch_prepare')?.inputSchema.properties?.candidateId)
  assert.equal((await call('design_patch_verify', {taskId, revisionId:'r', patchId:'p', commands:[['npm','test']]})).isError,true)
  assert.ok(byName.get('design_feedback_submit')?.inputSchema.properties?.references)
  assert.ok(byName.get('design_feedback_submit')?.inputSchema.properties?.count)
  const tasks = await call('design_task_list', {})
  assert.partialDeepStrictEqual(tasks.structuredContent, {tasks:[{id:taskId}]})
  const get = await call('design_call', {operation:'task.get', input:{taskId}})
  assert.equal(get.structuredContent?.id, taskId)
  assert.ok(!Object.hasOwn(get.structuredContent!, 'marker'))

  const revision = await p.ready(taskId)
  const ref = {revisionId:revision.id, observationId:revision.observations[0].id}
  const image = await call('design_evidence_read', {taskId,...ref})
  const png = image.content.find(block => block.type === 'image')
  assert.equal(png?.mimeType, 'image/png')
  assert.equal(png?.data, readFileSync(image.structuredContent!.imagePath as string, 'base64'))
  const input = {
    taskId, requestId:'one', text:'Keep the footer of Current.', count:2,
    references:[{...ref, region:'footer', role:'constraint'}],
  }
  const receipt = await call('design_feedback_submit', input)
  assert.ok(receipt.structuredContent?.id)
  const retry = await call('design_call', {operation:'feedback.submit', input})
  assert.deepEqual(receipt.structuredContent, retry.structuredContent)
  const conflict = await call('design_feedback_submit', {...input, text:'Different'})
  assert.equal(conflict.isError, true)
  assert.match(JSON.stringify(conflict.content), /different|already used/i)
  assert.equal((await p.call('task.get', {taskId})).events.length, 1)
  const reservation = {taskId, eventId:receipt.structuredContent.id}
  const round = await call('design_round_reserve', reservation)
  assert.equal((await call('design_feedback_reply',{...reservation,text:'Skip it.'})).isError,true)
  const question = await call('design_feedback_submit',{taskId,requestId:'compare',text:'What do you recommend?'})
  const advice = {taskId,eventId:question.structuredContent!.id,text:'I recommend waiting for both previews.'}
  const answer = await call('design_feedback_reply',advice)
  assert.deepEqual(answer.structuredContent?.reply,{host:'cli',text:advice.text})
  assert.equal((await call('design_round_reserve',{taskId,eventId:advice.eventId})).isError,true)
  assert.partialDeepStrictEqual(round.structuredContent, {slots:[{label:'1a'},{label:'1b'}]})
  const slots = round.structuredContent!.slots as {id:string, dir:string}[]
  assert.equal(slots[0].id,round.structuredContent!.id)
  assert.notEqual(slots[0].dir,slots[1].dir)
  assert.deepEqual((await call('design_call', {operation:'round.reserve', input:reservation})).structuredContent,
    round.structuredContent)
  writeFileSync(resolve(slots[0].dir,'picker.txt'),'Compact')
  const buildInput = {taskId, revisionId:slots[0].id}
  const build = await call('design_preview_build',buildInput)
  assert.equal(build.structuredContent?.status, 'pending')
  assert.ok(build.content.some(block => block.type === 'image'))
  const review = await call('design_review_record',{
    ...buildInput, observationId:build.structuredContent!.observationId, note:'The button reads Compact.',
  })
  assert.equal(review.structuredContent?.status,'ready')
  const board = await call('design_comparison_read',{taskId,round:1})
  assert.equal(board.structuredContent?.kind,'captures')
  assert.equal(board.content.filter(c=>c.type==='image').length,2)
  assert.ok(!JSON.stringify(board.structuredContent).includes('#pair='))
  assert.match(JSON.stringify(board.structuredContent?.tiles),/1b/)
  assert.match(JSON.stringify(board.structuredContent?.tiles),/draft/)
  const lock = await call('design_direction_lock',buildInput)
  assert.equal(lock.isError, true)
  assert.match(JSON.stringify(lock.content), /reviewer/i)
  assert.equal((await call('design_feedback_submit', {...input, count:0})).isError, true)
  for (const operation of ['task.bind','task.resume','workspace.url','workspace.embed','host.connect','patch.apply','patch.undo',
    'verification.plan','implementation.review'])
    assert.equal((await call('design_call', {operation, input:{taskId}})).isError, true)
  for (const args of [{...input, trusted:true},{...input, authorize:true}]) {
    assert.equal((await call('design_feedback_submit', args)).isError, true)
    assert.equal((await call('design_call', {operation:'feedback.submit', input:args})).isError, true)
  }
})

test('MCP compact receipts, scoped discovery, labelled unique images and full history on demand',async t=>{
  const p=pilot()
  t.after(()=>p.cleanup())
  p.env.DESIGN_STORYBOOK_ADAPTER='adapters/explorers/build.ts'
  writeFileSync(resolve(p.checkout,'index.html'),'<button>Original</button>')
  const host={host:'pi',sessionId:'mcp',marker:'bound'}
  const task=await p.call('task.bind',{...host,checkout:p.checkout,trusted:true,delegate:true,
    story:'auto',brief:'Tighten the label',baseline:false})
  const taskId=task.id
  const {claimId}=await p.call('host.connect',{...host,taskId})
  const client=new Client({name:'compact-fixture',version:'1'})
  await client.connect(new StdioClientTransport({command:p.env.DESIGN_BIN,args:['mcp'],cwd:p.checkout,
    env:{DESIGN_HOME:p.env.DESIGN_HOME}}))
  t.after(()=>client.close())
  async function call(op:string,input:object={taskId}) {
    const result=CallToolResultSchema.parse(await client.callTool({name:'design_'+op,arguments:{...input}}))
    assert.ok(!result.isError,JSON.stringify(result.content.filter(c=>c.type==='text')).slice(0,320))
    return {row:result.structuredContent as Record<string,any>,images:result.content.filter(c=>c.type==='image')}
  }
  const link=await call('task_link',{taskId,local:true})
  assert.equal(link.row.link.status,'local')
  assert.doesNotMatch(JSON.stringify(link.row),/#pair|127\.0\.0\.1/)
  const list=await call('task_list',{})
  assert.equal(list.row.tasks[0].brief,'Tighten the label')
  assert.ok(!list.row.tasks[0].revisions)
  const {row:slot}=await call('round_reserve',{taskId,claimId,eventId:task.events[0].id,requireScreen:true})
  writeFileSync(resolve(slot.dir,'index.html'),'<button>Label</button>')
  const ref={taskId,claimId,revisionId:slot.id}
  const {row:built,images}=await call('preview_build',{...ref,editorId:slot.editorId})
  assert.equal(images.length,1)
  assert.equal(built.screenSameImageAs,built.observationId)
  assert.notEqual(built.screenObservationId,built.observationId)
  const {row:pending}=await call('task_get')
  assert.deepEqual(pending.revisions.at(-1).reviewInput,built.reviewInput)
  await call('review_record',{taskId,claimId,...built.reviewInput,screenPassed:true,note:'Fitted label'})
  const {row:lock}=await call('direction_lock',ref)
  assert.equal(lock.lockedId,slot.id)
  assert.ok(!lock.revisions)
  const cases=Array.from({length:12},(_,i)=>({id:'case-'+i,title:'Label '+i}))
  const {row:inventory}=await call('state_inventory',{taskId,claimId,cases})
  assert.ok(!inventory.events)
  assert.ok((await call('preview_capture',ref)).row.observationId)
  assert.ok((await call('state_capture',{...ref,caseId:cases[0].id})).row.observationId)
  const {row:captures,images:batch}=await call('state_captureBatch',{...ref,caseIds:inventory.cases.map((c:any)=>c.id)})
  assert.equal(batch.length,1)
  const [first,...rest]=captures.results.map(({caseId,observationId}:any)=>({caseId,observationId,note:'Fits',passed:true}))
  const {row:one}=await call('state_review',{...ref,...first})
  assert.equal(one.status,'ready')
  assert.ok(!one.revisions)
  const {row:many}=await call('state_reviewBatch',{...ref,reviews:rest})
  assert.deepEqual(many.gaps,[])
  const {row:compact}=await call('task_get')
  const {row:full}=await call('task_get',{taskId,detail:'full'})
  assert.ok(full.revisions.at(-1).observations.length>=13)
  assert.ok(compact.revisions.at(-1).observations.length<=2)
  assert.ok(JSON.stringify(compact).length<JSON.stringify(full).length/2)
  t.diagnostic('task.get summary '+JSON.stringify(compact).length+' characters, full '+JSON.stringify(full).length+
    ', review receipt '+JSON.stringify(one).length)
})
