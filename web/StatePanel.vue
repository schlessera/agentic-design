<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { Check, ChevronDown, CircleAlert, History, LayoutGrid, ListChecks, LoaderCircle, Plus, ScanLine } from '@lucide/vue'
import type { CaseInput, DesignClient, Observation, StateCase, Task, Theme, View } from '../sdk/client'
import { evidenceLabels, message } from './labels'
import { reviewQueue } from './review-queue'
import { previewUrl, settings } from './board'

const props = defineProps<{
  task: Task
  client: DesignClient
  selected?: StateCase
  observation?: Observation
}>()
const emit = defineEmits<{ refresh: []; visit: [id: string] }>()
const offline = computed(() => props.task.worker?.online === false)
const cases = computed(() => props.task.cases ?? [])
const queue = computed(() => reviewQueue(cases.value))
const pending = computed(() => cases.value.filter(c => c.status !== 'ready'))
function jump(event: Event) {
  const select = event.target as HTMLSelectElement
  if (select.value) emit('visit', select.value)
  select.value = ''
}
const active = computed(() => props.task.revisions.find(r => r.id === props.task.lockedId))
const catalog = computed(() => active.value?.catalog ?? props.task.catalog ?? [])
const editor = ref<HTMLDialogElement>()
const suggestions = ref<HTMLDialogElement>()
const suggested = computed(() => props.task.coverage?.suggestions ?? [])
const interactions = computed(() => props.task.coverage?.interactions ?? [])
const chosen = ref<string[]>([])
const selectedChecks = computed(() => suggested.value.filter(c => chosen.value.includes(c.id)))
const review = ref<HTMLDialogElement>()
const history = ref<HTMLDialogElement>()
const busy = ref(false)
const error = ref('')
const title = ref('')
const story = ref('')
const view = ref<View>('component')
const theme = ref<Theme>('light')
const width = ref(390)
const height = ref(640)
const required = ref(true)
const note = ref('')
const passed = ref(true)
const previous = ref('')
const original = computed(() => {
  const c = props.selected
  const prior = props.task.integration?.original?.cases
  if (!c || !prior) return
  const direct = prior.find(p => p.id === c.id)
  if (direct) return direct
  const matched = prior.filter(p => p.view === c.view && (c.story ? p.story === c.story : p.title === c.title))
  return matched.length === 1 ? matched[0] : undefined
})
const newCaseId = ref('')
const shot = ref('')
const evidence = shallowRef<Observation>()
const latest = computed(() => {
  const c = props.selected
  const usable = (o?: Observation) => c && o && o.caseId === c.id && o.revisionId === c.revisionId && o.kind !== 'unavailable' &&
    (!c.width || c.width === o.width) && (!c.height || c.height === o.height) && (!c.story || c.story === o.story) &&
    (!c.view || c.view === o.view) && (!c.theme || c.theme === o.theme) &&
    JSON.stringify(c.steps ?? []) === JSON.stringify(o.steps ?? [])
  if (usable(props.observation)) return props.observation
  return active.value?.observations.findLast(o => usable(o))
})
function themed(url?: string) {
  const allowed = previewUrl(url)
  if (!allowed) return
  const target = new URL(allowed)
  const selectedTheme = props.selected?.theme ?? settings(props.task).theme
  if (selectedTheme) target.searchParams.set('designTheme', selectedTheme)
  return target.href
}
const before = computed(() => {
  if (previous.value === 'original') return themed(original.value?.url)
  const revision = props.task.revisions.find(r => r.id === previous.value)
  if (!revision) return
  const c = props.selected
  if (c?.view === 'screen') return themed(revision.screenUrl)
  if (c?.story && c.story !== props.task.story) {
    const row = revision.catalog?.find(s => s.id === c.story)
    const base = previewUrl(revision.url)
    const path = row?.path ?? row?.url
    if (!path || !base) return
    const location = new URL(path, base)
    if (location.origin === new URL(base).origin) return themed(location.href)
    return
  }
  return themed(revision.url)
})
function change(event: Event) { emit('visit', (event.target as HTMLSelectElement).value) }
function nextCase() {
  const index = pending.value.findIndex(c => c.id === props.selected?.id)
  const target = pending.value[(index + 1) % pending.value.length]
  if (target) emit('visit', target.id)
}
function newCase() {
  const defaults = settings(props.task)
  title.value = ''
  width.value = defaults.width
  height.value = defaults.height
  theme.value = defaults.theme ?? 'system'
  view.value = defaults.view
  story.value = ''
  required.value = true
  error.value = ''
  editor.value?.showModal()
}
function openSuggestions() {
  chosen.value = suggested.value.map(c => c.id)
  error.value = ''
  suggestions.value?.showModal()
}
function add() {
  if (!title.value.trim()) return
  return addCases([{
    id: crypto.randomUUID(), title: title.value.trim(), width: width.value, height: height.value, theme: theme.value,
    view: view.value, required: required.value, story: view.value === 'component' ? story.value || undefined : undefined,
  }])
}
async function addCases(items: CaseInput[]) {
  if (!items.length || offline.value || busy.value || !props.task.lockedId) return
  busy.value = true
  try {
    await props.client.inventory(props.task.id, items, props.task.lockedId)
    newCaseId.value = items[0].id
    editor.value?.close()
    suggestions.value?.close()
    emit('refresh')
  } catch (reason) { error.value = message(reason) }
  finally { busy.value = false }
}
watch(() => props.task.lockedId, () => {
  suggestions.value?.close()
  editor.value?.close()
})
watch(cases, async list => {
  if (!newCaseId.value || !list.some(c => c.id === newCaseId.value)) return
  await nextTick()
  emit('visit', newCaseId.value)
  newCaseId.value = ''
})
async function openReview() {
  note.value = ''
  passed.value = true
  error.value = ''
  shot.value = ''
  const obs = latest.value
  evidence.value = obs
  review.value?.showModal()
  if (!obs) return
  try {
    const result = await props.client.loadImage(props.task.id, obs)
    if (evidence.value?.id === obs.id) shot.value = result
  } catch (reason) { error.value = 'Image unavailable. ' + message(reason) }
}
async function submit() {
  const c = props.selected
  const obs = evidence.value
  if (offline.value || !c?.revisionId || !obs || !shot.value || !note.value.trim() || busy.value) return
  busy.value = true
  try {
    await props.client.reviewCase(props.task.id, c.id, c.revisionId, obs.id, note.value.trim(), passed.value)
    review.value?.close()
    emit('refresh')
    if (passed.value && pending.value.length > 1) nextCase()
  } catch (reason) { error.value = message(reason) }
  finally { busy.value = false }
}
function compare() {
  previous.value = props.selected?.history.at(-1) ?? 'original'
  history.value?.showModal()
}
watch([() => props.selected?.revisionId, () => props.selected?.id, () => JSON.stringify(props.selected?.steps)], () => {
  review.value?.close()
  history.value?.close()
})
</script>

<template>
  <div class="state-tools">
    <template v-if="cases.length">
      <label class="picker">
        <span>{{ selected?.title || 'Select a case' }}</span><ChevronDown />
        <select aria-label="State case" :value="selected?.id" @change="change">
          <option v-for="c in cases" :key="c.id" :value="c.id">{{ c.title }} · {{ c.status }}</option>
        </select>
      </label>
      <label v-if="pending.length" class="picker queue" title="Jump to an unresolved case">
        <span>{{ queue.map(g => g.cases.length + ' ' + g.label).join(' · ') }}</span><ChevronDown />
        <select aria-label="Review queue" value="" @change="jump">
          <option value="" disabled>Jump to an unresolved case</option>
          <optgroup v-for="group in queue" :key="group.label" :label="group.label">
            <option v-for="item in group.cases" :key="item.id" :value="item.id">
              {{ item.title }} · {{ group.label }}
            </option>
          </optgroup>
        </select>
      </label>
      <button v-if="pending.length" class="attention" title="Next unresolved case" @click="nextCase">
        <CircleAlert /> {{ pending.length }} to review
      </button>
      <span v-else class="reviewed"><Check /> All {{ cases.length }} reviewed</span>
      <button v-if="selected?.history?.length || task.integration?.original" title="Compare revisions" aria-label="Revision history" @click="compare"><History /></button>
      <button v-if="selected" title="Check case" aria-label="Check case" @click="openReview"><ScanLine /><span class="action-name">Check case</span></button>
    </template>
    <button v-if="suggested.length || interactions.length" title="Suggested checks" aria-label="Suggested checks" @click="openSuggestions">
      <ListChecks /><span class="action-name">Suggested checks</span>
    </button>
    <button title="Add case" aria-label="Add case" @click="newCase"><Plus /><span class="action-name">Add case</span></button>
  </div>
  <div v-if="!cases.length" class="empty-state dots">
    <LayoutGrid />
    <h2>Which states need a check?</h2>
    <p>Ask your agent to inventory the supported states or add a case to start reviewing this direction.</p>
    <button class="primary" @click="newCase"><Plus /> Add the first case</button>
  </div>
  <dialog ref="suggestions" class="agent-dialog options" aria-labelledby="suggestions-title">
    <form @submit.prevent="addCases(selectedChecks)">
      <h2 id="suggestions-title">Suggested checks</h2>
      <fieldset v-if="suggested.length">
        <legend>Choose which sizes and themes to require for delivery.</legend>
        <label v-for="item in suggested" :key="item.id">
          <input v-model="chosen" type="checkbox" :value="item.id" /> {{ item.title }}
        </label>
      </fieldset>
      <template v-if="interactions.length">
        <h3>Interactions to try manually</h3>
        <ul><li v-for="hint in interactions" :key="hint">{{ hint }}</li></ul>
      </template>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <p v-if="offline" role="status" class="warning">Waiting for {{ task.worker?.name }} to reconnect.</p>
      <footer>
        <button type="button" @click="suggestions?.close()">Close</button>
        <button v-if="suggested.length" class="primary" :disabled="offline || busy || !selectedChecks.length">Add selected cases</button>
      </footer>
    </form>
  </dialog>
  <dialog ref="editor" class="agent-dialog options" aria-labelledby="case-title">
    <form @submit.prevent="add">
      <h2 id="case-title">Add a case</h2>
      <label>State name<input v-model="title" placeholder="Unavailable on a phone" required /></label>
      <label>View<select v-model="view"><option value="component">Component</option><option value="screen">{{ task.simulated ? 'Simulated screen' : 'Screen' }}</option></select></label>
      <label v-if="view === 'component'">Story or variant
        <select v-model="story"><option value="">Current example</option>
          <option v-for="row in catalog" :key="row.id" :value="row.id">{{ row.title }}</option>
        </select>
      </label>
      <div class="sizes">
        <label>Width<input v-model.number="width" type="number" min="100" max="8192" required /></label>
        <label>Height<input v-model.number="height" type="number" min="100" max="8192" required /></label>
        <label>Theme<select v-model="theme"><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
      </div>
      <label class="inline"><input v-model="required" type="checkbox" /> Required for delivery</label>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <p v-if="offline" role="status" class="warning">Waiting for {{ task.worker?.name }} to reconnect.</p>
      <footer><button type="button" @click="editor?.close()">Cancel</button><button class="primary" :disabled="offline || busy || !title.trim()">Add case</button></footer>
    </form>
  </dialog>
  <dialog ref="review" class="agent-dialog options" aria-labelledby="review-title">
    <form @submit.prevent="submit">
      <h2 id="review-title">{{ selected?.title }}</h2>
      <p v-if="selected?.note">Latest review · {{ selected.note }}</p>
      <template v-if="evidence">
        <p>{{ evidenceLabels[evidence.kind] }} for {{ active?.label }} · {{ selected?.title }}</p>
        <img v-if="shot" class="case-shot" :src="shot" alt="Captured case" />
        <LoaderCircle v-else-if="!error" class="spin" aria-label="Loading image" />
        <fieldset>
          <legend>Result</legend>
          <label><input v-model="passed" type="radio" :value="true" /> Pass</label>
          <label><input v-model="passed" type="radio" :value="false" /> Needs changes</label>
        </fieldset>
        <label>Review note<textarea v-model="note" required placeholder="What did you verify?" /></label>
      </template>
      <p v-else>Use the camera on this case to capture the view before recording a check. If you interacted with it, reset it first. Exact captures require a managed browser.</p>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <p v-if="offline" role="status" class="warning">Waiting for {{ task.worker?.name }} to reconnect.</p>
      <footer><button type="button" @click="review?.close()">Close</button><button v-if="evidence" class="primary" :disabled="offline || busy || !shot || !note.trim()">Record review</button></footer>
    </form>
  </dialog>
  <dialog ref="history" class="agent-dialog options case-history" aria-labelledby="history-title" @close="previous = ''">
    <h2 id="history-title">{{ selected?.title }} · History</h2>
    <label>Compare with
      <select v-model="previous">
        <option v-if="task.integration?.original" value="original">Standalone design · {{ task.integration.original.label }}</option>
        <option v-for="(id, i) in selected?.history" :key="i" :value="id">
        Version {{ i + 1 }} · {{ task.revisions.find(r => r.id === id)?.label }} · {{ id.slice(0,8) }}
      </option></select>
    </label>
    <div v-if="previous" class="versions">
      <div v-for="(url, i) in [before, themed(selected?.url)]" :key="i">
        <h3>{{ i ? 'Current' : previous === 'original' ? 'Standalone design' : 'Previous' }}</h3>
        <iframe v-if="url" :src="url" :width="selected?.width ?? settings(task).width" :height="selected?.height ?? settings(task).height"
          sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" :title="i ? 'Current case' : 'Earlier case'" />
        <p v-else>{{ !i && previous === 'original' ? 'No matching standalone case' : 'Preview unavailable' }}</p>
      </div>
    </div>
    <footer><button @click="previous = ''; history?.close()">Close</button></footer>
  </dialog>
</template>

<style scoped>
.state-tools, .state-tools .reviewed { display: flex; align-items: center; gap: 6px; flex-wrap: wrap }
.state-tools { padding: 8px 12px; border-bottom: 1px solid var(--line); font-size: 13px }
.state-tools .picker { margin-right: auto; max-width: 280px; background: var(--soft) }
.state-tools .picker span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis }
.state-tools .queue { margin-right: 0; max-width: 100%; color: #294dbd; background: var(--pale); font-size: 12px }
.state-tools .queue span { white-space: normal }
.attention { color: #925117 }
@media (max-width: 520px) {
  .state-tools .action-name { display: none }
  .state-tools .picker:first-child { flex: 1; min-width: 62px }
  .state-tools button { padding: 7px }
  .state-tools .queue { order: 1; width: 100%; justify-content: space-between }
}
.empty-state { flex: 1; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 14px; padding: 20px; text-align: center }
.empty-state h2 { font-size: 18px }
.empty-state p { max-width: 360px; color: var(--muted) }
.options h3 { margin-top: 16px; font-size: 13px }
.options ul { padding-left: 18px; margin-top: 6px; color: var(--muted); line-height: 1.5 }
.sizes { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: 10px }
.case-shot { max-height: 33vh; max-width: 100%; margin: 12px auto }
.case-history { width: min(94vw, 1400px) }
.versions { display: flex; gap: 18px; justify-content: safe center; max-height: 63vh; overflow: auto; padding: 8px }
.versions iframe { border: 1px solid var(--line); border-radius: 10px }
</style>
