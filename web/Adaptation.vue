<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowRight, CircleAlert, FolderGit2, LoaderCircle } from '@lucide/vue'
import type { DesignClient, Task } from '../sdk/client'
import { message } from './labels'

const props = defineProps<{ task: Task; client: DesignClient; server?: boolean }>()
const emit = defineEmits<{ open: [id: string, url?: string] }>()
const dialog = ref<HTMLDialogElement>()
const checkout = ref('')
const story = ref('')
const explorer = ref('')
const projectPackage = ref('')
const trusted = ref(false)
const busy = ref(false)
const error = ref('')
const link = computed(() => props.task.integration)
const source = computed(() => !!link.value?.sourceTaskId)
const target = computed(() => !!link.value?.targetTaskId && (link.value.active || props.task.lockedId === link.value.revisionId))
const canStart = computed(() => props.task.standalone && props.task.lockedId && !props.task.options?.archive && !target.value)
function begin() {
  error.value = ''
  trusted.value = false
  dialog.value?.showModal()
}
async function go(create = false) {
  if (busy.value || (create && (!trusted.value || !checkout.value.trim() || !canStart.value))) return
  busy.value = true
  error.value = ''
  try {
    const next = create
      ? await props.client.adapt(props.task.id, checkout.value.trim(), story.value.trim() || 'auto',
          { package: projectPackage.value.trim() || undefined, explorer: explorer.value || undefined }, trusted.value)
      : await props.client.counterpart(props.task.id)
    if (next.url && new URL(next.url, location.href).origin !== location.origin) throw new Error('Expected a local workspace.')
    dialog.value?.close()
    emit('open', next.id, next.url)
  } catch (reason) { error.value = message(reason) }
  finally { busy.value = false }
}
</script>

<template>
  <div v-if="canStart || source || target" class="adaptation">
    <span v-if="link?.missing" class="warning" role="status"><CircleAlert /> Implementation missing from checkout. Review the original before restoring any changes.</span>
    <span v-else-if="link?.awaitingVerification" class="warning" role="status"><CircleAlert /> Patch applied. Run <code>design call patch.verify</code> with the task ID, patch ID and project test commands. The standalone design stays active until those checks pass.</span>
    <template v-else-if="source">
      <span>{{ link?.active ? 'Active checkout' : 'Adapting the standalone design' }} · {{ link?.original?.label }}</span>
    </template>
    <span v-else-if="target">{{ link?.active ? 'Original design · The checkout is active' : 'Standalone project · Adaptation in progress' }}</span>
    <span v-else>Standalone project</span>
    <button v-if="canStart" @click="begin"><FolderGit2 /> Adapt to a checkout</button>
    <button v-else :disabled="busy" @click="go()">{{ source ? 'Open original' : link?.active ? 'Open checkout' : 'Open adaptation' }} <ArrowRight /></button>
    <p v-if="error && !canStart" role="alert" class="error">{{ error }}</p>
  </div>
  <dialog ref="dialog" class="agent-dialog options" aria-labelledby="adapt-title" @cancel="busy && $event.preventDefault()">
    <form @submit.prevent="go(true)">
      <h2 id="adapt-title">Adapt to a checkout</h2>
      <p>Compare the locked design with the destination app. The original project stays available. You’ll review the changes before applying a patch.</p>
      <label>{{ server ? 'Server' : 'Local' }} checkout<input v-model="checkout" placeholder="/path/to/project" required @input="trusted = false" /></label>
      <details>
        <summary>Project settings</summary>
        <label>Package directory<input v-model="projectPackage" placeholder="Auto-detect, e.g. packages/ui" /></label>
        <label>Preview source<select v-model="explorer">
          <option value="">Auto-detect</option>
          <option value="storybook">Storybook</option>
          <option value="histoire">Histoire</option>
          <option value="app">Application</option>
          <option value="temporary">Temporary preview</option>
        </select></label>
        <label>Story or variant ID<input v-model="story" placeholder="Auto-detect" /></label>
      </details>
      <label class="inline"><input type="checkbox" v-model="trusted" required /> I trust this checkout and allow its code to run.</label>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <footer>
        <button type="button" :disabled="busy" @click="dialog?.close()">Cancel</button>
        <button class="primary" :disabled="busy || !trusted || !checkout.trim()"><LoaderCircle v-if="busy" class="spin" /> Start adaptation</button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
.adaptation { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 12px; font-size: 12px; color: var(--muted); padding: 4px 14px; border-bottom: 1px solid var(--line) }
.adaptation button { margin-left: auto; font-size: 12px; color: var(--blue) }
.adaptation svg { vertical-align: middle }
details { margin-top: 12px; color: var(--muted) }
summary { color: var(--blue) }
</style>
