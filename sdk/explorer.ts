// The preview runs untrusted project code on a separate origin. The port carries
// display and interaction messages only. Never send a workspace token over it.
import type { DesignSelection } from './inspector.js'

export type Theme = 'light' | 'dark' | 'system'
export type Selection = {
  label: string
  selector: string
  rect: { x: number; y: number; width: number; height: number }
  component?: string
  styles: Record<string, string>
}
export type PreviewAction = {
  kind: 'choose' | 'toggle' | 'step'
  key: string
  state?: boolean | string
}
export interface Replay {
  steps?: PreviewAction[]
  selection?: DesignSelection
  checkSelection?: boolean
}
declare global {
  interface Window { __agenticReplay(request:Replay):Promise<true|string> }
}
export interface Foundations {
  width: number
  height: number
  theme: string
  truncated: boolean
  tokens: {name:string; value:string}[]
  colors: {value:string; count:number}[]
  spacing: {property:string; value:string; count:number}[]
  typography: {id:number; text:string; family:string; size:string; weight:string; lineHeight:string; letterSpacing:string}[]
  controls: {id:number; role:string; state:string; label:string; component?:string;
    width:number; height:number; padding:string; radius:string; color:string; background:string}[]
}
export type MismatchReason = 'incompatible' | 'missing' | 'ambiguous' | 'unavailable' | 'unobserved' | 'timeout' | 'invalid' | 'replay'
const mismatchReasons = new Map<string, MismatchReason>([
  ['This preview uses different controls', 'incompatible'],
  ['No matching control in this view', 'missing'],
  ['More than one control matches', 'ambiguous'],
  ['Option unavailable', 'unavailable'],
  ['No observable result for this control', 'unobserved'],
  ['This control did not reach the same state', 'unobserved'],
  ['Preview did not confirm the action', 'timeout'],
  ['Invalid action', 'invalid'],
])
export type PreviewHandlers = {
  ready?(): void
  action?(action: PreviewAction): void
  selected?(selection: Selection): void
  escaped?(): void
  mismatch?(message: string, reason: MismatchReason): void
  synced?(matched: boolean): void
  theme?(applied: boolean): void
  restored?(result: true | string): void
}

export interface SelectedPreview {
  url?: string
  warning?: string
}

// Resolve an explorer selection through the catalog of each actual build.
// Neither the inspector's URL nor its fragment can supply a new origin.
export function selectedPreview(
  base: string | undefined, catalog: {id:string; path:string}[], selection: DesignSelection,
): SelectedPreview {
  if (!base) return {warning:'Preview unavailable'}
  const original = new URL(base)
  let url = original
  const fail = (warning:string) => ({url:original.href,warning})
  if (!selection || !['storybook','histoire','app'].includes(selection.explorer)) return fail('Unrecognized explorer')
  if (selection.explorer !== 'app') {
    const example = catalog.find(row => row.id === selection.story)
    if (!example) return fail('Selected example missing in this revision')
    url = new URL(example.path,original)
    if (url.origin !== original.origin) return fail('Selected example belongs to another preview')
  } else if (selection.pathname !== original.pathname &&
      !(selection.pathname === '/' && original.pathname.endsWith('/index.html'))) return fail('App route differs')
  const entries = Object.entries(selection.controls ?? {})
  if (entries.length > 40 || entries.some(([key,value]) => !/^[\w.-]+$/.test(key) ||
      !['number','string','boolean'].includes(typeof value) || String(value).length > 512)) {
    return fail('Unsupported controls')
  }
  if (selection.explorer === 'storybook') {
    if (!url.pathname.endsWith('/iframe.html')) return fail('Storybook preview unavailable')
    if (entries.some(([,value])=>!/^[\w .-]+$/.test(String(value)))) return fail('Use a native fixture for complex Storybook args')
    if (entries.length) url.searchParams.set('args',entries.map(([key,value])=>key+':'+value).join(';'))
    const globals = (url.searchParams.get('globals') ?? '').split(';').filter(v => v && !v.startsWith('theme:'))
    if (selection.theme !== 'system') globals.push('theme:'+selection.theme)
    url.searchParams.set('globals',globals.join(';'))
  } else if (selection.explorer === 'histoire') {
    if (url.pathname !== '/__sandbox.html') return fail('Histoire preview unavailable')
    if (entries.length) {
      if (!url.searchParams.has('designArgs')) url.pathname = '/__design-controls.html'
      url.searchParams.set('designArgs',JSON.stringify(selection.controls))
    }
  } else if (entries.length) return fail('App inputs require a fixture')
  url.searchParams.set('designTheme',selection.theme)
  return {url:url.href}
}

// Load a preview in the comparison theme. Switching after load paints the
// URL's own theme first, then re-renders the story in the requested one.
export function themedUrl(src: string, theme?: Theme, dark = matchMedia('(prefers-color-scheme: dark)').matches,
  existing: 'preserve' | 'override' = 'preserve') {
  if (!theme) return src
  const url = new URL(src)
  if (existing === 'preserve' && url.searchParams.has('designTheme')) return src
  if (url.pathname.endsWith('/iframe.html')) {
    const globals = (url.searchParams.get('globals') ?? '').split(';').filter(v => v && !v.startsWith('theme:'))
    globals.push('theme:' + (theme === 'system' ? dark ? 'dark' : 'light' : theme))
    url.searchParams.set('globals', globals.join(';'))
  }
  url.searchParams.set('designTheme', theme)
  return url.href
}

export function connectPreview(frame: HTMLIFrameElement, handlers: PreviewHandlers = {}) {
  const { origin } = new URL(frame.src, location.href)
  if (origin === location.origin || !/^https?:/.test(origin)) throw new Error('Expected an isolated preview origin')
  const { port1, port2 } = new MessageChannel()
  let disposed = false
  let next = 0
  let restoration: number | undefined
  const pending = new Map<number, number>()
  const reads = new Map<number, (report?:Foundations)=>void>()
  const send = (kind: string, value: unknown) => {
    if (!disposed) port1.postMessage({ kind, value })
  }
  function mismatch(value: unknown) {
    // Neither warnings nor telemetry should copy arbitrary preview text.
    if (typeof value === 'string') {
      const reason = mismatchReasons.get(value)
      if (reason) return handlers.mismatch?.(value, reason)
    }
    handlers.mismatch?.('Could not match this interaction', 'replay')
  }
  port1.onmessage = ({ data }) => {
    if (disposed || !data || typeof data !== 'object') return
    const { kind, value } = data
    switch (kind) {
      case 'ready': handlers.ready?.(); break
      case 'theme': handlers.theme?.(value === true); break
      case 'foundations':
        reads.get(data.id)?.(value)
        break
      case 'restored':
        if (restoration !== undefined) {
          clearTimeout(restoration)
          restoration = undefined
          handlers.restored?.(value === true ? true : typeof value === 'string' ? value : 'Could not verify this selection')
        }
        break
      case 'escaped': handlers.escaped?.(); break
      case 'action':
        if (typeof value?.key === 'string' && value.key.length <= 384 &&
          ['choose', 'toggle', 'step'].includes(value.kind) &&
          (value.state == null || typeof value.state === 'boolean' || (typeof value.state === 'string' && value.state.length <= 512))) {
          handlers.action?.({kind:value.kind,key:value.key,state:value.state})
        }
        break
      case 'selected':
        if (typeof value?.label === 'string' && typeof value.selector === 'string' &&
            [value.rect?.x, value.rect?.y, value.rect?.width, value.rect?.height].every(Number.isFinite) &&
            (value.component == null || typeof value.component === 'string') &&
            value.styles && Object.values(value.styles).every(style => typeof style === 'string')) {
          handlers.selected?.(value)
        }
        break
      case 'ack':
        if (!pending.has(data.id)) return
        clearTimeout(pending.get(data.id))
        pending.delete(data.id)
        handlers.synced?.(value === true)
        if (value !== true) mismatch(value)
        break
      case 'mismatch':
        if (typeof value === 'string') mismatch(value)
    }
  }
  frame.contentWindow?.postMessage({ type: 'agentic-design/preview-v1' }, origin, [port2])
  return {
    send(action: PreviewAction, fixture = false) {
      if (disposed) return
      const id = ++next
      pending.set(id, window.setTimeout(() => {
        pending.delete(id)
        handlers.synced?.(false)
        mismatch('Preview did not confirm the action')
      }, 2500))
      port1.postMessage({kind: 'apply', id, value: action, fixture})
    },
    cancelSync() {
      for (const timeout of pending.values()) clearTimeout(timeout)
      pending.clear()
      send('cancelSync', true)
    },
    inspect(enabled: boolean) { send('inspect', enabled) },
    foundations() {
      return new Promise<Foundations | undefined>(resolve => {
        if (disposed) return resolve(undefined)
        const id = ++next
        const timer = window.setTimeout(() => reads.get(id)?.(),2500)
        reads.set(id, report => {
          clearTimeout(timer)
          reads.delete(id)
          resolve(report)
        })
        port1.postMessage({kind:'foundations',id})
      })
    },
    locate(id:number) { send('locate',id) },
    theme(theme: Theme) { send('theme', theme) },
    restore(selection: DesignSelection) {
      if (disposed || restoration !== undefined) return
      restoration = window.setTimeout(() => {
        restoration = undefined
        handlers.restored?.('The preview did not confirm the selected state')
      }, 7000)
      const {explorer,story,controls,observed,actions,visibleTextDigest,width,height,theme} = selection
      send('restore',{explorer,story,controls,observed,actions:actions ?? [],visibleTextDigest,width,height,theme})
    },
    dispose() {
      disposed = true
      clearTimeout(restoration)
      for (const timeout of pending.values()) clearTimeout(timeout)
      pending.clear()
      for (const complete of reads.values()) complete()
      port1.close()
    },
  }
}
