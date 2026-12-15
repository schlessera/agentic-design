import assert from 'node:assert/strict'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright'

const [preview, expectedHeading, captures] = process.argv.slice(2)
if (!preview) throw new Error('Usage: verify.ts <preview-url-or-dir> [expected-heading] [capture-dir]')
const live = /^https?:\/\//.test(preview)
const directory = live ? undefined : await realpath(preview)
const url = live ? new URL(preview) : new URL('http://preview.localhost/iframe.html')
if (captures) await mkdir(captures, { recursive: true })

async function open(page: Page, id: string, theme: string) {
  url.searchParams.set('id', id)
  url.searchParams.set('viewMode', 'story')
  url.searchParams.set('globals', 'theme:' + theme)
  await page.goto(url.href, { waitUntil: 'domcontentloaded' })
  await page.locator(`html[data-theme="${theme}"] #storybook-root > *`).first().waitFor()
  await page.evaluate(() => document.fonts.ready)
}

async function picker(page: Page) {
  const action = page.locator('button[data-locked-action]')
  await action.waitFor()
  assert.equal(await action.getAttribute('aria-disabled'), 'true')
  assert.match(await action.innerText(), /no other backend set up/)
  assert.ok(await page.locator('input[data-model]:checked').isDisabled())
  const heading = await page.locator('fieldset legend').first().innerText()
  if (expectedHeading) assert.equal(heading, expectedHeading)
  const footer = await page.locator('fieldset + p').innerText()
  assert.ok(footer.trim())
  return { heading, footer }
}

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 640 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(10000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  // Use only this revision's assets. A local build can be checked without
  // starting a server, and an existing preview URL exercises the live route.
  await page.route('**/*', route => {
    const request = new URL(route.request().url())
    if (request.origin !== url.origin) return route.abort()
    if (directory) return route.fulfill({ path: join(directory, request.pathname) })
    return route.continue()
  })

  await open(page, 'chrome-modelpicker--temporary-handoff-with-effort', 'dark')
  const reference = await picker(page)
  for (const effort of ['medium', 'high']) {
    const row = page.locator(`input[data-effort][value="${effort}"]`)
    await row.click()
    assert.ok(await row.evaluate(el => document.activeElement === el))
    assert.ok(await row.isChecked())
    if (captures) await page.screenshot({ path: join(captures, `picker-${effort}.png`) })
  }

  const cases = []
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    for (const theme of ['dark', 'light']) {
      await open(page, 'agentic-composer--handoff', theme)
      const trigger = page.locator('[data-model-trigger]')
      await trigger.click()
      assert.deepEqual(await picker(page), reference)
      assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
      const sheet = await page.locator('[data-bk-sheet-adapter=model]').isVisible()
      assert.equal(sheet, width === 390)
      const action = page.locator('button[data-locked-action]')
      assert.equal(await action.evaluate(el => getComputedStyle(el).colorScheme), theme)
      await action.focus()
      await page.keyboard.press('Enter')
      await action.evaluate(el => (el as HTMLButtonElement).click())
      assert.ok(await action.isVisible())
      if (captures) await page.screenshot({ path: join(captures, `composer-${width}-${theme}.png`) })
      await page.keyboard.press('Escape')
      await action.waitFor({ state: 'hidden' })
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
      cases.push({ width, theme, sheet })
    }
  }
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ ...reference, cases }))
} finally {
  await browser.close()
}
