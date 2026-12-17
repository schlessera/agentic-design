<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { ArrowUp, Check, LoaderCircle, RefreshCw, X } from '@lucide/vue'
import type { DesignClient, Feature, Reconciliation, Reference, SharedPreview, Task, View } from '../sdk/client'
import { previewUrl, settings } from './board'
import { message } from './labels'

const props = defineProps<{ task: Task; client: DesignClient }>()
const emit = defineEmits<{ refresh: [] }>()
const modal = ref<HTMLDialogElement>()
const busy = ref(false)
const error = ref('')
const related = shallowRef<Feature>()
const proposal = shallowRef<Reconciliation>()
const tasks = computed(() => related.value?.tasks.filter(t => t.taskId !== props.task.id) ?? [])
const otherId = ref('')
const other = computed(() => tasks.value.find(t => t.taskId === otherId.value))
const pair = computed(() => related.value?.tasks.filter(t => [props.task.id, otherId.value].includes(t.taskId)))
const ownerId = ref('')
const revisionId = ref('')
const region = ref('')
const role = ref<Reference['role']>('preference')
const instruction = ref('')
const reason = ref('')
const view = ref<View>('component')
const selected = computed(() => other.value?.revisions.find(r => r.revisionId === revisionId.value))
const borrowing = ref(false)
const comparing = computed(() => proposal.value?.status === 'proposed' || !borrowing.value && !!proposal.value?.comparison?.length)
const comparison = computed(() => comparing.value ? proposal.value?.comparison ?? [] : selected.value ? [selected.value] : [])
const sizes = computed(() => ({...settings(props.task), ...(comparing.value ? proposal.value?.viewSettings : {})}))
const owner = computed(() => related.value?.tasks.find(t => t.taskId === proposal.value?.ownerId))
const name = (t: { taskId:string; name:string }) => t.name + ' · ' + (t.taskId === props.task.id ? 'this task' : t.taskId.slice(0,6))
function route(row: SharedPreview) {
  const page = previewUrl(view.value === 'component' ? row.url : row.screenUrl)
  if (!page) return
  const url = new URL(page)
  if (sizes.value.theme) url.searchParams.set('designTheme',sizes.value.theme)
  return url.href
}
function change() {
  revisionId.value = other.value?.lockedId || other.value?.revisions.at(-1)?.revisionId || ''
  const eligible = pair.value?.filter(t => t.delivery === 'owner') ?? []
  ownerId.value = eligible.length === 1 ? eligible[0].taskId : ''
  region.value = ''
  instruction.value = ''
}
async function run(operation: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await operation() }
  catch (reason) { error.value = message(reason) }
  finally { busy.value = false }
}
async function load() {
  const input = { taskId:props.task.id }
  const group = await props.client.call<Feature>('feature.inspect', input)
  related.value = group
  proposal.value = await props.client.call<Reconciliation | undefined>('reconciliation.inspect', input)
  if (!other.value) {
    otherId.value = tasks.value.find(t => t.lockedId)?.taskId ?? tasks.value[0]?.taskId ?? ''
    change()
  }
}
function open(reference?: Reference) {
  borrowing.value = !!reference
  reason.value = ''
  region.value = ''
  instruction.value = ''
  view.value = reference?.view ?? props.task.view ?? 'component'
  otherId.value = ''
  related.value = undefined
  proposal.value = undefined
  modal.value?.showModal()
  run(async () => {
    await load()
    if (reference?.taskId) {
      otherId.value = reference.taskId
      change()
      revisionId.value = reference.revisionId
      region.value = reference.region ?? ''
    }
  })
}
defineExpose({open})
function borrow() {
  if (!selected.value || !instruction.value.trim()) return
  run(async () => {
    await props.client.call('feature.borrow', {taskId:props.task.id,otherTaskId:otherId.value,revisionId:revisionId.value,
      text:instruction.value.trim(),requestId:crypto.randomUUID(),view:view.value,region:region.value.trim() || undefined,role:role.value})
    modal.value?.close()
    emit('refresh')
  })
}
function propose() {
  run(async () => {
    await props.client.call('reconciliation.propose', {taskId:props.task.id,otherTaskId:otherId.value,
      requestId:crypto.randomUUID(),ownerId:ownerId.value || undefined})
    borrowing.value = false
    reason.value = ''
    emit('refresh')
    await load()
  })
}
function decide(compatible: boolean) {
  if (!proposal.value?.revisionId || !reason.value.trim()) return
  run(async () => {
    await props.client.call('reconciliation.accept',{taskId:props.task.id,revisionId:proposal.value?.revisionId,compatible,reason:reason.value.trim()})
    emit('refresh')
    await load()
  })
}
</script>

<template>
  <dialog ref="modal" class="agent-dialog options related" aria-labelledby="related-title" @cancel="busy && $event.preventDefault()">
    <header>
      <h2 id="related-title">Related design tasks</h2>
      <button class="icon" aria-label="Refresh tasks" :disabled="busy" @click="run(load)"><RefreshCw /></button>
      <button class="icon" aria-label="Close related tasks" :disabled="busy" @click="modal?.close()"><X /></button>
    </header>
    <p v-if="busy" role="status"><LoaderCircle class="spin" /> Updating…</p>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <template v-if="related">
      <p v-if="!tasks.length">No other tasks for {{ related.feature }} in this project.</p>
      <template v-else>
        <template v-if="proposal?.status">
          <p v-if="proposal.status === 'accepted'"><Check /> Accepted. {{ owner?.name }} owns the combined patch.</p>
          <p v-if="proposal.patchId">Combined patch <code>{{ proposal.patchId }}</code></p>
          <p v-else-if="proposal.reconciliationId">Combination <code>{{ proposal.reconciliationId }}</code> awaits implementation.</p>
          <p v-if="proposal.status === 'conflict'" class="warning">Both original locks remain in place.</p>
          <p v-if="proposal.reason">{{ proposal.reason }}</p>
          <p v-if="proposal.status === 'proposed'">
            {{ owner?.name }} is responsible for combining both locks.
            {{ proposal.reserved ? 'The reviewer has reserved this decision.' : '' }}
            {{ comparison.length < 3 ? 'Refresh after the agent reviews the proposal.' : '' }}
          </p>
          <button v-else-if="proposal.comparison?.length" class="secondary" @click="borrowing = !borrowing">
            {{ comparing ? 'Browse other designs' : 'View combination' }}
          </button>
        </template>
        <div class="picker-row">
          <template v-if="!comparing">
            <label>Other task
              <select v-model="otherId" @change="change">
                <option v-for="t in tasks" :key="t.taskId" :value="t.taskId">{{ name(t) }}</option>
              </select>
            </label>
            <label v-if="other?.revisions.length">Reference design
              <select v-model="revisionId">
                <option v-for="r in other.revisions" :key="r.revisionId" :value="r.revisionId">
                  {{ r.label }} {{ r.title }} {{ r.superseded ? '· earlier' : r.revisionId === other.lockedId ? '· locked' : '' }}
                </option>
              </select>
            </label>
          </template>
          <label>Comparison view
            <select v-model="view"><option value="component">Component</option><option value="screen">Screen</option></select>
          </label>
        </div>
        <div v-if="comparison.length" class="versions">
          <div v-for="(row,i) in comparison" :key="row.revisionId">
            <h3>{{ i === 2 ? proposal?.status === 'accepted' ? 'Accepted combination' : 'Proposed combination' : name(row) }} · {{ row.label }}</h3>
            <iframe v-if="route(row)" :src="route(row)" :title="row.label + ' from ' + name(row)"
              :width="sizes.width" :height="sizes.height" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" />
            <p v-else>This view is unavailable.</p>
          </div>
        </div>
        <template v-if="comparing && proposal">
          <ul v-if="proposal.cases?.length">
            <li v-for="item in proposal.cases" :key="item.id">{{ item.title }} · {{ item.status }}</li>
          </ul>
          <form v-if="proposal.status === 'proposed' && proposal.revisionId && comparison.length === 3" @submit.prevent="decide(true)">
            <label>How does the combination handle both locked designs?<input v-model="reason" required /></label>
            <footer>
              <button type="button" class="secondary" :disabled="!reason.trim() || busy" @click="decide(false)">Keep separate</button>
              <button class="primary" :disabled="!reason.trim() || busy || proposal.stale || proposal.cases?.some(c => c.required !== false && c.status !== 'ready')">Accept combination</button>
            </footer>
          </form>
        </template>
        <template v-else>
          <form v-if="selected" @submit.prevent="borrow">
            <div class="picker-row">
              <label>Region<input v-model="region" placeholder="Entire design" /></label>
              <label>Use as
                <select v-model="role"><option value="preference">Preference</option><option value="constraint">Constraint</option></select>
              </label>
            </div>
            <label>Message to this task’s agent<input v-model="instruction" required placeholder="Keep the header layout but use our labels." /></label>
            <footer><button class="secondary" :disabled="!instruction.trim() || busy"><ArrowUp /> Send with reference</button></footer>
          </form>
          <p v-else>No reviewed designs in this task yet.</p>
          <form v-if="task.lockedId && other?.lockedId && proposal?.status !== 'accepted'" @submit.prevent="propose">
            <label>Who can deliver the combined design?
              <select v-model="ownerId" required>
                <option value="" disabled>Choose an authorized task</option>
                <option v-for="t in pair" :key="t.taskId" :value="t.taskId" :disabled="!!t.delivery && t.delivery !== 'owner'">
                  {{ name(t) }} {{ t.delivery }}
                </option>
              </select>
            </label>
            <p>Request a separate proposal. Both locks stay in place until the combination is reviewed.</p>
            <footer><button class="primary" :disabled="busy || !ownerId">Request combination</button></footer>
          </form>
        </template>
      </template>
    </template>
  </dialog>
</template>

<style scoped>
.related { width: min(94vw, 1340px) }
.related header { justify-content: flex-end }
.related header h2 { margin-right: auto }
.picker-row, .versions { display: flex; gap: 12px }
.picker-row { flex-wrap: wrap }
.picker-row label { min-width: 0; flex: 1 1 190px }
.versions { overflow: auto; max-height: 48vh; margin-top: 10px; padding: 8px; background: var(--soft); border-radius: 12px }
h3 { font-weight: 580; font-size: 13px; margin: 0 0 8px }
iframe { border: 1px solid var(--line); border-radius: 8px; background: white }
form + form { border-top: 1px solid var(--line); margin-top: 15px }
</style>
