import { copyFile, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { selectedPreview, type Replay } from '../sdk/explorer.ts'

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
interface Input {
  format: 'png' | 'pdf' | 'html' | 'inspect'
  tiles: Tile[]
  output: string
}

// Each render gets an empty browser context and a single static site. No
// service token, other preview origins, checkout or live network is available.
const origin = 'http://prototype.localhost'
const bridge = fileURLToPath(new URL('../adapters/explorers/bridge.js',import.meta.url))
const histoire = (url:URL) => ['/__sandbox.html', '/__design-controls.html'].includes(url.pathname)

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

async function localFile(site: string, url: URL) {
  const path = decodeURIComponent(url.pathname)
  const file = await realpath(resolve(site, '.' + path + (path.endsWith('/') ? 'index.html' : '')))
  const rel = relative(site, file)
  if (rel === '..' || rel.startsWith('..' + sep)) throw new Error('Outside the preview')
  return file
}

async function render(browser: Browser, tile: Tile, format: Input['format'], warnings: Set<string>) {
  const {width, height, theme, label} = tile
  const url = entry(tile)
  const site = await realpath(tile.site)
  const context = await browser.newContext({
    serviceWorkers: 'block', acceptDownloads: false, offline: true, viewport: {width, height},
    colorScheme: theme === 'system' ? null : theme, reducedMotion: 'reduce',
  })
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
  try {
    if (theme !== 'system') await context.addInitScript({content:themeScript(theme)})
    await context.routeWebSocket('**/*', socket => {
      warn('Requires a WebSocket connection to ' + new URL(socket.url()).origin)
      return socket.close()
    })
    await context.route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (replaying && request.isNavigationRequest()) return route.abort()
      if (url.origin !== origin) {
        warn('External ' + request.resourceType() + ' blocked offline at ' + url.origin)
        return route.abort()
      }
      if (!['GET', 'HEAD'].includes(request.method())) {
        warn('Requires a server for ' + request.method() + ' ' + url.pathname)
        return route.abort()
      }
      try {
        if (inject && url.pathname === '/__design-bridge.js') return route.fulfill({path:bridge})
        const path = await localFile(site, url)
        // Use the same preview bridge in this offline page and its native
        // Histoire child. Nothing is written to the site or HTML download.
        if (inject && request.resourceType() === 'document' && /\.html?$/i.test(path)) {
          const html = await readFile(path, 'utf8')
          return route.fulfill({contentType:'text/html; charset=utf-8',
            body:html + '<script src="/__design-bridge.js" defer></script>'})
        }
        return await route.fulfill({ path })
      } catch {
        warn('Missing local resource ' + url.pathname)
        return route.fulfill({status: 404, body: ''})
      }
    })
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => warn('Script error — ' + error.message))
    const response = await page.goto(url.href, {waitUntil:'load'})
    if (!response?.ok()) throw new Error('Cannot open ' + url.pathname)
    if (url.pathname === '/iframe.html' && await page.locator('#storybook-root').count()) {
      await page.locator('#storybook-root > *').first().waitFor({state:'attached'})
      if (url.searchParams.get('designOpen') === 'picker')
        await page.locator('[data-model-trigger][aria-expanded=true]').waitFor()
      if (await page.locator('body.sb-show-errordisplay').count()) throw new Error('Storybook failed to render this example')
    } else if (histoire(url)) {
      await page.locator('.histoire-generic-render-story').first().waitFor()
      if (url.searchParams.has('designArgs')) {
        if (await page.locator('body').getAttribute('data-design-controls') !== 'applied')
          throw new Error(await page.locator('[role=status]').innerText())
        await page.frameLocator('[data-design-histoire]').locator('.histoire-generic-render-story').first().waitFor()
      }
    }
    if (visual && interactive) {
      replaying = true
      const result = await page.evaluate(input=>window.__agenticReplay(input),replay)
      if (result !== true) throw new Error(label + ' · Could not replay preview · ' + result)
    }
    await page.waitForFunction(async () => {
      await document.fonts.ready
      return Array.from(document.images).every(image => image.complete || image.loading === 'lazy')
    })
    await page.evaluate(() => Promise.all(Array.from(document.images).filter(img => img.loading !== 'lazy')
      .map(img => img.decode().catch(() => undefined))))
    if (format === 'inspect') {
      // Components may mount after DOMContentLoaded. A color swatch or a
      // switch with no text can still be a complete visual example.
      const observed = await page.evaluate(async () => {
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        const visible = !!document.body.innerText.trim() || Array.from(document.body.querySelectorAll('*')).some(el => {
          const box = el.getBoundingClientRect()
          if (!box.width || !box.height) return false
          const style = getComputedStyle(el)
          return style.visibility === 'visible' && style.opacity !== '0' && (
            el.matches('img,svg,video,canvas,iframe,input,button') || style.backgroundImage !== 'none'
            || style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.borderTopWidth !== '0px')
        })
        return { visible, width:document.documentElement.scrollWidth }
      })
      tile.contentWidth = Math.min(4096,observed.width)
      if (await page.locator('script[type="text/babel"],script[type="text/jsx"]').count()
          && !await page.evaluate(() => 'Babel' in window)) warn('JSX requires a script compiler')
      if (!observed.visible) warn('No visible content detected on initial load')
      const links = await page.evaluate(() => Array.from(document.querySelectorAll('a[href]'), a => (a as HTMLAnchorElement).href))
      for (const link of links) {
        const target = new URL(link, url)
        if (target.origin === origin) {
          try { await localFile(site, target) } catch { warn('Missing linked page ' + target.pathname) }
        } else if (['http:', 'https:'].includes(target.protocol)) {
          warn('External link requires ' + target.origin)
        }
      }
    }
    if (visual) {
      const {w,h} = await page.evaluate(() => ({
        w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight,
      }))
      if (w * h > 32_000_000 || Math.max(w,h) > 15_000)
        throw new Error('Page too large to capture. Choose a smaller viewport.')
      return await page.screenshot({fullPage:true, animations:'disabled', caret:'hide'})
    }
  } finally { await context.close() }
}

async function visual(browser: Browser, input: Input, warnings: Set<string>) {
  const board = await browser.newPage()
  await board.setContent(`<!doctype html><meta charset="utf-8"><style>
    *{box-sizing:border-box} @page{margin:0}
    body{margin:0;background:#f1f3f6;color:#172131;font:600 19px/1.35 system-ui,sans-serif}
    main{display:flex;align-items:flex-start;gap:24px;padding:24px;width:max-content}
    article{border:1px solid #d5d9de;background:white;overflow-wrap:anywhere}
    header{padding:14px 16px} small{display:block;color:#4b5461;font:14px/1.6 system-ui,sans-serif}
    img{display:block;border-top:1px solid #d5d9de;box-sizing:content-box}
  </style>`)
  let pixels = 0
  for (const tile of input.tiles) {
    const bytes = await render(browser, tile, input.format, warnings)
    if (!bytes) throw new Error('Missing capture')
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
    pixels += width * height
    if (pixels > 64_000_000) throw new Error('Export fewer tiles at once')
    await board.evaluate(async ({label, dimensions, src, width, state}) => {
      const panel = document.createElement('article')
      const header = document.createElement('header')
      const details = document.createElement('small')
      const image = new Image()
      header.textContent = label
      details.textContent = dimensions
      header.append(details)
      image.src = src
      await image.decode()
      panel.style.width = Math.max(width, 200) + 2 + 'px'
      panel.append(header, image)
      let row = document.querySelector('main:last-of-type')
      if (!row || state && row.children.length >= 3 || row.clientWidth + width > 10_000) {
        row = document.createElement('main')
        document.body.append(row)
      }
      row.append(panel)
    }, {label:tile.label, state:tile.state, dimensions:tile.width + ' × ' + tile.height + ' · ' + tile.theme,
      src:'data:image/png;base64,' + bytes.toString('base64'), width})
  }
  const size = await board.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('main'))
    return {width:Math.max(...rows.map(row => row.offsetWidth)),
      height:rows.reduce((sum, row) => sum + row.offsetHeight, 0),
      tallest:Math.max(...rows.map(row => row.offsetHeight))}
  })
  if (input.format === 'pdf') {
    // Print the original screen pixels. Each comparison row gets a page, with
    // space for the tallest row, so no tile or heading is split by pagination.
    await board.addStyleTag({content:'main{break-inside:avoid;break-after:page}'})
    await board.pdf({path:input.output, printBackground:true,
      width:size.width + 2, height:size.tallest + 2})
  } else {
    if (size.width * size.height > 80_000_000 || Math.max(size.width, size.height) > 30_000)
      throw new Error('Board too large for one PNG. Export fewer tiles or use PDF.')
    await board.setViewportSize({width:size.width, height:size.height})
    await board.screenshot({path:input.output})
  }
}

async function prototype(browser: Browser, tile: Tile, warnings: Set<string>) {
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
  await render(browser, tile, 'html', warnings)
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

async function inspect(browser: Browser, site: string) {
  const pages = []
  const files = await readdir(site, {recursive:true, withFileTypes:true})
  await prepareDesignPages(site,files.filter(f=>f.isFile()).map(f=>relative(site,join(f.parentPath,f.name))))
  let count = 0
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
      const gaps = new Set<string>()
      const tile:Tile = {site, route, width:1024, height:768, label:path, theme:'system'}
      try {
        await render(browser, tile, 'inspect', gaps)
      } catch (error) {
        gaps.add(path + ' — ' + String(error).split('\n')[0])
      }
      pages.push({path, route, contentWidth:tile.contentWidth, gaps:[...gaps]})
    }
  }
  return pages.sort((a,b) => Number(b.path === 'index.html') - Number(a.path === 'index.html') || a.path.localeCompare(b.path))
}

const request: Input = JSON.parse(await readFile(process.argv[2], 'utf8'))
const browser = await chromium.launch()
try {
  const warnings = new Set<string>()
  if (request.format === 'inspect') console.log(JSON.stringify(await inspect(browser, request.output)))
  else {
    if (request.format === 'html') await prototype(browser, request.tiles[0], warnings)
    else await visual(browser, request, warnings)
    console.log(JSON.stringify([...warnings]))
  }
} finally { await browser.close() }
