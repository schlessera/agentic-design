<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import {
  ArrowUp, Check, CheckCheck, ChevronDown, CircleAlert, CornerDownRight, Image as ImageIcon, ImageOff, Images,
  Info, Link2, LoaderCircle, LockKeyhole, LockKeyholeOpen, MessageSquare, Plus, RefreshCw, ScanLine, Sparkles, Unplug, X,
} from '@lucide/vue'
import type { AgentCandidate, ComparisonSettings, DesignClient, Observation, Reference, Revision, Task } from '../sdk/client'
import type { Activity } from './activity'
import type { Composer, Mode } from './composer'
import { groups, settings, visibleRevisions } from './board'
import { current, describe, describeRevision, evidenceLabels, external, hostNames, message } from './labels'

const props = defineProps<{
  task: Task
  client: DesignClient
  composer: Composer
  mode: Mode
  track: Activity
  open: boolean
  server?: boolean
  /** Shown as a separate tool, without the rest of the workspace. */
  embedded?: boolean
}>()
const emit = defineEmits<{
  refresh: []
  close: []
  /** Show this design on the canvas, without a new choice of what the message refers to. */
  visit: [id: string]
  revisit: [ref: Reference, comparison?: ComparisonSettings]
  /** The reviewer chose another design for the message. */
  choose: [id: string]
  material: [id: string]
  related: []
}>()
const {
  text, count, redirect, references, citations, cited, displayText, revisionId, caseId, observation, region,
  selected, evidence, select, retry, duplicate, sending, capturing, error, offline,
} = props.composer

const checkoutMachine = computed(() => props.task.worker?.name ?? (props.server ? 'Studio server' : 'This machine'))
const hasRemoteBuilds = computed(() => props.task.previewBuild || props.task.revisions.some(r => r.buildServer))
const locked = computed(() => props.task.revisions.find(r => r.id === props.task.lockedId))
const selectedCase = computed(() => props.task.cases?.find(c => c.id === caseId.value))
const role = ref<Reference['role']>('preference')
const referenceRegion = ref('')
const referenceDialog = ref<HTMLDialogElement>()
const conversation = ref<HTMLElement>()
const taskDetails = ref<HTMLDetailsElement>()
const input = ref<HTMLTextAreaElement>()
const imageDialog = ref<HTMLDialogElement>()
const preview = ref('')
const deciding = ref(false)
const unlocking = ref(false)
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

const revisions = computed(() => visibleRevisions(props.task))
const alternatives = computed(() => revisions.value.filter(r => !current(r)))
const pendingSlots = computed(() => groups(props.task).at(-1)?.items.filter(r => !r.caseId && r.status !== 'ready' && !r.refreshed) ?? [])
const evidenceImage = computed(() => observation.value && props.client.imageUrl(observation.value))
const result = (id?: string) => props.task.revisions.find(r => r.id === id && r.status === 'ready' && r.role !== 'implementation')
const events = computed(() => props.task.events.map(event => {
  const source = props.task.revisions.find(r => r.id === event.revisionId)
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

watch(pendingSlots, list => { if (!list.length && !retry.value) redirect.value = false })
watch([() => events.value.length, () => alternatives.value.length, () => props.open, () => events.value.filter(e => e.reply).length], (_next, old) => {
  const el = conversation.value
  if (old && el && el.scrollHeight - el.scrollTop - el.clientHeight > 70 && old[2]) return
  nextTick(() => { if (conversation.value) conversation.value.scrollTop = conversation.value.scrollHeight })
}, { immediate: true })

function focus() { nextTick(() => input.value?.focus()) }
defineExpose({ focus })
async function send(repeat = false) {
  if (await props.composer.send(repeat)) focus()
}
function edit() {
  props.composer.edit()
  focus()
}
function chooseRevision(event: Event) {
  select((event.target as HTMLSelectElement).value, caseId.value)
  emit('choose', revisionId.value)
}
function chooseObservation(event: Event) {
  observation.value = evidence.value.find(o => o.id === (event.target as HTMLSelectElement).value)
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
  props.track('reference', {revisionId:ref.revisionId})
  references.value.push(ref)
  region.value = ''
  observation.value = undefined
  referenceDialog.value?.close()
  input.value?.focus()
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
async function unlock() {
  if (unlocking.value) return
  unlocking.value = true
  try {
    await props.client.unlock(props.task.id)
    emit('refresh')
  } catch (reason) { error.value = message(reason) }
  finally { unlocking.value = false }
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
</script>

<template>
  <aside v-show="open" aria-label="Conversation">
    <header class="panel-top">
      <h1><MessageSquare /> Conversation</h1>
      <button v-if="!embedded" aria-label="Hide conversation" class="icon" @click="emit('close')"><X /></button>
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
        <template v-else-if="!task.standalone && !embedded"><dt>Feature</dt><dd><button class="unlock" @click="emit('related')">Related design tasks</button></dd></template>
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
          <button class="unlock" :disabled="unlocking || offline" @click="unlock"><LockKeyholeOpen /> Unlock</button></dd></template>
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
            <button v-if="event.source" class="tag" :disabled="offline" @click="emit('revisit', {revisionId:event.source.id,observationId:event.observationId,view:event.view}, event.comparison)">
              {{ describeRevision(event.source) }} {{ event.region }}
            </button>
            <button v-if="event.image" class="attachment" :title="event.image.id"
              :disabled="offline || event.image.kind === 'unavailable'" @click="openImage(event.image)">
              {{ evidenceLabels[event.image.kind] }}
            </button>
          </div>
          <div v-if="event.references?.length" class="ref-list">
            <button v-for="(ref, i) in event.references" :key="i" class="tag"
              :disabled="offline || (embedded || !!task.worker) && external(task, ref)" @click="emit('revisit', ref)">
              <LockKeyhole v-if="ref.role === 'constraint'" />{{ describe(task, ref) }}
            </button>
          </div>
          <p>{{ event.displayText }}</p>
          <button v-for="item in event.materials" :key="item.id" class="attachment" :disabled="offline" @click="emit('material', item.id)"><Images /> {{ item.title }}</button>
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
          <button class="result" :disabled="offline" @click="emit('visit', response.id)">
            <CornerDownRight /> View {{ describeRevision(response) }}
          </button>
        </article>
      </template>
      <article v-for="item in unlinked" :key="item.id" class="response">
        <div class="byline"><Sparkles /> {{ hostNames[item.host ?? task.host] }}</div>
        <p v-if="item.note">{{ item.note }}</p>
        <button class="result" :disabled="offline" @click="emit('visit', item.id)">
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
          Saved requests won't wake an agent. {{ embedded ? 'Ask' : 'Choose Connect agent or ask' }} your agent to check the inbox.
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
            :aria-label="'Remove ' + describe(task, ref)" @click="references.splice(i, 1)">
            <LockKeyhole v-if="ref.role === 'constraint'" />{{ describe(task, ref) }} <X />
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
  <dialog ref="imageDialog" aria-label="Attached image" @click.self="imageDialog?.close()">
    <button class="icon" aria-label="Close image" @click="imageDialog?.close()"><X /></button>
    <img v-if="preview" :src="preview" alt="Attached preview image" />
  </dialog>
</template>
