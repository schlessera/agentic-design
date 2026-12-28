<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import type { ComparisonSettings, DesignClient, Material, Reference, Task } from '../sdk/client'
import type { SelectedDesign } from '../sdk/embed'
import { useActivity } from './activity'
import { useComposer, type Mode } from './composer'
import Conversation from './Conversation.vue'
import Materials from './Materials.vue'

/** The conversation alone. Another tool or the host page shows the designs. */
const props = defineProps<{ task: Task; client: DesignClient; selection?: SelectedDesign }>()
const emit = defineEmits<{ refresh: []; select: [design: SelectedDesign] }>()
const track = useActivity(props.client, props.task.id)
const mode = ref<Mode>('explore')
const composer = useComposer(props, mode, track, () => emit('refresh'))
const conversation = ref<InstanceType<typeof Conversation>>()
const materials = ref<InstanceType<typeof Materials>>()
track('open')

/** Ask the host to show a design, for example in its comparison viewer. */
function show(design: SelectedDesign) {
  const label = props.task.revisions.find(r => r.id === design.revisionId)?.label
  emit('select', { ...design, label })
}
function visit(id: string, design: Omit<SelectedDesign, 'revisionId'> = {}) {
  const revision = props.task.revisions.find(r => r.id === id)
  if (!revision) return
  if (!composer.retry.value && !revision.superseded) choose(id)
  show({ ...design, revisionId:id })
}
function revisit(ref: Reference, comparison?: ComparisonSettings) {
  track('revisit', {revisionId:ref.revisionId})
  const { width, height, theme } = comparison ?? {}
  visit(ref.revisionId, { width, height, theme, observationId:ref.observationId, region:ref.region,
    view:ref.view ?? comparison?.view, step:ref.step ?? comparison?.step })
}
function choose(id: string) {
  incoming = undefined
  image = ''
  composer.select(id)
}
function cite(item: Material) {
  if (composer.retry.value) return
  composer.cite(item)
  conversation.value?.focus()
}

// A selection can arrive before the snapshot that contains its design or image.
let incoming: SelectedDesign | undefined
let image = ''
function apply() {
  const design = incoming
  if (design && !composer.retry.value && props.task.revisions.some(r => r.id === design.revisionId)) {
    choose(design.revisionId)
    composer.region.value = design.region ?? ''
    image = design.observationId ?? ''
  }
  const observation = image && composer.evidence.value.find(o => o.id === image)
  if (observation) {
    composer.observation.value = observation
    image = ''
  }
}
watch(() => props.selection, design => { incoming = design; apply() }, {immediate:true})
watch(() => props.task, apply)
// Bring the canvas back to the design of a message that survived a reload.
onMounted(() => {
  const id = composer.revisionId.value
  if (id && (composer.restored || composer.retry.value)) show({revisionId:id})
})
</script>

<template>
  <main class="workspace feedback-tool">
    <Conversation ref="conversation" open embedded :task="task" :client="client" :composer="composer" :mode="mode" :track="track"
      @refresh="emit('refresh')" @visit="visit" @revisit="revisit" @choose="visit"
      @material="id => materials?.open(id)" />
    <Materials ref="materials" :task="task" :client="client" :selected="composer.selected.value" :disabled="!!composer.retry.value"
      @refresh="emit('refresh')" @cite="cite" @visit="visit" />
  </main>
</template>

<style scoped>
.feedback-tool :deep(> aside) { position: static; width: 100%; border: none; box-shadow: none }
</style>
