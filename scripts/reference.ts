// An isolated, non-persistent Chromium context captures visual evidence.
// No checkout code, host cookies, model settings or agent messages enter it.
import { readFile, writeFile } from 'node:fs/promises'
import { chromium, type Page } from 'playwright'

const [inputFile, outputFile] = process.argv.slice(2)
if (!inputFile || !outputFile) throw new Error('Usage: reference.ts INPUT_JSON OUTPUT_PNG')
const input = JSON.parse(await readFile(inputFile, 'utf8'))
const width = input.width ?? 1280
const height = input.height ?? 800
const theme = input.theme ?? 'light'
if (![width,height].every(n => Number.isInteger(n) && n >= 100 && n <= 4096)) throw new Error('Invalid viewport')
if (!['light','dark','system'].includes(theme)) throw new Error('Invalid theme')
const browser = await chromium.launch()
try {
  const page = await browser.newPage({
    viewport:{width,height}, colorScheme:theme === 'system' ? null : theme, deviceScaleFactor:1,
    serviceWorkers:'block', reducedMotion:'reduce', acceptDownloads:false,
  })
  page.setDefaultTimeout(12000)
  const result = input.upload ? await uploadedImage(page) : await capture(page)
  console.log(JSON.stringify(result))
} finally { await browser.close() }

async function uploadedImage(page:Page) {
  // Decode in an inert image context. Never navigate to an uploaded document.
  await page.context().setOffline(true)
  const source = await readFile(input.upload)
  const content = await page.evaluate(async src => {
    const image = new Image()
    image.src = src
    await image.decode()
    const width = image.naturalWidth
    const height = image.naturalHeight
    if (!width || !height || width * height > 24_000_000) throw new Error('Expected an image up to 24 megapixels')
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    canvas.getContext('2d')!.drawImage(image,0,0)
    return {width,height,png:canvas.toDataURL('image/png').split(',')[1]}
  },'data:'+input.mime+';base64,'+source.toString('base64'))
  await writeFile(outputFile,Buffer.from(content.png,'base64'))
  return {width:content.width,height:content.height,structure:[],measurement:'inferred'}
}

async function capture(page:Page) {
  const url = new URL(input.url)
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP(S) page without embedded credentials')
  for (const selector of [input.open,input.selector]) {
    if (selector !== undefined && (typeof selector !== 'string' || !selector.trim() || selector.length > 500)) throw new Error('Invalid CSS selector')
  }
  let blocked = 0
  // Only the authorized page origin is selected. Report partial captures
  // if fonts or other resources require another origin.
  await page.context().route('**/*', route => {
    const request = route.request()
    if (request.method() === 'GET' && new URL(request.url()).origin === url.origin) return route.continue()
    blocked++
    return route.abort()
  })
  await page.context().routeWebSocket('**/*', socket => socket.close())
  const response = await page.goto(url.href,{waitUntil:'domcontentloaded'})
  if (!response?.ok() || new URL(page.url()).origin !== url.origin) throw new Error('The authorized page did not load')
  if (input.open) {
    const disclosure = page.locator('css='+input.open)
    await disclosure.waitFor()
    const expanded = await disclosure.evaluate(node => {
      if (!node.matches('summary,[aria-expanded],[aria-haspopup]') || node.closest('a[href]') ||
          (node instanceof HTMLButtonElement && node.form && node.type !== 'button')) {
        throw new Error('Choose a disclosure control')
      }
      return node.getAttribute('aria-expanded') === 'true' || node.matches('details[open] > summary')
    })
    if (!expanded) await disclosure.click()
    await disclosure.evaluate(node => {
      if (node.getAttribute('aria-expanded') === 'false' || node.matches('details:not([open]) > summary')) {
        throw new Error('The disclosure did not open')
      }
    })
  }
  const subject = page.locator('css='+(input.selector ?? 'body'))
  await subject.waitFor()
  if (input.selector) await subject.scrollIntoViewIfNeeded()
  if (new URL(page.url()).origin !== url.origin) throw new Error('The reference left its original page')
  await page.waitForFunction(() => document.fonts.status === 'loaded' &&
    [...document.images].every(el => el.loading === 'lazy' || el.complete))
  const result = await subject.evaluate((root, crop) => {
    const structure: Array<{
      tag:string; role?:string; text?:string; depth:number
      rect:{x:number;y:number;width:number;height:number}
      styles:Record<string,string>;state:Record<string,string>
    }> = []
    const box = root.getBoundingClientRect()
    const first = crop ? { x:box.x, y:box.y } : { x:-scrollX, y:-scrollY }
    const size = crop ? {width:box.width,height:box.height} : {
      width:Math.max(innerWidth,document.documentElement.scrollWidth),
      height:Math.max(innerHeight,document.documentElement.scrollHeight),
    }
    if (!size.width || !size.height || size.width * size.height > 24_000_000 || size.height > 16000) {
      throw new Error('Select a smaller region for capture')
    }
    let truncated = false
    function visit(node: Element, depth:number) {
      if (depth > 24 || structure.length >= 256) { truncated = true; return }
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return
      const {x,y,width,height} = node.getBoundingClientRect()
      if (width > 0 && height > 0 && x + width > first.x && y + height > first.y &&
        x < first.x + size.width && y < first.y + size.height) {
        const styles: Record<string,string> = {}
        for (const key of ['display','position','fontFamily','fontSize','fontWeight','lineHeight','letterSpacing',
          'textAlign','color','backgroundColor','margin','padding','gap','borderRadius','flexDirection',
          'alignItems','justifyContent','gridTemplateColumns','boxShadow'] as const) {
          styles[key] = style[key].slice(0,200)
        }
        const state:Record<string,string> = {}
        for (const key of ['aria-expanded','aria-checked','aria-selected','aria-pressed','aria-disabled','open']) {
          if (node.hasAttribute(key)) state[key] = node.getAttribute(key)!
        }
        if (node.matches(':checked')) state.checked = 'true'
        if (node.matches(':disabled')) state.disabled = 'true'
        if (node.matches(':focus')) state.focus = 'true'
        const text = [...node.childNodes].filter(n => n.nodeType === Node.TEXT_NODE)
          .map(n => n.textContent).join(' ').trim().replace(/\s+/g,' ').slice(0,180) || undefined
        structure.push({tag:node.localName,role:node.getAttribute('role') ?? undefined,text,depth,
          rect:{x:x-first.x, y:y-first.y, width, height}, styles,state})
      }
      for (const child of node.shadowRoot?.children ?? node.children) {
        visit(child, depth + 1)
        if (truncated && structure.length >= 256) break
      }
    }
    visit(root,0)
    return {structure, truncated, bounds:{x:first.x+scrollX,y:first.y+scrollY,...size},
      scroll:{x:scrollX,y:scrollY},title:document.title.slice(0,180)}
  },Boolean(input.selector))
  const options = {path:outputFile,animations:'disabled' as const,scale:'css' as const}
  if (input.selector) await subject.screenshot(options)
  else await page.screenshot({...options,fullPage:true})
  return {...result,url:page.url(),width,height,theme,selector:input.selector,open:input.open,blocked,measurement:'observed'}
}
