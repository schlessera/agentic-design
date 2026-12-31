import { readFileSync, realpathSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright'
import { selectedPreview, type Replay } from '../sdk/explorer.ts'
import { LAUNCH_ARGS } from './render.ts'

declare global {
  interface Window { __agenticReplay(input: Replay): Promise<true | string> | true | string }
}

interface Tile extends Replay {
  site: string
  route: string
  label: string
  explorer?: string
  state?: boolean
  restore?: boolean
  catalog?: {id:string; path:string}[]
  width: number
  height: number
  contentWidth?: number
  theme: 'light' | 'dark' | 'system'
}
export interface Input {
  format: 'png' | 'pdf' | 'html' | 'inspect'
  tiles: Tile[]
  output: string
}
export interface PortableHooks {
  acquireBlank?: (
    width: number,
    height: number,
    theme: 'light' | 'dark' | undefined,
    touch: boolean,
  ) => Promise<{ context: BrowserContext; page: Page; cdp: CDPSession; slot?: unknown } | undefined>
  deferClose?: (ctx: BrowserContext, slot?: unknown) => void
  register?: (ctx: BrowserContext, slot?: unknown) => void
  unregister?: (ctx: BrowserContext, slot?: unknown) => void
}
type Capture = { data: string; width: number; height: number }

const BOARD_HTML = `<!doctype html><meta charset="utf-8"><style>
  *{box-sizing:border-box} @page{margin:0}
  body{margin:0;background:#f1f3f6;color:#172131;font:600 19px/1.35 system-ui,sans-serif}
  main{display:flex;align-items:flex-start;gap:24px;padding:24px;width:max-content}
  article{border:1px solid #d5d9de;background:white;overflow-wrap:anywhere}
  header{padding:14px 16px} small{display:block;color:#4b5461;font:14px/1.6 system-ui,sans-serif}
  img{display:block;border-top:1px solid #d5d9de;box-sizing:content-box}
</style>`

// Each render gets an empty browser context and a single static site. No
// service token, other preview origins, checkout or live network is available.
const origin = 'http://prototype.localhost'
const bridge = fileURLToPath(new URL('../adapters/explorers/bridge.js',import.meta.url))
let cachedBridgeBody: Buffer | undefined
const bridgeBody = () => (cachedBridgeBody ??= readFileSync(bridge))
const histoire = (url:URL) => ['/__sandbox.html', '/__design-controls.html'].includes(url.pathname)

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
}

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

type CachedAsset = { path: string; body: Buffer; contentType: string }
type AssetCache = Map<string, Promise<CachedAsset>>

function entry(tile: Tile) {
  const url = new URL(tile.route, origin)
  if (tile.selection) {
    const resolved = selectedPreview(url.href, tile.catalog ?? [], tile.selection)
    if (!resolved.url || resolved.warning) throw new Error(resolved.warning ?? 'No matching example')
    url.href = resolved.url
  }
  if (url.origin !== origin || url.username || url.password) throw new Error('Expected a local preview route')
  if (tile.theme !== 'system') url.searchParams.set('designTheme', tile.theme)
  if (tile.theme !== 'system' && url.pathname.endsWith('/iframe.html')) {
    const globals = (url.searchParams.get('globals') ?? '').split(';')
      .filter(value => value && !value.startsWith('theme:'))
    url.searchParams.set('globals', [...globals, 'theme:' + tile.theme].join(';'))
  }
  return url
}

// Keep theme selection without distributing the inspector or its message port.
function themeScript(theme: Tile['theme']) {
  if (theme === 'system') return ''
  return "document.addEventListener('DOMContentLoaded',()=>{const el=document.documentElement;" +
    "el.style.colorScheme=el.dataset.theme='" + theme + "';" +
    "if(['/__sandbox.html','/__design-story.html'].includes(location.pathname))el.classList.toggle('htw-dark'," + (theme === 'dark') + ')})'
}

async function navigateCdp(context: BrowserContext, cdp: CDPSession, href: string, timeoutMs = 10_000): Promise<void> {
  let onDcl: (() => void) | undefined
  let onClose: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const dcl = new Promise<void>((resolve, reject) => {
      onDcl = () => resolve()
      onClose = () => reject(new Error('Export canceled'))
      timer = setTimeout(() => reject(new Error('Timed out waiting for navigation')), timeoutMs)
      cdp.on('Page.domContentEventFired', onDcl)
      context.on('close', onClose)
    })
    dcl.catch(() => {})
    const nav = await cdp.send('Page.navigate', { url: href })
    if (nav.errorText) throw new Error('Cannot open ' + new URL(href).pathname)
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

const PORTABLE_CHECK_FN = `async function(opts) {
  const deadline = Date.now() + 10_000;
  const remaining = () => Math.max(1, deadline - Date.now());
  const isVisible = (el, win = window) => {
    if (!el) return false;
    const style = win.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const waitUntil = (pred, message, poll = false) => {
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
      const timer = setTimeout(() => { if (!done) { cleanup(); reject(new Error(message)); } }, remaining());
      const obs = new MutationObserver(tick);
      obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      const interval = poll ? setInterval(tick, 16) : undefined;
      tick();
    });
  };
  if (opts.checkExplorer) {
    if (opts.isStorybook && document.querySelector('#storybook-root')) {
      await waitUntil(() => !!document.querySelector('#storybook-root > *'), 'Timed out waiting for Storybook root');
      if (opts.wantPicker) {
        await waitUntil(() => isVisible(document.querySelector('[data-model-trigger][aria-expanded=true]')), 'Timed out waiting for picker', true);
      }
      if (document.body?.classList.contains('sb-show-errordisplay')) {
        throw new Error('Storybook failed to render this example');
      }
    } else if (opts.isHistoire) {
      await waitUntil(() => isVisible(document.querySelector('.histoire-generic-render-story')), 'Timed out waiting for Histoire story', true);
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
    if (opts.preReplayOnly) {
      return { visible: true, width: 0, needsBabel: false, links: [], w: 0, h: 0 };
    }
  }
  if (opts.replay) {
    const result = await window.__agenticReplay(opts.replay);
    if (result !== true) {
      return { visible: true, width: 0, needsBabel: false, links: [], w: 0, h: 0, replayError: String(result) };
    }
  }
  if (opts.waitLoad && document.readyState !== 'complete') {
    await Promise.race([
      new Promise(resolve => window.addEventListener('load', () => resolve(), { once: true })),
      new Promise(resolve => setTimeout(resolve, remaining())),
    ]);
  }
  if (opts.format === 'png' || opts.format === 'pdf') {
    const hasBody = () => !!document.body?.innerText.trim() ||
      !!document.querySelector('img,svg,video,canvas,input,textarea,select,iframe');
    if (!hasBody()) {
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; clearTimeout(t); obs.disconnect(); resolve(); } };
        const t = setTimeout(finish, remaining());
        const obs = new MutationObserver(() => { if (hasBody()) finish(); });
        obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
        if (hasBody()) finish();
      });
    }
  }
  if (document.fonts.status !== 'loaded') {
    await Promise.race([
      document.fonts.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for fonts')), remaining())),
    ]);
  }
  const nonLazy = Array.from(document.images).filter(img => img.loading !== 'lazy');
  const pending = nonLazy.filter(img => !img.complete);
  if (pending.length) {
    await Promise.race([
      Promise.all(pending.map(img => new Promise(resolve => {
        if (img.complete) return resolve();
        img.addEventListener('load', () => resolve(), { once: true });
        img.addEventListener('error', () => resolve(), { once: true });
      }))),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for images')), remaining())),
    ]);
  }
  if (nonLazy.length) {
    await Promise.all(nonLazy.map(img => img.decode().catch(() => undefined)));
  }
  if (opts.format === 'inspect') {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const visible = !!document.body.innerText.trim() || Array.from(document.body.querySelectorAll('*')).some(el => {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) return false;
      const style = getComputedStyle(el);
      return style.visibility === 'visible' && style.opacity !== '0' && (
        el.matches('img,svg,video,canvas,iframe,input,button') || style.backgroundImage !== 'none'
        || style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.borderTopWidth !== '0px');
    });
    const needsBabel = !!document.querySelector('script[type="text/babel"],script[type="text/jsx"]') && !('Babel' in window);
    const links = Array.from(document.querySelectorAll('a[href]'), a => a.href);
    return { visible, width: document.documentElement.scrollWidth, needsBabel, links, w: 0, h: 0 };
  }
  if (opts.format === 'png' || opts.format === 'pdf') {
    const css = '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important;caret-color:transparent!important}';
    const injectFreeze = doc => {
      if (!doc) return;
      const anims = typeof doc.getAnimations === 'function' ? doc.getAnimations() : [];
      const activeEl = doc.activeElement;
      const focused = activeEl && activeEl !== doc.body && activeEl !== doc.documentElement;
      if (!anims.length && !focused) return;
      const style = doc.createElement('style');
      style.textContent = css;
      (doc.head || doc.documentElement)?.appendChild(style);
    };
    injectFreeze(document);
    injectFreeze(document.querySelector('iframe[data-design-histoire]')?.contentDocument);
    return {
      visible: true,
      width: 0,
      needsBabel: false,
      links: [],
      w: document.documentElement.scrollWidth,
      h: document.documentElement.scrollHeight,
    };
  }
  return { visible: true, width: 0, needsBabel: false, links: [], w: 0, h: 0 };
}`

async function localFile(site: string, url: URL) {
  const path = decodeURIComponent(url.pathname)
  const file = await realpath(resolve(site, '.' + path + (path.endsWith('/') ? 'index.html' : '')))
  const rel = relative(site, file)
  if (rel === '..' || rel.startsWith('..' + sep)) throw new Error('Outside the preview')
  return file
}

async function render(
  browser: Browser,
  tile: Tile,
  format: Input['format'],
  warnings: Set<string>,
  closingContexts?: Promise<void>[],
  assetCache?: AssetCache,
  hooks?: PortableHooks,
): Promise<Capture | undefined> {
  const {width, height, theme, label} = tile
  const url = entry(tile)
  const site = await realpath(tile.site)
  const blank = await hooks?.acquireBlank?.(width, height, theme === 'system' ? undefined : theme, false)
  const slot = blank?.slot
  const context = blank?.context ?? await browser.newContext({
    serviceWorkers: 'block', acceptDownloads: false, offline: true, viewport: {width, height},
    colorScheme: theme === 'system' ? null : theme, reducedMotion: 'reduce',
  })
  hooks?.register?.(context, slot)
  const warn = (message: string) => {
    if (warnings.size < 50) warnings.add(label + ' — ' + message.slice(0, 300))
  }
  const replay:Replay = {steps:tile.steps, selection:tile.restore ? tile.selection : undefined, checkSelection:tile.checkSelection}
  const simulated = url.searchParams.get('designSimulation') === 'settings'
  const visual = format === 'png' || format === 'pdf'
  const interactive = !!(replay.steps?.length || replay.selection)
  const inject = visual && (interactive || simulated)
  if (format === 'html') {
    if (replay.steps?.length || replay.selection?.actions?.length || replay.selection?.observed?.length)
      warn('The prototype opens at the selected fixture. Repeat subsequent interactions manually.')
    if (simulated) warn('Only the component is included. The simulated settings page requires the workspace.')
  }
  let replaying = false
  let mainDocStatus = 200
  let pageRef: unknown
  const loadAsset = (reqUrl: URL): Promise<CachedAsset> => {
    const load = async (): Promise<CachedAsset> => {
      const path = await localFile(site, reqUrl)
      const body = await readFile(path)
      return { path, body, contentType: contentTypeFor(path) }
    }
    if (!assetCache) return load()
    const key = site + '\0' + reqUrl.pathname
    let cached = assetCache.get(key)
    if (!cached) {
      cached = load()
      if (assetCache.size < 256) {
        assetCache.set(key, cached)
        cached.catch(() => { assetCache.delete(key) })
      }
    }
    return cached
  }
  try {
    const setupOps: Promise<unknown>[] = [
      context.routeWebSocket('**/*', socket => {
        warn('Requires a WebSocket connection to ' + new URL(socket.url()).origin)
        return socket.close()
      }),
      context.route('**/*', async route => {
        const request = route.request()
        const reqUrl = new URL(request.url())
        if (replaying && request.isNavigationRequest()) return route.abort()
        if (reqUrl.origin !== origin) {
          warn('External ' + request.resourceType() + ' blocked offline at ' + reqUrl.origin)
          return route.abort()
        }
        if (!['GET', 'HEAD'].includes(request.method())) {
          warn('Requires a server for ' + request.method() + ' ' + reqUrl.pathname)
          return route.abort()
        }
        try {
          if (inject && reqUrl.pathname === '/__design-bridge.js') {
            return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bridgeBody() })
          }
          const asset = await loadAsset(reqUrl)
          // Use the same preview bridge in this offline page and its native
          // Histoire child. Nothing is written to the site or HTML download.
          if (inject && request.resourceType() === 'document' && /\.html?$/i.test(asset.path)) {
            return route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body: asset.body.toString('utf8') + '<script src="/__design-bridge.js" defer></script>',
            })
          }
          return await route.fulfill({ contentType: asset.contentType, body: asset.body })
        } catch {
          if (request.isNavigationRequest() && request.frame() === pageRef) mainDocStatus = 404
          warn('Missing local resource ' + reqUrl.pathname)
          return route.fulfill({status: 404, body: ''})
        }
      }),
    ]
    if (blank) {
      pageRef = blank.page.mainFrame()
      setupOps.push(context.setOffline(true))
      if (width !== 390 || height !== 640) {
        setupOps.push(blank.cdp.send('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        }))
      }
      if (theme !== 'system') {
        setupOps.push(blank.cdp.send('Emulation.setEmulatedMedia', {
          features: [
            { name: 'prefers-color-scheme', value: theme },
            { name: 'prefers-reduced-motion', value: 'reduce' },
          ],
        }))
      }
    }
    if (theme !== 'system') setupOps.push(context.addInitScript({content:themeScript(theme)}))
    let page: Page
    let cdp: CDPSession | undefined
    if (blank) {
      page = blank.page
      cdp = blank.cdp
      await Promise.all(setupOps)
    } else {
      const [newPage] = await Promise.all([context.newPage(), ...setupOps])
      page = newPage
      pageRef = page.mainFrame()
    }
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => warn('Script error — ' + error.message))
    if (blank && cdp) {
      await navigateCdp(context, cdp, url.href)
      if (mainDocStatus >= 400) throw new Error('Cannot open ' + url.pathname)
    } else {
      const cdpPromise = visual && !cdp ? context.newCDPSession(page) : Promise.resolve(cdp)
      cdpPromise.catch(() => {})
      const [response, resolvedCdp] = await Promise.all([
        page.goto(url.href, {waitUntil:'domcontentloaded'}),
        cdpPromise,
      ])
      cdp = resolvedCdp
      if (!response?.ok()) throw new Error('Cannot open ' + url.pathname)
    }
    const isStorybook = url.pathname === '/iframe.html'
    const isHistoire = histoire(url)
    const wantPicker = isStorybook && url.searchParams.get('designOpen') === 'picker'
    const hasDesignArgs = url.searchParams.has('designArgs')
    type PortableCheckResult = {
      visible: boolean; width: number; needsBabel: boolean; links: string[]; w: number; h: number; replayError?: string
    }
    const runCheck = (opts: Record<string, unknown>) =>
      cdp
        ? evalCdp<PortableCheckResult>(cdp, `(${PORTABLE_CHECK_FN})(${JSON.stringify(opts)})`)
        : page.evaluate(
            new Function('opts', `return (${PORTABLE_CHECK_FN})(opts)`) as (opts: Record<string, unknown>) => Promise<PortableCheckResult>,
            opts,
          )
    if (visual && interactive) {
      if (isStorybook || isHistoire) {
        await runCheck({
          format,
          waitLoad: false,
          checkExplorer: true,
          preReplayOnly: true,
          isStorybook,
          isHistoire,
          wantPicker,
          hasDesignArgs,
        })
      }
      replaying = true
    }
    const state = await runCheck({
      format,
      waitLoad: format === 'inspect' || format === 'html',
      checkExplorer: !(visual && interactive) && (isStorybook || isHistoire),
      isStorybook,
      isHistoire,
      wantPicker,
      hasDesignArgs,
      replay: visual && interactive ? replay : undefined,
    })
    if (state.replayError !== undefined) throw new Error(label + ' · Could not replay preview · ' + state.replayError)
    if (format === 'inspect') {
      tile.contentWidth = Math.min(4096, state.width)
      if (state.needsBabel) warn('JSX requires a script compiler')
      if (!state.visible) warn('No visible content detected on initial load')
      for (const link of state.links) {
        const target = new URL(link, url)
        if (target.origin === origin) {
          try { await localFile(site, target) } catch { warn('Missing linked page ' + target.pathname) }
        } else if (['http:', 'https:'].includes(target.protocol)) {
          warn('External link requires ' + target.origin)
        }
      }
    }
    if (visual) {
      const { w, h } = state
      if (w * h > 32_000_000 || Math.max(w, h) > 15_000)
        throw new Error('Page too large to capture. Choose a smaller viewport.')
      const fullW = Math.max(width, w)
      const fullH = Math.max(height, h)
      const { data } = await cdp!.send('Page.captureScreenshot', fullW <= width && fullH <= height
        ? { format: 'png', optimizeForSpeed: true }
        : {
            format: 'png',
            optimizeForSpeed: true,
            captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: fullW, height: fullH, scale: 1 },
          })
      const header = Buffer.from(data.slice(0, 32), 'base64')
      return { data, width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
    }
  } finally {
    hooks?.unregister?.(context, slot)
    if (hooks?.deferClose) {
      hooks.deferClose(context, slot)
    } else {
      const closePromise = context.close().catch(() => {})
      if (closingContexts) closingContexts.push(closePromise)
      else await closePromise
    }
  }
}

async function visual(browsers: Browser[], input: Input, warnings: Set<string>, hooks?: PortableHooks) {
  let boardContext: BrowserContext | undefined
  let boardSlot: unknown
  const closingContexts: Promise<void>[] = []
  const assetCache: AssetCache = new Map()
  try {
    const tileWarnings = input.tiles.map(() => new Set<string>())
    const captures = new Array<Capture | undefined>(input.tiles.length)
    const tileErrors = new Array<unknown>(input.tiles.length)
    let next = 0
    let failed = false
    const concurrency = Math.min(8, input.tiles.length)
    const renderTiles = Promise.all(Array.from({ length: concurrency }, async () => {
      while (!failed && next < input.tiles.length) {
        const idx = next++
        try {
          captures[idx] = await render(
            browsers[idx % browsers.length],
            input.tiles[idx],
            input.format,
            tileWarnings[idx],
            closingContexts,
            assetCache,
            hooks,
          )
        } catch (error) {
          tileErrors[idx] = error
          failed = true
        }
      }
    }))
    const boardBrowser = browsers[browsers.length - 1]
    const prepareBoard = (async (): Promise<{ cdp: CDPSession; frameId: string }> => {
      const blank = await hooks?.acquireBlank?.(390, 640, undefined, false)
      let cdp: CDPSession
      if (blank) {
        boardContext = blank.context
        boardSlot = blank.slot
        hooks?.register?.(blank.context, blank.slot)
        cdp = blank.cdp
      } else {
        const ctx = await boardBrowser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce' })
        boardContext = ctx
        hooks?.register?.(ctx, undefined)
        const board = await ctx.newPage()
        cdp = await ctx.newCDPSession(board)
      }
      const { frameTree } = await cdp.send('Page.getFrameTree')
      return { cdp, frameId: frameTree.frame.id }
    })()
    prepareBoard.catch(() => {})
    const [, { cdp: boardCdp, frameId }] = await Promise.all([renderTiles, prepareBoard])
    for (const error of tileErrors) {
      if (error !== undefined) throw error
    }
    for (const set of tileWarnings) {
      for (const w of set) {
        if (warnings.size >= 50) break
        warnings.add(w)
      }
    }
    let pixels = 0
    const rowHtmls: string[] = []
    let currentRow: string[] = []
    let currentRowWidth = 48 // main horizontal padding (24px * 2)
    for (let idx = 0; idx < input.tiles.length; idx++) {
      const tile = input.tiles[idx]
      const cap = captures[idx]
      if (!cap) throw new Error('Missing capture')
      pixels += cap.width * cap.height
      if (pixels > 64_000_000) throw new Error('Export fewer tiles at once')
      const panelWidth = Math.max(cap.width, 200) + 2
      if (
        currentRow.length > 0 &&
        ((tile.state && currentRow.length >= 3) || currentRowWidth + cap.width > 10_000)
      ) {
        rowHtmls.push('<main>' + currentRow.join('') + '</main>')
        currentRow = []
        currentRowWidth = 48
      }
      if (currentRow.length > 0) currentRowWidth += 24
      currentRowWidth += panelWidth
      const dimensions = tile.width + ' × ' + tile.height + ' · ' + tile.theme
      currentRow.push(
        `<article style="width:${panelWidth}px"><header>${escapeHtml(tile.label)}<small>${escapeHtml(dimensions)}</small></header>` +
        `<img src="data:image/png;base64,${cap.data}" width="${cap.width}" height="${cap.height}"></article>`,
      )
    }
    if (currentRow.length > 0) {
      rowHtmls.push('<main>' + currentRow.join('') + '</main>')
    }
    const pdfStyle = input.format === 'pdf' ? '<style>main{break-inside:avoid;break-after:page}</style>' : ''
    const fullHtml = BOARD_HTML + pdfStyle + '<body>' + rowHtmls.join('') + '</body>'
    await boardCdp.send('Page.setDocumentContent', { frameId, html: fullHtml })
    const size = await evalCdp<{ width: number; height: number; tallest: number }>(
      boardCdp,
      `(async () => {
        if (document.fonts.status !== 'loaded') await document.fonts.ready;
        const imgs = Array.from(document.images);
        if (imgs.length) {
          await Promise.all(imgs.map(img =>
            (img.complete
              ? Promise.resolve()
              : new Promise(resolve => {
                  img.addEventListener('load', () => resolve(), { once: true });
                  img.addEventListener('error', () => resolve(), { once: true });
                })
            ).then(() => img.decode().catch(() => undefined))
          ));
        }
        const rows = Array.from(document.querySelectorAll('main'));
        return {
          width: Math.max(...rows.map(row => row.offsetWidth)),
          height: rows.reduce((sum, row) => sum + row.offsetHeight, 0),
          tallest: Math.max(...rows.map(row => row.offsetHeight)),
        };
      })()`,
    )
    if (input.format === 'pdf') {
      // Print the original screen pixels. Each comparison row gets a page, with
      // space for the tallest row, so no tile or heading is split by pagination.
      const { data } = await boardCdp.send('Page.printToPDF', {
        transferMode: 'ReturnAsBase64',
        printBackground: true,
        displayHeaderFooter: false,
        scale: 1,
        paperWidth: (size.width + 2) / 96,
        paperHeight: (size.tallest + 2) / 96,
        marginTop: 0,
        marginBottom: 0,
        marginLeft: 0,
        marginRight: 0,
        preferCSSPageSize: false,
        generateTaggedPDF: false,
        generateDocumentOutline: false,
      })
      await writeFile(input.output, Buffer.from(data, 'base64'))
    } else {
      if (size.width * size.height > 80_000_000 || Math.max(size.width, size.height) > 30_000)
        throw new Error('Board too large for one PNG. Export fewer tiles or use PDF.')
      const { data } = await boardCdp.send('Page.captureScreenshot', {
        format: 'png',
        optimizeForSpeed: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
      })
      await writeFile(input.output, Buffer.from(data, 'base64'))
    }
  } finally {
    if (boardContext) {
      hooks?.unregister?.(boardContext, boardSlot)
      if (hooks?.deferClose) hooks.deferClose(boardContext, boardSlot)
      else closingContexts.push(boardContext.close().catch(() => {}))
    }
    if (closingContexts.length) await Promise.all(closingContexts)
  }
}

async function prototype(browser: Browser, tile: Tile, warnings: Set<string>, hooks?: PortableHooks) {
  const url = entry(tile)
  const site = tile.site
  // The explorer adapter puts a separately built application here. Only
  // distribute the selected build, keeping its existing public asset root.
  if (['storybook','histoire','temporary'].includes(tile.explorer ?? '')) {
    const app = url.pathname.startsWith('/__app/')
    for (const name of await readdir(site)) {
      if ((name === '__app') !== app) await rm(join(site,name), {recursive:true})
    }
  }
  const files = await readdir(site, {recursive:true, withFileTypes:true})
  if (files.some(f => f.isSymbolicLink())) throw new Error('Static exports cannot include links')
  const story = url.searchParams.get('id')
  if (url.pathname === '/iframe.html' && story) {
    for (const name of ['index.json','stories.json']) {
      const file = join(site, name)
      const index = await readFile(file, 'utf8').catch(() => undefined)
      if (!index) continue
      const catalog = JSON.parse(index)
      for (const key of ['entries','stories']) {
        if (catalog[key]?.[story]) catalog[key] = {[story]:catalog[key][story]}
      }
      await writeFile(file, JSON.stringify(catalog))
    }
  } else if (histoire(url)) {
    const file = join(site, 'histoire.json')
    const catalog = JSON.parse(await readFile(file, 'utf8'))
    catalog.stories = catalog.stories.filter((s: {id:string}) => s.id === url.searchParams.get('storyId'))
    for (const story of catalog.stories)
      story.variants = story.variants.filter((v: {id:string}) => v.id === url.searchParams.get('variantId'))
    await writeFile(file, JSON.stringify(catalog))
  }
  for (const file of files) {
    if (!file.isFile()) continue
    const path = join(file.parentPath, file.name)
    if (file.name.endsWith('.map') || file.name === '__design-bridge.js') await rm(path)
    else if (/\.html?$/i.test(file.name)) {
      const html = await readFile(path, 'utf8')
      const clean = html.replace(/<script\b[^>]*\bsrc=["'][^"']*__design-bridge\.js["'][^>]*>\s*<\/script>/gi, '')
      const theme = themeScript(tile.theme)
      const page = theme ? clean.replace(/^(\s*<!doctype[^>]*>)?/i, match => match + '<script>' + theme + '</script>') : clean
      if (page !== html) await writeFile(path, page)
    }
  }
  // Keep the site at its original root so absolute imports and dynamic chunks
  // still resolve when an ordinary local HTTP server serves the unpacked ZIP.
  const target = url.pathname + url.search + url.hash
  const index = join(site, 'index.html')
  const route = JSON.stringify(target).replaceAll('<', '\\u003c')
  const root = ['/', '/index.html'].includes(url.pathname)
  const explorer = url.pathname === '/iframe.html' || histoire(url) || url.pathname.startsWith('/__app/')
  if (!root && (explorer || !files.some(f => join(f.parentPath, f.name) === index))) {
    await writeFile(index, '<!doctype html><meta charset="utf-8"><script>location.replace(' + route + ')</script>')
  } else if (!root || url.search || url.hash) {
    const html = await readFile(index, 'utf8')
    const script = '<script>if(!document.referrer&&!location.search&&!location.hash)location.replace(' + route + ')</script>'
    await writeFile(index, html.replace(/^(\s*<!doctype[^>]*>)?/i, match => match + script))
  }
  await render(browser, tile, 'html', warnings, undefined, undefined, hooks)
  if (story || histoire(url))
    warnings.add('Shared compiled assets may contain code for other examples.')
  warnings.add('Serve the extracted folder over local HTTP. Live APIs and sign-in still require their original services.')
  await writeFile(join(site, 'RUN.txt'), [
    'From the extracted folder run python3 -m http.server 8000 --bind 127.0.0.1',
    'Open http://127.0.0.1:8000/ in a browser.',
    'Selected page ' + target, ...warnings,
  ].join('\n') + '\n')
}

// Claude Design's support.js consults this map before requesting its
// dependencies. Some ZIPs have a file:// launcher that is inactive over HTTP,
// others only contain the project. Serve the exact versions locally in both.
async function prepareDesignPages(site: string, paths: string[]) {
  const dependencies = [
    ['react@18.3.1/umd/react.production.min.js','react/umd/react.production.min.js','react'],
    ['react-dom@18.3.1/umd/react-dom.production.min.js','react-dom/umd/react-dom.production.min.js','react-dom'],
    ['@babel/standalone@7.29.0/babel.min.js','@babel/standalone/babel.min.js','@babel/standalone'],
    ['lucide@0.454.0/dist/umd/lucide.min.js','lucide/dist/umd/lucide.min.js','lucide'],
  ]
  const resources: Record<string,string> = {}
  let bootstrap = ''
  for (const path of paths) {
    if (!/\.dc\.html?$/i.test(path)) continue
    const file = join(site,path)
    const html = await readFile(file,'utf8')
    if (!/<x-dc[\s>]/i.test(html) || !/<script\b[^>]*\bsrc=["'][^"']*support\.js["']/i.test(html)) continue
    if (!bootstrap) {
      const dir = await mkdtemp(join(site,'design-runtime-'))
      for (const [cdn,source,pkg] of dependencies) {
        const name = source.split('/').at(-1)!
        const installed = (path:string) => fileURLToPath(new URL('../node_modules/'+path,import.meta.url))
        await copyFile(installed(source),join(dir,name))
        await copyFile(installed(pkg+'/LICENSE'),join(dir,name+'.LICENSE'))
        resources['https://unpkg.com/'+cdn] = '/'+relative(site,dir)+'/'+name
      }
      bootstrap = '<script>window.__resources=Object.assign('+JSON.stringify(resources)+',window.__resources)</script>'
    }
    const mapped = html.replace(/(<script\b[^>]*\bsrc=["'])(https:\/\/unpkg\.com\/[^"']+)(["'])/gi,
      (original,open,url,close) => resources[url] ? open+resources[url]+close : original)
    await writeFile(file,mapped.replace(/<head\b[^>]*>/i,head=>head+bootstrap))
  }
}

async function inspect(browsers: Browser[], site: string, hooks?: PortableHooks) {
  const pages: Array<{ path: string; route?: string; contentWidth?: number; gaps: string[] }> = []
  const files = await readdir(site, {recursive:true, withFileTypes:true})
  await prepareDesignPages(site,files.filter(f=>f.isFile()).map(f=>relative(site,join(f.parentPath,f.name))))
  let count = 0
  const htmlJobs: Array<{ path: string; route: string }> = []
  for (const file of files) {
    if (!file.isFile()) continue
    const path = relative(site, join(file.parentPath, file.name))
    if (/\.(jsx|tsx|vue|svelte|mdx?|pdf|fig|sketch|php|unsupported)$/i.test(path)) {
      pages.push({path, gaps:['Unsupported page format. Original preserved.']})
    } else if (/\.html?$/i.test(path)) {
      // Bound the amount of JavaScript we run and the number of entries
      // created for per-page origins. All pages stay in the original ZIP.
      if (++count > 200 || count * files.length > 200_000) {
        pages.push({path, gaps:['Page preview limit reached. Original preserved.']})
        continue
      }
      const route = '/' + path.split('/').map(encodeURIComponent).join('/')
      htmlJobs.push({ path, route })
    }
  }
  const htmlResults = new Array<{ path: string; route: string; contentWidth?: number; gaps: string[] }>(htmlJobs.length)
  let next = 0
  const concurrency = Math.min(4, htmlJobs.length)
  const assetCache: AssetCache = new Map()
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < htmlJobs.length) {
      const idx = next++
      const { path, route } = htmlJobs[idx]
      const gaps = new Set<string>()
      const tile: Tile = { site, route, width: 1024, height: 768, label: path, theme: 'system' }
      try {
        await render(browsers[idx % browsers.length], tile, 'inspect', gaps, undefined, assetCache, hooks)
      } catch (error) {
        gaps.add(path + ' — ' + String(error).split('\n')[0])
      }
      htmlResults[idx] = { path, route, contentWidth: tile.contentWidth, gaps: [...gaps] }
    }
  }))
  pages.push(...htmlResults)
  return pages.sort((a,b) => Number(b.path === 'index.html') - Number(a.path === 'index.html') || a.path.localeCompare(b.path))
}

export async function runPortable(browsers: Browser[], request: Input, hooks?: PortableHooks): Promise<unknown> {
  if (!browsers.length) throw new Error('No browser available')
  if (request.format === 'inspect') return await inspect(browsers, request.output, hooks)
  const warnings = new Set<string>()
  if (request.format === 'html') await prototype(browsers[0], request.tiles[0], warnings, hooks)
  else await visual(browsers, request, warnings, hooks)
  return [...warnings]
}

const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isMain) {
  (async () => {
    const request: Input = JSON.parse(await readFile(process.argv[2], 'utf8'))
    const browser = await chromium.launch({ args: LAUNCH_ARGS })
    try {
      console.log(JSON.stringify(await runPortable([browser], request)))
    } finally {
      await browser.close()
    }
  })().catch(error => {
    console.error(error)
    process.exit(1)
  })
}
