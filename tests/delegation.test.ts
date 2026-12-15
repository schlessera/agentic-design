import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright'
import type { Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

for (const policy of ['reported', 'verified'] as const) {
  test(`D92 · Pi delegation under the ${policy} policy agrees across CLI, inbox and canvas`, async t => {
    const p = pilot()
    t.after(() => p.cleanup())
    const identity = { host: 'pi', sessionId: 'original', marker: 'picker' }
    const brief = 'Handle the design and prepare a patch for review.'
    const verified = policy === 'verified'
    const { id: taskId, url } = await p.call('task.bind', {
      ...identity, checkout: p.checkout, trusted: true, brief,
      ...(verified && { policy }), // Exercise the default when no policy is specified.
    })
    const { connectionId } = await p.call('host.connect', { ...identity, taskId })
    const report = () => p.call('decision.set', { taskId, decision: 'agent' })
    const permissions = ['preview', 'review']
    assert.partialDeepStrictEqual(await p.call('task.get', { taskId }), {
      policy, delegation: 'none', decision: 'reviewer', reserved: false, permissions,
    })

    // Report before the canvas opens. Pairing alone must never confirm a choice.
    const reportedHolder = verified ? 'reviewer' : 'agent'
    assert.partialDeepStrictEqual(await report(), {
      policy, delegation: 'agent', decision: reportedHolder, reserved: false, permissions,
    })
    await p.ready(taskId)
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.goto(url)
    const details = page.locator('details')
    await details.getByText('Task details').click()
    const choices = page.getByRole('group', { name: 'Who chooses next' })
    const me = choices.getByRole('button', { name: 'Me' })
    const agent = choices.getByRole('button', { name: 'Agent' })

    async function check(source: 'agent' | 'user', holder: Task['decision'], reserved = false) {
      const next = reserved ? 'Reserved by you' : holder === 'agent' ? 'Agent' : 'Awaiting your confirmation'
      await details.getByText(next, { exact: true }).waitFor()
      const fields = await details.locator('dt').evaluateAll(rows =>
        Object.fromEntries(rows.map(row => [row.textContent, row.nextElementSibling?.textContent?.trim()])))
      assert.equal(fields.Policy, verified ? 'Confirmation required' : 'Agent report accepted')
      assert.equal(fields.Source, source === 'agent' ? 'Agent-reported' : 'User-confirmed')
      assert.equal(fields['Next choice'], next)
      assert.equal(fields.Permissions, permissions.join(', '))
      assert.equal(await me.getAttribute('aria-pressed'), String(holder === 'reviewer'))
      assert.equal(await agent.getAttribute('aria-pressed'), String(holder === 'agent'))

      const expected = { policy, delegation: source, decision: holder, reserved, permissions }
      assert.partialDeepStrictEqual(await p.call('task.get', { taskId }), expected)
      const { event } = await p.call('host.next', { taskId, connectionId })
      assert.equal(event.text, brief)
      assert.deepEqual(event.authority, expected)
    }

    await check('agent', reportedHolder)
    if (verified) {
      await agent.click()
      await check('user', 'agent')
    }
    await me.click()
    await check(verified ? 'user' : 'agent', 'reviewer', true)
    await assert.rejects(report(), /reserved/)
    await check(verified ? 'user' : 'agent', 'reviewer', true)
    await agent.click()
    await check('user', 'agent')
    await p.call('host.disconnect', { taskId, connectionId })
  })
}

test('AC33 · the reviewer can delegate and withdraw from the terminal under a verified policy', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const {id:taskId}=await p.call('task.bind',{checkout:p.checkout,trusted:true,baseline:false,policy:'verified'})
  const read=()=>p.call('task.get',{taskId})
  const choose=(decision:string,answer:string)=>execFileSync(p.env.DESIGN_BIN,
    ['confirm',taskId,'decision.set',JSON.stringify({decision})],{env:p.env,input:answer+'\n',encoding:'utf8'})
  await assert.rejects(p.call('reviewer.confirm',{taskId,action:'decision.set',decision:'agent',confirm:true}),/design confirm/)
  assert.match(choose('agent','no'),/Canceled/)
  assert.equal((await read()).decision,'reviewer')
  choose('agent','yes')
  assert.partialDeepStrictEqual(await read(),{delegation:'user',decision:'agent',reserved:false,permissions:['preview','review']})
  choose('reviewer','yes')
  await assert.rejects(p.call('decision.set',{taskId,decision:'agent'}),/reserved/)
  assert.partialDeepStrictEqual(await read(),{decision:'reviewer',reserved:true})
  // Unsupported operations exit before reading a confirmation. Don't race
  // that exit with a write to the child's closed stdin.
  assert.throws(()=>execFileSync(p.env.DESIGN_BIN,['confirm',taskId,'patch.apply','{}'],
    {env:p.env,stdio:['ignore','pipe','pipe']}), /Unsupported decision/)
})
