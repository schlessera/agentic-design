// Pilot driver. Operates a real paired workspace with two live picker frames.
// Simulate loss of the browser receipt only after the service commits.
import { strict as assert } from 'node:assert'
import { chromium } from 'playwright'
import { enableCapture } from './browser.ts'
import type { DesignEvent, Observation } from '../sdk/client.ts'

const [url, screenshot] = process.argv.slice(2)
if (!url) throw new Error('Provide a fresh workspace URL')
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.on('pageerror', err => console.error(err.message))
  page.setDefaultTimeout(12000)
  await enableCapture(page, url)
  await page.goto(url)
  await page.locator('iframe[data-revision-id]').nth(1).waitFor()
  const frames = await page.locator('iframe[data-revision-id]').all()
  assert.equal(frames.length, 2)
  const origins = await Promise.all(frames.map(async f => new URL((await f.getAttribute('src'))!).origin))
  assert.equal(new Set([...origins, new URL(url).origin]).size, 3)
  const frame = frames[1].contentFrame()
  const captures: Observation[] = []
  for (const effort of ['medium','high']) {
    const row = frame.locator('input[data-effort][value="' + effort + '"]')
    await row.click()
    assert.ok(await row.evaluate(input => document.activeElement === input))
    const result = page.waitForResponse(r => r.url().endsWith('/api/observation.record'))
    await page.getByRole('button',{name:'Capture 1a'}).click()
    const value = await (await result).json()
    assert.equal(value.kind, 'capture')
    captures.push(value)
    await page.locator('option[value="' + value.id + '"]').waitFor({state:'attached'})
  }
  assert.notEqual(captures[0].id, captures[1].id)
  await page.getByLabel('Reference image').selectOption(captures[0].id)
  await page.getByLabel('Message to agent').fill('Keep the footer of 1a and shorten the heading. Show me one more variation.')
  if (screenshot) await page.screenshot({path:screenshot})
  const sent = new Promise<DesignEvent>((resolve,reject) => {
    page.route('**/api/feedback.submit',async route => {
      try {
        const response = await route.fetch()
        assert.ok(response.ok(), await response.text())
        const event = await response.json()
        await route.abort()
        resolve(event)
      } catch (e) {reject(e)}
    }).catch(reject)
  })
  await page.getByRole('button',{name:'Send message'}).click()
  const event = await sent
  assert.equal(event.observationId,captures[0].id)
  await page.close()
  console.log(JSON.stringify({event,captures}))
} finally { await browser.close() }
