import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import type { AgentCandidate } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

test('Q95 · CLI offers require a choice and confirmation on the saved task', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const cli = (args: string[], input = '') => execFileSync(p.env.DESIGN_BIN, args, {
    env: p.env, input, encoding: 'utf8', stdio: 'pipe',
  })
  const project = { checkout: p.checkout, trusted: true, mode: 'persistent' }
  const { id: taskId } = await p.call('task.bind', {
    ...project, host: 'pi', sessionId: 'original', marker: 'saved', brief: 'Shorten the picker heading',
  })
  await p.ready(taskId)
  const resume = (input: string) => cli(['resume', taskId], input)
  assert.match(resume(''), /No eligible agent/)

  async function connect(host: string, sessionId: string) {
    const identity = { host, sessionId, marker: sessionId + '-marker' }
    const { id } = await p.call('task.bind', { ...project, ...identity })
    await p.ready(id)
    await p.call('host.connect', { taskId: id, ...identity })
    return id
  }
  const codex = await connect('t3', 'active-codex')
  await connect('pi', 'second-pi')
  assert.ok(cli(['offer', codex, taskId]).includes(`design resume ${taskId}`))
  const options: AgentCandidate[] = await p.call('task.candidates', { taskId })
  const menu = resume('\n')
  assert.match(menu, /1\. Codex in T3 Code · session active-codex · persistent · Offered to help/)
  assert.match(menu, /2\. Pi · session second-pi · persistent · Already connected/)
  assert.match(menu, /No agent was selected/)
  for (const option of options) assert.ok(!menu.includes(option.id))

  const selection = { taskId, candidateId: options[0].id }
  assert.throws(() => cli(['call', 'task.resume', JSON.stringify(selection)]), /Use design resume/)
  for (const bad of ['0', '3', 'yes']) {
    assert.throws(() => resume(bad + '\nyes\n'), /Invalid choice/)
  }
  const declined = resume('1\nno\n')
  assert.ok(declined.includes(`for task ${taskId} to Codex in T3 Code · session active-codex`))
  assert.match(declined, /preview and review.*reviewer makes the next decision/)
  assert.match(declined, /saved task is unchanged/)
  assert.match(resume('1\n'), /saved task is unchanged/)
  assert.deepEqual(await p.call('task.candidates', { taskId }), options)

  const accepted = resume('2\nyes\n')
  assert.ok(accepted.includes(`Resumed task ${taskId} with Pi · session second-pi`))
  assert.equal((await p.call('task.get', { taskId })).sessionId, 'second-pi')
})
