import { chromium, type Page } from 'playwright'
import { pathToFileURL } from 'node:url'

// Only the control document may request an image of one of its visible tiles.
// A repository preview must never get capture authority over a sibling.
export async function enableCapture(page: Page, workspace: string) {
  const origin = new URL(workspace).origin
  await page.exposeBinding('__designCapture', async ({frame}, id: string, caseId?: string) => {
    if (frame !== page.mainFrame() || new URL(frame.url()).origin !== origin ||
        !/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('Invalid capture request')
    if (caseId && (typeof caseId !== 'string' || caseId.length > 512)) throw new Error('Invalid case reference')
    const escaped = caseId && await frame.evaluate(value => CSS.escape(value), caseId)
    const tile = page.locator('iframe[data-revision-id="' + id + '"]' +
      (escaped ? '[data-case-id="' + escaped + '"]' : ':not([data-case-id])'))
    const preview = await tile.getAttribute('src')
    if (!preview || new URL(preview, origin).origin === origin)
      throw new Error('Select a live preview before capturing')
    const bytes = await tile.screenshot({timeout: 5000})
    if (await tile.getAttribute('src') !== preview) throw new Error('The preview changed. Capture again.')
    return bytes.toString('base64')
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const browser = await chromium.launch({headless: false})
  try {
    const page = await browser.newPage({viewport:null})
    const url = process.argv[2]
    await enableCapture(page, url)
    await page.goto(url)
    await page.waitForEvent('close', {timeout: 0})
  } finally { await browser.close() }
}
