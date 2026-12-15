<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { ChevronDown, FolderGit2, LoaderCircle, PanelRight, RefreshCw, Terminal } from '@lucide/vue'
import iconUrl from '../assets/icon.svg'
import { DesignClient, type Task } from '../sdk/client'
import { hostNames, message, project, title } from './labels'
import Workspace from './Workspace.vue'
import Launch from './Launch.vue'
import AgentMenu from './AgentMenu.vue'
import { connectWorkspace } from '../sdk/embed'
import type { DesignSelection } from '../sdk/inspector'

const fragment = new URLSearchParams(location.hash.slice(1))
const studio = new URL(location.href).searchParams.get('studio') === '1' && parent === window
const manager = ref(false)
const client = new DesignClient()
let announced = false
const bridge = connectWorkspace(async () => {
  await refresh(true)
  if (task.value && !error.value) bridge?.send('agentic-design/task')
})
async function initialize() {
  try {
    if (studio) manager.value = (await client.call<{manager:boolean}>('workspace.info', {})).manager
    if (selected.value && fragment.has('selection')) {
      const selection = JSON.parse(fragment.get('selection')!) as DesignSelection
      await client.call('comparison.set', {taskId:selected.value, view:selection.explorer==='app'?'screen':'component', selection:{...selection, match:'unverified'},
        width:selection.width, height:selection.height, theme:selection.theme})
    }
  } catch (reason) {
    error.value=message(reason)
    ready.value=true
    bridge?.send('agentic-design/error')
    return
  }
  await refresh(true)
}
const tasks = shallowRef<Task[]>([])
const selected = ref(new URL(location.href).searchParams.get('task') ?? '')
const task = shallowRef<Task>()
const ready = ref(false)
const error = ref('')
const panelOpen = ref(!matchMedia('(max-width: 860px)').matches)
const story = computed(() => title(task.value?.story ?? ''))

let timer: ReturnType<typeof setTimeout>
let sequence = 0

// A response from a previous task or an older poll must never replace a newer snapshot.
async function refresh(list = false) {
  clearTimeout(timer)
  const ticket = ++sequence
  try {
    if (list || !selected.value) {
      const available = await client.tasks()
      if (ticket !== sequence) return
      tasks.value = available
      if (!manager.value && !selected.value && available.length === 1) selected.value = available[0].id
    }
    const next = selected.value ? await client.get(selected.value) : undefined
    if (ticket !== sequence) return
    task.value = next
    if (next && !announced) {
      announced = true
      bridge?.send('agentic-design/ready')
    }
    error.value = ''
    document.title = next ? `${project(next)} · Agentic Design` : 'Agentic Design'
  } catch (reason) {
    if (ticket === sequence) {
      if (!error.value) bridge?.send('agentic-design/error')
      error.value = message(reason)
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

onMounted(initialize)
onUnmounted(() => { ++sequence; clearTimeout(timer); bridge?.dispose() })
</script>

<template>
  <header class="app-bar">
    <div class="brand">
      <img class="mark" :src="iconUrl" width="32" height="32" alt="" />
      <span>Agentic Design</span>
    </div>
    <button v-if="manager && task" @click="open('')">Projects</button>
    <label v-if="task || (!manager && tasks.length)" class="picker task-picker">
      <FolderGit2 :size="16" />
      <span>{{ task ? project(task) : 'Choose task' }}</span>
      <ChevronDown v-if="tasks.length > 1 || !task" :size="14" />
      <select v-if="tasks.length > 1 || !task" aria-label="Coding task" :value="selected" @focus="refresh(true)" @change="switchTask">
        <option value="" disabled>Choose task</option>
        <option v-for="item in tasks" :key="item.id" :value="item.id">
          {{ project(item) }} · {{ hostNames[item.host] }} · {{ item.id }}
        </option>
      </select>
    </label>
    <template v-if="task">
      <div class="story" :title="task.story">{{ story[0] }} <span v-if="story[1]">/</span> {{ story[1] }}</div>
      <span class="connection" :title="task.sessionId">
        <i :class="{ online: task.connected && !error }"></i>
        {{ hostNames[task.host] }}
      </span>
      <AgentMenu v-if="!task.options?.archive" :client="client" :task="task" @refresh="refresh()" />
      <button class="icon" aria-label="Toggle conversation" title="Toggle conversation"
        :aria-expanded="panelOpen" @click="panelOpen = !panelOpen">
        <PanelRight :size="18" />
      </button>
    </template>
  </header>
  <div v-if="error && task" class="offline" role="alert">
    Updates paused. {{ error }}
    <button @click="refresh(true)"><RefreshCw /> Retry now</button>
  </div>
  <Workspace v-if="task" :key="task.id" :task="task" :client="client" v-model:panel-open="panelOpen"
    @refresh="refresh()" @open="open" />
  <Launch v-else-if="manager && ready && !error && !selected" :tasks="tasks" :client="client" @open="open" />
  <main v-else class="welcome dots">
    <LoaderCircle v-if="!ready" class="spin" aria-label="Loading workspace" />
    <section v-else-if="error" role="alert">
      <h1>Couldn’t open this workspace</h1>
      <p>{{ error }}</p>
      <button class="primary" @click="refresh(true)"><RefreshCw /> Try again</button>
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
