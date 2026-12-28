<script setup lang="ts">
import { computed, ref } from 'vue'
import { X } from '@lucide/vue'
import type { Reference, Task, View } from '../sdk/client'
import { settings, stepUrl } from './board'
import { builtOn } from './labels'

/** One design outside the canvas, usually a revision that newer work replaced. */
const props = defineProps<{ task: Task; disabled?: boolean }>()
const emit = defineEmits<{ reference: [ref: Reference] }>()
const modal = ref<HTMLDialogElement>()
const id = ref('')
const view = ref<View>('component')
const step = ref('')
const revision = computed(() => props.task.revisions.find(r => r.id === id.value))
const url = computed(() => props.task.worker?.online !== false && revision.value && stepUrl(revision.value, view.value, step.value))

function open(revisionId: string, showView: View = props.task.view ?? 'component', showStep = '') {
  id.value = revisionId
  view.value = showView
  step.value = showStep
  if (!modal.value?.open) modal.value?.showModal()
}
defineExpose({ open })
function reference() {
  emit('reference', {revisionId:id.value, view:view.value, step:step.value || undefined, role:'preference'})
  modal.value?.close()
}
</script>

<template>
  <dialog ref="modal" class="agent-dialog options historical" aria-label="Earlier revision" @close="id = ''">
    <header>
      <h2>{{ revision?.superseded ? 'Earlier ' : '' }}{{ revision?.label }} · {{ id.slice(0,8) }}</h2>
      <button class="icon" aria-label="Close revision" @click="modal?.close()"><X /></button>
    </header>
    <p>{{ revision?.note }}</p>
    <p v-if="builtOn(task, revision)">Built on {{ builtOn(task, revision) }}</p>
    <label>Earlier view<select v-model="view"><option value="component">Component</option><option value="screen">Screen</option></select></label>
    <iframe v-if="url" :src="url" :width="settings(task).width" :height="settings(task).height"
      title="Earlier live preview" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" />
    <p v-else>Preview unavailable for this view.</p>
    <footer>
      <button class="secondary" :disabled="disabled || !url" @click="reference">Add reference</button>
    </footer>
  </dialog>
</template>
