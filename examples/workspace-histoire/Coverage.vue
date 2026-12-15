<script setup lang="ts">
import '@fontsource-variable/inter'
import '../../web/styles.css'
import { computed, ref } from 'vue'
import { DesignClient, type CaseInput, type StateCase, type Task } from '../../sdk/client'
import StatePanel from '../../web/StatePanel.vue'
import Comparison from '../../web/Comparison.vue'

const { stage } = defineProps<{ stage: 'before' | 'after' | 'empty' | 'missing' | 'mixed' }>()
const inventory: StateCase[] = [
  { id: 'open', title: 'Menu open', status: 'ready', history: [], theme: 'light', width: 390 },
  { id: 'locked', title: 'Unavailable handoff', status: 'failed', history: [], note: 'Keyboard focus is missing.' },
  { id: 'narrow', title: 'Long options on a phone', status: 'pending', history: ['original'], note: 'Changed since review.' },
  { id: 'offline', title: 'No network', status: 'missing', history: [] },
]
if (stage === 'mixed') {
  inventory.push({ id: 'first', title: 'First visit', status: 'pending', history: [] })
}
const initial = stage === 'empty' ? [] : inventory.map(item => ({
  ...item, revisionId: 'approved', status: stage === 'missing' ? 'missing' as const :
    stage === 'after' ? 'ready' as const : item.status,
  note: stage === 'after' ? 'Verified on the latest revision.' : item.note,
}))
const task = ref<Task>({
  id:'example-' + stage, checkout:'examples/field-notes', host:'cli', sessionId:'example',
  connected:false, mode:'temporary', permissions:[], decision:'reviewer', reserved:true,
  policy:'reported', delegation:'none', story:'picker--default', cases:initial, events:[],
  lockedId:'approved',
  revisions:[
    { id:'original', label:'1a', status:'ready', observations:[] },
    { id:'approved', label:'2b', status:'ready', observations:[] },
  ],
})
const selected = ref(initial[0]?.id)
const current = computed(() => task.value.cases?.find(c => c.id === selected.value))

// The live workspace components use a local story fixture. Adding a case
// changes only this variant. Never pair or contact a running design service.
class FixtureClient extends DesignClient {
  async inventory(_taskId: string, additions: CaseInput[]) {
    task.value.cases = [...(task.value.cases ?? []), ...additions.map(c => ({...c, status:'missing' as const, history:[]}))]
    return task.value
  }
  async call<T>(): Promise<T> { throw new Error('Unavailable in this story') }
}
const client = new FixtureClient(location.origin, 'fixture')
</script>

<template>
  <div class="coverage-example">
    <StatePanel :task="task" :selected="current" :client="client" @visit="selected = $event" />
    <Comparison v-if="stage === 'missing'" :task="task" :case-id="selected" state-mode active
      @activate="selected = $event.key" />
  </div>
</template>

<style scoped>
.coverage-example { display: flex; flex-direction: column; min-height: 100dvh }
</style>
