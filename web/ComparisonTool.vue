<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { RefreshCw, Unplug, X } from '@lucide/vue'
import type { ComparisonSettings, DesignClient, ObservationContext, Task } from '../sdk/client'
import type { SelectedDesign } from '../sdk/embed'
import { useActivity } from './activity'
import { restoreView, type Tile } from './board'
import Comparison from './Comparison.vue'
import Earlier from './Earlier.vue'
import { message } from './labels'
import SourceStatus from './SourceStatus.vue'

/** The comparison alone, for a host page that has its own place for the conversation. */
const props = defineProps<{ task: Task; client: DesignClient; selection?: SelectedDesign }>()
const emit = defineEmits<{ refresh: []; select: [design: SelectedDesign] }>()
const track = useActivity(props.client, props.task.id)
const board = ref<InstanceType<typeof Comparison>>()
const earlier = ref<InstanceType<typeof Earlier>>()
const revisionId = ref('')
const capturing = ref('')
const error = ref('')
const offline = computed(() => props.task.worker?.online === false)
const revision = (id: string) => props.task.revisions.find(r => r.id === id)
track('open')

function select(design: SelectedDesign) {
  revisionId.value = design.revisionId
  emit('select', { ...design, label:revision(design.revisionId)?.label })
}
function activate(tile: Tile) {
  if (!tile.revision) return
  track('select', {revisionId:tile.revision.id})
  select({revisionId:tile.revision.id})
}
async function capture(tile: Tile, context: ObservationContext) {
  if (!tile.revision) return
  capturing.value = tile.key
  error.value = ''
  try {
    const observation = await props.client.capture(props.task.id, tile.revision.id, context)
    select({revisionId:tile.revision.id, observationId:observation.id, region:context.region})
    emit('refresh')
  } catch (reason) { error.value = 'Capture failed. ' + message(reason) }
  finally { capturing.value = '' }
}
async function configure(changes: ComparisonSettings) {
  try {
    await props.client.configure(props.task.id, changes)
    emit('refresh')
  } catch (reason) { error.value = message(reason) }
}

// The host asks for a design by its ID. One from another task is not an error
// that the reviewer can fix, so nothing changes.
async function show(design: SelectedDesign) {
  const target = revision(design.revisionId)
  if (!target) return
  const { view, step, changes } = restoreView(props.task, design, design)
  revisionId.value = target.id
  // The canvas has no place for replaced designs and separate states.
  if (target.superseded || target.caseId) return earlier.value?.open(target.id, view, step)
  // Without a recorded view the reviewer keeps the current one.
  if (changes && (design.observationId || design.view)) await configure(changes)
  board.value?.navigate(target.id)
}
onMounted(() => watch(() => props.selection, design => { if (design) show(design) }, {immediate:true}))
</script>

<template>
  <main class="workspace">
    <div v-if="offline" class="welcome dots" role="status">
      <section>
        <Unplug />
        <h1>{{ task.worker?.name }} is offline</h1>
        <p>Live previews will resume when this task reconnects.</p>
        <button class="secondary" @click="emit('refresh')"><RefreshCw /> Check again</button>
      </section>
    </div>
    <div v-show="!offline" :inert="offline" class="work-area">
      <div v-if="task.previewBuildError" class="part-locks warning" role="alert">{{ task.previewBuildError }}</div>
      <SourceStatus v-if="task.refresh?.status === 'building' || task.refresh?.status === 'failed'" :task="task" :client="client"
        @refresh="emit('refresh')" @error="error = $event" />
      <div v-if="error" class="part-locks warning" role="alert">
        {{ error }} <button class="icon" aria-label="Dismiss" @click="error = ''"><X /></button>
      </div>
      <Comparison ref="board" :active="!offline" :task="task" :reference="revisionId" :capturing="capturing" :track="track"
        @capture="capture" @activate="activate" @configure="configure" />
    </div>
    <Earlier ref="earlier" :task="task" @reference="select" />
  </main>
</template>
