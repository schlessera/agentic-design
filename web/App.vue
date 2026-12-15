<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { ChevronDown, FolderGit2, LoaderCircle, LogOut, PanelRight, RefreshCw, Terminal } from '@lucide/vue'
import iconUrl from '../assets/icon.svg'
import { DesignClient, DesignRequestError, type Task } from '../sdk/client'
import { hostNames, message, project, title } from './labels'
import Workspace from './Workspace.vue'
import Launch from './Launch.vue'
import AgentMenu from './AgentMenu.vue'
import ServerPair from './ServerPair.vue'
import NetworkUpdates from './NetworkUpdates.vue'
import { forgetBrowser, serverClient, serverKey } from './server-session'
import { connectWorkspace } from '../sdk/embed'
import type { DesignSelection } from '../sdk/inspector'

const fragment = new URLSearchParams(location.hash.slice(1))
const server = parent === window && !!document.querySelector('meta[name="design-server"][content="1"]')
const gateway = server && !!document.querySelector('meta[name="design-client"][content="1"]')
const forgetLabel = gateway ? 'Disconnect this tab' : 'Forget this browser'
const studio = server || (new URL(location.href).searchParams.get('studio') === '1' && parent === window)
const manager = ref(false)
const client = shallowRef<DesignClient>()
let announced = false
const bridge = connectWorkspace(async () => {
  await refresh(true)
  if (task.value && !error.value) bridge?.send('agentic-design/task')
})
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
  if (ticket === sequence) await refresh(true)
}
const tasks = shallowRef<Task[]>([])
const listed = ref(false)
const selected = ref(new URL(location.href).searchParams.get('task') ?? '')
const task = shallowRef<Task>()
const ready = ref(false)
const error = ref('')
const panelOpen = ref(!matchMedia('(max-width: 860px)').matches)
const story = computed(() => title(task.value?.story ?? ''))
const taskLabel = (t: Task) => t.worker ? t.worker.name + ' · ' + project(t) : project(t)

let timer: ReturnType<typeof setTimeout>
let sequence = 0

function disconnect(reason = '') {
  ++sequence
  clearTimeout(timer)
  client.value = undefined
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
async function refresh(list = false) {
  if (!client.value) return
  clearTimeout(timer)
  const ticket = ++sequence
  try {
    if (list || !selected.value) {
      const available = await client.value.tasks()
      if (ticket !== sequence) return
      tasks.value = available
      listed.value = true
      if (!manager.value && !selected.value && available.length === 1) selected.value = available[0].id
    }
    const next = selected.value ? await client.value.get(selected.value) : undefined
    if (ticket !== sequence) return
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
      ready.value = true
      timer = setTimeout(() => refresh(), error.value || document.hidden ? 4000 : 1200)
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
  url.searchParams.delete('round')
  if (id) url.searchParams.set('task', id)
  else url.searchParams.delete('task')
  history.replaceState(null, '', url)
  selected.value = id
  task.value = undefined
  ready.value = false
  refresh(true)
}

onMounted(() => {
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
  window.removeEventListener('storage', sessionChanged)
  window.removeEventListener('hashchange', pairingLink)
})
</script>

<template>
  <header class="app-bar" :class="{shared:task?.worker}">
    <div class="brand">
      <img class="mark" :src="iconUrl" width="34" height="34" alt="" />
      <span>Agentic Design</span>
    </div>
    <button v-if="manager && selected" @click="open('')">Projects</button>
    <label v-if="task || (!manager && tasks.length)" class="picker task-picker">
      <FolderGit2 :size="16" />
      <span :title="task && taskLabel(task)">{{ task ? taskLabel(task) : 'Choose task' }}</span>
      <ChevronDown v-if="tasks.length > 1 || !task" :size="14" />
      <select v-if="tasks.length > 1 || !task" aria-label="Coding task" :value="selected" @focus="refresh(true)" @change="switchTask">
        <option value="" disabled>Choose task</option>
        <option v-for="item in tasks" :key="item.id" :value="item.id">
          {{ taskLabel(item) }} · {{ hostNames[item.host] }} · {{ item.id }}
        </option>
      </select>
    </label>
    <template v-if="task && client">
      <div class="story" :title="task.story">{{ story[0] }} <span v-if="story[1]">/</span> {{ story[1] }}</div>
      <span class="connection" :title="task.sessionId">
        <i :class="{ online: task.connected && !error }"></i>
        {{ hostNames[task.host] }}
      </span>
      <AgentMenu v-if="!task.options?.archive" :key="task.id" :server="server" :client="client" :task="task" @refresh="refresh()" />
      <button class="icon" aria-label="Toggle conversation" title="Toggle conversation"
        :aria-expanded="panelOpen" @click="panelOpen = !panelOpen">
        <PanelRight :size="18" />
      </button>
    </template>
    <NetworkUpdates v-if="server && client && manager" :client="client" />
    <button v-if="server && client" class="forget" :aria-label="forgetLabel" :title="forgetLabel"
      @click="forgetBrowser(gateway); disconnect()"><LogOut /><span v-if="!task">{{ forgetLabel }}</span></button>
  </header>
  <div v-if="error && (task || server && listed && !selected)" class="offline" role="alert">
    Updates paused. {{ error }}
    <button @click="refresh(true)"><RefreshCw /> Retry now</button>
  </div>
  <ServerPair v-if="server && !client" :gateway="gateway" :busy="!ready" :error="error" @pair="initialize" />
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
.forget { margin-left: auto; white-space: nowrap; color: var(--muted) }
.connection ~ .forget, .updates + .forget { margin-left: 0 }
@media (max-width: 550px) {
  .app-bar:has(.forget) { gap: 3px; padding: 0 6px }
  .app-bar:has(.forget) .connection { display: none }
  .shared .brand, .shared .task-picker > svg:first-child { display: none }
  .shared .task-picker { padding-inline: 3px; gap: 3px; flex: 1 }
}
</style>
