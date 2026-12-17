<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { Check, CircleAlert, Download, FileDiff, GitBranch, LoaderCircle, RefreshCw, ShieldCheck, Undo2 } from '@lucide/vue'
import type { DesignClient, Patch, Revision, Task } from '../sdk/client'
import { builtOn, message } from './labels'

const props = defineProps<{ task: Task; revision: Revision; client: DesignClient; server?: boolean }>()
const emit = defineEmits<{ states: []; implement: []; refresh: [] }>()
const patch = shallowRef<Patch>()
const scope = ref<'design' | 'feature' | 'recovery'>('design')
const busy = ref('')
const error = ref('')
const confirmation = ref<HTMLDialogElement>()
const action = ref<'apply' | 'undo'>('apply')
const ownership = ref<Record<string, string>>({})
const retired = computed(() => ['cancelled','stale'].includes(props.task.implementation?.status ?? ''))
const implementation = computed(() => {
  const request = props.task.implementation
  // An existing delivery still owns its recovery journal after a case
  // change or cancellation. Keep it inspectable on the original design.
  return request?.revisionId === props.revision.id && (!retired.value || request.patchId) ? request : undefined
})
const candidate = computed(() => implementation.value?.candidateId || undefined)
const verifying = computed(() => implementation.value?.status === 'verifying' || patch.value?.status === 'verifying')
const persisted = computed(() => {
  const { task, revision } = props
  if (implementation.value) return implementation.value.patchId
  if (task.preparedPatch?.revisionId === revision.id && !task.preparedPatch.candidateId) return task.preparedPatch.patchId
  const shared = task.reconciliation
  if (shared?.revisionId === revision.id && shared?.ownerId === task.id && !task.implementation) return shared.patchId
  // Older Studio versions only recorded the inspection/undo reference locally.
  if (!task.implementation) return sessionStorage.getItem('design.patch.' + task.id + '.' + revision.id)
})
const target = computed(() => JSON.stringify([props.task.id, props.revision.id, implementation.value?.requestId,
  candidate.value, implementation.value?.planId, persisted.value]))
const canPrepare = computed(() => props.task.implementationVersion && !verifying.value && (!implementation.value ||
  !retired.value && props.task.revisions.some(r => r.id === candidate.value && r.status === 'ready' && !r.superseded)))
const machine = computed(() => props.task.worker?.name ?? (props.server ? 'Server' : ''))
const builder = computed(() => builtOn(props.task, props.task.revisions.find(r => r.id === candidate.value) ?? props.revision))
const localApproval = computed(() => props.task.worker && !props.task.worker.allowApply)
const offline = computed(() => props.task.worker?.online === false)
const outstanding = computed(() => (props.task.cases ?? []).filter(c => c.required !== false && c.status !== 'ready'))
const gaps = computed(() => [...new Set([...(patch.value?.gaps ?? []), ...(props.task.gaps ?? []), ...(implementation.value?.gaps ?? [])])])
const canApply = computed(() => !!props.task.implementationVersion && !verifying.value && !offline.value &&
  patch.value?.canApply && !gaps.value.length && !!patch.value.planId && !!patch.value.checkIds?.length &&
  (!implementation.value || implementation.value.status === 'verified'))
const unresolved = computed(() => patch.value?.disputed.some(path => !ownership.value[path]))
const diff = computed(() => (scope.value === 'design' ? patch.value?.designDiff : scope.value === 'recovery' ? patch.value?.recoveryDiff : patch.value?.featureDiff) || '')
const lines = computed(() => {
  const parts: {name: string; lines: string[]}[] = []
  for (const raw of diff.value.split('\n')) {
    if (!parts.length || raw.startsWith('diff --git ')) {
      const match = raw.match(/^diff --git a\/(.*?) b\/(.*)$/)
      parts.push({ name: match?.[2] ?? 'Changes', lines: [] })
    }
    parts.at(-1)!.lines.push(raw)
  }
  return parts
})
function lineType(text: string) {
  if (text.startsWith('+++') || text.startsWith('---') || text.startsWith('index ') || text.startsWith('diff --git')) return 'meta'
  return text[0] === '+' ? 'addition' : text[0] === '-' ? 'deletion' : text.startsWith('@@') ? 'hunk' : ''
}

// A poll can replace the selected request, plan or patch while an earlier
// response is in flight. Its approval must never follow the new selection.
let generation = 0
async function run(label: string, operation: () => Promise<Patch>, expected?: string) {
  if (busy.value || offline.value) return
  const ticket = ++generation
  busy.value = label
  error.value = ''
  try {
    const result = await operation()
    if (ticket !== generation) return
    if (result.revisionId !== props.revision.id || (result.candidateId || undefined) !== candidate.value ||
        expected && result.patchId !== expected || implementation.value?.planId && result.planId !== implementation.value.planId)
      throw new Error('The active patch changed. Inspect it again.')
    if (props.task.worker && !/^[a-f0-9]{64}$/.test(result.patchId)) throw new Error('Invalid patch ID from the worker.')
    patch.value = result
    emit('refresh')
  } catch (reason) {
    if (ticket !== generation) return
    error.value = message(reason)
    patch.value = undefined
    emit('refresh')
  } finally { if (ticket === generation) busy.value = '' }
}

function prepare() {
  if (!canPrepare.value) return
  const paths = patch.value?.disputed ?? []
  const include = paths.filter(path => ownership.value[path] === 'include')
  const exclude = paths.filter(path => ownership.value[path] === 'exclude')
  return run('Preparing patch', () => props.client.preparePatch(props.task.id, props.revision.id, {
    candidateId:candidate.value, planId:implementation.value?.planId || patch.value?.planId || undefined,
    ...(paths.length ? {include,exclude} : {}),
  }))
}
function inspect() {
  const patchId = patch.value?.patchId ?? persisted.value
  if (patchId) return run('Inspecting checkout', () =>
    props.client.inspectPatch(props.task.id, props.revision.id, patchId, candidate.value), patchId)
}
function verify() {
  const p = patch.value
  if (!p || verifying.value || !props.task.implementationVersion) return
  return run('Verifying in a copy', () => props.client.verifyPatch(props.task.id, p.revisionId, p.patchId, {
    candidateId:candidate.value, checkIds:p.checkIds?.length ? p.checkIds : undefined,
    ...(implementation.value?.patchId === p.patchId ? {background:true,runId:crypto.randomUUID()} : {}),
  }), p.patchId)
}
function ask(next: typeof action.value) {
  action.value = next
  confirmation.value?.showModal()
}
async function confirmChange() {
  const p = patch.value
  const undo = action.value === 'undo'
  if (!p || busy.value || offline.value || localApproval.value || (undo ? !p.canUndo : !canApply.value)) return
  confirmation.value?.close()
  await run(undo ? 'Restoring files' : 'Applying changes', () => props.client.call('patch.' + action.value, {
    taskId: props.task.id, revisionId: p.revisionId, candidateId:candidate.value, patchId: p.patchId, confirm: true,
  }), p.patchId)
}
function download() {
  const url = URL.createObjectURL(new Blob([diff.value], {type:'text/x-patch'}))
  const link = document.createElement('a')
  link.download = props.revision.label + '-' + scope.value + '.patch'
  link.href = url
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
// Reconnect by inspecting the same patch. Never prepare, verify or write on mount.
watch([target,offline,localApproval,() => implementation.value?.status,() => implementation.value?.runId],
  ([key,paused],[previous]) => {
    generation++
    confirmation.value?.close()
    busy.value = error.value = ''
    if (key !== previous) {
      patch.value = undefined
      ownership.value = {}
      scope.value = 'design'
    }
    if (!paused) inspect()
  }, {immediate:true})
</script>

<template>
  <section class="review-page" aria-label="Patch review">
    <div class="review-summary">
      <div class="review-heading">
        <h2><FileDiff /> Changes for {{ revision.label }}</h2>
        <span v-if="patch" :class="['status-pill', patch.status]">{{ patch.status }}</span>
        <button class="icon" aria-label="Inspect checkout" title="Inspect checkout" :disabled="!!busy || !patch && !persisted" @click="inspect"><RefreshCw /></button>
      </div>
      <p class="destination" :title="patch?.destination || task.checkout">
        <GitBranch /> {{ machine ? machine + ' · ' : '' }}{{ patch?.destination || task.checkout }}
        <span v-if="patch?.branch">· {{ patch.branch }} · {{ patch.head?.slice(0, 8) }}</span>
      </p>
      <p v-if="builder" class="base-note">Preview built on {{ builder }}. Patch verification and delivery run on {{ machine || 'the checkout machine' }}.</p>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <p v-if="patch?.supersededBy" class="attention">Replaced by combined patch {{ patch.supersededBy }}</p>
      <p v-if="patch?.verificationScope === 'destination'" :class="patch.destinationVerified ? 'reviewed' : 'attention'">
        {{ patch.destinationVerified ? 'Project checks passed on the destination.' : 'Destination still needs a successful project check.' }}
      </p>
      <p v-if="!task.implementationVersion" class="attention">Upgrade Agentic Design on the checkout machine to implement and verify changes.</p>
      <p v-else-if="verifying" class="activity" role="status"><LoaderCircle class="spin" /> Running checks on {{ machine || 'the checkout machine' }}…</p>
      <p v-else-if="!patch && !busy && !task.standalone" class="base-note">
        {{ implementation ? 'Waiting for an implementation patch.' : 'Implement the approved design to prepare a deliverable patch.' }}
        <button class="secondary" @click="emit('implement')">{{ implementation ? 'View implementation' : 'Go to Implement' }}</button>
      </p>
      <button v-if="!patch && !busy && canPrepare" class="secondary" @click="prepare">{{ candidate ? 'Prepare patch' : 'Compare design only' }}</button>
      <p v-if="patch && !patch.canUndo && !patch.checkIds?.length && task.implementationVersion" class="attention">
        Replay only. Register project checks with <code>design call verification.plan</code> on the checkout machine and prepare a new patch.
      </p>
      <div v-if="busy" class="activity" role="status"><LoaderCircle class="spin" /> {{ busy }}…</div>
      <div v-if="outstanding.length || gaps.length || patch?.drift?.length" class="checks">
        <button v-if="outstanding.length" class="attention" @click="emit('states')">
          <CircleAlert /> Review {{ outstanding.length }} outstanding {{ outstanding.length === 1 ? 'case' : 'cases' }}
        </button>
        <p v-for="gap in gaps" :key="gap" class="attention"><CircleAlert /> {{ gap }}</p>
        <p v-for="file in patch?.drift" :key="file" class="attention"><CircleAlert /> {{ file }}</p>
      </div>
      <template v-if="patch">
        <div class="review-actions">
          <button v-if="task.implementationVersion && !(implementation && retired) && !verifying && !patch.canUndo && !patch.supersededBy && !['present','drifted','recovery'].includes(patch.status)" class="secondary" :disabled="!!busy" @click="verify">
            <ShieldCheck /> {{ patch.checkIds?.length ? 'Verify patch' : 'Replay only' }}
          </button>
          <button v-if="implementation" class="secondary" @click="emit('implement')">View implementation</button>
          <button v-if="!localApproval && canApply" class="primary" :disabled="!!busy" @click="ask('apply')">Apply patch…</button>
          <button v-if="!localApproval && patch.canUndo" class="secondary" :disabled="!!busy" @click="ask('undo')"><Undo2 /> Undo…</button>
          <button class="secondary" :disabled="!!busy || !diff" @click="download"><Download /> Download diff</button>
        </div>
        <p v-if="task.worker && localApproval" class="local-approval">
          Approve checkout changes locally on {{ machine }}.
          <template v-if="patch.canUndo || canApply">
            Run this command there to review and confirm.
            <code>design {{ patch.canUndo ? 'undo' : 'apply' }} {{ task.worker.taskId }} {{ patch.patchId }}</code>
          </template>
        </p>
        <div class="checks">
          <details v-for="(check, index) in patch.checks" :key="index">
            <summary><Check v-if="['passed','pass','verified'].includes(check.status)" class="reviewed" />
              <CircleAlert v-else class="warning" /> {{ check.id ? check.id + ' · ' : '' }}{{ check.name }} · {{ check.status }} {{ check.execution ? '· ' + check.execution : '' }}</summary>
            <p v-if="check.tests">Tests · {{ check.tests.passed }} passed · {{ check.tests.failed }} failed · {{ check.tests.skipped }} skipped</p>
            <p>{{ check.detail }}</p>
          </details>
        </div>
        <details class="file-list">
          <summary>{{ patch.files.length }} {{ patch.files.length === 1 ? 'file' : 'files' }} in this patch</summary>
          <p v-for="file in patch.files" :key="file.path"><small>{{ file.kind }}</small> {{ file.path }}</p>
        </details>
        <div class="diff-tabs">
          <button :aria-pressed="scope === 'design'" @click="scope = 'design'">{{ candidate ? 'Implementation changes' : 'Design changes' }}</button>
          <button :aria-pressed="scope === 'feature'" @click="scope = 'feature'">Full feature</button>
          <button v-if="patch.recoveryDiff" :aria-pressed="scope === 'recovery'" @click="scope = 'recovery'">Remaining changes</button>
        </div>
        <p class="base-note">{{ scope === 'design' ? (candidate ? 'Implementation compared with the captured working files.' : 'Design compared with the captured working files.') :
          scope === 'recovery' ? 'Inspect these changes before continuing recovery.' : 'Compared with the starting commit.' }}</p>
        <form v-if="scope === 'feature' && patch.disputed.length" class="attribution" @submit.prevent="prepare">
          <strong>Which earlier changes belong to this task?</strong>
          <details v-if="patch.attributionDiff">
            <summary>Review earlier edits</summary>
            <pre>{{ patch.attributionDiff }}</pre>
          </details>
          <label v-for="path in patch.disputed" :key="path">{{ path }}
            <select v-model="ownership[path]" required>
              <option :value="undefined">Choose…</option><option value="include">Include</option><option value="exclude">Exclude</option>
            </select>
          </label>
          <button class="secondary" :disabled="!!busy || !canPrepare || unresolved">Update comparison</button>
        </form>
      </template>
    </div>
    <div v-if="diff" class="diff-body">
      <details v-for="(file, i) in lines" :key="scope + i" open>
        <summary>{{ file.name }}</summary>
        <pre><code v-for="(line, n) in file.lines" :key="n" :class="lineType(line)">{{ line || ' ' }}</code></pre>
      </details>
    </div>
    <p v-else-if="patch" class="base-note">No diff available for this comparison.</p>
    <dialog ref="confirmation" class="agent-dialog">
      <template v-if="patch">
        <h2>{{ action === 'apply' ? 'Apply changes' : 'Undo changes' }} for {{ revision.label }}?</h2>
        <p>{{ action === 'apply' ? 'Write the patch to' : 'Restore the previous working files in' }} <code>{{ patch.destination }}</code>{{ task.worker ? ' on ' + machine : server ? ' on the server' : '' }}.</p>
        <p>{{ patch.files.length }} {{ patch.files.length === 1 ? 'file' : 'files' }} will change. Staging is preserved.</p>
        <footer>
          <button @click="confirmation?.close()">Cancel</button>
          <button class="primary" :disabled="!!busy" @click="confirmChange">{{ action === 'apply' ? 'Apply patch' : 'Undo patch' }}</button>
        </footer>
      </template>
    </dialog>
  </section>
</template>

<style scoped>
.review-page { flex: 1; min-height: 0; overflow: auto; padding: 22px; background: #f7f8fb; font-size: 13px; overflow-wrap: anywhere }
.review-summary, .diff-body { max-width: 1160px; margin: auto }
.review-heading, h2, .destination, .activity, .review-actions, .checks, .checks p, .diff-tabs { display: flex; align-items: center; gap: 8px; flex-wrap: wrap }
h2 { font-size: 18px; letter-spacing: -.03em }
.review-heading button { margin-left: auto }
.destination, .base-note { color: var(--muted); font-size: 12px; margin: 5px 0 14px }
.status-pill { background: #e7ebf3; font-weight: 580; font-size: 12px; color: #4a556d; border-radius: 6px; padding: 3px 8px; text-transform: capitalize }
.verified, .applied, .present { background: #ddf5eb; color: #15654b }
.local-approval { background: var(--pale); padding: 10px 12px; margin-top: 12px; border-radius: 8px }
.local-approval code { min-width: 0; padding: 6px 0 0; user-select: all }
.attention, .failed, .drifted, .recovery { color: #9a4f18 }
.checks, .file-list { margin: 14px 0 }
.checks details { max-width: 100% }
details p { padding: 5px 8px }
summary { font-weight: 560 }
.diff-tabs { margin-top: 20px; gap: 4px }
.diff-tabs button[aria-pressed="true"] { box-shadow: inset 0 0 0 1px #cfdbfc }
.attribution { background: #fff3e3; border-radius: 10px; padding: 14px; margin: 10px 0 }
.attribution pre { margin-top: 8px; overflow: auto; max-height: 35vh }
.attribution label { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 8px 0 }
.attribution select { border: 1px solid #e6d9cd; border-radius: 5px; background: white; padding: 4px }
.diff-body details { margin-bottom: 14px; background: white; border: 1px solid var(--line); border-radius: 10px; overflow: hidden }
.diff-body summary { padding: 10px 12px }
.diff-body pre { margin: 0; overflow: auto; max-height: 60vh; border-top: 1px solid var(--line); font: 12px/1.6 ui-monospace, monospace }
code { display: block; min-width: max-content; padding: 0 12px }
.attention code, dialog code { display: inline; padding: 0 }
.addition { color: #145338; background: #dbf7e9 }
.deletion { color: #852d21; background: #ffebe8 }
.meta { color: var(--muted) }
.hunk { color: #243f8e; background: #edf2ff }
</style>
