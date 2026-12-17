// Browser evidence for the pinned Brain Kit fixture. The app controls send
// acknowledgments and focus return, so those checks run in its own test suite.
import assert from 'node:assert/strict'
import { closeSync, cpSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import type { Browser, Locator, Page } from 'playwright'

const action = 'button[data-locked-action]'
const model = 'input[data-model]:checked'
const effort = (value: string) => 'input[data-effort][value="' + value + '"]'
const sheet = '[data-bk-sheet-adapter=model]'
const trigger = '[data-model-trigger]'

async function open(page: Page, url: URL) {
  await page.goto(url.href, { waitUntil: 'domcontentloaded' })
  const theme = url.searchParams.get('globals')?.match(/theme:(dark|light)/)?.[1]
  if (theme) await page.locator('html[data-theme="'+theme+'"] #storybook-root > *').first().waitFor()
  await page.locator(action).waitFor()
  await page.evaluate(() => document.fonts.ready)
}

async function box(locator: Locator) {
  const box = await locator.boundingBox()
  assert.ok(box && box.width && box.height, 'Expected visible ' + locator)
  return box
}

async function geometry(page: Page, label: string) {
  const pinned = page.locator(model)
  const handoff = page.locator(action)
  assert.ok(await pinned.isDisabled())
  assert.equal(await pinned.inputValue(), 'opus')
  assert.equal(await handoff.getAttribute('aria-disabled'), 'true')
  const header = await pinned.evaluate(el => el.closest('fieldset')!.innerText)
  const footer = await handoff.innerText()
  assert.match(header, /Claude Opus 5.5/)
  assert.match(footer, /no other backend set up/)
  const models = await box(pinned)
  const button = await box(handoff)
  const rows = await Promise.all(['default', 'medium', 'high'].map(level =>
    box(page.locator('label:has(' + effort(level) + ')'))))
  const [reset, medium, high] = rows
  const { width, height } = page.viewportSize()!
  for (const rect of [button, models, ...rows]) {
    assert.ok(rect.x >= -1 && rect.x + rect.width <= width + 1, label + ' horizontal overflow')
    assert.ok(rect.y >= -1 && rect.y + rect.height <= height + 1, label + ' vertical overflow')
  }
  switch (label) {
    case '1a':
      assert.equal(models.y, (await box(page.locator('input[data-model][value="sonnet"]'))).y)
      break
    case '1b':
      assert.equal(await page.locator('input[data-model]').count(), 1)
      assert.match(header, /Fixed/)
      assert.ok(button.y < reset.y)
      break
    case '1c':
      assert.ok(high.y < models.y)
      break
    case '1d':
      assert.ok(button.y > high.y)
      assert.match(footer, /new linked chat/)
      break
    case '1e':
      await page.getByRole('button', { name: /Review chat model/ }).click()
      assert.equal(await page.locator(effort('high')).count(), 0)
      await page.getByRole('button', { name: /Choose effort for the next message/ }).click()
      await page.locator(effort('high')).waitFor()
      break
    case '2a':
      assert.ok(reset.y < medium.y && medium.y < high.y)
      break
    case '2b':
      assert.ok(reset.y < medium.y && medium.y === high.y && reset.width > medium.width)
      break
    case '2c':
      assert.equal(await page.locator(effort('medium')).evaluate(el =>
        getComputedStyle(el.closest('fieldset')!).display), 'flex')
      assert.equal(reset.y, medium.y)
      break
  }
  return { header, footer, button, rows, models }
}

async function composer(page: Page, url: URL, path: string, phone: boolean, theme: string) {
  // Start closed so the caller, including its breakpoint, really opens the picker.
  url.searchParams.delete('designOpen')
  await page.goto(url.href, { waitUntil: 'domcontentloaded' })
  const chip = page.locator(trigger)
  await chip.click()
  const handoff = page.locator(action)
  await handoff.waitFor()
  assert.equal(await page.locator(sheet).isVisible(), phone)
  assert.equal(await handoff.evaluate(el => getComputedStyle(el).colorScheme), theme)
  const details = await geometry(page, '2b')
  // Distinguish the caller's actual detail from this variant's fallback copy.
  assert.ok(details.footer.includes('starts a new linked chat; this one stays'))
  await page.screenshot({path, animations:'disabled'})
  const selected = page.locator(effort('default'))
  assert.ok(await selected.evaluate(el => el.matches(':focus')))
  await page.keyboard.press('ArrowDown')
  assert.ok(await page.locator(effort('medium')).evaluate(el => el.matches(':focus')))
  assert.doesNotMatch((await chip.getAttribute('aria-label'))!, /effort/)
  await page.keyboard.press('Enter')
  assert.match((await chip.getAttribute('aria-label'))!, /effort medium for the next message/)
  // aria-disabled still permits native focus, click, and keyboard events.
  await handoff.focus()
  assert.ok(await handoff.evaluate(el => el.matches(':focus')))
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  await handoff.click({force:true})
  assert.ok(await handoff.isVisible())
  await page.keyboard.press('Escape')
  await handoff.waitFor({state:'hidden'})
  assert.equal(await chip.getAttribute('aria-expanded'), 'false')
  return details
}

export async function inspect(browser: Browser, label: string, component: string, screen: string, home: string) {
  const page = await browser.newPage({viewport:{width:390,height:640}, serviceWorkers:'block'})
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(15000)
  const origins = new Set([new URL(component).origin, new URL(screen).origin])
  await page.route('**/*', route =>
    origins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort())
  const capture = (name:string) => join(home,label + '-' + name + '.png')
  try {
    await open(page, new URL(component))
    const story = await geometry(page,label)
    await page.setViewportSize({width:1280, height:800})
    await open(page, new URL(screen))
    const caller = await geometry(page,label)
    assert.equal(caller.header,story.header)
    assert.equal(caller.footer,story.footer)
    if (label === '1c') {
      await page.locator(effort('high')).click()
      const reminder = await box(page.getByText('Next · high', {exact:true}))
      const send = await box(page.locator('[aria-label^="Send"]'))
      assert.ok(reminder.x < send.x && Math.abs(reminder.y - send.y) < 30)
    }
    await page.screenshot({path:capture('desktop'), animations:'disabled'})
    const matrix = []
    if (label === '2b') {
      for (const width of [390,1280]) {
        await page.setViewportSize({width,height:800})
        for (const theme of ['dark','light']) {
          for (const phone of [false,true]) {
            const url = new URL(component)
            url.searchParams.set('globals','theme:' + theme)
            if (phone) url.searchParams.set('args','phone:true')
            await open(page,url)
            assert.equal(await page.locator(sheet).isVisible(),phone)
            assert.equal(await page.locator(action).evaluate(el => getComputedStyle(el).colorScheme),theme)
            const file = capture('story-' + (phone ? 'phone' : 'authored') + '-' + width + '-' + theme)
            await page.screenshot({path:file, animations:'disabled'})
            matrix.push({width,theme,phone,view:'component',file})
          }
          const url = new URL(screen)
          url.searchParams.set('globals','theme:' + theme)
          const file = capture('composer-' + width + '-' + theme)
          const tested = await composer(page, url, file, width === 390, theme)
          assert.equal(tested.footer,story.footer)
          matrix.push({width,theme,phone:width===390,view:'screen',file})
        }
      }
    }
    assert.deepEqual(errors,[])
    return {story,caller,matrix}
  } catch (error) {
    await page.screenshot({path:capture('failed')}).catch(() => {})
    console.error(label,errors)
    throw error
  } finally { await page.close() }
}

// The workspace mounts the frames before Storybook renders the picker. A
// screenshot of the iframe elements alone can show empty canvases.
export async function inspectStateBoard(page: Page, path: string) {
  const firstRow = ['default', 'pinned', 'pinned-with-handoff']
  await Promise.all(firstRow.map(async name => {
    const tile = page.frameLocator('iframe[data-case-id="chrome-modelpicker--' + name + '"]')
    const selected = tile.locator(model)
    await selected.waitFor({state:'visible'})
    assert.equal(await selected.isDisabled(), name !== 'default')
    if (name === 'pinned-with-handoff') await tile.locator(action).waitFor()
    await selected.evaluate(() => document.fonts.ready)
  }))
  await page.screenshot({path, animations:'disabled'})
}

// Exercise the actual URLs in the lock's catalog. These captures are separate
// from the combined handoff scenario and from the native test process.
export async function inspectCase(page: Page, id: string, url: string, path: string) {
  const errors: string[] = []
  const onError = (error: Error) => errors.push(error.message)
  page.on('pageerror',onError)
  try {
    await page.goto(url,{waitUntil:'domcontentloaded'})
    if (id === 'agentic-composer--handoff') {
      await page.locator(trigger).click()
      await page.locator(sheet).waitFor()
      await geometry(page,'2b')
    } else {
      await page.locator(model).waitFor()
      const inputs = page.locator('input[data-effort]')
      const locked = id.includes('--pinned') || id.includes('--temporary-handoff')
      assert.equal(await page.locator(model).isDisabled(), locked)
      const handoff = id.includes('handoff') || id.endsWith('--pinned-override')
      assert.equal(await page.locator(action).count(),Number(handoff))
      if (handoff) {
        const button = page.locator(action)
        assert.match(await button.innerText(),/new linked chat/)
        assert.equal(await button.getAttribute('aria-disabled'), id.endsWith('--pinned-with-handoff') ? null : 'true')
      }
      if (/--(without-effort|pinned-with-handoff|pinned-handoff-unavailable)$/.test(id)) {
        assert.equal(await inputs.count(),0)
      } else {
        await page.locator(effort('high')).waitFor()
      }
      if (id.endsWith('--unknown-default')) {
        assert.ok(await page.getByRole('radio',{name:'Default',exact:true}).isChecked())
      }
      if (id.endsWith('--pinned-override')) assert.ok(await page.locator(effort('high')).isChecked())
    }
    await page.evaluate(() => document.fonts.ready)
    assert.equal(await page.locator('body.sb-show-errordisplay').count(),0)
    const png = await page.screenshot({path, animations:'disabled'})
    assert.deepEqual(errors,[])
    return png.toString('base64')
  } finally { page.off('pageerror',onError) }
}

// Keep install/build products out of the candidate. A temporary child of
// the reserved directory contains only this candidate's pre-build files.
export function nativeTests(dir: string, log: string, mode:'copy'|'built-replay' = 'copy') {
  const files = mode==='copy' ? readdirSync(dir) : []
  const copy = mode==='copy' ? mkdtempSync(join(dir,'.native-tests-')) : dir
  const stream = openSync(log,'w')
  const run = (cwd:string,command:string,...args:string[]) => {
    execFileSync(command,args,{
      cwd, stdio:['ignore',stream,stream],
      env:{...process.env, CI:'1', STORYBOOK_DISABLE_TELEMETRY:'1'},
    })
  }
  try {
    if (mode==='copy') {
      for (const file of files) cpSync(join(dir,file),join(copy,file),{recursive:true,verbatimSymlinks:true})
      run(copy,'bun','install','--frozen-lockfile','--ignore-scripts')
      run(copy,'bun','scripts/build.ts','--for','ui-kit,ui-sdk,ui-react','--jobs=2')
    } else run(copy,'bun','run','capture:fonts')
    const app = join(copy,'packages/ui-react')
    for (const test of ['smoke-composer','handoff-entry','handoff']) {
      run(app,'bun','test','./tests/render/' + test + '.test.tsx','--timeout','30000')
    }
    run(join(copy,'packages/ui-kit'),join(copy,'node_modules/.bin/vitest'),'run',
      '--project=storybook','--project=storybook-light',
      'stories/chrome/ModelPicker.stories.tsx','stories/conversation/ComposerTheme.stories.tsx')
  } finally {
    closeSync(stream)
    if (mode==='copy') rmSync(copy,{recursive:true,force:true})
  }
}
