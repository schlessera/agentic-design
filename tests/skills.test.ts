import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { pilot } from './fixture.ts'

// Exercise the JSON actually shipped to agents. Parse the examples as data,
// never run shell text or arbitrary verification commands from Markdown.
function example(skill: string, operation: string, ids: Record<string, string>) {
  const document = readFileSync(join('skills', skill, 'SKILL.md'), 'utf8')
  const line = document.split('\n').find((row) => row.startsWith(`design call ${operation} '`))
  assert.ok(line, `Missing ${operation} example in ${skill}`)
  return JSON.parse(line.slice(line.indexOf("'") + 1, -1), (_, value) => {
    if (typeof value !== 'string' || !value.endsWith('_ID')) return value
    assert.ok(Object.hasOwn(ids, value), `Missing sample value for ${value}`)
    return ids[value]
  })
}

test('shipped skill examples take a real picker through choice, refinement and patch replay', async (t) => {
  const p = pilot()
  t.after(() => p.cleanup())
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  const page = '<main><button>Choose model</button></main>'
  writeFileSync(join(p.checkout, 'index.html'), page)
  writeFileSync(
    join(p.checkout, 'picker.test.mjs'),
    `
    import assert from 'node:assert/strict'
    import {readFileSync} from 'node:fs'
    import {test} from 'node:test'
    test('approved label', () => assert.match(readFileSync('index.html', 'utf8'), /<button>Model<\\/button>/))
  `,
  )
  const git = (...args: string[]) => execFileSync('git', args, { cwd: p.checkout })
  git('add', 'index.html', 'picker.test.mjs')
  git('-c', 'user.name=pilot', '-c', 'user.email=pilot@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'Picker')
  const index = readFileSync(join(p.checkout, '.git/index'))
  const design = (...args: string[]) =>
    execFileSync(p.env.DESIGN_BIN, args, {
      cwd: p.checkout,
      env: p.env,
      encoding: 'utf8',
    })
  assert.equal(JSON.parse(design('discover', '.')).packages[0].framework, 'static')
  const opened = design('open', '.', '--trust', '{"autoDesign":true}')
  const taskId = /^Task (\w+)/.exec(opened)?.[1]
  assert.ok(taskId)
  const client = new Client({ name: 'skill-examples', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: p.env.DESIGN_BIN,
      args: ['mcp'],
      cwd: p.checkout,
      env: { DESIGN_HOME: p.env.DESIGN_HOME },
    }),
  )
  t.after(() => client.close())
  const run = (skill: string, operation: string, values: Record<string, string> = {}) => {
    const input = example('agentic-design' + skill, operation, { TASK_ID: taskId, ...values })
    if (operation === 'verification.plan') assert.deepEqual(input.checks.map((c:any)=>c.argv), [['node', '--test', 'picker.test.mjs']])
    return p.call(operation, input)
  }
  const current = await p.ready(taskId)
  const render = { REVISION_ID: current.id, IMAGE_ID: current.observations[0].id }
  const image = await run('-review', 'evidence.read', render)
  assert.equal(image.kind, 'render')
  assert.equal((await run('-review', 'policy.inspect', render)).check, 'passed')
  assert.equal((await run('', 'policy.get')).usage.alternatives, 0)

  const request = { REQUEST_ID: randomUUID() }
  const event = await run('', 'feedback.submit', request)
  // A retry through MCP must pick up the same event submitted by the CLI.
  const retry = CallToolResultSchema.parse(
    await client.callTool({
      name: 'design_feedback_submit',
      arguments: example('agentic-design', 'feedback.submit', { TASK_ID: taskId, ...request }),
    }),
  )
  assert.equal(retry.structuredContent?.id, event.id)
  const { slots } = await run('-explore', 'round.reserve', { EVENT_ID: event.id })
  assert.equal(slots.length, 2)
  async function review(slot: { dir: string; id: string }, content: string) {
    writeFileSync(join(slot.dir, 'index.html'), content)
    const ref = { REVISION_ID: slot.id }
    const build = await run('-explore', 'preview.build', ref)
    assert.equal(build.status, 'pending')
    const result = await run('-explore', 'review.record', {
      ...ref,
      IMAGE_ID: build.observationId,
      SCREEN_ID: build.screenObservationId,
    })
    assert.equal(result.status, 'ready')
  }
  await review(slots[0], '<main><button>Model picker</button></main>')
  await review(slots[1], '<main><select aria-label="Model"><option>Standard</option></select></main>')
  const board = await run('-explore', 'comparison.read')
  assert.deepEqual(
    board.tiles.map((tile: { label: string }) => tile.label),
    ['Current', '1a', '1b'],
  )
  assert.equal((await run('', 'task.get')).reserved, true)
  await assert.rejects(p.call('direction.lock', { taskId, revisionId: slots[0].id }), /reviewer/i)
  // Simulate the reviewer's choice, separately from the agent examples.
  execFileSync(p.env.DESIGN_BIN, ['lock', taskId, '1a'], { env: p.env, input: 'yes\n' })
  await run('-review', 'state.inventory')
  const correction = await run('-refine', 'feedback.submit', { REQUEST_ID: randomUUID(), CASE_ID: 'compact' })
  const refined = await run('-refine', 'round.reserve', { EVENT_ID: correction.id })
  assert.equal(refined.label, '1a')
  assert.notEqual(refined.id, slots[0].id)
  await review(refined, '<main><button>Model</button></main>')
  const task = await run('', 'task.get')
  assert.equal(task.lockedId, refined.id)
  const locked = { LOCKED_ID: task.lockedId }
  for (const row of task.cases) {
    const ref = { ...locked, CASE_ID: row.id }
    const capture = await run('-review', 'state.capture', ref)
    await run('-review', 'state.review', { ...ref, CASE_IMAGE_ID: capture.observationId })
  }
  const approved = await run('', 'task.get')
  assert.deepEqual(approved.gaps, [])
  const assignment = {...locked, REQUEST_ID: randomUUID()}
  await run('-deliver', 'implementation.request', assignment)
  const requested = await run('-deliver', 'implementation.inspect', assignment)
  assert.equal(requested.status, 'queued')
  const inspect = CallToolResultSchema.parse(await client.callTool({name:'design_implementation_inspect',arguments:{
    taskId,requestId:assignment.REQUEST_ID,
  }}))
  assert.equal(inspect.structuredContent?.requestId,assignment.REQUEST_ID)
  const draft = await run('-deliver', 'implementation.reserve', assignment)
  assert.equal(readFileSync(join(draft.dir,'index.html'),'utf8'),page)
  assert.notEqual(draft.id,refined.id)
  writeFileSync(join(draft.dir,'index.html'), '<main><button>Model</button></main>')
  const candidate = {...assignment,CANDIDATE_ID:draft.id,EDITOR_ID:draft.editorId}
  const build = await run('-deliver','preview.build',candidate)
  await run('-explore','review.record',{
    REVISION_ID:draft.id,IMAGE_ID:build.observationId,SCREEN_ID:build.screenObservationId,
  })
  for (const row of task.cases) {
    const ref = {LOCKED_ID:draft.id, CASE_ID:row.id}
    const capture = await run('-review', 'state.capture', ref)
    await run('-review', 'state.review', {...ref, CASE_IMAGE_ID:capture.observationId})
  }
  const summary = CallToolResultSchema.parse(await client.callTool({name:'design_task_get',arguments:{taskId}}))
  assert.partialDeepStrictEqual(summary.structuredContent?.implementation,{
    revisionId:refined.id,candidateId:draft.id,status:'candidate',
  })
  assert.ok((summary.structuredContent?.revisions as any[]).some(r => r.id===draft.id && r.role==='implementation'))
  const rules = await run('-deliver','verification.plan',candidate)
  const plan = await run('-deliver', 'patch.prepare', {...candidate,PLAN_ID:rules.planId})
  const patch = { ...candidate, PATCH_ID: plan.patchId }
  assert.equal((await run('-deliver', 'patch.inspect', patch)).canApply, false)
  const checked = await run('-deliver', 'patch.verify', patch)
  assert.equal(checked.verificationScope, 'replay')
  assert.equal(checked.canApply, true)
  assert.equal(checked.destinationVerified, false)
  const result = await run('', 'task.get')
  assert.equal(result.lockedId,refined.id)
  assert.deepEqual(result.cases,approved.cases)
  assert.equal(result.implementation.status,'verified')
  assert.equal(readFileSync(join(p.checkout, 'index.html'), 'utf8'), page)
  assert.deepEqual(readFileSync(join(p.checkout, '.git/index')), index)
})
