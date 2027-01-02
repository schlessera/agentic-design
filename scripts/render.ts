import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright'
import { join } from 'node:path'
import { availableParallelism, totalmem } from 'node:os'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { selectedPreview, type Foundations, type Replay } from '../sdk/explorer.ts'
import limits from './limits.json' with {type:'json'}

export const LAUNCH_ARGS = [
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-ipc-flooding-protection',
  '--disable-sync',
  '--metrics-recording-only',
  '--no-first-run',
  '--disable-default-apps',
  '--disable-component-update',
  '--disable-renderer-accessibility',
  '--no-pings',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-domain-reliability',
  '--disable-component-extensions-with-background-pages',
  '--disable-hang-monitor',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-frame-rate-limit',
  '--host-resolver-rules=MAP *.localhost 127.0.0.1',
  '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,PaintHolding,Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints',
]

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

type Spare = {
  context: BrowserContext
  page: Page
  cdp: CDPSession
  pageEnabled: boolean
  readyHarness?: boolean
  readyHarnessId?: string
  readyBinding?: boolean
  frameId?: string
  slot?: BrowserSlot
}

type BrowserSlot = {
  browser: Browser
  spares: Spare[]
  pendingSpares: Array<Promise<Spare | undefined>>
  active: Set<BrowserContext>
  acquiring: number
  activePixels: number
  acquiringPixels: number
  contextPixels: Map<BrowserContext, number>
}

type RenderHooks = {
  register: (ctx: BrowserContext, slot?: BrowserSlot, pixels?: number) => void
  unregister: (ctx: BrowserContext, slot?: BrowserSlot) => void
  aborted: () => boolean
  acquireBlank?: (width: number, height: number, theme: 'light' | 'dark' | undefined, touch: boolean) => Promise<Spare | undefined>
  pickBrowser?: (pixels?: number) => { slot: BrowserSlot; release: () => void }
  deferClose?: (ctx: BrowserContext, slot?: BrowserSlot) => void
}

type CheckResult = { status?: number; err?: boolean; flags?: boolean[]; foundations?: Foundations; replayError?: string }

let nextReadyId = 1

function formatCdpException(details?: { text?: string; exception?: { description?: string; value?: unknown } }): string {
  const raw = details?.exception?.description
    ?? (details?.exception?.value !== undefined ? String(details.exception.value) : undefined)
    ?? details?.text
    ?? 'Evaluation failed'
  return raw.split('\n')[0].replace(/^Error:\s*/, '')
}

async function navigateCdp(context: BrowserContext, cdp: CDPSession, href: string, timeoutMs = 15000): Promise<void> {
  let onDcl: (() => void) | undefined
  let onClose: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const dcl = new Promise<void>((resolve, reject) => {
      onDcl = () => resolve()
      onClose = () => reject(new Error('Capture canceled'))
      timer = setTimeout(() => reject(new Error('Timed out waiting for navigation')), timeoutMs)
      cdp.on('Page.domContentEventFired', onDcl)
      context.on('close', onClose)
    })
    dcl.catch(() => {})
    const nav = await cdp.send('Page.navigate', { url: href })
    if (nav.errorText) throw new Error('Preview did not load (' + nav.errorText + ')')
    await dcl
  } finally {
    if (timer) clearTimeout(timer)
    if (onDcl) cdp.off('Page.domContentEventFired', onDcl)
    if (onClose) context.off('close', onClose)
  }
}

async function evalCdp<T>(cdp: CDPSession, expression: string): Promise<T> {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (res.exceptionDetails) {
    const raw = res.exceptionDetails.exception?.description
      ?? res.exceptionDetails.text
      ?? 'Evaluation failed'
    throw new Error(raw.split('\n')[0].replace(/^Error:\s*/, ''))
  }
  return res.result.value as T
}

const FAST_CHECK_FN = `async function(opts) {
  const nav = performance.getEntriesByType('navigation')[0];
  const status = nav && typeof nav.responseStatus === 'number' ? nav.responseStatus : 200;
  if (status && (status < 200 || status >= 300)) return { status };
  const deadline = Date.now() + 15000;
  const isVisible = (el, win = window) => {
    if (!el) return false;
    const style = win.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const waitUntil = (pred, message, poll = false, target = document.documentElement, obsOpts = { childList: true, subtree: true, characterData: true, attributes: true }) => {
    if (pred()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        done = true;
        clearTimeout(timer);
        if (interval !== undefined) clearInterval(interval);
        obs.disconnect();
      };
      const tick = () => { if (!done && pred()) { cleanup(); resolve(); } };
      const timer = setTimeout(() => { if (!done) { cleanup(); reject(new Error(message)); } }, Math.max(1, deadline - Date.now()));
      const obs = new MutationObserver(tick);
      obs.observe(target || document.documentElement, obsOpts);
      const interval = poll ? setInterval(tick, 4) : undefined;
      tick();
    });
  };
  if (opts.isStorybook) {
    const sbRoot = document.getElementById('storybook-root');
    if (sbRoot) {
      await waitUntil(() => sbRoot.childElementCount > 0, 'Timed out waiting for Storybook root', false, sbRoot, { childList: true });
    } else {
      await waitUntil(() => !!document.querySelector('#storybook-root > *'), 'Timed out waiting for Storybook root');
    }
    if (opts.wantEffort) {
      await waitUntil(() => isVisible(document.querySelector('input[data-effort][value=high]')), 'Timed out waiting for effort control', true);
    }
    if (opts.wantPicker) {
      await waitUntil(
        () => isVisible(document.querySelector('[data-model-trigger][aria-expanded=true]')) &&
          isVisible(document.querySelector('button[data-locked-action]')),
        'Timed out waiting for picker',
        true,
      );
    }
  } else if (opts.isHistoire) {
    await waitUntil(
      () => isVisible(document.querySelector('[data-histoire-runtime-content] .histoire-generic-render-story, .histoire-generic-render-story')),
      'Timed out waiting for Histoire story',
      true,
      document.body || document.documentElement,
      { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] },
    );
    if (opts.hasDesignArgs) {
      if (document.body?.getAttribute('data-design-controls') !== 'applied') {
        const st = document.querySelector('[role=status]');
        throw new Error(st?.innerText || 'Histoire controls were not applied');
      }
      await waitUntil(() => {
        const frame = document.querySelector('[data-design-histoire]');
        const doc = frame?.contentDocument;
        const win = frame?.contentWindow;
        return Boolean(doc && win && isVisible(doc.querySelector('.histoire-generic-render-story'), win));
      }, 'Timed out waiting for Histoire iframe story', true);
    }
  }
  if (opts.wantSimSettings) {
    await waitUntil(() => {
      if (opts.hasDesignArgs) {
        const frame = document.querySelector('[data-design-histoire]');
        const doc = frame?.contentDocument;
        const win = frame?.contentWindow;
        return Boolean(doc && win && isVisible(doc.querySelector('[data-design-simulation="settings"]'), win));
      }
      return isVisible(document.querySelector('[data-design-simulation="settings"]'));
    }, 'Timed out waiting for settings simulation', true);
  }
  const hasBody = () => !!document.querySelector('img,svg,video,canvas,input,textarea,select,iframe') ||
    (!!document.body?.textContent?.trim() && !!document.body.innerText.trim());
  if (!hasBody()) {
    await waitUntil(hasBody, 'Timed out waiting for preview content', false, document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
  }
  if (opts.preReplay) return { status };
  if (opts.replay) {
    const result = await window.__agenticReplay(opts.replay);
    if (result !== true) return { status, replayError: String(result) };
  }
  if (document.fonts.status !== 'loaded') {
    await Promise.race([
      document.fonts.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for fonts')), Math.max(1, deadline - Date.now()))),
    ]);
  }
  if (document.images.length) {
    const pending = [...document.images].filter(el => el.loading !== 'lazy' && !el.complete);
    if (pending.length) {
      await Promise.race([
        Promise.all(pending.map(img => new Promise(resolve => {
          if (img.complete) return resolve();
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => resolve(), { once: true });
        }))),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for images')), Math.max(1, deadline - Date.now()))),
      ]);
    }
  }
  if (opts.freezeAnimations) {
    const css = '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important;caret-color:transparent!important}';
    const inject = doc => {
      if (!doc) return;
      const anims = typeof doc.getAnimations === 'function' ? doc.getAnimations() : [];
      const activeEl = doc.activeElement;
      const focused = activeEl && activeEl !== doc.body && activeEl !== doc.documentElement;
      if (!anims.length && !focused) return;
      const style = doc.createElement('style');
      style.textContent = css;
      (doc.head || doc.documentElement)?.appendChild(style);
    };
    inject(document);
    if (opts.isHistoire) inject(document.querySelector('iframe[data-design-histoire]')?.contentDocument);
  }
  const err = document.body?.classList.contains('sb-show-errordisplay') ?? false;
  let flags;
  if (opts.wantControls) {
    const body = (opts.isHistoire && document.querySelector('iframe[data-design-histoire]')?.contentDocument) || document;
    flags = opts.selectors.map(selector => !!body.querySelector(selector));
  }
  let foundations;
  if (opts.wantFoundations && !err && typeof window.__agenticFoundations === 'function') {
    try { foundations = window.__agenticFoundations(); } catch {}
  }
  return { status, err, flags, foundations };
}`

const READY_HARNESS_SCRIPT = `(() => {
  if (window !== window.top) return;
  const MC = globalThis.MessageChannel;
  const stringify = JSON.stringify;
  const defaultSelectors = ${JSON.stringify(CONTROL_SELECTORS)};
  let started = false;
  const trigger = () => {
    const opts = globalThis.__dcOpts;
    if (!opts || started) return;
    started = true;
    if (opts.wantControls && !opts.selectors) opts.selectors = defaultSelectors;
    const emit = payload => {
      const fn = globalThis.__designReady;
      if (typeof fn === 'function') fn(stringify(payload));
    };
    const run = () => {
      const check = ${FAST_CHECK_FN};
      Promise.resolve(check(opts)).then(
        value => emit({ id: opts.id, ok: true, value }),
        err => emit({ id: opts.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
    };
    if (typeof MC === 'function') {
      const ch = new MC();
      ch.port1.onmessage = run;
      ch.port2.postMessage(0);
    } else {
      setTimeout(run, 0);
    }
  };
  const arm = () => {
    if (started || !globalThis.__dcOpts) return;
    if (document.readyState === 'loading') {
      window.addEventListener('DOMContentLoaded', trigger, { once: true });
      if (document.readyState !== 'loading') trigger();
    } else {
      trigger();
    }
  };
  globalThis.__dcArm = arm;
  arm();
})();`

async function navigateAndCheckReady(
  context: BrowserContext,
  cdp: CDPSession,
  href: string,
  opts: Record<string, unknown>,
  setupOps: Promise<unknown>[],
  cdpErrors: string[],
  navTimeoutMs = 15000,
): Promise<{ ok: true; value: CheckResult } | { ok: false; error: string }> {
  const id = nextReadyId++
  let onBinding: ((ev: { name: string; payload: string }) => void) | undefined
  let onException: ((ev: { exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } } }) => void) | undefined
  let onDcl: (() => void) | undefined
  let onClose: (() => void) | undefined
  let navTimer: ReturnType<typeof setTimeout> | undefined
  let readyTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const ready = new Promise<{ ok: true; value: CheckResult } | { ok: false; error: string }>((resolve, reject) => {
      onException = ev => {
        cdpErrors.push(formatCdpException(ev.exceptionDetails))
      }
      onBinding = ev => {
        if (ev.name !== '__designReady') return
        try {
          const msg = JSON.parse(ev.payload)
          if (msg && msg.id === id) {
            if (msg.ok) resolve({ ok: true, value: msg.value as CheckResult })
            else resolve({ ok: false, error: String(msg.error ?? 'Evaluation failed') })
          }
        } catch {}
      }
      onDcl = () => {
        if (navTimer) { clearTimeout(navTimer); navTimer = undefined }
        if (!readyTimer) {
          readyTimer = setTimeout(() => resolve({ ok: false, error: 'Timed out waiting for preview' }), navTimeoutMs + 5000)
        }
      }
      onClose = () => reject(new Error('Capture canceled'))
      navTimer = setTimeout(() => reject(new Error('Timed out waiting for navigation')), navTimeoutMs)
      cdp.on('Runtime.exceptionThrown', onException)
      cdp.on('Runtime.bindingCalled', onBinding)
      cdp.on('Page.domContentEventFired', onDcl)
      context.on('close', onClose)
    })
    ready.catch(() => {})
    const optsScript = `globalThis.__dcOpts=${JSON.stringify({ ...opts, id })};globalThis.__dcArm?.();`
    const navRes = await Promise.all([
      ...setupOps,
      cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: optsScript }),
      cdp.send('Page.navigate', { url: href }),
    ])
    const nav = navRes[navRes.length - 1] as { errorText?: string }
    if (nav.errorText) throw new Error('Preview did not load (' + nav.errorText + ')')
    return await ready
  } finally {
    if (navTimer) clearTimeout(navTimer)
    if (readyTimer) clearTimeout(readyTimer)
    if (onBinding) cdp.off('Runtime.bindingCalled', onBinding)
    if (onException) cdp.off('Runtime.exceptionThrown', onException)
    if (onDcl) cdp.off('Page.domContentEventFired', onDcl)
    if (onClose) context.off('close', onClose)
  }
}

const REPLAY_POST_FN = `async function(opts) {
  const result = await window.__agenticReplay(opts.replay);
  if (result !== true) return { replayError: String(result) };
  const deadline = Date.now() + 15000;
  if (document.fonts.status !== 'loaded') {
    await Promise.race([
      document.fonts.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for fonts')), Math.max(1, deadline - Date.now()))),
    ]);
  }
  if (document.images.length) {
    const pending = [...document.images].filter(el => el.loading !== 'lazy' && !el.complete);
    if (pending.length) {
      await Promise.race([
        Promise.all(pending.map(img => new Promise(resolve => {
          if (img.complete) return resolve();
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => resolve(), { once: true });
        }))),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for images')), Math.max(1, deadline - Date.now()))),
      ]);
    }
  }
  if (opts.freezeAnimations) {
    const css = '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important;caret-color:transparent!important}';
    const inject = doc => {
      if (!doc) return;
      const anims = typeof doc.getAnimations === 'function' ? doc.getAnimations() : [];
      const activeEl = doc.activeElement;
      const focused = activeEl && activeEl !== doc.body && activeEl !== doc.documentElement;
      if (!anims.length && !focused) return;
      const style = doc.createElement('style');
      style.textContent = css;
      (doc.head || doc.documentElement)?.appendChild(style);
    };
    inject(document);
    if (opts.isHistoire) inject(document.querySelector('iframe[data-design-histoire]')?.contentDocument);
  }
  const err = document.body?.classList.contains('sb-show-errordisplay') ?? false;
  let flags;
  if (opts.wantControls) {
    const body = (opts.isHistoire && document.querySelector('iframe[data-design-histoire]')?.contentDocument) || document;
    flags = opts.selectors.map(selector => !!body.querySelector(selector));
  }
  let foundations;
  if (opts.wantFoundations && !err && typeof window.__agenticFoundations === 'function') {
    try { foundations = window.__agenticFoundations(); } catch {}
  }
  return { err, flags, foundations };
}`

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
  const picked = blank ? undefined : track?.pickBrowser?.(width * height)
  const slot = blank?.slot ?? picked?.slot
  const targetBrowser = slot?.browser ?? browser
  let context: BrowserContext
  try {
    context = blank?.context ?? await targetBrowser.newContext({
      viewport: {width, height}, colorScheme:theme, hasTouch:touch,
      serviceWorkers:'block', reducedMotion:'reduce',
    })
    track?.register(context, slot, width * height)
  } finally {
    picked?.release()
  }
  let cdp: CDPSession | undefined
  let onReplayPaused: ((event: { requestId: string }) => void) | undefined
  try {
    if (track?.aborted()) throw new Error('Capture canceled')
    const page = blank?.page ?? await context.newPage()
    const session = blank?.cdp ?? await context.newCDPSession(page)
    cdp = session
    const errors: string[] = []
    const cdpErrors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    let cachedFeatures: string[] | undefined
    let sbError = false
    const needsReplay = Boolean(replay.selection || replay.steps?.length || !Array.isArray(replay.steps))
    const isStorybook = url.pathname === '/iframe.html'
    const isHistoire = url.pathname === '/__sandbox.html' || url.pathname === '/__design-controls.html'
    const wantEffort = isStorybook && Boolean(url.searchParams.get('id')?.includes('temporary-handoff-with-effort'))
    const wantPicker = isStorybook && url.searchParams.get('designOpen') === 'picker'
    const hasDesignArgs = url.searchParams.has('designArgs')
    const wantSimSettings = url.searchParams.get('designSimulation') === 'settings'
    const freezeAnimations = !settings.foundations
    const emulateOps = () => {
      if (!blank) return [] as Promise<unknown>[]
      const ops: Promise<unknown>[] = []
      if (width !== 390 || height !== 640) {
        ops.push(session.send('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        }))
      }
      // Blank spares already have colorScheme: 'light' and reducedMotion: 'reduce'.
      if (theme === 'dark') {
        ops.push(session.send('Emulation.setEmulatedMedia', {
          features: [
            { name: 'prefers-color-scheme', value: 'dark' },
            { name: 'prefers-reduced-motion', value: 'reduce' },
          ],
        }))
      }
      return ops
    }
    const setup = emulateOps()
    const combinedReplay = needsReplay && !isHistoire
    let check: CheckResult
    if (!needsReplay && blank?.readyHarness) {
      // Pre-installed readiness harness fast path: pipeline tiny per-capture
      // options + emulation + navigation and await Runtime.bindingCalled
      // (__designReady), eliminating the DCL -> Node -> Runtime.evaluate IPC
      // round-trip and V8 re-compile.
      const readyRes = await navigateAndCheckReady(
        context,
        cdp,
        url.href,
        {
          isStorybook, isHistoire, wantEffort, wantPicker, hasDesignArgs, wantSimSettings,
          preReplay: false,
          wantControls: inspect,
          freezeAnimations,
          wantFoundations: Boolean(settings.foundations),
        },
        setup,
        cdpErrors,
      )
      if (!readyRes.ok) {
        throw new Error('The preview did not finish rendering. ' + (errors[0] ?? cdpErrors[0] ?? 'Error: ' + readyRes.error))
      }
      check = readyRes.value
    } else {
      // Always await Page.enable before Page.navigate on fresh sessions so
      // fast local documents cannot fire DOMContentLoaded before InspectorPageAgent
      // is armed to emit Page.domContentEventFired.
      if (!blank?.pageEnabled) await cdp.send('Page.enable')
      // CDP executes commands in FIFO order on the session, so emulation
      // and navigation can be pipelined without extra round-trip waits.
      if (setup.length) {
        await Promise.all([...setup, navigateCdp(context, cdp, url.href)])
      } else {
        await navigateCdp(context, cdp, url.href)
      }
      try {
        if (combinedReplay) {
          // Non-Histoire previews load no new documents after DOMContentLoaded, so
          // Fetch.enable and the combined readiness + replay + post-check evaluation
          // pipeline in strict CDP FIFO order in a single Runtime.evaluate round-trip.
          const activeCdp = cdp
          onReplayPaused = ({ requestId }: { requestId: string }) => {
            void activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {})
          }
          activeCdp.on('Fetch.requestPaused', onReplayPaused)
          const [, evaluated] = await Promise.all([
            activeCdp.send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] }),
            evalCdp<CheckResult>(
              activeCdp,
              `(${FAST_CHECK_FN})(${JSON.stringify({
                isStorybook, isHistoire, wantEffort, wantPicker, hasDesignArgs, wantSimSettings,
                preReplay: false,
                replay,
                selectors: CONTROL_SELECTORS,
                wantControls: inspect,
                freezeAnimations,
                wantFoundations: Boolean(settings.foundations),
              })})`,
            ),
          ])
          check = evaluated
        } else {
          check = await evalCdp(
            cdp,
            `(${FAST_CHECK_FN})(${JSON.stringify({
              isStorybook, isHistoire, wantEffort, wantPicker, hasDesignArgs, wantSimSettings,
              preReplay: needsReplay,
              selectors: needsReplay ? [] : CONTROL_SELECTORS,
              wantControls: !needsReplay && inspect,
              freezeAnimations: !needsReplay && freezeAnimations,
              wantFoundations: !needsReplay && Boolean(settings.foundations),
            })})`,
          )
        }
      } catch (error) {
        throw new Error('The preview did not finish rendering. ' + (errors[0] ?? String(error)))
      }
    }
    if (check.status && (check.status < 200 || check.status >= 300)) {
      throw new Error('Preview did not load, HTTP ' + check.status)
    }
    let foundations = check.foundations
    if (!needsReplay || combinedReplay) {
      if (check.replayError !== undefined) {
        throw new Error('The preview did not finish rendering. ' + (errors[0] ?? cdpErrors[0] ?? 'Error: Could not replay preview · ' + check.replayError))
      }
      sbError = Boolean(check.err)
      if (check.flags) cachedFeatures = CONTROL_NAMES.filter((_,i) => check.flags?.[i] === true)
    } else {
      const activeCdp = cdp
      onReplayPaused = ({ requestId }: { requestId: string }) => {
        void activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {})
      }
      activeCdp.on('Fetch.requestPaused', onReplayPaused)
      try {
        // Replays operate on existing controls. A script-triggered navigation
        // cannot stand in for the authorized local preview. CDP executes
        // commands in FIFO order on the session, so Fetch.enable takes effect
        // before Runtime.evaluate begins, and stays active through screenshot
        // until the disposable context is closed.
        const [, post] = await Promise.all([
          activeCdp.send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] }),
          evalCdp<{ err?: boolean; flags?: boolean[]; foundations?: Foundations; replayError?: string }>(
            activeCdp,
            `(${REPLAY_POST_FN})(${JSON.stringify({
              replay,
              isHistoire,
              selectors: CONTROL_SELECTORS,
              wantControls: inspect,
              freezeAnimations,
              wantFoundations: Boolean(settings.foundations),
            })})`,
          ),
        ])
        if (post.replayError !== undefined) throw new Error('Could not replay preview · ' + post.replayError)
        sbError = Boolean(post.err)
        if (post.flags) cachedFeatures = CONTROL_NAMES.filter((_,i) => post.flags?.[i] === true)
        foundations = post.foundations
      } catch (error) {
        throw new Error('The preview did not finish rendering. ' + (errors[0] ?? String(error)))
      }
    }
    const firstError = errors[0] ?? cdpErrors[0]
    if (firstError) throw new Error('The preview raised an error. ' + firstError)
    if (sbError) throw new Error('Storybook reported a render error')
    if (settings.foundations) {
      const data = foundations ?? await evalCdp<Foundations>(cdp, 'window.__agenticFoundations()')
      await writeFile(destination,JSON.stringify(data))
    } else {
      const optimizeForSpeed = width * height <= 4_000_000
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed })
      const pngBuf = Buffer.from(data, 'base64')
      if (pngBuf.length <= 512 * 1024) writeFileSync(destination, pngBuf)
      else await writeFile(destination, pngBuf)
    }
    return {url:url.href, features:inspect ? cachedFeatures : undefined}
  } finally {
    if (onReplayPaused && cdp) cdp.off('Fetch.requestPaused', onReplayPaused)
    track?.unregister(context, slot)
    if (track?.deferClose) track.deferClose(context, slot)
    else await context.close().catch(() => {})
  }
}

type Job = {url:string; settings:Settings; inspect?:boolean; index?:number}
async function batch(
  browser: Browser,
  folder: string,
  jobs: Job[],
  track?: RenderHooks,
) {
  if (!Array.isArray(jobs) || !jobs.length || jobs.length > 32) throw new Error('Expected 1 to 32 captures')
  const results = new Array<Awaited<ReturnType<typeof render>>>(jobs.length)
  // Schedule largest viewports first (LPT) so expensive full-desktop captures
  // never tail the batch, while preserving exact original output indices.
  const area = (job: Job) =>
    (job.settings.width ?? job.settings.selection?.width ?? 390) *
    (job.settings.height ?? job.settings.selection?.height ?? 640)
  const order = jobs.map((_, i) => i).sort((a, b) => area(jobs[b]) - area(jobs[a]) || a - b)
  let next = 0
  async function worker() {
    while (next < order.length) {
      if (track?.aborted()) throw new Error('Capture canceled')
      const index = order[next++]
      const job = jobs[index]
      try {
        results[index] = await render(browser, job.url, join(folder,index+'.png'), job.settings, job.inspect, track)
      } catch (reason) {
        throw new Error('Capture ' + ((job.index ?? index) + 1) + ' failed. ' + String(reason))
      }
    }
  }
  // Serialize very large screenshots to limit peak memory.
  const large = jobs.some(({settings:s}) =>
    (s.width ?? s.selection?.width ?? 390)*(s.height ?? s.selection?.height ?? 640) > 4_000_000)
  await Promise.all(Array.from({length:Math.min(large ? 2 : 8,jobs.length)}, worker))
  return results
}

// Persistent capture daemon: keeps warm Chromium headless-shell workers while still
// isolating every capture in a fresh BrowserContext. Exits cleanly on EOF or idle.
async function daemon() {
  const primary = await chromium.launch({ args: LAUNCH_ARGS })
  let closing = false
  let inFlight = 0
  const contexts = new Map<string, Set<BrowserContext>>()
  const canceled = new Set<string>()
  const closingContexts = new Set<Promise<void>>()
  const makeSlot = (browser: Browser): BrowserSlot => ({
    browser,
    spares: [],
    pendingSpares: [],
    active: new Set(),
    acquiring: 0,
    activePixels: 0,
    acquiringPixels: 0,
    contextPixels: new Map(),
  })
  const primarySlot = makeSlot(primary)
  const slots: BrowserSlot[] = [primarySlot]
  const ramCap = Math.max(2, Math.floor(totalmem() / (2 * 1024 ** 3)))
  const maxWorkers = Math.min(4, ramCap, Math.max(2, Math.floor(availableParallelism() / 2)))
  const extraLaunching: Array<Promise<Browser | undefined>> = []
  let launchedTarget = 1
  const idleMs = 120_000
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let scaleTimer: ReturnType<typeof setTimeout> | undefined
  let topUpTimer: ReturnType<typeof setTimeout> | undefined
  let refillScheduled = false

  const immediateRefillTarget = 1
  const maxSparesFor = (slot: BrowserSlot) => (slot === primarySlot ? 3 : 2)
  const maxTotalPerSlot = () => 6

  const scaleTo = (desired: number) => {
    if (scaleTimer) { clearTimeout(scaleTimer); scaleTimer = undefined }
    const target = Math.min(maxWorkers, desired)
    if (target <= launchedTarget || closing) return
    const toLaunch = target - launchedTarget
    launchedTarget = target
    scheduleRefill()
    for (let i = 0; i < toLaunch; i++) {
      extraLaunching.push(chromium.launch({ args: LAUNCH_ARGS }).then(extra => {
        if (closing) {
          void extra.close().catch(() => {})
          return undefined
        }
        const extraSlot = makeSlot(extra)
        slots.push(extraSlot)
        extra.on('disconnected', () => {
          const idx = slots.indexOf(extraSlot)
          if (idx !== -1) slots.splice(idx, 1)
        })
        refillSlot(extraSlot, maxSparesFor(extraSlot), false)
        return extra
      }).catch(() => undefined))
    }
  }

  const scheduleScale = () => {
    if (inFlight !== 0 || closing || launchedTarget >= maxWorkers || scaleTimer) return
    scaleTimer = setTimeout(() => {
      scaleTimer = undefined
      if (!closing && inFlight === 0) scaleTo(maxWorkers)
    }, 150)
    scaleTimer.unref?.()
  }

  const createSpare = (slot: BrowserSlot): Promise<Spare | undefined> => {
    const p: Promise<Spare | undefined> = (async () => {
      try {
        const context = await slot.browser.newContext({
          viewport: { width: 390, height: 640 },
          colorScheme: 'light',
          serviceWorkers: 'block',
          acceptDownloads: false,
          reducedMotion: 'reduce',
        })
        try {
          const page = await context.newPage()
          const cdp = await context.newCDPSession(page)
          const [, { frameTree }, , , { identifier: readyHarnessId }] = await Promise.all([
            cdp.send('Page.enable'),
            cdp.send('Page.getFrameTree'),
            cdp.send('Runtime.enable'),
            cdp.send('Runtime.addBinding', { name: '__designReady' }),
            cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: READY_HARNESS_SCRIPT }),
          ])
          if (closing || !slots.includes(slot)) {
            await context.close().catch(() => {})
            return undefined
          }
          return {
            context,
            page,
            cdp,
            pageEnabled: true,
            readyHarness: true,
            readyHarnessId,
            readyBinding: true,
            frameId: frameTree.frame.id,
            slot,
          }
        } catch {
          await context.close().catch(() => {})
          return undefined
        }
      } catch {
        return undefined
      }
    })()
    slot.pendingSpares.push(p)
    void p.then(spare => {
      const idx = slot.pendingSpares.indexOf(p)
      if (idx !== -1) {
        slot.pendingSpares.splice(idx, 1)
        if (spare) {
          if (closing || !slots.includes(slot)) void spare.context.close().catch(() => {})
          else slot.spares.push(spare)
        }
      }
    })
    return p
  }

  const refillSlot = (slot: BrowserSlot, target = maxSparesFor(slot), onlyWhenEmpty = false) => {
    if (closing || inFlight > 0 || !slots.includes(slot)) return
    const busy = slot.active.size + slot.acquiring
    // Never contend with active captures or in-flight batch/export work; refill
    // immediately only when a slot is empty, and top up smoothly once idle.
    if (busy > 0) return
    const existing = slot.spares.length + slot.pendingSpares.length
    if (onlyWhenEmpty && existing > 0) return
    const live = busy + existing
    const budget = Math.min(
      target - existing,
      maxTotalPerSlot() - live,
    )
    for (let i = 0; i < budget; i++) {
      createSpare(slot)
    }
  }

  const refillAll = (target?: number, onlyWhenEmpty = false) => {
    for (const slot of slots) refillSlot(slot, target ?? maxSparesFor(slot), onlyWhenEmpty)
  }

  const scheduleTopUp = () => {
    if (closing || inFlight > 0 || topUpTimer) return
    if (!slots.some(s => s.spares.length + s.pendingSpares.length < maxSparesFor(s))) return
    topUpTimer = setTimeout(() => {
      topUpTimer = undefined
      if (!closing && inFlight === 0) refillAll(undefined, false)
    }, 100)
    topUpTimer.unref?.()
  }

  const scheduleRefill = () => {
    if (closing || inFlight > 0 || refillScheduled) return
    refillScheduled = true
    setImmediate(() => {
      refillScheduled = false
      refillAll(immediateRefillTarget, true)
      scheduleTopUp()
    })
  }

  const pickBrowser = (pixels = 0): { slot: BrowserSlot; release: () => void } => {
    let best = slots[0]
    let bestLoad = best.active.size + best.acquiring
    let bestPx = best.activePixels + best.acquiringPixels
    for (let i = 1; i < slots.length; i++) {
      const candidate = slots[i]
      const load = candidate.active.size + candidate.acquiring
      const px = candidate.activePixels + candidate.acquiringPixels
      if (load < bestLoad || (load === bestLoad && px < bestPx)) {
        best = candidate
        bestLoad = load
        bestPx = px
      }
    }
    const px = Math.max(0, pixels)
    best.acquiring++
    best.acquiringPixels += px
    let released = false
    return {
      slot: best,
      release: () => {
        if (released) return
        released = true
        best.acquiring--
        best.acquiringPixels -= px
      },
    }
  }

  const acquireBlank = async (
    width: number,
    height: number,
    _theme: 'light' | 'dark' | undefined,
    touch: boolean,
  ) => {
    if (touch) return undefined
    // Pick the least-loaded browser slot with a ready spare; break ties by
    // active pixel area so concurrent large and small viewports balance evenly
    // across browsers, while idle sequential captures stay cache-warm on slot 0.
    let chosen: BrowserSlot | undefined
    let bestLoad = Infinity
    let bestPx = Infinity
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i]
      if (s.spares.length > 0) {
        const load = s.active.size + s.acquiring
        const px = s.activePixels + s.acquiringPixels
        if (load < bestLoad || (load === bestLoad && px < bestPx)) {
          chosen = s
          bestLoad = load
          bestPx = px
        }
      }
    }
    if (!chosen) {
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]
        if (s.pendingSpares.length > 0) {
          const load = s.active.size + s.acquiring
          const px = s.activePixels + s.acquiringPixels
          if (load < bestLoad || (load === bestLoad && px < bestPx)) {
            chosen = s
            bestLoad = load
            bestPx = px
          }
        }
      }
    }
    if (!chosen) return undefined
    const px = Math.max(0, width * height)
    chosen.acquiring++
    chosen.acquiringPixels += px
    try {
      let spare: Spare | undefined = chosen.spares.pop()
      if (!spare && chosen.pendingSpares.length) {
        const pending = chosen.pendingSpares.shift()!
        spare = await pending
      }
      if (spare) {
        // Reserve slot load synchronously before returning so concurrent
        // captures in the same turn spread across all browser workers.
        chosen.active.add(spare.context)
        if (px > 0) {
          chosen.contextPixels.set(spare.context, px)
          chosen.activePixels += px
        }
      }
      return spare
    } finally {
      chosen.acquiring--
      chosen.acquiringPixels -= px
    }
  }

  const deferClose = (ctx: BrowserContext, slot?: BrowserSlot) => {
    const p = ctx.close().catch(() => {}).finally(() => {
      closingContexts.delete(p)
      if (!closing) {
        if (slot) {
          refillSlot(slot, immediateRefillTarget, true)
          scheduleTopUp()
        } else {
          scheduleRefill()
        }
      }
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
    if (scaleTimer) { clearTimeout(scaleTimer); scaleTimer = undefined }
    if (topUpTimer) { clearTimeout(topUpTimer); topUpTimer = undefined }
    for (const launching of extraLaunching) {
      const extra = await launching.catch(() => undefined)
      if (extra && !slots.some(s => s.browser === extra)) {
        await extra.close().catch(() => {})
      }
    }
    for (const slot of slots) {
      const inflight = slot.pendingSpares.splice(0)
      const settled = await Promise.all(inflight)
      for (const s of settled) {
        if (s) await s.context.close().catch(() => {})
      }
      while (slot.spares.length) {
        const s = slot.spares.pop()!
        await s.context.close().catch(() => {})
      }
    }
    await Promise.all([...closingContexts])
    await Promise.all(slots.map(s => s.browser.close().catch(() => {})))
    process.exit(0)
  }
  process.stdout.on('error', () => void shutdown())
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    if (inFlight === 0 && !closing) {
      scheduleRefill()
      idleTimer = setTimeout(() => void shutdown(), idleMs)
      idleTimer.unref?.()
    }
  }
  primary.on('disconnected', () => {
    if (!closing) process.exit(1)
  })
  // Pre-fill spare contexts on the primary browser immediately. Extra browser
  // workers spin up lazily on the first batch or after the first render so cold
  // npm install + Vite builds never contend with 7 Chromium launches.
  refillSlot(primarySlot)
  armIdle()

  // Bound concurrent capture requests so parallel preview builds stay within memory limits.
  let activeSlots = 0
  const maxSlots = 8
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

  type RunPortable = (browsers: Browser[], request: unknown, hooks?: {
    acquireBlank?: (width: number, height: number, theme: 'light' | 'dark' | undefined, touch: boolean) => Promise<Spare | undefined>
    deferClose?: (ctx: BrowserContext, slot?: BrowserSlot) => void
    register?: (ctx: BrowserContext, slot?: BrowserSlot, pixels?: number) => void
    unregister?: (ctx: BrowserContext, slot?: BrowserSlot) => void
  }) => Promise<unknown>
  // Warm up portable.ts import asynchronously in the background so the first
  // artifact.export / archive.import pays zero TypeScript-strip import latency.
  let runPortablePromise: Promise<RunPortable> | undefined = import('./portable.ts')
    .then(mod => mod.runPortable as RunPortable)
  runPortablePromise.catch(() => { runPortablePromise = undefined })

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('close', () => void shutdown())

  for await (const line of rl) {
    if (!line.trim()) continue
    let req: { id: string; op: string; targetId?: string; url?: string; destination?: string; folder?: string; settings?: Settings; jobs?: Job[]; inspect?: boolean; request?: { tiles?: unknown[]; format?: string } }
    try { req = JSON.parse(line) } catch { continue }
    if (req.op === 'cancel' && req.targetId) {
      canceled.add(req.targetId)
      for (const ctx of contexts.get(req.targetId) ?? []) void ctx.close().catch(() => {})
      continue
    }
    if (req.op === 'ping') {
      refillAll()
      scheduleTopUp()
      reply({ id: req.id, ok: true, result: 'pong' })
      continue
    }
    // Only spin up extra browser workers eagerly before a multi-job request or
    // when another capture is already in flight. A single cold capture (e.g.
    // initial preview.build) runs uncontended on the primary browser, then
    // scales out to maxWorkers (up to 4) once replies flush.
    const batchLen = req.op === 'batch' ? (req.jobs?.length ?? 0) : 0
    const tileLen = req.op === 'portable' ? (req.request?.tiles?.length ?? 0) : 0
    const multiJob = batchLen > 1 || tileLen > 1 || (req.op === 'portable' && req.request?.format === 'inspect')
    if (multiJob || inFlight > 0) {
      scaleTo(maxWorkers)
    }
    const id = req.id
    const owned = new Set<BrowserContext>()
    contexts.set(id, owned)
    const track: RenderHooks = {
      register: (ctx: BrowserContext, slot?: BrowserSlot, pixels = 0) => {
        owned.add(ctx)
        if (slot && !slot.active.has(ctx)) {
          slot.active.add(ctx)
          if (pixels > 0) {
            slot.contextPixels.set(ctx, pixels)
            slot.activePixels += pixels
          }
        }
      },
      unregister: (ctx: BrowserContext, slot?: BrowserSlot) => {
        owned.delete(ctx)
        if (slot) {
          slot.active.delete(ctx)
          const px = slot.contextPixels.get(ctx)
          if (px) {
            slot.contextPixels.delete(ctx)
            slot.activePixels -= px
          }
        }
        scheduleRefill()
      },
      aborted: () => canceled.has(id) || closing,
      acquireBlank,
      pickBrowser,
      deferClose,
    }
    inFlight++
    if (idleTimer) clearTimeout(idleTimer)
    if (scaleTimer) { clearTimeout(scaleTimer); scaleTimer = undefined }
    if (topUpTimer) { clearTimeout(topUpTimer); topUpTimer = undefined }
    void (async () => {
      await acquire()
      try {
        let result: unknown
        if (req.op === 'batch') {
          result = await batch(primary, req.folder!, req.jobs!, track)
        } else if (req.op === 'render') {
          result = await render(primary, req.url!, req.destination!, req.settings ?? {}, req.inspect, track)
        } else if (req.op === 'portable') {
          runPortablePromise ??= import('./portable.ts').then(mod => mod.runPortable as RunPortable)
          const runPortable = await runPortablePromise
          result = await runPortable(slots.map(s => s.browser), req.request, {
            acquireBlank,
            deferClose,
            register: track.register,
            unregister: track.unregister,
          })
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
        scheduleScale()
        armIdle()
      }
    })()
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

async function main() {
  const [input, destination, json = '{}'] = process.argv.slice(2)
  if (input === '--daemon') {
    await daemon()
  } else {
    if (!input || !destination) throw new Error('Usage: render.ts URL PNG [SETTINGS_JSON|-]')
    const settings = JSON.parse(json === '-' ? readFileSync(0,'utf8') : json) ?? {}
    const browser = await chromium.launch({ args: LAUNCH_ARGS })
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
}

if (isMain) {
  main().catch(error => {
    console.error(error)
    process.exit(1)
  })
}
