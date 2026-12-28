/** What a separate tool shows: one design, and optionally a saved view or a region of it. */
export interface SelectedDesign {
  revisionId: string
  /** Name on the canvas, such as `1d`. */
  label?: string
  /** Saved image of the view that the reviewer captured. */
  observationId?: string
  region?: string
  view?: 'component' | 'screen'
  step?: string
  width?: number
  height?: number
  theme?: 'light' | 'dark' | 'system'
}

export type DesignTool = 'comparison' | 'feedback'
export type WorkspaceEvent = {
  type: 'agentic-design/ready' | 'agentic-design/task' | 'agentic-design/error'
  taskId: string
}

export interface EmbedOptions {
  title?: string
  onEvent?: (event: WorkspaceEvent) => void
}
export interface ToolOptions extends EmbedOptions {
  /** The reviewer selected a design in this tool. Pass it to `select` of the other one. */
  onSelect?: (design: SelectedDesign, taskId: string) => void
}

const texts = ['label', 'observationId', 'region', 'step'] as const
const choices = { view: ['component', 'screen'], theme: ['light', 'dark', 'system'] }

/** Copy only the known fields. A message can come from any script of the other page. */
function readDesign(value: unknown): SelectedDesign | undefined {
  if (!value || typeof value !== 'object') return
  const input = value as Record<string, unknown>
  const text = (field: unknown) => typeof field === 'string' && field.length > 0 && field.length <= 500
  if (!text(input.revisionId)) return
  const design: Record<string, unknown> = { revisionId: input.revisionId }
  for (const name of texts) if (text(input[name])) design[name] = input[name]
  for (const [name, values] of Object.entries(choices)) if (values.includes(input[name] as string)) design[name] = input[name]
  for (const name of ['width', 'height']) {
    if (Number.isInteger(input[name]) && Number(input[name]) > 0) design[name] = input[name]
  }
  return design as unknown as SelectedDesign
}

function separateOrigin(url: URL, local: string) {
  return (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.username && !url.password && url.origin !== local
}

function embed(container: HTMLElement, url: string, options: ToolOptions, tool?: DesignTool) {
  const document = container.ownerDocument
  const host = document.defaultView!
  const previous = document.activeElement
  let frame: HTMLIFrameElement
  let origin: string
  let taskId: string
  let disposed = false
  let ready = false
  let selection: SelectedDesign | undefined

  function post(type: string, design?: SelectedDesign) {
    frame.contentWindow?.postMessage({type, taskId, design}, origin)
  }

  function receive(event: MessageEvent) {
    if (disposed || !frame.contentWindow || event.source !== frame.contentWindow || event.origin !== origin) return
    const type = event.data?.type
    if (event.data?.taskId !== taskId) return
    if (tool && type === 'agentic-design/select') {
      const design = readDesign(event.data.design)
      if (!design) return
      selection = design
      options.onSelect?.(design, taskId)
      return
    }
    if ((type !== 'agentic-design/ready' && type !== 'agentic-design/task' && type !== 'agentic-design/error')) return
    // The tool cannot show a selection before it has read its task.
    if (type === 'agentic-design/ready') {
      ready = true
      if (selection) post('agentic-design/select', selection)
    }
    options.onEvent?.({type, taskId})
  }

  function open(link: string) {
    const next = new URL(link)
    const task = next.searchParams.get('task')
    if (!separateOrigin(next, host.location.origin) || !task ||
      next.searchParams.get('embed') !== host.location.origin ||
      !new URLSearchParams(next.hash.slice(1)).get('pair')) {
      throw new Error('Expected a fresh workspace.embed link for this host origin')
    }
    if ((next.searchParams.get('tool') ?? undefined) !== tool) {
      throw new Error(tool ? `Request the workspace.embed link with tool "${tool}"` : 'This link opens a single tool')
    }

    // A new browsing context also invalidates queued messages from the old task.
    const iframe = document.createElement('iframe')
    iframe.title = options.title ?? 'Agentic Design ' + (tool ?? 'workspace')
    iframe.referrerPolicy = 'no-referrer'
    iframe.style.cssText = 'display:block;border:0;width:100%;height:100%'
    iframe.src = next.href
    origin = next.origin
    if (task !== taskId) selection = undefined
    taskId = task
    ready = false
    if (frame) frame.replaceWith(iframe)
    else container.append(iframe)
    frame = iframe
  }

  open(url)
  host.addEventListener('message', receive)
  return {
    get frame() { return frame },
    focus() { if (!disposed) frame.focus() },
    /** Revisit the paired task, or supply a fresh link to switch tasks or reconnect. */
    navigate(link?: string) {
      if (disposed) throw new Error('Workspace embed has been disposed')
      if (link !== undefined) open(link)
      else post('agentic-design/navigate')
    },
    /** Show a design of the paired task. The tool keeps it when it reconnects. */
    select(design: SelectedDesign) {
      if (disposed) throw new Error('Workspace embed has been disposed')
      selection = readDesign(design)
      if (!selection) throw new Error('Expected a design with a revisionId')
      if (ready) post('agentic-design/select', selection)
    },
    dispose() {
      if (disposed) return
      disposed = true
      host.removeEventListener('message', receive)
      const restore = document.activeElement === frame
      frame.remove()
      if (restore && previous instanceof host.HTMLElement && previous.isConnected) previous.focus()
    },
  }
}

/** Mount a one-use workspace.embed link returned by the host's trusted backend. */
export function embedWorkspace(container: HTMLElement, url: string, options: EmbedOptions = {}): Omit<ReturnType<typeof embed>, 'select'> {
  return embed(container, url, options)
}

/** Mount only the comparison viewer, from a workspace.embed link with tool "comparison". */
export function embedComparison(container: HTMLElement, url: string, options: ToolOptions = {}) {
  return embed(container, url, options, 'comparison')
}

/** Mount only the feedback panel, from a workspace.embed link with tool "feedback". */
export function embedFeedback(container: HTMLElement, url: string, options: ToolOptions = {}) {
  return embed(container, url, options, 'feedback')
}

/** Workspace side of the bridge. Standalone pages never accept host messages. */
export function connectWorkspace(onNavigate: (taskId: string) => void, onSelect?: (design: SelectedDesign) => void) {
  const query = new URLSearchParams(location.search)
  const origin = query.get('embed')
  const taskId = query.get('task')
  if (parent === window || !origin || !taskId || !URL.canParse(origin)) return
  const host = new URL(origin)
  if (host.origin !== origin || !separateOrigin(host, location.origin)) return

  const receive = (event: MessageEvent) => {
    if (event.source !== parent || event.origin !== origin || event.data?.taskId !== taskId) return
    if (event.data.type === 'agentic-design/navigate') onNavigate(taskId)
    const design = event.data.type === 'agentic-design/select' && readDesign(event.data.design)
    if (design) onSelect?.(design)
  }
  window.addEventListener('message', receive)
  const tool = query.get('tool')
  return {
    tool: tool === 'comparison' || tool === 'feedback' ? tool : undefined,
    send(type: WorkspaceEvent['type']) { parent.postMessage({type, taskId}, origin) },
    select(design: SelectedDesign) { parent.postMessage({type:'agentic-design/select', taskId, design}, origin) },
    dispose() { window.removeEventListener('message', receive) },
  }
}
