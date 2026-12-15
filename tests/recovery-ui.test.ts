import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { pilot } from './fixture.ts'

test('Q95 · the paired reviewer chooses and confirms who receives a disconnected task', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const project = { checkout: p.checkout, trusted: true }
  const brief = 'Shorten the picker heading'
  const source = await p.call('task.bind', {
    ...project, host: 'pi', sessionId: 'original-pi', marker: 'pi-marker', mode: 'persistent', brief, delegate: true,
  })
  const identity = { host: 't3', sessionId: 'active-codex', marker: 'codex-marker' }
  const other = await p.call('task.bind', { ...project, ...identity, mode: 'temporary' })
  await Promise.all([p.ready(source.id), p.ready(other.id)])
  const { connectionId } = await p.call('host.connect', { ...identity, taskId: other.id })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(7000)
  const transfers: unknown[] = []
  page.on('request', request => {
    if (request.url().endsWith('/api/task.resume')) transfers.push(request.postDataJSON())
  })
  await page.goto(source.url)
  const history = page.getByRole('log')
  await history.getByText(brief).waitFor()
  const choose = page.getByRole('button', { name: 'Choose another agent' })
  const dialog = page.getByRole('dialog', { name: 'Choose another agent' })
  const confirm = dialog.getByRole('button', { name: 'Confirm transfer' })
  const candidate = dialog.getByRole('radio', { name: /active-codex/ })

  async function stillWaiting() {
    assert.deepEqual(transfers, [])
    const saved = await p.call('task.get', { taskId: source.id })
    assert.equal(saved.sessionId, source.sessionId)
    assert.equal(saved.connected, false)
    assert.equal(saved.decision, 'agent')
    assert.deepEqual(saved.events, source.events)
    assert.equal((await p.call('host.next', { taskId: other.id, connectionId })).event, null)
  }

  async function select(offered: boolean) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/task.candidates')),
      choose.click(),
    ])
    assert.ok(response.ok())
    const list = await response.json()
    assert.equal(list.length, 1)
    const id = list[0].id
    assert.ok(id)
    // The paired workspace can identify a listener without reading its task or marker.
    assert.deepEqual(list, [{ id, host: identity.host, sessionId: identity.sessionId, mode: other.mode, offered }])
    await dialog.getByText(offered ? 'Offered to help' : 'Already connected', { exact: true }).waitFor()
    assert.equal(await candidate.isChecked(), false)
    assert.equal(await confirm.isDisabled(), true)
    await candidate.check()
    const summary = dialog.getByRole('status')
    await summary.getByText(/1 unfinished request/).waitFor()
    await summary.getByText(/next design choice returns to you/).waitFor()
    assert.equal(await confirm.isEnabled(), true)
    await stillWaiting()
    return id
  }

  await stillWaiting()
  await select(false)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await stillWaiting()

  await p.call('host.offer', { taskId: other.id, targetTaskId: source.id })
  await page.getByText('1 agent offered to help.', { exact: true }).waitFor()
  const candidateId = await select(true)
  await confirm.click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByTitle(identity.sessionId).waitFor()
  assert.deepEqual(transfers, [{ taskId: source.id, candidateId }])
  await history.getByText(brief).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Me', exact: true }).getAttribute('aria-pressed'), 'true')
  const resumed = await p.call('task.get', { taskId: source.id })
  assert.partialDeepStrictEqual(resumed, {
    id: source.id, host: 't3', sessionId: identity.sessionId, connected: true, decision: 'reviewer',
    permissions: source.permissions,
  })
  assert.equal(resumed.events[0].id, source.events[0].id)
})
