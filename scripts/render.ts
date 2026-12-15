import { chromium } from 'playwright'
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { selectedPreview, type Foundations, type Replay } from '../sdk/explorer.ts'

declare global {
  interface Window { __agenticFoundations(): Foundations }
}

const [input, destination, json = '{}'] = process.argv.slice(2)
if (!input || !destination) throw new Error('Usage: render.ts URL PNG [SETTINGS_JSON|-]')
const settings = JSON.parse(json === '-' ? readFileSync(0,'utf8') : json) ?? {}
const url = new URL(input)
if (!['http:','https:'].includes(url.protocol)) throw new Error('Expected an HTTP preview')
const replay:Replay = {steps:settings.steps ?? [],checkSelection:settings.checkSelection !== false}
if (settings.selection && Array.isArray(settings.catalog)) {
  const resolved = selectedPreview(url.href,settings.catalog,settings.selection)
  if (!resolved.url || resolved.warning) throw new Error('Unverified selection · ' + (resolved.warning ?? 'No matching example'))
  const target = new URL(resolved.url)
  if (target.origin !== url.origin || target.username || target.password) throw new Error('Invalid preview origin')
  url.href = target.href
  if (settings.restore !== false) replay.selection = settings.selection
}
const width = settings.width ?? replay.selection?.width ?? 390
const height = settings.height ?? replay.selection?.height ?? 640
if (![width,height].every(n => Number.isInteger(n) && n >= 100 && n <= 8192)) throw new Error('Invalid capture size')
const requested = settings.theme ?? replay.selection?.theme
const theme = requested === 'dark' || requested === 'light' ? requested : undefined
if (theme) {
  url.searchParams.set('designTheme',theme)
  if (url.pathname === '/iframe.html') {
    const globals = (url.searchParams.get('globals') ?? '').split(';').filter(v => v && !v.startsWith('theme:'))
    url.searchParams.set('globals',[...globals,'theme:'+theme].join(';'))
  }
}
const browser = await chromium.launch()
try {
  const page = await browser.newPage({
    viewport: {width, height}, colorScheme:theme, hasTouch:settings.touch === true,
    serviceWorkers:'block', reducedMotion:'reduce',
  })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(15000)
  const response = await page.goto(url.href,{waitUntil:'domcontentloaded'})
  if (!response?.ok()) throw new Error('Preview did not load, HTTP ' + response?.status())
  try {
    if (url.pathname === '/iframe.html') {
      await page.locator('#storybook-root > *').first().waitFor({state:'attached'})
      if (url.searchParams.get('id')?.includes('temporary-handoff-with-effort')) {
        await page.locator('input[data-effort][value=high]').waitFor({state:'visible'})
      }
      if (url.searchParams.get('designOpen') === 'picker') {
        await page.locator('[data-model-trigger][aria-expanded=true]').waitFor()
        await page.locator('button[data-locked-action]').waitFor()
      }
    } else if (['/__sandbox.html','/__design-controls.html'].includes(url.pathname)) {
      await page.locator('[data-histoire-runtime-content] .histoire-generic-render-story, .histoire-generic-render-story').first().waitFor()
      if (url.searchParams.has('designArgs')) {
        if (await page.locator('body').getAttribute('data-design-controls') !== 'applied') {
          throw new Error(await page.locator('[role=status]').innerText())
        }
        await page.frameLocator('[data-design-histoire]').locator('.histoire-generic-render-story').first().waitFor()
      }
    }
    if (url.searchParams.get('designSimulation') === 'settings') {
      const owner = url.searchParams.has('designArgs') ? page.frameLocator('[data-design-histoire]') : page
      await owner.locator('[data-design-simulation="settings"]').waitFor()
    }
    await page.waitForFunction(() => !!document.body.innerText.trim() ||
      !!document.querySelector('img,svg,video,canvas,input,textarea,select,iframe'))
    if (replay.selection || replay.steps?.length || !Array.isArray(replay.steps)) {
      // Replays operate on existing controls. A script-triggered navigation
      // cannot stand in for the authorized local preview.
      await page.route('**/*',route => route.request().isNavigationRequest() ? route.abort() : route.continue())
      const result = await page.evaluate(request=>window.__agenticReplay(request),replay)
      if (result !== true) throw new Error('Could not replay preview · ' + result)
    }
    await page.waitForFunction(() => document.fonts.status === 'loaded' &&
      [...document.images].every(el => el.loading === 'lazy' || el.complete))
  } catch (error) {
    throw new Error('The preview did not finish rendering. ' + (errors[0] ?? String(error)))
  }
  if (errors.length) throw new Error('The preview raised an error. ' + errors[0])
  if (await page.locator('body.sb-show-errordisplay').count()) throw new Error('Storybook reported a render error')
  if (settings.foundations) {
    const data = await page.evaluate(() => window.__agenticFoundations())
    await writeFile(destination,JSON.stringify(data))
  } else {
    await page.screenshot({path:destination,animations:'disabled'})
    process.stdout.write(url.href)
  }
} finally { await browser.close() }
