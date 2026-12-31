<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { ChevronDown, FolderGit2, LoaderCircle, LogOut, PanelRight, RefreshCw, Terminal } from '@lucide/vue'
import iconUrl from '../assets/icon.svg'
import { DesignClient, DesignRequestError, type ProjectRow, type Task } from '../sdk/client'
import { hostNames, message, project, title } from './labels'
import Workspace from './Workspace.vue'
import ComparisonTool from './ComparisonTool.vue'
import FeedbackTool from './FeedbackTool.vue'
import Launch from './Launch.vue'
import AgentMenu from './AgentMenu.vue'
import ServerPair from './ServerPair.vue'
import NetworkUpdates from './NetworkUpdates.vue'
import { forgetBrowser, serverClient, serverKey } from './server-session'
import { connectWorkspace, type SelectedDesign } from '../sdk/embed'
import type { DesignSelection } from '../sdk/inspector'

const fragment = new URLSearchParams(location.hash.slice(1))
const server = parent === window && !!document.querySelector('meta[name="design-server"][content="1"]')
const gateway = server && !!document.querySelector('meta[name="design-client"][content="1"]')
const forgetLabel = gateway ? 'Disconnect this tab' : 'Forget this browser'
const studio = server || (new URL(location.href).searchParams.get('studio') === '1' && parent === window)
const manager = ref(false)
const client = shallowRef<DesignClient>()
const studioUpdate = ref('')
function reloadStudio() {
  // An idle tab can still hold unsent feedback and live preview state.
  location.reload()
}
let announced = false
// A host page can show one tool instead of the workspace. The host passes the
// selected design from one tool to another.
const selection = shallowRef<SelectedDesign>()
const bridge = connectWorkspace(async () => {
  await refresh(!selected.value)
  if (task.value && !error.value) bridge?.send('agentic-design/task')
}, async design => {
  selection.value = design
  // The other tool may have just saved the image that this design refers to.
  await refresh()
})
const tool = bridge?.tool
async function initialize(code: string | null = null) {
  const ticket = ++sequence
  ready.value = false
  error.value = ''
  try {
    if (!client.value) {
      const connection = server ? await serverClient(code, gateway, () => disconnect(
        gateway ? 'The client session ended.' : 'Access expired or was revoked. Pair again with a new code.'
      )) : new DesignClient()
      if (ticket !== sequence) return
      if (!connection) { ready.value = true; return }
      client.value = connection
    }
    if (studio) {
      const info = await client.value.call<{manager:boolean}>('workspace.info', {})
      if (ticket !== sequence) return
      manager.value = info.manager
    }
    if (selected.value && fragment.has('selection')) {
      const selection = JSON.parse(fragment.get('selection')!) as DesignSelection
      await client.value.call('comparison.set', {taskId:selected.value, view:selection.explorer==='app'?'screen':'component', selection:{...selection, match:'unverified'},
        width:selection.width, height:selection.height, theme:selection.theme})
      fragment.delete('selection')
    }
  } catch (reason) {
    if (ticket !== sequence) return
    error.value=message(reason)
    ready.value=true
    bridge?.send('agentic-design/error')
    return
  }
  // Direct task links do not need a full index of every project to open.
  if (ticket === sequence) await refresh(!selected.value)
}
const tasks = shallowRef<ProjectRow[]>([])
const listed = ref(false)
const selected = ref(new URL(location.href).searchParams.get('task') ?? '')
const task = shallowRef<Task>()
const ready = ref(false)
const error = ref('')
const panelOpen = ref(!matchMedia('(max-width: 860px)').matches)
const story = computed(() => title(task.value?.story ?? ''))
const reachable = computed(() => !!task.value && !error.value && task.value.worker?.online !== false &&
  (task.value.connected || !!task.value.autoDelivery))
const taskLabel = (t: ProjectRow) => t.worker ? t.worker.name + ' · ' + project(t) : project(t)

let timer: ReturnType<typeof setTimeout>
let sequence = 0
let cursor = '', lastFull = 0, lastRead = 0, idle = 0, reading = false, wakeRequested = false
let changes: BroadcastChannel | undefined

// Invalidate only sibling tabs displaying this exact snapshot. No task or
// pairing data travels through the channel. The service rechecks authority.
function setCursor(next = '') {
  if (next === cursor) return
  if (next) changes?.postMessage('changed')
  changes?.close()
  changes = undefined
  cursor = next
  if (cursor && typeof BroadcastChannel !== 'undefined') {
    changes = new BroadcastChannel('agentic-design/changes/' + cursor)
    changes.onmessage = event => { if (event.data === 'changed') wake() }
  }
}

function wake() {
  if (!ready.value || !client.value || document.hidden) return
  idle = 0
  if (reading) { wakeRequested = true; return }
  clearTimeout(timer)
  timer = setTimeout(() => refresh(false, true), 50)
}

function interacted() {
  if (Date.now() - lastRead > 1500 && !reading) wake()
}

function delay() {
  const current = task.value
  // Local workspace sessions hold a 30 s restart lease. Server updates use
  // separate interaction signals and workers maintain their own leases.
  if (document.hidden) return server ? 60_000 : 15_000
  if (error.value || current?.worker?.online === false) return 4000
  if (current?.refresh?.status === 'building' || current?.implementation?.status === 'verifying' || current?.revisions.some(r=>r.status === 'building') ||
      (current?.connected || current?.autoDelivery) && current.events.some(e=>e.status !== 'acted')) return 350
  return Math.min(8000, 1200 * 2 ** Math.min(idle, 3))
}

function disconnect(reason = '') {
  ++sequence
  clearTimeout(timer)
  setCursor()
  reading = wakeRequested = false
  client.value = undefined
  studioUpdate.value = ''
  manager.value = false
  task.value = undefined
  tasks.value = []
  listed.value = false
  error.value = reason
  ready.value = true
  document.title = 'Agentic Design'
}

function sessionChanged(event: StorageEvent) {
  if (event.storageArea !== localStorage || (event.key !== serverKey && event.key !== null) || sessionStorage.getItem(serverKey)) return
  disconnect()
  if (event.newValue) initialize()
}

function pairingLink() {
  // Pasting a link for the page already open changes only its fragment.
  if (new URLSearchParams(location.hash.slice(1)).has('pair')) location.reload()
}

// A response from a previous task or an older poll must never replace a newer snapshot.
async function refresh(list = false, polling = false) {
  if (!client.value) return
  clearTimeout(timer)
  reading = true
  wakeRequested = false
  if (!polling) idle = 0
  const ticket = ++sequence
  try {
    if (list || !selected.value) {
      const available = await client.value.projects()
      if (ticket !== sequence) return
      tasks.value = available
      listed.value = true
      if (!manager.value && !selected.value && available.length === 1) selected.value = available[0].id
    }
    // Rebuild the full view periodically for time budgets, filesystem checks
    // and preview grants that may expire without a durable task mutation.
    const ifCursor = polling && Date.now() - lastFull < 60_000 ? cursor : ''
    type Read = (Task & {cursor?:string}) | {unchanged:true; cursor:string}
    const next = selected.value
      ? await client.value.call<Read>('task.get',{taskId:selected.value,ifCursor}) : undefined
    if (ticket !== sequence) return
    lastRead = Date.now()
    if (next && 'unchanged' in next) {
      if (!ifCursor || next.cursor !== ifCursor || !task.value) throw new Error('Task changed. Refreshing…')
      idle++
      return
    }
    const previousCursor = cursor
    setCursor(next?.worker?.online === false ? '' : next?.cursor)
    lastFull = lastRead
    idle = polling && (!next || cursor === previousCursor) ? idle + 1 : 0
    // The relay can briefly return an offline snapshot without preview URLs
    // during an upgrade. Keep existing frames mounted but hidden and inert.
    // Keep new receipts that reached the server just before disconnection.
    // Once online, Comparison replaces only frames whose URLs changed.
    const previous = task.value
    task.value = next?.worker?.online === false && previous?.id === next.id &&
        previous.worker?.id === next.worker.id && previous.worker.taskId === next.worker.taskId
      ? {...previous, connected:false, worker:next.worker, events:next.events}
      : next
    if (next && !announced) {
      announced = true
      bridge?.send('agentic-design/ready')
    }
    error.value = ''
    document.title = next ? `${taskLabel(next)} · Agentic Design` : 'Agentic Design'
  } catch (reason) {
    if (ticket === sequence) {
      setCursor()
      if (!error.value) bridge?.send('agentic-design/error')
      error.value = message(reason)
      const previous = task.value
      if (previous?.worker) {
        if (reason instanceof DesignRequestError && [401,403,404].includes(reason.status)) {
          // Access ended. Do not retain revoked previews or the saved view.
          task.value = undefined
          tasks.value = tasks.value.filter(t => t.id !== previous.id)
          document.title = 'Agentic Design'
        } else {
          task.value = {...previous, connected:false, worker:{...previous.worker,online:false}}
        }
      }
    }
  } finally {
    if (ticket === sequence) {
      reading = false
      ready.value = true
      timer = setTimeout(() => refresh(false,true), wakeRequested ? 50 : delay())
    }
  }
}

function switchTask(event: Event) {
  open((event.target as HTMLSelectElement).value)
}
function open(id: string, link?:string){
  if (id === selected.value) return
  if (link && !manager.value) {
    const next=new URL(link)
    if(next.origin===location.origin) location.assign(next.href)
    return
  }
  const url = new URL(location.href)
  url.searchParams.delete('focus')
  url.searchParams.delete('confirmLock')
  url.searchParams.delete('round')
  if (id) url.searchParams.set('task', id)
  else url.searchParams.delete('task')
  history.replaceState(null, '', url)
  selected.value = id
  setCursor()
  if (id && !tasks.value.some(item=>item.id === id)) {
    tasks.value = []
    listed.value = false
  }
  task.value = undefined
  ready.value = false
  refresh(!id)
}

onMounted(() => {
  document.addEventListener('visibilitychange',wake)
  document.addEventListener('pointerdown',interacted,true)
  document.addEventListener('keydown',interacted,true)
  window.addEventListener('focus',wake)
  window.addEventListener('online',wake)
  window.addEventListener('pageshow',wake)
  if (server) {
    if (!gateway) window.addEventListener('storage', sessionChanged)
    window.addEventListener('hashchange', pairingLink)
    if (fragment.has('pair')) history.replaceState(null, '', location.pathname + location.search)
  }
  initialize(fragment.get('pair'))
  fragment.delete('pair')
})
onUnmounted(() => {
  ++sequence
  clearTimeout(timer)
  bridge?.dispose()
  changes?.close()
  document.removeEventListener('visibilitychange',wake)
  document.removeEventListener('pointerdown',interacted,true)
  document.removeEventListener('keydown',interacted,true)
  window.removeEventListener('focus',wake)
  window.removeEventListener('online',wake)
  window.removeEventListener('pageshow',wake)
  window.removeEventListener('storage', sessionChanged)
  window.removeEventListener('hashchange', pairingLink)
})
</script>

<template>
  <div v-if="studioUpdate" role="status" class="studio-update">
    <p v-if="gateway"><strong>Server v{{ studioUpdate }} is ready.</strong> Save unsent work, sync your local client and reopen Studio.</p>
    <template v-else>
      <p><strong>Studio v{{ studioUpdate }} is ready.</strong> Save unsent work before reloading.</p>
      <button class="primary" @click="reloadStudio"><RefreshCw /> Reload Studio</button>
    </template>
  </div>
  <header v-if="!tool" class="app-bar" :class="{shared:task?.worker}">
    <div class="brand">
      <img class="mark" :src="iconUrl" width="34" height="34" alt="" />
      <span>Agentic Design</span>
    </div>
    <button v-if="manager && selected" @click="open('')">Projects</button>
    <label v-if="task || (!manager && tasks.length)" class="picker task-picker" @pointerenter="manager && !listed && refresh(true,true)">
      <FolderGit2 :size="16" />
      <span :title="task && taskLabel(task)">{{ task ? taskLabel(task) : 'Choose task' }}</span>
      <ChevronDown v-if="manager && !listed || tasks.length > 1 || !task" :size="14" />
      <select v-if="manager && !listed || tasks.length > 1 || !task" aria-label="Coding task" :value="selected" @focus="!reading && refresh(true,true)" @change="switchTask">
        <option value="" disabled>Choose task</option>
        <option v-if="task && !listed" :value="task.id">{{ taskLabel(task) }}</option>
        <option v-for="item in tasks" :key="item.id" :value="item.id">
          {{ taskLabel(item) }} · {{ item.autoDelivery ? 'T3 inbox' : hostNames[item.host] }} · {{ item.id }}
        </option>
      </select>
    </label>
    <template v-if="task && client">
      <div class="story" :title="task.story">{{ story[0] }} <span v-if="story[1]">/</span> {{ story[1] }}</div>
      <span class="connection" :title="task.sessionId">
        <i :class="{ online: reachable }"></i>
        <span class="host">{{ task.autoDelivery ? 'T3 inbox' : hostNames[task.host] }}</span>
        <small>{{ reachable ? 'Connected' : 'Not connected' }}</small>
      </span>
      <AgentMenu v-if="!task.options?.archive" :key="task.id" :server="server" :client="client" :task="task" @refresh="refresh()" />
      <button class="icon" aria-label="Toggle conversation" title="Toggle conversation"
        :aria-expanded="panelOpen" @click="panelOpen = !panelOpen">
        <PanelRight :size="18" />
      </button>
    </template>
    <NetworkUpdates v-if="server && client && manager" :client="client" @studio-update="studioUpdate = $event" />
    <button v-if="server && client" class="forget" :aria-label="forgetLabel" :title="forgetLabel"
      @click="forgetBrowser(gateway); disconnect()"><LogOut /><span v-if="!task">{{ forgetLabel }}</span></button>
  </header>
  <div v-if="error && (task || server && listed && !selected)" class="offline" role="alert">
    Updates paused. {{ error }}
    <button @click="refresh(true)"><RefreshCw /> Retry now</button>
  </div>
  <ServerPair v-if="server && !client" :gateway="gateway" :busy="!ready" :error="error" @pair="initialize" />
  <ComparisonTool v-else-if="task && client && tool === 'comparison'" :key="task.id + '.comparison'" :task="task" :client="client"
    :selection="selection" @refresh="refresh()" @select="bridge?.select($event)" />
  <FeedbackTool v-else-if="task && client && tool === 'feedback'" :key="task.id + '.feedback'" :task="task" :client="client"
    :selection="selection" @refresh="refresh()" @select="bridge?.select($event)" />
  <Workspace v-else-if="task && client" :key="task.id" :task="task" :client="client" :server="server" :interrupted="!!error" v-model:panel-open="panelOpen"
    @refresh="refresh()" @open="open" />
  <Launch v-else-if="manager && client && ready && (!error || server && listed) && !selected" :server="server" :tasks="tasks" :client="client" @open="open" />
  <main v-else class="welcome dots">
    <LoaderCircle v-if="!ready" class="spin" aria-label="Loading workspace" />
    <section v-else-if="error" role="alert">
      <h1>Couldn’t open this workspace</h1>
      <p>{{ error }}</p>
      <button class="primary" @click="server ? initialize() : refresh(true)"><RefreshCw /> Try again</button>
    </section>
    <section v-else-if="tasks.length">
      <h1>Choose a coding task</h1>
      <p>Use the task menu above to open its canvas and conversation.</p>
    </section>
    <section v-else>
      <div class="mark"><Terminal /></div>
      <h1>Open a checkout</h1>
      <p>Open the local workspace to choose a checkout, start a standalone project or import an archive.</p>
      <code>design studio</code>
      <p>Open the workspace link printed by the CLI.</p>
    </section>
  </main>
</template>

<style scoped>
.studio-update { display: flex; flex-shrink: 0; align-items: center; justify-content: center; gap: 12px;
  padding: 8px 12px; background: var(--pale); color: #233975; font-size: 13px }
.studio-update button { white-space: nowrap; padding: 6px 10px }
.forget { margin-left: auto; white-space: nowrap; color: var(--muted) }
.connection ~ .forget, .updates + .forget { margin-left: 0 }
@media (max-width: 640px) {
  .app-bar { position: relative }
  .connection .host { display: none }
}
@media (max-width: 550px) {
  .app-bar:has(.forget) { gap: 3px; padding: 0 6px }
  .app-bar:has(.forget) .connection { display: none }
  .shared .brand, .shared .task-picker > svg:first-child { display: none }
  .shared .task-picker { padding-inline: 3px; gap: 3px; flex: 1 }
}
</style>
