<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import {
  CircleAlert, CodeXml, Download, FileDiff, FolderGit2, Images, LayoutGrid, LoaderCircle, LockKeyhole, MessageSquare,
  PanelsTopLeft, RefreshCw, Server, Unplug, X,
} from '@lucide/vue'
import type { Artifact, ComparisonSettings, DesignClient, ExportInput, Material, ObservationContext, Reference, Revision, Task } from '../sdk/client'
import Comparison from './Comparison.vue'
import { useActivity } from './activity'
import Adaptation from './Adaptation.vue'
import Conversation from './Conversation.vue'
import Earlier from './Earlier.vue'
import Materials from './Materials.vue'
import FeatureTasks from './FeatureTasks.vue'
import PatchReview from './PatchReview.vue'
import Implementation from './Implementation.vue'
import SourceStatus from './SourceStatus.vue'
import StatePanel from './StatePanel.vue'
import { groups, restoreView, settings, visibleRevisions, type Tile } from './board'
import { useComposer, type Mode } from './composer'
import { current, describe, external, message } from './labels'

const props = defineProps<{ task: Task; client: DesignClient; server?: boolean; interrupted?: boolean }>()
const track = useActivity(props.client, props.task.id)
const checkoutMachine = computed(() => props.task.worker?.name ?? (props.server ? 'Studio server' : 'This machine'))
const panelOpen = defineModel<boolean>('panelOpen', { required: true })
const emit = defineEmits<{ refresh: []; open: [id: string, url?: string] }>()
const board = ref<InstanceType<typeof Comparison>>()
const stateBoard = ref<InstanceType<typeof Comparison>>()
const materials = ref<InstanceType<typeof Materials>>()
const related = ref<InstanceType<typeof FeatureTasks>>()
const conversation = ref<InstanceType<typeof Conversation>>()
const earlier = ref<InstanceType<typeof Earlier>>()
const modeKey = 'design.board.' + props.task.id
const mode = ref<Mode>(sessionStorage.getItem(modeKey) === 'states' && props.task.lockedId ? 'states' : 'explore')
const composer = useComposer(props, mode, track, () => emit('refresh'))
const {
  text, revisionId, caseId, observation, region, selected, select, redirect, references, cite: addMaterial,
  drafting, retry, capturing, error, offline,
} = composer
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
track('open')
watch(mode, value => track(value))
watch(panelOpen, open => track(open ? 'conversation.open' : 'conversation.close'))
const cases = computed(() => props.task.cases ?? [])
const selectedCase = computed(() => cases.value.find(c => c.id === caseId.value))
const archive = computed(() => props.task.options?.archive)
const pendingCases = computed(() => cases.value.filter(c => c.status !== 'ready'))
const locked = computed(() => props.task.revisions.find(r => r.id === props.task.lockedId))
const replacement = computed(() => props.task.revisions.find(r => !r.superseded &&
  (r.id === props.task.pendingLock?.replacementId || (locked.value?.superseded && r.label === locked.value.label))))
const saving = ref(false)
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
const archiveFilter = ref('')
const pages = computed(() => archive.value?.pages ?? [])
const archivePages = computed(() => pages.value.filter(p => p.path.toLowerCase().includes(archiveFilter.value.trim().toLowerCase())))
const globalGaps = computed(() => (archive.value?.gaps ?? []).filter(gap => !pages.value.some(p => gap.startsWith(p.path+' — '))))
const revisions = computed(() => visibleRevisions(props.task))
const revision = (id?: string) => props.task.revisions.find(r => r.id === id)
const alternatives = computed(() => revisions.value.filter(r => !current(r)))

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
}, { immediate: mode.value === 'states' && !composer.restored })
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

function fail(reason: string) {
  error.value = reason
  panelOpen.value = true
}

function activate(tile: Tile) {
  if (retry.value) return
  track('select', {revisionId:tile.revision?.id})
  select(tile.revision?.id, tile.state?.id)
}
async function visit(id: string, explore = false) {
  const item = revision(id)
  if (!item) return
  if (item.superseded) {
    earlier.value?.open(id)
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
  if (retry.value || composer.restored && !confirm) return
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
  if (external(props.task, ref)) { related.value?.open(ref); return }
  const { view, step, changes } = restoreView(props.task, ref, comparison)
  if (revision(ref.revisionId)?.superseded) { earlier.value?.open(ref.revisionId, view, step); return }
  if (changes) await configure(changes)
  await visit(ref.revisionId)
}
function visitCase(id: string) {
  const c = cases.value.find(c => c.id === id)
  stateBoard.value?.navigate(id)
  if (retry.value || !c) return
  select(c.revisionId ?? props.task.lockedId, id)
}
async function configure(changes: ComparisonSettings) {
  try {
    await props.client.configure(props.task.id, changes)
    emit('refresh')
  } catch (reason) { fail(message(reason)) }
}
function cite(item: Material) {
  if (retry.value) return
  addMaterial(item)
  panelOpen.value = true
  conversation.value?.focus()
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
  } catch (reason) { fail(message(reason)) }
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

async function capture(tile: Tile, context: ObservationContext) {
  const revision = tile.revision
  if (!revision) return
  if (retry.value) {
    panelOpen.value = true
    return
  }
  capturing.value = tile.key
  select(revision.id, tile.state?.id)
  region.value = context.region ?? ''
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
      <SourceStatus v-if="task.refresh?.status === 'building' || task.refresh?.status === 'failed'" :task="task" :client="client"
        @refresh="emit('refresh')" @error="fail" />
      <div v-else-if="task.pendingLock?.stale || locked?.superseded" class="part-locks warning" role="status">
        Source changed. Review the replacement before locking again.
        <button v-if="replacement" class="secondary" @click="visit(replacement.id)">View {{ replacement.label }}</button>
      </div>
      <div v-else-if="task.pendingLock?.revisionId" class="part-locks" role="status">
        Lock requested for {{ revision(task.pendingLock.revisionId)?.label }}. Waiting for a fresh review.
      </div>
      <div v-if="task.partLocks?.length" class="part-locks">
        <span v-for="part in task.partLocks" :key="describe(task, part)">
          <LockKeyhole /> {{ describe(task, part) }}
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
    <Conversation v-else ref="conversation" :open="panelOpen" :task="task" :client="client" :composer="composer" :mode="mode"
      :track="track" :server="server" @refresh="emit('refresh')" @close="panelOpen = false" @visit="visit" @revisit="revisit"
      @choose="id => board?.navigate(id)" @material="id => materials?.open(id)" @related="related?.open()" />
    <Materials ref="materials" :task="task" :client="client" :selected="selected" :disabled="!!retry" :server="server"
      @refresh="emit('refresh')" @cite="cite" @visit="visit" />
    <FeatureTasks v-if="!task.worker && !task.standalone" ref="related" :task="task" :client="client" @refresh="emit('refresh')" />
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
    <Earlier ref="earlier" :task="task" :disabled="!!retry" @reference="ref => { references.push(ref); panelOpen = true }" />
  </main>
</template>
