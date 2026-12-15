import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { enableCapture } from '../scripts/browser.ts'
import type { Feedback, Observation, Task } from '../sdk/client.ts'

// Route requests in memory, keeping the real workspace, SDK and cross-origin frames.
test('an earlier frame capture survives a lost feedback receipt and tab reload', async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const origin = 'http://127.0.0.1:7010'
  await enableCapture(page, origin)
  const task: Task = {
    id: 'picker', checkout: '/fixture', host: 'pi', sessionId: 'original',
    mode: 'temporary', connected: true, policy: 'reported', delegation: 'none',
    decision: 'reviewer', reserved: false, permissions: ['preview', 'review'], story: 'picker--effort', events: [],
    revisions: ['Current', '1a'].map((label, index) => ({
      id: 'rev-' + label, label, status: 'ready', observations: [],
      url: 'http://127.0.0.1:' + (7011 + index) + '/iframe.html',
    })),
  }
  const images: string[] = []
  const sent: Feedback[] = []
  await page.route('**/*', route => {
    const request = route.request()
    const { pathname, origin: target } = new URL(request.url())
    if (target !== origin) {
      return route.fulfill({ contentType: 'text/html', body: `
        <style>button:focus { background: blue }</style>
        <button>Medium</button><button>High</button>` })
    }
    const input = request.postDataJSON()
    switch (pathname) {
      case '/api/workspace.pair': return route.fulfill({ json: { token: 'test' } })
      case '/api/task.list': return route.fulfill({ json: [task] })
      case '/api/task.get': return route.fulfill({ json: task })
      case '/api/studio.activity':
        assert.equal(input.taskId, task.id)
        assert.doesNotMatch(JSON.stringify(input.entries), /highlighted row|data:image/)
        return route.fulfill({ json: {} })
      case '/api/observation.record': {
        images.push(input.png)
        const obs: Observation = { id: 'obs-' + images.length, revisionId: input.revisionId, kind: 'capture' }
        task.revisions[1].observations.push(obs)
        return route.fulfill({ json: obs })
      }
      case '/api/feedback.submit':
        sent.push(input)
        task.events.push({ ...input, id: 'receipt', kind: 'feedback', status: 'saved' })
        return route.abort()
      default:
        return route.fulfill({ path: fileURLToPath(new URL('./dist' + (pathname === '/' ? '/index.html' : pathname), import.meta.url)) })
    }
  })
  await page.goto(origin + '/?task=picker#pair=test')
  const frame = page.frameLocator('[data-revision-id=rev-1a]')
  for (const [index, row] of ['Medium', 'High'].entries()) {
    await frame.getByText(row).click()
    await page.getByRole('button', { name: 'Capture 1a' }).click()
    await page.waitForFunction(count =>
      document.querySelectorAll('select[aria-label="Reference image"] option').length === count, index + 2)
  }
  assert.ok(images.every(Boolean))
  assert.notEqual(images[0], images[1])
  await page.getByLabel('Reference image').selectOption('obs-1')
  await page.getByLabel('Message to agent').fill('Keep the first highlighted row.')
  await page.getByRole('button', { name: 'Send message' }).click()
  await page.waitForFunction(() => document.querySelector('[role=alert], .delivery'))
  await page.reload()
  await page.getByText('Saved', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('Message to agent').inputValue(), '')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].revisionId, 'rev-1a')
  assert.equal(sent[0].observationId, 'obs-1')
})
