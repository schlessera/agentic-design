// Import this module from an explicit development-only branch. The launch callback
// and URL come from the trusted integration, never from a preview's own messages.
import '../adapters/explorers/bridge.js'
import type { PreviewAction, Selection, Theme } from './explorer.js'

type Controls = Record<string, string | boolean | number>
export interface DesignSelection {
  explorer: 'app' | 'storybook' | 'histoire'
  project?: string
  package?: string
  story?: string
  variant?: string
  controls: Controls
  width: number
  height: number
  theme: Theme
  pathname: string
  region?: Selection
  observed: PreviewAction[]
  actions?: PreviewAction[]
  visibleTextDigest?: string
  match: 'unverified'
}
export interface DesignTools {
  explorer?: DesignSelection['explorer']
  package?: string
  project?: string
  story?: () => string | undefined
  variant?: () => string | undefined
  controls?: () => Controls
  theme?: () => Theme
  launch: (selection: DesignSelection) => void
}

declare global {
  interface Window {
    __agenticInspector: {
      inspect(selected:(selection:Selection) => void, escaped:() => void): () => void
      states():PreviewAction[]
      actions():PreviewAction[]
      visibleTextDigest():string
      story(): {id?:string; controls?:Controls; theme?:Theme}
    }
  }
}

export function designURL(workspace: string, context: DesignSelection) {
  const url = new URL(workspace)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) {
    throw new Error('Use HTTPS or a loopback workspace URL')
  }
  const fragment = new URLSearchParams(url.hash.slice(1))
  fragment.set('selection',JSON.stringify(context))
  url.hash = fragment.toString()
  return url.href
}

// Read scalar explorer state only. The caller must explicitly supply any richer
// fixture identity. Do not copy browser storage, arbitrary URL params or free text.
export function designSelection(options: Omit<DesignTools, 'launch'>, region?: Selection): DesignSelection {
  const url = new URL(location.href)
  const params = url.searchParams
  const explorer = options.explorer ?? (url.pathname.endsWith('/iframe.html') ? 'storybook'
    : /\/(?:__sandbox|__design-story)\.html$/.test(url.pathname) ? 'histoire' : 'app')
  const live = explorer === 'storybook' ? window.__agenticInspector.story() : {}
  const variant = options.variant?.() ?? params.get('variantId') ?? undefined
  const storyId = params.get('storyId')
  const story = options.story?.() ?? (explorer === 'histoire' && storyId && variant ? storyId+'--'+variant
    : explorer === 'storybook' ? live.id ?? params.get('id') ?? undefined : undefined)
  const controls = options.controls?.() ?? live.controls ?? {}
  if (!options.controls && !live.controls && explorer === 'storybook') {
    for (const arg of (params.get('args') ?? '').split(';')) {
      const match = /^([\w.-]+):([\w .-]+)$/.exec(arg)
      if (match) controls[match[1]] = match[2]
    }
  }
  const color = document.documentElement.dataset.theme
  const theme = options.theme?.() ?? live.theme ?? (color === 'light' || color === 'dark' ? color :
    matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  return {
    explorer, package:options.package, project:options.project, story, variant, controls,
    width:innerWidth, height:innerHeight, theme, pathname:url.pathname,
    region, observed:window.__agenticInspector.states(), actions:window.__agenticInspector.actions(),
    visibleTextDigest:window.__agenticInspector.visibleTextDigest(), match:'unverified',
  }
}

export function installDesignTools(options: DesignTools) {
  const host = document.createElement('aside')
  host.style.cssText = 'position:fixed;bottom:14px;right:14px;z-index:2147483646'
  const root = host.attachShadow({mode:'open'})
  const style = document.createElement('style')
  style.textContent = `div{display:flex;gap:4px;padding:4px;background:white;border-radius:12px;box-shadow:0 3px 20px #182f5230}
    button{font:600 13px/1.5 system-ui;color:#2547c0;background:#f1f5ff;border:0;border-radius:8px;padding:7px 10px;cursor:pointer}
    button:last-child{background:#2547c0;color:white}button:focus-visible{outline:2px solid #2547c0;outline-offset:3px}`
  const toolbar = document.createElement('div')
  toolbar.setAttribute('role','toolbar')
  toolbar.setAttribute('aria-label','Agentic Design')
  const inspect = document.createElement('button')
  inspect.textContent = 'Inspect'
  const launch = document.createElement('button')
  launch.textContent = 'Design this'
  toolbar.append(inspect,launch)
  root.append(style,toolbar)
  document.body.append(host)
  let region: Selection | undefined
  let stop: (()=>void) | undefined
  function reset() {
    stop?.()
    region = undefined
    inspect.textContent = 'Inspect'
    inspect.removeAttribute('title')
    toolbar.style.display = ''
  }
  // Capture before the application's outside-click handler dismisses an
  // open menu. Keyboard activation always reads the current state instead.
  let pressed: DesignSelection | undefined
  const preserve = (event:PointerEvent) => {
    if (event.button !== 0 || !event.composedPath().includes(toolbar)) return
    pressed = event.composedPath().includes(launch) ? designSelection(options,region) : undefined
    event.preventDefault()
    event.stopPropagation()
  }
  const release = (event:PointerEvent) => {
    const selection = pressed
    pressed = undefined
    if (selection && event.composedPath().includes(launch)) options.launch(selection)
  }
  window.addEventListener('pointerdown',preserve,true)
  window.addEventListener('pointerup',release,true)
  inspect.onclick = () => {
    if (region) return reset()
    toolbar.style.display = 'none'
    stop = window.__agenticInspector.inspect(value => {
      region = value
      toolbar.style.display = ''
      inspect.textContent = 'Clear selection'
      inspect.title = value.label
    },reset)
  }
  launch.onclick = event => {
    if (event.detail === 0) options.launch(designSelection(options,region))
  }
  return () => {
    stop?.()
    window.removeEventListener('pointerdown',preserve,true)
    window.removeEventListener('pointerup',release,true)
    host.remove()
  }
}
