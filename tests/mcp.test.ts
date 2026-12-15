import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { pilot } from './fixture.ts'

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
  for (const name of ['round_reserve','state_inventory','comparison_set','patch_prepare','patch_verify','artifact_export'])
    assert.ok(byName.has('design_' + name))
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
  for (const operation of ['task.bind','task.resume','workspace.url','workspace.embed','host.connect','patch.apply','patch.undo'])
    assert.equal((await call('design_call', {operation, input:{taskId}})).isError, true)
  for (const args of [{...input, trusted:true},{...input, authorize:true}]) {
    assert.equal((await call('design_feedback_submit', args)).isError, true)
    assert.equal((await call('design_call', {operation:'feedback.submit', input:args})).isError, true)
  }
})
