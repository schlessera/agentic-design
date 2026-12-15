import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { DesignClient } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

test('AC57 · an interrupted adapter leaves the task and canvas ready to retry', { timeout: 30_000 }, async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  // Only the disposable worker signals itself. Its partially written site must stay hidden.
  p.env.DESIGN_STORYBOOK_ADAPTER = join(p.state, 'adapter.ts')
  writeFileSync(p.env.DESIGN_STORYBOOK_ADAPTER, `
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
    const [source, site] = process.argv.slice(2)
    const heading: string = readFileSync(source + '/picker.txt', 'utf8')
    mkdirSync(site)
    writeFileSync(site + '/iframe.html', '<div id="storybook-root"><button>' + heading + '</button></div>')
    if (heading === 'error') process.exit(7)
    if (heading === 'interrupt') process.kill(process.pid, 'SIGKILL')
    console.log(JSON.stringify({ path: '/iframe.html?id=picker' }))
  `)
  const { id: taskId, url, events } = await p.call('task.bind', {
    checkout: p.checkout, trusted: true, brief: 'Shorten the heading',
  })
  await p.ready(taskId)
  const pid = (await p.call('service.status')).pid
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(7_000)
  await page.goto(url)
  await page.frameLocator('[title="Current preview"]').getByText('current').waitFor()
  const token = await page.evaluate(() => sessionStorage.getItem('design.session'))
  assert.ok(token)
  const sdk = new DesignClient(new URL(url).origin, token)
  const reserve = () => p.call('round.reserve', { taskId, eventId: events[0].id })
  const draft = await reserve()
  const build = { taskId, revisionId: draft.id }
  const attempt = (heading: string) => {
    writeFileSync(join(draft.dir, 'picker.txt'), heading)
    return p.call('preview.build', build)
  }
  const read = async () => (await p.call('task.get', { taskId })).revisions[1]
  await assert.rejects(attempt('error'), /Adapter failed/)
  assert.equal((await read()).status, 'failed')
  await assert.rejects(attempt('interrupt'), /Adapter interrupted/)
  assert.equal((await p.call('service.status')).pid, pid)
  const interrupted = await read()
  const tile = page.locator('article.tile').filter({ has: page.getByText('1a', { exact: true }) })
  for (const rev of [interrupted, (await sdk.get(taskId)).revisions[1]]) {
    assert.equal(rev.id, draft.id)
    assert.equal(rev.status, 'interrupted')
    assert.equal(rev.url, undefined)
    assert.deepEqual(rev.observations, [])
  }
  await tile.getByText('Build interrupted', { exact: true }).waitFor()
  assert.equal(await tile.locator('iframe, [aria-label="Reviewed"]').count(), 0)

  assert.equal((await reserve()).id, draft.id)
  const retry = await attempt('short')
  assert.notEqual(retry.attempt, interrupted.attempt)
  assert.equal(retry.status, 'pending')
  await tile.getByText('Awaiting visual review', { exact: true }).waitFor()
  assert.equal(await tile.locator('iframe, [aria-label="Reviewed"]').count(), 0)
  await p.call('review.record', { ...build, observationId: retry.observationId, note: 'Fixture review' })
  await tile.frameLocator('iframe').getByText('short', { exact: true }).waitFor()
  assert.equal(await tile.locator('iframe').getAttribute('src'), retry.url)
  const final = await sdk.get(taskId)
  assert.deepEqual(final.revisions.map(r => r.label), ['Current', '1a'])
  assert.equal(final.events[0].resultId, draft.id)
  assert.equal(final.events[0].status, 'acted')
})
