<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import {
  ArrowUp, Check, CheckCheck, ChevronDown, CircleAlert, CornerDownRight, Image as ImageIcon, ImageOff,
  Info, LoaderCircle, MessageSquare, RefreshCw, ScanLine, Sparkles, X, Plus, LockKeyhole,
  Download, FileDiff, LayoutGrid, PanelsTopLeft, Link2, LockKeyholeOpen, Images, Unplug, Server, FolderGit2, CodeXml,
} from '@lucide/vue'
import type { AgentCandidate, Artifact, ComparisonSettings, DesignClient, ExportInput, Feedback, Material, Observation, ObservationContext, Reference, Revision, Task } from '../sdk/client'
import Comparison from './Comparison.vue'
import { useActivity } from './activity'
import Adaptation from './Adaptation.vue'
import Materials from './Materials.vue'
import FeatureTasks from './FeatureTasks.vue'
import PatchReview from './PatchReview.vue'
import Implementation from './Implementation.vue'
import StatePanel from './StatePanel.vue'
import { activeRevisions, groups, settings, stepUrl, type Tile } from './board'
import { builtOn, current, evidenceLabels, hostNames, message } from './labels'

const props = defineProps<{ task: Task; client: DesignClient; server?: boolean; interrupted?: boolean }>()
const track = useActivity(props.client, props.task.id)
const offline = computed(() => props.task.worker?.online === false)
let disconnected = 0
watch(() => offline.value || props.interrupted, down => {
  if (down) {
    disconnected = performance.now()
    track('offline')
  } else if (disconnected) {
    track('reconnected', {durationMs:performance.now()-disconnected})
    disconnected = 0
  }
}, {immediate:true})
const checkoutMachine = computed(() => props.task.worker?.name ?? (props.server ? 'Studio server' : 'This machine'))
const hasRemoteBuilds = computed(() => props.task.previewBuild || props.task.revisions.some(r => r.buildServer))
const panelOpen = defineModel<boolean>('panelOpen', { required: true })
const emit = defineEmits<{ refresh: []; open: [id: string, url?: string] }>()
const board = ref<InstanceType<typeof Comparison>>()
const stateBoard = ref<InstanceType<typeof Comparison>>()
const materials = ref<InstanceType<typeof Materials>>()
const related = ref<InstanceType<typeof FeatureTasks>>()
const modeKey = 'design.board.' + props.task.id
type Mode = 'explore' | 'states' | 'implement' | 'review'
const mode = ref<Mode>(sessionStorage.getItem(modeKey) === 'states' && props.task.lockedId ? 'states' : 'explore')
track('open')
watch(mode, value => track(value))
watch(panelOpen, open => track(open ? 'conversation.open' : 'conversation.close'))
const caseId = ref('')
const cases = computed(() => props.task.cases ?? [])
const selectedCase = computed(() => cases.value.find(c => c.id === caseId.value))
const archive = computed(() => props.task.options?.archive)
const pendingCases = computed(() => cases.value.filter(c => c.status !== 'ready'))
const locked = computed(() => props.task.revisions.find(r => r.id === props.task.lockedId))
const replacement = computed(() => props.task.revisions.find(r => !r.superseded &&
  (r.id === props.task.pendingLock?.replacementId || (locked.value?.superseded && r.label === locked.value.label))))
const saving = ref(false)
const references = ref<Reference[]>([])
const citations = ref<Material[]>([])
const cited = (text: string) => props.task.materials?.filter(m => text.includes('[reference ' + m.id + ']')) ?? []
const displayText = (text: string) => cited(text).reduce((s, item) => s.replaceAll('[reference ' + item.id + ']',''),text).trimEnd()
const count = ref<number | 'ask'>(0)
const redirect = ref(false)
const region = ref('')
const role = ref<Reference['role']>('preference')
const referenceRegion = ref('')
const referenceDialog = ref<HTMLDialogElement>()
const lockDialog = ref<HTMLDialogElement>()
const lockTarget = shallowRef<Revision>()
const lockRegion = ref('')
const lockError = ref('')
const exportDialog = ref<HTMLDialogElement>()
const exportError = ref('')
const sourceTarget = shallowRef<Revision>()
const exporting = ref(false)
const exportScope = ref<'selected' | 'round' | 'cases'>('round')
const format = ref<ExportInput['format']>('png')
const artifact = shallowRef<Artifact>()
const conversation = ref<HTMLElement>()
const taskDetails = ref<HTMLDetailsElement>()
const input = ref<HTMLTextAreaElement>()
const imageDialog = ref<HTMLDialogElement>()
const historyDialog = ref<HTMLDialogElement>()
const earlier = shallowRef<Revision>()
const earlierView = ref<'component' | 'screen'>('component')
const earlierStep = ref('')
const earlierUrl = computed(() => {
  const active = earlier.value && revision(earlier.value.id)
  return !offline.value && active && stepUrl(active, earlierView.value, earlierStep.value)
})
const refreshing = ref(false)
const preview = ref('')
const text = ref('')
const error = ref('')
const sending = ref(false)
const deciding = ref(false)
const capturing = ref('')
const revisionId = ref('')
const archiveFilter = ref('')
const pages = computed(() => archive.value?.pages ?? [])
const archivePages = computed(() => pages.value.filter(p => p.path.toLowerCase().includes(archiveFilter.value.trim().toLowerCase())))
const globalGaps = computed(() => (archive.value?.gaps ?? []).filter(gap => !pages.value.some(p => gap.startsWith(p.path+' — '))))
const observation = shallowRef<Observation>()
const delivery = { saved: 'Saved', received: 'Received', acted: 'Acted on' }
const originProgress = {
  pending: 'Saved · Sending to T3',
  queued: 'Queued in T3',
  waiting: 'Saved · Resolve the open question or approval in T3',
  retrying: 'Saved · Retrying T3 delivery',
  paused: 'Saved · Check task limits before continuing',
  disconnected: 'Saved · Reconnect the original T3 thread',
}
const delegation = { none: 'No delegation', agent: 'Agent-reported', host: 'Host-confirmed', user: 'User-confirmed' }
const budget = computed(() => props.task.automation?.remaining)
const spend = computed(() => props.task.automation?.spend)
const paused = computed(() => spend.value?.hostReason || spend.value?.reason ||
  (props.task.decision === 'agent' ? props.task.automation?.stopReason : undefined))

const revisions = computed(() => activeRevisions(props.task).filter(r => r.status === 'ready' || (r.refreshed && r.status === 'pending')))
const pendingSlots = computed(() => groups(props.task).at(-1)?.items.filter(r => !r.caseId && r.status !== 'ready' && !r.refreshed) ?? [])
const revision = (id?: string) => props.task.revisions.find(r => r.id === id)
const describeRevision = (r?: Revision) => r?.superseded ? r.label + ' · earlier' : r?.label
const describe = (ref: Reference) => {
  const r = revision(ref.revisionId)
  const step = ref.step && (r?.catalog?.find(item => item.id === ref.step)?.title || ref.step)
  return [external(ref) ? ref.taskId?.slice(0, 6) : '', describeRevision(r) ?? ref.label, step, ref.region].filter(Boolean).join(' · ')
}
function external(ref: Reference) {
  return ref.taskId && ref.taskId !== props.task.id && ref.taskId !== props.task.worker?.taskId
}
const alternatives = computed(() => revisions.value.filter(r => !current(r)))
const selected = computed(() => revision(revisionId.value))
const evidence = computed(() => selected.value?.observations ?? [])
const evidenceImage = computed(() => observation.value && props.client.imageUrl(observation.value))
const result = (id?: string) => props.task.revisions.find(r => r.id === id && r.status === 'ready' && r.role !== 'implementation')
const events = computed(() => props.task.events.map(event => {
  const source = revision(event.revisionId)
  return {
    ...event,
    materials: cited(event.text),
    displayText: displayText(event.text),
    source,
    image: source?.observations.find(o => o.id === event.observationId),
    responses: (event.resultIds?.length ? event.resultIds : [event.resultId]).map(result).filter((r): r is Revision => !!r),
  }
}))
const unlinked = computed(() => alternatives.value.filter(r => !events.value.some(e => e.responses.some(visible => visible.id === r.id))))

async function openImage(obs: Observation) {
  try {
    preview.value = await props.client.loadImage(props.task.id, obs)
    if (preview.value) imageDialog.value?.showModal()
  } catch (reason) { error.value = 'Image unavailable. ' + message(reason) }
}

// Leaving the task or reloading the tab keeps an unsent draft with everything it refers to.
type Draft = Omit<Feedback, 'requestId'>
const draftKey = 'design.draft.' + props.task.id
const drafting = computed(() => !!(text.value.trim() || references.value.length || citations.value.length))
const compose = (): Draft => ({
  text: [text.value.trim(), ...citations.value.map(item => '[reference ' + item.id + ']')].join('\n'),
  count: mode.value === 'explore' && !redirect.value && count.value !== 'ask' ? count.value || undefined : undefined,
  ask: mode.value === 'explore' && count.value === 'ask' || undefined,
  redirect: redirect.value || undefined,
  region: region.value.trim() || observation.value?.region || undefined,
  references: references.value.length ? references.value : undefined,
  caseId: mode.value === 'states' ? selectedCase.value?.id : undefined,
  revisionId: revisionId.value || undefined,
  observationId: observation.value?.id,
})
// A lost acknowledgment can safely reuse the same request ID, even after reloading the tab.
const storageKey = 'design.pending.' + props.task.id
const retry = shallowRef<Feedback>()
const duplicate = shallowRef<Feedback>()
const stored = sessionStorage.getItem(storageKey)
function restore(pending: Draft) {
  text.value = displayText(pending.text)
  citations.value = cited(pending.text)
  references.value = pending.references ?? []
  count.value = pending.ask ? 'ask' : pending.count ?? 0
  redirect.value = !!pending.redirect
  if (pending.caseId) caseId.value = pending.caseId
  revisionId.value = pending.revisionId ?? ''
  region.value = pending.region ?? ''
  observation.value = evidence.value.find(o => o.id === pending.observationId)
}
function resume(pending: Feedback) {
  retry.value = pending
  restore(pending)
}
if (stored) resume(JSON.parse(stored))
const draft = stored ? null : sessionStorage.getItem(draftKey)
if (draft) restore(JSON.parse(draft))
watch(() => drafting.value && !retry.value ? JSON.stringify(compose()) : '', value => {
  if (value) sessionStorage.setItem(draftKey, value)
  else sessionStorage.removeItem(draftKey)
})
function acknowledge(id: string) {
  if (retry.value?.requestId !== id) return
  sessionStorage.removeItem(storageKey)
  retry.value = undefined
  error.value = ''
  text.value = ''
  references.value = []
  citations.value = []
  count.value = 0
  redirect.value = false
  region.value = ''
  observation.value = undefined
}
watch(events, list => {
  if (!retry.value) return
  const confirmed = list.find(e => e.requestId === retry.value?.requestId)
  if (confirmed) acknowledge(confirmed.requestId)
}, { immediate: true })
if (archive.value && !revisionId.value) revisionId.value = revisions.value[0]?.id ?? ''
watch(mode, value => {
  sessionStorage.setItem(modeKey, value)
  if (retry.value) return
  observation.value = undefined
  region.value = ''
  redirect.value = false
  if (value === 'states') {
    const next = selectedCase.value ?? pendingCases.value[0] ?? cases.value[0]
    caseId.value = next?.id ?? ''
    revisionId.value = next?.revisionId ?? props.task.lockedId ?? ''
  } else if (value === 'explore') {
    revisionId.value = props.task.lockedId ?? alternatives.value.at(-1)?.id ?? ''
  } else revisionId.value = props.task.lockedId ?? ''
}, { immediate: mode.value === 'states' && !draft })
watch([() => props.task.lockedId, cases], ([id]) => {
  if (!id) { mode.value = 'explore'; return }
  // Keep what a draft refers to. Text typed before the first case loads has no target yet.
  if (retry.value || text.value && revisionId.value || observation.value || capturing.value) return
  if (mode.value === 'states') {
    const next = selectedCase.value ?? pendingCases.value[0] ?? cases.value[0]
    caseId.value = next?.id ?? ''
    revisionId.value = next?.revisionId ?? id
  } else if (mode.value === 'review' || selected.value?.superseded) revisionId.value = id
})
watch(pendingSlots, list => { if (!list.length && !retry.value) redirect.value = false })
watch([() => events.value.length, () => alternatives.value.length, panelOpen, () => events.value.filter(e => e.reply).length], (_next, old) => {
  const el = conversation.value
  if (old && el && el.scrollHeight - el.scrollTop - el.clientHeight > 70 && old[2]) return
  nextTick(() => { if (conversation.value) conversation.value.scrollTop = conversation.value.scrollHeight })
}, { immediate: true })

function activate(tile: Tile) {
  if (retry.value) return
  track('select', {revisionId:tile.revision?.id})
  revisionId.value = tile.revision?.id ?? ''
  caseId.value = tile.state?.id ?? ''
  observation.value = undefined
  region.value = ''
}
async function visit(id: string, explore = false) {
  const item = revision(id)
  if (!item) return
  if (item.superseded) {
    earlier.value = item
    earlierView.value = props.task.view ?? 'component'
    earlierStep.value = ''
    historyDialog.value?.showModal()
    return
  }
  mode.value = item.caseId && !explore && locked.value ? 'states' : 'explore'
  if (archive.value) revisionId.value = id
  if (matchMedia('(max-width: 860px)').matches) panelOpen.value = false
  await nextTick()
  if (item.caseId && mode.value === 'states') visitCase(item.caseId)
  else {
    board.value?.navigate(id)
    if (!retry.value) { revisionId.value = id; observation.value = undefined }
  }
}
onMounted(async () => {
  const url = new URL(location.href)
  const params = url.searchParams
  const confirm = params.get('confirmLock')
  if (confirm) {
    params.delete('confirmLock')
    history.replaceState(null, '', url)
  }
  if (retry.value || draft && !confirm) return
  const focus = params.get('focus')
  if (focus) {
    await visit(focus, true)
    if (confirm === focus && selected.value?.id === focus && !offline.value && !archive.value &&
        selected.value.status === 'ready' && !selected.value.superseded && selected.value.label !== 'Current') askLock()
    return
  }
  const row = groups(props.task).findIndex(group => group.number === Number(params.get('round')))
  if (row < 0) return
  mode.value = 'explore'
  await nextTick()
  board.value?.chooseRow(row)
})
async function revisit(ref: Reference, comparison?: ComparisonSettings) {
  track('revisit', {revisionId:ref.revisionId})
  if (external(ref)) { related.value?.open(ref); return }
  const observation = revision(ref.revisionId)?.observations.find(o => o.id === ref.observationId)
  const view = observation?.view ?? ref.view
  const step = observation?.step ?? ref.step ?? comparison?.step ?? ''
  if (revision(ref.revisionId)?.superseded) {
    await visit(ref.revisionId)
    if (view) earlierView.value = view
    earlierStep.value = step
    return
  }
  const width = observation?.width ?? comparison?.width
  const height = observation?.height ?? comparison?.height
  const theme = observation?.theme ?? comparison?.theme
  const current = settings(props.task)
  if ((view && view !== current.view) || step !== current.step ||
      (width && width !== current.width) || (height && height !== current.height) || (theme && theme !== current.theme))
    await configure({ view, step, width, height, theme, selection: step ? null : undefined })
  await visit(ref.revisionId)
}
async function retryRefresh() {
  refreshing.value = true
  try { await props.client.call('task.refresh', {taskId:props.task.id}) }
  catch (reason) { error.value = message(reason); panelOpen.value = true }
  finally { refreshing.value = false; emit('refresh') }
}
function visitCase(id: string) {
  const c = cases.value.find(c => c.id === id)
  stateBoard.value?.navigate(id)
  if (retry.value || !c) return
  caseId.value = id
  revisionId.value = c.revisionId ?? props.task.lockedId ?? ''
  observation.value = undefined
  region.value = ''
}
async function configure(changes: ComparisonSettings) {
  try {
    await props.client.configure(props.task.id, changes)
    emit('refresh')
  } catch (reason) { error.value = message(reason); panelOpen.value = true }
}
function askReference() {
  referenceRegion.value = region.value
  role.value = 'preference'
  referenceDialog.value?.showModal()
}
function addReference() {
  if (!selected.value || retry.value) return
  const ref: Reference = {
    revisionId: selected.value.id, role: role.value, region: referenceRegion.value.trim() || undefined,
    observationId: observation.value?.id, view: observation.value?.view ?? props.task.view ?? 'component',
    step: (observation.value ? observation.value.step : settings(props.task).step) || undefined,
  }
  track('reference', {revisionId:ref.revisionId})
  references.value.push(ref)
  region.value = ''
  observation.value = undefined
  referenceDialog.value?.close()
  input.value?.focus()
}
function cite(item: Material) {
  if (retry.value) return
  if (!citations.value.some(m => m.id === item.id)) citations.value.push(item)
  panelOpen.value = true
  nextTick(() => input.value?.focus())
}
function askLock() {
  if (!selected.value) return
  lockTarget.value = selected.value
  lockRegion.value = ''
  lockError.value = ''
  lockDialog.value?.showModal()
}
async function lock() {
  const target = lockTarget.value
  if (!target || saving.value || offline.value) return
  saving.value = true
  try {
    const result = await props.client.lock(props.task.id, target.id, lockRegion.value.trim() || undefined)
    // The state canvas has other targets, so an unsent draft stays with its design.
    if (result.lockedId === target.id && !lockRegion.value.trim() && !drafting.value) mode.value = 'states'
    lockDialog.value?.close()
    emit('refresh')
  } catch (reason) { lockError.value = message(reason) }
  finally { saving.value = false }
}
async function unlock(part?: string) {
  if (saving.value) return
  saving.value = true
  try {
    await props.client.unlock(props.task.id, part)
    emit('refresh')
  } catch (reason) { error.value = message(reason); panelOpen.value = true }
  finally { saving.value = false }
}
function openExport() {
  exportError.value = ''
  artifact.value = undefined
  format.value = 'png'
  sourceTarget.value = !props.server && props.task.standalone && !archive.value &&
    locked.value?.status === 'ready' && !locked.value.superseded ? locked.value : undefined
  exportScope.value = mode.value === 'states' && cases.value.length ? 'cases' : archive.value || mode.value !== 'explore' ? 'selected' : 'round'
  exportDialog.value?.showModal()
}
async function createExport() {
  if (exporting.value || offline.value) return
  const { width, height, theme, step } = settings(props.task,revisionId.value)
  const input: ExportInput = { format: format.value }
  if (format.value === 'source') {
    if (!sourceTarget.value || sourceTarget.value.id !== locked.value?.id) {
      exportError.value = 'The lock changed. Reopen Export to check the latest direction.'
      return
    }
    input.revisionIds = [sourceTarget.value.id]
  }
  else if (exportScope.value === 'cases') input.caseIds = cases.value.map(c => c.id)
  else if (exportScope.value === 'selected' && mode.value === 'states' && selectedCase.value) input.caseIds = [selectedCase.value.id]
  else {
    Object.assign(input, { width, height, theme, step: step || undefined })
    input.revisionIds = exportScope.value === 'round'
      ? (board.value?.compared(true) ?? []).map(t => t.key)
      : selected.value ? [selected.value.id] : []
    if (!input.revisionIds.length) { exportError.value = 'Select a live preview first.'; return }
  }
  exporting.value = true
  exportError.value = ''
  artifact.value = undefined
  try {
    if (input.format !== 'source') {
      input.actionsById = input.caseIds
        ? stateBoard.value?.actionsById(input.caseIds)
        : board.value?.actionsById(input.revisionIds ?? [])
    }
    const result = await props.client.export(props.task.id, input)
    if (new URL(result.downloadUrl, location.href).origin !== location.origin) throw new Error('Expected a local download link.')
    artifact.value = result
  } catch (reason) { exportError.value = message(reason) }
  finally { exporting.value = false }
}
function showSession() {
  if (!taskDetails.value) return
  taskDetails.value.open = true
  taskDetails.value.querySelector('summary')?.focus()
}

const agentDialog = ref<HTMLDialogElement>()
const candidates = shallowRef<AgentCandidate[]>()
const candidateId = ref('')
const candidate = computed(() => candidates.value?.find(agent => agent.id === candidateId.value))
const unfinished = computed(() => props.task.events.filter(e => e.status !== 'acted').length)
const transferError = ref('')
const transferring = ref(false)
let listRequest = 0

// The original agent can reconnect while the reviewer is choosing a replacement.
watch(() => props.task.nextAction, action => {
  if (action !== 'host.reconnect') agentDialog.value?.close()
})

async function loadAgents() {
  const request = ++listRequest
  candidateId.value = ''
  candidates.value = undefined
  transferError.value = ''
  if (!agentDialog.value?.open) agentDialog.value?.showModal()
  try {
    const agents = await props.client.candidates(props.task.id)
    if (request === listRequest) candidates.value = agents
  } catch (reason) {
    if (request !== listRequest) return
    candidates.value = []
    transferError.value = message(reason)
  }
}

async function transfer() {
  if (!candidate.value || transferring.value || props.task.nextAction !== 'host.reconnect') return
  transferring.value = true
  try {
    await props.client.resume(props.task.id, candidate.value.id)
    agentDialog.value?.close()
  } catch (reason) {
    candidateId.value = ''
    candidates.value = []
    transferError.value = message(reason)
  } finally {
    transferring.value = false
    emit('refresh')
  }
}

function chooseRevision(event: Event) {
  revisionId.value = (event.target as HTMLSelectElement).value
  observation.value = undefined
  region.value = ''
  board.value?.navigate(revisionId.value)
}
function chooseObservation(event: Event) {
  observation.value = evidence.value.find(o => o.id === (event.target as HTMLSelectElement).value)
}

async function capture(tile: Tile, context: ObservationContext) {
  const revision = tile.revision
  if (!revision) return
  if (retry.value) {
    panelOpen.value = true
    return
  }
  capturing.value = tile.key
  caseId.value = tile.state?.id ?? ''
  region.value = context.region ?? ''
  revisionId.value = revision.id
  observation.value = undefined
  error.value = ''
  try {
    const result = await props.client.capture(props.task.id, revision.id, context)
    if (revisionId.value === revision.id && caseId.value === (tile.state?.id ?? '')) observation.value = result
    emit('refresh')
  } catch (reason) {
    error.value = 'Capture failed. ' + message(reason)
  } finally {
    panelOpen.value = true
    capturing.value = ''
  }
}

async function decide(decision: Task['decision']) {
  deciding.value = true
  error.value = ''
  try {
    await props.client.decide(props.task.id, decision)
    emit('refresh')
  } catch (reason) {
    error.value = message(reason)
  } finally { deciding.value = false }
}

async function send(repeat = false) {
  if (offline.value || sending.value || capturing.value) return
  if (repeat ? !duplicate.value || retry.value || text.value : !text.value.trim()) return
  const started = performance.now()
  if (retry.value) track('retry')
  const payload: Feedback = retry.value ?? (repeat ? {
    ...duplicate.value!, requestId: crypto.randomUUID(), repeat: true,
  } : {
    requestId: crypto.randomUUID(),
    reusePending: true,
    ...compose(),
  })
  duplicate.value = undefined
  if (repeat) resume(payload)
  else retry.value = payload
  sending.value = true
  error.value = ''
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(payload))
    const receipt = await props.client.submit(props.task.id, payload)
    track('send', {eventId:receipt.id, durationMs:performance.now()-started})
    acknowledge(receipt.requestId)
    if (receipt.duplicate) duplicate.value = payload
    emit('refresh')
    await nextTick()
    input.value?.focus()
  } catch (reason) {
    track('send', {failed:true, durationMs:performance.now()-started})
    if (retry.value) error.value = message(reason)
  } finally { sending.value = false }
}

function edit() {
  track('edit')
  sessionStorage.removeItem(storageKey)
  retry.value = undefined
  error.value = ''
  nextTick(() => input.value?.focus())
}
</script>

<template>
  <main class="workspace">
    <div v-if="offline" class="welcome dots" role="status">
      <section>
        <Unplug />
        <h1>{{ task.worker?.name }} is {{ interrupted ? 'unavailable' : 'offline' }}</h1>
        <p>Showing the last synced conversation. Live previews and review will resume when this task reconnects.</p>
        <button class="secondary" @click="emit('refresh')"><RefreshCw /> Check again</button>
      </section>
    </div>
    <div v-show="!offline" :inert="offline" class="work-area">
      <nav class="boards" aria-label="Workspace views">
        <template v-if="archive">
          <strong>Recovered pages</strong>
          <div class="board-actions">
            <button class="secondary" :disabled="!revisions.length" @click="openExport"><Download /> Export</button>
          </div>
        </template>
        <template v-else>
        <button :aria-pressed="mode === 'explore'" @click="mode = 'explore'"><PanelsTopLeft /> Explore</button>
        <button :disabled="!locked" :aria-pressed="mode === 'states'" title="State canvas for the locked direction" @click="mode = 'states'">
          <LayoutGrid /> States
          <span v-if="pendingCases.length" class="counter">{{ pendingCases.length }}</span>
        </button>
        <button v-if="!task.standalone" :disabled="!locked" :aria-pressed="mode === 'implement'" title="Implement the approved design" @click="mode = 'implement'"><CodeXml /> Implement</button>
        <button :disabled="!locked" :aria-pressed="mode === 'review'" title="Review code changes" @click="mode = 'review'"><FileDiff /> Review</button>
        <div class="board-actions">
          <button v-if="mode === 'explore' && selected && !current(selected) && selected.id !== locked?.id && !selected.superseded"
            class="lock-button" @click="askLock"><LockKeyhole /> Lock {{ selected.label }}</button>
          <button v-else-if="locked" class="lock-button" title="Return to the locked direction" @click="visit(locked.id, true)">
            <LockKeyhole /> {{ locked.label }}
          </button>
          <button class="icon" aria-label="References" :title="task.worker ? 'Reference images' : 'Reference images, web pages and saved library'" @click="materials?.open()"><Images /></button>
          <button class="icon" aria-label="Export" title="Export" :disabled="!revisions.length" @click="openExport"><Download /></button>
        </div>
        </template>
      </nav>
      <div v-if="task.previewBuildError" class="part-locks warning" role="alert">{{ task.previewBuildError }}</div>
      <div v-else-if="task.previewBuild" class="build-locations">
        <span :title="task.previewBuild.server"><Server />Preview builds · {{ task.previewBuild.server }}</span>
        <span :title="checkoutMachine"><FolderGit2 />Checkout, agent &amp; patch · {{ checkoutMachine }}</span>
      </div>
      <Adaptation v-if="!task.worker" :task="task" :client="client" :server="server" @open="(id, url) => emit('open', id, url)" />
      <div v-if="!task.worker && task.reconciliation?.status" class="part-locks">
        {{ task.reconciliation.supersededBy ? 'A related task owns the accepted patch.' : 'Combined design · ' + task.reconciliation.status }}
        <button class="secondary" @click="related?.open()">Compare locks</button>
      </div>
      <div v-if="task.refresh?.status === 'building'" class="part-locks" role="status">
        <LoaderCircle class="spin" /> Refreshing previews from changed source. Showing the previous comparison.
      </div>
      <div v-else-if="task.refresh?.status === 'failed'" class="part-locks warning" role="alert">
        {{ task.refresh.error || 'Source refresh failed.' }}
        <button class="secondary" :disabled="refreshing" @click="retryRefresh">Retry refresh</button>
      </div>
      <div v-else-if="task.pendingLock?.stale || locked?.superseded" class="part-locks warning" role="status">
        Source changed. Review the replacement before locking again.
        <button v-if="replacement" class="secondary" @click="visit(replacement.id)">View {{ replacement.label }}</button>
      </div>
      <div v-else-if="task.pendingLock?.revisionId" class="part-locks" role="status">
        Lock requested for {{ revision(task.pendingLock.revisionId)?.label }}. Waiting for a fresh review.
      </div>
      <div v-if="task.partLocks?.length" class="part-locks">
        <span v-for="part in task.partLocks" :key="describe(part)">
          <LockKeyhole /> {{ describe(part) }}
          <button :aria-label="'Unlock ' + part.region" :disabled="saving" @click="unlock(part.region)"><X /></button>
        </span>
      </div>
      <Comparison ref="board" v-show="mode === 'explore'" :active="!offline && mode === 'explore'" :task="task"
        :capturing="capturing" :reference="revisionId" :track="track" @capture="capture" @activate="activate" @configure="configure" />
      <template v-if="locked">
        <StatePanel v-if="mode === 'states'" :task="task" :client="client" :selected="selectedCase" :observation="observation"
          @visit="visitCase" @refresh="emit('refresh')" />
        <Comparison v-if="cases.length" ref="stateBoard" v-show="mode === 'states'" :active="!offline && mode === 'states'"
          :task="task" state-mode :case-id="caseId" :capturing="capturing" :track="track" @capture="capture" @activate="activate" />
        <Implementation v-if="mode === 'implement'" :key="locked.id" :task="task" :design="locked" :client="client"
          @states="mode = 'states'" @review="mode = 'review'" @refresh="emit('refresh')" />
        <PatchReview v-if="mode === 'review'" :key="locked.id" :task="task" :revision="locked" :client="client" :server="server"
          @states="mode = 'states'" @implement="mode = 'implement'" @refresh="emit('refresh')" />
      </template>
    </div>
    <button v-if="!panelOpen" class="open-chat primary" @click="panelOpen = true">
      <MessageSquare /> {{ offline ? 'View conversation' : archive ? 'Recovered pages' : alternatives.length ? 'Give feedback' : 'Send brief' }}
    </button>
    <aside v-if="archive" v-show="panelOpen" aria-label="Recovered pages">
      <header class="panel-top">
        <h1>Archive contents</h1>
        <button aria-label="Hide archive contents" class="icon" @click="panelOpen = false"><X /></button>
      </header>
      <div v-if="pages.length > 1" class="archive-filter">
        <input v-model="archiveFilter" type="search" aria-label="Find a page" placeholder="Find a page" />
        <small>{{ revisions.length }} available · {{ pages.length - revisions.length }} unsupported</small>
      </div>
      <div class="history">
        <p v-for="gap in globalGaps" :key="gap" class="notice warning">{{ gap }}</p>
        <p v-if="archiveFilter && !archivePages.length">No matching pages</p>
        <div v-for="item in archivePages" :key="item.path">
          <button class="archive-page" :disabled="!item.revisionId" :aria-pressed="revisionId === item.revisionId"
            @click="item.revisionId && visit(item.revisionId)">
            <PanelsTopLeft /> {{ item.path }}
          </button>
          <template v-if="revisionId === item.revisionId || !item.revisionId">
            <small v-for="gap in item.gaps" :key="gap" class="archive-gap">{{ gap.replace(item.path+' — ','') }}</small>
          </template>
        </div>
        <p v-if="error" role="alert" class="notice error">{{ error }}</p>
      </div>
    </aside>
    <aside v-else v-show="panelOpen" aria-label="Conversation">
      <header class="panel-top">
        <h1><MessageSquare /> Conversation</h1>
        <button aria-label="Hide conversation" class="icon" @click="panelOpen = false"><X /></button>
      </header>
      <details ref="taskDetails" class="binding">
        <summary>
          <i :class="{ online: task.connected }"></i>
          Task details
          <small>{{ offline ? 'Disconnected' : task.autoDelivery ? 'T3 delivery' : task.host === 'cli' ? 'Task inbox' : task.connected ? task.mode : 'Disconnected' }}</small>
          <ChevronDown />
        </summary>
        <dl>
          <dt>Task</dt><dd>{{ task.id }}</dd>
          <template v-if="task.worker">
            <dt>Worker</dt><dd>{{ task.worker.name }} · {{ task.worker.online ? 'Online' : 'Offline' }}</dd>
            <dt>Local task</dt><dd>{{ task.worker.taskId }}</dd>
          </template>
          <template v-else-if="!task.standalone"><dt>Feature</dt><dd><button class="unlock" @click="related?.open()">Related design tasks</button></dd></template>
          <template v-if="task.framework || task.explorer"><dt>Stack</dt><dd>{{ [task.framework,task.explorer].filter(Boolean).join(' · ') }}</dd></template>
          <template v-if="hasRemoteBuilds">
            <dt>New previews</dt>
            <dd v-if="task.previewBuildError">Blocked</dd>
            <dd v-else-if="task.previewBuild">{{ task.previewBuild.server }} · {{ task.previewBuild.profile }} · Docker</dd>
            <dd v-else>{{ checkoutMachine }} · server builds off</dd>
            <dt>Agent &amp; patch</dt><dd>{{ checkoutMachine }}</dd>
          </template>
          <template v-if="task.execution"><dt>{{ task.previewBuild ? 'Verification' : 'Execution' }}</dt><dd>{{ task.execution }}</dd></template>
          <template v-if="locked"><dt>Direction</dt><dd>{{ locked.label }}
            <button class="unlock" :disabled="saving || offline" @click="unlock()"><LockKeyholeOpen /> Unlock</button></dd></template>
          <dt>Session</dt><dd>{{ task.sessionId }}</dd>
          <dt>{{ task.worker ? 'Worker checkout' : server ? 'Server checkout' : 'Checkout' }}</dt><dd>{{ task.checkout }}</dd>
          <dt>Policy</dt><dd>{{ task.policy === 'verified' ? 'Confirmation required' : 'Agent report accepted' }}</dd>
          <template v-if="task.automation">
            <dt>Auto design</dt><dd>{{ task.automation.active ? 'On' : 'Off' }} · {{ task.automation.source }}</dd>
            <dt v-if="task.automation.active">Design check</dt>
            <dd v-if="task.automation.active">{{ task.automation.check }} {{ task.automation.checkReason }}</dd>
            <template v-if="budget">
              <dt>Agent budget</dt>
              <dd>{{ budget.rounds }} rounds · {{ budget.alternatives }} variations · {{ Math.ceil(budget.milliseconds / 60000) }} min left</dd>
            </template>
            <template v-if="spend">
              <dt>Model costs</dt><dd>{{ spend.spentCents == null ? 'Unknown' : '$' + (spend.spentCents / 100).toFixed(2) + ' · ' + spend.kind }}
                <span v-if="spend.remainingCents != null"> · ${{ (spend.remainingCents / 100).toFixed(2) }} left</span>
              </dd>
            </template>
          </template>
          <dt>Source</dt><dd>{{ delegation[task.delegation] }}</dd>
          <dt>Next choice</dt><dd>{{ task.reserved ? 'Reserved by you' : task.decision === 'agent' ? 'Agent' :
            task.delegation === 'agent' ? 'Awaiting your confirmation' : 'You' }}</dd>
          <dt>Permissions</dt><dd>{{ task.permissions.join(', ') }}</dd>
        </dl>
      </details>

      <div class="history" ref="conversation" role="log" aria-label="Design activity">
        <div v-if="!events.length && !alternatives.length" class="intro">
          <div class="intro-icon"><Sparkles /></div>
          <h2>{{ task.baseline === false ? 'What would you like to create?' : 'What would you like to change?' }}</h2>
          <p>Describe a few directions to explore{{ task.baseline === false ? '' : ' alongside the current UI' }}. Your agent will review each before it appears.</p>
        </div>
        <template v-for="event in events" :key="event.id">
          <article class="request">
            <div class="byline">
              {{ event.kind === 'brief' ? 'Your brief' : event.kind === 'implement' ? 'Implementation' : ['verify','recheck'].includes(event.kind) ? 'Verification' : 'You' }}
              <button v-if="event.source" class="tag" :disabled="offline" @click="revisit({revisionId:event.source.id,observationId:event.observationId,view:event.view}, event.comparison)">
                {{ describeRevision(event.source) }} {{ event.region }}
              </button>
              <button v-if="event.image" class="attachment" :title="event.image.id"
                :disabled="offline || event.image.kind === 'unavailable'" @click="openImage(event.image)">
                {{ evidenceLabels[event.image.kind] }}
              </button>
            </div>
            <div v-if="event.references?.length" class="ref-list">
              <button v-for="(ref, i) in event.references" :key="i" class="tag"
                :disabled="offline || !!task.worker && !!external(ref)" @click="revisit(ref)">
                <LockKeyhole v-if="ref.role === 'constraint'" />{{ describe(ref) }}
              </button>
            </div>
            <p>{{ event.displayText }}</p>
            <button v-for="item in event.materials" :key="item.id" class="attachment" :disabled="offline" @click="materials?.open(item.id)"><Images /> {{ item.title }}</button>
            <small class="delivery" :title="event.id">
              <CheckCheck v-if="event.status === 'acted'" /><Check v-else />
              {{ event.status === 'saved' && event.originStatus && task.host === 'cli'
                ? originProgress[task.autoDelivery ? event.originStatus : 'disconnected'] : delivery[event.status] }}
            </small>
          </article>
          <article v-if="event.reply" class="response">
            <div class="byline"><Sparkles /> {{ hostNames[event.reply.host] }}</div>
            <p>{{ event.reply.text }}</p>
          </article>
          <article v-for="response in event.responses" :key="response.id" class="response">
            <div class="byline"><Sparkles /> {{ hostNames[response.host ?? task.host] }}</div>
            <p>{{ response.note }}</p>
            <button class="result" :disabled="offline" @click="visit(response.id)">
              <CornerDownRight /> View {{ describeRevision(response) }}
            </button>
          </article>
        </template>
        <article v-for="item in unlinked" :key="item.id" class="response">
          <div class="byline"><Sparkles /> {{ hostNames[item.host ?? task.host] }}</div>
          <p v-if="item.note">{{ item.note }}</p>
          <button class="result" :disabled="offline" @click="visit(item.id)">
            <CornerDownRight /> View {{ item.label }}
          </button>
        </article>
      </div>

      <div class="composer-area">
        <p v-if="paused" class="notice warning" role="status"><CircleAlert /> {{ paused }} <button @click="showSession">Task details</button></p>
        <p v-if="!offline && observation?.kind === 'unavailable'" class="notice">
          This reference has no image. To capture a live view, run <code>design browser {{ task.worker?.taskId ?? task.id }}</code>{{ task.worker ? ' on ' + task.worker.name : '' }}.
        </p>
        <p v-if="offline" role="status" class="notice warning">
          <Unplug /> Waiting for {{ task.worker?.name }}. Keep this tab open to retain your draft. Send it after reconnecting.
        </p>
        <p v-else-if="task.nextAction === 'host.reconnect'" role="status" class="notice">
          <Info /> Feedback saved.
          <template v-if="task.transferred && task.mode === 'temporary'">
            The temporary connection ended. Reconnect a session, then select and confirm it again.
          </template>
          <template v-else-if="task.host === 'pi'">
            Run <code>/design-connect</code> in the
            <button type="button" @click="showSession">{{ task.transferred ? 'chosen' : 'original' }} Pi session</button> to continue.
          </template>
          <template v-else>
            Restart the listener for the
            <button type="button" @click="showSession">{{ task.transferred ? 'chosen' : 'original' }} T3 thread</button> to continue.
          </template>
          <template v-if="task.worker">Manage the connection on {{ task.worker.name }}.</template>
          <template v-else>
            <strong v-if="task.offerCount">{{ task.offerCount }} {{ task.offerCount === 1 ? 'agent' : 'agents' }} offered to help.</strong>
            <button type="button" class="choose-agent" aria-haspopup="dialog" @click="loadAgents">Choose another agent</button>
          </template>
        </p>
        <p v-else-if="task.host === 'cli' || !task.connected" class="notice">
          <Info />
          <template v-if="task.autoDelivery">Sends to the original T3 thread. Model charges may apply.</template>
          <template v-else-if="task.host === 'cli'">
            Saved requests won't wake an agent. Choose Connect agent or ask your agent to check the inbox.
          </template>
          <template v-else>Requests stay saved until this task reconnects.</template>
        </p>
        <p v-if="duplicate && !text && !retry" class="notice" role="status">
          <Info /> An identical request is already pending.
          <button type="button" :disabled="offline || sending || !!capturing" @click="send(true)">Send again anyway</button>
        </p>
        <p v-if="error" role="alert" class="notice error"><CircleAlert /> {{ error }}</p>
        <p v-if="retry && !sending" class="notice"><Info /> Delivery unconfirmed. Retry safely or
          <button @click="edit">edit as new</button>
        </p>
        <form class="composer" @submit.prevent="send()">
          <div v-if="references.length || citations.length" class="ref-list">
            <button v-for="(item, i) in citations" :key="item.id" class="tag" type="button" :disabled="!!retry"
              :aria-label="'Remove ' + item.title" @click="citations.splice(i, 1)"><Images /> {{ item.title }} <X /></button>
            <button v-for="(ref, i) in references" :key="i" type="button" class="tag" :disabled="!!retry"
              :aria-label="'Remove ' + describe(ref)" @click="references.splice(i, 1)">
              <LockKeyhole v-if="ref.role === 'constraint'" />{{ describe(ref) }} <X />
            </button>
          </div>
          <div v-if="mode === 'states' && selectedCase" class="references" :inert="offline">
            <span class="tag">{{ selectedCase.title }}</span><small>{{ selected?.superseded ? 'Earlier revision' : 'Refine in place' }}</small>
            <button v-if="observation && observation.kind !== 'unavailable'" type="button" class="thumbnail"
              aria-label="View attachment" @click="openImage(observation)"><ImageIcon /></button>
          </div>
          <div v-else-if="revisionId || alternatives.length" class="references" :inert="offline">
            <label class="picker tag">
              {{ describeRevision(selected) ?? 'Task' }} <ChevronDown />
              <select aria-label="Reference design" :value="revisionId" :disabled="!!retry || !!capturing" @change="chooseRevision">
                <option value="">Task</option>
                <option v-if="selected?.superseded" :value="selected.id">{{ describeRevision(selected) }}</option>
                <option v-for="revision in revisions" :key="revision.id" :value="revision.id">{{ revision.label }}</option>
              </select>
            </label>
            <label class="picker evidence" :class="{ unavailable: observation?.kind === 'unavailable' }">
              <ImageOff v-if="observation?.kind === 'unavailable'" />
              <ScanLine v-else />
              <span>{{ observation ? evidenceLabels[observation.kind] : 'Revision only' }}</span>
              <ChevronDown v-if="evidence.length" />
              <select v-if="evidence.length" aria-label="Reference image" :value="observation?.id ?? ''"
                :disabled="!!retry || !!capturing" @change="chooseObservation">
                <option value="">Revision only</option>
                <option v-for="(obs, i) in evidence" :key="obs.id" :value="obs.id">
                  {{ evidenceLabels[obs.kind] }} {{ i + 1 }} · {{ obs.id }}
                </option>
              </select>
            </label>
            <button v-if="observation && observation.kind !== 'unavailable'" type="button" class="thumbnail"
              aria-label="View attachment" :title="observation.id" @click="openImage(observation)">
              <img v-if="evidenceImage" :src="evidenceImage" alt="" />
              <ImageIcon v-else />
            </button>
            <button v-if="selected" type="button" class="icon" :disabled="!!retry" title="Add a design reference"
              aria-label="Add reference" @click="askReference"><Plus /></button>
          </div>
          <div v-if="region" class="region-note"><ScanLine /> {{ region }}</div>
          <textarea ref="input" v-model="text" aria-label="Message to agent" :readonly="!!retry" rows="3"
            :placeholder="mode === 'states' ? 'What should change in this case?' : mode === 'explore' && count === 'ask' ? 'Ask about tradeoffs or request a recommendation…' : alternatives.length ? 'Keep the footer of 1d…' : 'Describe what you want to explore…'"
            @keydown.enter.exact="event => { if (!event.isComposing) { event.preventDefault(); send() } }"></textarea>
          <div class="composer-foot">
            <small v-if="retry && !sending">Retry original request</small>
            <template v-else-if="mode === 'explore'">
              <label class="picker count-picker" title="How many alternatives?">
                {{ count === 'ask' ? 'Ask only' : count ? count + (count === 1 ? ' variation' : ' variations') : 'Auto count' }} <ChevronDown />
                <select v-model.number="count" aria-label="Number of variations" :disabled="!!retry || redirect">
                  <option :value="0">Infer from message</option>
                  <option value="ask">Ask only · no variations</option>
                  <option v-for="n in 26" :key="n" :value="n">{{ n }}</option>
                </select>
              </label>
              <label v-if="pendingSlots.length && count !== 'ask'" class="redirect">
                <input type="checkbox" v-model="redirect" :disabled="!!retry" /> Update remaining
              </label>
            </template>
            <small v-else>{{ mode === 'states' && selectedCase ? 'Shift + Enter for a new line' : 'Explore a new round' }}</small>
            <button type="submit" class="primary icon" aria-label="Send message" title="Send message"
              :disabled="offline || sending || !!capturing || !text.trim()">
              <LoaderCircle v-if="sending" class="spin" /><ArrowUp v-else />
            </button>
          </div>
        </form>
        <div class="decision" role="group" aria-label="Who chooses next">
          <span>Next choice</span>
          <button :disabled="deciding || offline" :aria-pressed="task.decision === 'reviewer'" @click="decide('reviewer')">Me</button>
          <button :disabled="deciding || offline" :aria-pressed="task.decision === 'agent'" @click="decide('agent')">Agent</button>
        </div>
      </div>
    </aside>
    <Materials ref="materials" :task="task" :client="client" :selected="selected" :disabled="!!retry" :server="server"
      @refresh="emit('refresh')" @cite="cite" @visit="visit" />
    <FeatureTasks v-if="!task.worker && !task.standalone" ref="related" :task="task" :client="client" @refresh="emit('refresh')" />
    <dialog ref="referenceDialog" class="agent-dialog options" aria-labelledby="reference-title">
      <form @submit.prevent="addReference">
        <h2 id="reference-title">Reference {{ selected?.label }}</h2>
        <label>Part of the design <input v-model="referenceRegion" placeholder="Header, footer or entire design" /></label>
        <fieldset>
          <legend>How should the agent use it?</legend>
          <label><input type="radio" v-model="role" value="preference" /> Take inspiration</label>
          <label><input type="radio" v-model="role" value="constraint" /> Keep this part</label>
        </fieldset>
        <footer>
          <button type="button" @click="referenceDialog?.close()">Cancel</button>
          <button class="primary" :disabled="!selected"><Link2 /> Add reference</button>
        </footer>
      </form>
    </dialog>
    <dialog ref="lockDialog" class="agent-dialog options" aria-labelledby="lock-title">
      <form @submit.prevent="lock">
        <h2 id="lock-title">Lock {{ lockTarget?.label }}</h2>
        <p>Lock the whole direction to start checking states and edge cases. You can still explore more rounds.</p>
        <label>Lock only a part <input v-model="lockRegion" placeholder="Optional, e.g. header" /></label>
        <p v-if="lockRegion.trim()">The agent will keep this part while you explore other options.</p>
        <p v-if="lockError" role="alert" class="error">{{ lockError }}</p>
        <p v-if="offline" role="status" class="warning">Waiting for {{ task.worker?.name }} to reconnect.</p>
        <footer>
          <button type="button" :disabled="saving" @click="lockDialog?.close()">Cancel</button>
          <button class="primary" :disabled="saving || offline"><LockKeyhole /> {{ lockRegion.trim() ? 'Lock part' : 'Lock direction' }}</button>
        </footer>
      </form>
    </dialog>
    <dialog ref="exportDialog" class="agent-dialog options" aria-labelledby="export-title">
      <form @submit.prevent="createExport">
        <h2 id="export-title">Export preview</h2>
        <label v-if="format !== 'source'">Include
          <select v-model="exportScope" @change="artifact = undefined; format = 'png'">
            <option value="selected" :disabled="!selected">{{ archive ? selected?.title || 'Selected page' : 'Selected design ' + (selected?.label || '') }}</option>
            <option v-if="!archive" value="round" :disabled="mode !== 'explore'">Current comparison</option>
            <option v-if="!archive" value="cases" :disabled="!cases.length">All states</option>
          </select>
        </label>
        <label>Format
          <select v-model="format" @change="artifact = undefined">
            <option value="png">PNG image</option><option value="pdf">PDF document</option>
            <option value="html" :disabled="exportScope !== 'selected'">Interactive HTML</option>
            <option v-if="sourceTarget" value="source">Project source (.zip) · {{ sourceTarget.label }}</option>
          </select>
        </label>
        <p v-if="format === 'source'">Download the source files of locked design {{ sourceTarget?.label }}. Feedback and session history stay in the workspace.</p>
        <p v-if="exportError" role="alert" class="error">{{ exportError }}</p>
        <p v-for="warning in artifact?.warnings" :key="warning" class="warning">{{ warning }}</p>
        <footer>
          <button type="button" @click="exportDialog?.close()">Close</button>
          <span v-if="offline" role="status" class="warning">Waiting for {{ task.worker?.name }} to reconnect.</span>
          <a v-else-if="artifact" :href="artifact.downloadUrl" :download="artifact.filename">Download {{ artifact.filename }}</a>
          <button v-else class="primary" :disabled="exporting"><LoaderCircle v-if="exporting" class="spin" /> Export</button>
        </footer>
      </form>
    </dialog>
    <dialog ref="agentDialog" class="agent-dialog" aria-labelledby="agent-title"
      @cancel="transferring && $event.preventDefault()">
      <header>
        <h2 id="agent-title">Choose another agent</h2>
        <button :disabled="!candidates || transferring" @click="loadAgents"><RefreshCw /> Refresh</button>
      </header>
      <p v-if="transferError" role="alert" class="error">{{ transferError }} Refresh to check available agents.</p>
      <p v-else-if="!candidates" role="status">Looking for agents in this checkout…</p>
      <p v-else-if="!candidates.length" role="status">
        No other agents are available in this checkout. Connect another session or ask an agent to offer help, then refresh.
      </p>
      <template v-else>
        <p>Choose a session connected to this checkout.</p>
        <div class="agent-list" role="radiogroup" aria-label="Available agents">
          <label v-for="agent in candidates" :key="agent.id">
            <input v-model="candidateId" name="agent" type="radio" :value="agent.id" :disabled="transferring">
            <span>
              <span class="agent-meta">
                <strong>{{ hostNames[agent.host] }}</strong>
                <small>{{ agent.mode }}</small>
                <small :class="{ tag: agent.offered }">{{ agent.offered ? 'Offered to help' : 'Already connected' }}</small>
              </span>
              <code>{{ agent.sessionId }}</code>
            </span>
          </label>
        </div>
        <div v-if="candidate" class="transfer-summary" role="status">
          <p>
            <strong>{{ hostNames[candidate.host] }}</strong> in session <code>{{ candidate.sessionId }}</code>
            will receive the saved design context and {{ unfinished }} unfinished {{ unfinished === 1 ? 'request' : 'requests' }}.
          </p>
          <p>{{ task.decision === 'agent' ? 'The next design choice returns to you.' : 'You keep the next design choice.' }}
            The agent gets no additional permissions.</p>
        </div>
      </template>
      <footer>
        <button :disabled="transferring" @click="agentDialog?.close()">Cancel</button>
        <button class="primary" :disabled="!candidate || transferring" @click="transfer">
          <LoaderCircle v-if="transferring" class="spin" /> Confirm transfer
        </button>
      </footer>
    </dialog>
    <dialog ref="historyDialog" class="agent-dialog options historical" aria-label="Earlier revision" @close="earlier = undefined">
      <header>
        <h2>Earlier {{ earlier?.label }} · {{ earlier?.id.slice(0,8) }}</h2>
        <button class="icon" aria-label="Close revision" @click="historyDialog?.close()"><X /></button>
      </header>
      <p>{{ earlier?.note }}</p>
      <p v-if="builtOn(task, earlier)">Built on {{ builtOn(task, earlier) }}</p>
      <label>Earlier view<select v-model="earlierView"><option value="component">Component</option><option value="screen">Screen</option></select></label>
      <iframe v-if="earlierUrl" :src="earlierUrl" :width="settings(task).width" :height="settings(task).height"
        title="Earlier live preview" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" />
      <p v-else>Preview unavailable for this view.</p>
      <footer>
        <button class="secondary" :disabled="!!retry || !earlier || !earlierUrl" @click="earlier && references.push({revisionId:earlier.id,view:earlierView,step:earlierStep || undefined,role:'preference'}); panelOpen = true; historyDialog?.close()">Add reference</button>
      </footer>
    </dialog>
    <dialog ref="imageDialog" aria-label="Attached image" @click.self="imageDialog?.close()">
      <button class="icon" aria-label="Close image" @click="imageDialog?.close()"><X /></button>
      <img v-if="preview" :src="preview" alt="Attached preview image" />
    </dialog>
  </main>
</template>
