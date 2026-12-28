import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { selectedPreview, type Foundations, type Replay } from '../sdk/explorer.ts'
import limits from './limits.json' with {type:'json'}

declare global {
  interface Window { __agenticFoundations(): Foundations }
}

type Settings = Pick<Replay,'selection'|'checkSelection'|'steps'> & {
  catalog?:{id:string;path:string}[]
  restore?:boolean
  width?:number
  height?:number
  theme?:string
  touch?:boolean
  foundations?:boolean
}

// Only record control categories. The page's text, names and input values
// are never part of a coverage suggestion.
const CONTROL_ENTRIES: [string, string][] = [
  ['text', 'textarea,input:not([type]),input[type=text],input[type=search],[contenteditable=true]'],
  ['choice', 'select,input[type=radio],[role=listbox],[role=combobox],[role=option],[role=tab],[role=radio]'],
  ['toggle', 'input[type=checkbox],[aria-pressed],[role=switch],[role=checkbox]'],
  ['disclosure', 'details,[aria-expanded],[aria-haspopup],dialog,[role=dialog]'],
  ['form', 'form'],
  ['action', 'button,[role=button]'],
  ['table', 'table,[role=grid]'],
  ['navigation', 'nav,[role=navigation]'],
]
const CONTROL_NAMES = CONTROL_ENTRIES.map(([name]) => name)
const CONTROL_SELECTORS = CONTROL_ENTRIES.map(([, selector]) => selector)

async function controls(page: Page) {
  const flags = await page.evaluate(list => {
    const body = document.querySelector<HTMLIFrameElement>('iframe[data-design-histoire]')?.contentDocument ?? document
    return list.map(selector => !!body.querySelector(selector))
  }, CONTROL_SELECTORS).catch(() => [])
  return CONTROL_NAMES.filter((_,i) => flags?.[i] === true)
}

type RenderHooks = {
  register: (ctx: BrowserContext) => void
  unregister: (ctx: BrowserContext) => void
  aborted: () => boolean
  acquireBlank?: (width: number, height: number, theme: 'light' | 'dark' | undefined, touch: boolean) => Promise<{ context: BrowserContext; page: Page } | undefined>
  deferClose?: (ctx: BrowserContext) => void
}

async function render(
  browser: Browser,
  input: string,
  destination: string,
  settings: Settings,
  inspect = false,
  track?: RenderHooks,
) {
  if (track?.aborted()) throw new Error('Capture canceled')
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
  const touch = settings.touch === true
  const blank = await track?.acquireBlank?.(width, height, theme, touch)
  const context = blank?.context ?? await browser.newContext({
    viewport: {width, height}, colorScheme:theme, hasTouch:touch,
    serviceWorkers:'block', reducedMotion:'reduce',
  })
  track?.register(context)
  try {
    if (track?.aborted()) throw new Error('Capture canceled')
    const page = blank?.page ?? await context.newPage()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(15000)
    const response = await page.goto(url.href,{waitUntil:'domcontentloaded'})
    if (!response?.ok()) throw new Error('Preview did not load, HTTP ' + response?.status())
    let cachedFeatures: string[] | undefined
    let sbError = false
    const needsReplay = Boolean(replay.selection || replay.steps?.length || !Array.isArray(replay.steps))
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
      if (!needsReplay) {
        const check = await page.evaluate(async ({ selectors, wantControls }) => {
          const deadline = Date.now() + 15000
          const hasBody = () => !!document.body?.innerText.trim() ||
            !!document.querySelector('img,svg,video,canvas,input,textarea,select,iframe')
          if (!hasBody()) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => { obs.disconnect(); reject(new Error('Timed out waiting for preview content')) }, Math.max(1, deadline - Date.now()))
              const done = () => { clearTimeout(timer); obs.disconnect(); resolve() }
              const obs = new MutationObserver(() => { if (hasBody()) done() })
              obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true })
              if (hasBody()) done()
            })
          }
          if (document.fonts.status !== 'loaded') {
            await Promise.race([
              document.fonts.ready,
              new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for fonts')), Math.max(1, deadline - Date.now()))),
            ])
          }
          const pending = [...document.images].filter(el => el.loading !== 'lazy' && !el.complete)
          if (pending.length) {
            await Promise.race([
              Promise.all(pending.map(img => new Promise<void>(resolve => {
                if (img.complete) return resolve()
                img.addEventListener('load', () => resolve(), { once: true })
                img.addEventListener('error', () => resolve(), { once: true })
              }))),
              new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for images')), Math.max(1, deadline - Date.now()))),
            ])
          }
          const err = document.body.classList.contains('sb-show-errordisplay')
          let flags: boolean[] | undefined
          if (wantControls) {
            const body = document.querySelector<HTMLIFrameElement>('iframe[data-design-histoire]')?.contentDocument ?? document
            flags = selectors.map(selector => !!body.querySelector(selector))
          }
          return { err, flags }
        }, { selectors: CONTROL_SELECTORS, wantControls: inspect })
        sbError = check.err
        if (check.flags) cachedFeatures = CONTROL_NAMES.filter((_,i) => check.flags?.[i] === true)
      } else {
        const hasBody = await page.evaluate(() => !!document.body.innerText.trim() ||
          !!document.querySelector('img,svg,video,canvas,input,textarea,select,iframe'))
        if (!hasBody) {
          await page.waitForFunction(() => !!document.body.innerText.trim() ||
            !!document.querySelector('img,svg,video,canvas,input,textarea,select,iframe'))
        }
        // Replays operate on existing controls. A script-triggered navigation
        // cannot stand in for the authorized local preview.
        await page.route('**/*',route => route.request().isNavigationRequest() ? route.abort() : route.continue())
        const result = await page.evaluate(request=>window.__agenticReplay(request),replay)
        if (result !== true) throw new Error('Could not replay preview · ' + result)
        const post = await page.evaluate(() => ({
          ready: document.fonts.status === 'loaded' &&
            [...document.images].every(el => el.loading === 'lazy' || el.complete),
          err: document.body.classList.contains('sb-show-errordisplay'),
        }))
        if (!post.ready) {
          await page.waitForFunction(() => document.fonts.status === 'loaded' &&
            [...document.images].every(el => el.loading === 'lazy' || el.complete))
          sbError = await page.evaluate(() => document.body.classList.contains('sb-show-errordisplay'))
        } else {
          sbError = post.err
        }
      }
    } catch (error) {
      throw new Error('The preview did not finish rendering. ' + (errors[0] ?? String(error)))
    }
    if (errors.length) throw new Error('The preview raised an error. ' + errors[0])
    if (sbError) throw new Error('Storybook reported a render error')
    if (settings.foundations) {
      const data = await page.evaluate(() => window.__agenticFoundations())
      await writeFile(destination,JSON.stringify(data))
    } else {
      await page.screenshot({path:destination,animations:'disabled'})
    }
    return {url:url.href, features:inspect ? (cachedFeatures ?? await controls(page)) : undefined}
  } finally {
    track?.unregister(context)
    if (track?.deferClose) track.deferClose(context)
    else await context.close().catch(() => {})
  }
}

type Job = {url:string; settings:Settings; inspect?:boolean}
async function batch(
  browser: Browser,
  folder: string,
  jobs: Job[],
  track?: RenderHooks,
) {
  if (!Array.isArray(jobs) || !jobs.length || jobs.length > 32) throw new Error('Expected 1 to 32 captures')
  const results = new Array<Awaited<ReturnType<typeof render>>>(jobs.length)
  let next = 0
  async function worker() {
    while (next < jobs.length) {
      if (track?.aborted()) throw new Error('Capture canceled')
      const index = next++
      const job = jobs[index]
      try {
        results[index] = await render(browser, job.url, join(folder,index+'.png'), job.settings, job.inspect, track)
      } catch (reason) {
        throw new Error('Capture ' + (index+1) + ' failed. ' + String(reason))
      }
    }
  }
  // Serialize very large screenshots to limit peak memory.
  const large = jobs.some(({settings:s}) =>
    (s.width ?? s.selection?.width ?? 390)*(s.height ?? s.selection?.height ?? 640) > 4_000_000)
  await Promise.all(Array.from({length:Math.min(large ? 1 : 4,jobs.length)}, worker))
  return results
}

// Persistent capture daemon: keeps one Chromium process warm while still
// isolating every capture in a fresh BrowserContext. Exits cleanly on EOF or idle.
async function daemon() {
  const browser = await chromium.launch()
  let closing = false
  let inFlight = 0
  const contexts = new Map<string, Set<BrowserContext>>()
  const canceled = new Set<string>()
  const closingContexts = new Set<Promise<void>>()
  const spares: Array<{ context: BrowserContext; page: Page }> = []
  const maxSpares = 2
  let refilling = false
  const idleMs = 120_000
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const refillSpares = () => {
    if (closing || refilling || inFlight > 0 || spares.length >= maxSpares) return
    refilling = true
    void (async () => {
      try {
        while (!closing && inFlight === 0 && spares.length < maxSpares) {
          const context = await browser.newContext({
            viewport: { width: 390, height: 640 },
            serviceWorkers: 'block',
            reducedMotion: 'reduce',
          })
          try {
            const page = await context.newPage()
            if (closing) {
              await context.close().catch(() => {})
              break
            }
            spares.push({ context, page })
          } catch {
            await context.close().catch(() => {})
            break
          }
        }
      } catch {
      } finally {
        refilling = false
      }
    })()
  }

  const acquireBlank = async (
    width: number,
    height: number,
    theme: 'light' | 'dark' | undefined,
    touch: boolean,
  ) => {
    if (touch || !spares.length) return undefined
    const spare = spares.pop()!
    try {
      if (width !== 390 || height !== 640) {
        await spare.page.setViewportSize({ width, height })
      }
      if (theme) {
        await spare.page.emulateMedia({ colorScheme: theme })
      }
      return spare
    } catch {
      await spare.context.close().catch(() => {})
      return undefined
    }
  }

  const deferClose = (ctx: BrowserContext) => {
    const p = ctx.close().catch(() => {}).finally(() => {
      closingContexts.delete(p)
      if (!closing && inFlight === 0) refillSpares()
    })
    closingContexts.add(p)
  }

  const reply = (msg: object) => {
    if (!process.stdout.writableEnded) process.stdout.write(JSON.stringify(msg) + '\n')
  }
  const shutdown = async () => {
    if (closing) return
    closing = true
    if (idleTimer) clearTimeout(idleTimer)
    while (spares.length) {
      const s = spares.pop()!
      await s.context.close().catch(() => {})
    }
    await Promise.all([...closingContexts])
    await browser.close().catch(() => {})
    process.exit(0)
  }
  process.stdout.on('error', () => void shutdown())
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    if (inFlight === 0 && !closing) {
      refillSpares()
      idleTimer = setTimeout(() => void shutdown(), idleMs)
      idleTimer.unref?.()
    }
  }
  browser.on('disconnected', () => {
    if (!closing) process.exit(1)
  })
  armIdle()

  // Bound concurrent capture requests so parallel preview builds stay within memory limits.
  let activeSlots = 0
  const maxSlots = 4
  const waitQueue: Array<() => void> = []
  const acquire = () => new Promise<void>(resolve => {
    if (activeSlots < maxSlots) { activeSlots++; resolve() }
    else waitQueue.push(resolve)
  })
  const release = () => {
    const next = waitQueue.shift()
    if (next) next()
    else activeSlots--
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('close', () => void shutdown())

  for await (const line of rl) {
    if (!line.trim()) continue
    let req: { id: string; op: string; targetId?: string; url?: string; destination?: string; folder?: string; settings?: Settings; jobs?: Job[]; inspect?: boolean }
    try { req = JSON.parse(line) } catch { continue }
    if (req.op === 'cancel' && req.targetId) {
      canceled.add(req.targetId)
      for (const ctx of contexts.get(req.targetId) ?? []) void ctx.close().catch(() => {})
      continue
    }
    if (req.op === 'ping') {
      refillSpares()
      reply({ id: req.id, ok: true, result: 'pong' })
      continue
    }
    const id = req.id
    const owned = new Set<BrowserContext>()
    contexts.set(id, owned)
    const track: RenderHooks = {
      register: (ctx: BrowserContext) => owned.add(ctx),
      unregister: (ctx: BrowserContext) => owned.delete(ctx),
      aborted: () => canceled.has(id) || closing,
      acquireBlank,
      deferClose,
    }
    inFlight++
    if (idleTimer) clearTimeout(idleTimer)
    void (async () => {
      await acquire()
      try {
        let result: unknown
        if (req.op === 'batch') {
          result = await batch(browser, req.folder!, req.jobs!, track)
        } else if (req.op === 'render') {
          result = await render(browser, req.url!, req.destination!, req.settings ?? {}, req.inspect, track)
        } else {
          throw new Error('Unknown render operation: ' + req.op)
        }
        reply({ id, ok: true, result })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        reply({ id, ok: false, error: message })
      } finally {
        release()
        contexts.delete(id)
        canceled.delete(id)
        inFlight--
        armIdle()
      }
    })()
  }
}

const [input, destination, json = '{}'] = process.argv.slice(2)
if (input === '--daemon') {
  await daemon()
} else {
  if (!input || !destination) throw new Error('Usage: render.ts URL PNG [SETTINGS_JSON|-]')
  const settings = JSON.parse(json === '-' ? readFileSync(0,'utf8') : json) ?? {}
  const browser = await chromium.launch()
  const deadline = setTimeout(()=>void browser.close(), limits.capture * 1000)
  try {
    if (input === '--batch') {
      process.stdout.write(JSON.stringify(await batch(browser,destination,settings)))
    } else {
      const result = await render(browser,input,destination,settings)
      if (!settings.foundations) process.stdout.write(result.url)
    }
  } finally {
    clearTimeout(deadline)
    await browser.close()
  }
}
