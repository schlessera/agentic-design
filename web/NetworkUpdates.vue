<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { ArrowUpCircle, Check, CircleAlert, ExternalLink, Laptop, LoaderCircle, Server, X } from '@lucide/vue'
import type { DesignClient } from '../sdk/client'
import type { Fleet } from '../scripts/network-update'
import { message } from './labels'

type Status = Awaited<ReturnType<Fleet['studio']>>
type Machine = Status['server']
const ReleaseNotes = defineAsyncComponent(() => import('./ReleaseNotes.vue'))
const props = defineProps<{client:DesignClient}>()
const emit = defineEmits<{studioUpdate:[version:string]}>()
const state = shallowRef<Status>()
const root = ref<HTMLElement>()
const button = ref<HTMLButtonElement>()
const open = ref(false), sending = ref(false), disconnected = ref(false)
const error = ref('')
const offered = computed(() => state.value?.offer)
// Compare the runtime that served this document with the live server. A new
// offer or a worker finishing its update doesn't change Studio's assets.
const loaded = document.querySelector<HTMLMetaElement>('meta[name="design-studio-version"]')?.content ?? ''
const stable = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/
const studioUpdate = computed(() => {
  const server = state.value?.server
  if (disconnected.value || state.value?.running || !server?.online || server.phase !== 'current') return ''
  const live = server.version ?? ''
  return stable.test(loaded) && stable.test(live) && live.localeCompare(loaded,'en',{numeric:true}) > 0 ? live : ''
})
watch(studioUpdate,version => emit('studioUpdate',version))
// Use GitHub's generated heading in the title row instead of repeating it.
const changelog = computed(() => {
  const notes = state.value?.release.notes ?? ''
  const heading = /^## (What['’]s Changed)[ \t]*\n/i.exec(notes)
  return heading
    ? {title:heading[1],body:notes.slice(heading[0].length).trimStart()}
    : {title:'What’s new',body:notes}
})
const allowed = computed(() => offered.value && state.value?.admin && !sending.value && !disconnected.value)
const machines = computed(() => state.value ? [...state.value.workers,state.value.server] : [])
const active = computed(() => machines.value.find(m => m.id === state.value?.next)
  ?? machines.value.find(m => m.online && m.image && m.phase === 'failed')
  ?? machines.value.find(m => m.online && m.image))
const paused = computed(() => active.value && (!active.value.online || active.value.phase === 'failed'))
const title = computed(() => {
  if (sending.value) return 'Checking release…'
  if (disconnected.value) return 'Reconnecting to server…'
  if (state.value?.running) return paused.value ? 'Update paused' : 'Updating to ' + state.value.target
  if (active.value?.image) return paused.value ? 'Docker image update failed' : 'Preparing Docker image'
  if (offered.value) return 'Update available'
  if (state.value?.release.error) return 'Update check unavailable'
  return 'Server up to date'
})
const action = computed(() => state.value?.running ? 'Approve server update' : 'Update to ' + offered.value)
const label = computed(() => allowed.value ? action.value : title.value + (offered.value ? ' · ' + offered.value : ''))

function status(m:Machine) {
  const s = state.value!
  if (!m.online) return 'Offline'
  if (m.image) return m.phase === 'failed' ? 'Docker image failed · retrying' : 'Preparing Docker image'
  if (m.phase === 'failed') return 'Failed · retrying'
  if (m.phase === 'waiting for idle') return m.reason || 'Waiting for idle'
  if (m.phase === 'downloading') return 'Downloading'
  if (m.phase === 'restarting') return 'Restarting'
  if (m.queued) return 'Queued'
  if (m.id === 'server' && s.running && !s.serverApproved) return 'Approval needed'
  if (!m.automatic && m.id !== 'server' && (m.behind || offered.value && m.version !== offered.value)) return 'Manual update'
  if (m.id === s.next) return 'Preparing'
  if (m.behind) return 'Catching up'
  return offered.value && m.version !== offered.value ? 'Online' : 'Current'
}

let timer:ReturnType<typeof setTimeout>, closeTimer:ReturnType<typeof setTimeout>
let sequence = 0, lastActive = 0, lastSignal = 0, touch = false

function schedule(delay:number) {
  clearTimeout(timer)
  timer = setTimeout(() => refresh(), delay)
}

async function refresh(version?:string) {
  if (sending.value) return
  const ticket = ++sequence
  clearTimeout(timer)
  const interacting = Date.now() - lastActive < 6000 ||
    (document.hasFocus() && document.activeElement instanceof HTMLIFrameElement)
  if (version) {
    sending.value = true
    error.value = ''
  } else if (interacting) lastSignal = Date.now()
  try {
    const next = version ? await props.client.call<Status>('updates.start',{version})
      : await props.client.call<Status>('updates.status',interacting ? {active:true} : {})
    if (ticket !== sequence) return
    if (next.running || next.offer !== offered.value) error.value = ''
    state.value = next
    disconnected.value = false
  } catch (reason) {
    if (ticket !== sequence) return
    // A lost response doesn't mean that a restart request failed. Re-read the
    // durable state without re-sending a mutation or reloading this tab.
    if (version) error.value = message(reason)
    else disconnected.value = true
  } finally {
    if (ticket === sequence) {
      sending.value = false
      schedule(disconnected.value || error.value || state.value?.running || active.value?.image ? 1800
        : open.value ? 4000 : interacting ? 12_000 : document.hidden ? 60_000 : 30_000)
    }
  }
}

function show() {
  clearTimeout(closeTimer)
  if (!open.value) {
    open.value = true
    if (!sending.value) schedule(100)
  }
}
function leave() {
  clearTimeout(closeTimer)
  closeTimer = setTimeout(() => {
    if (!root.value?.matches(':hover, :focus-within')) open.value = false
  },180)
}
function close() {
  if (root.value?.contains(document.activeElement)) button.value?.focus()
  open.value = false
}
function start() {
  if (allowed.value) refresh(offered.value)
}
function click(e:MouseEvent) {
  show()
  if (!touch || e.detail === 0) start()
  touch = false
}

function interaction(event:Event) {
  if (root.value?.contains(event.target as Node)) return
  if (event instanceof KeyboardEvent && event.key === 'Escape') { open.value = false; return }
  if (event.type === 'pointerdown') open.value = false
  lastActive = Date.now()
  if (!sending.value && lastActive - lastSignal > 4000) refresh()
}
function wake() {
  if (!sending.value && !document.hidden) schedule(100)
}
function previewFocus() {
  // Focus crossing the iframe boundary does not deliver a pointer event
  // to Studio. Renew its interaction lease before an idle restart.
  if (!sending.value) schedule(100)
}
onMounted(() => {
  refresh()
  document.addEventListener('visibilitychange',wake)
  window.addEventListener('focus',wake)
  window.addEventListener('online',wake)
  window.addEventListener('blur',previewFocus)
  document.addEventListener('keydown',interaction,true)
  document.addEventListener('pointerdown',interaction,true)
  document.addEventListener('input',interaction,true)
})
onUnmounted(() => {
  sequence++
  clearTimeout(timer)
  clearTimeout(closeTimer)
  document.removeEventListener('visibilitychange',wake)
  window.removeEventListener('focus',wake)
  window.removeEventListener('online',wake)
  window.removeEventListener('blur',previewFocus)
  document.removeEventListener('keydown',interaction,true)
  document.removeEventListener('pointerdown',interaction,true)
  document.removeEventListener('input',interaction,true)
})
</script>

<template>
  <div ref="root" class="updates" :class="{announcing:studioUpdate}" @mouseenter="show" @mouseleave="leave" @focusin="show" @focusout="leave"
    @keydown.esc.stop.prevent="close">
    <button v-if="state" ref="button" class="icon trigger" :class="{available:offered, running:state.running}"
      :aria-expanded="open" :aria-label="label" aria-controls="network-update-details"
      @pointerdown="touch=$event.pointerType==='touch'" @click="click">
      <CircleAlert v-if="paused || disconnected || state.release.error" :size="18" class="warning"/>
      <LoaderCircle v-else-if="sending || state.running || active?.image" :size="18" class="spin"/>
      <ArrowUpCircle v-else :size="19"/>
      <i v-if="offered" />
    </button>
    <section v-if="open && state" id="network-update-details" aria-label="Network updates">
      <div class="top">
        <h2 aria-live="polite">{{ title }}</h2>
        <span v-if="offered && !state.running" class="tag">v{{ offered }}</span>
        <button class="icon" aria-label="Close update details" @click="close"><X/></button>
      </div>
      <p v-if="disconnected">Waiting for the server to return. You can leave this tab open.</p>
      <p v-else-if="paused" class="warning">{{active?.name}} {{active?.online?'will retry shortly.':'must reconnect before the update can continue.'}}</p>
      <p v-else-if="state.running || offered">Automatic workers update one at a time, then the server. Busy machines wait until idle.</p>
      <p v-else-if="state.release.error">{{state.release.error}}</p>
      <ul aria-label="Machines">
        <li v-for="node in machines" :key="node.id">
          <component :is="node.id==='server'?Server:Laptop" />
          <div class="identity"><strong>{{node.name}}</strong><small>{{node.id==='server'?'Server':'Worker'}}{{node.version?' · v'+node.version:''}}</small></div>
          <span class="phase" :class="{warning:node.phase==='failed', live:node.id===state.next && node.online}">
            <Check v-if="status(node)==='Current'" :size="13"/>{{status(node)}}
          </span>
        </li>
      </ul>
      <div v-if="state.release.url" class="changes">
        <div class="row"><h3>{{changelog.title}}</h3>
          <a :href="state.release.url" target="_blank" rel="noopener noreferrer">Full changelog <ExternalLink :size="12"/></a>
        </div>
        <ReleaseNotes v-if="changelog.body" :notes="changelog.body"/>
        <p v-else>Couldn’t load the release notes. Check GitHub for details.</p>
      </div>
      <p v-if="error" role="alert" class="warning">{{error}}</p>
      <button v-if="offered && state.admin" class="primary" :disabled="!allowed" @click="start">
        <LoaderCircle v-if="sending" class="spin"/><ArrowUpCircle v-else/>{{ state.running ? 'Approve server restart' : 'Update network' }}
      </button>
      <p v-else-if="offered" class="permission">An administrator can start this update. Pair with a new <code>--admin</code> invitation to enable updates here.</p>
    </section>
  </div>
</template>

<style scoped>
.updates { position:relative; flex-shrink:0; margin-left:auto }
.connection ~ .updates { margin-left:0 }
.trigger { position:relative }
.trigger.available,.trigger.running,.trigger[aria-expanded=true] { color:var(--blue); background:var(--pale) }
.trigger i { position:absolute; top:2px; right:2px; background:var(--blue); box-shadow:0 0 0 2px white }
section { position:absolute; z-index:100; right:-8px; top:calc(100% + 9px); width:min(364px,calc(100vw - 20px));
  max-height:calc(100dvh - 68px); overflow:auto; scrollbar-width:thin; overscroll-behavior:contain;
  border-radius:14px; padding:16px; background:white; border:1px solid var(--line); font-size:13px;
  box-shadow:0 3px 8px #0e1a3610,0 16px 46px #0e1a361c }
.top,.row,a,li,.phase { display:flex; align-items:center; gap:8px }
.top { margin-bottom:6px; min-height:24px }
.top button { margin:-5px -5px -5px auto }
h2 { font-size:15px; font-weight:650; letter-spacing:-.03em }
h3 { margin:0; font-size:13px; font-weight:630 }
p,small,li>svg,.phase { color:var(--muted) }
ul { list-style:none; padding:0; margin:10px 0 0 }
li { padding:9px 0; gap:11px; border-top:1px solid var(--line) }
.identity { min-width:0 }
strong,small { display:block; overflow-wrap:anywhere }
strong { font-weight:550 }
.phase { font-size:12px; line-height:1.35; text-align:right; max-width:48%; margin-left:auto; gap:4px }
.phase svg { color:var(--green) }
.live { color:var(--blue) }
.warning { color:#9c4a0b }
.changes,.permission { border-top:1px solid var(--line); padding-top:12px }
.changes p { margin-top:7px }
a { margin-left:auto; color:var(--blue); gap:5px; font-size:12px; text-decoration:none }
a:hover { text-decoration:underline }
.primary { width:100%; margin-top:15px }
[role=alert] { margin-top:12px }
.announcing section { max-height:calc(100dvh - 68px - 6rem) }
@media (max-width:640px) {
  .updates { position:static }
  section { right:10px; top:54px }
}
</style>
