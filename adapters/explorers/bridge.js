// Loaded only in disposable preview documents, or explicitly from the development inspector.
// The containing workspace owns a fresh MessagePort per iframe mount.
(() => {
  if (typeof window === 'undefined') return
  const script = document.currentScript
  const url = new URL(location.href)
  const injected = script?.src.endsWith('/__design-bridge.js')
  const compact = text => String(text ?? '').trim().replace(/\s+/g, ' ').slice(0, 180)
  function label(element) {
    return compact(element.getAttribute('aria-label') ||
      element.labels?.[0]?.textContent || element.getAttribute('title') ||
      element.getAttribute('alt') || element.textContent || element.localName)
  }
  function selection(element) {
    const { x, y, width, height } = element.getBoundingClientRect()
    const computed = getComputedStyle(element)
    const styles = {}
    for (const key of ['display', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'color',
      'backgroundColor', 'borderRadius', 'margin', 'padding', 'gap', 'alignItems', 'justifyContent']) {
      styles[key] = computed[key]
    }
    const selector = []
    let component
    for (let node = element; node; node = node.parentElement ?? node.getRootNode().host) {
      component ??= node.getAttribute('data-component') || undefined
      if (node.id) { selector.unshift('#' + CSS.escape(node.id)); break }
      const index = node.parentElement ? Array.from(node.parentElement.children).indexOf(node) + 1 : 0
      selector.unshift(node.localName + (index ? ':nth-child(' + index + ')' : ''))
      if (!node.parentElement && node.getRootNode().host) selector.unshift('::shadow')
    }
    return { label: label(element), selector: selector.join(' > '), rect: { x, y, width, height }, component, styles }
  }

  // Capture before the app's handlers so inspecting a control can never activate it.
  const inspected = new WeakSet()
  function inspect(selected, escaped) {
    const token = new AbortController()
    const overlay = document.createElement('div')
    overlay.dataset.designInspect = ''
    overlay.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;outline:2px solid #4164eb;background:#4060e922;display:none'
    document.documentElement.append(overlay)
    const done = () => { token.abort(); overlay.remove() }
    const intercept = event => {
      const element = event.composedPath()[0]
      if (!(element instanceof Element)) return
      inspected.add(event)
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.type === 'pointermove') {
        const { left, top, width, height } = element.getBoundingClientRect()
        Object.assign(overlay.style, { display: 'block', left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px' })
      }
      if (event.key === 'Escape') { done(); escaped() }
      if (event.type === 'click' || (event.type === 'keydown' && event.key === 'Enter')) {
        const value = selection(element)
        done()
        selected(value)
      }
    }
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend',
      'click', 'dblclick', 'keydown', 'keyup', 'submit', 'contextmenu']) {
      window.addEventListener(type, intercept, { capture: true, passive: false, signal: token.signal })
    }
    return done
  }

  function roots() {
    const result = [document]
    for (const root of result) {
      for (const element of root.querySelectorAll('*')) if (element.shadowRoot) result.push(element.shadowRoot)
    }
    return result
  }

  function setTheme(theme) {
    if (!['light', 'dark', 'system'].includes(theme)) return false
    const resolved = theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme
    const root = document.documentElement
    root.style.colorScheme = resolved
    if (url.pathname.endsWith('/iframe.html')) {
      const channel = window.__STORYBOOK_ADDONS_CHANNEL__
      if (channel?.emit) channel.emit('updateGlobals', { globals: { theme: resolved } })
    }
    root.dataset.theme = resolved
    if (['/__sandbox.html','/__design-story.html'].includes(url.pathname)) root.classList.toggle('htw-dark', resolved === 'dark')
    return true
  }

  // Replay only a known selection, disclosure, toggle, or explicitly marked local step.
  // Never synthesize submission, navigation, free text, or clicks by screen position.
  const buttons = '[data-design-sync], [data-model-trigger], input[type=radio], input[type=checkbox], select, [role=option], [role=tab], [role=radio], [role=switch], [aria-pressed], [aria-expanded]'
  function describe(element) {
    if (!element || element.matches(':disabled,[aria-disabled=true]') || element.closest('a[href],[data-design-sync=off]') ||
        (element.form && ['submit', 'reset'].includes(element.type))) return
    const explicit = element.getAttribute('data-design-sync')
    const kind = element.matches('select,input[type=radio],[role=option],[role=tab],[role=radio]') ? 'choose' :
      element.matches('[aria-pressed],[aria-expanded],[aria-checked],input[type=checkbox]') ? 'toggle' : 'step'
    const role = element.getAttribute('role') || element.type || element.localName
    let key = explicit || (element.hasAttribute('data-model-trigger') && 'model-trigger')
    for (const attr of ['data-effort', 'data-model', 'data-value']) {
      if (!key && element.hasAttribute(attr)) key = attr + ':' + (element.getAttribute(attr) || element.value)
    }
    if (!key && element.matches('input[type=radio]')) key = (element.name || 'radio') + ':' + element.value
    key ||= role + ':' + (element.name || label(element))
    let state
    if (element.matches('select')) state = element.value
    else if (element.matches('input')) state = element.checked
    else for (const attr of ['aria-checked', 'aria-pressed', 'aria-selected', 'aria-expanded']) {
      if (element.hasAttribute(attr)) { state = element.getAttribute(attr) === 'true'; break }
    }
    return { kind, key, state }
  }

  // Explicit fixture actions can confirm app-level effects after a transition.
  function observed(element, action) {
    const replacement = controls(action)
    const current = replacement.length === 1 ? replacement[0] : element
    if (action.state === undefined) {
      const output = document.querySelector('[data-design-step]')
      return output && output.getAttribute('data-design-step') === element.getAttribute('data-design-next')
    }
    if (action.kind === 'step') return document.querySelector('[data-design-step]')?.getAttribute('data-design-step') === action.state
    if (!current.isConnected && element.matches('[role=option]')) {
      return roots().some(root => Array.from(root.querySelectorAll('[role=combobox]')).some(trigger =>
        compact(trigger.textContent).includes(label(element))))
    }
    return describe(current)?.state === action.state
  }
  function controls(action, scopes = roots()) {
    return scopes.flatMap(root => Array.from(root.querySelectorAll(buttons))).filter(element => {
      const info = describe(element)
      return info && info.key === action.key && info.kind === action.kind
    })
  }
  function states() {
    return roots().flatMap(root => Array.from(root.querySelectorAll(buttons), describe))
      .filter(action => action && action.state !== undefined).slice(0, 40)
  }
  function story() {
    // Feature-detect Storybook's active store. A preview integration can
    // provide controls explicitly if its installed version has different hooks.
    const preview = window.__STORYBOOK_PREVIEW__
    const id = preview?.currentRender?.story?.id
    if (!id) return {}
    try {
      const store = preview.storyStoreValue
      const args = store?.args?.get(id)
      const theme = store?.userGlobals?.get()?.theme
      const controls = args && Object.fromEntries(Object.entries(args).filter(([,value]) =>
        ['number', 'boolean', 'string'].includes(typeof value) && String(value).length <= 512).slice(0, 40))
      return {id,controls,theme:['dark','light','system'].includes(theme) ? theme : undefined}
    } catch { return {id} }
  }
  function visibleTextDigest() {
    // Compare the visible result without copying form values or page text into
    // a launch URL. This is a lightweight mismatch indicator, not proof of pixels.
    const value = document.body.innerText.trim().replace(/\s+/g,' ')
    let hash = 2166136261
    for (let i=0; i<value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619)
    return value.length + '-' + (hash >>> 0).toString(16)
  }
  // Sample the running document. Keep the references inside the preview
  // so choosing a sample can locate the real element without activating it.
  const locations = new Map()
  function foundations() {
    locations.clear()
    const palette = new Map(), spacing = new Map(), type = new Map(), tokens = new Map()
    const controls = []
    let visited = 0, visible = 0, truncated = false, tokenCount = 0
    function count(group, property, value) {
      if (!value || /^(?:normal|none|transparent|0px|rgba\(0, 0, 0, 0\))$/.test(value)) return
      const key = property + value
      if (!group.has(key)) group.set(key, {property,value,count:0})
      group.get(key).count++
    }
    function sampleTokens(style) {
      if (++tokenCount > 24) return
      for (const name of style) {
        if (!name.startsWith('--')) continue
        const value = style.getPropertyValue(name).trim()
        if (!value || value.length > 120 || /url\s*\(/i.test(value)) continue
        if (tokens.size >= 96) { truncated = true; break }
        tokens.set(name + '\n' + value,{name,value})
      }
    }
    sampleTokens(getComputedStyle(document.documentElement))
    for (const root of roots()) {
      for (const el of root.querySelectorAll('*')) {
        if (++visited > 5000 || visible >= 500) { truncated = true; break }
        if (el.hasAttribute('data-design-inspect') || el.hasAttribute('data-design-locate')) continue
        const rect = el.getBoundingClientRect()
        if (rect.width < 1 || rect.height < 1 || rect.right <= 0 || rect.bottom <= 0 ||
            rect.left >= innerWidth || rect.top >= innerHeight ||
            !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) continue
        visible++
        const style = getComputedStyle(el)
        const text = compact([...el.childNodes].filter(n=>n.nodeType===Node.TEXT_NODE).map(n=>n.textContent).join(' '))
        const control = el.matches('button, a[href], select, textarea, input, [role=option], [role=radio], [role=tab], [role=switch], [role=button], [role=combobox]')
        if (el.hasAttribute('data-component') || control || visible <= 5) sampleTokens(style)
        count(palette,'',style.backgroundColor)
        if (style.borderTopWidth !== '0px') count(palette,'',style.borderTopColor)
        for (const property of ['gap','padding','margin']) count(spacing,property,style[property])
        if (text || control) {
          count(palette,'',style.color)
          const family = style.fontFamily, size = style.fontSize, weight = style.fontWeight
          const lineHeight = style.lineHeight, letterSpacing = style.letterSpacing
          const key = [family,size,weight,lineHeight,letterSpacing].join('/')
          if (!type.has(key)) {
            type.set(key,{id:visited,text:text || label(el),family,size,weight,lineHeight,letterSpacing})
            locations.set(visited,el)
          }
        }
        if (control) {
          if (controls.length >= 48) { truncated = true; continue }
          const role = el.getAttribute('role') || el.type || el.localName
          const state = el.matches(':disabled,[aria-disabled=true]') ? 'Disabled' :
            el.matches('[aria-expanded=true]') ? 'Open' :
            el.matches(':checked,[aria-selected=true],[aria-checked=true],[aria-pressed=true]') ? 'Selected' :
            el.matches(':focus') ? 'Focused' : el.matches(':hover') ? 'Hover' : 'Default'
          controls.push({id:visited,role,state,label:label(el),component:el.closest('[data-component]')?.getAttribute('data-component') ?? undefined,
            width:Math.round(rect.width),height:Math.round(rect.height),padding:style.padding,radius:style.borderRadius,
            color:style.color,background:style.backgroundColor})
          locations.set(visited,el)
        }
      }
    }
    const common = group => [...group.values()].sort((a,b)=>b.count-a.count).slice(0,32)
    const theme = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    return {width:innerWidth,height:innerHeight,theme,tokens:[...tokens.values()],colors:common(palette),spacing:common(spacing),
      typography:[...type.values()].slice(0,32),controls,truncated:truncated || type.size>32 || spacing.size>32 || palette.size>32}
  }
  function locate(id) {
    const target = locations.get(id)
    if (!target?.isConnected) return
    const {x,y,width,height} = target.getBoundingClientRect()
    const overlay = document.createElement('div')
    overlay.dataset.designLocate = ''
    overlay.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;outline:3px solid #4164eb;outline-offset:3px;background:#4164eb1a'
    Object.assign(overlay.style,{left:x+'px',top:y+'px',width:width+'px',height:height+'px'})
    document.documentElement.append(overlay)
    setTimeout(()=>overlay.remove(),1200)
  }
  // Only live sync can skip a wait. A saved fixture or inspector replay
  // must still allow the full mount time, even on an unfamiliar page.
  const missing = new Set()
  function resetMissing() {
    missing.clear()
    changes.disconnect()
  }
  const changes = new MutationObserver(resetMissing)
  function incompatible(action, scopes) {
    if (action.kind !== 'choose' || document.readyState !== 'complete') return false
    // A free-form field cannot mirror a radio selection. A disclosure,
    // loading indicator or dynamic choice list can still add a match.
    const dynamic = 'select,input[type=radio],[role=radio],[role=option],[role=tab],[role=listbox],[role=combobox],' +
      '[aria-expanded],[aria-haspopup],[aria-busy=true],[data-design-step],[data-design-sync],details'
    return !scopes.some(root => root.querySelector(dynamic)) &&
      scopes.some(root => root.querySelector('input:not([type]),input[type=text],input[type=search],textarea,[contenteditable=true]'))
  }
  let applying = false
  async function apply(action, sync) {
    if (!action || typeof action.key !== 'string' || !action.key || action.key.length > 384 ||
      !['toggle','choose','step'].includes(action.kind) ||
      !(typeof action.state === 'boolean' || (typeof action.state === 'string' && action.state.length <= 512))) return 'Invalid action'
    // The frame load event can precede a story's dynamic imports and a
    // newly opened menu's options. Never wait through an ambiguous match.
    const scopes = roots()
    let matches = controls(action, scopes)
    const key = action.kind + ':' + action.key
    if (sync && !matches.length) {
      if (incompatible(action, scopes)) return 'This preview uses different controls'
      if (missing.has(key)) return 'No matching control in this view'
    }
    const deadline = performance.now() + 1500
    while (!matches.length && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
      if (sync?.aborted) return
      matches = controls(action)
    }
    if (sync && !matches.length) {
      // Recheck the live DOM on every action. Avoid repeating a full wait
      // on a settled document, and invalidate on changes in any shadow root.
      if (missing.size >= 32) resetMissing()
      missing.add(key)
      for (const root of roots()) changes.observe(root, {subtree:true, childList:true, attributes:true, characterData:true})
    }
    if (matches.length !== 1) return matches.length ? 'More than one control matches' : 'No matching control in this view'
    resetMissing()
    const target = matches[0]
    if (observed(target, action) && !target.matches('[role=option]')) return true
    // A follower's own menu may autofocus an option on open. That would
    // blur the originating frame and dismiss its menu mid-interaction.
    const shield = !document.hasFocus() && !document.body.inert
    if (shield) document.body.inert = true
    try {
      if (target instanceof HTMLSelectElement) {
        if (![...target.options].some(o => o.value === action.state && !o.disabled)) return 'Option unavailable'
        target.value = action.state
        target.dispatchEvent(new Event('input', { bubbles: true }))
        target.dispatchEvent(new Event('change', { bubbles: true }))
      } else {
        // A programmatic radio or checkbox click can generate a trusted
        // change event. Never send that replay back as a new user choice.
        applying = true
        try { target.click() } finally { applying = false }
      }
      for (let i = 0; i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 32))
        if (observed(target, action)) return true
      }
      return 'This control did not reach the same state'
    } finally {
      if (shield) document.body.inert = false
    }
  }

  let port, endInspection
  const history = []
  const send = (kind, value, id) => {
    if (!injected && kind === 'action' && history.length < 20) history.push(value)
    else port?.postMessage({kind, value, id})
  }
  window.addEventListener('click', observe, true)
  window.addEventListener('change', observe, true)
  window.addEventListener('keydown', observeKey, true)
  // Dev-only SDK import. No parent communication is activated in the caller's application.
  if (!injected) {
    window.__agenticInspector = {
      inspect, selection, states, story, visibleTextDigest, actions: () => history.slice(),
    }
    return
  }
  // This host forwards the workspace port to its same-origin native frame.
  const histoire = document.querySelector('iframe[data-design-histoire]')
  if (histoire) {
    window.__agenticFoundations = () => histoire.contentWindow.__agenticFoundations()
    window.__agenticReplay = request => histoire.contentWindow.__agenticReplay(request)
    return
  }
  window.__agenticFoundations = foundations
  window.__agenticReplay = async ({steps = [], selection, checkSelection = true}) => {
    if (!Array.isArray(steps) || steps.length > 40) return 'Expected at most 40 fixture interactions'
    if (selection) {
      const restored = await restore({...selection,actions:selection.actions ?? []},checkSelection)
      if (restored !== true) return 'Unverified selection · ' + restored
    }
    for (let i=0; i<steps.length; i++) {
      const result = await apply(steps[i])
      if (result !== true) return 'Step ' + (i+1) + ' · ' + result
    }
    return true
  }
  // A story can autofocus a control as soon as its dynamic imports finish.
  // While it mounts in a background tile, preserve focus in the active one.
  // Standalone app checks and direct renders retain normal initial focus.
  const storyRoot = document.getElementById('storybook-root')
  if (storyRoot && window.parent !== window && !document.body.inert && !document.hasFocus()) {
    document.body.inert = true
    let active = true
    const release = () => {
      if (!active) return
      active = false
      observer.disconnect()
      clearTimeout(limit)
      document.body.inert = false
    }
    const painted = () => {
      if (!storyRoot.childElementCount) return
      observer.disconnect()
      requestAnimationFrame(() => requestAnimationFrame(release))
    }
    const observer = new MutationObserver(painted)
    const limit = setTimeout(release, 2000)
    observer.observe(storyRoot, { childList: true })
    painted()
  }
  // Only for a library without a consumer. Keep the actual explorer's mount
  // intact so providers, focus return and teleported menus all keep working.
  if (url.searchParams.get('designSimulation') === 'settings') {
    const root = document.querySelector('#storybook-root, #app')
    if (root) {
      const wrapper = document.createElement('section')
      wrapper.dataset.designSimulation = 'settings'
      wrapper.setAttribute('aria-label', 'Simulated screen')
      wrapper.style.cssText = 'box-sizing:border-box;display:grid;gap:22px;max-width:510px;margin:4vh auto;padding:clamp(12px,4vw,32px);font:15px/1.5 system-ui,sans-serif'
      wrapper.innerHTML = `
        <div><small style="font-weight:600;opacity:.72">Simulated screen</small>
          <h1 style="font-size:24px;margin:4px 0">Project settings</h1></div>
        <label style="display:grid;gap:6px">Project name
          <input value="Field notes" style="min-width:0;font:inherit;color:inherit;background:transparent;padding:9px 12px;border:1px solid #93989c;border-radius:8px">
        </label>
        <div data-design-slot style="min-width:0"></div>
        <label><input type="checkbox" checked> Send a weekly summary</label>`
      root.before(wrapper)
      wrapper.querySelector('[data-design-slot]').append(root)
    }
  }
  if (url.searchParams.has('designTheme')) setTheme(url.searchParams.get('designTheme'))
  async function restore(selection, checkSelection = true) {
    if (!selection || !Array.isArray(selection.observed) || !Array.isArray(selection.actions)) return 'Missing observation'
    if (window.frameElement?.ownerDocument.body.dataset.designControls === 'unverified') return 'Histoire could not restore these controls'
    const root = document.querySelector('#storybook-root') || document.querySelector('#app')
    const deadline = performance.now() + 2000
    while (root && !root.childElementCount && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    if (selection.explorer === 'storybook') {
      const live = story()
      if (live.id && live.id !== selection.story) return 'Different story'
      for (const [key,value] of Object.entries(selection.controls ?? {})) {
        if (!live.controls || !Object.hasOwn(live.controls,key) || String(live.controls[key]) !== String(value)) {
          return 'Unverified control · ' + key
        }
      }
    }
    for (const action of selection.actions.slice(0,20)) {
      const result = await apply(action)
      if (result !== true) return result
    }
    // The inspector may have been attached after the user opened the menu.
    // Use observed states to fill in safe selections and toggles only.
    for (const action of selection.observed.slice(0,40)) {
      if (!action || action.kind === 'step' || (action.kind === 'choose' && action.state === false)) continue
      const targets = controls(action)
      if (targets.length === 1 && !observed(targets[0],action)) {
        const result = await apply(action)
        if (result !== true) return result
      }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
    if (!checkSelection) return true
    const current = states()
    if (current.length !== selection.observed.length || selection.observed.some(action =>
      !current.some(other => other.kind === action.kind && other.key === action.key && other.state === action.state))) {
      return 'Controls differ from the selected example'
    }
    if (innerWidth !== selection.width || innerHeight !== selection.height) return 'Viewport differs'
    if (selection.theme !== 'system' && document.documentElement.dataset.theme !== selection.theme) return 'Theme differs'
    if (!selection.visibleTextDigest) return 'Original content was not observed'
    if (visibleTextDigest() !== selection.visibleTextDigest) return 'Visible content differs'
    return true
  }
  let queue = Promise.resolve()
  let syncing = new AbortController()
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.source === window || !event.origin.startsWith('http') ||
        event.data?.type !== 'agentic-design/preview-v1' || event.ports.length !== 1) return
    port?.close()
    syncing.abort()
    syncing = new AbortController()
    resetMissing()
    endInspection?.()
    const current = port = event.ports[0]
    port.onmessage = ({ data }) => {
      if (port !== current || !data || typeof data !== 'object') return
      const { kind, value, id } = data
      if (kind === 'inspect') {
        endInspection?.()
        if (value === true) endInspection = inspect(region => send('selected', region), () => send('escaped'))
      } else if (kind === 'theme') {
        send('theme', setTheme(value))
      } else if (kind === 'foundations' && Number.isSafeInteger(id)) {
        send('foundations', foundations(), id)
      } else if (kind === 'locate' && Number.isSafeInteger(value)) {
        locate(value)
      } else if (kind === 'restore') {
        queue = queue.then(async () => {
          if (current !== port) return
          const result = await restore(value)
          if (current === port) send('restored',result)
        }).catch(() => { if (current === port) send('restored','Could not restore the selected state') })
      } else if (kind === 'cancelSync') {
        syncing.abort()
        syncing = new AbortController()
        resetMissing()
      } else if (kind === 'apply' && Number.isSafeInteger(id)) {
        const signal = data.fixture ? undefined : syncing.signal
        queue = queue.then(async () => {
          if (current !== port || signal?.aborted) return
          const result = await apply(value, signal)
          if (current === port && !signal?.aborted) send('ack', result, id)
        }).catch(() => { if (current === port) send('ack', 'Unable to replay this action', id) })
      }
    }
    send('ready')
  })
  function observe(event) {
    if (applying || (injected && !port) || !event.isTrusted) return
    const element = event.composedPath().find(node => node instanceof Element && node.matches(buttons))
    if (!element || (element.matches('input,select') !== (event.type === 'change'))) return
    const action = describe(element)
    if (!action) return
    // Capture phase must wait until the application commits its state change.
    setTimeout(() => {
      if (inspected.has(event) || (event.defaultPrevented && !element.hasAttribute('data-design-sync'))) return
      if (action.kind === 'step') action.state = document.querySelector('[data-design-step]')?.getAttribute('data-design-step')
      else if (element.isConnected) action.state = describe(element)?.state
      else if (element.matches('[role=option]')) action.state = true
      if (action.state !== undefined) send('action', action)
      else send('mismatch', 'No observable result for this control')
    }, 0)
  }
  // ARIA options often commit via a keyboard handler without a click. Share
  // the resulting selection or dismissal only after observing the new state.
  function observeKey(event) {
    if ((injected && !port) || !event.isTrusted || !['Enter',' ','Escape'].includes(event.key)) return
    const option = event.composedPath().find(node => node instanceof Element && node.matches('[role=option]'))
    if (!option) return
    if (event.key === 'Escape') {
      const owner = option.closest('[role=listbox]')
      const triggers = roots().flatMap(root => Array.from(root.querySelectorAll('[role=combobox][aria-expanded=true]')))
        .filter(el => !el.hasAttribute('aria-controls') || el.getAttribute('aria-controls') === owner?.id)
      if (triggers.length !== 1) return
      const trigger = triggers[0]
      const action = describe(trigger)
      setTimeout(() => {
        if (!inspected.has(event) && action && trigger.getAttribute('aria-expanded') === 'false') send('action', {...action,state:false})
      }, 0)
    } else if (!option.matches('input,button')) {
      const action = describe(option)
      if (!action) return
      action.state = true
      setTimeout(() => {
        if (!inspected.has(event) && observed(option,action)) send('action',action)
      }, 0)
    }
  }
})()
