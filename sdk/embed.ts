export type WorkspaceEvent = {
  type: 'agentic-design/ready' | 'agentic-design/task' | 'agentic-design/error'
  taskId: string
}

export interface EmbedOptions {
  title?: string
  onEvent?: (event: WorkspaceEvent) => void
}

function separateOrigin(url: URL, local: string) {
  return (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.username && !url.password && url.origin !== local
}

/** Mount a one-use workspace.embed link returned by the host's trusted backend. */
export function embedWorkspace(container: HTMLElement, url: string, options: EmbedOptions = {}) {
  const document = container.ownerDocument
  const host = document.defaultView!
  const previous = document.activeElement
  let frame: HTMLIFrameElement
  let origin: string
  let taskId: string
  let disposed = false

  function receive(event: MessageEvent) {
    if (disposed || !frame.contentWindow || event.source !== frame.contentWindow || event.origin !== origin) return
    const type = event.data?.type
    if (event.data?.taskId !== taskId ||
      (type !== 'agentic-design/ready' && type !== 'agentic-design/task' && type !== 'agentic-design/error')) return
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

    // A new browsing context also invalidates queued messages from the old task.
    const iframe = document.createElement('iframe')
    iframe.title = options.title ?? 'Agentic Design workspace'
    iframe.referrerPolicy = 'no-referrer'
    iframe.style.cssText = 'display:block;border:0;width:100%;height:100%'
    iframe.src = next.href
    origin = next.origin
    taskId = task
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
      else frame.contentWindow?.postMessage({type:'agentic-design/navigate', taskId}, origin)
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

/** Workspace side of the bridge. Standalone pages never accept host messages. */
export function connectWorkspace(onNavigate: (taskId: string) => void) {
  const query = new URLSearchParams(location.search)
  const origin = query.get('embed')
  const taskId = query.get('task')
  if (parent === window || !origin || !taskId || !URL.canParse(origin)) return
  const host = new URL(origin)
  if (host.origin !== origin || !separateOrigin(host, location.origin)) return

  const receive = (event: MessageEvent) => {
    if (event.source === parent && event.origin === origin &&
      event.data?.type === 'agentic-design/navigate' && event.data.taskId === taskId) onNavigate(taskId)
  }
  window.addEventListener('message', receive)
  return {
    send(type: WorkspaceEvent['type']) { parent.postMessage({type, taskId}, origin) },
    dispose() { window.removeEventListener('message', receive) },
  }
}
