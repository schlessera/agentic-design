<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ArrowRight, Check, CircleAlert, CodeXml, FolderGit2, LoaderCircle, Sparkles, Square } from '@lucide/vue'
import type { DesignClient, Implementation, ImplementationRequest, Revision, Task, WriteScope } from '../sdk/client'
import { hostNames, message } from './labels'

const props = defineProps<{ task: Task; design: Revision; client: DesignClient }>()
const emit = defineEmits<{ refresh: []; review: []; states: [] }>()
const request = computed(() => props.task.implementation)
const candidate = computed(() => props.task.revisions.find(r => r.id === request.value?.candidateId && r.role === 'implementation'))
const finished = computed(() => request.value && ['stale','cancelled'].includes(request.value.status))
const canStart = computed(() => !props.design.superseded && props.design.status === 'ready' &&
  !props.task.gaps?.length && !props.task.pendingLock && props.task.refresh?.status !== 'building')
const offline = computed(() => props.task.worker?.online === false)
const checkoutId = computed(() => props.task.worker?.taskId ?? props.task.id)
const spend = computed(() => props.task.automation?.spend)
const states = {
  queued:'Queued', implementing:'Implementing', candidate:'Candidate ready', verifying:'Verifying',
  blocked:'Blocked', verified:'Verified', cancelled:'Cancelled', stale:'Out of date',
}
const scopes = {story:'Story or variant only',component:'Component',feature:'Application feature',shared:'Shared design system'}
const limit = props.task.options?.writeScope
const initial = request.value?.scope ?? limit
const kind = ref<WriteScope['kind'] | ''>(initial?.kind ?? '')
const files = ref(initial?.paths.join('\n') ?? '')
const exclude = ref(initial?.exclude?.join('\n') ?? '')
const story = ref(initial?.story ?? '')
const scopeReason = ref('')
const maxAttempts = ref(3)
const minutes = ref(30)
const note = ref('')
const error = ref('')
const busy = ref(false)
const source = computed(() => props.design.catalog?.find(s => s.id === props.task.story)?.source)
const paths = (list: string) => list.split('\n').map(s => s.trim()).filter(Boolean)
const owners = (packages:string[]) => packages.map(p => p === '.' ? 'Project root' : p).join(', ')
const host = computed(() => props.task.autoDelivery ? 'T3 Code' : hostNames[props.task.host])
const repair = computed(() => request.value?.status === 'blocked' && !!request.value.candidateId)
const event = computed(() => props.task.events.findLast(e => e.kind === 'implement' && e.requestId === request.value?.requestId))
const report = computed(() => event.value?.reply)
// The agent stopped with a question before anything failed.
const answering = computed(() => !!report.value && ['queued','implementing','candidate'].includes(request.value!.status))
const canResume = computed(() => answering.value ||
  request.value?.status === 'blocked' && (!repair.value || request.value.attempts < request.value.maxAttempts))
const canReview = computed(() => request.value?.review?.required && candidate.value?.status === 'ready' &&
  !finished.value && request.value.status !== 'verifying' && request.value.review.passed !== true)
const selected = ref('')
const cases = computed(() => request.value?.cases ?? [])
const current = computed(() => cases.value.find(c => c.id === selected.value) ?? cases.value[0])
watch(() => current.value?.id, id => { selected.value = id ?? '' }, {immediate:true})
const original = computed(() => props.task.cases?.find(c => c.id === current.value?.id))
const images = ref<string[]>([])
const imageError = ref('')
const waiting = ref(false)

// Only show recorded evidence for this case. A new iframe would lose interaction state.
watch([() => original.value?.observationId, () => current.value?.observationId, () => request.value?.candidateId, offline],
  async (values, _, onCleanup) => {
    images.value = []
    imageError.value = ''
    if (offline.value) return
    let cancelled = false
    onCleanup(() => { cancelled = true })
    const observations = [props.design, candidate.value].map((r,i) =>
      r?.observations.find(o => o.id === values[i] && o.caseId === current.value?.id && o.kind !== 'unavailable'))
    try {
      const pair = await Promise.all(observations.map(o => o ? props.client.loadImage(props.task.id,o) : ''))
      if (!cancelled) images.value = pair
    } catch (reason) { if (!cancelled) imageError.value = message(reason) }
  }, {immediate:true})

watch([() => request.value?.requestId,() => request.value?.candidateId,() => request.value?.status,() => event.value?.id], () => {
  note.value = ''
  waiting.value = false
})
async function run(operation: () => Promise<Implementation>) {
  if (busy.value || offline.value || waiting.value) return
  const before = request.value?.status
  busy.value = true
  error.value = ''
  try {
    const result = await operation()
    // The next task snapshot is authoritative, including across simultaneous tabs.
    if (result.revisionId === props.design.id && before === request.value?.status && before !== result.status) waiting.value = true
    emit('refresh')
  } catch (reason) {
    error.value = message(reason)
    emit('refresh')
  } finally { busy.value = false }
}
let retry: ImplementationRequest | undefined
function start() {
  if (!canStart.value || (request.value && !finished.value)) return
  const scope = kind.value ? {
    ...limit, kind: kind.value, paths:paths(files.value), exclude:paths(exclude.value),
    story: kind.value === 'story' ? story.value.trim() || undefined : undefined,
  } : undefined
  const input = {revisionId:props.design.id, maxAttempts:maxAttempts.value, minutes:minutes.value,
    scope, scopeReason:finished.value && scopeReason.value.trim() || undefined}
  if (!retry || retry.maxAttempts !== input.maxAttempts || retry.minutes !== input.minutes ||
      retry.scopeReason !== input.scopeReason || JSON.stringify(retry.scope) !== JSON.stringify(scope) ||
      retry.requestId === request.value?.requestId) {
    retry = {...input,requestId:crypto.randomUUID()}
  }
  run(() => props.client.requestImplementation(props.task.id,retry!))
}
function review(passed:boolean) {
  const item = request.value
  if (item?.candidateId && canReview.value && note.value.trim()) {
    const candidateId = item.candidateId
    run(() => props.client.reviewImplementation(props.task.id,item.requestId,candidateId,passed,note.value.trim()))
  }
}
</script>

<template>
  <section class="implementation" aria-label="Implementation">
    <div class="content">
      <header>
        <h2><CodeXml /> Implement {{ design.label }}</h2>
        <span v-if="request" role="status" class="stage" :class="request.status">{{ states[request.status] }}</span>
      </header>
      <p class="destination"><FolderGit2 /> {{ task.worker?.name }} {{ task.checkout }} · {{ host }}</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="!task.implementationVersion" class="warning">Upgrade Agentic Design on the checkout machine to implement and verify changes.</p>
      <template v-else>
        <p v-if="spend?.hostReason || spend?.reason" class="warning">{{ spend.hostReason || spend.reason }}</p>
        <p v-else-if="spend?.remainingCents != null">Remaining budget · {{ (spend.remainingCents/100).toFixed(2) }} USD</p>
        <div v-if="report" class="report">
          <h3><Sparkles /> {{ hostNames[report.host] }}</h3>
          <p>{{ report.text }}</p>
        </div>
        <form v-if="!request || finished" @submit.prevent="start">
          <h3>Changes allowed</h3>
          <p>Work starts from the captured checkout in a separate copy. The approved design and working files stay unchanged.</p>
          <p v-if="finished" class="warning">Previous scope · {{ request?.scope.paths.join(', ') }}</p>
          <div class="choices">
            <label>Scope
              <select v-model="kind" aria-label="Scope">
                <option value="">Detect from the design</option>
                <option v-for="(label,key) in scopes" :key="key" :value="key">{{ label }}</option>
              </select>
            </label>
            <label>Maximum attempts<input v-model.number="maxAttempts" type="number" min="1" max="20" step="1" required /></label>
            <label>Time limit in minutes<input v-model.number="minutes" type="number" min="1" max="1440" step="1" required /></label>
          </div>
          <template v-if="kind">
            <label>Allowed files or directories
              <textarea v-model="files" rows="2" required :placeholder="source || 'One repository-relative path per line'" />
            </label>
            <button v-if="kind === 'story' && source && !files.trim()" type="button" class="secondary" @click="files = source">Use {{ source }}</button>
            <label v-if="kind === 'story'">Story export or variant ID (optional)
              <input v-model="story" placeholder="Leave blank to allow the whole story file" />
            </label>
            <label>Excluded paths (optional)<textarea v-model="exclude" rows="1" placeholder="One path per line" /></label>
          </template>
          <p v-else>Use the project’s ownership rules and the selected example. Choose a scope above to limit edits to specific files.</p>
          <label v-if="finished">Reason for widening scope
            <textarea v-model="scopeReason" rows="2" placeholder="Required if this request expands the previous scope" />
          </label>
          <p v-if="task.options?.package">Selected package · <code>{{ task.options.package }}</code></p>
          <p v-if="limit?.packages?.length">Owning packages · {{ owners(limit.packages) }}</p>
          <p v-if="limit?.roles?.length">Allowed file roles · {{ limit.roles.join(', ') }}</p>
          <h3>Verification</h3>
          <p>Compare the approved states and run project checks for the changed behavior. The implementing agent registers the checks on the checkout machine.</p>
          <p v-if="!canStart" class="warning">{{ task.gaps?.join(' · ') || 'Review the current design before starting.' }}</p>
          <p v-if="task.autoDelivery || task.host !== 'cli'">This request can start a paid agent turn.</p>
          <p v-else>Use the local coding agent to pick up the saved request.</p>
          <footer>
            <button type="submit" class="primary" :disabled="busy || waiting || !canStart || !!kind && !paths(files).length">
              <LoaderCircle v-if="busy || waiting" class="spin" /> Start implementation <ArrowRight />
            </button>
            <button v-if="!canStart" type="button" class="secondary" @click="emit('states')">Review states</button>
          </footer>
        </form>
        <article v-else-if="request">
          <div class="row">
            <h3>{{ scopes[request.scope.kind] }}</h3>
            <span>{{ request.attempts }} of {{ request.maxAttempts }} attempts used</span>
          </div>
          <p v-if="request.deadlineMs && request.pausedAtMs">
            Time limit · Stopped until you answer · {{ Math.ceil((request.deadlineMs - request.pausedAtMs) / 60_000) }} min left
          </p>
          <p v-else-if="request.deadlineMs">Time limit · {{ new Date(request.deadlineMs).toLocaleString() }}</p>
          <p v-if="request.spentCents != null">Implementation spend · {{ (request.spentCents/100).toFixed(2) }} USD</p>
          <p v-if="request.scope.packages?.length">Owning packages · {{ owners(request.scope.packages) }}</p>
          <p v-if="request.scope.roles?.length">Allowed file roles · {{ request.scope.roles.join(', ') }}</p>
          <p v-for="path in request.scope.paths" :key="path"><code>{{ path }}</code></p>
          <p v-if="request.scope.story">Story or variant · {{ request.scope.story }}</p>
          <p v-if="request.scope.exclude?.length">Excluded · {{ request.scope.exclude.join(', ') }}</p>
          <p v-if="request.repairNote">Note to the agent · {{ request.repairNote }}</p>
          <p v-if="request.rationale">{{ request.rationale }}</p>
          <p v-if="request.status === 'queued' && task.host === 'cli' && !task.autoDelivery">
            Pick up this request on the checkout machine.
            <code class="pickup">design call implementation.inspect '{{ JSON.stringify({taskId:checkoutId}) }}'</code>
          </p>
          <p v-else-if="request.status === 'queued' && !task.connected && !task.autoDelivery">Waiting for the bound agent to reconnect.</p>
          <p v-else-if="request.status === 'implementing' && !report"><LoaderCircle class="spin" /> Preparing the candidate in a separate copy.</p>
          <p v-if="request.checkIds?.length">Project checks · {{ request.checkIds.join(', ') }}</p>
          <p v-else>Waiting for named project checks.</p>
          <p v-for="gap in request.gaps" :key="gap" class="warning"><CircleAlert /> {{ gap }}</p>
          <p v-if="request.review?.note">Engineering review · {{ request.review.note }}</p>
          <p v-else-if="request.review?.required">An independent engineering review is required before delivery.</p>
          <label v-if="canReview || canResume">{{ answering ? 'Your answer or notes' : 'Review or repair notes' }}
            <textarea v-model="note" rows="2" :placeholder="answering ? 'Answer the agent or say how to continue' : 'Cite affected files, behavior and evidence'" />
          </label>
          <small v-if="answering">To allow more files, cancel this request and start one with a wider scope.</small>
          <footer>
            <button v-if="request.patchId" class="primary" @click="emit('review')">Review patch <ArrowRight /></button>
            <button v-if="canReview" class="secondary" :disabled="!note.trim() || busy || waiting" @click="review(true)"><Check /> Pass review</button>
            <button v-if="canReview" class="secondary" :disabled="!note.trim() || busy || waiting" @click="review(false)">Record issue</button>
            <button v-if="canResume" class="secondary" :disabled="busy || waiting || answering && !note.trim()" @click="run(() => client.resumeImplementation(task.id,request!.requestId,note.trim() || undefined))">
              {{ answering ? 'Send answer' : repair ? 'Request repair' : 'Resume implementation' }}
            </button>
            <button v-if="request.status !== 'verified'" class="secondary" :disabled="busy || waiting" @click="run(() => client.cancelImplementation(task.id,request!.requestId))"><Square /> Cancel implementation</button>
          </footer>
          <small v-if="request.status !== 'verified'">Cancellation prevents new results. An external agent turn may continue.</small>
        </article>
        <article v-if="candidate && current && !finished">
          <div class="row">
            <h3>Compare evidence</h3>
            <select v-model="selected" aria-label="Compare case">
              <option v-for="item in cases" :key="item.id" :value="item.id">{{ item.title }} · {{ item.status }}</option>
            </select>
          </div>
          <p v-if="imageError" class="warning">{{ imageError }}</p>
          <div class="pair">
            <figure v-for="(title,index) in ['Approved design','Implementation']" :key="title">
              <figcaption>{{ title }}</figcaption>
              <img v-if="images[index]" :src="images[index]" :alt="title + ' · ' + current.title" />
              <p v-else>Awaiting evidence</p>
            </figure>
          </div>
        </article>
      </template>
    </div>
  </section>
</template>

<style scoped>
.implementation { flex: 1; min-height: 0; overflow: auto; padding: 22px 18px 90px; background: #f7f8fb; font-size: 13px; overflow-wrap: anywhere }
.content { max-width: 860px; margin: auto }
header, h2, footer, .destination, .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap }
h2 { font-size: 18px; letter-spacing: -.03em }
h3 { font-size: 14px; margin: 0 }
form h3:not(:first-child) { margin-top: 20px }
.destination { font-size: 12px; color: var(--muted) }
.stage { padding: 3px 8px; border-radius: 6px; background: var(--pale); color: var(--blue); font-weight: 580 }
.verified { color: #15654b; background: #ddf5eb }
.blocked, .stale, .cancelled { color: #984b0e; background: #fff3e3 }
.report { margin-top: 16px; padding: 12px 18px; border-radius: 12px; background: var(--pale) }
.report p { color: inherit; white-space: pre-wrap }
.report svg { vertical-align: middle; color: var(--blue) }
form, article { background: white; border: 1px solid var(--line); margin-top: 16px; border-radius: 12px; padding: 18px }
p, small { display: block; margin-top: 7px; color: var(--muted) }
.warning { color: #984b0e }
p svg { vertical-align: middle }
label { display: grid; gap: 5px; font-weight: 540; margin-top: 14px }
select, input, textarea { color: #1d2332; background: white; font: inherit; font-weight: 400; border: 1px solid #ccd3df; border-radius: 7px; padding: 8px; min-width: 0; max-width: 100% }
textarea { resize: vertical; font-weight: 400 }
.choices, .pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px }
.choices { grid-template-columns: minmax(0, 1.5fr) repeat(2, minmax(0, 1fr)) }
.row { justify-content: space-between }
.row span { font-size: 12px; color: var(--muted) }
footer { margin-top: 14px }
.pickup { display: block; background: var(--soft); padding: 8px; margin-top: 6px; user-select: all; border-radius: 6px }
figure { margin: 12px 0 0 }
figcaption { margin-bottom: 6px; font-weight: 550 }
img { display: block; width: 100%; border: 1px solid var(--line); border-radius: 8px }
@container work (max-width: 560px) {
  .choices, .pair { grid-template-columns: 1fr }
  .implementation { padding-inline: 10px }
}
</style>
