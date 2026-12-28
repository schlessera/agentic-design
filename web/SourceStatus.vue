<script setup lang="ts">
import { ref } from 'vue'
import { LoaderCircle } from '@lucide/vue'
import type { DesignClient, Task } from '../sdk/client'
import { message } from './labels'

/** Progress of a rebuild after the project's source changed. */
const props = defineProps<{ task: Task; client: DesignClient }>()
const emit = defineEmits<{ refresh: []; error: [message: string] }>()
const refreshing = ref(false)
async function retry() {
  refreshing.value = true
  try { await props.client.call('task.refresh', {taskId:props.task.id}) }
  catch (reason) { emit('error', message(reason)) }
  finally { refreshing.value = false; emit('refresh') }
}
</script>

<template>
  <div v-if="task.refresh?.status === 'building'" class="part-locks" role="status">
    <LoaderCircle class="spin" /> Refreshing previews from changed source. Showing the previous comparison.
  </div>
  <div v-else class="part-locks warning" role="alert">
    {{ task.refresh?.error || 'Source refresh failed.' }}
    <button class="secondary" :disabled="refreshing" @click="retry">Retry refresh</button>
  </div>
</template>
